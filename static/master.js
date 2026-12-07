// Окно мастера: предпросмотр-редактор карты, эфир («На столе»),
// кампании и сцены.

import { GameSocket } from "./common.js";
import {
    MapView,
    assetUrl,
    loadImage,
    getGrid,
    getTokens,
    cameraFromScene,
    fitViewport,
    screenToMap,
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
};

// Эфир — то, что реально на экране игроков.
// На сервер уходит только programState.
let programState = {
    mode: "blank",
    campaign: null,
    scene: null,
    sceneData: null,
    dialogue: null,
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
let editingNpcId = null;

// Перетаскивание на canvas
let dragState = null;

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
    { live = false, refreshTokens = false, refreshFiles = false } = {}
) {
    if (!previewState.sceneData) return;

    previewState = { ...previewState, sceneData: nextScene };

    if (mapView) {
        mapView.setScene(nextScene, previewState.campaign);
        mapView.setSelectedTokenId(selectedTokenId);
    }

    if (refreshTokens) renderTokenList();
    if (refreshFiles) renderFileSelects();

    syncGridInputs();
    postPreviewToCue();

    if (live) {
        pushEditedSceneToProgram();
    }

    markSceneChanged();
}

// Токен или камера изменены — если эта же сцена сейчас на столе,
// игроки видят изменение сразу.
function pushEditedSceneToProgram() {
    if (!isPreviewSceneOnAir()) return;

    programState = {
        ...programState,
        campaign: previewState.campaign,
        scene: previewState.scene,
        sceneData: structuredClone(previewState.sceneData),
    };
    programTakenOver = true;
    updateProgramLabel();
    socket.sendState(programState);
}

// Копируем предпросмотр в эфир и отправляем на сервер.
function goLive() {
    const nextState = structuredClone(previewState);

    // При выводе на стол речь всегда выключена
    if (nextState.dialogue) {
        nextState.dialogue.talking = false;
    }

    programState = nextState;
    programTakenOver = true;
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
    const showEditor = previewState.mode === "map";
    mapEditorEl.hidden = !showEditor;
    previewFrame.hidden = showEditor;

    if (!showEditor && dragState) {
        dragState = null;
    }

    if (showEditor && mapView) {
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
    newSceneBtn.disabled = !currentCampaignId;
    newNpcBtn.disabled = !currentCampaignId;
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
        renderFileSelects();
        refreshNpcFormFiles();
        return;
    }

    const campaignId = currentCampaignId;

    try {
        const [maps, tokens, npcs] = await Promise.all([
            fetchJson(filesUrl(campaignId, "maps")),
            fetchJson(filesUrl(campaignId, "tokens")),
            fetchJson(filesUrl(campaignId, "npc")),
        ]);

        if (currentCampaignId !== campaignId) return;

        mapFiles = Array.isArray(maps) ? maps : [];
        tokenFiles = Array.isArray(tokens) ? tokens : [];
        npcFiles = Array.isArray(npcs) ? npcs : [];
    } catch (error) {
        console.error("Не удалось загрузить список файлов:", error);
        if (currentCampaignId === campaignId) {
            mapFiles = [];
            tokenFiles = [];
            npcFiles = [];
        }
    }

    renderFileSelects();
    refreshNpcFormFiles();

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
    const grid = getGrid(source);
    const tokens = Array.isArray(source.tokens) ? source.tokens : [];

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
        grid,
        tokens,
        camera,
    };
}

async function selectCampaign(campaignId, sceneToOpen = null, options = {}) {
    await flushPendingSave();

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
    dragState = null;
    closeNpcForm();
    fitMasterView(null);

    // Смена кампании сбрасывает сцену и диалог предпросмотра,
    // но не меняет эфир.
    updatePreview(
        {
            ...previewState,
            campaign: campaignId,
            scene: null,
            sceneData: null,
            dialogue: null,
        },
        { auto: false }
    );

    currentScenes = [];
    renderSceneList();
    renderNpcList();
    updateCampaignControls();

    await loadFileLists();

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
    renderFileSelects();
    renderTokenList();
    syncEditorEnabled();
}

function selectToken(tokenId) {
    selectedTokenId = tokenId;
    if (mapView) {
        mapView.setSelectedTokenId(tokenId);
    }
    renderTokenList();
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

    const grid = { ...getGrid(previewState.sceneData) };
    if (field === "size") {
        grid.size = Math.max(1, Math.round(value));
    } else {
        grid[field] = Math.round(value);
    }

    const nextScene = structuredClone(previewState.sceneData);
    nextScene.grid = grid;
    commitSceneData(nextScene);

    if (syncInputs) {
        syncGridInputs();
    }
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
    commitSceneData(nextScene, { live: true });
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
        commitSceneData(nextScene, { live: true });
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
        commitSceneData(nextScene, { live: true });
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
        commitSceneData(nextScene, { live: true });
    }
}

function endEditorDrag(event) {
    if (!dragState) return;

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
    mapView.setSelectedTokenId(selectedTokenId);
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
            editorCanvas.style.cursor = "grab";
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
setConnectionStatus(false);
init();
