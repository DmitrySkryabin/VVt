// Окно мастера: предпросмотр-редактор карты, эфир («На столе»),
// кампании и сцены.

import { GameSocket } from "./common.js";
import {
    MusicPlayer,
    normalizeMusicState,
} from "./music.js";
import {
    normalizeWalls,
    removeWallEdge,
} from "./movement.js";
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
    music: createDefaultMusicState(),
};

// Пользователь уже выводил что-то на стол в этой сессии.
// Нужно, чтобы после переподключения отправить актуальный programState,
// но не затирать состояние сервера при простой перезагрузке страницы.
let programTakenOver = false;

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

// Бои
let encounters = []; // [{ id, name }]
let currentEncounterId = null;
let isQuickBattle = false;
let currentEncounterRaw = null;
let battleSaveTimer = null;
let battlePendingRevision = 0;
let battleSavedRevision = 0;
let battleSaveChain = Promise.resolve();

// Идентичность выбранного боя для "тот же бой в эфире".
// Для быстрого боя id == null, поэтому сравниваем токен выбора.
let battleSelectionToken = 0;
let programBattleToken = null;

// Пока мастер не получил серверное состояние, команды музыки
// не отправляем, чтобы не затереть mode/scene дефолтами
let programStateLoaded = false;
let pendingMusicState = null;

// Перетаскивание на canvas
let dragState = null;

// Инструмент карты: tokens | walls | erase
let mapTool = "tokens";

// История действий редактора стен (храним массивы стен до действия)
const wallUndoStack = [];
const WALL_UNDO_LIMIT = 50;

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

// Вкладка «Бои»
const battleListEl = document.getElementById("battle-list");
const newBattleBtn = document.getElementById("new-battle-btn");
const quickBattleBtn = document.getElementById("quick-battle-btn");

// Редактор боя
const battleEditorEl = document.getElementById("battle-editor");
const battleEditorName = document.getElementById("battle-editor-name");
const battleSaveAsBtn = document.getElementById("battle-save-as-btn");
const battleAddOpenBtn = document.getElementById("battle-add-open-btn");
const enemiesHpToggle = document.getElementById("enemies-hp-toggle");
const enemiesAcToggle = document.getElementById("enemies-ac-toggle");
const battleSaveIndicator = document.getElementById(
    "battle-save-indicator"
);
const battleHeroesList = document.getElementById("battle-heroes-list");
const battleEnemiesList = document.getElementById("battle-enemies-list");
const battleAddForm = document.getElementById("battle-add-form");
const battleAddImage = document.getElementById("battle-add-image");
const battleAddName = document.getElementById("battle-add-name");
const battleAddSide = document.getElementById("battle-add-side");
const battleAddHp = document.getElementById("battle-add-hp");
const battleAddAc = document.getElementById("battle-add-ac");
const battleAddCountField = document.getElementById(
    "battle-add-count-field"
);
const battleAddCount = document.getElementById("battle-add-count");
const battleAddCancel = document.getElementById("battle-add-cancel");
const battleAddError = document.getElementById("battle-add-error");
const battleMusicSelect = document.getElementById("battle-music-select");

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

        programState = normalizeState(message.state);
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
    if (previewState.mode === "battle" && previewState.battle) {
        track = previewState.battle.music || null;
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

function renderBattleMusicSelect() {
    const battle = previewState.battle;
    const current =
        battle && typeof battle.music === "string"
            ? battle.music
            : "";

    fillMusicSelect(battleMusicSelect, current);
    battleMusicSelect.disabled = !battle;
}

function renderMusicUi() {
    renderMusicTab();
    renderSceneMusicSelect();
    renderBattleMusicSelect();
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

// Отправляем состояние предпросмотра в cue-iframe через postMessage.
// На сервер предпросмотр не уходит.
function postPreviewToCue() {
    const cueWindow = previewFrame.contentWindow;
    if (!cueWindow) return;

    cueWindow.postMessage(
        { type: "preview-state", state: previewState },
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
        mapView.setScene(nextScene, previewState.campaign);
        mapView.setSelectedTokenId(
            mapTool === "tokens" ? selectedTokenId : null
        );
    }

    if (refreshTokens) renderTokenList();
    if (refreshFiles) renderFileSelects();

    syncGridInputs();
    postPreviewToCue();

    if (liveEdit) {
        pushLiveSceneEdit(liveEdit, nextScene);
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
        // Новый токен появится в эфире только после «На стол»
        if (!programToken) return;

        programToken.showRange = Boolean(edit.showRange);
        // Настройка относится к выбранному токену — игроки
        // сразу показывают (или скрывают) его радиус
        nextFocus = edit.tokenId;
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

// Копируем предпросмотр в эфир и отправляем на сервер.
function goLive() {
    const nextState = structuredClone(previewState);

    // При выводе на стол речь всегда выключена
    if (nextState.dialogue) {
        nextState.dialogue.talking = false;
    }

    // Музыка — отдельный канал: привязки сцены/боя применяются здесь,
    // а без привязки текущая музыка не меняется
    nextState.music = musicForGoLive();

    programState = nextState;
    programBattleToken = nextState.battle
        ? battleSelectionToken
        : null;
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
        dragState = null;
    }

    if (!showMapEditor && mapView) {
        mapView.setWallPreview(null);
    }

    if (!showBattleEditor) {
        closeBattleAddForm();
    }

    if (showMapEditor && mapView) {
        mapView.setViewport(masterView);
        mapView.requestRender();
    }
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
    renderBattleList();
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

function encountersUrl(campaignId) {
    return `${campaignUrl(campaignId)}/encounters`;
}

function encounterUrl(campaignId, encounterId) {
    return `${encountersUrl(campaignId)}/${encodeURIComponent(
        encounterId
    )}`;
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
    newBattleBtn.disabled = !hasCampaign;
    quickBattleBtn.disabled = !hasCampaign;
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
        refreshBattleAddFormFiles();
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
    refreshBattleAddFormFiles();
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
        camera,
    };
}

async function selectCampaign(campaignId, sceneToOpen = null, options = {}) {
    await flushPendingSave();
    await flushPendingBattleSave();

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

    currentMapImage = null;
    selectedTokenId = null;
    mapFiles = [];
    tokenFiles = [];
    npcFiles = [];
    musicFiles = [];
    encounters = [];
    currentEncounterId = null;
    isQuickBattle = false;
    currentEncounterRaw = null;
    battleSelectionToken += 1;
    dragState = null;
    closeNpcForm();
    closeBattleAddForm();
    resetBattleSaveState("none");
    resetWallEditorState();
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
        },
        { auto: false }
    );

    currentScenes = [];
    renderSceneList();
    renderNpcList();
    renderBattleList();
    updateCampaignControls();

    await Promise.all([loadFileLists(), loadEncounterList()]);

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
    resetWallEditorState();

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
    fitMasterView(image);

    const sceneData = buildSceneData(raw, image);

    updatePreview(
        {
            ...previewState,
            campaign: currentCampaignId,
            scene: sceneId,
            sceneData,
            focusTokenId: null,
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
// Бои: файлы, состояние и автосохранение
// ---------------------------------------------------------------------------

function setBattleSaveStatus(status) {
    const labels = {
        saved: "сохранено",
        saving: "сохраняется",
        error: "ошибка сохранения",
        quick: "не сохранено",
        none: "нет боя",
    };

    battleSaveIndicator.textContent = labels[status] || labels.none;
    battleSaveIndicator.className = "battle-save-indicator";

    if (status === "saving") {
        battleSaveIndicator.classList.add("saving");
    } else if (status === "error") {
        battleSaveIndicator.classList.add("error");
    } else if (status === "quick") {
        battleSaveIndicator.classList.add("quick");
    }
}

function resetBattleSaveState(status = "none") {
    if (battleSaveTimer !== null) {
        clearTimeout(battleSaveTimer);
        battleSaveTimer = null;
    }

    battlePendingRevision = 0;
    battleSavedRevision = 0;
    setBattleSaveStatus(status);
}

function battleOnAirSame() {
    if (
        programState.mode !== "battle" ||
        !programState.battle ||
        !previewState.battle
    ) {
        return false;
    }

    const programId = programState.battle.id ?? null;
    const previewId = previewState.battle.id ?? null;

    if (previewId !== null && programId === previewId) {
        return true;
    }

    // Для быстрого боя id нет — совпадением считается только то,
    // что бой не менялся с последнего «На стол»
    if (previewId === null && programId === null) {
        return battleSelectionToken === programBattleToken;
    }

    return false;
}

// Живые изменения HP / видимости / «мёртв».
// Добавляем/убираем только поля у уже существующих на столе участников.
function pushLiveBattleUpdates(updates) {
    if (!battleOnAirSame() || !Array.isArray(updates) || !updates.length) {
        return;
    }

    const byId = new Map(
        updates.map((update) => [update.id, update.fields])
    );

    const programCombatants = Array.isArray(
        programState.battle.combatants
    )
        ? programState.battle.combatants
        : [];

    let changed = false;

    const nextCombatants = programCombatants.map((combatant) => {
        if (!combatant || !byId.has(combatant.id)) {
            return combatant;
        }
        changed = true;
        return {
            ...combatant,
            ...byId.get(combatant.id),
        };
    });

    if (!changed) return;

    programState = {
        ...programState,
        battle: {
            ...programState.battle,
            combatants: nextCombatants,
        },
    };
    programTakenOver = true;
    socket.sendState(programState);
}

function buildEncounterPayload() {
    const battle = previewState.battle;
    const base =
        currentEncounterRaw && typeof currentEncounterRaw === "object"
            ? currentEncounterRaw
            : {};

    return {
        ...base,
        version: base.version ?? 1,
        name: battle ? battle.name : base.name || "",
        combatants: battle
            ? structuredClone(battle.combatants || [])
            : [],
        music:
            battle && typeof battle.music === "string" && battle.music
                ? battle.music
                : null,
    };
}

function markBattleChanged() {
    if (!previewState.battle) return;

    if (isQuickBattle || !currentEncounterId) {
        setBattleSaveStatus("quick");
        return;
    }

    battlePendingRevision += 1;
    setBattleSaveStatus("saving");

    if (battleSaveTimer !== null) {
        clearTimeout(battleSaveTimer);
    }
    battleSaveTimer = setTimeout(() => {
        battleSaveTimer = null;
        enqueueBattleSave();
    }, SAVE_DELAY_MS);
}

function enqueueBattleSave() {
    const campaignId = currentCampaignId;
    const encounterId = currentEncounterId;

    if (
        !campaignId ||
        !encounterId ||
        isQuickBattle ||
        !previewState.battle
    ) {
        return battleSaveChain;
    }

    const revision = battlePendingRevision;
    const payload = buildEncounterPayload();

    battleSaveChain = battleSaveChain.then(async () => {
        try {
            await fetchJson(
                encounterUrl(campaignId, encounterId),
                {
                    method: "PUT",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(payload),
                }
            );

            battleSavedRevision = Math.max(
                battleSavedRevision,
                revision
            );
            if (battleSavedRevision >= battlePendingRevision) {
                setBattleSaveStatus("saved");
            }
        } catch (error) {
            console.error("Не удалось сохранить бой:", error);
            setBattleSaveStatus("error");
        }
    });

    return battleSaveChain;
}

async function flushPendingBattleSave() {
    if (battleSaveTimer !== null) {
        clearTimeout(battleSaveTimer);
        battleSaveTimer = null;
        enqueueBattleSave();
    }
    await battleSaveChain;
}

async function loadEncounterList() {
    if (!currentCampaignId) {
        encounters = [];
        renderBattleList();
        return;
    }

    const campaignId = currentCampaignId;

    try {
        const data = await fetchJson(encountersUrl(campaignId));
        if (currentCampaignId !== campaignId) return;
        encounters = Array.isArray(data) ? data : [];
    } catch (error) {
        console.error("Не удалось загрузить список боёв:", error);
        if (currentCampaignId === campaignId) {
            encounters = [];
        }
    }

    renderBattleList();
}

function renderBattleList() {
    battleListEl.innerHTML = "";

    if (!currentCampaignId) {
        const empty = document.createElement("div");
        empty.className = "battle-empty";
        empty.textContent = "кампания не выбрана";
        battleListEl.appendChild(empty);
        return;
    }

    if (encounters.length === 0) {
        const empty = document.createElement("div");
        empty.className = "battle-empty";
        empty.textContent = "боёв пока нет";
        battleListEl.appendChild(empty);
        return;
    }

    for (const encounter of encounters) {
        const row = document.createElement("div");
        row.className = "battle-row";
        if (encounter.id === currentEncounterId) {
            row.classList.add("active");
        }

        const selectButton = document.createElement("button");
        selectButton.type = "button";
        selectButton.className = "battle-select";
        selectButton.textContent = encounter.name || encounter.id;
        selectButton.title = encounter.name || encounter.id;
        selectButton.addEventListener("click", () => {
            void loadBattleEncounter(encounter.id);
        });
        row.appendChild(selectButton);

        const deleteButton = document.createElement("button");
        deleteButton.type = "button";
        deleteButton.className = "token-action";
        deleteButton.textContent = "удалить";
        deleteButton.addEventListener("click", () => {
            void deleteBattleEncounter(encounter);
        });
        row.appendChild(deleteButton);

        battleListEl.appendChild(row);
    }
}

function normalizeBattle(raw) {
    return {
        id:
            raw && typeof raw.id === "string" && raw.id
                ? raw.id
                : null,
        name: raw && typeof raw.name === "string" ? raw.name : "",
        combatants:
            raw && Array.isArray(raw.combatants)
                ? structuredClone(raw.combatants)
                : [],
        music:
            raw && typeof raw.music === "string" && raw.music
                ? raw.music
                : null,
    };
}

async function loadBattleEncounter(encounterId) {
    if (!currentCampaignId) return;

    await flushPendingBattleSave();

    let raw;
    try {
        raw = await fetchJson(
            encounterUrl(currentCampaignId, encounterId)
        );
    } catch (error) {
        console.error("Не удалось открыть бой:", error);
        alert(`Не удалось открыть бой: ${error.message}`);
        return;
    }

    currentEncounterId = encounterId;
    isQuickBattle = false;
    currentEncounterRaw = structuredClone(raw);
    battleSelectionToken += 1;

    const battle = normalizeBattle(raw);
    battle.id = encounterId;
    if (!battle.name) {
        battle.name = encounterId;
    }

    closeBattleAddForm();
    resetBattleSaveState("saved");

    updatePreview(
        {
            ...previewState,
            mode: "battle",
            battle,
        },
        { auto: true }
    );

    renderBattleList();
}

async function startQuickBattle() {
    if (!currentCampaignId) return;

    await flushPendingBattleSave();

    currentEncounterId = null;
    isQuickBattle = true;
    currentEncounterRaw = {
        version: 1,
        name: "Быстрый бой",
        combatants: [],
        music: null,
    };
    battleSelectionToken += 1;

    const battle = {
        id: null,
        name: "Быстрый бой",
        combatants: [],
        music: null,
    };

    closeBattleAddForm();
    resetBattleSaveState("quick");

    updatePreview(
        {
            ...previewState,
            mode: "battle",
            battle,
        },
        { auto: true }
    );

    renderBattleList();
}

async function createBattleEncounter() {
    if (!currentCampaignId) return;

    const name = prompt("Название боя");
    if (name === null) return;

    const trimmed = name.trim();
    if (!trimmed) return;

    try {
        await flushPendingBattleSave();

        const created = await postJson(
            encountersUrl(currentCampaignId),
            { name: trimmed }
        );

        await loadEncounterList();
        await loadBattleEncounter(created.id);
    } catch (error) {
        console.error("Не удалось создать бой:", error);
        alert(`Не удалось создать бой: ${error.message}`);
    }
}

async function deleteBattleEncounter(encounter) {
    if (!currentCampaignId || !encounter || !encounter.id) return;

    if (!confirm(`Удалить бой «${encounter.name || encounter.id}»?`)) {
        return;
    }

    try {
        if (currentEncounterId === encounter.id) {
            await flushPendingBattleSave();
        }

        await fetchJson(
            encounterUrl(currentCampaignId, encounter.id),
            { method: "DELETE" }
        );

        if (currentEncounterId === encounter.id) {
            currentEncounterId = null;
            isQuickBattle = false;
            currentEncounterRaw = null;
            battleSelectionToken += 1;

            previewState = { ...previewState, battle: null };
            postPreviewToCue();
            closeBattleAddForm();
            resetBattleSaveState("none");
            renderBattleEditor();
        }

        await loadEncounterList();
    } catch (error) {
        console.error("Не удалось удалить бой:", error);
        alert(`Не удалось удалить бой: ${error.message}`);
    }
}

async function saveQuickBattleAs() {
    if (
        !currentCampaignId ||
        !isQuickBattle ||
        !previewState.battle
    ) {
        return;
    }

    const name = prompt(
        "Название боя",
        previewState.battle.name || "Бой"
    );
    if (name === null) return;

    const trimmed = name.trim();
    if (!trimmed) return;

    const campaignId = currentCampaignId;
    let createdId = null;

    try {
        const created = await postJson(encountersUrl(campaignId), {
            name: trimmed,
        });
        createdId = created.id;

        const payload = {
            version: 1,
            name: trimmed,
            combatants: structuredClone(
                previewState.battle.combatants || []
            ),
            music:
                typeof previewState.battle.music === "string"
                    ? previewState.battle.music
                    : null,
        };

        await fetchJson(encounterUrl(campaignId, createdId), {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
        });

        currentEncounterId = createdId;
        isQuickBattle = false;
        currentEncounterRaw = structuredClone(payload);
        battleSelectionToken += 1;

        previewState = {
            ...previewState,
            battle: {
                ...previewState.battle,
                id: createdId,
                name: trimmed,
                music: payload.music,
            },
        };
        postPreviewToCue();

        resetBattleSaveState("saved");
        renderBattleEditor();
        await loadEncounterList();
    } catch (error) {
        console.error("Не удалось сохранить быстрый бой:", error);

        if (createdId) {
            try {
                await fetchJson(
                    encounterUrl(campaignId, createdId),
                    { method: "DELETE" }
                );
            } catch {
                // Не удалось убрать пустой файл — не мешаем пользователю
            }
        }

        alert(`Не удалось сохранить бой: ${error.message}`);
    }
}

// ---------------------------------------------------------------------------
// Редактор боя
// ---------------------------------------------------------------------------

function renderBattleEditor() {
    const battle = previewState.battle;
    const combatants =
        battle && Array.isArray(battle.combatants)
            ? battle.combatants
            : [];

    battleEditorName.textContent = battle
        ? battle.name || "бой"
        : "нет боя";

    battleAddOpenBtn.disabled = !battle;
    battleSaveAsBtn.hidden = !(battle && isQuickBattle);

    renderBattleMusicSelect();

    const heroes = combatants.filter(
        (combatant) =>
            combatant && combatant.side !== "enemies"
    );
    const enemies = combatants.filter(
        (combatant) =>
            combatant && combatant.side === "enemies"
    );

    const allHpShown =
        enemies.length > 0 &&
        enemies.every((combatant) => Boolean(combatant.showHp));
    const allAcShown =
        enemies.length > 0 &&
        enemies.every((combatant) => Boolean(combatant.showAc));

    enemiesHpToggle.disabled = enemies.length === 0;
    enemiesAcToggle.disabled = enemies.length === 0;

    enemiesHpToggle.textContent = allHpShown
        ? "скрыть HP врагам"
        : "показать HP врагам";
    enemiesAcToggle.textContent = allAcShown
        ? "скрыть AC врагам"
        : "показать AC врагам";

    battleHeroesList.innerHTML = "";
    battleEnemiesList.innerHTML = "";

    if (!battle) {
        setBattleSaveStatus("none");
        closeBattleAddForm();

        const heroesEmpty = document.createElement("div");
        heroesEmpty.className = "battle-editor-empty";
        heroesEmpty.textContent = "нет боя";
        battleHeroesList.appendChild(heroesEmpty);

        const enemiesEmpty = document.createElement("div");
        enemiesEmpty.className = "battle-editor-empty";
        enemiesEmpty.textContent = "нет боя";
        battleEnemiesList.appendChild(enemiesEmpty);
        return;
    }

    if (isQuickBattle) {
        setBattleSaveStatus("quick");
    }

    if (heroes.length === 0) {
        const empty = document.createElement("div");
        empty.className = "battle-editor-empty";
        empty.textContent = "героев нет";
        battleHeroesList.appendChild(empty);
    } else {
        for (const combatant of heroes) {
            battleHeroesList.appendChild(
                createBattleEditorRow(combatant)
            );
        }
    }

    if (enemies.length === 0) {
        const empty = document.createElement("div");
        empty.className = "battle-editor-empty";
        empty.textContent = "врагов нет";
        battleEnemiesList.appendChild(empty);
    } else {
        for (const combatant of enemies) {
            battleEnemiesList.appendChild(
                createBattleEditorRow(combatant)
            );
        }
    }
}

function createBattleEditorRow(combatant) {
    const row = document.createElement("div");
    row.className = "battle-editor-row";

    const top = document.createElement("div");
    top.className = "battle-row-top";

    const imageUrl = assetUrl(currentCampaignId, combatant.image);
    if (imageUrl) {
        const thumb = document.createElement("img");
        thumb.className = "battle-row-thumb";
        thumb.src = imageUrl;
        thumb.alt = "";
        thumb.loading = "lazy";
        top.appendChild(thumb);
    } else {
        const thumb = document.createElement("div");
        thumb.className = "battle-row-thumb";
        top.appendChild(thumb);
    }

    const name = document.createElement("span");
    name.className = "battle-row-name";
    name.textContent = combatant.name || "без имени";
    name.title = combatant.name || "без имени";
    top.appendChild(name);

    const deadButton = document.createElement("button");
    deadButton.type = "button";
    deadButton.className = "token-action battle-row-dead";
    if (combatant.dead) {
        deadButton.classList.add("dead");
    }
    deadButton.textContent = combatant.dead ? "жив" : "мёртв";
    deadButton.title = combatant.dead
        ? "Вернуть в бой"
        : "Считать мёртвым";
    deadButton.addEventListener("click", () => {
        setCombatantField(
            combatant.id,
            "dead",
            !Boolean(combatant.dead)
        );
    });
    top.appendChild(deadButton);

    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "token-action";
    deleteButton.textContent = "×";
    deleteButton.title = "Удалить участника";
    deleteButton.addEventListener("click", () => {
        deleteCombatant(combatant.id);
    });
    top.appendChild(deleteButton);

    row.appendChild(top);

    const hpLine = document.createElement("div");
    hpLine.className = "battle-row-hp";

    for (const [delta, label] of [
        [-5, "−5"],
        [-1, "−1"],
        [1, "+1"],
        [5, "+5"],
    ]) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "battle-hp-change";
        button.textContent = label;
        button.addEventListener("click", () => {
            changeCombatantHp(combatant.id, delta);
        });
        hpLine.appendChild(button);

        if (delta === -1) {
            const hpValue = document.createElement("span");
            hpValue.className = "battle-hp-value";
            hpValue.textContent = `${Number(combatant.hp) || 0}/${
                Number(combatant.hpMax) || 0
            }`;
            hpLine.appendChild(hpValue);
        }
    }

    const deltaInput = document.createElement("input");
    deltaInput.className = "battle-hp-delta";
    deltaInput.type = "number";
    deltaInput.step = "1";
    deltaInput.placeholder = "±N";
    hpLine.appendChild(deltaInput);

    const applyButton = document.createElement("button");
    applyButton.type = "button";
    applyButton.className = "battle-hp-apply";
    applyButton.textContent = "изм.";
    const applyDelta = () => {
        const value = Number(deltaInput.value);
        if (!Number.isFinite(value) || value === 0) return;
        changeCombatantHp(combatant.id, value);
    };
    applyButton.addEventListener("click", applyDelta);
    deltaInput.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        applyDelta();
    });
    hpLine.appendChild(applyButton);

    row.appendChild(hpLine);

    const toggles = document.createElement("div");
    toggles.className = "battle-row-toggles";

    const hpLabel = document.createElement("label");
    const hpCheckbox = document.createElement("input");
    hpCheckbox.type = "checkbox";
    hpCheckbox.checked = Boolean(combatant.showHp);
    hpCheckbox.title = "Показывать HP игрокам";
    hpCheckbox.addEventListener("change", () => {
        setCombatantField(
            combatant.id,
            "showHp",
            hpCheckbox.checked
        );
    });
    hpLabel.append(
        hpCheckbox,
        document.createTextNode("показывать HP")
    );
    toggles.appendChild(hpLabel);

    const acLabel = document.createElement("label");
    const acCheckbox = document.createElement("input");
    acCheckbox.type = "checkbox";
    acCheckbox.checked = Boolean(combatant.showAc);
    acCheckbox.title = "Показывать AC игрокам";
    acCheckbox.addEventListener("change", () => {
        setCombatantField(
            combatant.id,
            "showAc",
            acCheckbox.checked
        );
    });
    acLabel.append(
        acCheckbox,
        document.createTextNode("показывать AC")
    );
    toggles.appendChild(acLabel);

    const acValue = document.createElement("span");
    acValue.className = "battle-row-ac";
    acValue.textContent = `AC ${Number(combatant.ac) || 0}`;
    toggles.appendChild(acValue);

    row.appendChild(toggles);
    return row;
}

function changeCombatantHp(combatantId, delta) {
    const battle = previewState.battle;
    if (!battle || !Array.isArray(battle.combatants)) return;

    const index = battle.combatants.findIndex(
        (combatant) => combatant && combatant.id === combatantId
    );
    if (index === -1) return;

    const combatant = battle.combatants[index];
    const hpMax = Math.max(
        0,
        Math.round(Number(combatant.hpMax) || 0)
    );
    const currentHp = Math.min(
        Math.max(
            Math.round(Number(combatant.hp) || 0),
            0
        ),
        hpMax
    );
    const nextHp = Math.min(
        Math.max(currentHp + Math.round(delta), 0),
        hpMax
    );

    if (nextHp === currentHp) return;

    const nextBattle = structuredClone(battle);
    nextBattle.combatants[index].hp = nextHp;

    updateBattlePreview(nextBattle, {
        liveUpdates: [
            { id: combatantId, fields: { hp: nextHp } },
        ],
    });
}

function setCombatantField(combatantId, field, value) {
    const battle = previewState.battle;
    if (!battle || !Array.isArray(battle.combatants)) return;

    const index = battle.combatants.findIndex(
        (combatant) => combatant && combatant.id === combatantId
    );
    if (index === -1) return;

    const current = battle.combatants[index];
    if (Boolean(current[field]) === Boolean(value)) return;

    const nextBattle = structuredClone(battle);
    nextBattle.combatants[index][field] = Boolean(value);

    updateBattlePreview(nextBattle, {
        liveUpdates: [
            {
                id: combatantId,
                fields: { [field]: Boolean(value) },
            },
        ],
    });
}

function toggleEnemiesField(field) {
    const battle = previewState.battle;
    if (!battle || !Array.isArray(battle.combatants)) return;

    const enemies = battle.combatants.filter(
        (combatant) =>
            combatant && combatant.side === "enemies"
    );
    if (enemies.length === 0) return;

    const target = !enemies.every((combatant) =>
        Boolean(combatant[field])
    );

    const nextBattle = structuredClone(battle);
    const updates = [];

    for (const combatant of nextBattle.combatants) {
        if (!combatant || combatant.side !== "enemies") continue;
        if (Boolean(combatant[field]) === target) continue;

        combatant[field] = target;
        updates.push({
            id: combatant.id,
            fields: { [field]: target },
        });
    }

    if (updates.length === 0) return;

    updateBattlePreview(nextBattle, { liveUpdates: updates });
}

function deleteCombatant(combatantId) {
    const battle = previewState.battle;
    if (!battle || !Array.isArray(battle.combatants)) return;

    const nextBattle = structuredClone(battle);
    const before = nextBattle.combatants.length;
    nextBattle.combatants = nextBattle.combatants.filter(
        (combatant) =>
            !(combatant && combatant.id === combatantId)
    );

    if (nextBattle.combatants.length === before) return;

    // Удаление участника на стол мгновенно не уходит —
    // только после «На стол»
    updateBattlePreview(nextBattle);
}

function updateBattlePreview(nextBattle, { liveUpdates = null } = {}) {
    if (!previewState.battle) return;

    previewState = {
        ...previewState,
        battle: nextBattle,
    };

    postPreviewToCue();

    if (liveUpdates) {
        pushLiveBattleUpdates(liveUpdates);
    }

    renderBattleEditor();
    markBattleChanged();
}

function makeCombatantId(combatants) {
    const used = new Set(
        combatants.map((combatant) => combatant && combatant.id)
    );
    let index = 1;
    while (used.has(`c${index}`)) {
        index += 1;
    }
    return `c${index}`;
}

function refreshBattleAddFormFiles() {
    if (battleAddForm.hidden) return;

    fillNpcSelectOptions(
        battleAddImage,
        battleAddImage.value,
        false
    );
}

function updateBattleAddSide() {
    const isEnemies = battleAddSide.value === "enemies";
    battleAddCountField.hidden = !isEnemies;
    if (!isEnemies) {
        battleAddCount.value = "1";
    }
}

function openBattleAddForm() {
    if (!previewState.battle) return;

    battleAddError.hidden = true;
    battleAddError.textContent = "";

    battleAddName.value = "";
    battleAddSide.value = "heroes";
    battleAddHp.value = "10";
    battleAddAc.value = "10";
    battleAddCount.value = "1";
    updateBattleAddSide();

    fillNpcSelectOptions(
        battleAddImage,
        npcFiles.length > 0 ? npcFiles[0].path : "",
        false
    );

    battleAddForm.hidden = false;
    battleAddName.focus();
}

function closeBattleAddForm() {
    battleAddForm.hidden = true;
    battleAddError.hidden = true;
    battleAddError.textContent = "";
}

function showBattleAddError(message) {
    battleAddError.textContent = message;
    battleAddError.hidden = false;
}

function submitBattleAdd(event) {
    event.preventDefault();

    if (!previewState.battle) return;

    const image = battleAddImage.value;
    if (!image) {
        showBattleAddError("Выберите картинку");
        return;
    }

    const name = battleAddName.value.trim();
    if (!name) {
        showBattleAddError("Введите имя");
        return;
    }

    const side =
        battleAddSide.value === "enemies" ? "enemies" : "heroes";

    const hp = Math.max(0, Math.round(Number(battleAddHp.value) || 0));
    const ac = Math.max(0, Math.round(Number(battleAddAc.value) || 0));

    let count = 1;
    if (side === "enemies") {
        count = Math.round(Number(battleAddCount.value) || 1);
        count = Math.min(Math.max(count, 1), 20);
    }

    const nextBattle = structuredClone(previewState.battle);
    nextBattle.combatants = Array.isArray(nextBattle.combatants)
        ? nextBattle.combatants
        : [];

    for (let index = 0; index < count; index += 1) {
        const combatantId = makeCombatantId(nextBattle.combatants);
        const displayName =
            count > 1 ? `${name} ${index + 1}` : name;

        nextBattle.combatants.push({
            id: combatantId,
            name: displayName,
            side,
            image,
            hp,
            hpMax: hp,
            ac,
            showHp: side === "heroes",
            showAc: side === "heroes",
            dead: false,
        });
    }

    closeBattleAddForm();

    // Добавление участников на стол мгновенно не уходит
    updateBattlePreview(nextBattle);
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

    const tokens = getTokens(scene);
    if (tokens.length === 0) {
        const empty = document.createElement("div");
        empty.className = "token-empty";
        empty.textContent = "токенов нет";
        tokenListEl.appendChild(empty);
        return;
    }

    for (const token of tokens) {
        const row = document.createElement("div");
        row.className = "token-row";
        if (token.id === selectedTokenId) {
            row.classList.add("selected");
        }

        const nameButton = document.createElement("button");
        nameButton.type = "button";
        nameButton.className = "token-name";
        const displayName = token.name || "без имени";
        nameButton.textContent =
            token.visible === false
                ? `${displayName} (скрыт)`
                : displayName;
        nameButton.title = `${Number(token.size) || 1} кл · ${
            Number(token.speed) || 0
        } фт`;
        nameButton.addEventListener("click", () => selectToken(token.id));
        row.appendChild(nameButton);

        const visibilityButton = document.createElement("button");
        visibilityButton.type = "button";
        visibilityButton.className = "token-action";
        visibilityButton.textContent =
            token.visible === false ? "показать игрокам" : "скрыть игрокам";
        visibilityButton.addEventListener("click", () =>
            toggleTokenVisibility(token.id)
        );
        row.appendChild(visibilityButton);

        const deleteButton = document.createElement("button");
        deleteButton.type = "button";
        deleteButton.className = "token-action";
        deleteButton.textContent = "удалить";
        deleteButton.addEventListener("click", () => deleteToken(token.id));
        row.appendChild(deleteButton);

        tokenListEl.appendChild(row);
    }
}

function syncEditorForm() {
    syncGridInputs();
    syncSceneWallControls();
    renderFileSelects();
    renderTokenList();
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
    updateRangeFocus(tokenId);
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
    if (!["tokens", "walls", "erase"].includes(tool)) return;
    if (mapTool === tool) return;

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

function toggleTokenVisibility(tokenId) {
    const scene = previewState.sceneData;
    if (!scene) return;

    activateMapPreview();

    const nextScene = structuredClone(scene);
    const token = getTokens(nextScene).find((item) => item.id === tokenId);
    if (!token) return;

    token.visible = token.visible === false;
    commitSceneData(nextScene, { refreshTokens: true });
}

function deleteToken(tokenId) {
    const scene = previewState.sceneData;
    if (!scene) return;

    activateMapPreview();

    const nextScene = structuredClone(scene);
    nextScene.tokens = getTokens(nextScene).filter(
        (token) => token.id !== tokenId
    );

    if (selectedTokenId === tokenId) {
        selectedTokenId = null;
        // Удаление вступит в силу только после «На стол»:
        // эфирный фокус не трогаем, но в предпросмотре его сбрасываем.
        if (previewState.focusTokenId) {
            previewState = { ...previewState, focusTokenId: null };
            postPreviewToCue();
        }
    }

    commitSceneData(nextScene, { refreshTokens: true });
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

    const nextScene = structuredClone(scene);
    nextScene.tokens = Array.isArray(nextScene.tokens)
        ? nextScene.tokens
        : [];

    const token = {
        id: makeTokenId(nextScene.tokens),
        name,
        image: imagePath,
        x: position.x,
        y: position.y,
        size: Number.isFinite(sizeCells) && sizeCells > 0 ? sizeCells : 1,
        speed: Number.isFinite(speed) && speed >= 0 ? speed : 30,
        visible: true,
    };
    nextScene.tokens.push(token);

    selectedTokenId = token.id;
    commitSceneData(nextScene, { refreshTokens: true });
    updateRangeFocus(token.id);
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

    const tokens = getTokens(previewState.sceneData);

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

    activateMapPreview();

    if (!masterView) {
        fitMasterView();
    }

    const point = pointerPoint(event);
    const size = getEditorSize();

    if (mapTool === "walls") {
        startWallDrag(point, event);
        return;
    }

    if (mapTool === "erase") {
        startEraseDrag(point, event);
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

    const point = pointerPoint(event);

    if (!dragState) {
        updateEditorCursor(point);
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

    finishWallEditorDrag();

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

    mapView.setScene(previewState.sceneData, previewState.campaign);
    mapView.setViewport(masterView);
    mapView.setSelectedTokenId(
        mapTool === "tokens" ? selectedTokenId : null
    );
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

    // Бои
    newBattleBtn.addEventListener("click", () => {
        void createBattleEncounter();
    });
    quickBattleBtn.addEventListener("click", () => {
        void startQuickBattle();
    });

    battleSaveAsBtn.addEventListener("click", () => {
        void saveQuickBattleAs();
    });

    battleAddOpenBtn.addEventListener("click", openBattleAddForm);
    battleAddForm.addEventListener("submit", submitBattleAdd);
    battleAddCancel.addEventListener("click", closeBattleAddForm);
    battleAddSide.addEventListener("change", updateBattleAddSide);

    enemiesHpToggle.addEventListener("click", () => {
        toggleEnemiesField("showHp");
    });
    enemiesAcToggle.addEventListener("click", () => {
        toggleEnemiesField("showAc");
    });

    // Музыка
    sceneMusicSelect.addEventListener("change", () => {
        if (!previewState.sceneData) return;

        const nextScene = structuredClone(previewState.sceneData);
        nextScene.music = sceneMusicSelect.value || null;
        commitSceneData(nextScene);
    });

    battleMusicSelect.addEventListener("change", () => {
        if (!previewState.battle) return;

        const nextBattle = structuredClone(previewState.battle);
        nextBattle.music = battleMusicSelect.value || null;
        updateBattlePreview(nextBattle);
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

    // Ctrl+Z — отмена последнего действия редактора стен
    window.addEventListener("keydown", (event) => {
        if (!(event.ctrlKey || event.metaKey)) return;
        if (event.shiftKey || event.altKey) return;
        if (String(event.key).toLowerCase() !== "z") return;
        if (isTextEntryTarget(event.target)) return;
        if (previewState.mode !== "map") return;
        if (dragState) return;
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

for (const button of buttons) {
    button.addEventListener("click", () => setPreviewMode(button.dataset.mode));
}

goLiveBtn.addEventListener("click", goLive);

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
fitMasterView(null);
highlightActiveMode();
renderPreviewUi();
applyProgramMusicState();
setConnectionStatus(false);
init();
