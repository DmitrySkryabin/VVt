// Актёры мастера: игроки, экземпляры NPC, шаблоны NPC.
// Модуль работает только с REST API актёров и не трогает состояние эфира.

import {
    getWikiClasses,
    getWikiFeatures,
    getWikiNote,
    getWikiSpells,
    levelTitle,
    openWikiFolder,
    renderWikiNote,
    spellMetaText,
} from "./wiki.js";

const CARD_SAVE_DELAY_MS = 500;

const state = {
    campaignId: null,
    campaignName: "",
    players: [],
    instances: [],
    campaignTemplates: [],
    libraryTemplates: [],
    card: null,
    playersReady: false,
    npcReady: false,
};

const hooks = {
    onActorsChanged: null,
    onAddActorToken: null,
    onStartDialogue: null,
    onAddActorToBattle: null,
};

const els = {};
let initialized = false;
let actorsNotifyTimer = null;

const hpEdits = new Map();
const HP_SAVE_DELAY_MS = 500;

// ---------------------------------------------------------------------------
// Вспомогательные функции
// ---------------------------------------------------------------------------

function el(tag, className = "", text = null) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== null && text !== undefined) {
        node.textContent = String(text);
    }
    return node;
}

function buttonEl(text, className = "actor-small-btn") {
    const node = el("button", className, text);
    node.type = "button";
    return node;
}

function setMessage(node, message, isError = false) {
    if (!node) return;
    if (!message) {
        node.hidden = true;
        node.textContent = "";
        node.classList.remove("error");
        return;
    }
    node.hidden = false;
    node.textContent = message;
    node.classList.toggle("error", Boolean(isError));
}

function clampNumber(value, minimum, maximum) {
    const number = Number(value);
    if (!Number.isFinite(number)) return minimum;
    return Math.min(maximum, Math.max(minimum, Math.round(number)));
}

function finiteNumber(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function hpInfo(hp) {
    if (!hp || typeof hp !== "object") {
        return {
            current: 0,
            max: 0,
            temp: 0,
            percent: 0,
        };
    }
    const current = finiteNumber(hp.current, 0);
    const max = Math.max(0, finiteNumber(hp.max, 0));
    const temp = Math.max(0, finiteNumber(hp.temp, 0));
    const percent = max > 0
        ? Math.max(0, Math.min(100, (current / max) * 100))
        : 0;
    return { current, max, temp, percent };
}

function initialOf(name) {
    const text = typeof name === "string" ? name.trim() : "";
    return text ? text[0].toUpperCase() : "?";
}

function makeThumb(url, name, className = "actor-thumb") {
    const box = el("div", className);
    const fallback = el("span", "actor-thumb-fallback", initialOf(name));
    box.appendChild(fallback);

    if (typeof url === "string" && url) {
        const image = new Image();
        image.alt = "";
        image.onload = () => {
            box.replaceChildren(image);
        };
        image.onerror = () => {
            image.remove();
        };
        image.src = url;
    }
    return box;
}

// Портрет, если файл реально есть; иначе токен; иначе кружок с буквой.
// Флаги hasPortrait/hasToken приходят из API актёров.
function actorPreviewUrl(entry) {
    if (!entry) return null;

    if (
        entry.hasPortrait === undefined &&
        entry.hasToken === undefined
    ) {
        return entry.portrait || entry.token || null;
    }

    if (entry.hasPortrait && entry.portrait) return entry.portrait;
    if (entry.hasToken && entry.token) return entry.token;
    return null;
}

function errorCard(title, message) {
    const card = el("div", "actor-error-card");
    card.appendChild(el("div", "actor-error-title", title));
    card.appendChild(
        el("div", "actor-error-text", message || "Ошибка")
    );
    return card;
}

function emptyText(text) {
    return el("div", "actor-empty", text);
}

function campaignApi(campaignId, suffix) {
    return (
        `/api/campaigns/${encodeURIComponent(campaignId)}${suffix}`
    );
}

async function api(path, options = {}) {
    const request = {
        ...options,
        headers: {
            ...(options.headers || {}),
        },
    };

    if (request.body !== undefined && request.body !== null) {
        request.headers["Content-Type"] = "application/json";
        if (typeof request.body !== "string") {
            request.body = JSON.stringify(request.body);
        }
    }

    const response = await fetch(path, request);
    let data = null;
    try {
        data = await response.json();
    } catch {
        data = null;
    }

    if (!response.ok) {
        const detail =
            data && typeof data.detail === "string"
                ? data.detail
                : `Ошибка ${response.status}`;
        const error = new Error(detail);
        error.status = response.status;
        throw error;
    }

    return data;
}

function templateBySourceAndId(source, id) {
    const list =
        source === "library"
            ? state.libraryTemplates
            : state.campaignTemplates;
    return list.find((item) => item && item.id === id) || null;
}

function templateMeta(entry) {
    const kind =
        entry.kind === "monster"
            ? "монстр"
            : entry.kind === "npc"
              ? "NPC"
              : "—";
    const ac =
        entry.ac === null || entry.ac === undefined
            ? "AC —"
            : `AC ${entry.ac}`;
    const hp =
        entry.hpMax === null || entry.hpMax === undefined
            ? "HP —"
            : `HP ${entry.hpMax}`;
    const speed =
        entry.speed === null || entry.speed === undefined
            ? "скорость —"
            : `${entry.speed} фт`;
    return `${kind} · ${ac} · ${hp} · ${speed}`;
}

// ---------------------------------------------------------------------------
// Инициализация
// ---------------------------------------------------------------------------

/** Снимок кэша для мастера (токены, карточки). */
export function getActorsSnapshot() {
    return {
        campaignId: state.campaignId,
        campaignName: state.campaignName,
        players: state.players,
        instances: state.instances,
        campaignTemplates: state.campaignTemplates,
        libraryTemplates: state.libraryTemplates,
    };
}

function scheduleActorsChanged(reason = "update") {
    if (actorsNotifyTimer !== null) {
        window.clearTimeout(actorsNotifyTimer);
    }
    actorsNotifyTimer = window.setTimeout(() => {
        actorsNotifyTimer = null;
        notifyActorsChanged(reason);
    }, 30);
}

function notifyActorsChanged(reason = "update") {
    if (!hooks.onActorsChanged) return;
    if (!state.playersReady || !state.npcReady) return;

    try {
        hooks.onActorsChanged(getActorsSnapshot(), reason);
    } catch (error) {
        console.error("Ошибка обновления токенов-ссылок:", error);
    }
}

function actorRef(kind, id, extra = {}) {
    return { type: kind, id, ...extra };
}

function startActorDrag(event, payload) {
    if (!event.dataTransfer) return;
    const text = JSON.stringify(payload);
    event.dataTransfer.setData("application/x-vtt-actor", text);
    event.dataTransfer.setData("text/plain", text);
    event.dataTransfer.effectAllowed = "copy";
}

function callAddActorToken(ref) {
    if (typeof hooks.onAddActorToken !== "function") return;
    try {
        hooks.onAddActorToken(ref);
    } catch (error) {
        console.error("Ошибка добавления токена актёра:", error);
    }
}

function callStartDialogue(ref) {
    if (typeof hooks.onStartDialogue !== "function") return;
    try {
        hooks.onStartDialogue(ref);
    } catch (error) {
        console.error("Ошибка запуска диалога:", error);
    }
}

function callAddActorToBattle(payload) {
    if (typeof hooks.onAddActorToBattle !== "function") return;
    try {
        hooks.onAddActorToBattle(payload);
    } catch (error) {
        console.error("Ошибка добавления в бой:", error);
    }
}

export function initActorsDeck(options = {}) {
    if (options && typeof options === "object") {
        if (typeof options.onActorsChanged === "function") {
            hooks.onActorsChanged = options.onActorsChanged;
        }
        if (typeof options.onAddActorToken === "function") {
            hooks.onAddActorToken = options.onAddActorToken;
        }
        if (typeof options.onStartDialogue === "function") {
            hooks.onStartDialogue = options.onStartDialogue;
        }
        if (typeof options.onAddActorToBattle === "function") {
            hooks.onAddActorToBattle = options.onAddActorToBattle;
        }
    }

    if (initialized) return;
    initialized = true;

    els.playersList = document.getElementById("players-list");
    els.playersMessage = document.getElementById("players-message");
    els.playerNewBtn = document.getElementById("player-new-btn");
    els.playersRefreshBtn = document.getElementById(
        "players-refresh-btn"
    );

    els.instancesList = document.getElementById("instances-list");
    els.instancesMessage = document.getElementById(
        "instances-message"
    );
    els.campaignTemplatesList = document.getElementById(
        "campaign-templates-list"
    );
    els.campaignTemplatesMessage = document.getElementById(
        "campaign-templates-message"
    );
    els.libraryTemplatesList = document.getElementById(
        "library-templates-list"
    );
    els.libraryTemplatesMessage = document.getElementById(
        "library-templates-message"
    );
    els.newTemplateBtn = document.getElementById(
        "new-template-btn"
    );
    els.npcRefreshBtn = document.getElementById("npc-refresh-btn");
    els.instanceCount = document.getElementById("instance-count");

    els.actorCard = document.getElementById("actor-card");
    els.actorCardTitle = document.getElementById(
        "actor-card-title"
    );
    els.actorCardSave = document.getElementById("actor-card-save");
    els.actorCardClose = document.getElementById(
        "actor-card-close"
    );
    els.actorCardBody = document.getElementById("actor-card-body");

    els.playerNewBtn.addEventListener("click", () => {
        void createNewPlayer();
    });
    els.playersRefreshBtn.addEventListener("click", () => {
        void refreshPlayers();
    });
    els.npcRefreshBtn.addEventListener("click", () => {
        void refreshNpc();
    });
    els.newTemplateBtn.addEventListener("click", () => {
        void createNewTemplate();
    });
    els.actorCardClose.addEventListener("click", () => {
        closeActorCard();
    });

    document.addEventListener("keydown", (event) => {
        if (event.key !== "Escape") return;
        if (!state.card) return;
        event.preventDefault();
        closeActorCard();
    });

    updateActorControls();
    renderAll();
}

export function setActorsCampaign(campaignId, campaignName = "") {
    if (!initialized) return;

    closeActorCard(true);

    state.campaignId =
        typeof campaignId === "string" && campaignId
            ? campaignId
            : null;
    state.campaignName =
        typeof campaignName === "string" ? campaignName : "";
    state.players = [];
    state.instances = [];
    state.campaignTemplates = [];
    state.libraryTemplates = [];
    state.playersReady = false;
    state.npcReady = false;

    setMessage(els.playersMessage, "");
    setMessage(els.instancesMessage, "");
    setMessage(els.campaignTemplatesMessage, "");
    setMessage(els.libraryTemplatesMessage, "");

    updateActorControls();
    renderAll();

    if (!state.campaignId) return;

    void refreshPlayers();
    void refreshNpc();
}

function updateActorControls() {
    const disabled = !state.campaignId;
    if (els.playerNewBtn) els.playerNewBtn.disabled = disabled;
    if (els.newTemplateBtn) els.newTemplateBtn.disabled = disabled;
    if (els.playersRefreshBtn) {
        els.playersRefreshBtn.disabled = disabled;
    }
    if (els.npcRefreshBtn) els.npcRefreshBtn.disabled = disabled;
    if (els.instanceCount) els.instanceCount.disabled = disabled;
}

function renderAll() {
    renderPlayers();
    renderInstances();
    renderTemplates(
        els.campaignTemplatesList,
        state.campaignTemplates,
        "campaign",
        "шаблонов кампании нет"
    );
    renderTemplates(
        els.libraryTemplatesList,
        state.libraryTemplates,
        "library",
        "в библиотеке пока пусто"
    );
}

// ---------------------------------------------------------------------------
// Загрузка списков
// ---------------------------------------------------------------------------

async function refreshPlayers() {
    const campaignId = state.campaignId;
    if (!campaignId) {
        state.players = [];
        renderPlayers();
        return;
    }

    try {
        const data = await api(
            campaignApi(campaignId, "/players")
        );
        if (state.campaignId !== campaignId) return;
        state.players = Array.isArray(data) ? data : [];
        setMessage(els.playersMessage, "");
        state.playersReady = true;
        renderPlayers();
        scheduleActorsChanged("players");
    } catch (error) {
        if (state.campaignId !== campaignId) return;
        // При ошибке сети не стираем прежний кэш: иначе живые токены
        // на столе выглядели бы «потерянными» и исчезали у игроков.
        state.playersReady = true;
        renderPlayers();
        setMessage(
            els.playersMessage,
            `Не удалось загрузить игроков: ${error.message}`,
            true
        );
        scheduleActorsChanged("players-error");
    }
}

async function refreshNpc() {
    const campaignId = state.campaignId;
    if (!campaignId) {
        state.instances = [];
        state.campaignTemplates = [];
        state.libraryTemplates = [];
        renderAll();
        return;
    }

    try {
        const data = await api(
            campaignApi(campaignId, "/templates")
        );
        if (state.campaignId !== campaignId) return;
        state.campaignTemplates = Array.isArray(data.campaign)
            ? data.campaign
            : [];
        state.libraryTemplates = Array.isArray(data.library)
            ? data.library
            : [];
        setMessage(els.campaignTemplatesMessage, "");
        setMessage(els.libraryTemplatesMessage, "");
    } catch (error) {
        if (state.campaignId !== campaignId) return;
        // Прежний кэш сохраняем — см. комментарий в refreshPlayers
        setMessage(
            els.campaignTemplatesMessage,
            `Не удалось загрузить шаблоны: ${error.message}`,
            true
        );
        setMessage(els.libraryTemplatesMessage, "");
    }

    try {
        const data = await api(
            campaignApi(campaignId, "/instances")
        );
        if (state.campaignId !== campaignId) return;
        state.instances =
            data && Array.isArray(data.instances)
                ? data.instances
                : [];
        setMessage(els.instancesMessage, "");
    } catch (error) {
        if (state.campaignId !== campaignId) return;
        // Прежний кэш сохраняем — см. комментарий в refreshPlayers
        setMessage(
            els.instancesMessage,
            `Не удалось загрузить экземпляры: ${error.message}`,
            true
        );
    }

    state.npcReady = true;
    renderAll();
    scheduleActorsChanged("npc");
}

// ---------------------------------------------------------------------------
// Отрисовка колоды
// ---------------------------------------------------------------------------

function renderPlayers() {
    const list = els.playersList;
    if (!list) return;
    list.replaceChildren();

    if (!state.campaignId) {
        list.appendChild(emptyText("кампания не выбрана"));
        return;
    }
    if (state.players.length === 0) {
        list.appendChild(emptyText("игроков нет"));
        return;
    }

    for (const entry of state.players) {
        if (!entry || typeof entry !== "object") continue;

        if (entry.error) {
            list.appendChild(
                errorCard(entry.name || entry.id, entry.error)
            );
            continue;
        }

        const wrapper = el("div", "actor-deck-item");

        const row = el("button", "actor-row");
        row.type = "button";
        row.draggable = true;
        row.appendChild(
            makeThumb(
                actorPreviewUrl(entry),
                entry.name
            )
        );

        const main = el("div", "actor-row-main");
        main.appendChild(
            el("div", "actor-row-name", entry.name || entry.id)
        );
        const level = finiteNumber(entry.level, 0);
        main.appendChild(
            el(
                "div",
                "actor-row-sub",
                `${entry.class || "—"} · ${level} ур.`
            )
        );

        const hp = hpInfo(entry.hp);
        const bar = el("div", "actor-hp-bar");
        const fill = el("div", "actor-hp-fill");
        fill.style.width = `${hp.percent}%`;
        bar.appendChild(fill);
        main.appendChild(bar);
        main.appendChild(
            el(
                "div",
                "actor-row-sub",
                `HP ${hp.current}/${hp.max}`
            )
        );

        row.appendChild(main);

        if (entry.dead) {
            row.appendChild(el("span", "actor-dead-tag", "мёртв"));
        }

        row.addEventListener("dragstart", (event) => {
            startActorDrag(
                event,
                actorRef("player", entry.id)
            );
        });
        row.addEventListener("click", () => {
            void openPlayerCard(entry);
        });
        wrapper.appendChild(row);

        wrapper.appendChild(
            buildDeckCardActions(
                actorRef("player", entry.id),
                true
            )
        );
        list.appendChild(wrapper);
    }
}

function buildDeckCardActions(ref, withDialogue) {
    const actions = el("div", "actor-deck-actions");

    const mapBtn = buttonEl("на карту");
    mapBtn.title = "Поставить токен в центр камеры";
    mapBtn.addEventListener("click", () => {
        callAddActorToken(ref);
    });
    actions.appendChild(mapBtn);

    if (withDialogue) {
        const dialogueBtn = buttonEl("в диалог");
        dialogueBtn.title = "Загрузить диалог в предпросмотр";
        dialogueBtn.addEventListener("click", () => {
            callStartDialogue(ref);
        });
        actions.appendChild(dialogueBtn);
    }

    const battleBtn = buttonEl("в бой");
    battleBtn.title = "Добавить участника в боевую сессию";
    battleBtn.addEventListener("click", () => {
        callAddActorToBattle(ref);
    });
    actions.appendChild(battleBtn);

    return actions;
}

function renderInstances() {
    const list = els.instancesList;
    if (!list) return;
    list.replaceChildren();

    if (!state.campaignId) {
        list.appendChild(emptyText("кампания не выбрана"));
        return;
    }
    if (state.instances.length === 0) {
        list.appendChild(emptyText("экземпляров нет"));
        return;
    }

    for (const instance of state.instances) {
        if (!instance || typeof instance !== "object") continue;

        const template = state.campaignTemplates.find(
            (item) => item && item.id === instance.template
        );

        const wrapper = el("div", "actor-deck-item");

        const row = el("button", "actor-row");
        row.type = "button";
        row.draggable = true;
        row.appendChild(
            makeThumb(
                actorPreviewUrl(template),
                instance.name || instance.id
            )
        );

        const main = el("div", "actor-row-main");
        main.appendChild(
            el(
                "div",
                "actor-row-name",
                instance.name || instance.id
            )
        );
        const hp = hpInfo(instance.hp);
        main.appendChild(
            el(
                "div",
                "actor-row-sub",
                `HP ${hp.current}/${hp.max}`
            )
        );

        row.appendChild(main);

        if (instance.dead) {
            row.appendChild(el("span", "actor-dead-tag", "мёртв"));
        }

        row.addEventListener("dragstart", (event) => {
            startActorDrag(
                event,
                actorRef("instance", instance.id)
            );
        });
        row.addEventListener("click", () => {
            void openInstanceCard(instance, template);
        });
        wrapper.appendChild(row);
        wrapper.appendChild(
            buildDeckCardActions(
                actorRef("instance", instance.id),
                true
            )
        );
        list.appendChild(wrapper);
    }
}

function renderTemplates(list, templates, source, emptyMessage) {
    if (!list) return;
    list.replaceChildren();

    if (!state.campaignId) {
        list.appendChild(emptyText("кампания не выбрана"));
        return;
    }
    if (templates.length === 0) {
        list.appendChild(emptyText(emptyMessage));
        return;
    }

    for (const entry of templates) {
        if (!entry || typeof entry !== "object") continue;

        if (entry.error) {
            list.appendChild(
                errorCard(entry.name || entry.id, entry.error)
            );
            continue;
        }

        const card = el("div", "actor-template-card");
        card.draggable = true;
        card.addEventListener("dragstart", (event) => {
            startActorDrag(event, {
                type: "template",
                id: entry.id,
                source: entry.source,
            });
        });
        const head = el("div", "actor-template-head");
        head.appendChild(
            makeThumb(
                actorPreviewUrl(entry),
                entry.name
            )
        );

        const info = el("div", "actor-template-info");
        info.appendChild(
            el(
                "div",
                "actor-template-name",
                entry.name || entry.id
            )
        );
        info.appendChild(
            el("div", "actor-template-meta", templateMeta(entry))
        );
        head.appendChild(info);
        card.appendChild(head);

        const actions = el("div", "actor-template-actions");

        const mapBtn = buttonEl("на карту");
        mapBtn.title = "Создать экземпляр и поставить токен";
        mapBtn.addEventListener("click", () => {
            callAddActorToken({
                type: "template",
                id: entry.id,
                source: entry.source,
            });
        });
        actions.appendChild(mapBtn);

        const createBtn = buttonEl("создать экземпляры");
        createBtn.addEventListener("click", () => {
            void createInstancesFromTemplate(entry, createBtn);
        });
        actions.appendChild(createBtn);

        const battleBtn = buttonEl("в бой");
        battleBtn.title = "Создать экземпляр и добавить его в бой";
        battleBtn.addEventListener("click", () => {
            callAddActorToBattle({
                type: "template",
                id: entry.id,
                source: entry.source,
            });
        });
        actions.appendChild(battleBtn);

        if (source === "campaign") {
            const folderBtn = buttonEl("открыть папку");
            folderBtn.addEventListener("click", () => {
                void openFolder(
                    `campaigns/${state.campaignId}`
                    + `/actors/npcs/${entry.id}`
                );
            });
            actions.appendChild(folderBtn);
        } else {
            const importBtn = buttonEl("в кампанию");
            importBtn.addEventListener("click", () => {
                void importLibraryTemplate(entry, importBtn);
            });
            actions.appendChild(importBtn);
        }

        card.appendChild(actions);
        list.appendChild(card);
    }
}

// ---------------------------------------------------------------------------
// Действия над актёрами
// ---------------------------------------------------------------------------

function readInstanceCount() {
    let count = finiteNumber(els.instanceCount.value, 1);
    count = Math.min(200, Math.max(1, Math.round(count)));
    els.instanceCount.value = String(count);
    return count;
}

async function createInstancesFromTemplate(entry, button) {
    if (!state.campaignId || !entry) return;
    const campaignId = state.campaignId;
    const count = readInstanceCount();

    button.disabled = true;
    try {
        const result = await api(
            campaignApi(campaignId, "/instances"),
            {
                method: "POST",
                body: {
                    template: entry.id,
                    source: entry.source,
                    count,
                    name: null,
                },
            }
        );
        await refreshNpc();
        if (state.campaignId !== campaignId) return;
        const created =
            result && Array.isArray(result.created)
                ? result.created.length
                : count;
        setMessage(
            els.instancesMessage,
            `Создано экземпляров: ${created}`
        );
    } catch (error) {
        setMessage(
            els.instancesMessage,
            `Не удалось создать экземпляры: ${error.message}`,
            true
        );
    } finally {
        if (button.isConnected) button.disabled = false;
    }
}

async function importLibraryTemplate(entry, button) {
    if (!state.campaignId || !entry) return;
    const campaignId = state.campaignId;

    button.disabled = true;
    try {
        let newId = null;
        try {
            await api(
                campaignApi(
                    campaignId,
                    "/templates/import"
                ),
                {
                    method: "POST",
                    body: { id: entry.id, newId: null },
                }
            );
        } catch (error) {
            if (error.status !== 409) throw error;

            const suggested = `${entry.id}-2`;
            const answer = window.prompt(
                "Шаблон с таким id уже есть в кампании.\n"
                + "Введите новый id (латиница, цифры, - и _):",
                suggested
            );
            if (answer === null) return;
            newId = answer.trim();
            if (!newId) return;

            await api(
                campaignApi(
                    campaignId,
                    "/templates/import"
                ),
                {
                    method: "POST",
                    body: { id: entry.id, newId },
                }
            );
        }

        await refreshNpc();
        if (state.campaignId !== campaignId) return;
        setMessage(
            els.campaignTemplatesMessage,
            newId
                ? `Шаблон скопирован как «${newId}»`
                : `Шаблон «${entry.name || entry.id}» скопирован в кампанию`
        );
    } catch (error) {
        window.alert(
            `Не удалось скопировать шаблон: ${error.message}`
        );
    } finally {
        if (button.isConnected) button.disabled = false;
    }
}

async function createNewPlayer() {
    if (!state.campaignId) return;
    const campaignId = state.campaignId;

    const name = window.prompt("Имя игрока");
    if (name === null) return;
    if (!name.trim()) {
        window.alert("Имя игрока не может быть пустым");
        return;
    }

    const clazz = window.prompt("Класс игрока", "");
    if (clazz === null) return;

    const levelText = window.prompt("Уровень", "1");
    if (levelText === null) return;
    const level = Math.min(
        99, Math.max(1, Math.round(finiteNumber(levelText, 1)))
    );

    try {
        const created = await api(
            campaignApi(campaignId, "/players"),
            {
                method: "POST",
                body: {
                    name: name.trim(),
                    class: clazz.trim(),
                    level,
                },
            }
        );
        await refreshPlayers();
        if (state.campaignId !== campaignId) return;

        const entry = state.players.find(
            (item) => item && item.id === created.id
        );
        if (entry) {
            void openPlayerCard(entry);
        }
    } catch (error) {
        setMessage(
            els.playersMessage,
            `Не удалось создать игрока: ${error.message}`,
            true
        );
    }
}

async function createNewTemplate() {
    if (!state.campaignId) return;
    const campaignId = state.campaignId;

    const name = window.prompt("Название шаблона NPC");
    if (name === null) return;
    if (!name.trim()) {
        window.alert("Название шаблона не может быть пустым");
        return;
    }

    const kindText = window.prompt(
        "Тип шаблона: monster или npc",
        "monster"
    );
    if (kindText === null) return;
    const kind = kindText.trim().toLowerCase();
    if (!["monster", "npc"].includes(kind)) {
        window.alert("Тип должен быть monster или npc");
        return;
    }

    try {
        await api(campaignApi(campaignId, "/templates"), {
            method: "POST",
            body: { name: name.trim(), kind },
        });
        await refreshNpc();
        if (state.campaignId !== campaignId) return;
        setMessage(
            els.campaignTemplatesMessage,
            "Шаблон создан. Отредактируйте npc.json и statblock.md "
            + "в его папке, затем нажмите «обновить списки»."
        );
    } catch (error) {
        setMessage(
            els.campaignTemplatesMessage,
            `Не удалось создать шаблон: ${error.message}`,
            true
        );
    }
}

async function openFolder(path) {
    try {
        await api("/api/open-folder", {
            method: "POST",
            body: { path },
        });
    } catch (error) {
        window.alert(
            `Не удалось открыть папку: ${error.message}`
        );
    }
}

// ---------------------------------------------------------------------------
// Карточка
// ---------------------------------------------------------------------------

function setCardSaveState(text, className = "") {
    if (!els.actorCardSave) return;
    els.actorCardSave.textContent = text;
    els.actorCardSave.classList.remove(
        "saving",
        "saved",
        "error"
    );
    if (className) {
        els.actorCardSave.classList.add(className);
    }
}

function updateCardTitle() {
    const card = state.card;
    if (!card || !els.actorCardTitle) return;
    const name = card.data && card.data.name
        ? String(card.data.name)
        : card.id;
    els.actorCardTitle.textContent =
        card.type === "player"
            ? `Игрок: ${name}`
            : `NPC: ${name}`;
}

function markCardDirty() {
    const card = state.card;
    if (!card) return;
    card.dirty = true;
    card.revision += 1;
    setCardSaveState("сохраняется…", "saving");
    scheduleCardSave(card);
}

function scheduleCardSave(card, delay = CARD_SAVE_DELAY_MS) {
    if (!card) return;
    if (card.saveTimer) {
        window.clearTimeout(card.saveTimer);
    }
    card.saveTimer = window.setTimeout(() => {
        card.saveTimer = null;
        void saveCard(card);
    }, delay);
}

function cardSavePath(card) {
    if (!card || !card.campaignId) return null;
    if (card.type === "player") {
        return campaignApi(
            card.campaignId,
            `/players/${encodeURIComponent(card.id)}`
        );
    }
    return campaignApi(
        card.campaignId,
        `/instances/${encodeURIComponent(card.id)}`
    );
}

async function saveCard(card) {
    if (!card) return;
    if (card.saving) {
        card.dirty = true;
        return;
    }
    if (!card.dirty) return;

    const path = cardSavePath(card);
    if (!path) return;

    card.saving = true;
    card.dirty = false;
    const revision = card.revision;
    const snapshot = structuredClone(card.data);

    try {
        await api(path, {
            method: "PUT",
            body: snapshot,
        });

        card.saving = false;
        if (card.revision === revision) {
            card.dirty = false;
            if (state.card === card) {
                setCardSaveState("сохранено", "saved");
            }
        } else {
            card.dirty = true;
            if (state.card === card) {
                setCardSaveState("сохраняется…", "saving");
            }
            scheduleCardSave(card);
        }

        // Держим карточки колоды в актуальном состоянии
        if (state.campaignId === card.campaignId) {
            if (card.type === "player") {
                void refreshPlayers();
            } else {
                void refreshNpc();
            }
        }
    } catch (error) {
        card.saving = false;
        card.dirty = true;
        if (state.card === card) {
            setCardSaveState("ошибка сохранения", "error");
        }
    }
}

function closeActorCard(flush = true) {
    const card = state.card;
    if (!card) return;

    if (card.saveTimer) {
        window.clearTimeout(card.saveTimer);
        card.saveTimer = null;
    }

    if (flush && card.dirty) {
        void saveCard(card);
    }

    state.card = null;
    if (els.actorCard) els.actorCard.hidden = true;
    if (els.actorCardBody) {
        els.actorCardBody.replaceChildren();
    }
    setCardSaveState("");
}

function openCardShell({
    type,
    id,
    campaignId,
    data,
    titleName,
    imageUrl,
    subtitle,
    focusSpells = false,
}) {
    const card = {
        type,
        id,
        campaignId,
        data,
        dirty: false,
        saving: false,
        revision: 0,
        saveTimer: null,
        focusSpells: Boolean(focusSpells),
        wikiAnchor: null,
        spellsSection: null,
        featuresHost: null,
        featuresSection: null,
    };

    state.card = card;

    if (els.actorCardTitle) {
        els.actorCardTitle.textContent =
            type === "player"
                ? `Игрок: ${titleName}`
                : `NPC: ${titleName}`;
    }
    setCardSaveState("сохранено", "saved");

    if (els.actorCardBody) {
        els.actorCardBody.replaceChildren();

        const top = el("div", "actor-card-top");
        top.appendChild(
            makeThumb(
                imageUrl,
                titleName,
                "actor-card-image"
            )
        );
        const info = el("div", "actor-card-top-info");
        info.appendChild(
            el("div", "actor-subline", subtitle || "")
        );

        const nameInput = el("input", "actor-input");
        nameInput.type = "text";
        nameInput.value =
            typeof data.name === "string" ? data.name : "";
        nameInput.placeholder = "Имя";
        nameInput.addEventListener("input", () => {
            data.name = nameInput.value;
            updateCardTitle();
            markCardDirty();
        });
        info.appendChild(nameInput);
        top.appendChild(info);
        els.actorCardBody.appendChild(top);

        if (type === "player") {
            buildPlayerCardBody(card, data);
        } else {
            buildInstanceCardBody(card, data);
        }
    }

    if (els.actorCard) els.actorCard.hidden = false;

    if (card.focusSpells && card.spellsSection) {
        window.setTimeout(() => {
            if (state.card !== card || !card.spellsSection) return;
            card.spellsSection.scrollIntoView({
                block: "start",
                behavior: "smooth",
            });
        }, 60);
    }
}

function buildPlayerCardBody(card, data) {
    const body = els.actorCardBody;
    if (!body) return;

    if (!data.hp || typeof data.hp !== "object") {
        data.hp = { current: 0, max: 0, temp: 0 };
    }
    if (!data.abilities || typeof data.abilities !== "object") {
        data.abilities = {};
    }
    normalizePlayerWikiData(data);

    const classRow = el("div", "actor-grid-2");
    classRow.appendChild(
        textField("Класс", data.class, (value) => {
            data.class = value;
            markCardDirty();
        })
    );
    const levelField = numberField(
        "Уровень",
        data.level,
        (value) => {
            data.level = value;
            markCardDirty();
        },
        { min: 1, max: 99, step: 1 }
    );
    classRow.appendChild(levelField);
    body.appendChild(classRow);

    body.appendChild(buildWikiClassRow(card, data));

    // Сюда вставляется блок «Заклинания»; при смене справочника
    // он пересобирается без перерисовки всей карточки.
    const wikiAnchor = el("div", "actor-wiki-sections");
    card.wikiAnchor = wikiAnchor;
    body.appendChild(wikiAnchor);

    if (data.wikiClass) {
        const spellsSection = buildSpellsSection(card, data, {
            focusSpells: Boolean(card.focusSpells),
        });
        card.spellsSection = spellsSection;
        wikiAnchor.appendChild(spellsSection);
    }

    body.appendChild(buildHpSection(card, data, true));

    const stats = el("div", "actor-grid-3");
    stats.appendChild(
        numberField("AC", data.ac, (value) => {
            data.ac = value;
            markCardDirty();
        })
    );
    stats.appendChild(
        numberField("Скорость", data.speed, (value) => {
            data.speed = value;
            markCardDirty();
        })
    );
    stats.appendChild(
        numberField("Размер", data.size, (value) => {
            data.size = value;
            markCardDirty();
        }, { min: 0, step: 0.25 })
    );
    body.appendChild(stats);

    body.appendChild(buildAbilitiesSection(card, data));

    // Для игроков showHp/showAc по умолчанию включены
    const checks = el("div", "actor-grid-3");
    checks.appendChild(
        checkboxField("мёртв", data.dead, (checked) => {
            data.dead = checked;
            markCardDirty();
        })
    );
    checks.appendChild(
        checkboxField("показывать HP", data.showHp !== false, (checked) => {
            data.showHp = checked;
            markCardDirty();
        })
    );
    checks.appendChild(
        checkboxField("показывать AC", data.showAc !== false, (checked) => {
            data.showAc = checked;
            markCardDirty();
        })
    );
    body.appendChild(checks);

    body.appendChild(
        textareaField("Эффекты", data.effects, (value) => {
            data.effects = value;
            markCardDirty();
        })
    );
    body.appendChild(
        textareaField("Заметки", data.notes, (value) => {
            data.notes = value;
            markCardDirty();
        })
    );

    const featuresHost = el("div", "actor-features-host");
    card.featuresHost = featuresHost;
    body.appendChild(featuresHost);

    const featuresSection = buildFeaturesSection(card, data);
    card.featuresSection = featuresSection;
    featuresHost.appendChild(featuresSection);

    const actions = el("div", "actor-card-actions");

    const mapBtn = buttonEl("на карту", "actor-btn");
    mapBtn.addEventListener("click", () => {
        closeActorCard(true);
        callAddActorToken(actorRef("player", card.id));
    });
    actions.appendChild(mapBtn);

    const dialogueBtn = buttonEl("в диалог", "actor-btn");
    dialogueBtn.addEventListener("click", () => {
        closeActorCard(true);
        callStartDialogue(actorRef("player", card.id));
    });
    actions.appendChild(dialogueBtn);

    const battleBtn = buttonEl("в бой", "actor-btn");
    battleBtn.addEventListener("click", () => {
        closeActorCard(true);
        callAddActorToBattle(actorRef("player", card.id));
    });
    actions.appendChild(battleBtn);

    const folderBtn = buttonEl("открыть папку", "actor-btn");
    folderBtn.addEventListener("click", () => {
        void openFolder(
            `campaigns/${card.campaignId}`
            + `/actors/players/${card.id}`
        );
    });
    actions.appendChild(folderBtn);

    const trashBtn = buttonEl("в корзину", "actor-btn danger");
    trashBtn.addEventListener("click", () => {
        void trashPlayer(card);
    });
    actions.appendChild(trashBtn);
    body.appendChild(actions);
}

// ---------------------------------------------------------------------------
// Вики в карточке игрока
// ---------------------------------------------------------------------------

function normalizePlayerWikiData(data) {
    if (
        typeof data.wikiClass !== "string" ||
        !data.wikiClass.trim()
    ) {
        data.wikiClass = null;
    }

    if (!data.spells || typeof data.spells !== "object") {
        data.spells = {};
    }

    const spells = data.spells;
    if (!Array.isArray(spells.known)) spells.known = [];
    if (!Array.isArray(spells.prepared)) spells.prepared = [];
    if (spells.maxLevel === undefined) spells.maxLevel = null;
    if (spells.prepLimit === undefined) spells.prepLimit = null;

    if (!Array.isArray(data.features)) data.features = [];
}

function buildWikiClassRow(card, data) {
    const wrap = el("div", "actor-wiki-row");
    const label = el("label", "actor-field");
    label.appendChild(el("span", "", "справочник класса"));

    const select = el("select", "actor-input");

    const fillOptions = (classes) => {
        const current = data.wikiClass;
        select.replaceChildren();

        const none = document.createElement("option");
        none.value = "";
        none.textContent = "— нет —";
        select.appendChild(none);

        let found = false;
        for (const item of classes) {
            if (!item || typeof item.id !== "string") continue;
            const option = document.createElement("option");
            option.value = item.id;
            option.textContent = item.id;
            select.appendChild(option);
            if (item.id === current) found = true;
        }

        if (current && !found) {
            const option = document.createElement("option");
            option.value = current;
            option.textContent = `${current} (нет в списке)`;
            select.appendChild(option);
        }

        select.value = current || "";
    };

    fillOptions([]);
    select.addEventListener("change", () => {
        data.wikiClass = select.value || null;
        markCardDirty();
        refreshWikiSections(card);
    });
    label.appendChild(select);
    wrap.appendChild(label);

    const buttons = el("div", "actor-wiki-buttons");
    const folderBtn = buttonEl("wiki в проводнике", "actor-small-btn");
    folderBtn.title = "Открыть общую папку wiki/";
    folderBtn.addEventListener("click", () => {
        openWikiFolder().catch((error) => {
            window.alert(
                `Не удалось открыть папку wiki: ${error.message}`
            );
        });
    });
    buttons.appendChild(folderBtn);
    wrap.appendChild(buttons);

    const note = el("div", "actor-subline");
    note.hidden = true;
    wrap.appendChild(note);

    getWikiClasses()
        .then((classes) => {
            if (state.card !== card || !select.isConnected) return;
            fillOptions(Array.isArray(classes) ? classes : []);
        })
        .catch((error) => {
            if (state.card !== card || !select.isConnected) return;
            note.hidden = false;
            note.textContent = `вики недоступна: ${error.message}`;
        });

    return wrap;
}

// Пересобирает зависящие от класса блоки без перерисовки всей карточки.
function refreshWikiSections(card) {
    const data = card.data;
    if (!card.wikiAnchor || !card.wikiAnchor.isConnected) return;

    card.wikiAnchor.replaceChildren();
    card.spellsSection = null;

    if (data.wikiClass) {
        const section = buildSpellsSection(card, data, {
            focusSpells: false,
        });
        card.spellsSection = section;
        card.wikiAnchor.appendChild(section);
    }

    if (card.featuresHost && card.featuresHost.isConnected) {
        const section = buildFeaturesSection(card, data);
        card.featuresSection = section;
        card.featuresHost.replaceChildren(section);
    }
}

// Числовое поле, где пустое значение означает null.
function nullableNumberField(labelText, value, onChange, options = {}) {
    const label = el("label", "actor-field");
    label.appendChild(el("span", "", labelText));

    const input = el("input", "actor-input");
    input.type = "number";
    if (options.min !== undefined) input.min = String(options.min);
    if (options.max !== undefined) input.max = String(options.max);
    if (options.step !== undefined) input.step = String(options.step);
    input.value =
        value !== null &&
        value !== undefined &&
        Number.isFinite(Number(value))
            ? String(value)
            : "";

    input.addEventListener("change", () => {
        if (input.value.trim() === "") {
            input.value = "";
            onChange(null);
            return;
        }

        const raw = Number(input.value);
        if (!Number.isFinite(raw)) {
            input.value = "";
            onChange(null);
            return;
        }

        let next = raw;
        if (options.min !== undefined) {
            next = Math.max(options.min, next);
        }
        if (options.max !== undefined) {
            next = Math.min(options.max, next);
        }
        if (options.step === 1 || options.step === undefined) {
            next = Math.round(next);
        }
        input.value = String(next);
        onChange(next);
    });

    label.appendChild(input);
    return label;
}

function basename(path) {
    if (typeof path !== "string") return "";
    const parts = path.replace(/\\/g, "/").split("/");
    return parts[parts.length - 1] || path;
}

function findWikiEntry(list, path) {
    if (!Array.isArray(list)) return null;
    return (
        list.find(
            (entry) =>
                entry && entry.path === path
        ) || null
    );
}

function buildSpellsSection(card, data, { focusSpells = false } = {}) {
    const section = el("section", "actor-card-section spell-section");
    const ui = {
        spells: [],
        loading: true,
        error: null,
        notes: new Map(),
        prepared: new Set(
            (Array.isArray(data.spells.prepared)
                ? data.spells.prepared
                : []
            ).filter((id) => typeof id === "string")
        ),
        onlyPrepared: Boolean(focusSpells),
        search: "",
        hideCantrips: false,
        generation: 0,
    };

    const head = el("div", "spell-section-head");
    head.appendChild(el("div", "actor-section-title", "Заклинания"));
    const counter = el("span", "spell-counter", "");
    head.appendChild(counter);

    const refreshBtn = buttonEl("обновить", "actor-small-btn");
    refreshBtn.title = "Перечитать заклинания из вики";
    head.appendChild(refreshBtn);
    section.appendChild(head);

    const fields = el("div", "spell-fields");
    fields.appendChild(
        nullableNumberField(
            "макс. уровень ячеек",
            data.spells.maxLevel,
            (value) => {
                data.spells.maxLevel = value;
                markCardDirty();
                renderList();
            },
            { min: 0, step: 1 }
        )
    );
    fields.appendChild(
        nullableNumberField(
            "лимит подготовленных",
            data.spells.prepLimit,
            (value) => {
                data.spells.prepLimit = value;
                markCardDirty();
                updateCounter();
            },
            { min: 0, step: 1 }
        )
    );
    section.appendChild(fields);

    const filters = el("div", "spell-filters");
    const searchInput = el("input", "spell-search");
    searchInput.type = "search";
    searchInput.placeholder = "поиск по названию";
    searchInput.addEventListener("input", () => {
        ui.search = searchInput.value;
        renderList();
    });
    filters.appendChild(searchInput);

    const onlyLabel = el("label", "spell-filter-check");
    const onlyBox = document.createElement("input");
    onlyBox.type = "checkbox";
    onlyBox.checked = ui.onlyPrepared;
    onlyBox.addEventListener("change", () => {
        ui.onlyPrepared = onlyBox.checked;
        renderList();
    });
    onlyLabel.append(onlyBox, document.createTextNode("только подготовленные"));
    filters.appendChild(onlyLabel);

    const cantripBtn = buttonEl("скрыть заговоры", "actor-small-btn");
    cantripBtn.addEventListener("click", () => {
        ui.hideCantrips = !ui.hideCantrips;
        cantripBtn.textContent = ui.hideCantrips
            ? "показать заговоры"
            : "скрыть заговоры";
        renderList();
    });
    filters.appendChild(cantripBtn);
    section.appendChild(filters);

    const list = el("div", "actor-spells-list");
    section.appendChild(list);

    const updateCounter = () => {
        const limit =
            data.spells.prepLimit !== null &&
            data.spells.prepLimit !== undefined &&
            Number.isFinite(Number(data.spells.prepLimit))
                ? Math.max(0, Math.round(Number(data.spells.prepLimit)))
                : null;
        const count = ui.prepared.size;
        counter.textContent =
            limit === null
                ? `подготовлено ${count}`
                : `подготовлено ${count} / ${limit}`;
        counter.classList.toggle(
            "over",
            limit !== null && count > limit
        );
    };

    const setPrepared = (spellId, prepared) => {
        if (prepared) {
            ui.prepared.add(spellId);
        } else {
            ui.prepared.delete(spellId);
        }

        const current = Array.isArray(data.spells.prepared)
            ? data.spells.prepared
            : [];
        data.spells.prepared = prepared
            ? current.includes(spellId)
                ? current
                : [...current, spellId]
            : current.filter((id) => id !== spellId);

        markCardDirty();
        updateCounter();
    };

    const toggleNote = async (path, nameBtn, noteEl) => {
        const show = noteEl.hidden;
        if (!show) {
            noteEl.hidden = true;
            nameBtn.classList.remove("active");
            return;
        }

        noteEl.hidden = false;
        nameBtn.classList.add("active");

        if (noteEl.dataset.loaded === "1") return;
        noteEl.textContent = "загрузка…";

        try {
            let note = ui.notes.get(path);
            if (!note) {
                note = await getWikiNote(path);
                ui.notes.set(path, note);
            }
            if (!noteEl.isConnected) return;
            renderWikiNote(noteEl, note);
            noteEl.dataset.loaded = "1";
        } catch (error) {
            if (!noteEl.isConnected) return;
            noteEl.replaceChildren(
                el(
                    "div",
                    "wiki-note-error",
                    `Не удалось открыть: ${error.message}`
                )
            );
        }
    };

    const makeRow = (spell) => {
        const spellId = String(spell.id || "");
        const row = el("div", "spell-row");
        const headRow = el("div", "spell-row-head");

        const box = document.createElement("input");
        box.type = "checkbox";
        box.className = "spell-prepared";
        box.checked = ui.prepared.has(spellId);
        box.title = "Подготовлено";
        box.addEventListener("change", () => {
            setPrepared(spellId, box.checked);
            if (ui.onlyPrepared) {
                renderList();
            }
        });
        headRow.appendChild(box);

        const nameBtn = el(
            "button",
            "spell-name",
            spell.name || spellId
        );
        nameBtn.type = "button";
        nameBtn.title = "Показать текст заметки";
        headRow.appendChild(nameBtn);

        if (spell.concentration) {
            const badge = el("span", "spell-badge", "К");
            badge.title = "Концентрация";
            headRow.appendChild(badge);
        }
        if (spell.ritual) {
            const badge = el("span", "spell-badge", "Р");
            badge.title = "Ритуал";
            headRow.appendChild(badge);
        }
        if (spell.error) {
            const errorBadge = el(
                "span",
                "wiki-row-error",
                "ошибка формата"
            );
            errorBadge.title = spell.error;
            headRow.appendChild(errorBadge);
        }
        row.appendChild(headRow);

        const metaText = spellMetaText(spell);
        row.appendChild(
            el(
                "div",
                "spell-row-meta",
                spell.error
                    ? `${spell.error} · ${metaText}`
                    : metaText
            )
        );

        const noteEl = el("div", "spell-note-body");
        noteEl.hidden = true;
        row.appendChild(noteEl);
        nameBtn.addEventListener("click", () => {
            void toggleNote(spell.path, nameBtn, noteEl);
        });

        return row;
    };

    const makeMissingRow = (spellId) => {
        const row = el("div", "spell-row missing");
        const headRow = el("div", "spell-row-head");

        const box = document.createElement("input");
        box.type = "checkbox";
        box.className = "spell-prepared";
        box.checked = true;
        box.title = "Убрать из подготовленных";
        box.addEventListener("change", () => {
            setPrepared(spellId, false);
            renderList();
        });
        headRow.appendChild(box);

        headRow.appendChild(
            el("span", "spell-name", spellId)
        );

        const removeBtn = buttonEl("убрать", "spell-remove-btn");
        removeBtn.addEventListener("click", () => {
            setPrepared(spellId, false);
            renderList();
        });
        headRow.appendChild(removeBtn);
        row.appendChild(headRow);
        row.appendChild(
            el("div", "spell-row-missing-note", "нет в вики")
        );
        return row;
    };

    const renderList = () => {
        if (!list.isConnected) return;
        list.replaceChildren();

        if (ui.loading) {
            list.appendChild(emptyText("загрузка заклинаний…"));
            updateCounter();
            return;
        }

        if (ui.error) {
            list.appendChild(
                el(
                    "div",
                    "wiki-note-error",
                    `Не удалось загрузить заклинания: ${ui.error}`
                )
            );
            updateCounter();
            return;
        }

        const needle = ui.search
            .trim()
            .toLocaleLowerCase("ru");
        const maxLevel =
            data.spells.maxLevel !== null &&
            data.spells.maxLevel !== undefined &&
            Number.isFinite(Number(data.spells.maxLevel))
                ? Math.max(
                      0,
                      Math.round(Number(data.spells.maxLevel))
                  )
                : null;

        const byId = new Map();
        for (const spell of ui.spells) {
            if (!spell || spell.id === undefined) continue;
            byId.set(String(spell.id), spell);
        }

        const visible = ui.spells.filter((spell) => {
            if (!spell || spell.id === undefined) return false;
            const spellId = String(spell.id);
            const level = Number(spell.level) || 0;
            if (ui.onlyPrepared && !ui.prepared.has(spellId)) {
                return false;
            }
            if (ui.hideCantrips && level === 0) return false;
            if (maxLevel !== null && level > maxLevel) return false;
            if (needle) {
                const name = String(
                    spell.name || spell.id || ""
                ).toLocaleLowerCase("ru");
                if (!name.includes(needle)) return false;
            }
            return true;
        });

        const groups = new Map();
        for (const spell of visible) {
            const level = Number(spell.level) || 0;
            if (!groups.has(level)) groups.set(level, []);
            groups.get(level).push(spell);
        }

        const levels = [...groups.keys()].sort((a, b) => a - b);
        for (const level of levels) {
            const details = document.createElement("details");
            details.className = "spell-group";
            details.open = true;
            const summary = document.createElement("summary");
            summary.textContent = levelTitle(level);
            details.appendChild(summary);
            for (const spell of groups.get(level)) {
                details.appendChild(makeRow(spell));
            }
            list.appendChild(details);
        }

        const missing = [...ui.prepared]
            .filter((id) => !byId.has(id))
            .filter((id) => {
                if (!needle) return true;
                return id
                    .toLocaleLowerCase("ru")
                    .includes(needle);
            })
            .sort((a, b) => a.localeCompare(b, "ru"));

        if (missing.length > 0) {
            const details = document.createElement("details");
            details.className = "spell-group";
            details.open = true;
            const summary = document.createElement("summary");
            summary.textContent = "Нет в вики";
            details.appendChild(summary);
            for (const id of missing) {
                details.appendChild(makeMissingRow(id));
            }
            list.appendChild(details);
        }

        if (levels.length === 0 && missing.length === 0) {
            list.appendChild(emptyText("заклинаний нет"));
        }

        updateCounter();
    };

    const loadSpells = async () => {
        const classId = data.wikiClass;
        if (!classId) return;

        const generation = ui.generation + 1;
        ui.generation = generation;
        ui.loading = true;
        ui.error = null;
        renderList();

        try {
            const items = await getWikiSpells(classId);
            if (
                generation !== ui.generation ||
                !section.isConnected ||
                state.card !== card ||
                data.wikiClass !== classId
            ) {
                return;
            }
            ui.spells = Array.isArray(items) ? items : [];
            ui.loading = false;
            renderList();
        } catch (error) {
            if (
                generation !== ui.generation ||
                !section.isConnected ||
                state.card !== card
            ) {
                return;
            }
            ui.loading = false;
            ui.error = error.message;
            renderList();
        }
    };

    refreshBtn.addEventListener("click", () => {
        ui.notes.clear();
        void loadSpells();
    });

    updateCounter();
    void loadSpells();
    return section;
}

function buildFeaturesSection(card, data) {
    const section = el("section", "actor-card-section actor-features-section");
    const ui = {
        wikiFeatures: null,
        loading: false,
        error: null,
        pickerOpen: false,
        notes: new Map(),
        generation: 0,
    };

    const head = el("div", "actor-hp-main");
    head.appendChild(el("div", "actor-section-title", "Способности"));

    const manualBtn = buttonEl("добавить вручную");
    manualBtn.addEventListener("click", () => {
        if (!Array.isArray(data.features)) data.features = [];
        data.features.push({ name: "", description: "" });
        markCardDirty();
        renderFeatures();
    });
    head.appendChild(manualBtn);

    if (data.wikiClass) {
        const wikiBtn = buttonEl("из справочника");
        wikiBtn.title = "Добавить способность из вики";
        wikiBtn.addEventListener("click", () => {
            ui.pickerOpen = !ui.pickerOpen;
            if (
                ui.pickerOpen &&
                ui.wikiFeatures === null &&
                !ui.loading
            ) {
                void loadWikiFeatures();
            }
            renderFeatures();
        });
        head.appendChild(wikiBtn);
    }
    section.appendChild(head);

    const pickerHost = el("div", "feature-picker-host");
    section.appendChild(pickerHost);

    const list = el("div", "actor-list");
    section.appendChild(list);

    const toggleNote = async (path, nameBtn, noteEl) => {
        const show = noteEl.hidden;
        if (!show) {
            noteEl.hidden = true;
            nameBtn.classList.remove("active");
            return;
        }

        noteEl.hidden = false;
        nameBtn.classList.add("active");

        if (noteEl.dataset.loaded === "1") return;
        noteEl.textContent = "загрузка…";

        try {
            let note = ui.notes.get(path);
            if (!note) {
                note = await getWikiNote(path);
                ui.notes.set(path, note);
            }
            if (!noteEl.isConnected) return;
            renderWikiNote(noteEl, note);
            noteEl.dataset.loaded = "1";
        } catch (error) {
            if (!noteEl.isConnected) return;
            noteEl.replaceChildren(
                el(
                    "div",
                    "wiki-note-error",
                    `Не удалось открыть: ${error.message}`
                )
            );
        }
    };

    const renderPicker = () => {
        pickerHost.replaceChildren();
        if (!ui.pickerOpen || !data.wikiClass) return;

        if (ui.loading) {
            pickerHost.appendChild(
                el("div", "actor-subline", "загрузка справочника…")
            );
            return;
        }

        if (ui.error) {
            pickerHost.appendChild(
                el(
                    "div",
                    "wiki-note-error",
                    `Не удалось загрузить способности: ${ui.error}`
                )
            );
            return;
        }

        const all = Array.isArray(ui.wikiFeatures)
            ? ui.wikiFeatures
            : [];
        const used = new Set(
            (Array.isArray(data.features) ? data.features : [])
                .filter(
                    (feature) =>
                        feature &&
                        typeof feature.wiki === "string"
                )
                .map((feature) => feature.wiki)
        );
        const free = all.filter(
            (entry) => entry && !used.has(entry.path)
        );

        if (free.length === 0) {
            pickerHost.appendChild(
                el(
                    "div",
                    "actor-subline",
                    all.length === 0
                        ? "способностей в вики нет"
                        : "все способности из справочника уже добавлены"
                )
            );
            return;
        }

        const box = el("div", "wiki-feature-picker");
        const select = document.createElement("select");
        for (const entry of free) {
            const option = document.createElement("option");
            option.value = entry.path;
            option.textContent =
                entry.level !== null && entry.level !== undefined
                    ? `${entry.name} · ${entry.level} ур.`
                    : entry.name;
            select.appendChild(option);
        }
        box.appendChild(select);

        const addBtn = buttonEl("добавить", "actor-small-btn");
        addBtn.addEventListener("click", () => {
            const entry = findWikiEntry(
                ui.wikiFeatures,
                select.value
            );
            if (!entry) return;
            data.features.push({ wiki: entry.path });
            markCardDirty();
            ui.pickerOpen = false;
            renderFeatures();
        });
        box.appendChild(addBtn);

        const cancelBtn = buttonEl("отмена", "actor-small-btn");
        cancelBtn.addEventListener("click", () => {
            ui.pickerOpen = false;
            renderFeatures();
        });
        box.appendChild(cancelBtn);

        pickerHost.appendChild(box);
    };

    const renderManualFeature = (feature, index) => {
        const row = el("div", "actor-feature");
        const featureHead = el("div", "actor-feature-head");

        const nameInput = el("input", "actor-input");
        nameInput.type = "text";
        nameInput.placeholder = "Название";
        nameInput.value =
            typeof feature.name === "string" ? feature.name : "";
        nameInput.addEventListener("input", () => {
            feature.name = nameInput.value;
            markCardDirty();
        });
        featureHead.appendChild(nameInput);

        const deleteBtn = buttonEl("×", "actor-small-btn danger");
        deleteBtn.title = "Удалить способность";
        deleteBtn.addEventListener("click", () => {
            data.features.splice(index, 1);
            markCardDirty();
            renderFeatures();
        });
        featureHead.appendChild(deleteBtn);
        row.appendChild(featureHead);

        const description = el("textarea", "actor-textarea");
        description.placeholder = "Описание";
        description.rows = 2;
        description.value =
            typeof feature.description === "string"
                ? feature.description
                : "";
        description.addEventListener("input", () => {
            feature.description = description.value;
            markCardDirty();
        });
        row.appendChild(description);
        return row;
    };

    const renderWikiFeature = (feature, index) => {
        const path = feature.wiki;
        const entry = findWikiEntry(ui.wikiFeatures, path);
        const waiting = ui.wikiFeatures === null && ui.loading;
        const missing = !waiting && ui.wikiFeatures !== null && !entry;

        const row = el(
            "div",
            `actor-feature actor-feature-wiki${missing ? " missing" : ""}`
        );
        const featureHead = el("div", "actor-feature-wiki-head");

        const nameBtn = el(
            "button",
            "actor-feature-wiki-name",
            entry ? entry.name : basename(path)
        );
        nameBtn.type = "button";
        nameBtn.title = "Показать текст способности";
        featureHead.appendChild(nameBtn);

        const removeBtn = buttonEl("убрать", "actor-small-btn danger");
        removeBtn.title = "Убрать ссылку (файл в вики останется)";
        removeBtn.addEventListener("click", () => {
            data.features.splice(index, 1);
            markCardDirty();
            renderFeatures();
        });
        featureHead.appendChild(removeBtn);
        row.appendChild(featureHead);

        let metaText = "";
        if (waiting) {
            metaText = "загрузка…";
        } else if (missing) {
            metaText = "нет в вики";
        } else if (entry) {
            metaText =
                entry.level !== null && entry.level !== undefined
                    ? `${entry.level} уровень`
                    : "из справочника";
        }
        if (metaText) {
            row.appendChild(
                el("div", "actor-feature-wiki-meta", metaText)
            );
        }

        const noteEl = el("div", "actor-feature-note");
        noteEl.hidden = true;
        row.appendChild(noteEl);

        nameBtn.addEventListener("click", () => {
            void toggleNote(path, nameBtn, noteEl);
        });

        return row;
    };

    const renderFeatures = () => {
        list.replaceChildren();

        if (!Array.isArray(data.features) || data.features.length === 0) {
            list.appendChild(emptyText("способностей нет"));
            renderPicker();
            return;
        }

        data.features.forEach((feature, index) => {
            if (!feature || typeof feature !== "object") {
                data.features[index] = {
                    name: "",
                    description: "",
                };
                feature = data.features[index];
            }

            if (typeof feature.wiki === "string" && feature.wiki) {
                list.appendChild(renderWikiFeature(feature, index));
            } else {
                list.appendChild(renderManualFeature(feature, index));
            }
        });

        renderPicker();
    };

    const loadWikiFeatures = async () => {
        const classId = data.wikiClass;
        if (!classId) return;

        const generation = ui.generation + 1;
        ui.generation = generation;
        ui.loading = true;
        ui.error = null;
        renderFeatures();

        try {
            const items = await getWikiFeatures(classId);
            if (
                generation !== ui.generation ||
                !section.isConnected ||
                state.card !== card ||
                data.wikiClass !== classId
            ) {
                return;
            }
            ui.wikiFeatures = Array.isArray(items) ? items : [];
            ui.loading = false;
            renderFeatures();
        } catch (error) {
            if (
                generation !== ui.generation ||
                !section.isConnected ||
                state.card !== card
            ) {
                return;
            }
            ui.wikiFeatures = [];
            ui.loading = false;
            ui.error = error.message;
            renderFeatures();
        }
    };

    if (data.wikiClass) {
        void loadWikiFeatures();
    }

    renderFeatures();
    return section;
}

function buildInstanceCardBody(card, data) {
    const body = els.actorCardBody;
    if (!body) return;

    if (!data.hp || typeof data.hp !== "object") {
        data.hp = { current: 0, max: 0 };
    }
    if (!data.abilities || typeof data.abilities !== "object") {
        data.abilities = {};
    }

    body.appendChild(buildHpSection(card, data, false));

    const stats = el("div", "actor-grid-3");
    stats.appendChild(
        numberField("AC", data.ac, (value) => {
            data.ac = value;
            markCardDirty();
        })
    );
    stats.appendChild(
        numberField("Скорость", data.speed, (value) => {
            data.speed = value;
            markCardDirty();
        })
    );
    stats.appendChild(
        numberField("Размер", data.size, (value) => {
            data.size = value;
            markCardDirty();
        }, { min: 0, step: 0.25 })
    );
    body.appendChild(stats);

    body.appendChild(buildAbilitiesSection(card, data));

    body.appendChild(
        textareaField("Эффекты", data.effects, (value) => {
            data.effects = value;
            markCardDirty();
        })
    );

    const checks = el("div", "actor-grid-3");
    checks.appendChild(
        checkboxField("мёртв", data.dead, (checked) => {
            data.dead = checked;
            markCardDirty();
        })
    );
    checks.appendChild(
        checkboxField("показывать HP", data.showHp, (checked) => {
            data.showHp = checked;
            markCardDirty();
        })
    );
    checks.appendChild(
        checkboxField("показывать AC", data.showAc, (checked) => {
            data.showAc = checked;
            markCardDirty();
        })
    );
    body.appendChild(checks);

    const statblockTitle = el(
        "div",
        "actor-section-title",
        "Статблок шаблона"
    );
    body.appendChild(statblockTitle);
    const statblock = el("pre", "actor-statblock", "Загрузка…");
    body.appendChild(statblock);

    const actions = el("div", "actor-card-actions");

    const mapBtn = buttonEl("на карту", "actor-btn");
    mapBtn.addEventListener("click", () => {
        closeActorCard(true);
        callAddActorToken(actorRef("instance", card.id));
    });
    actions.appendChild(mapBtn);

    const dialogueBtn = buttonEl("в диалог", "actor-btn");
    dialogueBtn.addEventListener("click", () => {
        closeActorCard(true);
        callStartDialogue(actorRef("instance", card.id));
    });
    actions.appendChild(dialogueBtn);

    const battleBtn = buttonEl("в бой", "actor-btn");
    battleBtn.addEventListener("click", () => {
        closeActorCard(true);
        callAddActorToBattle(actorRef("instance", card.id));
    });
    actions.appendChild(battleBtn);

    const folderBtn = buttonEl("открыть папку шаблона", "actor-btn");
    folderBtn.addEventListener("click", () => {
        if (!data.template) return;
        void openFolder(
            `campaigns/${card.campaignId}`
            + `/actors/npcs/${data.template}`
        );
    });
    actions.appendChild(folderBtn);

    const trashBtn = buttonEl("в корзину", "actor-btn danger");
    trashBtn.addEventListener("click", () => {
        void trashInstance(card);
    });
    actions.appendChild(trashBtn);
    body.appendChild(actions);

    if (data.template && card.campaignId) {
        void loadInstanceStatblock(
            card,
            data.template,
            statblock
        );
    } else {
        statblock.textContent = "Шаблон экземпляра не указан";
    }
}

function textField(labelText, value, onInput) {
    const label = el("label", "actor-field");
    label.appendChild(el("span", "", labelText));
    const input = el("input", "actor-input");
    input.type = "text";
    input.value = typeof value === "string" ? value : "";
    input.addEventListener("input", () => {
        onInput(input.value);
    });
    label.appendChild(input);
    return label;
}

function numberField(labelText, value, onInput, options = {}) {
    const label = el("label", "actor-field");
    label.appendChild(el("span", "", labelText));
    const input = el("input", "actor-input");
    input.type = "number";
    if (options.min !== undefined) input.min = String(options.min);
    if (options.max !== undefined) input.max = String(options.max);
    if (options.step !== undefined) input.step = String(options.step);
    input.value =
        value !== null &&
        value !== undefined &&
        Number.isFinite(Number(value))
            ? String(value)
            : "";

    input.addEventListener("change", () => {
        const raw = Number(input.value);
        if (!Number.isFinite(raw)) return;
        let value = raw;
        if (options.min !== undefined) {
            value = Math.max(options.min, value);
        }
        if (options.max !== undefined) {
            value = Math.min(options.max, value);
        }
        if (options.step === 1 || options.step === undefined) {
            value = Math.round(value);
        }
        input.value = String(value);
        onInput(value);
    });
    label.appendChild(input);
    return label;
}

function textareaField(labelText, value, onInput) {
    const label = el("label", "actor-field");
    label.appendChild(el("span", "", labelText));
    const textarea = el("textarea", "actor-textarea");
    textarea.value = typeof value === "string" ? value : "";
    textarea.addEventListener("input", () => {
        onInput(textarea.value);
    });
    label.appendChild(textarea);
    return label;
}

function checkboxField(labelText, checked, onChange) {
    const label = el("label", "actor-check");
    const input = el("input");
    input.type = "checkbox";
    input.checked = Boolean(checked);
    input.addEventListener("change", () => {
        onChange(input.checked);
    });
    label.appendChild(input);
    label.appendChild(el("span", "", labelText));
    return label;
}

function buildHpSection(card, data, withTemp) {
    const section = el("section", "actor-card-section");
    section.appendChild(el("div", "actor-section-title", "HP"));

    const main = el("div", "actor-hp-main");
    const currentEl = el("span", "actor-hp-number", "0");
    const separator = el("span", "actor-hp-sep", "/");
    const maxEl = el("span", "actor-hp-number", "0");
    main.appendChild(currentEl);
    main.appendChild(separator);
    main.appendChild(maxEl);

    if (withTemp) {
        const tempEl = el("span", "actor-subline", "temp 0");
        main.appendChild(tempEl);
        main.dataset.tempLabel = "1";
        main._tempEl = tempEl;
    }
    section.appendChild(main);

    const bar = el("div", "actor-hp-bar-large");
    const barFill = el("div");
    bar.appendChild(barFill);
    section.appendChild(bar);

    const actions = el("div", "actor-hp-actions");
    const setRow = el("div", "actor-hp-set");
    const setInput = el("input");
    setInput.type = "number";
    setInput.step = "1";
    setInput.placeholder = "изменить на N";
    const applyBtn = buttonEl("применить");
    setRow.appendChild(setInput);
    setRow.appendChild(applyBtn);
    section.appendChild(actions);
    section.appendChild(setRow);

    const updateUi = () => {
        const hp = hpInfo(data.hp);
        currentEl.textContent = String(hp.current);
        maxEl.textContent = String(hp.max);
        barFill.style.width = `${hp.percent}%`;
        bar.classList.toggle("dead", hp.current <= 0);
        if (withTemp) {
            const tempEl = main._tempEl;
            if (tempEl) {
                tempEl.textContent = `temp ${hp.temp}`;
            }
        }
    };

    const setCurrent = (value) => {
        const hp = hpInfo(data.hp);
        data.hp.current = Math.min(
            hp.max,
            Math.max(0, Math.round(value))
        );
        updateUi();
        markCardDirty();
    };

    const change = (delta) => {
        const hp = hpInfo(data.hp);
        setCurrent(hp.current + delta);
    };

    for (const delta of [-5, -1, 1, 5]) {
        const btn = buttonEl(String(delta > 0 ? `+${delta}` : delta));
        btn.addEventListener("click", () => change(delta));
        actions.appendChild(btn);
    }

    const healBtn = buttonEl("полное исцеление");
    healBtn.addEventListener("click", () => {
        const hp = hpInfo(data.hp);
        data.hp.current = hp.max;
        if (withTemp) data.hp.temp = 0;
        updateUi();
        markCardDirty();
    });
    actions.appendChild(healBtn);

    applyBtn.addEventListener("click", () => {
        const raw = Number(setInput.value);
        if (!Number.isFinite(raw)) return;
        setCurrent(raw);
        setInput.value = "";
    });
    setInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            event.preventDefault();
            applyBtn.click();
        }
    });

    const fields = el("div", "actor-grid-2");
    fields.appendChild(
        numberField("Макс. HP", data.hp.max, (value) => {
            data.hp.max = Math.max(0, Math.round(value));
            if (finiteNumber(data.hp.current, 0) > data.hp.max) {
                data.hp.current = data.hp.max;
            }
            updateUi();
            markCardDirty();
        }, { min: 0, step: 1 })
    );

    if (withTemp) {
        fields.appendChild(
            numberField("Temp HP", data.hp.temp, (value) => {
                data.hp.temp = Math.max(
                    0,
                    Math.round(value)
                );
                updateUi();
                markCardDirty();
            }, { min: 0, step: 1 })
        );
    }
    section.appendChild(fields);

    updateUi();
    return section;
}

function buildAbilitiesSection(card, data) {
    const section = el("section", "actor-card-section");
    section.appendChild(
        el("div", "actor-section-title", "Характеристики")
    );
    const grid = el("div", "actor-abilities");

    for (const [key, label] of [
        ["str", "СИЛ"],
        ["dex", "ЛОВ"],
        ["con", "ТЕЛ"],
        ["int", "ИНТ"],
        ["wis", "МДР"],
        ["cha", "ХАР"],
    ]) {
        grid.appendChild(
            numberField(
                label,
                data.abilities[key],
                (value) => {
                    data.abilities[key] = value;
                    markCardDirty();
                },
                { step: 1 }
            )
        );
    }

    section.appendChild(grid);
    return section;
}

async function loadInstanceStatblock(card, templateId, node) {
    if (!node) return;
    try {
        const data = await api(
            campaignApi(
                card.campaignId,
                `/templates/${encodeURIComponent(templateId)}`
            ) + "?source=campaign"
        );
        if (state.card !== card || !node.isConnected) return;
        const text =
            data && typeof data.statblockText === "string"
                ? data.statblockText
                : "";
        node.textContent = text || "Статблок пуст";
    } catch {
        if (state.card === card && node.isConnected) {
            node.textContent = "Не удалось загрузить статблок";
        }
    }
}

async function openPlayerCard(entry, options = {}) {
    if (!state.campaignId || !entry) return;
    const campaignId = state.campaignId;

    try {
        const data = await api(
            campaignApi(
                campaignId,
                `/players/${encodeURIComponent(entry.id)}`
            )
        );
        if (state.campaignId !== campaignId) return;
        if (!data || typeof data !== "object") {
            throw new Error("Пустой ответ player.json");
        }

        // У старых игроков этих полей нет — по умолчанию включены.
        // При следующем сохранении карточки они запишутся в player.json.
        if (data.showHp === undefined) data.showHp = true;
        if (data.showAc === undefined) data.showAc = true;
        normalizePlayerWikiData(data);

        closeActorCard(true);
        if (state.campaignId !== campaignId) return;

        const imageUrl = actorPreviewUrl(entry);
        const name =
            typeof data.name === "string" && data.name
                ? data.name
                : entry.name || entry.id;

        openCardShell({
            type: "player",
            id: entry.id,
            campaignId,
            data,
            titleName: name,
            imageUrl,
            subtitle: [data.class, data.level ? `${data.level} ур.` : ""]
                .filter(Boolean)
                .join(" · "),
            focusSpells: Boolean(options.focusSpells),
        });
    } catch (error) {
        setMessage(
            els.playersMessage,
            `Не удалось открыть игрока: ${error.message}`,
            true
        );
    }
}

async function openInstanceCard(instance, templateEntry) {
    if (!state.campaignId || !instance) return;
    const campaignId = state.campaignId;

    try {
        const document = await api(
            campaignApi(campaignId, "/instances")
        );
        if (state.campaignId !== campaignId) return;

        const fresh = Array.isArray(document.instances)
            ? document.instances.find(
                  (item) =>
                      item &&
                      item.id === instance.id
              )
            : null;
        if (!fresh) {
            throw new Error("Экземпляр не найден");
        }

        const template =
            templateEntry ||
            state.campaignTemplates.find(
                (item) =>
                    item && item.id === fresh.template
            );

        closeActorCard(true);
        if (state.campaignId !== campaignId) return;

        openCardShell({
            type: "instance",
            id: fresh.id,
            campaignId,
            data: fresh,
            titleName: fresh.name || fresh.id,
            imageUrl: actorPreviewUrl(template),
            subtitle: template
                ? templateMeta(template)
                : "шаблон не найден",
        });
    } catch (error) {
        setMessage(
            els.instancesMessage,
            `Не удалось открыть экземпляр: ${error.message}`,
            true
        );
    }
}

// ---------------------------------------------------------------------------
// Сервис для мастерской карты и меню токенов
// ---------------------------------------------------------------------------

function findPlayerById(id) {
    return (
        state.players.find(
            (entry) => entry && entry.id === id
        ) || null
    );
}

function findInstanceById(id) {
    return (
        state.instances.find(
            (instance) => instance && instance.id === id
        ) || null
    );
}

function findCampaignTemplate(id) {
    return (
        state.campaignTemplates.find(
            (entry) => entry && entry.id === id
        ) || null
    );
}

/** Текст диалога для сущности (пути картинок — относительно кампании). */
export function getActorDialogueInfo(ref) {
    if (!ref || !state.campaignId) return null;

    if (ref.type === "player") {
        const entry = findPlayerById(ref.id);
        if (!entry || entry.error) return null;
        const image = entry.hasPortrait
            ? entry.portraitPath
            : entry.hasToken
              ? entry.tokenPath
              : "";
        return {
            npc: entry.id,
            name: entry.name || entry.id,
            image: image || "",
            imageTalk: null,
            color: entry.color || "#e63946",
            caption: "",
            talking: false,
        };
    }

    if (ref.type === "instance") {
        const instance = findInstanceById(ref.id);
        if (!instance) return null;
        const template = findCampaignTemplate(instance.template);
        const image = template
            ? template.hasPortrait
                ? template.portraitPath
                : template.hasToken
                  ? template.tokenPath
                  : ""
            : "";
        return {
            npc: instance.id,
            name: instance.name || instance.id,
            image: image || "",
            imageTalk: null,
            color:
                (typeof instance.color === "string" &&
                    instance.color) ||
                (template &&
                    typeof template.color === "string" &&
                    template.color) ||
                "#e63946",
            caption: "",
            talking: false,
        };
    }

    return null;
}

/** Открывает карточку игрока или экземпляра по ссылке токена. */
export async function openActorCard(ref) {
    if (!state.campaignId || !ref) return;

    if (ref.type === "player") {
        let entry = findPlayerById(ref.id);
        if (!entry) {
            await refreshPlayers();
            entry = findPlayerById(ref.id);
        }
        if (!entry || entry.error) {
            window.alert("Игрок не найден или его файл повреждён");
            return;
        }
        await openPlayerCard(entry);
        return;
    }

    if (ref.type === "instance") {
        let instance = findInstanceById(ref.id);
        if (!instance) {
            await refreshNpc();
            instance = findInstanceById(ref.id);
        }
        if (!instance) {
            window.alert("Экземпляр не найден");
            return;
        }
        await openInstanceCard(
            instance,
            findCampaignTemplate(instance.template)
        );
    }
}

/** Открывает карточку игрока сразу на блоке заклинаний. */
export async function openActorCardSpells(ref) {
    if (!state.campaignId || !ref || ref.type !== "player") return;

    let entry = findPlayerById(ref.id);
    if (!entry) {
        await refreshPlayers();
        entry = findPlayerById(ref.id);
    }
    if (!entry || entry.error) {
        window.alert("Игрок не найден или его файл повреждён");
        return;
    }

    await openPlayerCard(entry, { focusSpells: true });
}

/** Переключает dead у игрока/экземпляра и обновляет кэш. */
export async function setActorDead(ref, dead) {
    if (!state.campaignId || !ref) return;

    if (ref.type === "player") {
        const path = campaignApi(
            state.campaignId,
            `/players/${encodeURIComponent(ref.id)}`
        );
        const data = await api(path);
        if (!data || typeof data !== "object") {
            throw new Error("Пустой ответ player.json");
        }
        data.dead = Boolean(dead);
        await api(path, { method: "PUT", body: data });
        await refreshPlayers();
        return;
    }

    if (ref.type === "instance") {
        const instance = findInstanceById(ref.id);
        if (!instance) throw new Error("Экземпляр не найден");
        const payload = structuredClone(instance);
        payload.dead = Boolean(dead);
        await api(
            campaignApi(
                state.campaignId,
                `/instances/${encodeURIComponent(ref.id)}`
            ),
            { method: "PUT", body: payload }
        );
        await refreshNpc();
    }
}

/** Создаёт один экземпляр из шаблона (для перетаскивания/кнопки). */
export async function createInstanceForTemplate(ref) {
    if (!state.campaignId || !ref) {
        throw new Error("Кампания не выбрана");
    }
    const source = ref.source === "library" ? "library" : "campaign";
    const result = await api(
        campaignApi(state.campaignId, "/instances"),
        {
            method: "POST",
            body: {
                template: ref.id,
                source,
                count: 1,
                name: null,
            },
        }
    );
    await refreshNpc();
    const created =
        result && Array.isArray(result.created)
            ? result.created[0]
            : null;
    if (!created) throw new Error("Экземпляр не создан");
    return created;
}

function hpEntryForRef(ref) {
    if (!ref) return null;
    if (ref.type === "player") return findPlayerById(ref.id);
    if (ref.type === "instance") return findInstanceById(ref.id);
    return null;
}

function applyCombatFields(target, fields) {
    if (!target || !fields || typeof fields !== "object") return;

    if (fields.hp && typeof fields.hp === "object") {
        if (!target.hp || typeof target.hp !== "object") {
            target.hp = { current: 0, max: 0 };
        }
        Object.assign(target.hp, fields.hp);
        const max = Math.max(0, finiteNumber(target.hp.max, 0));
        target.hp.current = Math.min(
            max,
            Math.max(0, Math.round(finiteNumber(target.hp.current, 0)))
        );
    }

    if ("ac" in fields) {
        target.ac = Math.max(
            0,
            Math.round(finiteNumber(fields.ac, 0))
        );
    }
    if ("showHp" in fields) {
        target.showHp = Boolean(fields.showHp);
    }
    if ("showAc" in fields) {
        target.showAc = Boolean(fields.showAc);
    }
    if ("dead" in fields) {
        target.dead = Boolean(fields.dead);
    }
}

/**
 * Оптимистично меняет поля участника в кэше актёров текущей кампании.
 * Используется редактором боя, чтобы HP/AC менялись без ожидания сети.
 */
export function patchActorCache(ref, fields, campaignId = state.campaignId) {
    if (!ref || !campaignId || state.campaignId !== campaignId) return;

    const entry = hpEntryForRef(ref);
    if (!entry) return;

    applyCombatFields(entry, fields);
    scheduleActorsChanged("combat-fields");
}

/**
 * Сохраняет HP/AC/showHp/showAc/dead в существующий файл сущности.
 * Свежий GET + PUT не затирают остальные поля player.json/instances.json.
 */
export async function saveActorFields(
    ref,
    fields,
    campaignId = state.campaignId
) {
    if (!ref || !campaignId || !fields) return;

    if (ref.type === "player") {
        const path = campaignApi(
            campaignId,
            `/players/${encodeURIComponent(ref.id)}`
        );
        const data = await api(path);
        if (!data || typeof data !== "object") {
            throw new Error("Пустой ответ player.json");
        }
        applyCombatFields(data, fields);
        await api(path, { method: "PUT", body: data });
        if (state.campaignId === campaignId) {
            await refreshPlayers();
        }
        return;
    }

    if (ref.type === "instance") {
        const document = await api(
            campaignApi(campaignId, "/instances")
        );
        const list =
            document && Array.isArray(document.instances)
                ? document.instances
                : [];
        const fresh = list.find(
            (item) => item && item.id === ref.id
        );
        if (!fresh) throw new Error("Экземпляр не найден");

        const updated = structuredClone(fresh);
        applyCombatFields(updated, fields);
        await api(
            campaignApi(
                campaignId,
                `/instances/${encodeURIComponent(ref.id)}`
            ),
            { method: "PUT", body: updated }
        );
        if (state.campaignId === campaignId) {
            await refreshNpc();
        }
    }
}

/**
 * Меняет текущее HP на delta и ставит сохранение в очередь (500 мс).
 * Для интерфейса мастера; карточка сохраняет свой data отдельно.
 */
export function adjustActorHp(ref, delta) {
    if (!state.campaignId || !ref) return;

    const entry = hpEntryForRef(ref);
    if (!entry) return;
    if (!entry.hp || typeof entry.hp !== "object") {
        entry.hp = { current: 0, max: 0 };
    }

    const hp = hpInfo(entry.hp);
    const next = Math.min(
        hp.max,
        Math.max(0, Math.round(hp.current + Number(delta)))
    );
    entry.hp.current = next;

    const key = `${ref.type}:${ref.id}`;
    let edit = hpEdits.get(key);
    if (!edit) {
        edit = {
            ref: {
                type: ref.type,
                id: ref.id,
            },
            campaignId: state.campaignId,
            target: next,
            timer: null,
            saving: false,
        };
        hpEdits.set(key, edit);
    }
    edit.target = next;

    notifyActorsChanged("hp");
    scheduleActorHpSave(key, edit);
}

function scheduleActorHpSave(key, edit) {
    if (edit.timer !== null) {
        window.clearTimeout(edit.timer);
    }
    edit.timer = window.setTimeout(() => {
        edit.timer = null;
        void saveActorHp(key, edit);
    }, HP_SAVE_DELAY_MS);
}

async function saveActorHp(key, edit) {
    if (!edit || edit.saving) return;
    if (state.campaignId !== edit.campaignId) {
        hpEdits.delete(key);
        return;
    }

    const target = edit.target;
    edit.saving = true;

    try {
        if (edit.ref.type === "player") {
            const path = campaignApi(
                edit.campaignId,
                `/players/${encodeURIComponent(edit.ref.id)}`
            );
            const data = await api(path);
            if (!data || typeof data !== "object") {
                throw new Error("Пустой ответ player.json");
            }
            if (!data.hp || typeof data.hp !== "object") {
                data.hp = { current: 0, max: 0, temp: 0 };
            }
            const max = Math.max(0, finiteNumber(data.hp.max, 0));
            data.hp.current = Math.min(max, Math.max(0, target));
            await api(path, { method: "PUT", body: data });
            await refreshPlayers();
        } else {
            const instance = findInstanceById(edit.ref.id);
            if (!instance) throw new Error("Экземпляр не найден");
            const payload = structuredClone(instance);
            if (!payload.hp || typeof payload.hp !== "object") {
                payload.hp = { current: 0, max: 0 };
            }
            const max = Math.max(0, finiteNumber(payload.hp.max, 0));
            payload.hp.current = Math.min(
                max,
                Math.max(0, target)
            );
            await api(
                campaignApi(
                    edit.campaignId,
                    `/instances/${encodeURIComponent(edit.ref.id)}`
                ),
                { method: "PUT", body: payload }
            );
            await refreshNpc();
        }
    } catch (error) {
        console.error("Не удалось сохранить HP:", error);
    } finally {
        edit.saving = false;
    }

    if (edit.target !== target) {
        // Пока сохраняли, нажали ещё — актуальное значение снова в очередь
        const entry = hpEntryForRef(edit.ref);
        if (entry && entry.hp) {
            entry.hp.current = edit.target;
        }
        notifyActorsChanged("hp");
        scheduleActorHpSave(key, edit);
    } else {
        hpEdits.delete(key);
    }
}

async function trashPlayer(card) {
    if (!card || !card.campaignId) return;
    const name = card.data.name || card.id;
    if (!window.confirm(`Переместить игрока «${name}» в корзину?`)) {
        return;
    }

    try {
        await api(
            campaignApi(
                card.campaignId,
                `/players/${encodeURIComponent(card.id)}`
            ),
            { method: "DELETE" }
        );
        card.dirty = false;
        card.revision += 1;
        closeActorCard(false);
        await refreshPlayers();
    } catch (error) {
        window.alert(`Не удалось удалить игрока: ${error.message}`);
    }
}

async function trashInstance(card) {
    if (!card || !card.campaignId) return;
    const name = card.data.name || card.id;
    if (!window.confirm(`Удалить экземпляр «${name}»?`)) {
        return;
    }

    try {
        await api(
            campaignApi(
                card.campaignId,
                `/instances/${encodeURIComponent(card.id)}`
            ),
            { method: "DELETE" }
        );
        card.dirty = false;
        card.revision += 1;
        closeActorCard(false);
        await refreshNpc();
    } catch (error) {
        window.alert(
            `Не удалось удалить экземпляр: ${error.message}`
        );
    }
}
