// Окно мастера: предпросмотр-редактор карты, эфир («На столе»),
// кампании и сцены.

import { GameSocket } from "./common.js";
import {
    MusicPlayer,
    normalizeMusicState,
} from "./music.js";
import {
    initActorsDeck,
    setActorsCampaign,
    getActorsSnapshot,
    getActorDialogueInfo,
    openActorCard,
    openActorCardSpells,
    setActorDead,
    createInstanceForTemplate,
    adjustActorHp,
} from "./actors.js";
import { initWikiDeck } from "./wiki.js";
import {
    initBattle,
    setBattleCampaign,
    setBattleActors,
    setBattleMusicFiles,
    getBattleSession,
    isActive as isBattleActive,
    getResolvedBattle,
    addActorToBattle,
    startBattleFromAttack,
    openBattleStartModal,
    renderBattleEditor,
    flushBattleSave,
} from "./battle.js";
import {
    normalizeWalls,
    removeWallEdge,
} from "./movement.js";
import {
    getGridCellCount,
    hideAll,
    hideCells,
    normalizeFog,
    revealAll,
    revealCells,
} from "./fog.js";
import {
    MapView,
    assetUrl,
    loadImage,
    getGrid,
    getTokens,
    cameraFromScene,
    fitViewport,
    screenToMap,
    mapToScreen,
    mapRectToScreen,
    mapToCell,
    snapToCellCenter,
    tokenMapRect,
    resizeCameraKeepingAspect,
    isPointInRect,
} from "./mapview.js";

// Режимы сцены в порядке горячих клавиш 1–4
const MODES = ["map", "dialogue", "battle", "blank"];
const HOTKEYS = ["1", "2", "3", "4"];

// Ключи localStorage
const STORAGE_CAMPAIGN = "vtt.master.campaignId";
const STORAGE_SCENE = "vtt.master.sceneId";
const STORAGE_MODE = "vtt.master.previewMode";
const STORAGE_AUTO_LIVE = "vtt.master.autoLive";
const STORAGE_MUSIC_SINK = "vtt.master.musicSink";

// Настройки редактора
const SAVE_DELAY_MS = 500;
const CAMERA_MIN_WIDTH = 80;
const MIN_MASTER_VIEW_WIDTH = 40;
const BORDER_HIT = 8;
const HANDLE_HIT = 14;

// ---------------------------------------------------------------------------
// Состояния: предпросмотр и эфир
// ---------------------------------------------------------------------------

// Предпросмотр меняется в колоде, редакторе и кнопками режимов,
// восстанавливается из localStorage. Игрокам напрямую не отправляется.
let previewState = {
    mode: loadPreviewMode(),
    campaign: null,
    scene: null,
    sceneData: null,
    dialogue: null,
    battle: null,
    // Токен, выбранный мастером: игроки показывают его радиус,
    // если для токена включён показ радиуса. В файл сцены не пишется.
    focusTokenId: null,
    // Рисунки, пинги и указка живут только в состоянии, не в файле сцены
    drawings: [],
    pings: [],
    pointer: {
        x: null,
        y: null,
        visible: false,
        pulseT: 0,
    },
};

// Эфир — то, что реально на экране игроков.
// На сервер уходит только programState.
let programState = {
    mode: "blank",
    campaign: null,
    scene: null,
    sceneData: null,
    dialogue: null,
    battle: null,
    focusTokenId: null,
    drawings: [],
    pings: [],
    pointer: {
        x: null,
        y: null,
        visible: false,
        pulseT: 0,
    },
    music: createDefaultMusicState(),
};

// Сырые токены сцены, которая сейчас в эфире. В programState.sceneData
// лежат уже resolved-токены (для игроков), а здесь — исходные ссылки
// на игроков/экземпляры и свободные токены. Нужно, чтобы пересчитывать
// resolved-версию при изменении карточек и применять живые правки.
let programRawTokens = [];

// Пользователь уже выводил что-то на стол в этой сессии.
// Нужно, чтобы после переподключения отправить актуальный programState,
// но не затирать состояние сервера при простой перезагрузке страницы.
let programTakenOver = false;

// Живой туман: отправляем не чаще 20 раз в секунду. Между отправками
// храним только последнее состояние в programState.
const FOG_SEND_INTERVAL_MS = 50;
let fogSendTimer = null;
let lastFogSendAt = 0;

// «Сразу на стол» по умолчанию выключен
let autoLive = localStorage.getItem(STORAGE_AUTO_LIVE) === "1";

// Кампании и открытая кампания
let campaigns = [];
let currentCampaignId = null;
let currentCampaign = null;
let currentScenes = []; // [{ id, name }]

// Редактор карты
let masterView = null; // навигационная область мастера в пикселях карты
let currentMapImage = null;
let selectedTokenId = null;
let mapFiles = [];
let tokenFiles = [];
let npcFiles = [];
let musicFiles = [];
let editingNpcId = null;

// Бой: живое обновление стола не чаще ~10 раз в секунду
const BATTLE_LIVE_INTERVAL_MS = 100;
let battleLiveTimer = null;
let lastBattleLiveSendAt = 0;

// Режим «Атаковать»: выбранный нападающий и подсвеченные цели
let attackTargeting = null;

// Пока мастер не получил серверное состояние, команды музыки
// не отправляем, чтобы не затереть mode/scene дефолтами
let programStateLoaded = false;
let pendingMusicState = null;

// Перетаскивание на canvas
let dragState = null;

// Инструмент карты: tokens | walls | erase | fog
let mapTool = "tokens";

// История действий редактора стен (храним массивы стен до действия)
const wallUndoStack = [];
const WALL_UNDO_LIMIT = 50;

// Инструмент «Туман»: режим, форма, размер кисти и история действий
let fogMode = "reveal"; // reveal | hide
let fogShape = "brush"; // brush | rect
let fogBrushSize = 1;
const fogUndoStack = [];
const FOG_UNDO_LIMIT = 50;

// Рисование и пинги
const DRAW_UNDO_LIMIT = 30;
const DRAW_POINT_MIN_DISTANCE = 3; // пикселей карты между точками
const MAX_DRAWINGS = 200;
const MAX_DRAWING_POINTS = 20000;
const PING_MAX_AGE_MS = 4000;
const OVERLAY_SEND_INTERVAL_MS = 50;
const OVERLAY_CLEANUP_MS = 250;

let drawColor = "#ff4d4f";
let drawWidth = 10;
let drawTtlEnabled = true;
let drawTtlSeconds = 8;
const drawingUndoStack = [];
let overlaySendTimer = null;
let lastOverlaySendAt = 0;

// Пинг: "cursor" — указка всегда следует за мышью,
// "click" — прежний режим, пинг по клику
let pingMode = "cursor";
const POINTER_SEND_INTERVAL_MS = 33;
let pointerSendTimer = null;
let lastPointerSendAt = 0;
let lastPointerMap = null;

// Автосохранение сцены
let saveTimer = null;
let pendingRevision = 0;
let savedRevision = 0;
let saveChain = Promise.resolve();

// DOM-элементы
const buttons = Array.from(document.querySelectorAll(".mode-btn"));
const connDot = document.getElementById("conn-dot");
const connText = document.getElementById("conn-text");
const campaignSelect = document.getElementById("campaign-select");
const newCampaignBtn = document.getElementById("new-campaign-btn");
const sceneListEl = document.getElementById("scene-list");
const newSceneBtn = document.getElementById("new-scene-btn");
const previewSceneNameEl = document.getElementById("preview-scene-name");
const programSceneNameEl = document.getElementById("program-scene-name");
const previewFrame = document.getElementById("preview-frame");
const mapEditorEl = document.getElementById("map-editor");
const editorCanvas = document.getElementById("editor-canvas");
const goLiveBtn = document.getElementById("go-live-btn");
const autoLiveToggle = document.getElementById("auto-live-toggle");
const backToMapBtn = document.getElementById("back-to-map-btn");
const tabButtons = Array.from(document.querySelectorAll(".deck-tab"));
const tabPanels = Array.from(document.querySelectorAll(".tab-panel"));

const mapFileSelect = document.getElementById("map-file-select");
const refreshFilesBtn = document.getElementById("refresh-files-btn");
const gridSizeInput = document.getElementById("grid-size");
const gridOffsetXInput = document.getElementById("grid-offset-x");
const gridOffsetYInput = document.getElementById("grid-offset-y");
const stepperButtons = Array.from(document.querySelectorAll(".stepper-btn"));
const tokenImageSelect = document.getElementById("token-image-select");
const tokenNameInput = document.getElementById("token-name-input");
const tokenSizeInput = document.getElementById("token-size-input");
const tokenSpeedInput = document.getElementById("token-speed-input");
const addTokenBtn = document.getElementById("add-token-btn");
const tokenListEl = document.getElementById("token-list");
const selectedTokenPanelEl = document.getElementById(
    "selected-token-panel"
);
const tokenMenuEl = document.getElementById("token-menu");
const fitViewBtn = document.getElementById("fit-view-btn");
const cameraWholeMapBtn = document.getElementById("camera-whole-map-btn");
const saveIndicator = document.getElementById("save-indicator");
const mapToolButtons = Array.from(
    document.querySelectorAll(".map-tool-btn")
);
const sceneShowWallsInput = document.getElementById(
    "scene-show-walls"
);
const gridDiagonalsSelect = document.getElementById("grid-diagonals");
const tokenRangeBtn = document.getElementById("token-range-btn");

// Инструмент «Туман»
const fogToolsEl = document.getElementById("fog-tools");
const fogModeButtons = Array.from(
    document.querySelectorAll("[data-fog-mode]")
);
const fogShapeButtons = Array.from(
    document.querySelectorAll("[data-fog-shape]")
);
const fogBrushButtons = Array.from(
    document.querySelectorAll("[data-fog-brush]")
);
const fogBrushRow = document.getElementById("fog-brush-row");
const fogOpenAllBtn = document.getElementById("fog-open-all");
const fogHideAllBtn = document.getElementById("fog-hide-all");
const fogRadiusInput = document.getElementById("fog-radius");
const fogAroundBtn = document.getElementById("fog-around-token");
const fogEnabledInput = document.getElementById("fog-enabled");

// Инструменты «Рисование» и «Пинг»
const drawToolsEl = document.getElementById("draw-tools");
const pingToolsEl = document.getElementById("ping-tools");
const drawColorButtons = Array.from(
    document.querySelectorAll("[data-draw-color]")
);
const drawWidthButtons = Array.from(
    document.querySelectorAll("[data-draw-width]")
);
const drawTtlEnabledInput = document.getElementById(
    "draw-ttl-enabled"
);
const drawTtlSecondsInput = document.getElementById(
    "draw-ttl-seconds"
);
const drawClearBtn = document.getElementById("draw-clear-btn");
const pingModeButtons = Array.from(
    document.querySelectorAll("[data-ping-mode]")
);

// Диалог в предпросмотре
const dialogueControls = document.getElementById("dialogue-controls");
const dialogueCaptionInput = document.getElementById(
    "dialogue-caption-input"
);
const dialogueTalkBtn = document.getElementById("dialogue-talk-btn");

// Вкладка NPC
const npcListEl = document.getElementById("npc-list");
const newNpcBtn = document.getElementById("new-npc-btn");
const npcForm = document.getElementById("npc-form");
const npcFormTitle = document.getElementById("npc-form-title");
const npcNameInput = document.getElementById("npc-name-input");
const npcImageSelect = document.getElementById("npc-image-select");
const npcImageTalkSelect = document.getElementById(
    "npc-image-talk-select"
);
const npcColorInput = document.getElementById("npc-color-input");
const npcCancelBtn = document.getElementById("npc-cancel-btn");
const npcError = document.getElementById("npc-error");

// Бой: редактор рисует модуль battle.js, мастеру нужны кнопка
// «к бою» и индикатор активной сессии
const battleEditorEl = document.getElementById("battle-editor");
const toBattleBtn = document.getElementById("to-battle-btn");
const battleIndicator = document.getElementById("battle-indicator");
const battleIndicatorCount = document.getElementById(
    "battle-indicator-count"
);

// Музыка
const musicListEl = document.getElementById("music-list");
const musicRefreshBtn = document.getElementById("music-refresh-btn");
const musicNowEl = document.getElementById("music-now");
const musicPauseBtn = document.getElementById("music-pause-btn");
const musicStopBtn = document.getElementById("music-stop-btn");
const musicVolumeInput = document.getElementById("music-volume");
const musicSinkSelect = document.getElementById("music-sink-select");
const musicUnlockBtn = document.getElementById("music-unlock-btn");
const sceneMusicSelect = document.getElementById("scene-music-select");

const masterMusicPlayer = new MusicPlayer({
    sink: "master",
    onBlockedChange(blocked) {
        musicUnlockBtn.hidden = !blocked;
    },
});

// Canvas редактора. ResizeObserver внутри MapView следит за контейнером.
const mapView = new MapView(editorCanvas, {
    role: "master",
    onResize: handleEditorResize,
});

// ---------------------------------------------------------------------------
// Соединения
// ---------------------------------------------------------------------------

// Дополнительный players-клиент только для чтения текущего эфира с сервера.
// Нужен, чтобы восстановить programState после перезагрузки мастера.
new GameSocket("players", {
    onMessage(message) {
        if (message.type !== "state" || !message.state) return;

        const wasLoaded = programStateLoaded;
        programState = normalizeState(message.state);

        // После перезагрузки мастера указка не должна застыть на столе
        let hideRestoredPointer = false;
        if (!wasLoaded && programState.pointer.visible) {
            programState = {
                ...programState,
                pointer: {
                    ...programState.pointer,
                    visible: false,
                },
            };
            hideRestoredPointer = true;
        }

        ensureProgramMusicState();

        // Музыкальные команды, сделанные до восстановления эфира,
        // отправляем теперь — уже с настоящими mode/scene/battle
        if (pendingMusicState) {
            programState.music = pendingMusicState;
            pendingMusicState = null;
            programTakenOver = true;
            socket.sendState(programState);
        }

        applyProgramMusicState();
        programStateLoaded = true;

        // При первой загрузке подтягиваем рисунки и пинги текущего
        // эфира в предпросмотр, если открыта та же сцена
        if (!wasLoaded) {
            syncPreviewOverlaysFromProgram();
            void loadProgramRawTokensFromFile();
        }

        if (hideRestoredPointer) {
            programTakenOver = true;
            socket.sendState(programState);
        }

        updateProgramLabel();
    },
});

// Основной канал мастера: на сервер отправляется только programState
const socket = new GameSocket("master", {
    onOpen() {
        setConnectionStatus(true);
        // Если пользователь уже управлял эфиром, после переподключения
        // возвращаем последнее programState на сервер.
        if (programTakenOver) {
            socket.sendState(programState);
        }
    },
    onClose() {
        setConnectionStatus(false);
    },
});

function setConnectionStatus(online) {
    connDot.classList.toggle("online", online);
    connText.textContent = online ? "Подключено" : "Нет соединения";
}

// ---------------------------------------------------------------------------
// Вспомогательные функции состояния
// ---------------------------------------------------------------------------

function loadPreviewMode() {
    const saved = localStorage.getItem(STORAGE_MODE);
    return MODES.includes(saved) ? saved : "blank";
}

function createDefaultMusicState() {
    const savedSink = localStorage.getItem(STORAGE_MUSIC_SINK);
    return {
        track: null,
        campaign: null,
        playing: false,
        volume: 0.8,
        sink: savedSink === "players" ? "players" : "master",
    };
}

function ensureProgramMusicState() {
    if (!programState.music) {
        programState.music = createDefaultMusicState();
    }
    return programState.music;
}

function clampMusicVolume(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return 0.8;
    return Math.min(Math.max(number, 0), 1);
}

// Применение музыки из programState к локальному audio (master-страница)
function applyProgramMusicState() {
    const music = ensureProgramMusicState();

    localStorage.setItem(STORAGE_MUSIC_SINK, music.sink);
    masterMusicPlayer.setState(music);
    renderMusicTab();
}

// Изменение музыки уходит игрокам сразу и не трогает остальные поля эфира
function sendMusicState(nextMusic) {
    programState = {
        ...programState,
        music: nextMusic,
    };

    masterMusicPlayer.setState(programState.music);
    renderMusicTab();

    if (!programStateLoaded) {
        // Отправим, когда придёт серверное состояние эфира
        pendingMusicState = nextMusic;
        return;
    }

    programTakenOver = true;
    socket.sendState(programState);
}

function musicTrackName(track) {
    if (!track || typeof track !== "string") return "";
    const parts = track.split("/");
    return parts[parts.length - 1] || track;
}

function playMusicTrack(track) {
    if (!currentCampaignId || typeof track !== "string" || !track) {
        return;
    }

    const current = ensureProgramMusicState();

    if (
        current.track === track &&
        current.campaign === currentCampaignId &&
        current.playing
    ) {
        return;
    }

    sendMusicState({
        ...current,
        track,
        campaign: currentCampaignId,
        playing: true,
    });
}

function toggleMusicPause() {
    const current = ensureProgramMusicState();
    if (!current.track) return;

    sendMusicState({
        ...current,
        playing: !current.playing,
    });
}

function stopMusic() {
    const current = ensureProgramMusicState();
    if (!current.track) return;

    sendMusicState({
        ...current,
        track: null,
        playing: false,
    });
}

function changeMusicVolume(value) {
    const current = ensureProgramMusicState();
    const volume = clampMusicVolume(value);

    if (current.volume === volume) return;

    sendMusicState({
        ...current,
        volume,
    });
}

function changeMusicSink(value) {
    const sink = value === "players" ? "players" : "master";
    const current = ensureProgramMusicState();

    localStorage.setItem(STORAGE_MUSIC_SINK, sink);

    if (current.sink === sink) return;

    sendMusicState({
        ...current,
        sink,
    });
}

// Какая музыка должна зазвучать при "На стол" (или null = не менять)
function musicForGoLive() {
    const current = ensureProgramMusicState();

    let track = null;
    if (previewState.mode === "battle") {
        // Музыка боя хранится в сессии, а не в собранном battle
        const session = getBattleSession();
        track =
            session && typeof session.music === "string"
                ? session.music
                : null;
    } else if (previewState.mode === "map" && previewState.sceneData) {
        track = previewState.sceneData.music || null;
    }

    if (!track || !previewState.campaign) {
        return current;
    }

    if (
        current.track !== track ||
        current.campaign !== previewState.campaign
    ) {
        return {
            ...current,
            track,
            campaign: previewState.campaign,
            playing: true,
        };
    }

    if (!current.playing) {
        return {
            ...current,
            playing: true,
        };
    }

    // Нужный трек уже играет — не перезапускаем
    return current;
}

function renderMusicTab() {
    const music = ensureProgramMusicState();

    if (music.track) {
        const name = musicTrackName(music.track);
        musicNowEl.textContent = music.playing
            ? name
            : `${name} (пауза)`;
    } else {
        musicNowEl.textContent = "ничего не играет";
    }

    musicPauseBtn.disabled = !music.track;
    musicPauseBtn.textContent = music.playing
        ? "пауза"
        : "продолжить";
    musicStopBtn.disabled = !music.track;
    musicVolumeInput.value = String(
        clampMusicVolume(music.volume)
    );
    musicSinkSelect.value = music.sink;

    musicListEl.innerHTML = "";

    if (!currentCampaignId) {
        const empty = document.createElement("div");
        empty.className = "music-empty";
        empty.textContent = "кампания не выбрана";
        musicListEl.appendChild(empty);
        return;
    }

    if (musicFiles.length === 0) {
        const empty = document.createElement("div");
        empty.className = "music-empty";
        empty.textContent = "треков нет";
        musicListEl.appendChild(empty);
        return;
    }

    for (const file of musicFiles) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "music-track";
        button.textContent = file.name;
        button.title = file.path;

        if (
            music.track === file.path &&
            music.campaign === currentCampaignId
        ) {
            button.classList.add("active");
        }

        button.addEventListener("click", () => {
            playMusicTrack(file.path);
        });
        musicListEl.appendChild(button);
    }
}

function fillMusicSelect(select, currentValue) {
    select.innerHTML = "";

    const emptyOption = document.createElement("option");
    emptyOption.value = "";
    emptyOption.textContent = "— нет —";
    select.appendChild(emptyOption);

    for (const file of musicFiles) {
        const option = document.createElement("option");
        option.value = file.path;
        option.textContent = file.name;
        select.appendChild(option);
    }

    const value = currentValue || "";
    if (value && !musicFiles.some((file) => file.path === value)) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = `${musicTrackName(value)} (нет в списке)`;
        select.appendChild(option);
    }

    select.value = value;
}

function renderSceneMusicSelect() {
    const scene = previewState.sceneData;
    const current =
        scene && typeof scene.music === "string" ? scene.music : "";

    fillMusicSelect(sceneMusicSelect, current);
    sceneMusicSelect.disabled = !scene;
}

function renderMusicUi() {
    renderMusicTab();
    renderSceneMusicSelect();
}

function normalizeState(state) {
    return {
        mode: MODES.includes(state && state.mode) ? state.mode : "blank",
        campaign: (state && state.campaign) || null,
        scene: (state && state.scene) || null,
        sceneData: (state && state.sceneData) || null,
        dialogue:
            state && state.dialogue && typeof state.dialogue === "object"
                ? state.dialogue
                : null,
        battle:
            state && state.battle && typeof state.battle === "object"
                ? state.battle
                : null,
        focusTokenId:
            state && typeof state.focusTokenId === "string"
                ? state.focusTokenId
                : null,
        drawings:
            state && Array.isArray(state.drawings)
                ? state.drawings
                : [],
        pings:
            state && Array.isArray(state.pings) ? state.pings : [],
        pointer: normalizePointerState(state && state.pointer),
        music: normalizeMusicState(state && state.music),
    };
}

function sceneNameOf(state) {
    if (
        state &&
        state.sceneData &&
        typeof state.sceneData.name === "string" &&
        state.sceneData.name.trim()
    ) {
        return state.sceneData.name;
    }
    if (state && state.scene) {
        return String(state.scene);
    }
    return "не выбрана";
}

function persistPreview() {
    if (previewState.campaign) {
        localStorage.setItem(STORAGE_CAMPAIGN, previewState.campaign);
    } else {
        localStorage.removeItem(STORAGE_CAMPAIGN);
    }

    if (previewState.scene) {
        localStorage.setItem(STORAGE_SCENE, previewState.scene);
    } else {
        localStorage.removeItem(STORAGE_SCENE);
    }

    localStorage.setItem(STORAGE_MODE, previewState.mode);
}

function updatePreviewLabel() {
    previewSceneNameEl.textContent = sceneNameOf(previewState);
}

function updateProgramLabel() {
    programSceneNameEl.textContent = sceneNameOf(programState);
    updateBackToMapButton();
}

// Кнопка «← на карту» видна, когда в эфире диалог или бой.
function updateBackToMapButton() {
    if (!backToMapBtn) return;
    backToMapBtn.hidden =
        programState.mode !== "dialogue" &&
        programState.mode !== "battle";
}

// Возврат из эфирного диалога/боя на карту: режим меняется, кампания,
// сцена и sceneData остаются прежними, сессия боя не сбрасывается.
// Музыку не трогаем.
function returnToMapLive() {
    if (
        programState.mode !== "dialogue" &&
        programState.mode !== "battle"
    ) {
        return;
    }

    closeTokenMenu();
    cancelAttackTargeting();
    clearBattleLiveTimer();

    const previousMode = programState.mode;

    programState = {
        ...programState,
        mode: "map",
    };
    programTakenOver = true;
    socket.sendState(programState);
    updateProgramLabel();

    // Если в предпросмотре открыта та же сцена, синхронизируем и его
    if (
        previewState.campaign === programState.campaign &&
        previewState.scene === programState.scene &&
        previewState.mode === previousMode
    ) {
        previewState = { ...previewState, mode: "map" };
        persistPreview();
        renderPreviewUi();
        postPreviewToCue();
    }
}

// Вход в бой на столе (кнопка B и синхронизация после добавления).
// Кампания, сцена и sceneData эфира не меняются, сессия та же.
function enterBattleOnAir() {
    if (!isBattleActive() || !programStateLoaded) return;

    if (
        programState.campaign &&
        programState.campaign !== currentCampaignId
    ) {
        return;
    }

    const resolved = getResolvedBattle();
    if (!resolved) return;

    closeTokenMenu();
    cancelAttackTargeting();
    clearBattleLiveTimer();

    programState = {
        ...programState,
        mode: "battle",
        battle: structuredClone(resolved),
    };
    programTakenOver = true;
    socket.sendState(programState);
    updateProgramLabel();

    playBattleMusic();

    // Если в предпросмотре та же сцена — показываем редактор боя
    if (
        previewState.campaign === programState.campaign &&
        previewState.scene === programState.scene &&
        previewState.mode !== "battle"
    ) {
        previewState = {
            ...previewState,
            mode: "battle",
            battle: structuredClone(resolved),
        };
        persistPreview();
        renderPreviewUi();
        postPreviewToCue();
    }
}

function highlightActiveMode() {
    for (const button of buttons) {
        const isActive = button.dataset.mode === previewState.mode;
        button.classList.toggle("active", isActive);
        button.setAttribute("aria-pressed", String(isActive));
    }
}

function highlightActiveScene() {
    for (const item of sceneListEl.querySelectorAll(".scene-item")) {
        item.classList.toggle("active", item.dataset.sceneId === previewState.scene);
    }
}

function isPreviewSceneOnAir() {
    return Boolean(
        previewState.campaign &&
            previewState.scene &&
            programState.campaign === previewState.campaign &&
            programState.scene === previewState.scene
    );
}

// ---------------------------------------------------------------------------
// Токены-ссылки на игроков и экземпляры NPC
// ---------------------------------------------------------------------------

function tokenNumber(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function actorSnapshotForCampaign(campaignId) {
    if (!campaignId) return null;
    const snapshot = getActorsSnapshot();
    if (!snapshot || snapshot.campaignId !== campaignId) return null;
    return snapshot;
}

function findPlayerEntry(snapshot, id) {
    if (!snapshot || !Array.isArray(snapshot.players)) return null;
    return (
        snapshot.players.find(
            (entry) => entry && entry.id === id && !entry.error
        ) || null
    );
}

function findInstanceEntry(snapshot, id) {
    if (!snapshot || !Array.isArray(snapshot.instances)) return null;
    return (
        snapshot.instances.find(
            (entry) => entry && entry.id === id && !entry.error
        ) || null
    );
}

function findTemplateEntry(snapshot, id) {
    if (!snapshot || !Array.isArray(snapshot.campaignTemplates)) {
        return null;
    }
    return (
        snapshot.campaignTemplates.find(
            (entry) => entry && entry.id === id && !entry.error
        ) || null
    );
}

/**
 * Превращает один токен-ссылку в обычный токен прежнего формата.
 * Свободные токены (без ref) возвращаются как есть.
 * Для мастера потерянные ссылки можно пометить (includeLost).
 * Для эфира и cue потерянные ссылки не попадают вовсе.
 */
function resolveActorToken(rawToken, snapshot, { includeLost = false } = {}) {
    if (!rawToken || typeof rawToken !== "object") return null;

    const x = tokenNumber(rawToken.x, 0);
    const y = tokenNumber(rawToken.y, 0);
    const hasRef =
        rawToken.ref && typeof rawToken.ref === "object";

    if (!hasRef) {
        // Старый свободный токен: поля имени, картинки, размера и
        // скорости берутся из самого файла сцены.
        return { ...rawToken };
    }

    const base = {
        id: rawToken.id,
        x,
        y,
        visible: rawToken.visible !== false,
        showRange: Boolean(rawToken.showRange),
    };

    const ref = rawToken.ref;
    let resolved = null;

    if (ref.type === "player" && typeof ref.id === "string") {
        const entry = findPlayerEntry(snapshot, ref.id);
        if (entry) {
            resolved = {
                name: entry.name || entry.id,
                image: entry.hasToken ? entry.tokenPath : null,
                size: Math.max(0.25, tokenNumber(entry.size, 1)),
                speed: Math.max(0, tokenNumber(entry.speed, 30)),
                dead: Boolean(entry.dead),
            };
        }
    } else if (ref.type === "instance" && typeof ref.id === "string") {
        const instance = findInstanceEntry(snapshot, ref.id);
        if (instance) {
            const template = findTemplateEntry(
                snapshot,
                instance.template
            );
            resolved = {
                name: instance.name || instance.id,
                // Картинка токена берётся у шаблона экземпляра
                image:
                    template && template.hasToken
                        ? template.tokenPath
                        : null,
                size: Math.max(0.25, tokenNumber(instance.size, 1)),
                speed: Math.max(0, tokenNumber(instance.speed, 0)),
                dead: Boolean(instance.dead),
            };
        }
    }

    if (!resolved) {
        if (!includeLost) return null;
        return {
            ...base,
            name: "потерян",
            image: null,
            size: 1,
            speed: 0,
            dead: false,
            lost: true,
        };
    }

    return {
        ...base,
        name: resolved.name,
        image: resolved.image,
        size: resolved.size,
        speed: resolved.speed,
        dead: resolved.dead,
    };
}

function resolveSceneTokens(
    sceneData,
    campaignId,
    { forPlayers = false } = {}
) {
    if (!sceneData || typeof sceneData !== "object") return sceneData;

    const snapshot = actorSnapshotForCampaign(campaignId);
    const tokens = [];

    for (const rawToken of getTokens(sceneData)) {
        const token = resolveActorToken(rawToken, snapshot, {
            includeLost: !forPlayers,
        });
        if (token) tokens.push(token);
    }

    return {
        ...sceneData,
        tokens,
    };
}

// Resolved-версия сцены для мастера: ссылки превращены в обычные
// токены, потерянные ссылки помечены и остаются видимыми только мастеру.
function resolveTokens(sceneData) {
    return resolveSceneTokens(
        sceneData,
        previewState.campaign,
        { forPlayers: false }
    );
}

function getResolvedPreviewScene() {
    if (!previewState.sceneData) return null;
    return resolveTokens(previewState.sceneData);
}

function getResolvedPreviewToken(tokenId) {
    const scene = getResolvedPreviewScene();
    if (!scene) return null;
    return (
        getTokens(scene).find(
            (token) => token && token.id === tokenId
        ) || null
    );
}

// Отправляем состояние предпросмотра в cue-iframe через postMessage.
// На сервер предпросмотр не уходит. Cue — это экран игроков, поэтому
// в него попадают только resolved-токены без потерянных ссылок.
function postPreviewToCue() {
    const cueWindow = previewFrame.contentWindow;
    if (!cueWindow) return;

    const cueState = previewState.sceneData
        ? {
              ...previewState,
              sceneData: resolveSceneTokens(
                  previewState.sceneData,
                  previewState.campaign,
                  { forPlayers: true }
              ),
          }
        : previewState;

    cueWindow.postMessage(
        { type: "preview-state", state: cueState },
        location.origin
    );
}

// ---------------------------------------------------------------------------
// Предпросмотр / эфир
// ---------------------------------------------------------------------------

function updatePreview(nextState, { auto = true } = {}) {
    previewState = nextState;
    persistPreview();
    renderPreviewUi();
    postPreviewToCue();

    if (auto && autoLive) {
        goLive();
    }
}

// Изменение данных сцены без полной перерисовки формы.
function commitSceneData(
    nextScene,
    {
        liveEdit = null,
        refreshTokens = false,
        refreshFiles = false,
    } = {}
) {
    if (!previewState.sceneData) return;

    previewState = { ...previewState, sceneData: nextScene };

    if (mapView) {
        mapView.setScene(
            resolveSceneTokens(nextScene, previewState.campaign),
            previewState.campaign
        );
        mapView.setSelectedTokenId(
            mapTool === "tokens" ? selectedTokenId : null
        );
    }

    if (refreshTokens) {
        renderTokenList();
        renderSelectedTokenPanel();
    }
    if (refreshFiles) renderFileSelects();

    syncGridInputs();
    syncFogControls();
    postPreviewToCue();

    if (liveEdit) {
        if (liveEdit.type === "fog") {
            pushLiveFog(nextScene);
        } else {
            pushLiveSceneEdit(liveEdit, nextScene);
        }
    }

    markSceneChanged();
}

// Живой эфир: перетаскивание токена, движение камеры и настройка
// показа радиуса выбранного токена. Отправляем только эти поля,
// не затирая остальные данные сцены (стены, showWalls и прочие
// правки по-прежнему ждут «На стол»).
function pushLiveSceneEdit(edit, previewScene) {
    if (!isPreviewSceneOnAir() || !edit) return;
    if (
        !programState.sceneData ||
        typeof programState.sceneData !== "object"
    ) {
        return;
    }

    const nextScene = structuredClone(programState.sceneData);
    let nextFocus = programState.focusTokenId || null;

    if (edit.type === "camera") {
        nextScene.camera = structuredClone(previewScene.camera);
    } else if (edit.type === "token") {
        const previewToken = getTokens(previewScene).find(
            (token) => token && token.id === edit.tokenId
        );
        if (!previewToken) return;

        const programTokens = Array.isArray(nextScene.tokens)
            ? nextScene.tokens
            : [];
        const programToken = programTokens.find(
            (token) => token && token.id === edit.tokenId
        );

        // Позиция хранится и в сырых токенах: если ссылка была
        // потерянной, токен появится на столе уже в новом месте.
        const rawToken = programRawTokens.find(
            (token) => token && token.id === edit.tokenId
        );
        if (rawToken) {
            rawToken.x = previewToken.x;
            rawToken.y = previewToken.y;
        }

        // Новый токен, которого ещё нет в эфире, не добавляем
        if (!programToken) return;

        programToken.x = previewToken.x;
        programToken.y = previewToken.y;
    } else if (edit.type === "token-range") {
        const programTokens = Array.isArray(nextScene.tokens)
            ? nextScene.tokens
            : [];
        const programToken = programTokens.find(
            (token) => token && token.id === edit.tokenId
        );

        const rawToken = programRawTokens.find(
            (token) => token && token.id === edit.tokenId
        );
        if (rawToken) {
            rawToken.showRange = Boolean(edit.showRange);
        }

        // Новый токен появится в эфире только после «На стол»
        if (!programToken) return;

        programToken.showRange = Boolean(edit.showRange);

        // Настройка относится к выбранному токену — игроки
        // сразу показывают (или скрывают) его радиус
        nextFocus = edit.tokenId;
    } else if (edit.type === "token-visible") {
        // «Скрыть/Показать игрокам» для сцены, которая уже на столе
        const programTokens = Array.isArray(nextScene.tokens)
            ? nextScene.tokens
            : [];
        const programToken = programTokens.find(
            (token) => token && token.id === edit.tokenId
        );

        const rawToken = programRawTokens.find(
            (token) => token && token.id === edit.tokenId
        );
        if (rawToken) {
            rawToken.visible = Boolean(edit.visible);
        }

        // Новый токен появится в эфире только после «На стол»
        if (!programToken) return;

        programToken.visible = Boolean(edit.visible);
    } else {
        return;
    }

    programState = {
        ...programState,
        sceneData: nextScene,
        focusTokenId: nextFocus,
    };
    programTakenOver = true;
    socket.sendState(programState);
}

// Живое обновление только тумана: стены, showWalls и остальные
// поля программы не затираются. Отправка троттлится.
function pushLiveFog(previewScene) {
    if (!isPreviewSceneOnAir() || !programState.sceneData) return;
    if (!previewScene || typeof previewScene !== "object") return;

    const nextScene = {
        ...programState.sceneData,
        fog: structuredClone(normalizeFog(previewScene.fog)),
    };

    programState = {
        ...programState,
        sceneData: nextScene,
    };
    programTakenOver = true;
    scheduleLiveFogSend();
}

// Собирает состояние эфира с актуальным туманом из предпросмотра.
// Так отложенная отправка не теряет последние движения кисти, даже
// если за это время пришло эхо предыдущего состояния с сервера.
function sendLiveFogState() {
    if (!isPreviewSceneOnAir() || !programState.sceneData) return;
    if (!previewState.sceneData) return;

    const nextScene = {
        ...programState.sceneData,
        fog: structuredClone(
            normalizeFog(previewState.sceneData.fog)
        ),
    };

    programState = {
        ...programState,
        sceneData: nextScene,
    };
    lastFogSendAt = Date.now();
    socket.sendState(programState);
}

// Не чаще одного сообщения в 50 мс. Если кисть рисует быстрее,
// отправляется последнее накопленное состояние.
function scheduleLiveFogSend() {
    const now = Date.now();
    const wait = Math.max(
        0,
        FOG_SEND_INTERVAL_MS - (now - lastFogSendAt)
    );

    if (wait === 0) {
        if (fogSendTimer !== null) {
            window.clearTimeout(fogSendTimer);
            fogSendTimer = null;
        }
        sendLiveFogState();
        return;
    }

    if (fogSendTimer !== null) return;

    fogSendTimer = window.setTimeout(() => {
        fogSendTimer = null;
        sendLiveFogState();
    }, wait);
}

// Копируем предпросмотр в эфир и отправляем на сервер.
function goLive() {
    const sceneChanged =
        programState.campaign !== previewState.campaign ||
        programState.scene !== previewState.scene;

    // При смене сцены в эфире рисунки и пинги очищаются
    if (sceneChanged) {
        previewState = {
            ...previewState,
            drawings: [],
            pings: [],
        };
        drawingUndoStack.length = 0;

        if (dragState && dragState.type === "drawing") {
            dragState = null;
        }
        if (overlaySendTimer !== null) {
            window.clearTimeout(overlaySendTimer);
            overlaySendTimer = null;
        }

        syncMasterOverlays();
        syncDrawControls();
        postPreviewToCue();
    }

    const nextState = structuredClone(previewState);
    nextState.drawings = pruneDrawings(nextState.drawings);
    nextState.pings = prunePings(nextState.pings);

    // В эфир и в файл сцены уходят разные вещи: в состояние игроков —
    // уже resolved-токены (без потерянных ссылок), в файл — сырые ref.
    programRawTokens = structuredClone(
        previewState.sceneData ? getTokens(previewState.sceneData) : []
    );
    if (previewState.sceneData) {
        nextState.sceneData = structuredClone(
            resolveSceneTokens(
                previewState.sceneData,
                previewState.campaign,
                { forPlayers: true }
            )
        );
    } else {
        nextState.sceneData = null;
    }

    // Если выбранный токен потерян или не попал в эфир — фокус сбрасываем
    if (nextState.focusTokenId) {
        const hasFocus = getTokens(nextState.sceneData).some(
            (token) => token && token.id === nextState.focusTokenId
        );
        if (!hasFocus) nextState.focusTokenId = null;
    }

    // При выводе на стол речь всегда выключена
    if (nextState.dialogue) {
        nextState.dialogue.talking = false;
    }

    // Музыка — отдельный канал: привязки сцены/боя применяются здесь,
    // а без привязки текущая музыка не меняется
    nextState.music = musicForGoLive();

    programState = nextState;
    programTakenOver = true;

    masterMusicPlayer.setState(programState.music);
    renderMusicTab();

    updateProgramLabel();
    socket.sendState(programState);
}

// Диалог уже на столе и это тот же NPC?
function isDialogueOnAirSameNpc() {
    return Boolean(
        programState.mode === "dialogue" &&
            programState.dialogue &&
            previewState.dialogue &&
            programState.dialogue.npc === previewState.dialogue.npc
    );
}

// Речь и caption уходят на стол сразу, если диалог уже в эфире
function pushLiveDialogue(fields) {
    if (!isDialogueOnAirSameNpc()) return;

    programState = {
        ...programState,
        dialogue: {
            ...programState.dialogue,
            ...fields,
        },
    };
    programTakenOver = true;
    socket.sendState(programState);
}

// talking меняется по Пробелу или кнопке «говорит»
function setDialogueTalking(talking) {
    if (!previewState.dialogue) return;
    if (previewState.dialogue.talking === talking) return;

    previewState = {
        ...previewState,
        dialogue: {
            ...previewState.dialogue,
            talking,
        },
    };

    postPreviewToCue();
    updateDialogueControls();
    pushLiveDialogue({ talking });
}

// Поле caption и кнопка «говорит» видны в режиме диалога
function updateDialogueControls() {
    const dialogue = previewState.dialogue;
    const show = previewState.mode === "dialogue" && Boolean(dialogue);

    dialogueControls.hidden = !show;

    if (!show) {
        dialogueTalkBtn.classList.remove("talking");
        return;
    }

    if (document.activeElement !== dialogueCaptionInput) {
        dialogueCaptionInput.value = dialogue.caption || "";
    }

    dialogueTalkBtn.classList.toggle(
        "talking",
        Boolean(dialogue.talking)
    );
}

function updateDialogueCaption() {
    if (!previewState.dialogue) return;

    const caption = dialogueCaptionInput.value;
    previewState = {
        ...previewState,
        dialogue: {
            ...previewState.dialogue,
            caption,
        },
    };

    postPreviewToCue();
    pushLiveDialogue({ caption });
}

function setPreviewMode(mode) {
    if (!MODES.includes(mode)) return;

    if (mode !== "map") {
        cancelAttackTargeting();
    }

    // «Чёрный экран» — аварийная кнопка: уходит на стол всегда,
    // независимо от переключателя «Сразу на стол».
    updatePreview({ ...previewState, mode }, { auto: mode !== "blank" });

    if (mode === "blank") {
        goLive();
    }
}

// ---------------------------------------------------------------------------
// Интерфейс предпросмотра
// ---------------------------------------------------------------------------

function updateEditorVisibility() {
    const showMapEditor = previewState.mode === "map";
    const showBattleEditor = previewState.mode === "battle";

    mapEditorEl.hidden = !showMapEditor;
    battleEditorEl.hidden = !showBattleEditor;
    previewFrame.hidden = showMapEditor || showBattleEditor;

    if (!showMapEditor && dragState) {
        if (dragState.type === "drawing") {
            finishDrawingStroke();
        }
        dragState = null;
    }

    if (!showMapEditor) {
        cancelAttackTargeting();
    }

    if (!showMapEditor && mapView) {
        mapView.setWallPreview(null);
    }

    if (showMapEditor && mapView) {
        mapView.setViewport(masterView);
        mapView.requestRender();
    }

    syncPointerForEditor();
}

function renderPreviewUi() {
    updatePreviewLabel();
    highlightActiveMode();
    highlightActiveScene();
    updateEditorVisibility();
    syncEditor();
    syncEditorForm();
    renderNpcList();
    updateDialogueControls();
    renderBattleEditor();
    renderMusicTab();
}

// ---------------------------------------------------------------------------
// Работа с API
// ---------------------------------------------------------------------------

async function fetchJson(url, options = {}) {
    const response = await fetch(url, options);

    let data = null;
    try {
        data = await response.json();
    } catch {
        // У ответа может не быть тела
    }

    if (!response.ok) {
        const detail = data && data.detail;
        throw new Error(
            typeof detail === "string" ? detail : `HTTP ${response.status}`
        );
    }

    return data;
}

function postJson(url, body) {
    return fetchJson(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
}

function campaignUrl(campaignId) {
    return `/api/campaigns/${encodeURIComponent(campaignId)}`;
}

function sceneUrl(campaignId, sceneId) {
    return `${campaignUrl(campaignId)}/scenes/${encodeURIComponent(sceneId)}`;
}

function filesUrl(campaignId, folder) {
    return `${campaignUrl(campaignId)}/files/${folder}`;
}

function npcsUrl(campaignId) {
    return `${campaignUrl(campaignId)}/npcs`;
}

function npcUrl(campaignId, npcId) {
    return `${npcsUrl(campaignId)}/${encodeURIComponent(npcId)}`;
}

// ---------------------------------------------------------------------------
// Автосохранение сцены
// ---------------------------------------------------------------------------

function setSaveStatus(status) {
    if (status === "saving") {
        saveIndicator.textContent = "сохраняется";
        saveIndicator.className = "save-indicator saving";
    } else if (status === "error") {
        saveIndicator.textContent = "ошибка сохранения";
        saveIndicator.className = "save-indicator error";
    } else {
        saveIndicator.textContent = "сохранено";
        saveIndicator.className = "save-indicator saved";
    }
}

function markSceneChanged() {
    if (!previewState.campaign || !previewState.scene || !previewState.sceneData) {
        return;
    }

    pendingRevision += 1;
    setSaveStatus("saving");

    if (saveTimer !== null) {
        clearTimeout(saveTimer);
    }
    saveTimer = setTimeout(() => {
        saveTimer = null;
        enqueueSave();
    }, SAVE_DELAY_MS);
}

function enqueueSave() {
    const campaignId = previewState.campaign;
    const sceneId = previewState.scene;
    const sceneData = previewState.sceneData;

    if (!campaignId || !sceneId || !sceneData) {
        return saveChain;
    }

    const revision = pendingRevision;
    const payload = structuredClone(sceneData);

    saveChain = saveChain.then(async () => {
        try {
            await fetchJson(sceneUrl(campaignId, sceneId), {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
            });
            savedRevision = Math.max(savedRevision, revision);
            if (savedRevision >= pendingRevision) {
                setSaveStatus("saved");
            }
        } catch (error) {
            console.error("Не удалось сохранить сцену:", error);
            setSaveStatus("error");
        }
    });

    return saveChain;
}

async function flushPendingSave() {
    if (saveTimer !== null) {
        clearTimeout(saveTimer);
        saveTimer = null;
        enqueueSave();
    }
    await saveChain;
}

// ---------------------------------------------------------------------------
// Кампании, сцены и файлы
// ---------------------------------------------------------------------------

async function refreshCampaignList() {
    campaigns = await fetchJson("/api/campaigns");

    campaignSelect.innerHTML = "";

    if (campaigns.length === 0) {
        const option = document.createElement("option");
        option.textContent = "нет кампаний";
        option.disabled = true;
        option.selected = true;
        campaignSelect.appendChild(option);
        return;
    }

    for (const campaign of campaigns) {
        const option = document.createElement("option");
        option.value = campaign.id;
        option.textContent = campaign.name;
        campaignSelect.appendChild(option);
    }
}

function updateCampaignControls() {
    const hasCampaign = Boolean(currentCampaignId);
    newSceneBtn.disabled = !hasCampaign;
    newNpcBtn.disabled = !hasCampaign;
}

async function loadSceneInfo(campaignId, sceneIds) {
    return Promise.all(
        sceneIds.map(async (sceneId) => {
            try {
                const scene = await fetchJson(sceneUrl(campaignId, sceneId));
                return { id: sceneId, name: (scene && scene.name) || sceneId };
            } catch (error) {
                console.error(`Не удалось загрузить сцену ${sceneId}:`, error);
                return { id: sceneId, name: sceneId };
            }
        })
    );
}

async function loadFileLists() {
    if (!currentCampaignId) {
        mapFiles = [];
        tokenFiles = [];
        npcFiles = [];
        musicFiles = [];
        renderFileSelects();
        refreshNpcFormFiles();
        setBattleMusicFiles([]);
        renderMusicUi();
        return;
    }

    const campaignId = currentCampaignId;

    try {
        const [maps, tokens, npcs, music] = await Promise.all([
            fetchJson(filesUrl(campaignId, "maps")),
            fetchJson(filesUrl(campaignId, "tokens")),
            fetchJson(filesUrl(campaignId, "npc")),
            fetchJson(filesUrl(campaignId, "music")),
        ]);

        if (currentCampaignId !== campaignId) return;

        mapFiles = Array.isArray(maps) ? maps : [];
        tokenFiles = Array.isArray(tokens) ? tokens : [];
        npcFiles = Array.isArray(npcs) ? npcs : [];
        musicFiles = Array.isArray(music) ? music : [];
    } catch (error) {
        console.error("Не удалось загрузить список файлов:", error);
        if (currentCampaignId === campaignId) {
            mapFiles = [];
            tokenFiles = [];
            npcFiles = [];
            musicFiles = [];
        }
    }

    renderFileSelects();
    refreshNpcFormFiles();
    setBattleMusicFiles(musicFiles);
    renderMusicUi();

    // Файлы могли появиться — пробуем загрузить картинки ещё раз
    syncEditor();
}

function isValidCamera(camera) {
    return Boolean(
        camera &&
            Number.isFinite(Number(camera.x)) &&
            Number.isFinite(Number(camera.y)) &&
            Number.isFinite(Number(camera.w)) &&
            Number(camera.w) > 0
    );
}

// Нормализует сцену: подставляет значения для старых файлов,
// сохраняя все неизвестные поля.
function buildSceneData(raw, image) {
    const source = raw && typeof raw === "object" ? raw : {};
    const rawGrid =
        source.grid && typeof source.grid === "object"
            ? source.grid
            : {};
    // Сохраняем неизвестные поля grid, нормализуя известные
    const grid = { ...rawGrid, ...getGrid(source) };
    const tokens = Array.isArray(source.tokens) ? source.tokens : [];
    const walls = normalizeWalls(
        Array.isArray(source.walls) ? source.walls : []
    );

    let camera;

    if (isValidCamera(source.camera)) {
        const width = Number(source.camera.w);
        camera = {
            x: Number(source.camera.x),
            y: Number(source.camera.y),
            w: width,
            h: width / (16 / 9),
        };
    } else if (image) {
        camera = fitViewport(
            image.naturalWidth || image.width,
            image.naturalHeight || image.height
        );
    } else {
        camera = { x: 0, y: 0, w: 1920, h: 1080 };
    }

    return {
        ...source,
        version: source.version ?? 1,
        name: typeof source.name === "string" ? source.name : "",
        map: typeof source.map === "string" && source.map ? source.map : null,
        music:
            typeof source.music === "string" && source.music
                ? source.music
                : null,
        showWalls: Boolean(source.showWalls),
        walls,
        grid,
        tokens,
        fog: normalizeFog(source.fog),
        camera,
    };
}

async function selectCampaign(campaignId, sceneToOpen = null, options = {}) {
    await flushPendingSave();
    await flushBattleSave();

    let campaign;
    try {
        campaign = await fetchJson(campaignUrl(campaignId));
    } catch (error) {
        console.error("Не удалось загрузить кампанию:", error);
        return;
    }

    currentCampaignId = campaignId;
    currentCampaign = campaign;
    campaignSelect.value = campaignId;

    // Активные игроки и NPC — отдельная вкладка колоды
    setActorsCampaign(
        campaignId,
        typeof campaign.name === "string"
            ? campaign.name
            : campaignId
    );

    currentMapImage = null;
    selectedTokenId = null;
    closeTokenMenu();
    cancelAttackTargeting();
    clearBattleLiveTimer();
    mapFiles = [];
    tokenFiles = [];
    npcFiles = [];
    musicFiles = [];
    dragState = null;
    closeNpcForm();
    resetWallEditorState();
    resetFogEditorState();
    resetDrawingEditorState();
    resetPointerEditorState();
    fitMasterView(null);

    // Смена кампании сбрасывает сцену, диалог и бой предпросмотра,
    // но не меняет эфир.
    updatePreview(
        {
            ...previewState,
            campaign: campaignId,
            scene: null,
            sceneData: null,
            dialogue: null,
            battle: null,
            focusTokenId: null,
            drawings: [],
            pings: [],
            pointer: {
                x: null,
                y: null,
                visible: false,
                pulseT: 0,
            },
        },
        { auto: false }
    );

    currentScenes = [];
    renderSceneList();
    renderNpcList();
    updateCampaignControls();

    await Promise.all([
        loadFileLists(),
        setBattleCampaign(campaignId),
    ]);
    updateBattleIndicator();

    const sceneIds = Array.isArray(currentCampaign.scenes)
        ? currentCampaign.scenes
        : [];
    currentScenes = await loadSceneInfo(campaignId, sceneIds);
    renderSceneList();

    if (sceneToOpen && currentScenes.some((scene) => scene.id === sceneToOpen)) {
        await openScene(sceneToOpen, { auto: options.auto !== false });
    } else {
        setSaveStatus("saved");
    }
}

function renderSceneList() {
    sceneListEl.innerHTML = "";

    if (!currentCampaignId) {
        const empty = document.createElement("div");
        empty.className = "scene-list-empty";
        empty.textContent = "кампания не выбрана";
        sceneListEl.appendChild(empty);
        return;
    }

    if (currentScenes.length === 0) {
        const empty = document.createElement("div");
        empty.className = "scene-list-empty";
        empty.textContent = "сцен пока нет";
        sceneListEl.appendChild(empty);
        return;
    }

    for (const scene of currentScenes) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "scene-item";
        button.dataset.sceneId = scene.id;
        if (scene.id === previewState.scene) {
            button.classList.add("active");
        }
        button.textContent = scene.name;
        button.title = scene.name;
        button.addEventListener("click", () => openScene(scene.id));
        sceneListEl.appendChild(button);
    }
}

// Клик по сцене загружает её в предпросмотр, но не в эфир.
async function openScene(sceneId, { auto = true } = {}) {
    if (!currentCampaignId) return;

    await flushPendingSave();
    cancelAttackTargeting();
    closeTokenMenu();
    resetWallEditorState();
    resetFogEditorState();
    resetDrawingEditorState();
    resetPointerEditorState();

    let raw;
    try {
        raw = await fetchJson(sceneUrl(currentCampaignId, sceneId));
    } catch (error) {
        console.error("Не удалось открыть сцену:", error);
        return;
    }

    const mapUrl = assetUrl(currentCampaignId, raw && raw.map);
    const image = mapUrl ? await loadImage(mapUrl) : null;

    currentMapImage = image;
    selectedTokenId = null;
    closeTokenMenu();
    fitMasterView(image);

    const sceneData = buildSceneData(raw, image);

    // Если открываем сцену, которая уже в эфире, подтягиваем её
    // рисунки и пинги; иначе у предпросмотра свои, пока пустые.
    const onAirSameScene =
        programState.campaign === currentCampaignId &&
        programState.scene === sceneId;
    const drawings = onAirSameScene
        ? structuredClone(pruneDrawings(programState.drawings))
        : [];
    const pings = onAirSameScene
        ? structuredClone(prunePings(programState.pings))
        : [];

    // Сырые ссылки эфирной сцены нужны для живого обновления токенов
    if (onAirSameScene) {
        programRawTokens = structuredClone(getTokens(sceneData));
    }

    updatePreview(
        {
            ...previewState,
            campaign: currentCampaignId,
            scene: sceneId,
            sceneData,
            focusTokenId: null,
            drawings,
            pings,
            pointer: {
                x: null,
                y: null,
                visible: false,
                pulseT: 0,
            },
        },
        { auto }
    );

    setSaveStatus("saved");
}

async function createCampaign() {
    const name = prompt("Название кампании");
    if (name === null) return;

    const trimmed = name.trim();
    if (!trimmed) return;

    try {
        const created = await postJson("/api/campaigns", { name: trimmed });
        await refreshCampaignList();
        await selectCampaign(created.id);
    } catch (error) {
        console.error("Не удалось создать кампанию:", error);
        alert(`Не удалось создать кампанию: ${error.message}`);
    }
}

async function createScene() {
    if (!currentCampaignId) return;

    const name = prompt("Название сцены");
    if (name === null) return;

    const trimmed = name.trim();
    if (!trimmed) return;

    try {
        const created = await postJson(
            `${campaignUrl(currentCampaignId)}/scenes`,
            { name: trimmed }
        );

        currentCampaign = await fetchJson(campaignUrl(currentCampaignId));
        const sceneIds = Array.isArray(currentCampaign.scenes)
            ? currentCampaign.scenes
            : [];
        currentScenes = await loadSceneInfo(currentCampaignId, sceneIds);
        renderSceneList();

        await openScene(created.id);
    } catch (error) {
        console.error("Не удалось создать сцену:", error);
        alert(`Не удалось создать сцену: ${error.message}`);
    }
}

// ---------------------------------------------------------------------------
// NPC и диалог
// ---------------------------------------------------------------------------

function getCampaignNpcs() {
    const npcs = currentCampaign && currentCampaign.npcs;
    if (!Array.isArray(npcs)) return [];
    return npcs.filter((npc) => npc && typeof npc === "object");
}

function normalizeNpcColor(value) {
    return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value)
        ? value
        : "#e63946";
}

function renderNpcList() {
    npcListEl.innerHTML = "";

    if (!currentCampaignId) {
        const empty = document.createElement("div");
        empty.className = "npc-empty";
        empty.textContent = "кампания не выбрана";
        npcListEl.appendChild(empty);
        return;
    }

    const npcs = getCampaignNpcs();
    if (npcs.length === 0) {
        const empty = document.createElement("div");
        empty.className = "npc-empty";
        empty.textContent = "NPC пока нет";
        npcListEl.appendChild(empty);
        return;
    }

    for (const npc of npcs) {
        const row = document.createElement("div");
        row.className = "npc-row";
        if (previewState.dialogue && previewState.dialogue.npc === npc.id) {
            row.classList.add("active");
        }

        const selectButton = document.createElement("button");
        selectButton.type = "button";
        selectButton.className = "npc-select";

        const imageUrl = assetUrl(currentCampaignId, npc.image);
        if (imageUrl) {
            const thumb = document.createElement("img");
            thumb.className = "npc-thumb";
            thumb.src = imageUrl;
            thumb.alt = "";
            thumb.loading = "lazy";
            selectButton.appendChild(thumb);
        } else {
            const placeholder = document.createElement("span");
            placeholder.className = "npc-thumb-empty";
            selectButton.appendChild(placeholder);
        }

        const name = document.createElement("span");
        name.className = "npc-name";
        name.textContent = npc.name || npc.id || "NPC";
        selectButton.appendChild(name);

        selectButton.addEventListener("click", () => loadNpcDialogue(npc));
        row.appendChild(selectButton);

        const actions = document.createElement("div");
        actions.className = "npc-row-actions";

        const editButton = document.createElement("button");
        editButton.type = "button";
        editButton.className = "token-action";
        editButton.textContent = "изменить";
        editButton.addEventListener("click", () => openNpcForm(npc));
        actions.appendChild(editButton);

        const deleteButton = document.createElement("button");
        deleteButton.type = "button";
        deleteButton.className = "token-action";
        deleteButton.textContent = "удалить";
        deleteButton.addEventListener("click", () => {
            void deleteNpc(npc);
        });
        actions.appendChild(deleteButton);

        row.appendChild(actions);
        npcListEl.appendChild(row);
    }
}

// Клик по NPC загружает диалог в предпросмотр
function loadNpcDialogue(npc) {
    if (!currentCampaignId || !npc || !npc.id) return;

    const currentDialogue = previewState.dialogue;
    const sameNpc = Boolean(
        currentDialogue && currentDialogue.npc === npc.id
    );

    const dialogue = {
        npc: npc.id,
        name: npc.name || npc.id,
        image: npc.image || "",
        imageTalk: npc.imageTalk || null,
        color: normalizeNpcColor(npc.color),
        caption:
            sameNpc && typeof currentDialogue.caption === "string"
                ? currentDialogue.caption
                : "",
        talking: false,
    };

    updatePreview(
        { ...previewState, mode: "dialogue", dialogue },
        { auto: true }
    );
}

function fillNpcSelectOptions(select, selectedValue, allowEmpty) {
    select.innerHTML = "";

    if (allowEmpty) {
        const option = document.createElement("option");
        option.value = "";
        option.textContent = "— нет —";
        select.appendChild(option);
    }

    for (const file of npcFiles) {
        const option = document.createElement("option");
        option.value = file.path;
        option.textContent = file.name;
        select.appendChild(option);
    }

    const value = selectedValue || "";
    const hasValue = npcFiles.some((file) => file.path === value);

    if (value && !hasValue) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = `${value} (нет в списке)`;
        select.appendChild(option);
    }

    if (value) {
        select.value = value;
    } else if (allowEmpty) {
        select.value = "";
    } else if (npcFiles.length > 0) {
        select.value = npcFiles[0].path;
    } else {
        const option = document.createElement("option");
        option.value = "";
        option.textContent = "нет файлов";
        option.disabled = true;
        option.selected = true;
        select.appendChild(option);
    }

    select.disabled = npcFiles.length === 0 && !value;
}

function refreshNpcFormFiles() {
    if (npcForm.hidden) return;

    const image = npcImageSelect.value;
    const imageTalk = npcImageTalkSelect.value;

    fillNpcSelectOptions(npcImageSelect, image, false);
    fillNpcSelectOptions(npcImageTalkSelect, imageTalk, true);
}

function openNpcForm(npc = null) {
    if (!currentCampaignId) return;

    editingNpcId = npc ? npc.id : null;
    npcFormTitle.textContent = npc
        ? "редактирование NPC"
        : "новый NPC";
    npcNameInput.value = npc ? npc.name || "" : "";
    npcColorInput.value = normalizeNpcColor(npc ? npc.color : "#e63946");

    npcError.hidden = true;
    npcError.textContent = "";

    const defaultImage = npcFiles.length > 0 ? npcFiles[0].path : "";
    fillNpcSelectOptions(
        npcImageSelect,
        npc ? npc.image || "" : defaultImage,
        false
    );
    fillNpcSelectOptions(
        npcImageTalkSelect,
        npc && npc.imageTalk ? npc.imageTalk : "",
        true
    );

    npcForm.hidden = false;
    npcNameInput.focus();
}

function closeNpcForm() {
    npcForm.hidden = true;
    editingNpcId = null;
    npcError.hidden = true;
    npcError.textContent = "";
}

function showNpcFormError(message) {
    npcError.textContent = message;
    npcError.hidden = false;
}

async function saveNpc(event) {
    event.preventDefault();

    if (!currentCampaignId) return;

    const name = npcNameInput.value.trim();
    if (!name) {
        showNpcFormError("Введите имя NPC");
        return;
    }

    const image = npcImageSelect.value;
    if (!image) {
        showNpcFormError("Выберите картинку NPC");
        return;
    }

    const imageTalk = npcImageTalkSelect.value || null;
    const color = normalizeNpcColor(npcColorInput.value);

    const body = { name, image, imageTalk, color };

    try {
        const url = editingNpcId
            ? npcUrl(currentCampaignId, editingNpcId)
            : npcsUrl(currentCampaignId);
        const method = editingNpcId ? "PUT" : "POST";

        await fetchJson(url, {
            method,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });

        currentCampaign = await fetchJson(campaignUrl(currentCampaignId));
        closeNpcForm();
        renderNpcList();
    } catch (error) {
        console.error("Не удалось сохранить NPC:", error);
        showNpcFormError(error.message);
    }
}

async function deleteNpc(npc) {
    if (!currentCampaignId || !npc || !npc.id) return;

    if (!confirm(`Удалить NPC «${npc.name || npc.id}»?`)) return;

    try {
        await fetchJson(npcUrl(currentCampaignId, npc.id), {
            method: "DELETE",
        });

        currentCampaign = await fetchJson(campaignUrl(currentCampaignId));

        if (editingNpcId === npc.id) {
            closeNpcForm();
        }

        if (
            previewState.dialogue &&
            previewState.dialogue.npc === npc.id
        ) {
            previewState = { ...previewState, dialogue: null };
            postPreviewToCue();
        }

        renderNpcList();
        updateDialogueControls();
    } catch (error) {
        console.error("Не удалось удалить NPC:", error);
        alert(`Не удалось удалить NPC: ${error.message}`);
    }
}

// ---------------------------------------------------------------------------
// Бой: сессия поверх актёров и её связь с предпросмотром/эфиром
// ---------------------------------------------------------------------------

function battleMusicTrack() {
    const session = getBattleSession();
    return session && typeof session.music === "string" && session.music
        ? session.music
        : null;
}

// Включить музыку боя по правилам плеера: уже играющий трек
// не перезапускается, музыка без привязки не останавливается.
function playBattleMusic() {
    const track = battleMusicTrack();
    if (!track) return;
    playMusicTrack(track);
}

function updateBattleIndicator() {
    if (!battleIndicator) return;

    const active = isBattleActive();
    const battle = getResolvedBattle();
    const count =
        battle && Array.isArray(battle.combatants)
            ? battle.combatants.length
            : 0;

    battleIndicator.hidden = !active;
    if (battleIndicatorCount) {
        battleIndicatorCount.textContent = String(count);
    }
    if (toBattleBtn) {
        toBattleBtn.classList.toggle("active", active);
        toBattleBtn.title = active
            ? "Вернуть стол в режим боя"
            : "Бой не идёт";
    }
}

function clearBattleLiveTimer() {
    if (battleLiveTimer !== null) {
        window.clearTimeout(battleLiveTimer);
        battleLiveTimer = null;
    }
}

function battleLiveAllowed() {
    return Boolean(
        programState.mode === "battle" &&
            currentCampaignId &&
            programState.campaign === currentCampaignId &&
            isBattleActive()
    );
}

function sendLiveBattleNow() {
    if (!battleLiveAllowed()) return;

    const resolved = getResolvedBattle();
    if (!resolved) return;

    programState = {
        ...programState,
        battle: structuredClone(resolved),
    };
    programTakenOver = true;
    lastBattleLiveSendAt = Date.now();
    socket.sendState(programState);
}

// Не чаще одного сообщения в 100 мс.
function scheduleLiveBattleSend() {
    if (!battleLiveAllowed()) return;

    const now = Date.now();
    const wait = Math.max(
        0,
        BATTLE_LIVE_INTERVAL_MS - (now - lastBattleLiveSendAt)
    );

    if (wait === 0) {
        clearBattleLiveTimer();
        sendLiveBattleNow();
        return;
    }

    if (battleLiveTimer !== null) return;

    battleLiveTimer = window.setTimeout(() => {
        battleLiveTimer = null;
        sendLiveBattleNow();
    }, wait);
}

// Пересобранный бой: обновляем cue и, если стол в бою, шлём изменения.
function handleBattleChanged(resolved) {
    const nextBattle = isBattleActive() ? resolved : null;

    if (previewState.campaign === currentCampaignId) {
        previewState = {
            ...previewState,
            battle: nextBattle ? structuredClone(nextBattle) : null,
        };
        if (previewState.mode === "battle") {
            postPreviewToCue();
        }
    }

    updateBattleIndicator();

    if (programState.mode === "battle") {
        scheduleLiveBattleSend();
    }
}

// Добавили участников (карточка, модалка, атака, перетаскивание):
// показываем бой в предпросмотре и при необходимости сразу на столе.
function handleBattleParticipantsAdded(resolved) {
    if (!resolved) return;

    if (previewState.campaign === currentCampaignId) {
        previewState = {
            ...previewState,
            mode: "battle",
            battle: structuredClone(resolved),
        };
        persistPreview();
        renderPreviewUi();
        postPreviewToCue();
    }

    const canGoLive =
        isPreviewSceneOnAir() &&
        (programState.mode === "map" ||
            programState.mode === "battle");

    if (canGoLive) {
        activateBattleLive(resolved);
    } else if (programState.mode === "battle") {
        scheduleLiveBattleSend();
    }
}

function activateBattleLive(resolved) {
    if (!resolved) return;

    programState = {
        ...programState,
        mode: "battle",
        battle: structuredClone(resolved),
    };
    programTakenOver = true;
    lastBattleLiveSendAt = Date.now();
    socket.sendState(programState);
    updateProgramLabel();
    playBattleMusic();
}

// «Конец боя»: сессия уже пустая, стол возвращается на карту.
function handleBattleEnded() {
    clearBattleLiveTimer();
    updateBattleIndicator();

    if (previewState.campaign === currentCampaignId) {
        previewState = { ...previewState, battle: null };
        postPreviewToCue();
        renderPreviewUi();
    }

    if (programState.mode === "battle") {
        programState = { ...programState, mode: "map" };
        programTakenOver = true;
        socket.sendState(programState);
        updateProgramLabel();
    }
}

// Смена музыки боя в редакторе — сразу играем, если стол в бою.
function handleBattleMusicChanged(track) {
    if (!track) return;
    if (programState.mode !== "battle") return;
    if (programState.campaign !== currentCampaignId) return;
    playMusicTrack(track);
}

// NPC-токены текущей сцены для модалки «Бой» (по одному на экземпляр).
function getSceneEnemyTokens() {
    const scene = previewState.sceneData;
    if (!scene) return [];

    const resolved = getResolvedPreviewScene();
    const resolvedById = new Map(
        getTokens(resolved)
            .filter((token) => token && token.id)
            .map((token) => [token.id, token])
    );

    const seen = new Set();
    const result = [];

    for (const rawToken of getTokens(scene)) {
        if (
            !rawToken ||
            !rawToken.ref ||
            rawToken.ref.type !== "instance"
        ) {
            continue;
        }
        if (seen.has(rawToken.ref.id)) continue;

        const token = resolvedById.get(rawToken.id);
        if (!token || token.lost) continue;

        seen.add(rawToken.ref.id);
        result.push({
            ref: { type: "instance", id: rawToken.ref.id },
            tokenId: rawToken.id,
            name: token.name || rawToken.ref.id,
            image: token.image || null,
            dead: Boolean(token.dead),
        });
    }

    result.sort((a, b) =>
        String(a.name).localeCompare(String(b.name), "ru")
    );
    return result;
}

function openBattleModalForToken(rawToken) {
    if (!rawToken || !rawToken.ref) return;

    openBattleStartModal({
        sceneId: previewState.scene,
        clickedTokenId: rawToken.id,
        clickedRef: {
            type: rawToken.ref.type,
            id: rawToken.ref.id,
        },
        enemyTokens: getSceneEnemyTokens(),
    });
}

// Цели для пункта «Атаковать»: другие токены-ссылки этой сцены.
function attackTargetIds(rawSourceToken) {
    const scene = previewState.sceneData;
    if (!scene || !rawSourceToken) return [];

    const rawById = new Map(
        getTokens(scene)
            .filter((token) => token && token.id)
            .map((token) => [token.id, token])
    );

    const ids = [];
    for (const token of getTokens(getResolvedPreviewScene())) {
        if (
            !token ||
            !token.id ||
            token.id === rawSourceToken.id ||
            token.lost
        ) {
            continue;
        }
        const raw = rawById.get(token.id);
        if (!raw || !raw.ref) continue;
        ids.push(token.id);
    }
    return ids;
}

function beginAttackTargeting(rawToken) {
    if (!rawToken || !rawToken.ref) return;

    activateMapPreview();
    closeTokenMenu();

    attackTargeting = {
        sourceTokenId: rawToken.id,
        sourceRef: {
            type: rawToken.ref.type,
            id: rawToken.ref.id,
        },
        targetTokenIds: attackTargetIds(rawToken),
    };

    const ids = attackTargeting.targetTokenIds;
    if (mapView) mapView.setAttackTargets(ids);
    if (ids.length === 0) {
        // Целить некуда — сразу выходим из режима
        cancelAttackTargeting();
        return;
    }

    editorCanvas.style.cursor = "crosshair";
}

function cancelAttackTargeting() {
    if (!attackTargeting) return;

    attackTargeting = null;
    if (mapView) mapView.setAttackTargets([]);
    editorCanvas.style.cursor =
        mapTool === "tokens" ? "grab" : "crosshair";
}

// ---------------------------------------------------------------------------
// Форма редактора: сетка, файлы, токены
// ---------------------------------------------------------------------------

function syncGridInputs() {
    const grid = getGrid(previewState.sceneData);
    gridSizeInput.value = String(grid.size);
    gridOffsetXInput.value = String(grid.offsetX);
    gridOffsetYInput.value = String(grid.offsetY);
}

function syncEditorEnabled() {
    const hasScene = Boolean(previewState.sceneData);
    const hasTokenFiles = tokenFiles.length > 0;

    mapFileSelect.disabled = !hasScene;
    refreshFilesBtn.disabled = !currentCampaignId;

    gridSizeInput.disabled = !hasScene;
    gridOffsetXInput.disabled = !hasScene;
    gridOffsetYInput.disabled = !hasScene;
    for (const button of stepperButtons) {
        button.disabled = !hasScene;
    }

    tokenImageSelect.disabled = !hasScene || !hasTokenFiles;
    tokenNameInput.disabled = !hasScene || !hasTokenFiles;
    tokenSizeInput.disabled = !hasScene || !hasTokenFiles;
    tokenSpeedInput.disabled = !hasScene || !hasTokenFiles;
    addTokenBtn.disabled = !hasScene || !hasTokenFiles;

    fitViewBtn.disabled = !currentMapImage;
    cameraWholeMapBtn.disabled = !hasScene;
}

function renderFileSelects() {
    const scene = previewState.sceneData;
    const currentMap =
        scene && typeof scene.map === "string" ? scene.map : "";

    mapFileSelect.innerHTML = "";

    const emptyOption = document.createElement("option");
    emptyOption.value = "";
    emptyOption.textContent = "— без карты —";
    mapFileSelect.appendChild(emptyOption);

    for (const file of mapFiles) {
        const option = document.createElement("option");
        option.value = file.path;
        option.textContent = file.name;
        mapFileSelect.appendChild(option);
    }

    if (currentMap && !mapFiles.some((file) => file.path === currentMap)) {
        const option = document.createElement("option");
        option.value = currentMap;
        option.textContent = `${currentMap} (нет в списке)`;
        mapFileSelect.appendChild(option);
    }

    mapFileSelect.value = currentMap;

    const previousTokenImage = tokenImageSelect.value;
    tokenImageSelect.innerHTML = "";

    if (tokenFiles.length === 0) {
        const option = document.createElement("option");
        option.value = "";
        option.textContent = "нет файлов";
        option.disabled = true;
        option.selected = true;
        tokenImageSelect.appendChild(option);
    } else {
        for (const file of tokenFiles) {
            const option = document.createElement("option");
            option.value = file.path;
            option.textContent = file.name;
            tokenImageSelect.appendChild(option);
        }

        if (tokenFiles.some((file) => file.path === previousTokenImage)) {
            tokenImageSelect.value = previousTokenImage;
        }
    }

    syncEditorEnabled();
}

function tokenTypeLabel(rawToken) {
    if (!rawToken || !rawToken.ref) return "свободный";
    if (rawToken.ref.type === "player") return "игрок";
    if (rawToken.ref.type === "instance") return "NPC";
    return "ссылка";
}

function renderTokenList() {
    updateTokenRangeButton();
    tokenListEl.innerHTML = "";

    const scene = previewState.sceneData;
    if (!scene) {
        const empty = document.createElement("div");
        empty.className = "token-empty";
        empty.textContent = "сцена не выбрана";
        tokenListEl.appendChild(empty);
        return;
    }

    const rawTokens = getTokens(scene);
    if (rawTokens.length === 0) {
        const empty = document.createElement("div");
        empty.className = "token-empty";
        empty.textContent = "токенов нет";
        tokenListEl.appendChild(empty);
        return;
    }

    const resolvedTokens = getTokens(getResolvedPreviewScene());
    const resolvedById = new Map(
        resolvedTokens
            .filter((token) => token && token.id)
            .map((token) => [token.id, token])
    );

    for (const token of rawTokens) {
        if (!token || typeof token !== "object") continue;

        const resolved = resolvedById.get(token.id) || null;
        const lost = Boolean(resolved && resolved.lost);
        const dead = Boolean(resolved && resolved.dead);
        const visible = token.visible !== false;

        const row = document.createElement("div");
        row.className = "token-row";
        if (token.id === selectedTokenId) {
            row.classList.add("selected");
        }
        if (dead) row.classList.add("dead");
        if (lost) row.classList.add("lost");

        const nameButton = document.createElement("button");
        nameButton.type = "button";
        nameButton.className = "token-name";

        const nameText = document.createElement("span");
        nameText.className = "token-name-text";
        const displayName = lost
            ? "потерян"
            : (resolved && resolved.name) || token.name || "без имени";
        nameText.textContent = visible
            ? displayName
            : `${displayName} (скрыт)`;
        nameButton.appendChild(nameText);

        // Значок типа — только у токенов-ссылок; свободному токену
        // оставляем имя без лишней подписи
        if (token.ref) {
            const badge = document.createElement("span");
            badge.className = "token-type-badge";
            badge.classList.toggle(
                "player",
                token.ref.type === "player"
            );
            badge.classList.toggle(
                "npc",
                token.ref.type === "instance"
            );
            badge.textContent = tokenTypeLabel(token);
            nameButton.appendChild(badge);
        }

        const size = resolved ? resolved.size : token.size;
        const speed = resolved ? resolved.speed : token.speed;
        nameButton.title = lost
            ? "Ссылка на игрока или NPC не разрешается"
            : `${displayName} · ${Number(size) || 1} кл · ${
                  Number(speed) || 0
              } фт`;
        nameButton.addEventListener("click", () => selectToken(token.id));
        row.appendChild(nameButton);

        const visibilityButton = document.createElement("button");
        visibilityButton.type = "button";
        visibilityButton.className = "token-action";
        // Короткие подписи, чтобы длинные имена помещались в узкой панели
        visibilityButton.textContent = visible
            ? "скрыть"
            : "показать";
        visibilityButton.title = visible
            ? "Скрыть от игроков"
            : "Показать игрокам";
        visibilityButton.addEventListener("click", () =>
            toggleTokenVisibility(token.id)
        );
        row.appendChild(visibilityButton);

        const deleteButton = document.createElement("button");
        deleteButton.type = "button";
        deleteButton.className = "token-action";
        deleteButton.textContent = "убрать";
        deleteButton.addEventListener("click", () => deleteToken(token.id));
        row.appendChild(deleteButton);

        tokenListEl.appendChild(row);
    }
}

// ---------------------------------------------------------------------------
// Выбранный токен, контекстное меню и быстрые действия
// ---------------------------------------------------------------------------

function uiEl(tag, className = "", text = null) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== null && text !== undefined) {
        node.textContent = String(text);
    }
    return node;
}

function getRawTokenById(tokenId) {
    const scene = previewState.sceneData;
    if (!scene || !tokenId) return null;
    return (
        getTokens(scene).find(
            (token) => token && token.id === tokenId
        ) || null
    );
}

function getActorEntryForRawToken(rawToken) {
    if (!rawToken || !rawToken.ref) return null;
    const snapshot = actorSnapshotForCampaign(previewState.campaign);
    if (!snapshot) return null;

    const ref = rawToken.ref;
    if (ref.type === "player") {
        const entry = findPlayerEntry(snapshot, ref.id);
        return entry
            ? { kind: "player", entry, template: null }
            : null;
    }
    if (ref.type === "instance") {
        const entry = findInstanceEntry(snapshot, ref.id);
        if (!entry) return null;
        return {
            kind: "instance",
            entry,
            template: findTemplateEntry(snapshot, entry.template),
        };
    }

    return null;
}

function actorHpValues(entry) {
    const hp =
        entry && entry.hp && typeof entry.hp === "object"
            ? entry.hp
            : {};
    const current = tokenNumber(hp.current, 0);
    const max = Math.max(0, tokenNumber(hp.max, 0));
    const percent =
        max > 0
            ? Math.max(0, Math.min(100, (current / max) * 100))
            : 0;
    return { current, max, percent };
}

async function toggleActorDead(ref, dead) {
    try {
        await setActorDead(ref, !dead);
    } catch (error) {
        window.alert(
            `Не удалось изменить состояние: ${error.message}`
        );
    }
}

// Запуск диалога из карты. Если сцена уже на столе и эфир
// в режиме карты/диалога — уходит сразу, иначе в предпросмотр.
function startActorDialogue(ref, { live = false } = {}) {
    if (!ref) return;

    const info = getActorDialogueInfo(ref);
    if (!info) {
        window.alert("Не удалось получить данные диалога");
        return;
    }

    const dialogue = {
        npc: info.npc,
        name: info.name,
        image: info.image,
        imageTalk: null,
        color: info.color,
        caption: "",
        talking: false,
    };

    updatePreview(
        { ...previewState, mode: "dialogue", dialogue },
        { auto: false }
    );

    const canGoLive =
        live &&
        isPreviewSceneOnAir() &&
        (programState.mode === "map" ||
            programState.mode === "dialogue");

    if (canGoLive) {
        programState = {
            ...programState,
            mode: "dialogue",
            dialogue: structuredClone(dialogue),
        };
        programTakenOver = true;
        socket.sendState(programState);
        updateProgramLabel();
        updateBackToMapButton();
    }
}

function buildTokenActions(rawToken, { beforeAction = null } = {}) {
    const actions = uiEl("div", "token-actions-grid");
    const ref = rawToken && rawToken.ref ? rawToken.ref : null;
    const actorInfo = ref ? getActorEntryForRawToken(rawToken) : null;
    const dead = Boolean(actorInfo && actorInfo.entry.dead);
    const dialogueInfo = ref && actorInfo
        ? getActorDialogueInfo(ref)
        : null;

    const add = (
        label,
        handler = null,
        { disabled = false, title = "" } = {}
    ) => {
        const button = uiEl("button", "token-action-btn", label);
        button.type = "button";
        if (title) button.title = title;
        button.disabled = Boolean(disabled);
        if (!disabled && handler) {
            button.addEventListener("click", () => {
                if (typeof beforeAction === "function") {
                    beforeAction();
                }
                try {
                    handler();
                } catch (error) {
                    console.error("Действие с токеном:", error);
                }
            });
        }
        actions.appendChild(button);
        return button;
    };

    if (ref) {
        const missingTitle = "сущность не найдена";
        add("Карточка", () => {
            void openActorCard(ref);
        }, {
            disabled: !actorInfo,
            title: actorInfo ? "Открыть карточку" : missingTitle,
        });

        add(dead ? "Жив" : "Умер", () => {
            void toggleActorDead(ref, dead);
        }, {
            disabled: !actorInfo,
            title: actorInfo
                ? dead
                    ? "Вернуть к жизни"
                    : "Отметить мёртвым"
                : missingTitle,
        });

        add("В диалог", () => {
            startActorDialogue(ref, { live: true });
        }, {
            disabled: !dialogueInfo,
            title: dialogueInfo
                ? "Показать диалог с персонажем"
                : missingTitle,
        });

        if (ref.type === "player") {
            add("Заклинания", () => {
                void openActorCardSpells(ref);
            }, {
                disabled: !actorInfo,
                title: actorInfo
                    ? "Открыть карточку игрока и его заклинания"
                    : missingTitle,
            });
        }
    }

    add(
        rawToken.visible === false
            ? "Показать игрокам"
            : "Скрыть от игроков",
        () => toggleTokenVisibility(rawToken.id)
    );

    add(
        rawToken.showRange
            ? "Скрыть радиус игрокам"
            : "Показать радиус игрокам",
        () => {
            selectToken(rawToken.id);
            toggleSelectedTokenRange();
        },
        {
            title: dead
                ? "У мёртвого токена радиус не рисуется"
                : "Радиус хода выбранного токена",
        }
    );

    add("Убрать с карты", () => deleteToken(rawToken.id));

    if (ref) {
        add("В бой", () => {
            openBattleModalForToken(rawToken);
        }, {
            disabled: !actorInfo,
            title: actorInfo ? "Открыть окно боя" : missingTitle,
        });
        add("Атаковать", () => {
            beginAttackTargeting(rawToken);
        }, {
            disabled: !actorInfo,
            title: actorInfo
                ? "Выбрать цель на карте (Esc — отмена)"
                : missingTitle,
        });
    }

    return actions;
}

function buildSelectedTokenHpBlock(actorInfo, ref) {
    const block = uiEl("div", "selected-token-hp");
    const hp = actorHpValues(actorInfo.entry);

    const top = uiEl("div", "selected-token-hp-top");
    top.appendChild(uiEl("span", "selected-token-hp-label", "HP"));
    top.appendChild(
        uiEl(
            "span",
            "selected-token-hp-value",
            `${hp.current} / ${hp.max}`
        )
    );
    block.appendChild(top);

    const bar = uiEl("div", "selected-token-hp-bar");
    const fill = uiEl("div", "selected-token-hp-fill");
    fill.style.width = `${hp.percent}%`;
    bar.appendChild(fill);
    block.appendChild(bar);

    const buttons = uiEl("div", "selected-token-hp-buttons");
    for (const delta of [-5, -1, 1, 5]) {
        const button = uiEl(
            "button",
            "token-action-btn hp-delta-btn",
            delta > 0 ? `+${delta}` : String(delta)
        );
        button.type = "button";
        button.title = `Изменить HP на ${delta}`;
        button.addEventListener("click", () => {
            adjustActorHp(ref, delta);
        });
        buttons.appendChild(button);
    }
    block.appendChild(buttons);

    return block;
}

function renderSelectedTokenPanel() {
    if (!selectedTokenPanelEl) return;
    selectedTokenPanelEl.replaceChildren();

    const rawToken = getSelectedToken();
    if (!rawToken) {
        selectedTokenPanelEl.appendChild(
            uiEl("div", "token-empty", "токен не выбран")
        );
        return;
    }

    const resolved = getResolvedPreviewToken(rawToken.id);
    const lost = Boolean(resolved && resolved.lost);
    const actorInfo = getActorEntryForRawToken(rawToken);
    const dead = Boolean(actorInfo && actorInfo.entry.dead);

    selectedTokenPanelEl.classList.toggle("dead", dead);
    selectedTokenPanelEl.classList.toggle("lost", lost);

    const head = uiEl("div", "selected-token-head");
    head.appendChild(
        uiEl(
            "div",
            "selected-token-name",
            lost
                ? "потерян"
                : (resolved && resolved.name) ||
                      rawToken.name ||
                      "без имени"
        )
    );

    const badge = uiEl(
        "span",
        "token-type-badge",
        tokenTypeLabel(rawToken)
    );
    badge.classList.toggle(
        "player",
        rawToken.ref && rawToken.ref.type === "player"
    );
    badge.classList.toggle(
        "npc",
        rawToken.ref && rawToken.ref.type === "instance"
    );
    head.appendChild(badge);
    selectedTokenPanelEl.appendChild(head);

    if (resolved) {
        selectedTokenPanelEl.appendChild(
            uiEl(
                "div",
                "selected-token-meta",
                `${Number(resolved.size) || 1} кл · ${
                    Number(resolved.speed) || 0
                } фт${dead ? " · мёртв" : ""}`
            )
        );
    }

    if (lost) {
        selectedTokenPanelEl.appendChild(
            uiEl(
                "div",
                "selected-token-note error",
                "Ссылка на игрока или NPC не разрешается"
            )
        );
    } else if (!rawToken.ref) {
        selectedTokenPanelEl.appendChild(
            uiEl(
                "div",
                "selected-token-note",
                "свободный токен (без карточки)"
            )
        );
    }

    if (actorInfo) {
        selectedTokenPanelEl.appendChild(
            buildSelectedTokenHpBlock(actorInfo, {
                type: rawToken.ref.type,
                id: rawToken.ref.id,
            })
        );
    }

    selectedTokenPanelEl.appendChild(
        buildTokenActions(rawToken)
    );
}

// ---------------------------------------------------------------------------
// Живое обновление resolved-токенов при изменении карточек
// ---------------------------------------------------------------------------

function resolvedTokenFieldsChanged(oldToken, nextToken) {
    return (
        oldToken.name !== nextToken.name ||
        (oldToken.image || null) !== (nextToken.image || null) ||
        Number(oldToken.size) !== Number(nextToken.size) ||
        Number(oldToken.speed) !== Number(nextToken.speed) ||
        Boolean(oldToken.dead) !== Boolean(nextToken.dead)
    );
}

// Пересобирает токены текущего эфира из сырых ссылок. Меняются только
// поля, которые берутся из карточки (имя, картинка, размер, скорость,
// dead); позиция, видимость и showRange остаются эфирными.
function syncProgramActorTokens(snapshot) {
    if (!snapshot || !programStateLoaded) return;
    if (programState.campaign !== snapshot.campaignId) return;
    if (!programState.sceneData) return;

    const existingTokens = getTokens(programState.sceneData);
    const existingById = new Map(
        existingTokens
            .filter((token) => token && token.id)
            .map((token) => [token.id, token])
    );

    const nextTokens = [];
    const rawIds = new Set();
    let changed = false;

    for (const rawToken of programRawTokens) {
        if (!rawToken || !rawToken.id) continue;
        rawIds.add(rawToken.id);

        const oldToken = existingById.get(rawToken.id) || null;
        const hasRef =
            rawToken.ref && typeof rawToken.ref === "object";

        if (!hasRef) {
            // Свободный токен в эфире не зависит от карточек
            if (oldToken) nextTokens.push(oldToken);
            continue;
        }

        const resolved = resolveActorToken(rawToken, snapshot, {
            includeLost: false,
        });

        if (!resolved) {
            if (oldToken) changed = true;
            continue;
        }

        if (oldToken) {
            const updated = {
                ...oldToken,
                name: resolved.name,
                image: resolved.image,
                size: resolved.size,
                speed: resolved.speed,
                dead: resolved.dead,
            };
            if (resolvedTokenFieldsChanged(oldToken, updated)) {
                changed = true;
            }
            nextTokens.push(updated);
        } else {
            nextTokens.push({ ...resolved });
            changed = true;
        }
    }

    // Токены эфира, для которых не нашлось сырой записи, не трогаем
    for (const oldToken of existingTokens) {
        if (!rawIds.has(oldToken.id)) nextTokens.push(oldToken);
    }

    if (!changed) return;

    const focusTokenId = programState.focusTokenId;
    const focusStillExists =
        focusTokenId &&
        nextTokens.some((token) => token.id === focusTokenId);

    programState = {
        ...programState,
        sceneData: {
            ...programState.sceneData,
            tokens: nextTokens,
        },
        focusTokenId: focusStillExists ? focusTokenId : null,
    };
    programTakenOver = true;
    socket.sendState(programState);
}

function handleActorsChanged(snapshot) {
    if (!snapshot) return;

    closeTokenMenu();

    if (
        previewState.sceneData &&
        snapshot.campaignId === previewState.campaign
    ) {
        syncEditor();
        renderTokenList();
        renderSelectedTokenPanel();
        postPreviewToCue();
    }

    syncProgramActorTokens(snapshot);

    // HP/AC/showHp/showAc/dead участников — общие для карты и боя
    setBattleActors(snapshot);
}

// После перезагрузки мастера programState уже содержит resolved-токены,
// а сырые ссылки лежат в файле сцены. Подтягиваем их, чтобы живые
// изменения карточек могли обновлять эфир.
let programRawLoadToken = 0;

async function loadProgramRawTokensFromFile() {
    const requestId = ++programRawLoadToken;
    const campaignId = programState.campaign;
    const sceneId = programState.scene;

    if (!campaignId || !sceneId) {
        programRawTokens = [];
        return;
    }

    try {
        const raw = await fetchJson(sceneUrl(campaignId, sceneId));
        if (requestId !== programRawLoadToken) return;
        if (
            programState.campaign !== campaignId ||
            programState.scene !== sceneId
        ) {
            return;
        }
        // Если сцена уже открыта в предпросмотре, сырые токены
        // уже установлены — не затираем их ответом запроса.
        if (programRawTokens.length > 0) return;
        programRawTokens = structuredClone(
            raw && Array.isArray(raw.tokens) ? raw.tokens : []
        );
    } catch (error) {
        console.error(
            "Не удалось загрузить сырые токены эфирной сцены:",
            error
        );
    }
}

function closeTokenMenu() {
    if (!tokenMenuEl) return;
    tokenMenuEl.hidden = true;
    tokenMenuEl.replaceChildren();
}

function openTokenMenu(rawToken, clientX, clientY) {
    if (!tokenMenuEl || !rawToken) return;

    closeTokenMenu();
    tokenMenuEl.replaceChildren();

    const resolved = getResolvedPreviewToken(rawToken.id);
    const lost = Boolean(resolved && resolved.lost);

    const head = uiEl("div", "token-menu-head");
    head.appendChild(
        uiEl(
            "div",
            "token-menu-title",
            lost
                ? "потерян"
                : (resolved && resolved.name) ||
                      rawToken.name ||
                      "токен"
        )
    );
    const badge = uiEl(
        "span",
        "token-type-badge",
        tokenTypeLabel(rawToken)
    );
    badge.classList.toggle(
        "player",
        rawToken.ref && rawToken.ref.type === "player"
    );
    badge.classList.toggle(
        "npc",
        rawToken.ref && rawToken.ref.type === "instance"
    );
    head.appendChild(badge);
    tokenMenuEl.appendChild(head);

    tokenMenuEl.appendChild(
        buildTokenActions(rawToken, {
            beforeAction: closeTokenMenu,
        })
    );

    tokenMenuEl.hidden = false;
    tokenMenuEl.style.left = "0px";
    tokenMenuEl.style.top = "0px";

    const rect = tokenMenuEl.getBoundingClientRect();
    const margin = 8;
    let left = clientX;
    let top = clientY;

    if (left + rect.width > window.innerWidth - margin) {
        left = window.innerWidth - rect.width - margin;
    }
    if (top + rect.height > window.innerHeight - margin) {
        top = window.innerHeight - rect.height - margin;
    }
    left = Math.max(margin, left);
    top = Math.max(margin, top);

    tokenMenuEl.style.left = `${Math.round(left)}px`;
    tokenMenuEl.style.top = `${Math.round(top)}px`;
}

function onEditorContextMenu(event) {
    if (mapTool !== "tokens" || !previewState.sceneData) return;

    const point = pointerPoint(event);
    const resolvedToken = findTokenAt(point);
    if (!resolvedToken) return;

    const rawToken = getRawTokenById(resolvedToken.id);
    if (!rawToken || !rawToken.ref) return;

    event.preventDefault();
    activateMapPreview();
    selectToken(rawToken.id);
    openTokenMenu(rawToken, event.clientX, event.clientY);
}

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
    if (!previewState.sceneData) return;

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
}

function onEditorDrop(event) {
    if (!previewState.sceneData) return;

    const payload = actorPayloadFromDrag(event);
    if (!payload) return;

    event.preventDefault();
    const position = getTokenDropPosition(event);
    void addActorTokenToMap(payload, { position });
}

function syncEditorForm() {
    syncGridInputs();
    syncSceneWallControls();
    syncFogControls();
    syncDrawControls();
    renderFileSelects();
    renderTokenList();
    renderSelectedTokenPanel();
    renderSceneMusicSelect();
    syncEditorEnabled();
}

// Фокус радиуса хода: выбранный мастером токен. Игроки показывают
// радиус только этого токена, если для него включён showRange.
// Это состояние интерфейса — в файл сцены не попадает.
function updateRangeFocus(tokenId) {
    const nextFocus = tokenId || null;
    const previousFocus = previewState.focusTokenId || null;

    if (previousFocus !== nextFocus) {
        previewState = { ...previewState, focusTokenId: nextFocus };
        postPreviewToCue();
    }

    if (!isPreviewSceneOnAir() || !programState.sceneData) return;

    const programTokens = getTokens(programState.sceneData);
    const programToken = nextFocus
        ? programTokens.find(
              (token) => token && token.id === nextFocus
          ) || null
        : null;

    const previewToken =
        nextFocus && previewState.sceneData
            ? getTokens(previewState.sceneData).find(
                  (token) => token && token.id === nextFocus
              ) || null
            : null;

    // Токен добавлен только в предпросмотре: в эфире его ещё нет.
    // Запоминаем фокус для «На стол», но текущий эфир не трогаем.
    if (nextFocus && (!previewToken || !programToken)) return;

    let nextScene = null;
    if (previewToken && programToken) {
        const showRange = Boolean(previewToken.showRange);
        if (Boolean(programToken.showRange) !== showRange) {
            nextScene = structuredClone(programState.sceneData);
            const nextToken = getTokens(nextScene).find(
                (token) => token && token.id === nextFocus
            );
            nextToken.showRange = showRange;
        }

        const rawToken = programRawTokens.find(
            (token) => token && token.id === nextFocus
        );
        if (rawToken) rawToken.showRange = showRange;
    }

    const programFocus = programState.focusTokenId || null;
    if (!nextScene && programFocus === nextFocus) return;

    programState = {
        ...programState,
        ...(nextScene ? { sceneData: nextScene } : {}),
        focusTokenId: nextFocus,
    };
    programTakenOver = true;
    socket.sendState(programState);
}

function selectToken(tokenId) {
    selectedTokenId = tokenId;
    if (mapView) {
        mapView.setSelectedTokenId(
            mapTool === "tokens" ? tokenId : null
        );
    }
    renderTokenList();
    renderSelectedTokenPanel();
    syncFogControls();
    updateRangeFocus(tokenId);
    closeTokenMenu();
}

function makeTokenId(tokens) {
    const used = new Set(tokens.map((token) => token && token.id));
    let index = 1;
    while (used.has(`t${index}`)) {
        index += 1;
    }
    return `t${index}`;
}

function activateMapPreview() {
    if (previewState.mode !== "map") {
        setPreviewMode("map");
    }
}

// Показать редактор карты, не отправляя переключение режима на стол.
// Используется кнопками «на карту» из колоды/карточки.
function showMapPreviewForEditing() {
    if (previewState.mode === "map") return;
    updatePreview({ ...previewState, mode: "map" }, { auto: false });
}

function applyGridField(field, rawValue, { syncInputs = false } = {}) {
    if (!previewState.sceneData) return;

    const value = Number(rawValue);
    if (!Number.isFinite(value)) return;

    activateMapPreview();

    const scene = previewState.sceneData;
    const rawGrid =
        scene.grid && typeof scene.grid === "object"
            ? scene.grid
            : {};
    // Неизвестные поля grid сохраняются
    const grid = { ...rawGrid, ...getGrid(scene) };
    if (field === "size") {
        grid.size = Math.max(1, Math.round(value));
    } else {
        grid[field] = Math.round(value);
    }

    const nextScene = structuredClone(scene);
    nextScene.grid = grid;
    commitSceneData(nextScene);

    if (syncInputs) {
        syncGridInputs();
    }
}

// ---------------------------------------------------------------------------
// Инструменты карты: стены, ластик и радиус хода
// ---------------------------------------------------------------------------

function getSelectedToken() {
    const scene = previewState.sceneData;
    if (!scene || !selectedTokenId) return null;

    return (
        getTokens(scene).find(
            (token) => token && token.id === selectedTokenId
        ) || null
    );
}

function updateTokenRangeButton() {
    const token = getSelectedToken();

    tokenRangeBtn.disabled = !token;
    tokenRangeBtn.textContent =
        token && token.showRange
            ? "скрыть радиус у игроков"
            : "показать игрокам радиус";
    // Игроки видят радиус именно выбранного токена — это подсказка для мастера
    tokenRangeBtn.title =
        "Игроки видят радиус выбранного токена, если показ включён";
}

function toggleSelectedTokenRange() {
    const scene = previewState.sceneData;
    const token = getSelectedToken();
    if (!scene || !token) return;

    const nextScene = structuredClone(scene);
    const nextToken = getTokens(nextScene).find(
        (item) => item && item.id === token.id
    );
    if (!nextToken) return;

    nextToken.showRange = !Boolean(token.showRange);
    commitSceneData(nextScene, {
        liveEdit: {
            type: "token-range",
            tokenId: token.id,
            showRange: Boolean(nextToken.showRange),
        },
        refreshTokens: true,
    });
}

function syncSceneWallControls() {
    const scene = previewState.sceneData;
    const grid = getGrid(scene);

    sceneShowWallsInput.checked = Boolean(scene && scene.showWalls);
    sceneShowWallsInput.disabled = !scene;

    gridDiagonalsSelect.value = grid.diagonals;
    gridDiagonalsSelect.disabled = !scene;
}

function setMapTool(tool) {
    if (
        !["tokens", "walls", "erase", "fog", "draw", "ping"].includes(
            tool
        )
    ) {
        return;
    }
    if (mapTool === tool) return;

    cancelAttackTargeting();

    // Незавершённые штрихи фиксируем перед сменой инструмента
    if (dragState && dragState.type === "fog") {
        finishFogDrag();
    } else if (dragState && dragState.type === "drawing") {
        finishDrawingStroke();
    }

    mapTool = tool;

    if (dragState) {
        try {
            editorCanvas.releasePointerCapture(dragState.pointerId);
        } catch {
            // Игнорируем
        }
        dragState = null;
    }

    if (mapView) {
        mapView.setWallPreview(null);
        mapView.setFogRectPreview(null);
        mapView.setSelectedTokenId(
            tool === "tokens" ? selectedTokenId : null
        );
    }

    editorCanvas.style.cursor =
        tool === "tokens" ? "grab" : "crosshair";

    for (const button of mapToolButtons) {
        const active = button.dataset.mapTool === tool;
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", String(active));
    }

    syncFogControls();
    syncDrawControls();
    syncPingControls();
    syncPointerForEditor();
}

function resetWallEditorState() {
    wallUndoStack.length = 0;

    if (mapView) {
        mapView.setWallPreview(null);
    }

    if (
        dragState &&
        (dragState.type === "wall" || dragState.type === "erase")
    ) {
        dragState = null;
    }
}

function pushWallUndo(walls) {
    wallUndoStack.push(
        structuredClone(normalizeWalls(walls))
    );
    if (wallUndoStack.length > WALL_UNDO_LIMIT) {
        wallUndoStack.shift();
    }
}

function applyWallState(walls) {
    if (!previewState.sceneData) return;

    const nextScene = structuredClone(previewState.sceneData);
    nextScene.walls = normalizeWalls(walls);
    commitSceneData(nextScene);
}

function wallSignature(walls) {
    return JSON.stringify(normalizeWalls(walls));
}

function pointerNode(point) {
    if (!previewState.sceneData || !masterView) return null;

    const size = getEditorSize();
    const mapPoint = screenToMap(
        point.x,
        point.y,
        masterView,
        size.width,
        size.height
    );
    const cell = mapToCell(
        mapPoint.x,
        mapPoint.y,
        getGrid(previewState.sceneData)
    );

    return {
        x: Math.round(cell.x),
        y: Math.round(cell.y),
    };
}

function wallSegmentFromNodes(startNode, endNode) {
    let x1 = startNode.x;
    let y1 = startNode.y;
    let x2 = endNode.x;
    let y2 = endNode.y;

    // По большей оси делаем отрезок строго горизонтальным/вертикальным
    if (Math.abs(x2 - x1) >= Math.abs(y2 - y1)) {
        y2 = y1;
    } else {
        x2 = x1;
    }

    if (x1 > x2) [x1, x2] = [x2, x1];
    if (y1 > y2) [y1, y2] = [y2, y1];

    if (x1 === x2 && y1 === y2) return null;

    return { x1, y1, x2, y2 };
}

function startWallDrag(point, event) {
    if (!previewState.sceneData || !masterView) return;

    const startNode = pointerNode(point);
    if (!startNode) return;

    dragState = {
        type: "wall",
        pointerId: event.pointerId,
        startNode,
        currentSegment: null,
        baseWalls: normalizeWalls(
            previewState.sceneData.walls
        ),
    };

    if (mapView) mapView.setWallPreview(null);
    editorCanvas.style.cursor = "crosshair";

    try {
        editorCanvas.setPointerCapture(event.pointerId);
    } catch {
        // Игнорируем
    }

    event.preventDefault();
}

function updateWallDrag(point) {
    if (!dragState || dragState.type !== "wall" || !masterView) {
        return;
    }

    const node = pointerNode(point);
    if (!node) return;

    const segment = wallSegmentFromNodes(
        dragState.startNode,
        node
    );
    dragState.currentSegment = segment;

    if (mapView) {
        mapView.setWallPreview(segment);
    }
}

function findWallEdgeAt(point) {
    const scene = previewState.sceneData;
    if (!scene || !masterView) return null;

    const size = getEditorSize();
    const grid = getGrid(scene);
    const width = size.width;
    const height = size.height;
    const mapPoint = screenToMap(
        point.x,
        point.y,
        masterView,
        width,
        height
    );
    const threshold = 12;
    const walls = normalizeWalls(scene.walls);

    let best = null;

    for (const wall of walls) {
        if (wall.y1 === wall.y2) {
            const start = mapToScreen(
                grid.offsetX + wall.x1 * grid.size,
                grid.offsetY + wall.y1 * grid.size,
                masterView,
                width,
                height
            );
            const end = mapToScreen(
                grid.offsetX + wall.x2 * grid.size,
                grid.offsetY + wall.y2 * grid.size,
                masterView,
                width,
                height
            );

            const minX = Math.min(start.x, end.x);
            const maxX = Math.max(start.x, end.x);
            const projectionX = Math.min(
                Math.max(point.x, minX),
                maxX
            );
            const distance = Math.hypot(
                point.x - projectionX,
                point.y - start.y
            );

            if (
                distance <= threshold &&
                (!best || distance < best.distance)
            ) {
                const floatCellX =
                    (mapPoint.x - grid.offsetX) / grid.size;
                let edge = Math.floor(floatCellX);
                edge = Math.min(
                    Math.max(edge, wall.x1),
                    wall.x2 - 1
                );

                best = {
                    distance,
                    x1: edge,
                    y1: wall.y1,
                    x2: edge + 1,
                    y2: wall.y1,
                };
            }
        } else {
            const start = mapToScreen(
                grid.offsetX + wall.x1 * grid.size,
                grid.offsetY + wall.y1 * grid.size,
                masterView,
                width,
                height
            );
            const end = mapToScreen(
                grid.offsetX + wall.x2 * grid.size,
                grid.offsetY + wall.y2 * grid.size,
                masterView,
                width,
                height
            );

            const minY = Math.min(start.y, end.y);
            const maxY = Math.max(start.y, end.y);
            const projectionY = Math.min(
                Math.max(point.y, minY),
                maxY
            );
            const distance = Math.hypot(
                point.x - start.x,
                point.y - projectionY
            );

            if (
                distance <= threshold &&
                (!best || distance < best.distance)
            ) {
                const floatCellY =
                    (mapPoint.y - grid.offsetY) / grid.size;
                let edge = Math.floor(floatCellY);
                edge = Math.min(
                    Math.max(edge, wall.y1),
                    wall.y2 - 1
                );

                best = {
                    distance,
                    x1: wall.x1,
                    y1: edge,
                    x2: wall.x1,
                    y2: edge + 1,
                };
            }
        }
    }

    if (!best) return null;

    return {
        x1: best.x1,
        y1: best.y1,
        x2: best.x2,
        y2: best.y2,
    };
}

function eraseAtPoint(point) {
    if (!dragState || dragState.type !== "erase") return;
    if (!previewState.sceneData) return;

    const edge = findWallEdgeAt(point);
    if (!edge) return;

    const current = normalizeWalls(
        previewState.sceneData.walls
    );
    const next = removeWallEdge(
        current,
        edge.x1,
        edge.y1,
        edge.x2,
        edge.y2
    );

    if (wallSignature(next) === wallSignature(current)) {
        return;
    }

    dragState.changed = true;
    applyWallState(next);
}

function startEraseDrag(point, event) {
    const scene = previewState.sceneData;
    if (!scene || !masterView) return;

    dragState = {
        type: "erase",
        pointerId: event.pointerId,
        baseWalls: normalizeWalls(scene.walls),
        changed: false,
    };

    if (mapView) mapView.setWallPreview(null);
    editorCanvas.style.cursor = "crosshair";

    try {
        editorCanvas.setPointerCapture(event.pointerId);
    } catch {
        // Игнорируем
    }

    eraseAtPoint(point);
    event.preventDefault();
}

function finishWallEditorDrag() {
    if (!dragState) return;

    if (dragState.type === "wall") {
        const segment = dragState.currentSegment;

        if (segment) {
            const baseWalls = dragState.baseWalls || [];
            const nextWalls = normalizeWalls([
                ...baseWalls,
                segment,
            ]);

            if (
                wallSignature(nextWalls) !==
                wallSignature(baseWalls)
            ) {
                pushWallUndo(baseWalls);
                applyWallState(nextWalls);
            }
        }

        if (mapView) mapView.setWallPreview(null);
    } else if (dragState.type === "erase") {
        if (dragState.changed) {
            pushWallUndo(dragState.baseWalls);
        }
    }
}

function undoWallAction() {
    if (wallUndoStack.length === 0) return;
    if (!previewState.sceneData) return;

    const walls = wallUndoStack.pop();
    if (mapView) mapView.setWallPreview(null);
    applyWallState(walls);
}

// ---------------------------------------------------------------------------
// Туман войны
// ---------------------------------------------------------------------------

function getPreviewFog() {
    return normalizeFog(
        previewState.sceneData && previewState.sceneData.fog
    );
}

function fogSignature(fog) {
    return JSON.stringify(normalizeFog(fog));
}

function pushFogUndo(fog) {
    fogUndoStack.push(
        structuredClone(normalizeFog(fog))
    );
    if (fogUndoStack.length > FOG_UNDO_LIMIT) {
        fogUndoStack.shift();
    }
}

function getEditorGridCells() {
    const scene = previewState.sceneData;
    if (!scene || !currentMapImage) {
        return { width: 0, height: 0 };
    }

    return getGridCellCount(
        currentMapImage.naturalWidth || currentMapImage.width,
        currentMapImage.naturalHeight || currentMapImage.height,
        getGrid(scene)
    );
}

// Применяет туман к предпросмотру. Живой эфир обновляет только fog.
function applyFogState(fog, { pushUndo = false } = {}) {
    const scene = previewState.sceneData;
    if (!scene) return false;

    const current = normalizeFog(scene.fog);
    const next = normalizeFog(fog);

    if (fogSignature(current) === fogSignature(next)) {
        return false;
    }

    if (pushUndo) pushFogUndo(current);

    const nextScene = structuredClone(scene);
    nextScene.fog = next;
    commitSceneData(nextScene, {
        liveEdit: { type: "fog" },
    });
    return true;
}

// Синхронизирует панель тумана с текущим состоянием сцены и инструмента.
function syncFogControls() {
    const scene = previewState.sceneData;
    const fog = getPreviewFog();
    const token = getSelectedToken();
    const hasMap = Boolean(scene && currentMapImage);

    fogEnabledInput.checked = fog.enabled;
    fogEnabledInput.disabled = !scene;

    fogOpenAllBtn.disabled = !hasMap;
    fogHideAllBtn.disabled = !hasMap;
    fogAroundBtn.disabled = !hasMap || !token;

    fogBrushRow.hidden = fogShape !== "brush";

    for (const button of fogModeButtons) {
        const active = button.dataset.fogMode === fogMode;
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", String(active));
    }

    for (const button of fogShapeButtons) {
        const active = button.dataset.fogShape === fogShape;
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", String(active));
    }

    for (const button of fogBrushButtons) {
        const active =
            Number(button.dataset.fogBrush) === fogBrushSize;
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", String(active));
    }

    fogToolsEl.hidden = mapTool !== "fog";
}

function fogCellFromPoint(point) {
    if (!previewState.sceneData || !masterView) return null;

    const size = getEditorSize();
    const mapPoint = screenToMap(
        point.x,
        point.y,
        masterView,
        size.width,
        size.height
    );
    const cell = mapToCell(
        mapPoint.x,
        mapPoint.y,
        getGrid(previewState.sceneData)
    );

    return {
        x: Math.floor(cell.x),
        y: Math.floor(cell.y),
    };
}

function clampFogCell(cell, gridCells) {
    if (!cell || gridCells.width <= 0 || gridCells.height <= 0) {
        return null;
    }

    return {
        x: Math.min(Math.max(cell.x, 0), gridCells.width - 1),
        y: Math.min(Math.max(cell.y, 0), gridCells.height - 1),
    };
}

function fogLineCells(start, end) {
    const cells = [];

    let x = start.x;
    let y = start.y;
    const targetX = end.x;
    const targetY = end.y;

    const dx = Math.abs(targetX - x);
    const dy = -Math.abs(targetY - y);
    const stepX = x < targetX ? 1 : -1;
    const stepY = y < targetY ? 1 : -1;
    let error = dx + dy;

    while (true) {
        cells.push({ x, y });
        if (x === targetX && y === targetY) break;

        const doubled = 2 * error;
        if (doubled >= dy) {
            error += dy;
            x += stepX;
        }
        if (doubled <= dx) {
            error += dx;
            y += stepY;
        }
    }

    return cells;
}

function fogBrushCells(cell, brushSize, gridCells) {
    const brush = Math.max(
        1,
        Math.min(3, Math.round(Number(brushSize) || 1))
    );
    const offset = Math.floor((brush - 1) / 2);
    const startX = cell.x - offset;
    const startY = cell.y - offset;
    const cells = [];

    for (let y = 0; y < brush; y += 1) {
        for (let x = 0; x < brush; x += 1) {
            const cellX = startX + x;
            const cellY = startY + y;

            if (
                cellX < 0 ||
                cellY < 0 ||
                cellX >= gridCells.width ||
                cellY >= gridCells.height
            ) {
                continue;
            }

            cells.push({ x: cellX, y: cellY });
        }
    }

    return cells;
}

function applyFogStrokeCells(cells) {
    if (!dragState || dragState.type !== "fog") return;
    if (!Array.isArray(cells) || cells.length === 0) return;

    const current = dragState.currentFog;
    const next =
        dragState.mode === "hide"
            ? hideCells(current, cells)
            : revealCells(current, cells);

    if (fogSignature(next) === fogSignature(current)) return;

    dragState.currentFog = next;
    dragState.changed = true;
    applyFogState(next);
}

function startFogDrag(point, event) {
    const scene = previewState.sceneData;
    if (!scene || !masterView) return;

    const gridCells = getEditorGridCells();
    if (gridCells.width <= 0 || gridCells.height <= 0) return;

    const cell = clampFogCell(
        fogCellFromPoint(point),
        gridCells
    );
    if (!cell) return;

    const baseFog = getPreviewFog();

    dragState = {
        type: "fog",
        pointerId: event.pointerId,
        mode: fogMode,
        shape: fogShape,
        brushSize: fogBrushSize,
        baseFog,
        currentFog: baseFog,
        startCell: cell,
        endCell: cell,
        lastCell: cell,
        changed: false,
    };

    if (mapView) mapView.setFogRectPreview(null);

    if (dragState.shape === "brush") {
        applyFogStrokeCells(
            fogBrushCells(cell, dragState.brushSize, gridCells)
        );
    } else if (mapView) {
        mapView.setFogRectPreview({
            x1: cell.x,
            y1: cell.y,
            x2: cell.x,
            y2: cell.y,
            mode: dragState.mode,
        });
    }

    try {
        editorCanvas.setPointerCapture(event.pointerId);
    } catch {
        // Игнорируем
    }

    event.preventDefault();
}

function updateFogDrag(point) {
    if (!dragState || dragState.type !== "fog") return;

    const gridCells = getEditorGridCells();
    if (gridCells.width <= 0 || gridCells.height <= 0) return;

    const cell = clampFogCell(
        fogCellFromPoint(point),
        gridCells
    );
    if (!cell) return;

    if (dragState.shape === "rect") {
        dragState.endCell = cell;
        if (mapView) {
            mapView.setFogRectPreview({
                x1: dragState.startCell.x,
                y1: dragState.startCell.y,
                x2: cell.x,
                y2: cell.y,
                mode: dragState.mode,
            });
        }
        return;
    }

    if (
        cell.x === dragState.lastCell.x &&
        cell.y === dragState.lastCell.y
    ) {
        return;
    }

    // Закрашиваем непрерывную линию между соседними событиями,
    // иначе быстрая кисть оставляет дырки.
    const brushCells = new Map();
    for (const lineCell of fogLineCells(
        dragState.lastCell,
        cell
    )) {
        for (const brushCell of fogBrushCells(
            lineCell,
            dragState.brushSize,
            gridCells
        )) {
            brushCells.set(
                `${brushCell.x},${brushCell.y}`,
                brushCell
            );
        }
    }

    dragState.lastCell = cell;
    applyFogStrokeCells([...brushCells.values()]);
}

function finishFogDrag() {
    if (!dragState || dragState.type !== "fog") return;

    if (dragState.shape === "rect") {
        const start = dragState.startCell;
        const end = dragState.endCell || start;
        const minX = Math.min(start.x, end.x);
        const maxX = Math.max(start.x, end.x);
        const minY = Math.min(start.y, end.y);
        const maxY = Math.max(start.y, end.y);
        const cells = [];

        for (let y = minY; y <= maxY; y += 1) {
            for (let x = minX; x <= maxX; x += 1) {
                cells.push({ x, y });
            }
        }

        const current = dragState.currentFog;
        const next =
            dragState.mode === "hide"
                ? hideCells(current, cells)
                : revealCells(current, cells);

        if (fogSignature(next) !== fogSignature(current)) {
            dragState.currentFog = next;
            dragState.changed = true;
            applyFogState(next);
        }
    }

    if (dragState.changed) {
        pushFogUndo(dragState.baseFog);
    }

    if (mapView) mapView.setFogRectPreview(null);
}

function undoFogAction() {
    if (fogUndoStack.length === 0) return;
    if (!previewState.sceneData) return;

    const fog = fogUndoStack.pop();
    // Галочка «туман включён» — настройка, а не действие:
    // при отмене сохраняем её текущее значение.
    const current = getPreviewFog();
    if (mapView) mapView.setFogRectPreview(null);
    applyFogState({ ...fog, enabled: current.enabled });
}

function resetFogEditorState() {
    fogUndoStack.length = 0;

    if (mapView) {
        mapView.setFogRectPreview(null);
    }

    if (dragState && dragState.type === "fog") {
        dragState = null;
    }
}

function revealFogAll() {
    const gridCells = getEditorGridCells();
    if (gridCells.width <= 0 || gridCells.height <= 0) return;

    applyFogState(
        revealAll(
            getPreviewFog(),
            gridCells.width,
            gridCells.height
        ),
        { pushUndo: true }
    );
}

function hideFogAll() {
    applyFogState(hideAll(getPreviewFog()), {
        pushUndo: true,
    });
}

function revealFogAroundSelectedToken() {
    const scene = previewState.sceneData;
    const token = getSelectedToken();
    if (!scene || !token) return;

    const gridCells = getEditorGridCells();
    if (gridCells.width <= 0 || gridCells.height <= 0) return;

    const centerX = Number(token.x);
    const centerY = Number(token.y);
    if (!Number.isFinite(centerX) || !Number.isFinite(centerY)) {
        return;
    }

    const rawRadius = Number(fogRadiusInput.value);
    const radius = Number.isFinite(rawRadius)
        ? Math.min(99, Math.max(0, Math.round(rawRadius)))
        : 3;
    const cells = [];

    // Круг по расстоянию между центрами клеток, без учёта стен
    for (let y = 0; y < gridCells.height; y += 1) {
        for (let x = 0; x < gridCells.width; x += 1) {
            const dx = x + 0.5 - centerX;
            const dy = y + 0.5 - centerY;
            if (Math.hypot(dx, dy) <= radius + 1e-9) {
                cells.push({ x, y });
            }
        }
    }

    if (cells.length === 0) return;

    applyFogState(
        revealCells(getPreviewFog(), cells),
        { pushUndo: true }
    );
}

// ---------------------------------------------------------------------------
// Рисование и пинги
// ---------------------------------------------------------------------------

function isOverlaysLive() {
    return Boolean(
        previewState.mode === "map" &&
            previewState.campaign &&
            previewState.scene &&
            programState.mode === "map" &&
            programState.campaign === previewState.campaign &&
            programState.scene === previewState.scene
    );
}

function normalizePointerState(pointer) {
    const source =
        pointer && typeof pointer === "object" ? pointer : {};
    const x = Number(source.x);
    const y = Number(source.y);
    const pulseT = Number(source.pulseT);
    const hasPosition = Number.isFinite(x) && Number.isFinite(y);

    return {
        x: hasPosition ? x : null,
        y: hasPosition ? y : null,
        visible: Boolean(source.visible) && hasPosition,
        pulseT: Number.isFinite(pulseT) ? pulseT : 0,
    };
}

function makeOverlayId() {
    if (
        typeof crypto !== "undefined" &&
        typeof crypto.randomUUID === "function"
    ) {
        return crypto.randomUUID();
    }

    // UUID v4 вручную: crypto.getRandomValues доступен и без HTTPS
    if (
        typeof crypto !== "undefined" &&
        typeof crypto.getRandomValues === "function"
    ) {
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;

        const hex = [...bytes]
            .map((value) => value.toString(16).padStart(2, "0"))
            .join("");

        return [
            hex.slice(0, 8),
            hex.slice(8, 12),
            hex.slice(12, 16),
            hex.slice(16, 20),
            hex.slice(20),
        ].join("-");
    }

    return `ov-${Date.now().toString(36)}-${Math.random()
        .toString(36)
        .slice(2, 10)}`;
}

function syncMasterOverlays() {
    if (!mapView) return;

    mapView.setDrawings(previewState.drawings || []);
    mapView.setPings(previewState.pings || []);
    mapView.setPointer(previewState.pointer || null);
}

function prunePings(pings, now = Date.now()) {
    if (!Array.isArray(pings)) return [];

    return pings.filter((ping) => {
        if (!ping || typeof ping.id !== "string") return false;

        const x = Number(ping.x);
        const y = Number(ping.y);
        const t = Number(ping.t);
        if (
            !Number.isFinite(x) ||
            !Number.isFinite(y) ||
            !Number.isFinite(t)
        ) {
            return false;
        }

        return now - t < PING_MAX_AGE_MS;
    });
}

function pruneDrawings(
    drawings,
    { now = Date.now(), keepId = null } = {}
) {
    if (!Array.isArray(drawings)) return [];

    const result = [];

    for (const stroke of drawings) {
        if (!stroke || !Array.isArray(stroke.points)) continue;

        if (stroke.id === keepId) {
            result.push(stroke);
            continue;
        }

        if (stroke.ttl != null) {
            const ttl = Number(stroke.ttl);
            const t = Number(stroke.t);
            if (
                Number.isFinite(ttl) &&
                Number.isFinite(t) &&
                now - t > ttl
            ) {
                continue;
            }
        }

        result.push(stroke);
    }

    let totalPoints = 0;
    for (const stroke of result) {
        totalPoints += stroke.points.length;
    }

    // Старейшие штрихи удаляются первыми; активный штрих не трогаем
    while (
        result.length > MAX_DRAWINGS ||
        totalPoints > MAX_DRAWING_POINTS
    ) {
        const removeIndex = result.findIndex(
            (stroke) => stroke.id !== keepId
        );
        if (removeIndex === -1) break;

        const [removed] = result.splice(removeIndex, 1);
        totalPoints -= removed.points.length;
    }

    return result;
}

function getDrawingTtlMilliseconds() {
    if (!drawTtlEnabled) return null;

    const raw = Number(drawTtlSeconds);
    const seconds = Number.isFinite(raw)
        ? Math.min(600, Math.max(1, Math.round(raw)))
        : 8;

    return seconds * 1000;
}

function drawingMapPoint(point) {
    if (!previewState.sceneData || !masterView) return null;

    const size = getEditorSize();
    return screenToMap(
        point.x,
        point.y,
        masterView,
        size.width,
        size.height
    );
}

function syncDrawControls() {
    const drawings = Array.isArray(previewState.drawings)
        ? previewState.drawings
        : [];

    drawToolsEl.hidden = mapTool !== "draw";
    pingToolsEl.hidden = mapTool !== "ping";

    drawTtlEnabledInput.checked = drawTtlEnabled;
    drawTtlSecondsInput.disabled = !drawTtlEnabled;
    drawClearBtn.disabled = drawings.length === 0;

    for (const button of drawColorButtons) {
        const active = button.dataset.drawColor === drawColor;
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", String(active));
    }

    for (const button of drawWidthButtons) {
        const active =
            Number(button.dataset.drawWidth) === drawWidth;
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", String(active));
    }
}

function syncPingControls() {
    for (const button of pingModeButtons) {
        const active = button.dataset.pingMode === pingMode;
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", String(active));
    }
}

function startDrawingStroke(point, event) {
    if (!previewState.sceneData || !masterView) return;

    const mapPoint = drawingMapPoint(point);
    if (!mapPoint) return;

    const stroke = {
        id: makeOverlayId(),
        color: drawColor,
        width: drawWidth,
        points: [[mapPoint.x, mapPoint.y]],
        t: Date.now(),
        ttl: getDrawingTtlMilliseconds(),
    };

    const drawings = pruneDrawings(
        [...(previewState.drawings || []), stroke],
        { keepId: stroke.id }
    );

    previewState = { ...previewState, drawings };
    dragState = {
        type: "drawing",
        pointerId: event.pointerId,
        strokeId: stroke.id,
        lastPoint: { x: mapPoint.x, y: mapPoint.y },
        changed: false,
    };

    syncMasterOverlays();
    syncDrawControls();
    scheduleLiveOverlaysSend();

    try {
        editorCanvas.setPointerCapture(event.pointerId);
    } catch {
        // Игнорируем
    }

    event.preventDefault();
}

function updateDrawingStroke(point) {
    if (!dragState || dragState.type !== "drawing") return;

    const mapPoint = drawingMapPoint(point);
    if (!mapPoint) return;

    const lastPoint = dragState.lastPoint;
    if (!lastPoint) {
        dragState.lastPoint = mapPoint;
        return;
    }

    const distance = Math.hypot(
        mapPoint.x - lastPoint.x,
        mapPoint.y - lastPoint.y
    );
    if (distance < DRAW_POINT_MIN_DISTANCE) return;

    const stroke = (previewState.drawings || []).find(
        (item) => item && item.id === dragState.strokeId
    );
    if (!stroke) return;
    if (stroke.points.length >= MAX_DRAWING_POINTS) return;

    stroke.points.push([mapPoint.x, mapPoint.y]);
    dragState.lastPoint = {
        x: mapPoint.x,
        y: mapPoint.y,
    };
    dragState.changed = true;

    syncMasterOverlays();
    scheduleLiveOverlaysSend();
}

function pointSegmentDistanceSq(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;

    if (dx === 0 && dy === 0) {
        return (px - ax) ** 2 + (py - ay) ** 2;
    }

    const t = ((px - ax) * dx + (py - ay) * dy) /
        (dx * dx + dy * dy);
    const clamped = Math.max(0, Math.min(1, t));
    const projX = ax + clamped * dx;
    const projY = ay + clamped * dy;

    return (px - projX) ** 2 + (py - projY) ** 2;
}

// Упрощение ломаной алгоритмом Дугласа–Пекера (без глубокой рекурсии)
function simplifyDrawingPoints(points, epsilon = 1.2) {
    if (!Array.isArray(points) || points.length <= 2) {
        return Array.isArray(points) ? points.slice() : [];
    }

    const keep = new Uint8Array(points.length);
    keep[0] = 1;
    keep[points.length - 1] = 1;

    const epsilonSq = epsilon * epsilon;
    const stack = [[0, points.length - 1]];

    while (stack.length > 0) {
        const [start, end] = stack.pop();
        if (end <= start + 1) continue;

        const ax = Number(points[start][0]);
        const ay = Number(points[start][1]);
        const bx = Number(points[end][0]);
        const by = Number(points[end][1]);

        let maxDistance = -1;
        let maxIndex = -1;

        for (let i = start + 1; i < end; i += 1) {
            const px = Number(points[i][0]);
            const py = Number(points[i][1]);
            if (!Number.isFinite(px) || !Number.isFinite(py)) {
                continue;
            }

            const distance = pointSegmentDistanceSq(
                px,
                py,
                ax,
                ay,
                bx,
                by
            );

            if (distance > maxDistance) {
                maxDistance = distance;
                maxIndex = i;
            }
        }

        if (maxIndex !== -1 && maxDistance > epsilonSq) {
            keep[maxIndex] = 1;
            stack.push([start, maxIndex], [maxIndex, end]);
        }
    }

    const result = [];
    for (let i = 0; i < points.length; i += 1) {
        if (keep[i]) result.push(points[i]);
    }

    return result;
}

function pushDrawingUndo(strokeId) {
    drawingUndoStack.push(strokeId);
    if (drawingUndoStack.length > DRAW_UNDO_LIMIT) {
        drawingUndoStack.shift();
    }
}

function finishDrawingStroke() {
    if (!dragState || dragState.type !== "drawing") return;

    const strokeId = dragState.strokeId;
    let stroke = (previewState.drawings || []).find(
        (item) => item && item.id === strokeId
    );

    if (stroke && stroke.points.length > 2) {
        stroke.points = simplifyDrawingPoints(
            stroke.points,
            1.2
        );
    }

    const drawings = pruneDrawings(previewState.drawings);
    previewState = { ...previewState, drawings };

    stroke = drawings.find(
        (item) => item && item.id === strokeId
    );
    if (stroke) {
        pushDrawingUndo(strokeId);
    }

    syncMasterOverlays();
    syncDrawControls();
    scheduleLiveOverlaysSend();
}

function undoDrawingAction() {
    if (drawingUndoStack.length === 0) return;

    let strokeId = null;

    while (drawingUndoStack.length > 0) {
        const id = drawingUndoStack.pop();
        if (
            (previewState.drawings || []).some(
                (stroke) => stroke && stroke.id === id
            )
        ) {
            strokeId = id;
            break;
        }
    }

    if (!strokeId) return;

    previewState = {
        ...previewState,
        drawings: (previewState.drawings || []).filter(
            (stroke) => !stroke || stroke.id !== strokeId
        ),
    };

    syncMasterOverlays();
    syncDrawControls();
    sendLiveOverlaysImmediate();
}

function clearAllDrawings() {
    previewState = { ...previewState, drawings: [] };
    drawingUndoStack.length = 0;

    syncMasterOverlays();
    syncDrawControls();
    sendLiveOverlaysImmediate();
}

function sendLiveOverlaysNow() {
    if (!isOverlaysLive()) return;

    const now = Date.now();
    const keepId =
        dragState && dragState.type === "drawing"
            ? dragState.strokeId
            : null;
    const drawings = pruneDrawings(previewState.drawings, {
        now,
        keepId,
    });
    const pings = prunePings(previewState.pings, now);

    previewState = { ...previewState, drawings, pings };
    syncMasterOverlays();
    syncDrawControls();

    programState = {
        ...programState,
        drawings: previewState.drawings,
        pings: previewState.pings,
    };
    programTakenOver = true;

    lastOverlaySendAt = Date.now();
    socket.sendState(programState);
}

function scheduleLiveOverlaysSend() {
    if (!isOverlaysLive()) return;

    const now = Date.now();
    const wait = Math.max(
        0,
        OVERLAY_SEND_INTERVAL_MS - (now - lastOverlaySendAt)
    );

    if (wait === 0) {
        if (overlaySendTimer !== null) {
            window.clearTimeout(overlaySendTimer);
            overlaySendTimer = null;
        }
        sendLiveOverlaysNow();
        return;
    }

    if (overlaySendTimer !== null) return;

    overlaySendTimer = window.setTimeout(() => {
        overlaySendTimer = null;
        sendLiveOverlaysNow();
    }, wait);
}

function sendLiveOverlaysImmediate() {
    if (overlaySendTimer !== null) {
        window.clearTimeout(overlaySendTimer);
        overlaySendTimer = null;
    }

    if (isOverlaysLive()) {
        sendLiveOverlaysNow();
    }
}

function createPing(point) {
    if (!previewState.sceneData || !masterView) return;

    const mapPoint = drawingMapPoint(point);
    if (
        !mapPoint ||
        !Number.isFinite(mapPoint.x) ||
        !Number.isFinite(mapPoint.y)
    ) {
        return;
    }

    const ping = {
        id: makeOverlayId(),
        x: mapPoint.x,
        y: mapPoint.y,
        t: Date.now(),
    };

    const pings = prunePings([
        ...(previewState.pings || []),
        ping,
    ]);

    previewState = { ...previewState, pings };
    syncMasterOverlays();
    sendLiveOverlaysImmediate();
}

// ---------------------------------------------------------------------------
// Указка-курсор
// ---------------------------------------------------------------------------

function isPointerSceneLive() {
    return Boolean(
        previewState.campaign &&
            previewState.scene &&
            programState.mode === "map" &&
            programState.campaign === previewState.campaign &&
            programState.scene === previewState.scene
    );
}

function sendLivePointerNow() {
    if (!isPointerSceneLive()) return;

    if (pointerSendTimer !== null) {
        window.clearTimeout(pointerSendTimer);
        pointerSendTimer = null;
    }

    programState = {
        ...programState,
        pointer: previewState.pointer,
    };
    programTakenOver = true;
    lastPointerSendAt = Date.now();
    socket.sendState(programState);
}

function scheduleLivePointerSend() {
    if (!isPointerSceneLive()) return;

    const now = Date.now();
    const wait = Math.max(
        0,
        POINTER_SEND_INTERVAL_MS - (now - lastPointerSendAt)
    );

    if (wait === 0) {
        sendLivePointerNow();
        return;
    }

    if (pointerSendTimer !== null) return;

    pointerSendTimer = window.setTimeout(() => {
        pointerSendTimer = null;
        sendLivePointerNow();
    }, wait);
}

function pointerDefaultMapPosition() {
    if (previewState.sceneData) {
        const camera = getPreviewCamera();
        return {
            x: camera.x + camera.w / 2,
            y: camera.y + camera.h / 2,
        };
    }

    if (masterView) {
        return {
            x: masterView.x + masterView.w / 2,
            y: masterView.y + masterView.h / 2,
        };
    }

    return null;
}

function getPointerMapPosition() {
    const hasLast = Boolean(
        lastPointerMap &&
            Number.isFinite(lastPointerMap.x) &&
            Number.isFinite(lastPointerMap.y)
    );

    if (masterView) {
        const lastVisible =
            hasLast &&
            lastPointerMap.x >= masterView.x &&
            lastPointerMap.x <= masterView.x + masterView.w &&
            lastPointerMap.y >= masterView.y &&
            lastPointerMap.y <= masterView.y + masterView.h;

        if (lastVisible) {
            return { ...lastPointerMap };
        }

        return pointerDefaultMapPosition();
    }

    return hasLast
        ? { ...lastPointerMap }
        : pointerDefaultMapPosition();
}

function setPreviewPointer(pointer, { immediate = true } = {}) {
    const next = normalizePointerState(pointer);
    previewState = { ...previewState, pointer: next };
    syncMasterOverlays();

    if (immediate) {
        if (pointerSendTimer !== null) {
            window.clearTimeout(pointerSendTimer);
            pointerSendTimer = null;
        }
        if (isPointerSceneLive()) {
            sendLivePointerNow();
        }
    } else if (isPointerSceneLive()) {
        scheduleLivePointerSend();
    }
}

function showCursorPointer() {
    if (pingMode !== "cursor" || mapTool !== "ping") return;
    if (previewState.mode !== "map" || !previewState.sceneData) return;

    const current = normalizePointerState(previewState.pointer);
    if (current.visible) return;

    const position = getPointerMapPosition();
    if (!position) return;

    setPreviewPointer(
        {
            ...current,
            x: position.x,
            y: position.y,
            visible: true,
        },
        { immediate: true }
    );
}

function hideCursorPointer() {
    const current = normalizePointerState(previewState.pointer);
    if (!current.visible) return;

    setPreviewPointer(
        { ...current, visible: false },
        { immediate: true }
    );
}

function syncPointerForEditor() {
    const shouldShow = Boolean(
        previewState.mode === "map" &&
            mapTool === "ping" &&
            pingMode === "cursor" &&
            previewState.sceneData
    );

    if (shouldShow) {
        showCursorPointer();
    } else {
        hideCursorPointer();
    }
}

function updateCursorPointer(point) {
    if (previewState.mode !== "map" || !previewState.sceneData) return;

    const mapPoint = drawingMapPoint(point);
    if (
        !mapPoint ||
        !Number.isFinite(mapPoint.x) ||
        !Number.isFinite(mapPoint.y)
    ) {
        return;
    }

    // Запоминаем позицию мыши на карте при любом инструменте,
    // чтобы указка появилась там, где курсор был в последний раз
    lastPointerMap = {
        x: mapPoint.x,
        y: mapPoint.y,
    };

    if (mapTool !== "ping" || pingMode !== "cursor") return;

    const current = normalizePointerState(previewState.pointer);

    if (
        current.visible &&
        current.x === mapPoint.x &&
        current.y === mapPoint.y
    ) {
        return;
    }

    setPreviewPointer(
        {
            ...current,
            x: mapPoint.x,
            y: mapPoint.y,
            visible: true,
        },
        { immediate: !current.visible }
    );
}

function pulseCursorPointer(point) {
    if (mapTool !== "ping" || pingMode !== "cursor") return;
    if (previewState.mode !== "map" || !previewState.sceneData) return;

    const mapPoint = drawingMapPoint(point);
    if (
        !mapPoint ||
        !Number.isFinite(mapPoint.x) ||
        !Number.isFinite(mapPoint.y)
    ) {
        return;
    }

    lastPointerMap = {
        x: mapPoint.x,
        y: mapPoint.y,
    };

    const current = normalizePointerState(previewState.pointer);

    setPreviewPointer(
        {
            ...current,
            x: mapPoint.x,
            y: mapPoint.y,
            visible: true,
            pulseT: Date.now(),
        },
        { immediate: true }
    );
}

function cleanupOverlays() {
    const now = Date.now();
    const keepId =
        dragState && dragState.type === "drawing"
            ? dragState.strokeId
            : null;

    const nextDrawings = pruneDrawings(previewState.drawings, {
        now,
        keepId,
    });
    const nextPings = prunePings(previewState.pings, now);

    const previousDrawings = previewState.drawings || [];
    const previousPings = previewState.pings || [];
    const previewChanged =
        nextDrawings.length !== previousDrawings.length ||
        nextPings.length !== previousPings.length;

    if (previewChanged) {
        previewState = {
            ...previewState,
            drawings: nextDrawings,
            pings: nextPings,
        };
        syncMasterOverlays();
        syncDrawControls();
    }

    if (isOverlaysLive()) {
        if (previewChanged) {
            // Чистим и эфирное состояние от просроченных элементов
            sendLiveOverlaysNow();
        } else if (
            programState.drawings !== previewState.drawings ||
            programState.pings !== previewState.pings
        ) {
            programState = {
                ...programState,
                drawings: previewState.drawings,
                pings: previewState.pings,
            };
        }
    } else {
        // Эфир показывает другую сцену/режим — чистим его локально,
        // не трогая отображение на столе
        const programDrawings = pruneDrawings(
            programState.drawings,
            { now }
        );
        const programPings = prunePings(
            programState.pings,
            now
        );
        if (
            programDrawings.length !==
                (programState.drawings || []).length ||
            programPings.length !==
                (programState.pings || []).length
        ) {
            programState = {
                ...programState,
                drawings: programDrawings,
                pings: programPings,
            };
        }
    }
}

function resetDrawingEditorState() {
    drawingUndoStack.length = 0;

    if (overlaySendTimer !== null) {
        window.clearTimeout(overlaySendTimer);
        overlaySendTimer = null;
    }

    if (dragState && dragState.type === "drawing") {
        dragState = null;
    }
}

function resetPointerEditorState() {
    hideCursorPointer();

    if (pointerSendTimer !== null) {
        window.clearTimeout(pointerSendTimer);
        pointerSendTimer = null;
    }

    lastPointerMap = null;
}

function syncPreviewOverlaysFromProgram() {
    if (!previewState.sceneData) return;
    if (
        programState.campaign !== previewState.campaign ||
        programState.scene !== previewState.scene
    ) {
        return;
    }

    const now = Date.now();
    const drawings = structuredClone(
        pruneDrawings(programState.drawings, { now })
    );
    const pings = structuredClone(
        prunePings(programState.pings, now)
    );

    previewState = { ...previewState, drawings, pings };
    drawingUndoStack.length = 0;
    syncMasterOverlays();
    syncDrawControls();
}

function toggleTokenVisibility(tokenId) {
    const scene = previewState.sceneData;
    if (!scene) return;

    activateMapPreview();

    const nextScene = structuredClone(scene);
    const token = getTokens(nextScene).find((item) => item.id === tokenId);
    if (!token) return;

    token.visible = token.visible === false;
    commitSceneData(nextScene, {
        liveEdit: {
            type: "token-visible",
            tokenId,
            visible: token.visible !== false,
        },
        refreshTokens: true,
    });
}

function tokenActorRefEquals(refA, refB) {
    return Boolean(
        refA &&
            refB &&
            refA.type === refB.type &&
            refA.id === refB.id
    );
}

function actorTokenSize(ref) {
    const snapshot = actorSnapshotForCampaign(previewState.campaign);
    if (!snapshot || !ref) return 1;

    if (ref.type === "player") {
        const entry = findPlayerEntry(snapshot, ref.id);
        return entry
            ? Math.max(0.25, tokenNumber(entry.size, 1))
            : 1;
    }
    if (ref.type === "instance") {
        const entry = findInstanceEntry(snapshot, ref.id);
        return entry
            ? Math.max(0.25, tokenNumber(entry.size, 1))
            : 1;
    }
    return 1;
}

function tokenRectsOverlap(a, b) {
    const margin = 0.01;
    return (
        a.x < b.x + b.w - margin &&
        a.x + a.w > b.x + margin &&
        a.y < b.y + b.h - margin &&
        a.y + a.h > b.y + margin
    );
}

// Ближайшая к центру камеры игроков клетка, где токен размера size
// не пересекается с уже стоящими токенами.
function findNearestFreeTokenPosition(size) {
    const scene = previewState.sceneData;
    if (!scene) return { x: 0.5, y: 0.5 };

    if (!masterView) fitMasterView();

    const grid = getGrid(scene);
    const camera = cameraFromScene(scene, currentMapImage);
    const centerCell = mapToCell(
        camera.x + camera.w / 2,
        camera.y + camera.h / 2,
        grid
    );
    const baseX = Math.floor(centerCell.x);
    const baseY = Math.floor(centerCell.y);

    const imageWidth = currentMapImage
        ? currentMapImage.naturalWidth || currentMapImage.width
        : 0;
    const imageHeight = currentMapImage
        ? currentMapImage.naturalHeight || currentMapImage.height
        : 0;
    const bounds = getGridCellCount(imageWidth, imageHeight, grid);

    const existingRects = getTokens(getResolvedPreviewScene()).map(
        (token) => tokenMapRect(token, grid)
    );

    const isFree = (cellX, cellY) => {
        if (
            bounds.width > 0 &&
            (cellX < 0 ||
                cellY < 0 ||
                cellX >= bounds.width ||
                cellY >= bounds.height)
        ) {
            return false;
        }

        const position = snapToCellCenter(cellX, cellY);
        const candidateRect = tokenMapRect(
            { x: position.x, y: position.y, size },
            grid
        );
        return !existingRects.some((rect) =>
            tokenRectsOverlap(candidateRect, rect)
        );
    };

    const maxRadius = 60;
    for (let radius = 0; radius <= maxRadius; radius += 1) {
        for (let dy = -radius; dy <= radius; dy += 1) {
            for (let dx = -radius; dx <= radius; dx += 1) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== radius) {
                    continue;
                }
                const cellX = baseX + dx;
                const cellY = baseY + dy;
                if (isFree(cellX, cellY)) {
                    return snapToCellCenter(cellX, cellY);
                }
            }
        }
    }

    return snapToCellCenter(baseX, baseY);
}

function centerMasterViewOnToken(token) {
    if (!masterView || !previewState.sceneData || !token) return;

    const grid = getGrid(previewState.sceneData);
    const x =
        grid.offsetX + tokenNumber(token.x, 0) * grid.size;
    const y =
        grid.offsetY + tokenNumber(token.y, 0) * grid.size;

    masterView = {
        ...masterView,
        x: x - masterView.w / 2,
        y: y - masterView.h / 2,
    };

    if (mapView) mapView.setViewport(masterView);
}

// Добавляет сырой токен в предпросмотр. Если сцена уже в эфире,
// добавление — явное исключение — сразу уходит и в programState.
// Возвращает созданный сырой токен.
function addRawTokenToPreview(rawToken) {
    const scene = previewState.sceneData;
    if (!scene || !rawToken) return null;

    const nextScene = structuredClone(scene);
    nextScene.tokens = Array.isArray(nextScene.tokens)
        ? nextScene.tokens
        : [];
    nextScene.tokens.push(structuredClone(rawToken));

    selectedTokenId = rawToken.id;
    commitSceneData(nextScene, { refreshTokens: true });

    if (isPreviewSceneOnAir() && programState.sceneData) {
        programRawTokens = programRawTokens.filter(
            (token) => token && token.id !== rawToken.id
        );
        programRawTokens.push(structuredClone(rawToken));

        const snapshot = actorSnapshotForCampaign(
            programState.campaign
        );
        const resolved = resolveActorToken(rawToken, snapshot, {
            includeLost: false,
        });

        if (resolved) {
            const nextProgramScene = structuredClone(
                programState.sceneData
            );
            nextProgramScene.tokens = getTokens(nextProgramScene).filter(
                (token) => token && token.id !== resolved.id
            );
            nextProgramScene.tokens.push(resolved);

            programState = {
                ...programState,
                sceneData: nextProgramScene,
            };
            programTakenOver = true;
            socket.sendState(programState);
        }
    }

    updateRangeFocus(rawToken.id);
    return rawToken;
}

function getTokenDropPosition(event) {
    if (!previewState.sceneData) return null;
    if (!masterView) fitMasterView();

    const point = pointerPoint(event);
    const size = getEditorSize();
    const mapPoint = screenToMap(
        point.x,
        point.y,
        masterView,
        size.width,
        size.height
    );
    const grid = getGrid(previewState.sceneData);
    const cell = mapToCell(mapPoint.x, mapPoint.y, grid);

    // Shift — свободная позиция под курсором, иначе центр клетки
    return event.shiftKey
        ? { x: cell.x, y: cell.y }
        : snapToCellCenter(cell.x, cell.y);
}

function findDuplicateActorToken(ref) {
    if (!ref || !previewState.sceneData) return null;
    return (
        getTokens(previewState.sceneData).find(
            (token) =>
                token &&
                token.ref &&
                tokenActorRefEquals(token.ref, ref)
        ) || null
    );
}

async function addActorTokenToMap(
    payload,
    { position = null } = {}
) {
    if (!payload) return;
    if (!previewState.sceneData) {
        window.alert("Сначала откройте сцену");
        return;
    }

    const campaignId = previewState.campaign;
    const sceneId = previewState.scene;

    showMapPreviewForEditing();
    if (!previewState.sceneData) return;

    let ref = null;

    if (payload.type === "template") {
        let created = null;
        try {
            created = await createInstanceForTemplate({
                type: "template",
                id: payload.id,
                source: payload.source,
            });
        } catch (error) {
            window.alert(
                `Не удалось создать экземпляр: ${error.message}`
            );
            return;
        }

        // Пока создавался экземпляр, могли сменить кампанию или сцену
        if (
            previewState.campaign !== campaignId ||
            previewState.scene !== sceneId ||
            !previewState.sceneData
        ) {
            return;
        }

        ref = { type: "instance", id: created.id };
    } else if (
        payload.type === "player" ||
        payload.type === "instance"
    ) {
        ref = { type: payload.type, id: payload.id };
    } else {
        return;
    }

    const existing = findDuplicateActorToken(ref);
    if (existing) {
        selectToken(existing.id);
        centerMasterViewOnToken(existing);
        if (mapView) mapView.flashToken(existing.id, 1000);
        return;
    }

    const size = actorTokenSize(ref);
    const tokenPosition =
        position || findNearestFreeTokenPosition(size);

    const rawToken = {
        id: makeTokenId(getTokens(previewState.sceneData)),
        ref: { type: ref.type, id: ref.id },
        x: tokenPosition.x,
        y: tokenPosition.y,
        visible: true,
        showRange: false,
    };

    addRawTokenToPreview(rawToken);
}

function addActorTokenFromUI(ref) {
    void addActorTokenToMap(ref, { position: null });
}

function startActorDialogueFromUI(ref) {
    startActorDialogue(ref, { live: false });
}

function deleteToken(tokenId) {
    const scene = previewState.sceneData;
    if (!scene) return;

    cancelAttackTargeting();
    activateMapPreview();

    const nextScene = structuredClone(scene);
    nextScene.tokens = getTokens(nextScene).filter(
        (token) => token.id !== tokenId
    );

    if (selectedTokenId === tokenId) {
        selectedTokenId = null;
        if (previewState.focusTokenId) {
            previewState = { ...previewState, focusTokenId: null };
            postPreviewToCue();
        }
    }

    commitSceneData(nextScene, { refreshTokens: true });

    // Удаление токена в сцене, которая уже в эфире, уходит сразу.
    if (!isPreviewSceneOnAir() || !programState.sceneData) return;

    programRawTokens = programRawTokens.filter(
        (token) => token && token.id !== tokenId
    );

    const nextProgramScene = structuredClone(programState.sceneData);
    nextProgramScene.tokens = getTokens(nextProgramScene).filter(
        (token) => token && token.id !== tokenId
    );

    programState = {
        ...programState,
        sceneData: nextProgramScene,
        focusTokenId:
            programState.focusTokenId === tokenId
                ? null
                : programState.focusTokenId,
    };
    programTakenOver = true;
    socket.sendState(programState);
}

function addToken() {
    const scene = previewState.sceneData;
    if (!scene) return;

    if (tokenFiles.length === 0) {
        alert("В папке tokens/ нет файлов");
        return;
    }

    const imagePath = tokenImageSelect.value;
    if (!imagePath) {
        alert("Выберите картинку токена");
        return;
    }

    activateMapPreview();

    if (!masterView) {
        fitMasterView();
    }

    const grid = getGrid(scene);
    const editorSize = getEditorSize();
    const center = screenToMap(
        editorSize.width / 2,
        editorSize.height / 2,
        masterView,
        editorSize.width,
        editorSize.height
    );
    const cell = mapToCell(center.x, center.y, grid);
    const position = snapToCellCenter(cell.x, cell.y);

    const selectedFile = tokenFiles.find((file) => file.path === imagePath);
    const fallbackName = selectedFile
        ? selectedFile.name.replace(/\.[^.]+$/, "")
        : "Токен";
    const name = tokenNameInput.value.trim() || fallbackName;

    const sizeCells = Number(tokenSizeInput.value);
    const speed = Number(tokenSpeedInput.value);

    const token = {
        id: makeTokenId(getTokens(scene)),
        name,
        image: imagePath,
        x: position.x,
        y: position.y,
        size: Number.isFinite(sizeCells) && sizeCells > 0 ? sizeCells : 1,
        speed: Number.isFinite(speed) && speed >= 0 ? speed : 30,
        visible: true,
    };

    addRawTokenToPreview(token);
}

async function onMapFileChange() {
    const scene = previewState.sceneData;
    if (!scene) return;

    // Запоминаем выбор до activateMapPreview: перерисовка формы может
    // сбросить select к текущему значению сцены.
    const campaignId = previewState.campaign;
    const sceneId = previewState.scene;
    const path = mapFileSelect.value || null;

    activateMapPreview();

    const image = path
        ? await loadImage(assetUrl(campaignId, path))
        : null;

    // Пока грузилась картинка, могли открыть другую сцену/кампанию
    if (
        previewState.campaign !== campaignId ||
        previewState.scene !== sceneId ||
        !previewState.sceneData
    ) {
        return;
    }

    currentMapImage = image;

    const nextScene = structuredClone(previewState.sceneData);
    nextScene.map = path;

    if (path && image) {
        nextScene.camera = fitViewport(
            image.naturalWidth || image.width,
            image.naturalHeight || image.height
        );
    } else {
        nextScene.camera = { x: 0, y: 0, w: 1920, h: 1080 };
    }

    fitMasterView(image);
    commitSceneData(nextScene, { refreshFiles: true });
}

function showWholeMapCamera() {
    if (!previewState.sceneData) return;

    activateMapPreview();

    const image = currentMapImage;
    const camera = image
        ? fitViewport(
              image.naturalWidth || image.width,
              image.naturalHeight || image.height
          )
        : { x: 0, y: 0, w: 1920, h: 1080 };

    const nextScene = structuredClone(previewState.sceneData);
    nextScene.camera = camera;
    commitSceneData(nextScene, {
        liveEdit: { type: "camera" },
    });
}

// ---------------------------------------------------------------------------
// Вид мастера и камера игроков
// ---------------------------------------------------------------------------

function getEditorSize() {
    const rect = editorCanvas.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
        return { width: rect.width, height: rect.height };
    }
    return { width: 960, height: 540 };
}

function fitMasterView(image = currentMapImage) {
    const { width, height } = getEditorSize();
    // fitViewport ожидает соотношение ширина/высота
    const aspect = width > 0 && height > 0 ? width / height : 16 / 9;
    const sourceWidth = image ? image.naturalWidth || image.width : 1920;
    const sourceHeight = image ? image.naturalHeight || image.height : 1080;

    masterView = fitViewport(sourceWidth, sourceHeight, aspect);

    if (mapView) {
        mapView.setViewport(masterView);
    }
}

// MapView вызывает этот обработчик при изменении размера canvas.
// Сохраняем пропорции навигационной области (игровую камеру не трогаем).
function handleEditorResize({ width, height }) {
    if (!masterView || width <= 0 || height <= 0) return;

    const centerX = masterView.x + masterView.w / 2;
    const centerY = masterView.y + masterView.h / 2;
    const newHeight = masterView.w * (height / width);

    masterView.x = centerX - masterView.w / 2;
    masterView.y = centerY - newHeight / 2;
    masterView.h = newHeight;
}

function getPreviewCamera() {
    return cameraFromScene(previewState.sceneData, currentMapImage);
}

function getCameraScreenRect() {
    if (!masterView) return null;

    const camera = getPreviewCamera();
    const size = getEditorSize();

    return mapRectToScreen(
        { x: camera.x, y: camera.y, w: camera.w, h: camera.h },
        masterView,
        size.width,
        size.height
    );
}

function getTokenScreenRect(token) {
    const grid = getGrid(previewState.sceneData);
    const size = getEditorSize();

    return mapRectToScreen(
        tokenMapRect(token, grid),
        masterView,
        size.width,
        size.height
    );
}

function findTokenAt(point) {
    if (!previewState.sceneData || !masterView) return null;

    // Размеры и позиции токенов-ссылок берутся из resolved-версии
    const resolved = getResolvedPreviewScene();
    const tokens = getTokens(resolved);

    for (let index = tokens.length - 1; index >= 0; index -= 1) {
        const token = tokens[index];
        const rect = getTokenScreenRect(token);
        if (isPointInRect(point.x, point.y, rect)) {
            return token;
        }
    }

    return null;
}

function isOnCameraHandle(point, rect) {
    if (!rect) return false;
    const handleX = rect.x + rect.w;
    const handleY = rect.y + rect.h;
    return (
        Math.abs(point.x - handleX) <= HANDLE_HIT &&
        Math.abs(point.y - handleY) <= HANDLE_HIT
    );
}

function isNearCameraBorder(point, rect) {
    if (!rect) return false;

    const within =
        point.x >= rect.x - BORDER_HIT &&
        point.x <= rect.x + rect.w + BORDER_HIT &&
        point.y >= rect.y - BORDER_HIT &&
        point.y <= rect.y + rect.h + BORDER_HIT;

    if (!within) return false;

    return (
        Math.abs(point.x - rect.x) <= BORDER_HIT ||
        Math.abs(point.x - (rect.x + rect.w)) <= BORDER_HIT ||
        Math.abs(point.y - rect.y) <= BORDER_HIT ||
        Math.abs(point.y - (rect.y + rect.h)) <= BORDER_HIT
    );
}

function pointerPoint(event) {
    const rect = editorCanvas.getBoundingClientRect();
    return {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
    };
}

function updateEditorCursor(point) {
    if (!previewState.sceneData || !masterView) {
        editorCanvas.style.cursor = "default";
        return;
    }

    if (mapTool !== "tokens") {
        editorCanvas.style.cursor = "crosshair";
        return;
    }

    const cameraRect = getCameraScreenRect();

    if (isOnCameraHandle(point, cameraRect)) {
        editorCanvas.style.cursor = "nwse-resize";
    } else if (findTokenAt(point)) {
        editorCanvas.style.cursor = "grab";
    } else if (isNearCameraBorder(point, cameraRect)) {
        editorCanvas.style.cursor = "move";
    } else {
        editorCanvas.style.cursor = "grab";
    }
}

function onEditorPointerDown(event) {
    if (event.button !== 0 || !previewState.sceneData) return;

    // Режим «Атаковать»: клик по другому токену-ссылке выбирает цель
    if (attackTargeting) {
        event.preventDefault();
        const resolvedTarget = findTokenAt(pointerPoint(event));
        const source = attackTargeting;

        if (resolvedTarget) {
            const rawTarget = getRawTokenById(resolvedTarget.id);
            if (
                rawTarget &&
                rawTarget.ref &&
                rawTarget.id !== source.sourceTokenId
            ) {
                cancelAttackTargeting();
                startBattleFromAttack(
                    source.sourceRef,
                    {
                        type: rawTarget.ref.type,
                        id: rawTarget.ref.id,
                    }
                );
                return;
            }
        }

        // Клик мимо цели отменяет прицеливание
        cancelAttackTargeting();
        return;
    }

    activateMapPreview();

    if (!masterView) {
        fitMasterView();
    }

    const point = pointerPoint(event);
    const size = getEditorSize();

    // Запоминаем точку клика для будущего появления указки
    const pointerClickPoint = drawingMapPoint(point);
    if (
        pointerClickPoint &&
        Number.isFinite(pointerClickPoint.x) &&
        Number.isFinite(pointerClickPoint.y)
    ) {
        lastPointerMap = {
            x: pointerClickPoint.x,
            y: pointerClickPoint.y,
        };
    }

    // Alt+клик создаёт пинг при любом инструменте
    if (event.altKey) {
        createPing(point);
        event.preventDefault();
        return;
    }

    if (mapTool === "ping") {
        if (pingMode === "cursor") {
            pulseCursorPointer(point);
        } else {
            createPing(point);
        }
        event.preventDefault();
        return;
    }

    if (mapTool === "draw") {
        startDrawingStroke(point, event);
        return;
    }

    if (mapTool === "walls") {
        startWallDrag(point, event);
        return;
    }

    if (mapTool === "erase") {
        startEraseDrag(point, event);
        return;
    }

    if (mapTool === "fog") {
        startFogDrag(point, event);
        return;
    }

    const cameraRect = getCameraScreenRect();

    if (isOnCameraHandle(point, cameraRect)) {
        dragState = {
            type: "camera-resize",
            pointerId: event.pointerId,
            startCamera: getPreviewCamera(),
        };
        editorCanvas.style.cursor = "nwse-resize";
    } else {
        const token = findTokenAt(point);

        if (token) {
            selectToken(token.id);
            dragState = {
                type: "token",
                pointerId: event.pointerId,
                tokenId: token.id,
            };
            editorCanvas.style.cursor = "grabbing";
        } else if (isNearCameraBorder(point, cameraRect)) {
            dragState = {
                type: "camera",
                pointerId: event.pointerId,
                startCamera: getPreviewCamera(),
                startMap: screenToMap(
                    point.x,
                    point.y,
                    masterView,
                    size.width,
                    size.height
                ),
            };
            editorCanvas.style.cursor = "move";
        } else {
            selectToken(null);
            dragState = {
                type: "view",
                pointerId: event.pointerId,
                startScreen: point,
                startView: { ...masterView },
            };
            editorCanvas.style.cursor = "grabbing";
        }
    }

    try {
        editorCanvas.setPointerCapture(event.pointerId);
    } catch {
        // Старые браузеры могут не поддерживать pointer capture
    }

    event.preventDefault();
}

function onEditorPointerMove(event) {
    if (!previewState.sceneData) return;

    if (attackTargeting) {
        editorCanvas.style.cursor = "crosshair";
        return;
    }

    const point = pointerPoint(event);

    if (!dragState) {
        updateEditorCursor(point);
        updateCursorPointer(point);
        return;
    }

    if (event.pointerId !== dragState.pointerId || !masterView) return;

    if (dragState.type === "wall") {
        updateWallDrag(point);
        return;
    }

    if (dragState.type === "erase") {
        eraseAtPoint(point);
        return;
    }

    if (dragState.type === "fog") {
        updateFogDrag(point);
        return;
    }

    if (dragState.type === "drawing") {
        updateDrawingStroke(point);
        return;
    }

    const size = getEditorSize();

    if (dragState.type === "view") {
        const dx = point.x - dragState.startScreen.x;
        const dy = point.y - dragState.startScreen.y;
        const scaleX = size.width / dragState.startView.w;
        const scaleY = size.height / dragState.startView.h;

        masterView.x = dragState.startView.x - dx / scaleX;
        masterView.y = dragState.startView.y - dy / scaleY;
        mapView.setViewport(masterView);
        return;
    }

    const mapPoint = screenToMap(
        point.x,
        point.y,
        masterView,
        size.width,
        size.height
    );

    if (dragState.type === "token") {
        const scene = previewState.sceneData;
        const grid = getGrid(scene);
        const cell = mapToCell(mapPoint.x, mapPoint.y, grid);
        const position = event.shiftKey
            ? { x: cell.x, y: cell.y }
            : snapToCellCenter(cell.x, cell.y);

        const token = getTokens(scene).find(
            (item) => item.id === dragState.tokenId
        );
        if (!token) return;
        if (token.x === position.x && token.y === position.y) return;

        const nextScene = structuredClone(scene);
        const nextToken = getTokens(nextScene).find(
            (item) => item.id === dragState.tokenId
        );
        if (!nextToken) return;

        nextToken.x = position.x;
        nextToken.y = position.y;
        commitSceneData(nextScene, {
            liveEdit: {
                type: "token",
                tokenId: dragState.tokenId,
            },
        });
        return;
    }

    if (dragState.type === "camera") {
        // Камеру можно свободно двигать по карте (и за её края)
        const camera = {
            ...dragState.startCamera,
            x:
                dragState.startCamera.x +
                (mapPoint.x - dragState.startMap.x),
            y:
                dragState.startCamera.y +
                (mapPoint.y - dragState.startMap.y),
        };

        const currentCamera = getPreviewCamera();
        if (
            currentCamera.x === camera.x &&
            currentCamera.y === camera.y
        ) {
            return;
        }

        const nextScene = structuredClone(previewState.sceneData);
        nextScene.camera = camera;
        commitSceneData(nextScene, {
            liveEdit: { type: "camera" },
        });
        return;
    }

    if (dragState.type === "camera-resize") {
        const camera = resizeCameraKeepingAspect(
            dragState.startCamera,
            mapPoint,
            CAMERA_MIN_WIDTH
        );

        const nextScene = structuredClone(previewState.sceneData);
        nextScene.camera = camera;
        commitSceneData(nextScene, {
            liveEdit: { type: "camera" },
        });
    }
}

function endEditorDrag(event) {
    if (!dragState) return;

    if (event.pointerId !== dragState.pointerId) return;

    if (dragState.type === "fog") {
        finishFogDrag();
    } else if (dragState.type === "drawing") {
        finishDrawingStroke();
    } else {
        finishWallEditorDrag();
    }

    try {
        editorCanvas.releasePointerCapture(event.pointerId);
    } catch {
        // Игнорируем, если захват уже снят
    }

    dragState = null;
    updateEditorCursor(pointerPoint(event));
}

function onEditorWheel(event) {
    if (!previewState.sceneData || !masterView) return;

    event.preventDefault();

    const point = pointerPoint(event);
    const size = getEditorSize();
    if (size.width <= 0 || size.height <= 0) return;

    const focus = screenToMap(
        point.x,
        point.y,
        masterView,
        size.width,
        size.height
    );

    // Колесо вверх приближает (deltaY < 0)
    const factor = event.deltaY > 0 ? 1.15 : 1 / 1.15;
    const imageWidth = currentMapImage
        ? currentMapImage.naturalWidth || currentMapImage.width
        : 0;
    const maxWidth = imageWidth > 0 ? imageWidth * 4 : 20000;
    const newWidth = Math.min(
        Math.max(masterView.w * factor, MIN_MASTER_VIEW_WIDTH),
        maxWidth
    );

    if (newWidth === masterView.w) return;

    const newHeight = newWidth * (size.height / size.width);

    masterView = {
        x: focus.x - (point.x / size.width) * newWidth,
        y: focus.y - (point.y / size.height) * newHeight,
        w: newWidth,
        h: newHeight,
    };

    mapView.setViewport(masterView);
}

// MapView хранит ссылку на masterView, поэтому при ресайзе canvas
// достаточно изменить объект — перерисовка произойдёт сама.
function syncEditor() {
    if (!mapView) return;

    mapView.setScene(
        getResolvedPreviewScene(),
        previewState.campaign
    );
    mapView.setViewport(masterView);
    mapView.setSelectedTokenId(
        mapTool === "tokens" ? selectedTokenId : null
    );
    mapView.setDrawings(previewState.drawings || []);
    mapView.setPings(previewState.pings || []);
}

// ---------------------------------------------------------------------------
// Вкладки колоды: только переключают содержимое, состояние не меняют
// ---------------------------------------------------------------------------

function setupDeckTabs() {
    for (const button of tabButtons) {
        button.addEventListener("click", () => {
            const tab = button.dataset.tab;

            for (const item of tabButtons) {
                const active = item === button;
                item.classList.toggle("active", active);
                item.setAttribute("aria-selected", String(active));
            }

            for (const panel of tabPanels) {
                panel.hidden = panel.dataset.panel !== tab;
            }
        });
    }
}

// ---------------------------------------------------------------------------
// События редактора
// ---------------------------------------------------------------------------

function setupEditorEvents() {
    editorCanvas.addEventListener("pointerdown", onEditorPointerDown);
    editorCanvas.addEventListener("pointermove", onEditorPointerMove);
    editorCanvas.addEventListener("pointerup", endEditorDrag);
    editorCanvas.addEventListener("pointercancel", endEditorDrag);
    editorCanvas.addEventListener("pointerleave", () => {
        if (!dragState) {
            editorCanvas.style.cursor =
                mapTool === "tokens" ? "grab" : "crosshair";
        }
    });
    editorCanvas.addEventListener("wheel", onEditorWheel, { passive: false });
    editorCanvas.addEventListener("contextmenu", onEditorContextMenu);
    editorCanvas.addEventListener("dragover", onEditorDragOver);
    editorCanvas.addEventListener("drop", onEditorDrop);

    // Клик мимо меню токена закрывает его
    document.addEventListener("pointerdown", (event) => {
        if (!tokenMenuEl || tokenMenuEl.hidden) return;
        if (tokenMenuEl.contains(event.target)) return;
        closeTokenMenu();
    });

    // Esc отменяет прицеливание и закрывает меню токена
    // (карточка и модалка боя закрываются своими обработчиками)
    window.addEventListener("keydown", (event) => {
        if (event.key !== "Escape") return;
        if (attackTargeting) {
            event.preventDefault();
            cancelAttackTargeting();
            return;
        }
        if (!tokenMenuEl || tokenMenuEl.hidden) return;
        closeTokenMenu();
    });

    mapFileSelect.addEventListener("change", () => {
        void onMapFileChange();
    });

    refreshFilesBtn.addEventListener("click", () => {
        void loadFileLists();
    });

    for (const button of stepperButtons) {
        button.addEventListener("click", (event) => {
            const field = button.dataset.gridField;
            const step = Number(button.dataset.step);
            const grid = getGrid(previewState.sceneData);
            const delta = step * (event.shiftKey ? 10 : 1);

            applyGridField(field, grid[field] + delta, {
                syncInputs: true,
            });
        });
    }

    gridSizeInput.addEventListener("input", () => {
        if (gridSizeInput.value.trim() === "") return;
        applyGridField("size", gridSizeInput.value);
    });

    gridOffsetXInput.addEventListener("input", () => {
        if (gridOffsetXInput.value.trim() === "") return;
        applyGridField("offsetX", gridOffsetXInput.value);
    });

    gridOffsetYInput.addEventListener("input", () => {
        if (gridOffsetYInput.value.trim() === "") return;
        applyGridField("offsetY", gridOffsetYInput.value);
    });

    for (const input of [gridSizeInput, gridOffsetXInput, gridOffsetYInput]) {
        input.addEventListener("blur", syncGridInputs);
    }

    addTokenBtn.addEventListener("click", addToken);

    fitViewBtn.addEventListener("click", () => {
        fitMasterView();
    });

    cameraWholeMapBtn.addEventListener("click", showWholeMapCamera);

    newNpcBtn.addEventListener("click", () => openNpcForm());
    npcForm.addEventListener("submit", saveNpc);
    npcCancelBtn.addEventListener("click", closeNpcForm);

    dialogueCaptionInput.addEventListener("input", updateDialogueCaption);

    // Кнопка «говорит» работает на удержание (удобно для тачпада)
    dialogueTalkBtn.addEventListener("pointerdown", (event) => {
        if (!previewState.dialogue) return;
        event.preventDefault();

        try {
            dialogueTalkBtn.setPointerCapture(event.pointerId);
        } catch {
            // Некоторые браузеры могут не поддержать pointer capture
        }

        setDialogueTalking(true);
    });

    for (const type of [
        "pointerup",
        "pointercancel",
        "pointerleave",
        "lostpointercapture",
    ]) {
        dialogueTalkBtn.addEventListener(type, () => {
            setDialogueTalking(false);
        });
    }

    // Бой: переключение стола в режим боя
    if (toBattleBtn) {
        toBattleBtn.addEventListener("click", enterBattleOnAir);
    }

    // Музыка
    sceneMusicSelect.addEventListener("change", () => {
        if (!previewState.sceneData) return;

        const nextScene = structuredClone(previewState.sceneData);
        nextScene.music = sceneMusicSelect.value || null;
        commitSceneData(nextScene);
    });

    musicRefreshBtn.addEventListener("click", () => {
        void loadFileLists();
    });

    musicPauseBtn.addEventListener("click", toggleMusicPause);
    musicStopBtn.addEventListener("click", stopMusic);

    musicVolumeInput.addEventListener("input", () => {
        changeMusicVolume(musicVolumeInput.value);
    });

    musicSinkSelect.addEventListener("change", () => {
        changeMusicSink(musicSinkSelect.value);
    });

    musicUnlockBtn.addEventListener("click", () => {
        masterMusicPlayer.unlock();
    });

    // Инструменты карты
    for (const button of mapToolButtons) {
        button.setAttribute(
            "aria-pressed",
            String(button.dataset.mapTool === mapTool)
        );
        button.addEventListener("click", () => {
            setMapTool(button.dataset.mapTool);
        });
    }

    sceneShowWallsInput.addEventListener("change", () => {
        const scene = previewState.sceneData;
        if (!scene) return;

        const nextScene = structuredClone(scene);
        nextScene.showWalls = sceneShowWallsInput.checked;
        commitSceneData(nextScene);
    });

    gridDiagonalsSelect.addEventListener("change", () => {
        const scene = previewState.sceneData;
        if (!scene) return;

        const rawGrid =
            scene.grid && typeof scene.grid === "object"
                ? scene.grid
                : {};
        const nextScene = structuredClone(scene);
        nextScene.grid = {
            ...rawGrid,
            ...getGrid(scene),
            diagonals:
                gridDiagonalsSelect.value === "alternate"
                    ? "alternate"
                    : "simple",
        };
        commitSceneData(nextScene);
    });

    tokenRangeBtn.addEventListener("click", toggleSelectedTokenRange);

    // Туман войны: режим, форма, кисть и быстрые действия
    for (const button of fogModeButtons) {
        button.addEventListener("click", () => {
            fogMode =
                button.dataset.fogMode === "hide"
                    ? "hide"
                    : "reveal";
            syncFogControls();
        });
    }

    for (const button of fogShapeButtons) {
        button.addEventListener("click", () => {
            fogShape =
                button.dataset.fogShape === "rect"
                    ? "rect"
                    : "brush";
            syncFogControls();
        });
    }

    for (const button of fogBrushButtons) {
        button.addEventListener("click", () => {
            const size = Number(button.dataset.fogBrush);
            fogBrushSize = [1, 2, 3].includes(size) ? size : 1;
            syncFogControls();
        });
    }

    fogEnabledInput.addEventListener("change", () => {
        const fog = getPreviewFog();
        fog.enabled = fogEnabledInput.checked;
        applyFogState(fog);
    });

    fogOpenAllBtn.addEventListener("click", revealFogAll);
    fogHideAllBtn.addEventListener("click", hideFogAll);
    fogAroundBtn.addEventListener(
        "click",
        revealFogAroundSelectedToken
    );

    // Рисование
    for (const button of drawColorButtons) {
        button.addEventListener("click", () => {
            const color = button.dataset.drawColor;
            if (typeof color === "string" && color) {
                drawColor = color;
                syncDrawControls();
            }
        });
    }

    for (const button of drawWidthButtons) {
        button.addEventListener("click", () => {
            const width = Number(button.dataset.drawWidth);
            if (Number.isFinite(width) && width > 0) {
                drawWidth = width;
                syncDrawControls();
            }
        });
    }

    drawTtlEnabledInput.addEventListener("change", () => {
        drawTtlEnabled = drawTtlEnabledInput.checked;
        syncDrawControls();
    });

    drawTtlSecondsInput.addEventListener("input", () => {
        const raw = Number(drawTtlSecondsInput.value);
        if (Number.isFinite(raw)) {
            drawTtlSeconds = Math.min(
                600,
                Math.max(1, Math.round(raw))
            );
        }
    });

    drawTtlSecondsInput.addEventListener("change", () => {
        const raw = Number(drawTtlSecondsInput.value);
        drawTtlSeconds = Number.isFinite(raw)
            ? Math.min(600, Math.max(1, Math.round(raw)))
            : 8;
        drawTtlSecondsInput.value = String(drawTtlSeconds);
        syncDrawControls();
    });

    drawClearBtn.addEventListener("click", clearAllDrawings);

    // Режимы пинга
    for (const button of pingModeButtons) {
        button.addEventListener("click", () => {
            pingMode =
                button.dataset.pingMode === "click"
                    ? "click"
                    : "cursor";
            syncPingControls();
            syncPointerForEditor();
        });
    }

    // Чистим просроченные рисунки и пинги
    window.setInterval(cleanupOverlays, OVERLAY_CLEANUP_MS);

    syncFogControls();
    syncDrawControls();
    syncPingControls();
    syncPointerForEditor();

    // Ctrl+Z — отмена последнего действия активного инструмента
    window.addEventListener("keydown", (event) => {
        if (!(event.ctrlKey || event.metaKey)) return;
        if (event.shiftKey || event.altKey) return;
        if (String(event.key).toLowerCase() !== "z") return;
        if (isTextEntryTarget(event.target)) return;
        if (previewState.mode !== "map") return;
        if (dragState) return;

        if (mapTool === "draw") {
            if (drawingUndoStack.length === 0) return;
            event.preventDefault();
            undoDrawingAction();
            return;
        }

        if (mapTool === "fog") {
            if (fogUndoStack.length === 0) return;
            event.preventDefault();
            undoFogAction();
            return;
        }

        if (wallUndoStack.length === 0) return;

        event.preventDefault();
        undoWallAction();
    });
}

// ---------------------------------------------------------------------------
// Горячие клавиши и прочие обработчики
// ---------------------------------------------------------------------------

function isTextEntryTarget(target) {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target.isContentEditable
    );
}

window.addEventListener("keydown", (event) => {
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    if (isTextEntryTarget(event.target)) return;

    // Пробел — «говорит» в диалоге; preventDefault, чтобы не скроллилось
    if (event.code === "Space") {
        if (previewState.mode === "dialogue" && previewState.dialogue) {
            event.preventDefault();
            if (!event.repeat) {
                setDialogueTalking(true);
            }
        }
        return;
    }

    if (event.repeat) return;

    // M — вернуться из эфирного диалога/боя на карту
    if (
        (String(event.key).toLowerCase() === "m" ||
            event.code === "KeyM") &&
        (programState.mode === "dialogue" ||
            programState.mode === "battle")
    ) {
        event.preventDefault();
        returnToMapLive();
        return;
    }

    // B — вернуть стол в режим боя, если сессия активна
    if (
        (String(event.key).toLowerCase() === "b" ||
            event.code === "KeyB") &&
        isBattleActive()
    ) {
        event.preventDefault();
        enterBattleOnAir();
        return;
    }

    // Enter — вывести предпросмотр на стол
    if (event.key === "Enter") {
        event.preventDefault();
        goLive();
        return;
    }

    const index = HOTKEYS.indexOf(event.key);
    if (index === -1) return;

    event.preventDefault();
    setPreviewMode(MODES[index]);
});

window.addEventListener("keyup", (event) => {
    if (event.code === "Space") {
        setDialogueTalking(false);
    }
});

window.addEventListener("blur", () => {
    setDialogueTalking(false);
});

// При уходе со страницы прячем указку, чтобы она не застыла на столе
window.addEventListener("pagehide", () => {
    const pointer = normalizePointerState(previewState.pointer);
    if (!pointer.visible) return;
    if (!isPointerSceneLive()) return;

    programState = {
        ...programState,
        pointer: { ...pointer, visible: false },
    };
    programTakenOver = true;
    socket.sendState(programState);
});

for (const button of buttons) {
    button.addEventListener("click", () => setPreviewMode(button.dataset.mode));
}

goLiveBtn.addEventListener("click", goLive);

if (backToMapBtn) {
    backToMapBtn.addEventListener("click", returnToMapLive);
}

autoLiveToggle.checked = autoLive;
autoLiveToggle.addEventListener("change", () => {
    autoLive = autoLiveToggle.checked;
    localStorage.setItem(STORAGE_AUTO_LIVE, autoLive ? "1" : "0");
});

previewFrame.addEventListener("load", postPreviewToCue);

campaignSelect.addEventListener("change", () => {
    const campaignId = campaignSelect.value;
    if (!campaignId || campaignId === currentCampaignId) return;
    selectCampaign(campaignId);
});

newCampaignBtn.addEventListener("click", createCampaign);
newSceneBtn.addEventListener("click", createScene);

// ---------------------------------------------------------------------------
// Инициализация
// ---------------------------------------------------------------------------

async function init() {
    renderSceneList();
    updateCampaignControls();
    renderPreviewUi();
    updateProgramLabel();
    setConnectionStatus(false);

    try {
        await refreshCampaignList();
    } catch (error) {
        console.error("Не удалось загрузить список кампаний:", error);
        postPreviewToCue();
        return;
    }

    if (campaigns.length > 0) {
        // Восстанавливаем кампанию и сцену предпросмотра из localStorage.
        // В эфир при загрузке ничего не отправляем.
        const savedCampaignId = localStorage.getItem(STORAGE_CAMPAIGN);
        const savedSceneId = localStorage.getItem(STORAGE_SCENE);
        const selected =
            campaigns.find((campaign) => campaign.id === savedCampaignId) ||
            campaigns[0];
        const sceneToOpen =
            selected.id === savedCampaignId ? savedSceneId : null;

        await selectCampaign(selected.id, sceneToOpen, { auto: false });
    }

    postPreviewToCue();
}

setupDeckTabs();
setupEditorEvents();
initWikiDeck();
initBattle({
    getSceneId: () => previewState.scene,
    onBattleChanged: handleBattleChanged,
    onParticipantsAdded: handleBattleParticipantsAdded,
    onBattleEnded: handleBattleEnded,
    onBattleMusicChanged: handleBattleMusicChanged,
});
initActorsDeck({
    onActorsChanged: handleActorsChanged,
    onAddActorToken: addActorTokenFromUI,
    onStartDialogue: startActorDialogueFromUI,
    onAddActorToBattle: (payload) => {
        void addActorToBattle(payload);
    },
});
fitMasterView(null);
highlightActiveMode();
renderPreviewUi();
updateBattleIndicator();
applyProgramMusicState();
setConnectionStatus(false);
init();
