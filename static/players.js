// Экран игроков: карта, диалог с NPC и служебные режимы.

import { GameSocket } from "./common.js";
import { MapView, assetUrl, loadImage } from "./mapview.js";
import { MusicPlayer } from "./music.js";

// ---------------------------------------------------------------------------
// Настройка страницы
// ---------------------------------------------------------------------------

const params = new URLSearchParams(location.search);

// ?preview=1 — страница встроена в iframe окна мастера:
// не скрываем курсор, в остальном поведение такое же.
const isPreview = params.get("preview") === "1";

// ?cue=1 — предпросмотр мастера: состояние приходит из родительского окна
// через postMessage, WebSocket с сервером не открываем.
const isCue = params.get("cue") === "1";

if (isPreview) {
    document.body.classList.add("preview");
}

// Звук играет только на полноэкранной странице /players
// (не в preview, не в cue и не в любом iframe)
const canPlayMusic =
    !isPreview && !isCue && window.self === window.top;

const playersMusicUnlock = document.getElementById(
    "players-music-unlock"
);

let musicPlayer = null;

if (canPlayMusic) {
    musicPlayer = new MusicPlayer({
        sink: "players",
        onBlockedChange(blocked) {
            playersMusicUnlock.hidden = !blocked;
        },
    });

    playersMusicUnlock.addEventListener("click", () => {
        musicPlayer.unlock();
    });
} else {
    playersMusicUnlock.hidden = true;
}

// Допустимые режимы сцены
const VALID_MODES = new Set(["map", "dialogue", "battle", "blank"]);

// Слои, в которых отрисовывается каждый режим
const layers = {
    map: document.getElementById("layer-map"),
    dialogue: document.getElementById("layer-dialogue"),
    battle: document.getElementById("layer-battle"),
};

// ---------------------------------------------------------------------------
// Карта
// ---------------------------------------------------------------------------

let mapView = null;

function ensureMapView() {
    if (mapView) return mapView;

    layers.map.replaceChildren();

    const canvas = document.createElement("canvas");
    canvas.className = "map-canvas";
    layers.map.appendChild(canvas);

    mapView = new MapView(canvas, { role: "players" });
    return mapView;
}

const PING_MAX_AGE_MS = 4000;
const seenPingIds = new Set();
const animatedPingIds = new Set();
let pingInitialStateDone = false;

// Игрок показывает только новые пинги. Пинги, уже лежавшие в первом
// полученном состоянии (например, после перезагрузки страницы),
// помечаются просмотренными и не воспроизводятся.
function pingsForMap(state) {
    const list =
        state && Array.isArray(state.pings) ? state.pings : [];
    const now = Date.now();

    const active = list.filter((ping) => {
        if (!ping || typeof ping.id !== "string") return false;
        const t = Number(ping.t);
        const age = now - t;
        return Number.isFinite(t) && age >= 0 && age < PING_MAX_AGE_MS;
    });

    if (!pingInitialStateDone) {
        pingInitialStateDone = true;
        for (const ping of active) {
            seenPingIds.add(ping.id);
        }
        return [];
    }

    const activeIds = new Set(active.map((ping) => ping.id));

    for (const id of [...animatedPingIds]) {
        if (!activeIds.has(id)) {
            animatedPingIds.delete(id);
        }
    }

    const result = [];

    for (const ping of active) {
        if (!seenPingIds.has(ping.id)) {
            seenPingIds.add(ping.id);
            animatedPingIds.add(ping.id);
        }
        if (animatedPingIds.has(ping.id)) {
            result.push(ping);
        }
    }

    return result;
}

function renderMap(state) {
    // Игроки видят только область камеры сцены (без служебных рамок мастера)
    const view = ensureMapView();
    view.setDrawings(
        state && Array.isArray(state.drawings)
            ? state.drawings
            : []
    );
    view.setPings(pingsForMap(state));
    view.setPointer(
        state && state.pointer ? state.pointer : null
    );
    // Фокус мастера: если токен выбран, показываем радиус только его
    view.setSelectedTokenId(
        state && typeof state.focusTokenId === "string"
            ? state.focusTokenId
            : null
    );
    view.setScene(state && state.sceneData, state && state.campaign);
}

// ---------------------------------------------------------------------------
// Диалог с NPC
// ---------------------------------------------------------------------------

const DIALOGUE_TALK_INTERVAL_MS = 160;
const DEFAULT_NPC_COLOR = "#e63946";

let dialogueView = null;
let dialogueDom = null;
let lastDialogueNpcId = null;
let dialogueTalkTimer = null;
let dialogueTalkKey = "";
let dialogueEnterTimer = null;

function ensureDialogueLayer() {
    if (dialogueDom) return dialogueDom;

    const bg = document.createElement("div");
    bg.className = "dialogue-bg";

    const canvas = document.createElement("canvas");
    canvas.className = "dialogue-bg-canvas";
    bg.appendChild(canvas);

    const dim = document.createElement("div");
    dim.className = "dialogue-dim";

    const topBar = document.createElement("div");
    topBar.className = "dialogue-bar dialogue-bar-top";
    const bottomBar = document.createElement("div");
    bottomBar.className = "dialogue-bar dialogue-bar-bottom";

    const character = document.createElement("div");
    character.className = "dialogue-character empty";

    const body = document.createElement("div");
    body.className = "dialogue-character-body";

    const image = document.createElement("img");
    image.className = "dialogue-character-image";
    image.alt = "";

    body.appendChild(image);
    character.appendChild(body);

    const info = document.createElement("div");
    info.className = "dialogue-info empty";

    const namePlate = document.createElement("div");
    namePlate.className = "dialogue-name-plate";

    const caption = document.createElement("div");
    caption.className = "dialogue-caption";

    info.append(namePlate, caption);

    layers.dialogue.replaceChildren(
        bg,
        dim,
        topBar,
        bottomBar,
        character,
        info
    );

    dialogueView = new MapView(canvas, {
        role: "players",
        showTokens: false,
    });

    dialogueDom = {
        bg,
        canvas,
        dim,
        topBar,
        bottomBar,
        character,
        body,
        image,
        info,
        namePlate,
        caption,
    };

    return dialogueDom;
}

function stopDialogueTalking() {
    if (dialogueTalkTimer !== null) {
        clearInterval(dialogueTalkTimer);
        dialogueTalkTimer = null;
    }
    dialogueTalkKey = "";
}

function updateDialogueTalking(dom, baseUrl, talkUrl, talking) {
    const key = `${baseUrl || ""}|${talkUrl || ""}|${talking ? "1" : "0"}`;
    if (key === dialogueTalkKey) return;

    if (dialogueTalkTimer !== null) {
        clearInterval(dialogueTalkTimer);
        dialogueTalkTimer = null;
    }
    dialogueTalkKey = key;

    if (!baseUrl) {
        dom.image.removeAttribute("src");
        return;
    }

    if (talking && talkUrl) {
        // Чередование картинок «рот закрыт / открыт» ~6 раз в секунду
        let showTalk = false;
        dom.image.src = baseUrl;
        dialogueTalkTimer = setInterval(() => {
            showTalk = !showTalk;
            dom.image.src = showTalk ? talkUrl : baseUrl;
        }, DIALOGUE_TALK_INTERVAL_MS);
    } else {
        dom.image.src = baseUrl;
    }
}

function safeNpcColor(value) {
    return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value)
        ? value
        : DEFAULT_NPC_COLOR;
}

function textColorFor(background) {
    const red = parseInt(background.slice(1, 3), 16);
    const green = parseInt(background.slice(3, 5), 16);
    const blue = parseInt(background.slice(5, 7), 16);
    const luminance = (0.299 * red + 0.587 * green + 0.114 * blue) / 255;
    return luminance > 0.6 ? "#14141a" : "#ffffff";
}

function renderDialogue(state) {
    const dom = ensureDialogueLayer();

    // Фон: размытая карта текущей сцены, камера как в режиме «map»
    dialogueView.setScene(state && state.sceneData, state && state.campaign);

    const dialogue = state && state.dialogue;

    if (!dialogue) {
        stopDialogueTalking();
        lastDialogueNpcId = null;
        dom.character.classList.add("empty");
        dom.character.classList.remove("talking", "npc-enter");
        dom.info.classList.add("empty");
        dom.image.removeAttribute("src");
        dom.namePlate.textContent = "";
        dom.caption.textContent = "";
        dom.caption.hidden = true;
        return;
    }

    dom.character.classList.remove("empty");
    dom.info.classList.remove("empty");

    const campaignId = state && state.campaign;
    const baseUrl = assetUrl(campaignId, dialogue.image);
    const talkUrl = dialogue.imageTalk
        ? assetUrl(campaignId, dialogue.imageTalk)
        : null;

    // Предзагрузка обоих вариантов картинки
    if (baseUrl) void loadImage(baseUrl);
    if (talkUrl) void loadImage(talkUrl);

    // Табличка имени: цвет из NPC, точки-маркеры по бокам
    const plateColor = safeNpcColor(dialogue.color);
    dom.namePlate.textContent = `● ${dialogue.name || "NPC"} ●`;
    dom.namePlate.style.backgroundColor = plateColor;
    dom.namePlate.style.color = textColorFor(plateColor);

    const captionText =
        typeof dialogue.caption === "string" ? dialogue.caption : "";
    dom.caption.textContent = captionText;
    dom.caption.hidden = !captionText.trim();

    dom.character.classList.toggle(
        "talking",
        Boolean(dialogue.talking)
    );

    const isNewNpc = dialogue.npc !== lastDialogueNpcId;
    const layerVisible = layers.dialogue.classList.contains("visible");

    // При смене NPC в уже идущем диалоге — быстрый fade/подъём новой картинки
    if (isNewNpc && layerVisible && lastDialogueNpcId !== null) {
        dom.character.classList.remove("npc-enter");
        void dom.character.offsetWidth;
        dom.character.classList.add("npc-enter");

        if (dialogueEnterTimer !== null) {
            clearTimeout(dialogueEnterTimer);
        }
        dialogueEnterTimer = setTimeout(() => {
            dialogueEnterTimer = null;
            dom.character.classList.remove("npc-enter");
        }, 300);
    } else if (isNewNpc) {
        dom.character.classList.remove("npc-enter");
    }

    if (isNewNpc) {
        lastDialogueNpcId = dialogue.npc;
    }

    updateDialogueTalking(
        dom,
        baseUrl,
        talkUrl,
        Boolean(dialogue.talking)
    );
}

// ---------------------------------------------------------------------------
// Бой
// ---------------------------------------------------------------------------

let battleView = null;
let battleDom = null;
const battleUnits = new Map(); // id -> элементы юнита
const battlePrevHp = new Map();
const battleFlashTimers = new Map();
let battleLayoutFrame = null;

function ensureBattleLayer() {
    if (battleDom) return battleDom;

    const bg = document.createElement("div");
    bg.className = "battle-bg";

    const canvas = document.createElement("canvas");
    canvas.className = "battle-bg-canvas";
    bg.appendChild(canvas);

    const dim = document.createElement("div");
    dim.className = "battle-dim";

    const topBar = document.createElement("div");
    topBar.className = "battle-bar battle-bar-top";
    const bottomBar = document.createElement("div");
    bottomBar.className = "battle-bar battle-bar-bottom";

    const heroesSide = document.createElement("div");
    heroesSide.className = "battle-side battle-side-heroes";
    const enemiesSide = document.createElement("div");
    enemiesSide.className = "battle-side battle-side-enemies";

    layers.battle.replaceChildren(
        bg,
        dim,
        topBar,
        bottomBar,
        heroesSide,
        enemiesSide
    );

    battleView = new MapView(canvas, {
        role: "players",
        showTokens: false,
    });

    battleDom = {
        bg,
        canvas,
        dim,
        topBar,
        bottomBar,
        heroesSide,
        enemiesSide,
    };

    return battleDom;
}

function createBattleUnit() {
    const el = document.createElement("div");
    el.className = "battle-unit";

    const sprite = document.createElement("div");
    sprite.className = "battle-sprite";

    const bob = document.createElement("div");
    bob.className = "battle-sprite-bob";

    const img = document.createElement("img");
    img.className = "battle-sprite-image";
    img.alt = "";
    img.addEventListener("load", scheduleBattleLayout);

    bob.appendChild(img);
    sprite.appendChild(bob);
    el.appendChild(sprite);

    const info = document.createElement("div");
    info.className = "battle-unit-info";

    const name = document.createElement("div");
    name.className = "battle-unit-name";

    const hpRow = document.createElement("div");
    hpRow.className = "battle-hp-row";
    const hpBar = document.createElement("div");
    hpBar.className = "battle-hp-bar";
    const hpFill = document.createElement("div");
    hpFill.className = "battle-hp-fill";
    const hpText = document.createElement("span");
    hpText.className = "battle-hp-text";
    hpBar.append(hpFill, hpText);
    hpRow.appendChild(hpBar);

    const acRow = document.createElement("div");
    acRow.className = "battle-ac-row";
    const acShield = document.createElement("span");
    acShield.className = "battle-ac-shield";
    acRow.appendChild(acShield);

    info.append(name, hpRow, acRow);
    el.appendChild(info);

    return {
        el,
        sprite,
        bob,
        img,
        name,
        hpRow,
        hpFill,
        hpText,
        acRow,
        acShield,
    };
}

function flashBattleUnit(unit, id) {
    unit.el.classList.remove("damage-flash");
    void unit.el.offsetWidth;
    unit.el.classList.add("damage-flash");

    const existing = battleFlashTimers.get(id);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
        unit.el.classList.remove("damage-flash");
        battleFlashTimers.delete(id);
    }, 360);
    battleFlashTimers.set(id, timer);
}

function updateBattleUnit(unit, combatant, campaignId, index) {
    const side =
        combatant.side === "enemies" ? "enemies" : "heroes";

    const imageUrl = assetUrl(campaignId, combatant.image);
    const imageKey = imageUrl || "";
    if (unit.img.dataset.imageKey !== imageKey) {
        unit.img.dataset.imageKey = imageKey;
        if (imageUrl) {
            unit.img.src = imageUrl;
        } else {
            unit.img.removeAttribute("src");
        }
    }

    const flip =
        typeof combatant.flip === "boolean"
            ? combatant.flip
            : side === "enemies";
    unit.img.classList.toggle("battle-sprite-flipped", flip);

    unit.name.textContent = combatant.name || "";

    const dead = Boolean(combatant.dead);
    unit.el.classList.toggle("dead", dead);

    const hpMaxRaw = Number(combatant.hpMax);
    const hpMax =
        Number.isFinite(hpMaxRaw) && hpMaxRaw > 0 ? hpMaxRaw : 0;
    const hpRaw = Number(combatant.hp);
    const hp = Number.isFinite(hpRaw)
        ? Math.min(Math.max(hpRaw, 0), hpMax)
        : 0;
    const fraction = hpMax > 0 ? hp / hpMax : 0;

    unit.hpFill.style.width = `${fraction * 100}%`;
    unit.hpFill.style.backgroundColor = `hsl(${Math.round(
        fraction * 120
    )}, 70%, 45%)`;
    unit.hpText.textContent = `${hp}/${hpMax}`;
    unit.hpRow.hidden = dead || !combatant.showHp;

    const acRaw = Number(combatant.ac);
    unit.acShield.textContent = String(
        Number.isFinite(acRaw) ? acRaw : 0
    );
    unit.acRow.hidden = !combatant.showAc;

    const previousHp = battlePrevHp.get(combatant.id);
    if (previousHp !== undefined && hp < previousHp) {
        flashBattleUnit(unit, combatant.id);
    }
    battlePrevHp.set(combatant.id, hp);

    unit.bob.style.animationDelay = `${-((index * 0.37) % 2.5)}s`;
    unit.el.dataset.side = side;
}

function battleSpriteHeight(count) {
    if (count <= 0) return 35;
    return Math.max(
        35,
        Math.min(72, 72 * Math.pow(0.82, count - 1))
    );
}

function applyBattleSideMetrics(sideEl, count) {
    sideEl.style.setProperty(
        "--battle-unit-height",
        `${battleSpriteHeight(count)}vh`
    );
}

function applyBattleUnitOrder(sideEl, units) {
    const current = Array.from(sideEl.children);
    const same =
        current.length === units.length &&
        current.every((element, index) => element === units[index]);

    if (same) return;

    // appendChild переносит существующий элемент, не пересоздавая его
    for (const unit of units) {
        sideEl.appendChild(unit);
    }
}

function scheduleBattleLayout() {
    if (battleLayoutFrame !== null) return;

    battleLayoutFrame = window.requestAnimationFrame(() => {
        battleLayoutFrame = null;
        applyBattleOverlap();
    });
}

function applyBattleOverlap() {
    if (!battleDom) return;

    for (const side of [battleDom.heroesSide, battleDom.enemiesSide]) {
        const units = Array.from(
            side.querySelectorAll(".battle-unit")
        );

        for (const unit of units) {
            unit.style.marginLeft = "";
        }

        if (units.length < 2) continue;

        const available = side.clientWidth;
        if (available <= 0) continue;

        const widths = units.map(
            (unit) => unit.getBoundingClientRect().width
        );
        const total = widths.reduce((sum, value) => sum + value, 0);
        if (total <= 0 || total <= available) continue;

        let overlap =
            (total - available) / (units.length - 1);
        const maxOverlap = Math.max(...widths) * 0.55;
        overlap = Math.min(overlap, maxOverlap);

        if (overlap <= 0) continue;

        for (let index = 1; index < units.length; index += 1) {
            units[index].style.marginLeft = `${-overlap}px`;
        }
    }
}

function renderBattle(state) {
    const dom = ensureBattleLayer();

    // Фон: размытая карта текущей сцены, как в диалоге
    battleView.setScene(state && state.sceneData, state && state.campaign);

    const battle = state && state.battle;
    const combatants =
        battle && Array.isArray(battle.combatants)
            ? battle.combatants
            : [];

    const seen = new Set();
    const sideUnits = { heroes: [], enemies: [] };

    combatants.forEach((combatant, index) => {
        if (!combatant || !combatant.id || seen.has(combatant.id)) {
            return;
        }
        seen.add(combatant.id);

        let unit = battleUnits.get(combatant.id);
        if (!unit) {
            unit = createBattleUnit();
            unit.el.dataset.id = combatant.id;
            battleUnits.set(combatant.id, unit);
        }

        updateBattleUnit(
            unit,
            combatant,
            state && state.campaign,
            index
        );

        const side =
            combatant.side === "enemies" ? "enemies" : "heroes";
        sideUnits[side].push(unit.el);
    });

    // Удаляем участников, которых больше нет в бою
    for (const [id, unit] of Array.from(battleUnits.entries())) {
        if (seen.has(id)) continue;

        unit.el.remove();
        battleUnits.delete(id);
        battlePrevHp.delete(id);

        const flashTimer = battleFlashTimers.get(id);
        if (flashTimer) {
            clearTimeout(flashTimer);
            battleFlashTimers.delete(id);
        }
    }

    applyBattleUnitOrder(dom.heroesSide, sideUnits.heroes);
    applyBattleUnitOrder(dom.enemiesSide, sideUnits.enemies);

    applyBattleSideMetrics(dom.heroesSide, sideUnits.heroes.length);
    applyBattleSideMetrics(dom.enemiesSide, sideUnits.enemies.length);

    scheduleBattleLayout();
}

function renderBlank(state) {
    // «Пустой» режим: ничего не рисуем — остаётся просто чёрный экран.
}

// Соответствие «режим -> функция отрисовки»
const RENDERERS = {
    map: renderMap,
    dialogue: renderDialogue,
    battle: renderBattle,
};

// ---------------------------------------------------------------------------
// Применение состояния
// ---------------------------------------------------------------------------

function applyState(state) {
    let mode = state && state.mode;
    if (!VALID_MODES.has(mode)) mode = "blank";

    if (mode !== "dialogue") {
        // Не крутим чередование картинок, пока диалог скрыт
        stopDialogueTalking();
    }

    if (mode === "blank") {
        renderBlank(state);
        // Плавно гасим все слои — остаётся чёрный экран
        for (const layer of Object.values(layers)) {
            layer.classList.remove("visible");
        }
        return;
    }

    // Сначала отрисовываем содержимое, затем плавно показываем слой
    RENDERERS[mode](state);
    for (const [name, layer] of Object.entries(layers)) {
        layer.classList.toggle("visible", name === mode);
    }
}

// ---------------------------------------------------------------------------
// Источник состояния
// ---------------------------------------------------------------------------

if (isCue) {
    // Предпросмотр мастера: только postMessage, без сервера
    window.addEventListener("message", (event) => {
        if (event.origin !== location.origin) return;
        if (event.source !== window.parent) return;

        const message = event.data;
        if (message && message.type === "preview-state" && message.state) {
            applyState(message.state);
        }
    });
} else {
    // Обычный экран игроков и панель «На столе»: состояние с сервера
    new GameSocket("players", {
        onMessage(message) {
            if (message.type !== "state" || !message.state) return;

            if (musicPlayer) {
                musicPlayer.setState(message.state.music);
            }

            applyState(message.state);
        },
    });
}

window.addEventListener("resize", scheduleBattleLayout);

// Создаём DOM диалога и боя заранее, чтобы CSS-переходы входа
// отрабатывали при первом же переключении режима
ensureDialogueLayer();
ensureBattleLayer();
