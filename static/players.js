// Экран игроков: карта, диалог с NPC и служебные режимы.

import { GameSocket } from "./common.js";
import { MapView, assetUrl, loadImage } from "./mapview.js";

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

function renderMap(state) {
    // Игроки видят только область камеры сцены (без служебных рамок мастера)
    const view = ensureMapView();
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
// Заглушки остальных режимов
// ---------------------------------------------------------------------------

function renderBattle(state) {
    layers.battle.innerHTML = '<div class="mode-title">БОЙ</div>';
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
            if (message.type === "state" && message.state) {
                applyState(message.state);
            }
        },
    });
}

// Создаём DOM диалога заранее, чтобы CSS-переходы входа
// отрабатывали при первом же переключении режима
ensureDialogueLayer();
