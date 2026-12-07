// Экран игроков: принимает состояние сцены и отрисовывает нужный режим.

import { GameSocket } from "./common.js";

// ---------------------------------------------------------------------------
// Настройка страницы
// ---------------------------------------------------------------------------

// ?preview=1 — страница встроена в iframe окна мастера:
// не скрываем курсор, в остальном поведение такое же.
const isPreview = new URLSearchParams(location.search).get("preview") === "1";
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
// Отрисовка режимов.
// Пока это заглушки. Каждая функция получает полное состояние сцены,
// поэтому сюда будет удобно добавлять настоящую отрисовку.
// ---------------------------------------------------------------------------

function renderMap(state) {
    layers.map.innerHTML = '<div class="mode-title">КАРТА</div>';
}

function renderDialogue(state) {
    layers.dialogue.innerHTML = '<div class="mode-title">ДИАЛОГ</div>';
}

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
// Соединение с сервером
// ---------------------------------------------------------------------------

new GameSocket("players", {
    onMessage(message) {
        if (message.type === "state" && message.state) {
            applyState(message.state);
        }
    },
});
