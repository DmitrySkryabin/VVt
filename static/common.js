// Общий модуль подключения к WebSocket с автоматическим переподключением.
// Используется и окном мастера, и экраном игроков.

// Пауза между попытками переподключения — 1 секунда
const RECONNECT_DELAY_MS = 1000;

export class GameSocket {
    /**
     * @param {"master"|"players"} role — роль клиента на сервере
     * @param {{
     *   onOpen?: () => void,
     *   onClose?: () => void,
     *   onMessage?: (message: any) => void,
     * }} handlers — обработчики событий
     */
    constructor(role, handlers = {}) {
        this.role = role;
        this.handlers = handlers;
        this.socket = null;
        this.reconnectTimer = null;

        this.connect();
    }

    /** Открыто ли соединение прямо сейчас. */
    get isOpen() {
        return this.socket !== null && this.socket.readyState === WebSocket.OPEN;
    }

    /** Открывает соединение. Вызывается при старте и при переподключении. */
    connect() {
        const protocol = location.protocol === "https:" ? "wss:" : "ws:";
        const url = `${protocol}//${location.host}/ws?role=${encodeURIComponent(this.role)}`;

        const socket = new WebSocket(url);
        this.socket = socket;

        socket.addEventListener("open", () => {
            if (this.socket !== socket) return;
            this.handlers.onOpen?.();
        });

        socket.addEventListener("message", (event) => {
            if (this.socket !== socket) return;

            let message;
            try {
                message = JSON.parse(event.data);
            } catch {
                return; // некорректное сообщение игнорируем
            }

            this.handlers.onMessage?.(message);
        });

        socket.addEventListener("close", () => {
            if (this.socket !== socket) return;

            this.socket = null;
            this.handlers.onClose?.();
            this.scheduleReconnect();
        });

        socket.addEventListener("error", () => {
            // После ошибки браузер сам закроет соединение —
            // сработает обработчик close и произойдёт переподключение.
            socket.close();
        });
    }

    /** Планирует переподключение через 1 секунду. */
    scheduleReconnect() {
        if (this.reconnectTimer !== null) return;

        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
        }, RECONNECT_DELAY_MS);
    }

    /**
     * Отправляет объект как JSON.
     * @returns {boolean} false, если соединения нет в данный момент.
     */
    send(message) {
        if (!this.isOpen) return false;
        this.socket.send(JSON.stringify(message));
        return true;
    }

    /** Отправляет состояние сцены (используется мастером). */
    sendState(state) {
        return this.send({ type: "state", state });
    }
}
