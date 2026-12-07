"""
Пульт мастера — локальный сервер для настольной игры D&D.

Сервер раздаёт страницы окна мастера и экрана игроков, а также
синхронизирует состояние сцены между ними через WebSocket.

Запуск:
    python server.py
"""

import socket
import sys
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

# ---------------------------------------------------------------------------
# Пути и настройки
# ---------------------------------------------------------------------------

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
ASSETS_DIR = BASE_DIR / "assets"

HOST = "0.0.0.0"
PORT = 8000

# Допустимые режимы сцены
VALID_MODES = {"map", "dialogue", "battle", "blank"}

# ---------------------------------------------------------------------------
# Приложение и состояние
# ---------------------------------------------------------------------------

app = FastAPI(title="Пульт мастера")

# Единственное текущее состояние сцены (хранится в памяти, без БД)
current_state: dict[str, Any] = {"mode": "blank"}

# Подключённые WebSocket-клиенты по ролям
connections: dict[str, set[WebSocket]] = {
    "master": set(),
    "players": set(),
}

# ---------------------------------------------------------------------------
# HTTP-маршруты
# ---------------------------------------------------------------------------


@app.get("/master")
async def master_page() -> FileResponse:
    """Окно мастера."""
    return FileResponse(STATIC_DIR / "master.html")


@app.get("/players")
async def players_page() -> FileResponse:
    """Экран игроков."""
    return FileResponse(STATIC_DIR / "players.html")


# Статика интерфейса и будущие ассеты (карты, NPC, музыка, иконки)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
app.mount("/assets", StaticFiles(directory=ASSETS_DIR), name="assets")

# ---------------------------------------------------------------------------
# WebSocket
# ---------------------------------------------------------------------------


async def broadcast_to_players(message: dict[str, Any]) -> None:
    """Отправляет сообщение всем подключённым экранам игроков."""
    for ws in list(connections["players"]):
        try:
            await ws.send_json(message)
        except Exception:
            # Клиент уже отключился — забываем его
            connections["players"].discard(ws)


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket, role: str = "players") -> None:
    """Канал синхронизации.

    master  — присылает новое состояние сцены;
    players — получает текущее состояние при подключении
              и каждое изменение сразу после его сохранения.
    """
    global current_state

    if role not in connections:
        # Неизвестная роль — отклоняем подключение
        await ws.accept()
        await ws.close(code=1008)
        return

    await ws.accept()
    connections[role].add(ws)

    try:
        # Новому экрану игроков сразу отправляем текущее состояние
        if role == "players":
            await ws.send_json({"type": "state", "state": current_state})

        while True:
            try:
                message = await ws.receive_json()
            except WebSocketDisconnect:
                break
            except ValueError:
                # Некорректный JSON — просто игнорируем
                continue

            if (
                role == "master"
                and isinstance(message, dict)
                and message.get("type") == "state"
                and isinstance(message.get("state"), dict)
                and message["state"].get("mode") in VALID_MODES
            ):
                current_state = message["state"]
                await broadcast_to_players(
                    {"type": "state", "state": current_state}
                )
    finally:
        connections[role].discard(ws)


# ---------------------------------------------------------------------------
# Запуск
# ---------------------------------------------------------------------------


def get_lan_ip() -> str:
    """Определяет LAN-IP ноутбука, не отправляя реальных запросов."""
    # Способ 1: UDP-connect лишь выбирает маршрут и локальный адрес
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.connect(("8.8.8.8", 80))
            ip = sock.getsockname()[0]
            if not ip.startswith("127."):
                return ip
        finally:
            sock.close()
    except OSError:
        pass

    # Способ 2 (запасной): адрес по имени хоста
    try:
        ip = socket.gethostbyname(socket.gethostname())
        if not ip.startswith("127."):
            return ip
    except OSError:
        pass

    return "127.0.0.1"


def main() -> None:
    """Печатает адреса и запускает сервер."""
    # На Windows при перенаправленном выводе кодировка может быть cp1251/cp1252.
    # Переключаем стандартные потоки на UTF-8, чтобы русский текст
    # не ломал запуск сервера.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")

    lan_ip = get_lan_ip()

    print()
    print("=" * 64)
    print("  ПУЛЬТ МАСТЕРА — сервер запущен")
    print("=" * 64)
    print(f"  Окно мастера (этот ноутбук):  http://127.0.0.1:{PORT}/master")
    print(f"  Экран игроков (этот ноутбук): http://127.0.0.1:{PORT}/players")
    if lan_ip != "127.0.0.1":
        print(f"  Окно мастера (LAN):           http://{lan_ip}:{PORT}/master")
        print(f"  Экран игроков (ТВ, LAN):      http://{lan_ip}:{PORT}/players")
    else:
        print("  LAN-адрес не определён (нет активной локальной сети)")
    print("=" * 64)
    print("  Остановка: Ctrl+C")
    print()
    sys.stdout.flush()

    uvicorn.run(app, host=HOST, port=PORT)


if __name__ == "__main__":
    main()
