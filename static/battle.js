// Боевая сессия мастера.
//
// Бой — это не отдельная сущность с HP и редактором, а сессия поверх
// игроков и экземпляров NPC. HP, AC, «мёртв», showHp/showAc живут в
// player.json и actors/instances.json, поэтому общие для карты, диалога
// и боя. Здесь: загрузка/сохранение battle.json, сборка состояния для
// экрана игроков (resolveBattle), редактор боя и модалка «Бой».

import {
    getActorsSnapshot,
    createInstanceForTemplate,
    patchActorCache,
    saveActorFields,
} from "./actors.js";
import { assetUrl } from "./mapview.js";

const SAVE_DELAY_MS = 500;
const STORAGE_PLAYERS_PREFIX = "vtt.master.battlePlayers.";

const hooks = {
    getSceneId: null,
    onBattleChanged: null,
    onParticipantsAdded: null,
    onBattleEnded: null,
    onBattleMusicChanged: null,
};

const els = {};
let initialized = false;

// Текущая кампания и последний снимок кэша актёров
let campaignId = null;
let snapshot = null;
let musicFiles = [];

// Документ battle.json: известные поля нормализованы, неизвестные
// поля документа сохраняются и записываются обратно.
let sessionDoc = defaultSession();

// Сохранение сессии
let sessionSaveTimer = null;
let sessionSaveChain = Promise.resolve();
let sessionRevision = 0;
let sessionSavedRevision = 0;

// Индикатор автосохранения (общий для сессии и полей сущностей)
let pendingWrites = 0;
let writeError = false;
let statusMode = "none";

// Очередь сохранения HP/AC/showHp/showAc/dead по каждой сущности
const actorFieldEdits = new Map();

// Модалка «Бой»
let modalState = null;

// ---------------------------------------------------------------------------
// Вспомогательные элементы
// ---------------------------------------------------------------------------

function el(tag, className = "", text = null) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== null && text !== undefined) {
        node.textContent = String(text);
    }
    return node;
}

function finiteNumber(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function clone(value) {
    return value === undefined ? undefined : structuredClone(value);
}

function battleUrl(cid) {
    return `/api/campaigns/${encodeURIComponent(cid)}/battle`;
}

async function fetchJson(url, options = {}) {
    const response = await fetch(url, options);
    let data = null;
    try {
        data = await response.json();
    } catch {
        data = null;
    }
    if (!response.ok) {
        const detail = data && data.detail;
        throw new Error(
            typeof detail === "string" ? detail : `HTTP ${response.status}`
        );
    }
    return data;
}

function putJson(url, body) {
    return fetchJson(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
}

function refKey(ref) {
    return ref && typeof ref.type === "string" && typeof ref.id === "string"
        ? `${ref.type}:${ref.id}`
        : "";
}

function refEquals(a, b) {
    return Boolean(
        a && b && a.type === b.type && a.id === b.id
    );
}

// ---------------------------------------------------------------------------
// Документ сессии
// ---------------------------------------------------------------------------

function defaultSession() {
    return {
        version: 1,
        active: false,
        scene: null,
        participants: [],
        music: null,
    };
}

function normalizeParticipant(raw) {
    if (!raw || typeof raw !== "object" || !raw.ref) return null;
    const type = raw.ref.type;
    const id = raw.ref.id;
    if (
        (type !== "player" && type !== "instance") ||
        typeof id !== "string" ||
        !id
    ) {
        return null;
    }
    return {
        // Неизвестные поля участника сохраняем
        ...raw,
        ref: { type, id },
        side: raw.side === "enemies" ? "enemies" : "heroes",
    };
}

function normalizeSession(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    const participants = Array.isArray(source.participants)
        ? source.participants
              .map(normalizeParticipant)
              .filter(Boolean)
        : [];

    return {
        // Неизвестные поля battle.json сохраняются
        ...source,
        version: source.version ?? 1,
        active: source.active === true,
        scene:
            typeof source.scene === "string" && source.scene
                ? source.scene
                : null,
        participants,
        music:
            typeof source.music === "string" && source.music
                ? source.music
                : null,
    };
}

function isBattleActive() {
    return Boolean(sessionDoc && sessionDoc.active);
}

/** Сессия боя текущей кампании (для музыки и проверок мастера). */
export function getBattleSession() {
    return sessionDoc;
}

/** Есть ли активная сессия боя. */
export function isActive() {
    return isBattleActive();
}

// ---------------------------------------------------------------------------
// Сущности участников
// ---------------------------------------------------------------------------

function currentSnapshot() {
    const fresh = getActorsSnapshot();
    if (
        fresh &&
        fresh.campaignId &&
        fresh.campaignId === campaignId
    ) {
        return fresh;
    }
    if (snapshot && snapshot.campaignId === campaignId) {
        return snapshot;
    }
    return null;
}

function findPlayer(snap, id) {
    if (!snap || !Array.isArray(snap.players)) return null;
    return (
        snap.players.find(
            (entry) => entry && entry.id === id && !entry.error
        ) || null
    );
}

function findInstance(snap, id) {
    if (!snap || !Array.isArray(snap.instances)) return null;
    return (
        snap.instances.find(
            (entry) => entry && entry.id === id && !entry.error
        ) || null
    );
}

function findTemplate(snap, id) {
    if (!snap || !Array.isArray(snap.campaignTemplates)) return null;
    return (
        snap.campaignTemplates.find(
            (entry) => entry && entry.id === id && !entry.error
        ) || null
    );
}

// Портрет, если файл есть; иначе токен; иначе пусто.
// Возвращается путь относительно папки кампании — его понимает assetUrl.
function entityImage(entry) {
    if (!entry) return "";
    if (entry.hasPortrait && entry.portraitPath) {
        return entry.portraitPath;
    }
    if (entry.hasToken && entry.tokenPath) {
        return entry.tokenPath;
    }
    return "";
}

function normalizeHp(hp) {
    const source = hp && typeof hp === "object" ? hp : {};
    const max = Math.max(0, finiteNumber(source.max, 0));
    const current = Math.min(
        max,
        Math.max(0, finiteNumber(source.current, 0))
    );
    return { current, max };
}

/**
 * Данные сущности для редактора и экрана игроков.
 * null — ссылка потеряна (сущность не найдена).
 */
function entityInfo(ref) {
    if (!ref) return null;
    const snap = currentSnapshot();
    if (!snap) return null;

    if (ref.type === "player") {
        const entry = findPlayer(snap, ref.id);
        if (!entry) return null;
        return {
            kind: "player",
            entry,
            template: null,
            name: entry.name || entry.id,
            image: entityImage(entry),
            hp: normalizeHp(entry.hp),
            ac: Math.max(0, Math.round(finiteNumber(entry.ac, 0))),
            // У старых игроков полей нет — по умолчанию показываем
            showHp: entry.showHp !== false,
            showAc: entry.showAc !== false,
            dead: Boolean(entry.dead),
        };
    }

    if (ref.type === "instance") {
        const entry = findInstance(snap, ref.id);
        if (!entry) return null;
        const template = findTemplate(snap, entry.template);
        return {
            kind: "instance",
            entry,
            template,
            name: entry.name || entry.id,
            image: entityImage(template),
            hp: normalizeHp(entry.hp),
            ac: Math.max(0, Math.round(finiteNumber(entry.ac, 0))),
            showHp: Boolean(entry.showHp),
            showAc: Boolean(entry.showAc),
            dead: Boolean(entry.dead),
        };
    }

    return null;
}

/**
 * Собирает battle для экрана игроков из сессии и кэша актёров.
 * Игрок не знает о ссылках: combatants уже имеют прежнюю форму.
 */
export function resolveBattle(session, actorsSnapshot = null) {
    if (!session || typeof session !== "object") return null;

    const savedSnapshot = snapshot;
    if (actorsSnapshot) snapshot = actorsSnapshot;
    try {
        const combatants = [];

        for (const participant of session.participants || []) {
            if (!participant || !participant.ref) continue;
            const info = entityInfo(participant.ref);
            if (!info) continue;

            combatants.push({
                id: refKey(participant.ref),
                name: info.name,
                side:
                    participant.side === "enemies"
                        ? "enemies"
                        : "heroes",
                image: info.image || "",
                hp: info.hp.current,
                hpMax: info.hp.max,
                ac: info.ac,
                showHp: info.showHp,
                showAc: info.showAc,
                dead: info.dead,
            });
        }

        return {
            id: "live",
            name: "Бой",
            combatants,
        };
    } finally {
        if (actorsSnapshot) snapshot = savedSnapshot;
    }
}

/** Текущее состояние боя для эфира или null, если бой не идёт. */
export function getResolvedBattle() {
    if (!isBattleActive()) return null;
    return resolveBattle(sessionDoc, currentSnapshot());
}

// ---------------------------------------------------------------------------
// Индикатор автосохранения
// ---------------------------------------------------------------------------

function updateStatusLabel() {
    if (!els.saveIndicator) return;

    let text = "нет боя";
    let className = "";

    if (statusMode === "saving") {
        text = "сохраняется…";
        className = "saving";
    } else if (statusMode === "error") {
        text = "ошибка сохранения";
        className = "error";
    } else if (isBattleActive()) {
        text = statusMode === "none" ? "бой идёт" : "сохранено";
    }

    els.saveIndicator.textContent = text;
    els.saveIndicator.className = "battle-save-indicator";
    if (className) {
        els.saveIndicator.classList.add(className);
    }
}

function setStatus(mode) {
    statusMode = mode;
    updateStatusLabel();
}

function beginWrite() {
    if (pendingWrites === 0) writeError = false;
    pendingWrites += 1;
    setStatus("saving");
}

function endWrite(ok) {
    pendingWrites = Math.max(0, pendingWrites - 1);
    if (!ok) {
        writeError = true;
        setStatus("error");
        return;
    }
    if (pendingWrites === 0 && !writeError) {
        setStatus("saved");
    }
}

// ---------------------------------------------------------------------------
// Сохранение battle.json
// ---------------------------------------------------------------------------

function markSessionChanged() {
    sessionDoc.version = sessionDoc.version ?? 1;
    sessionRevision += 1;

    if (campaignId) {
        setStatus("saving");
    }

    if (sessionSaveTimer !== null) {
        window.clearTimeout(sessionSaveTimer);
    }
    sessionSaveTimer = window.setTimeout(() => {
        sessionSaveTimer = null;
        enqueueSessionSave();
    }, SAVE_DELAY_MS);
}

function enqueueSessionSave() {
    if (!campaignId || sessionSaveTimer !== null) return;

    const cid = campaignId;
    const revision = sessionRevision;
    const payload = clone(sessionDoc);

    beginWrite();
    sessionSaveChain = sessionSaveChain.then(async () => {
        try {
            await putJson(battleUrl(cid), payload);
            sessionSavedRevision = Math.max(
                sessionSavedRevision,
                revision
            );
            endWrite(true);
        } catch (error) {
            console.error("Не удалось сохранить бой:", error);
            endWrite(false);
        }

        if (
            campaignId === cid &&
            sessionRevision !== revision &&
            sessionSaveTimer === null
        ) {
            // Пока сохраняли, сессия изменилась ещё раз
            enqueueSessionSave();
        }
    });

    return sessionSaveChain;
}

/**
 * Дожидается сохранения сессии и полей участников.
 * Вызывается перед сменой кампании.
 */
export async function flushBattleSave() {
    if (sessionSaveTimer !== null) {
        window.clearTimeout(sessionSaveTimer);
        sessionSaveTimer = null;
        enqueueSessionSave();
    }
    await sessionSaveChain;

    const jobs = [];
    for (const [key, edit] of Array.from(actorFieldEdits.entries())) {
        if (edit.timer !== null) {
            window.clearTimeout(edit.timer);
            edit.timer = null;
        }
        if (Object.keys(edit.fields).length > 0 && !edit.saving) {
            jobs.push(runActorFieldSave(key, edit));
        }
    }
    if (jobs.length > 0) {
        await Promise.all(jobs);
    }
}

// ---------------------------------------------------------------------------
// Сохранение полей сущностей (HP, AC, showHp, showAc, dead)
// ---------------------------------------------------------------------------

function queueActorFieldSave(ref, fields) {
    if (!campaignId || !ref) return;

    const key = refKey(ref);
    if (!key) return;

    let edit = actorFieldEdits.get(key);
    if (!edit) {
        edit = {
            ref: { type: ref.type, id: ref.id },
            campaignId,
            fields: {},
            timer: null,
            saving: false,
        };
        actorFieldEdits.set(key, edit);
    }

    edit.fields = { ...edit.fields, ...fields };

    if (edit.saving) {
        // Текущее сохранение подхватит накопленные поля после завершения
        return;
    }

    if (edit.timer !== null) {
        window.clearTimeout(edit.timer);
    }
    edit.timer = window.setTimeout(() => {
        edit.timer = null;
        void runActorFieldSave(key, edit);
    }, SAVE_DELAY_MS);
}

async function runActorFieldSave(key, edit) {
    if (!edit) return;

    if (edit.saving) return;
    if (Object.keys(edit.fields).length === 0) {
        if (edit.timer === null) actorFieldEdits.delete(key);
        return;
    }

    const fields = edit.fields;
    edit.fields = {};
    edit.saving = true;
    beginWrite();

    let ok = true;
    try {
        await saveActorFields(edit.ref, fields, edit.campaignId);
    } catch (error) {
        console.error("Не удалось сохранить поля участника:", error);
        ok = false;
    }

    edit.saving = false;
    endWrite(ok);

    if (Object.keys(edit.fields).length > 0) {
        // Пока сохраняли, пришли новые правки
        await runActorFieldSave(key, edit);
    } else if (edit.timer === null) {
        actorFieldEdits.delete(key);
    }
}

/**
 * Оптимистично меняет поля сущности и ставит сохранение в очередь.
 * render/notify отключаются при массовых изменениях (все враги).
 */
function applyEntityFields(
    ref,
    fields,
    { render = true, notify = true } = {}
) {
    if (!ref || !fields || !campaignId) return;

    patchActorCache(ref, fields, campaignId);
    queueActorFieldSave(ref, fields);

    if (render) renderBattleEditor();
    if (notify) notifyChanged("entity");
}

// ---------------------------------------------------------------------------
// Уведомления мастеру
// ---------------------------------------------------------------------------

function notifyChanged(reason) {
    if (typeof hooks.onBattleChanged === "function") {
        hooks.onBattleChanged(getResolvedBattle(), {
            campaignId,
            active: isBattleActive(),
            reason,
            scene: sessionDoc.scene,
        });
    }
}

function notifyParticipantsAdded() {
    if (typeof hooks.onParticipantsAdded === "function") {
        hooks.onParticipantsAdded(getResolvedBattle(), {
            campaignId,
            active: isBattleActive(),
            scene: sessionDoc.scene,
        });
    }
}

// ---------------------------------------------------------------------------
// Загрузка сессии
// ---------------------------------------------------------------------------

async function loadSession(cid) {
    let raw = null;
    try {
        raw = await fetchJson(battleUrl(cid));
    } catch (error) {
        console.error("Не удалось загрузить бой:", error);
    }
    if (campaignId !== cid) return;

    sessionDoc = normalizeSession(raw);
    sessionRevision = 0;
    sessionSavedRevision = 0;
    setStatus(isBattleActive() ? "saved" : "none");
    renderBattleEditor();
    notifyChanged("load");
}

/**
 * Переключает боевой модуль на кампанию и загружает battle.json.
 * Вызывается при старте и смене кампании.
 */
export async function setBattleCampaign(nextCampaignId) {
    await flushBattleSave();
    closeBattleStartModal();

    campaignId =
        typeof nextCampaignId === "string" && nextCampaignId
            ? nextCampaignId
            : null;
    snapshot = null;
    sessionDoc = defaultSession();
    sessionRevision = 0;
    sessionSavedRevision = 0;
    pendingWrites = 0;
    writeError = false;
    actorFieldEdits.clear();

    if (sessionSaveTimer !== null) {
        window.clearTimeout(sessionSaveTimer);
        sessionSaveTimer = null;
    }

    setStatus("none");
    renderBattleEditor();
    notifyChanged("campaign");

    if (!campaignId) return;
    await loadSession(campaignId);
}

/** Снимок кэша актёров изменился — пересобираем бой. */
export function setBattleActors(nextSnapshot) {
    snapshot =
        nextSnapshot && typeof nextSnapshot === "object"
            ? nextSnapshot
            : null;
    renderBattleEditor();
    notifyChanged("actors");
}

/** Список файлов music/ для выпадающего списка музыки боя. */
export function setBattleMusicFiles(files) {
    musicFiles = Array.isArray(files)
        ? files.filter(
              (file) =>
                  file &&
                  typeof file.path === "string" &&
                  typeof file.name === "string"
          )
        : [];
    renderBattleEditor();
}

// ---------------------------------------------------------------------------
// Изменение сессии
// ---------------------------------------------------------------------------

function participantByRef(ref) {
    return (
        sessionDoc.participants.find((item) =>
            refEquals(item.ref, ref)
        ) || null
    );
}

function ensureSceneId(sceneId) {
    const value =
        typeof sceneId === "string" && sceneId
            ? sceneId
            : typeof hooks.getSceneId === "function"
              ? hooks.getSceneId()
              : null;
    if (value) {
        sessionDoc.scene = value;
    }
}

function addParticipants(items, { sceneId = null, updateSide = false } = {}) {
    if (!campaignId || !Array.isArray(items) || items.length === 0) {
        return false;
    }

    const validItems = [];
    for (const item of items) {
        if (!item || !item.ref) continue;
        const ref = {
            type: item.ref.type,
            id: item.ref.id,
        };
        if (
            (ref.type !== "player" && ref.type !== "instance") ||
            typeof ref.id !== "string" ||
            !ref.id
        ) {
            continue;
        }
        validItems.push({
            ref,
            side: item.side === "enemies" ? "enemies" : "heroes",
        });
    }
    if (validItems.length === 0) return false;

    sessionDoc.active = true;
    ensureSceneId(sceneId);

    let changed = false;

    for (const item of validItems) {
        const existing = participantByRef(item.ref);

        if (existing) {
            // Без дублей; для атаки явно заданная сторона применяется
            if (updateSide && existing.side !== item.side) {
                existing.side = item.side;
                changed = true;
            }
            continue;
        }

        sessionDoc.participants.push({
            ref: item.ref,
            side: item.side,
        });
        changed = true;
    }

    if (!changed) {
        if (isBattleActive()) {
            markSessionChanged();
        }
        return false;
    }

    markSessionChanged();
    renderBattleEditor();
    notifyChanged("participants");
    notifyParticipantsAdded();
    return true;
}

/**
 * Добавляет игрока/экземпляр/шаблон в бой.
 * Шаблон превращается в один новый экземпляр через существующий API.
 */
export async function addActorToBattle(payload, context = {}) {
    if (!campaignId || !payload) return null;

    let ref = null;
    const cid = campaignId;

    if (payload.type === "template") {
        try {
            const created = await createInstanceForTemplate({
                type: "template",
                id: payload.id,
                source: payload.source,
            });
            if (!created || campaignId !== cid) return null;
            ref = { type: "instance", id: created.id };
        } catch (error) {
            console.error("Не удалось создать экземпляр:", error);
            window.alert(
                `Не удалось создать экземпляр: ${error.message}`
            );
            return null;
        }
    } else if (
        payload.type === "player" ||
        payload.type === "instance"
    ) {
        if (typeof payload.id !== "string" || !payload.id) return null;
        ref = { type: payload.type, id: payload.id };
    } else {
        return null;
    }

    const side = ref.type === "player" ? "heroes" : "enemies";
    addParticipants([{ ref, side }], {
        sceneId: context.sceneId || null,
        updateSide: false,
    });

    return getResolvedBattle();
}

function removeParticipant(ref) {
    const before = sessionDoc.participants.length;
    sessionDoc.participants = sessionDoc.participants.filter(
        (item) => !refEquals(item.ref, ref)
    );
    if (sessionDoc.participants.length === before) return;

    markSessionChanged();
    renderBattleEditor();
    notifyChanged("participants");
}

function toggleParticipantSide(ref) {
    const participant = participantByRef(ref);
    if (!participant) return;

    participant.side =
        participant.side === "enemies" ? "heroes" : "enemies";
    markSessionChanged();
    renderBattleEditor();
    notifyChanged("participants");
}

/** Пункт «Атаковать»: нападающий и цель сразу становятся участниками. */
export function startBattleFromAttack(attackerRef, targetRef) {
    if (!campaignId || !attackerRef || !targetRef) return null;
    if (refEquals(attackerRef, targetRef)) return null;
    if (
        (attackerRef.type !== "player" &&
            attackerRef.type !== "instance") ||
        (targetRef.type !== "player" &&
            targetRef.type !== "instance")
    ) {
        return null;
    }

    let attackerSide = "heroes";
    let targetSide = "enemies";

    // Игроки — герои, NPC — враги. Если типы совпадают,
    // нападающий в «героях», цель во «врагах».
    if (
        attackerRef.type === "instance" &&
        targetRef.type === "player"
    ) {
        attackerSide = "enemies";
        targetSide = "heroes";
    }

    addParticipants(
        [
            { ref: attackerRef, side: attackerSide },
            { ref: targetRef, side: targetSide },
        ],
        {
            sceneId:
                typeof hooks.getSceneId === "function"
                    ? hooks.getSceneId()
                    : null,
            updateSide: true,
        }
    );

    return getResolvedBattle();
}

/** «Конец боя»: сессия остаётся в файле, но пустая и неактивная. */
function endBattle() {
    if (!isBattleActive()) return;

    sessionDoc.active = false;
    sessionDoc.participants = [];
    markSessionChanged();
    setStatus("none");
    renderBattleEditor();
    notifyChanged("end");

    if (typeof hooks.onBattleEnded === "function") {
        hooks.onBattleEnded({ campaignId });
    }
}

// ---------------------------------------------------------------------------
// Редактор боя
// ---------------------------------------------------------------------------

function makeThumb(image, name) {
    const box = el("div", "battle-row-thumb");
    const url = assetUrl(campaignId, image);
    if (url) {
        const img = new Image();
        img.alt = "";
        img.loading = "lazy";
        img.onload = () => box.replaceChildren(img);
        img.src = url;
    }
    const fallback = el(
        "span",
        "battle-thumb-fallback",
        name ? String(name).trim()[0]?.toUpperCase() || "?" : "?"
    );
    box.appendChild(fallback);
    return box;
}

function fillMusicSelect() {
    if (!els.musicSelect) return;

    const select = els.musicSelect;
    select.replaceChildren();

    const empty = document.createElement("option");
    empty.value = "";
    empty.textContent = "— нет —";
    select.appendChild(empty);

    for (const file of musicFiles) {
        const option = document.createElement("option");
        option.value = file.path;
        option.textContent = file.name;
        select.appendChild(option);
    }

    const current =
        typeof sessionDoc.music === "string" ? sessionDoc.music : "";
    if (current && !musicFiles.some((file) => file.path === current)) {
        const option = document.createElement("option");
        option.value = current;
        const parts = current.split("/");
        option.textContent = `${parts[parts.length - 1] || current} (нет в списке)`;
        select.appendChild(option);
    }

    select.value = current;
    select.disabled = !campaignId;
}

function fillAddPlayerSelect() {
    if (!els.addPlayerSelect) return;

    const select = els.addPlayerSelect;
    select.replaceChildren();

    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "добавить игрока…";
    select.appendChild(placeholder);

    const snap = currentSnapshot();
    const players =
        snap && Array.isArray(snap.players)
            ? snap.players.filter((entry) => entry && !entry.error)
            : [];
    const used = new Set(
        sessionDoc.participants.map((item) => refKey(item.ref))
    );
    const free = players.filter(
        (entry) => !used.has(refKey({ type: "player", id: entry.id }))
    );

    if (free.length === 0) {
        const option = document.createElement("option");
        option.value = "";
        option.textContent = "нет свободных игроков";
        option.disabled = true;
        select.appendChild(option);
    } else {
        for (const entry of free) {
            const option = document.createElement("option");
            option.value = entry.id;
            option.textContent = entry.name || entry.id;
            select.appendChild(option);
        }
    }

    select.value = "";
    select.disabled = !campaignId || free.length === 0;
}

function createHpLine(participant, info) {
    const line = el("div", "battle-row-hp");

    const addDeltaButton = (delta, label) => {
        const button = el("button", "battle-hp-change", label);
        button.type = "button";
        button.addEventListener("click", () => {
            changeHp(participant.ref, delta);
        });
        line.appendChild(button);
    };

    addDeltaButton(-5, "−5");
    addDeltaButton(-1, "−1");

    const value = el(
        "span",
        "battle-hp-value",
        `${info.hp.current}/${info.hp.max}`
    );
    line.appendChild(value);

    addDeltaButton(1, "+1");
    addDeltaButton(5, "+5");

    const deltaInput = el("input", "battle-hp-delta");
    deltaInput.type = "number";
    deltaInput.step = "1";
    deltaInput.placeholder = "±N";
    line.appendChild(deltaInput);

    const applyButton = el("button", "battle-hp-apply", "изм.");
    applyButton.type = "button";
    const apply = () => {
        const delta = Number(deltaInput.value);
        if (!Number.isFinite(delta) || delta === 0) return;
        changeHp(participant.ref, delta);
        deltaInput.value = "";
    };
    applyButton.addEventListener("click", apply);
    deltaInput.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        apply();
    });
    line.appendChild(applyButton);

    return line;
}

function createEditorRow(participant) {
    const row = el("div", "battle-editor-row");
    const info = entityInfo(participant.ref);

    if (!info) {
        row.classList.add("lost");

        const top = el("div", "battle-row-top");
        top.appendChild(makeThumb("", "?"));
        top.appendChild(el("span", "battle-row-name", "потерян"));

        const removeButton = el("button", "token-action", "убрать");
        removeButton.type = "button";
        removeButton.title = "Убрать потерянную ссылку из боя";
        removeButton.addEventListener("click", () => {
            removeParticipant(participant.ref);
        });
        top.appendChild(removeButton);

        row.appendChild(top);
        row.appendChild(
            el(
                "div",
                "battle-row-note",
                "сущность не найдена — она не попадает на экран игроков"
            )
        );
        return row;
    }

    const top = el("div", "battle-row-top");
    top.appendChild(makeThumb(info.image, info.name));

    const name = el("span", "battle-row-name", info.name);
    name.title = info.name;
    top.appendChild(name);

    const deadButton = el(
        "button",
        "token-action battle-row-dead",
        info.dead ? "жив" : "мёртв"
    );
    deadButton.type = "button";
    deadButton.title = info.dead
        ? "Вернуть в бой"
        : "Считать мёртвым";
    if (info.dead) deadButton.classList.add("dead");
    deadButton.addEventListener("click", () => {
        applyEntityFields(participant.ref, { dead: !info.dead });
    });
    top.appendChild(deadButton);

    const sideButton = el("button", "token-action", "⇄");
    sideButton.type = "button";
    sideButton.title = "Сменить сторону";
    sideButton.addEventListener("click", () => {
        toggleParticipantSide(participant.ref);
    });
    top.appendChild(sideButton);

    const removeButton = el("button", "token-action", "убрать");
    removeButton.type = "button";
    removeButton.title = "Убрать из боя (сущность останется)";
    removeButton.addEventListener("click", () => {
        removeParticipant(participant.ref);
    });
    top.appendChild(removeButton);

    row.appendChild(top);
    row.appendChild(createHpLine(participant, info));

    const bottom = el("div", "battle-row-bottom");

    const acLabel = el("label", "battle-ac-field");
    acLabel.appendChild(el("span", "", "AC"));
    const acInput = el("input", "battle-ac-input");
    acInput.type = "number";
    acInput.step = "1";
    acInput.min = "0";
    acInput.value = String(info.ac);
    acInput.addEventListener("change", () => {
        const raw = Number(acInput.value);
        if (!Number.isFinite(raw)) {
            acInput.value = String(info.ac);
            return;
        }
        const value = Math.max(0, Math.round(raw));
        acInput.value = String(value);
        if (value === info.ac) return;
        applyEntityFields(participant.ref, { ac: value });
    });
    acLabel.appendChild(acInput);
    bottom.appendChild(acLabel);

    const hpCheck = el("label", "battle-row-check");
    const hpBox = document.createElement("input");
    hpBox.type = "checkbox";
    hpBox.checked = info.showHp;
    hpBox.title = "Показывать HP игрокам";
    hpBox.addEventListener("change", () => {
        applyEntityFields(participant.ref, {
            showHp: hpBox.checked,
        });
    });
    hpCheck.append(hpBox, document.createTextNode("HP"));
    bottom.appendChild(hpCheck);

    const acCheck = el("label", "battle-row-check");
    const acBox = document.createElement("input");
    acBox.type = "checkbox";
    acBox.checked = info.showAc;
    acBox.title = "Показывать AC игрокам";
    acBox.addEventListener("change", () => {
        applyEntityFields(participant.ref, {
            showAc: acBox.checked,
        });
    });
    acCheck.append(acBox, document.createTextNode("AC"));
    bottom.appendChild(acCheck);

    row.appendChild(bottom);
    return row;
}

function renderList(listEl, participants, emptyText) {
    if (!listEl) return;
    listEl.replaceChildren();

    if (participants.length === 0) {
        listEl.appendChild(
            el("div", "battle-editor-empty", emptyText)
        );
        return;
    }

    for (const participant of participants) {
        listEl.appendChild(createEditorRow(participant));
    }
}

/** Перерисовывает редактор боя из сессии и кэша актёров. */
export function renderBattleEditor() {
    if (!els.editor) return;

    const active = isBattleActive();
    const participants = sessionDoc.participants || [];
    const heroes = participants.filter(
        (item) => item.side !== "enemies"
    );
    const enemies = participants.filter(
        (item) => item.side === "enemies"
    );

    if (els.name) {
        els.name.textContent = active
            ? `Бой · ${participants.length}`
            : "бой не идёт";
    }

    fillMusicSelect();
    fillAddPlayerSelect();

    if (els.enemiesHpToggle) {
        const enemyInfos = enemies
            .map((item) => entityInfo(item.ref))
            .filter(Boolean);
        const allShown =
            enemyInfos.length > 0 &&
            enemyInfos.every((info) => info.showHp);
        els.enemiesHpToggle.disabled = enemyInfos.length === 0;
        els.enemiesHpToggle.textContent = allShown
            ? "скрыть HP врагам"
            : "показать HP врагам";
    }

    if (els.enemiesAcToggle) {
        const enemyInfos = enemies
            .map((item) => entityInfo(item.ref))
            .filter(Boolean);
        const allShown =
            enemyInfos.length > 0 &&
            enemyInfos.every((info) => info.showAc);
        els.enemiesAcToggle.disabled = enemyInfos.length === 0;
        els.enemiesAcToggle.textContent = allShown
            ? "скрыть AC врагам"
            : "показать AC врагам";
    }

    if (els.endButton) {
        els.endButton.disabled = !active;
    }

    renderList(els.heroesList, heroes, "героев нет");
    renderList(els.enemiesList, enemies, "врагов нет");

    updateStatusLabel();
}

// ---------------------------------------------------------------------------
// Действия редактора
// ---------------------------------------------------------------------------

function changeHp(ref, delta) {
    const info = entityInfo(ref);
    if (!info) return;

    const next = Math.min(
        info.hp.max,
        Math.max(0, Math.round(info.hp.current + Number(delta)))
    );
    if (next === info.hp.current) return;

    // Меняем только current: max и temp берутся из свежего файла
    // при сохранении, поэтому чужие правки не затираются.
    applyEntityFields(ref, { hp: { current: next } });
}

function setAllEnemiesField(field) {
    const enemies = sessionDoc.participants.filter(
        (item) => item.side === "enemies"
    );
    const infos = enemies
        .map((item) => ({
            item,
            info: entityInfo(item.ref),
        }))
        .filter((pair) => pair.info);

    if (infos.length === 0) return;

    const allSet = infos.every(
        (pair) => Boolean(pair.info[field])
    );
    const target = !allSet;

    for (const { item } of infos) {
        applyEntityFields(
            item.ref,
            { [field]: target },
            { render: false, notify: false }
        );
    }

    renderBattleEditor();
    notifyChanged("entity");
}

// ---------------------------------------------------------------------------
// Модалка «Бой» из меню токена
// ---------------------------------------------------------------------------

function playersStorageKey() {
    return `${STORAGE_PLAYERS_PREFIX}${campaignId || ""}`;
}

function loadSavedPlayerIds() {
    if (!campaignId) return null;
    try {
        const raw = window.localStorage.getItem(playersStorageKey());
        if (raw === null) return null;
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return null;
        return parsed.filter((id) => typeof id === "string");
    } catch {
        return null;
    }
}

function savePlayerIds(ids) {
    if (!campaignId) return;
    try {
        window.localStorage.setItem(
            playersStorageKey(),
            JSON.stringify([...ids])
        );
    } catch {
        // Хранилище недоступно — не мешаем работать
    }
}

function modalEnemyKey(token) {
    return token && token.ref ? refKey(token.ref) : "";
}

function renderModalConfirm() {
    if (!els.modalConfirm || !modalState) return;

    const total =
        modalState.selectedPlayers.size +
        modalState.selectedEnemies.size;
    els.modalConfirm.disabled = total === 0;
    els.modalConfirm.textContent = isBattleActive()
        ? "Добавить в бой"
        : "Начать бой";
}

function createModalPlayerRow(entry) {
    const label = el("label", "battle-modal-item");

    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = modalState.selectedPlayers.has(entry.id);
    box.addEventListener("change", () => {
        if (box.checked) {
            modalState.selectedPlayers.add(entry.id);
        } else {
            modalState.selectedPlayers.delete(entry.id);
        }
        savePlayerIds(modalState.selectedPlayers);
        renderModalConfirm();
    });
    label.appendChild(box);

    const name = el(
        "span",
        "battle-modal-name",
        entry.name || entry.id
    );
    label.appendChild(name);

    return label;
}

function createModalEnemyRow(token) {
    const label = el("label", "battle-modal-item");

    const box = document.createElement("input");
    box.type = "checkbox";
    const key = modalEnemyKey(token);
    box.checked = modalState.selectedEnemies.has(key);
    box.addEventListener("change", () => {
        if (box.checked) {
            modalState.selectedEnemies.add(key);
        } else {
            modalState.selectedEnemies.delete(key);
        }
        renderModalConfirm();
    });
    label.appendChild(box);
    label.appendChild(makeThumb(token.image, token.name));

    const name = el(
        "span",
        "battle-modal-name",
        token.name || "NPC"
    );
    label.appendChild(name);

    if (token.dead) {
        label.appendChild(el("span", "battle-modal-dead", "мёртв"));
    }

    return label;
}

/** Открывает модалку «Бой» (пункт меню токена «В бой»). */
export function openBattleStartModal(context = {}) {
    if (!campaignId || !els.modal) return;

    closeBattleStartModal();

    const snap = currentSnapshot();
    const players =
        snap && Array.isArray(snap.players)
            ? snap.players.filter((entry) => entry && !entry.error)
            : [];

    const saved = loadSavedPlayerIds();
    const selectedPlayers = new Set(
        saved === null ? players.map((entry) => entry.id) : saved
    );
    // Убираем id, которых больше нет в кампании
    for (const id of Array.from(selectedPlayers)) {
        if (!players.some((entry) => entry.id === id)) {
            selectedPlayers.delete(id);
        }
    }

    const clickedRef =
        context.clickedRef && typeof context.clickedRef === "object"
            ? context.clickedRef
            : null;

    const enemyTokens = Array.isArray(context.enemyTokens)
        ? context.enemyTokens.filter(
              (token) => token && token.ref
          )
        : [];
    const selectedEnemies = new Set();

    if (clickedRef) {
        if (clickedRef.type === "player") {
            // Кликнутый игрок отмечен даже при сохранённом выборе
            selectedPlayers.add(clickedRef.id);
        } else if (clickedRef.type === "instance") {
            const clicked = enemyTokens.find(
                (token) => refEquals(token.ref, clickedRef)
            );
            if (clicked && !clicked.dead) {
                selectedEnemies.add(modalEnemyKey(clicked));
            }
        }
    }

    modalState = {
        campaignId,
        sceneId:
            typeof context.sceneId === "string"
                ? context.sceneId
                : null,
        players,
        enemyTokens,
        selectedPlayers,
        selectedEnemies,
    };

    if (els.modalPlayers) {
        els.modalPlayers.replaceChildren();
        if (players.length === 0) {
            els.modalPlayers.appendChild(
                el("div", "battle-modal-empty", "игроков нет")
            );
        } else {
            for (const entry of players) {
                els.modalPlayers.appendChild(
                    createModalPlayerRow(entry)
                );
            }
        }
    }

    if (els.modalEnemies) {
        els.modalEnemies.replaceChildren();
        if (enemyTokens.length === 0) {
            els.modalEnemies.appendChild(
                el("div", "battle-modal-empty", "NPC-токенов нет")
            );
        } else {
            for (const token of enemyTokens) {
                els.modalEnemies.appendChild(
                    createModalEnemyRow(token)
                );
            }
        }
    }

    renderModalConfirm();
    els.modal.hidden = false;
}

function closeBattleStartModal() {
    modalState = null;
    if (els.modal) els.modal.hidden = true;
    if (els.modalPlayers) els.modalPlayers.replaceChildren();
    if (els.modalEnemies) els.modalEnemies.replaceChildren();
}

function confirmBattleStartModal() {
    if (!modalState) return;

    const items = [];

    for (const entry of modalState.players) {
        if (!modalState.selectedPlayers.has(entry.id)) continue;
        items.push({
            ref: { type: "player", id: entry.id },
            side: "heroes",
        });
    }

    for (const token of modalState.enemyTokens) {
        if (!modalState.selectedEnemies.has(modalEnemyKey(token))) {
            continue;
        }
        items.push({
            ref: { type: token.ref.type, id: token.ref.id },
            side: "enemies",
        });
    }

    const sceneId = modalState.sceneId;
    closeBattleStartModal();

    if (items.length > 0) {
        addParticipants(items, {
            sceneId,
            updateSide: false,
        });
    }
}

// ---------------------------------------------------------------------------
// Перетаскивание карточек из колоды в редактор боя
// ---------------------------------------------------------------------------

function actorPayloadFromDrag(event) {
    if (!event.dataTransfer) return null;

    const text =
        event.dataTransfer.getData("application/x-vtt-actor") ||
        event.dataTransfer.getData("text/plain");
    if (!text) return null;

    try {
        const payload = JSON.parse(text);
        if (!payload || typeof payload !== "object") return null;
        if (
            !["player", "instance", "template"].includes(payload.type) ||
            typeof payload.id !== "string" ||
            !payload.id
        ) {
            return null;
        }
        return payload;
    } catch {
        return null;
    }
}

function onEditorDragOver(event) {
    const types = Array.from(
        (event.dataTransfer && event.dataTransfer.types) || []
    );
    if (
        !types.includes("application/x-vtt-actor") &&
        !types.includes("text/plain")
    ) {
        return;
    }

    event.preventDefault();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "copy";
    }
    if (els.editor) els.editor.classList.add("drag-over");
}

function onEditorDragLeave(event) {
    if (!els.editor) return;
    if (els.editor.contains(event.relatedTarget)) return;
    els.editor.classList.remove("drag-over");
}

function onEditorDrop(event) {
    if (!els.editor) return;

    const payload = actorPayloadFromDrag(event);
    els.editor.classList.remove("drag-over");
    if (!payload) return;

    event.preventDefault();
    void addActorToBattle(payload);
}

// ---------------------------------------------------------------------------
// Инициализация
// ---------------------------------------------------------------------------

function bindEditorEvents() {
    if (!els.editor) return;

    els.editor.addEventListener("dragover", onEditorDragOver);
    els.editor.addEventListener("dragleave", onEditorDragLeave);
    els.editor.addEventListener("drop", onEditorDrop);

    if (els.musicSelect) {
        els.musicSelect.addEventListener("change", () => {
            sessionDoc.music = els.musicSelect.value || null;
            markSessionChanged();
            if (typeof hooks.onBattleMusicChanged === "function") {
                hooks.onBattleMusicChanged(sessionDoc.music);
            }
        });
    }

    if (els.addPlayerSelect) {
        els.addPlayerSelect.addEventListener("change", () => {
            const id = els.addPlayerSelect.value;
            els.addPlayerSelect.value = "";
            if (!id) return;
            addParticipants(
                [
                    {
                        ref: { type: "player", id },
                        side: "heroes",
                    },
                ],
                {
                    sceneId:
                        typeof hooks.getSceneId === "function"
                            ? hooks.getSceneId()
                            : null,
                    updateSide: false,
                }
            );
        });
    }

    if (els.enemiesHpToggle) {
        els.enemiesHpToggle.addEventListener("click", () => {
            setAllEnemiesField("showHp");
        });
    }

    if (els.enemiesAcToggle) {
        els.enemiesAcToggle.addEventListener("click", () => {
            setAllEnemiesField("showAc");
        });
    }

    if (els.endButton) {
        els.endButton.addEventListener("click", endBattle);
    }
}

function bindModalEvents() {
    if (!els.modal) return;

    if (els.modalConfirm) {
        els.modalConfirm.addEventListener(
            "click",
            confirmBattleStartModal
        );
    }
    if (els.modalCancel) {
        els.modalCancel.addEventListener(
            "click",
            closeBattleStartModal
        );
    }
    if (els.modalClose) {
        els.modalClose.addEventListener(
            "click",
            closeBattleStartModal
        );
    }

    els.modal.addEventListener("pointerdown", (event) => {
        if (event.target === els.modal) {
            closeBattleStartModal();
        }
    });

    window.addEventListener("keydown", (event) => {
        if (event.key !== "Escape" || !modalState) return;
        event.preventDefault();
        closeBattleStartModal();
    });
}

/**
 * Инициализация боевого модуля.
 * options:
 *   getSceneId() — id сцены предпросмотра
 *   onBattleChanged(resolved, info) — пересобрали состояние боя
 *   onParticipantsAdded(resolved, info) — добавили участников
 *   onBattleEnded(info) — нажали «конец боя»
 *   onBattleMusicChanged(track) — выбрали музыку боя
 */
export function initBattle(options = {}) {
    if (options && typeof options === "object") {
        if (typeof options.getSceneId === "function") {
            hooks.getSceneId = options.getSceneId;
        }
        if (typeof options.onBattleChanged === "function") {
            hooks.onBattleChanged = options.onBattleChanged;
        }
        if (typeof options.onParticipantsAdded === "function") {
            hooks.onParticipantsAdded = options.onParticipantsAdded;
        }
        if (typeof options.onBattleEnded === "function") {
            hooks.onBattleEnded = options.onBattleEnded;
        }
        if (typeof options.onBattleMusicChanged === "function") {
            hooks.onBattleMusicChanged = options.onBattleMusicChanged;
        }
    }

    if (initialized) return;
    initialized = true;

    els.editor = document.getElementById("battle-editor");
    els.name = document.getElementById("battle-editor-name");
    els.saveIndicator = document.getElementById(
        "battle-save-indicator"
    );
    els.musicSelect = document.getElementById(
        "battle-music-select"
    );
    els.enemiesHpToggle = document.getElementById(
        "enemies-hp-toggle"
    );
    els.enemiesAcToggle = document.getElementById(
        "enemies-ac-toggle"
    );
    els.addPlayerSelect = document.getElementById(
        "battle-add-player-select"
    );
    els.endButton = document.getElementById("battle-end-btn");
    els.heroesList = document.getElementById("battle-heroes-list");
    els.enemiesList = document.getElementById(
        "battle-enemies-list"
    );

    els.modal = document.getElementById("battle-start-modal");
    els.modalPlayers = document.getElementById(
        "battle-start-players"
    );
    els.modalEnemies = document.getElementById(
        "battle-start-enemies"
    );
    els.modalConfirm = document.getElementById(
        "battle-start-confirm"
    );
    els.modalCancel = document.getElementById(
        "battle-start-cancel"
    );
    els.modalClose = document.getElementById(
        "battle-start-close"
    );

    bindEditorEvents();
    bindModalEvents();
    renderBattleEditor();
}
