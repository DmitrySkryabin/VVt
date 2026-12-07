// Окно мастера: переключение режимов сцены и передача состояния на сервер.

import { GameSocket } from "./common.js";

// Режимы сцены в порядке горячих клавиш 1–4
const MODES = ["map", "dialogue", "battle", "blank"];
const HOTKEYS = ["1", "2", "3", "4"];

// Текущее состояние сцены. Пока содержит только режим —
// позже сюда добавятся данные карты, диалога и боя.
let state = { mode: "blank" };

const buttons = Array.from(document.querySelectorAll(".mode-btn"));
const connDot = document.getElementById("conn-dot");
const connText = document.getElementById("conn-text");

// ---------------------------------------------------------------------------
// Соединение с сервером
// ---------------------------------------------------------------------------

const socket = new GameSocket("master", {
    onOpen() {
        setConnectionStatus(true);
        // После подключения (в том числе переподключения) отправляем актуальное
        // состояние, чтобы сервер и экран игроков синхронизировались.
        socket.sendState(state);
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
// Режимы сцены
// ---------------------------------------------------------------------------

function highlightActiveMode() {
    for (const button of buttons) {
        const isActive = button.dataset.mode === state.mode;
        button.classList.toggle("active", isActive);
        button.setAttribute("aria-pressed", String(isActive));
    }
}

function setMode(mode) {
    if (!MODES.includes(mode)) return;

    state = { ...state, mode };
    highlightActiveMode();
    socket.sendState(state);
}

for (const button of buttons) {
    button.addEventListener("click", () => setMode(button.dataset.mode));
}

// Горячие клавиши 1–4; не срабатывают, если фокус находится в поле ввода
window.addEventListener("keydown", (event) => {
    if (event.ctrlKey || event.altKey || event.metaKey) return;

    const target = event.target;
    if (target instanceof HTMLElement) {
        const tag = target.tagName;
        if (
            tag === "INPUT" ||
            tag === "TEXTAREA" ||
            tag === "SELECT" ||
            target.isContentEditable
        ) {
            return;
        }
    }

    const index = HOTKEYS.indexOf(event.key);
    if (index === -1) return;

    event.preventDefault();
    setMode(MODES[index]);
});

// Начальное состояние интерфейса
highlightActiveMode();
setConnectionStatus(false);
