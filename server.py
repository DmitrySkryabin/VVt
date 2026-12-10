"""
Пульт мастера — локальный сервер для настольной игры D&D.

Сервер раздаёт страницы окна мастера и экрана игроков, синхронизирует
состояние сцены через WebSocket и хранит кампании на диске в campaigns/.

Запуск:
    python server.py
"""

import json
import os
import re
import socket
import sys
import tempfile
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import Body, FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from actors import router as actors_router
from wiki import router as wiki_router

# На Windows при перенаправленном выводе кодировка может быть cp1251/cp1252.
# Переключаем стандартные потоки на UTF-8, чтобы русский текст не ломал запуск.
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(encoding="utf-8", errors="replace")
        except (OSError, ValueError):
            pass

# ---------------------------------------------------------------------------
# Пути и настройки
# ---------------------------------------------------------------------------

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
ASSETS_DIR = BASE_DIR / "assets"
CAMPAIGNS_DIR = BASE_DIR / "campaigns"
LIBRARY_DIR = BASE_DIR / "library"

HOST = "0.0.0.0"
PORT = 8000

# Допустимые режимы сцены
VALID_MODES = {"map", "dialogue", "battle", "blank"}

# Допустимые идентификаторы кампаний и сцен
ID_RE = re.compile(r"^[a-z0-9_-]+$")

# Подпапки, которые должны существовать в каждой кампании
CAMPAIGN_SUBDIRS = (
    "maps",
    "tokens",
    "npc",
    "music",
    "scenes",
    "encounters",
    "actors",
    "actors/npcs",
    "actors/players",
    "actors/.trash",
)

# Транслитерация для генерации id из названий на кириллице
TRANSLIT = {
    "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "e",
    "ж": "zh", "з": "z", "и": "i", "й": "y", "к": "k", "л": "l", "м": "m",
    "н": "n", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t", "у": "u",
    "ф": "f", "х": "kh", "ц": "ts", "ч": "ch", "ш": "sh", "щ": "shch",
    "ъ": "", "ы": "y", "ь": "", "э": "e", "ю": "yu", "я": "ya",
}

# Папки кампаний и библиотеки должны существовать до монтирования статики
CAMPAIGNS_DIR.mkdir(parents=True, exist_ok=True)
LIBRARY_DIR.mkdir(parents=True, exist_ok=True)

# ---------------------------------------------------------------------------
# Приложение и состояние
# ---------------------------------------------------------------------------

app = FastAPI(title="Пульт мастера")
app.include_router(actors_router)
app.include_router(wiki_router)

# Единственное текущее состояние сцены (хранится в памяти, без БД).
# Валидируется только mode, остальные поля сохраняются как есть.
current_state: dict[str, Any] = {"mode": "blank"}

# Подключённые WebSocket-клиенты по ролям
connections: dict[str, set[WebSocket]] = {
    "master": set(),
    "players": set(),
}

# ---------------------------------------------------------------------------
# Работа с JSON и папками кампаний
# ---------------------------------------------------------------------------


def read_json(path: Path) -> Any:
    """Читает JSON-файл в UTF-8."""
    with path.open("r", encoding="utf-8") as file:
        return json.load(file)


def atomic_write_json(path: Path, data: Any) -> None:
    """Атомарно записывает JSON: временный файл рядом + os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=path.parent
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as tmp_file:
            json.dump(data, tmp_file, ensure_ascii=False, indent=2)
            tmp_file.write("\n")
            tmp_file.flush()
            os.fsync(tmp_file.fileno())
        os.replace(tmp_name, path)
    except BaseException:
        # При ошибке не оставляем мусорный временный файл
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def is_valid_id(value: str) -> bool:
    """Проверяет id: только символы [a-z0-9-_]."""
    return bool(ID_RE.fullmatch(value))


def campaign_path(campaign_id: str) -> Path:
    """Безопасный путь папки кампании (защита от выхода из campaigns/)."""
    if not is_valid_id(campaign_id):
        raise HTTPException(status_code=400, detail="Недопустимый id кампании")
    path = (CAMPAIGNS_DIR / campaign_id).resolve()
    if path.parent != CAMPAIGNS_DIR.resolve():
        raise HTTPException(status_code=400, detail="Недопустимый id кампании")
    return path


def scene_path(campaign_dir: Path, scene_id: str) -> Path:
    """Безопасный путь файла сцены (защита от выхода из папки scenes/)."""
    if not is_valid_id(scene_id):
        raise HTTPException(status_code=400, detail="Недопустимый id сцены")
    scenes_dir = campaign_dir / "scenes"
    path = (scenes_dir / f"{scene_id}.json").resolve()
    if path.parent != scenes_dir.resolve():
        raise HTTPException(status_code=400, detail="Недопустимый id сцены")
    return path


def load_campaign(campaign_id: str) -> dict[str, Any]:
    """Читает campaign.json целиком, со всеми неизвестными полями."""
    path = campaign_path(campaign_id) / "campaign.json"
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Кампания не найдена")
    try:
        data = read_json(path)
    except (OSError, json.JSONDecodeError) as error:
        raise HTTPException(
            status_code=500, detail="Файл campaign.json повреждён"
        ) from error
    if not isinstance(data, dict):
        raise HTTPException(status_code=500, detail="Файл campaign.json повреждён")
    return data


def scene_ids(campaign: dict[str, Any]) -> list[str]:
    """Список id сцен из campaign.json."""
    scenes = campaign.get("scenes")
    if not isinstance(scenes, list):
        return []
    return [scene for scene in scenes if isinstance(scene, str)]


def normalize_name(name: str) -> str:
    """Нормализует название для сравнения без учёта регистра."""
    return name.strip().casefold()


def campaign_name_taken(name: str) -> bool:
    """Проверяет, существует ли кампания с таким названием."""
    target = normalize_name(name)
    for entry in CAMPAIGNS_DIR.iterdir():
        if not entry.is_dir():
            continue
        meta_path = entry / "campaign.json"
        if not meta_path.is_file():
            continue
        try:
            data = read_json(meta_path)
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict):
            continue
        existing = data.get("name")
        if isinstance(existing, str) and normalize_name(existing) == target:
            return True
    return False


def scene_name_taken(
    campaign_dir: Path, name: str, exclude_scene_id: str | None = None
) -> bool:
    """Проверяет, есть ли у другой сцены такое же название."""
    target = normalize_name(name)
    scenes_dir = campaign_dir / "scenes"
    if not scenes_dir.is_dir():
        return False

    skip_filename = f"{exclude_scene_id}.json" if exclude_scene_id else None
    for path in scenes_dir.glob("*.json"):
        if skip_filename is not None and path.name == skip_filename:
            continue
        try:
            data = read_json(path)
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict):
            continue
        existing = data.get("name")
        if isinstance(existing, str) and normalize_name(existing) == target:
            return True
    return False


def slugify(text: str, fallback: str) -> str:
    """Транслитерирует название в безопасный id [a-z0-9-_]."""
    transliterated = "".join(TRANSLIT.get(char, char) for char in text.lower())
    slug = re.sub(r"[^a-z0-9]+", "-", transliterated).strip("-")
    slug = slug[:48].strip("-")
    return slug or fallback


def unique_campaign_id(name: str) -> str:
    """Генерирует свободный id кампании."""
    base = slugify(name, "campaign")
    candidate = base
    suffix = 2
    while (CAMPAIGNS_DIR / candidate).exists():
        candidate = f"{base}-{suffix}"
        suffix += 1
    return candidate


def unique_scene_id(
    campaign: dict[str, Any], campaign_dir: Path, name: str
) -> str:
    """Генерирует свободный id сцены внутри кампании."""
    base = slugify(name, "scene")
    existing = set(scene_ids(campaign))
    candidate = base
    suffix = 2
    while (
        candidate in existing
        or (campaign_dir / "scenes" / f"{candidate}.json").exists()
    ):
        candidate = f"{base}-{suffix}"
        suffix += 1
    return candidate


def ensure_campaign_structure(campaign_dir: Path) -> None:
    """Создаёт недостающие подпапки кампании, не трогая файлы."""
    for subdir in CAMPAIGN_SUBDIRS:
        (campaign_dir / subdir).mkdir(parents=True, exist_ok=True)


def ensure_campaign_json(campaign_dir: Path) -> None:
    """Создаёт campaign.json, если его нет; существующие файлы не трогает."""
    ensure_campaign_structure(campaign_dir)
    path = campaign_dir / "campaign.json"
    if path.exists():
        return
    atomic_write_json(
        path,
        {"version": 1, "name": campaign_dir.name, "scenes": []},
    )


def ensure_player_visibility_defaults(campaign_dir: Path) -> None:
    """Дополняет старые player.json новыми полями, не трогая прочее."""
    players_dir = campaign_dir / "actors" / "players"
    if not players_dir.is_dir():
        return

    for folder in players_dir.iterdir():
        if not folder.is_dir():
            continue
        path = folder / "player.json"
        if not path.is_file():
            continue
        try:
            data = read_json(path)
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict):
            continue

        changed = False
        if "showHp" not in data:
            data["showHp"] = True
            changed = True
        if "showAc" not in data:
            data["showAc"] = True
            changed = True
        if "wikiClass" not in data:
            data["wikiClass"] = None
            changed = True

        spells = data.get("spells")
        if not isinstance(spells, dict):
            spells = {}
            data["spells"] = spells
            changed = True
        if not isinstance(spells.get("known"), list):
            spells["known"] = []
            changed = True
        if not isinstance(spells.get("prepared"), list):
            spells["prepared"] = []
            changed = True
        if "maxLevel" not in spells:
            spells["maxLevel"] = None
            changed = True
        if "prepLimit" not in spells:
            spells["prepLimit"] = None
            changed = True

        if not changed:
            continue

        try:
            atomic_write_json(path, data)
        except OSError as error:
            print(
                f"Не удалось обновить {path}: {error}"
            )


def scan_campaigns() -> None:
    """При старте дозаполняет служебные файлы существующих кампаний."""
    for entry in sorted(CAMPAIGNS_DIR.iterdir()):
        if not entry.is_dir():
            continue
        try:
            ensure_campaign_json(entry)
            ensure_player_visibility_defaults(entry)
        except OSError as error:
            # Проблемная папка не должна мешать запуску сервера
            print(f"Не удалось подготовить кампанию {entry.name}: {error}")


# Выполняется при старте сервера (при импорте модуля)
scan_campaigns()

# ---------------------------------------------------------------------------
# HTTP-маршруты
# ---------------------------------------------------------------------------


class NamePayload(BaseModel):
    """Тело запроса с единственным полем name."""

    name: str


@app.get("/master")
async def master_page() -> FileResponse:
    """Окно мастера."""
    return FileResponse(STATIC_DIR / "master.html")


@app.get("/players")
async def players_page() -> FileResponse:
    """Экран игроков."""
    return FileResponse(STATIC_DIR / "players.html")


@app.get("/api/campaigns")
def list_campaigns() -> list[dict[str, str]]:
    """Список кампаний: id и name."""
    campaigns: list[dict[str, str]] = []
    for entry in CAMPAIGNS_DIR.iterdir():
        if not entry.is_dir() or not is_valid_id(entry.name):
            continue
        meta_path = entry / "campaign.json"
        if not meta_path.is_file():
            continue
        try:
            data = read_json(meta_path)
        except (OSError, json.JSONDecodeError):
            # Повреждённую кампанию не показываем в списке
            continue
        if not isinstance(data, dict):
            continue
        name = data.get("name")
        campaigns.append(
            {
                "id": entry.name,
                "name": name if isinstance(name, str) else entry.name,
            }
        )
    campaigns.sort(key=lambda item: item["name"].casefold())
    return campaigns


@app.post("/api/campaigns", status_code=201)
def create_campaign(payload: NamePayload) -> dict[str, str]:
    """Создаёт кампанию: папку с подпапками и campaign.json."""
    name = payload.name.strip()
    if not name:
        raise HTTPException(
            status_code=400, detail="Название кампании не может быть пустым"
        )

    if campaign_name_taken(name):
        raise HTTPException(
            status_code=409,
            detail=f"Кампания с названием «{name}» уже существует",
        )

    campaign_id = unique_campaign_id(name)
    path = CAMPAIGNS_DIR / campaign_id
    path.mkdir(parents=True, exist_ok=False)
    ensure_campaign_structure(path)
    atomic_write_json(
        path / "campaign.json",
        {"version": 1, "name": name, "scenes": []},
    )
    return {"id": campaign_id, "name": name}


@app.get("/api/campaigns/{campaign_id}")
def get_campaign(campaign_id: str) -> dict[str, Any]:
    """Возвращает campaign.json целиком, со всеми неизвестными полями."""
    return load_campaign(campaign_id)


@app.get("/api/campaigns/{campaign_id}/scenes/{scene_id}")
def get_scene(campaign_id: str, scene_id: str) -> dict[str, Any]:
    """Возвращает файл сцены целиком."""
    campaign_dir = campaign_path(campaign_id)
    path = scene_path(campaign_dir, scene_id)
    campaign = load_campaign(campaign_id)
    if scene_id not in scene_ids(campaign) or not path.is_file():
        raise HTTPException(status_code=404, detail="Сцена не найдена")
    try:
        data = read_json(path)
    except (OSError, json.JSONDecodeError) as error:
        raise HTTPException(
            status_code=500, detail="Файл сцены повреждён"
        ) from error
    if not isinstance(data, dict):
        raise HTTPException(status_code=500, detail="Файл сцены повреждён")
    return data


# Папки кампании, список файлов которых можно запрашивать
FILE_FOLDERS = {"maps", "tokens", "npc", "music"}

# Цвет таблички имени NPC по умолчанию
NPC_DEFAULT_COLOR = "#e63946"
HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")


def unique_npc_id(npcs: list[Any], name: str) -> str:
    """Генерирует свободный id NPC внутри кампании."""
    base = slugify(name, "npc")
    used = {
        npc.get("id") for npc in npcs if isinstance(npc, dict)
    }
    candidate = base
    suffix = 2
    while candidate in used:
        candidate = f"{base}-{suffix}"
        suffix += 1
    return candidate


def find_npc_index(npcs: list[Any], npc_id: str) -> int | None:
    """Индекс NPC с таким id или None."""
    for index, npc in enumerate(npcs):
        if isinstance(npc, dict) and npc.get("id") == npc_id:
            return index
    return None


def parse_npc_name(value: Any) -> str:
    """Проверяет имя NPC."""
    if not isinstance(value, str) or not value.strip():
        raise HTTPException(
            status_code=400, detail="Имя NPC не может быть пустым"
        )
    return value.strip()


def parse_npc_image(value: Any) -> str:
    """Проверяет относительный путь к картинке NPC внутри папки npc/."""
    if not isinstance(value, str):
        raise HTTPException(
            status_code=400, detail="Некорректный путь к картинке NPC"
        )

    path = value.strip().replace("\\", "/")
    parts = path.split("/")
    if (
        len(parts) < 2
        or parts[0] != "npc"
        or any(part in ("", ".", "..") for part in parts)
    ):
        raise HTTPException(
            status_code=400,
            detail="Картинка NPC должна лежать в папке npc/",
        )
    return path


def parse_npc_image_talk(value: Any) -> str | None:
    """Пустое значение imageTalk означает null."""
    if value is None or value == "":
        return None
    return parse_npc_image(value)


def parse_npc_color(value: Any) -> str:
    """Проверяет цвет таблички имени в формате #rrggbb."""
    if not isinstance(value, str) or not HEX_COLOR_RE.fullmatch(value):
        raise HTTPException(
            status_code=400,
            detail="Цвет NPC должен быть в формате #rrggbb",
        )
    return value


@app.get("/api/campaigns/{campaign_id}/files/{folder}")
def list_campaign_files(
    campaign_id: str, folder: str
) -> list[dict[str, str]]:
    """Список файлов в папке кампании (maps, tokens, npc или music)."""
    if folder not in FILE_FOLDERS:
        raise HTTPException(status_code=404, detail="Неизвестная папка")

    campaign_dir = campaign_path(campaign_id)
    if not (campaign_dir / "campaign.json").is_file():
        raise HTTPException(status_code=404, detail="Кампания не найдена")

    folder_dir = (campaign_dir / folder).resolve()
    # Защита от выхода за пределы папки кампании
    if campaign_dir.resolve() not in folder_dir.parents:
        raise HTTPException(status_code=400, detail="Недопустимый путь")
    if not folder_dir.is_dir():
        return []

    files: list[dict[str, str]] = []
    for entry in sorted(
        folder_dir.iterdir(), key=lambda item: item.name.casefold()
    ):
        if not entry.is_file() or entry.name.startswith("."):
            continue
        files.append(
            {"name": entry.name, "path": f"{folder}/{entry.name}"}
        )
    return files


@app.post("/api/campaigns/{campaign_id}/npcs", status_code=201)
def create_npc(
    campaign_id: str, payload: dict[str, Any] = Body(...)
) -> dict[str, Any]:
    """Создаёт NPC в массиве npcs файла campaign.json."""
    campaign = load_campaign(campaign_id)

    name = parse_npc_name(payload.get("name"))
    image = parse_npc_image(payload.get("image"))
    image_talk = parse_npc_image_talk(payload.get("imageTalk"))
    color = (
        parse_npc_color(payload["color"])
        if "color" in payload
        else NPC_DEFAULT_COLOR
    )

    npcs = campaign.get("npcs")
    if not isinstance(npcs, list):
        npcs = []

    npc_id = unique_npc_id(npcs, name)

    # Неизвестные поля NPC сохраняем на будущее
    extra = {
        key: value
        for key, value in payload.items()
        if key not in {"id", "name", "image", "imageTalk", "color"}
    }

    npc = {
        "id": npc_id,
        "name": name,
        "image": image,
        "imageTalk": image_talk,
        "color": color,
        **extra,
    }

    npcs.append(npc)
    campaign["npcs"] = npcs
    atomic_write_json(
        campaign_path(campaign_id) / "campaign.json", campaign
    )
    return npc


@app.put("/api/campaigns/{campaign_id}/npcs/{npc_id}")
def update_npc(
    campaign_id: str,
    npc_id: str,
    payload: dict[str, Any] = Body(...),
) -> dict[str, Any]:
    """Обновляет NPC, сохраняя неизвестные поля."""
    if not is_valid_id(npc_id):
        raise HTTPException(status_code=400, detail="Недопустимый id NPC")

    campaign = load_campaign(campaign_id)
    npcs = campaign.get("npcs")
    if not isinstance(npcs, list):
        raise HTTPException(status_code=404, detail="NPC не найден")

    index = find_npc_index(npcs, npc_id)
    if index is None:
        raise HTTPException(status_code=404, detail="NPC не найден")

    updated = dict(npcs[index])

    # Сначала переносим все присланные поля (включая будущие),
    # затем валидируем известные. id из тела игнорируем.
    for key, value in payload.items():
        if key != "id":
            updated[key] = value

    if "name" in payload:
        updated["name"] = parse_npc_name(payload.get("name"))
    if "image" in payload:
        updated["image"] = parse_npc_image(payload.get("image"))
    if "imageTalk" in payload:
        updated["imageTalk"] = parse_npc_image_talk(
            payload.get("imageTalk")
        )
    if "color" in payload:
        updated["color"] = parse_npc_color(payload.get("color"))

    updated["id"] = npc_id
    npcs[index] = updated
    campaign["npcs"] = npcs
    atomic_write_json(
        campaign_path(campaign_id) / "campaign.json", campaign
    )
    return updated


@app.delete("/api/campaigns/{campaign_id}/npcs/{npc_id}")
def delete_npc(campaign_id: str, npc_id: str) -> dict[str, bool]:
    """Удаляет NPC из campaign.json."""
    if not is_valid_id(npc_id):
        raise HTTPException(status_code=400, detail="Недопустимый id NPC")

    campaign = load_campaign(campaign_id)
    npcs = campaign.get("npcs")
    if not isinstance(npcs, list):
        raise HTTPException(status_code=404, detail="NPC не найден")

    index = find_npc_index(npcs, npc_id)
    if index is None:
        raise HTTPException(status_code=404, detail="NPC не найден")

    npcs.pop(index)
    campaign["npcs"] = npcs
    atomic_write_json(
        campaign_path(campaign_id) / "campaign.json", campaign
    )
    return {"ok": True}


# ---------------------------------------------------------------------------
# Сессия боя: ссылки на игроков и экземпляры NPC
# ---------------------------------------------------------------------------


def battle_path(campaign_dir: Path) -> Path:
    """Файл сессии боя кампании."""
    return campaign_dir / "actors" / "battle.json"


def default_battle_session() -> dict[str, Any]:
    """Пустая сессия боя по умолчанию."""
    return {
        "version": 1,
        "active": False,
        "scene": None,
        "participants": [],
        "music": None,
    }


@app.get("/api/campaigns/{campaign_id}/battle")
def get_battle(campaign_id: str) -> dict[str, Any]:
    """Сессия боя кампании; если файла ещё нет — пустая сессия."""
    campaign_dir = campaign_path(campaign_id)
    if not (campaign_dir / "campaign.json").is_file():
        raise HTTPException(status_code=404, detail="Кампания не найдена")

    path = battle_path(campaign_dir)
    if not path.is_file():
        return default_battle_session()

    try:
        data = read_json(path)
    except (OSError, json.JSONDecodeError) as error:
        raise HTTPException(
            status_code=500, detail="Файл battle.json повреждён"
        ) from error
    if not isinstance(data, dict):
        raise HTTPException(
            status_code=500, detail="Файл battle.json повреждён"
        )
    return data


@app.put("/api/campaigns/{campaign_id}/battle")
def save_battle(
    campaign_id: str,
    payload: dict[str, Any] = Body(...),
) -> dict[str, Any]:
    """Сохраняет сессию боя целиком, не удаляя неизвестные поля."""
    campaign_dir = campaign_path(campaign_id)
    if not (campaign_dir / "campaign.json").is_file():
        raise HTTPException(status_code=404, detail="Кампания не найдена")

    data = dict(payload)
    data.setdefault("version", 1)
    atomic_write_json(battle_path(campaign_dir), data)
    return data


def encounter_dir(campaign_dir: Path) -> Path:
    """Папка боёв кампании."""
    return campaign_dir / "encounters"


def encounter_path(campaign_dir: Path, encounter_id: str) -> Path:
    """Безопасный путь файла боя."""
    if not is_valid_id(encounter_id):
        raise HTTPException(status_code=400, detail="Недопустимый id боя")

    folder = encounter_dir(campaign_dir)
    path = (folder / f"{encounter_id}.json").resolve()
    if path.parent != folder.resolve():
        raise HTTPException(status_code=400, detail="Недопустимый id боя")
    return path


def unique_encounter_id(campaign_dir: Path, name: str) -> str:
    """Генерирует свободный id боя."""
    base = slugify(name, "battle")
    folder = encounter_dir(campaign_dir)
    candidate = base
    suffix = 2
    while (folder / f"{candidate}.json").exists():
        candidate = f"{base}-{suffix}"
        suffix += 1
    return candidate


@app.get("/api/campaigns/{campaign_id}/encounters")
def list_encounters(campaign_id: str) -> list[dict[str, str]]:
    """Список боёв: id и name."""
    campaign_dir = campaign_path(campaign_id)
    if not (campaign_dir / "campaign.json").is_file():
        raise HTTPException(status_code=404, detail="Кампания не найдена")

    folder = encounter_dir(campaign_dir)
    if not folder.is_dir():
        return []

    items: list[dict[str, str]] = []
    for path in folder.glob("*.json"):
        encounter_id = path.stem
        if not is_valid_id(encounter_id):
            continue
        try:
            data = read_json(path)
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict):
            continue
        name = data.get("name")
        items.append(
            {
                "id": encounter_id,
                "name": name if isinstance(name, str) else encounter_id,
            }
        )

    items.sort(key=lambda item: (item["name"].casefold(), item["id"]))
    return items


@app.post("/api/campaigns/{campaign_id}/encounters", status_code=201)
def create_encounter(
    campaign_id: str, payload: NamePayload
) -> dict[str, str]:
    """Создаёт пустой бой."""
    name = payload.name.strip()
    if not name:
        raise HTTPException(
            status_code=400, detail="Название боя не может быть пустым"
        )

    campaign_dir = campaign_path(campaign_id)
    if not (campaign_dir / "campaign.json").is_file():
        raise HTTPException(status_code=404, detail="Кампания не найдена")

    folder = encounter_dir(campaign_dir)
    folder.mkdir(parents=True, exist_ok=True)

    encounter_id = unique_encounter_id(campaign_dir, name)
    atomic_write_json(
        encounter_path(campaign_dir, encounter_id),
        {"version": 1, "name": name, "combatants": []},
    )
    return {"id": encounter_id, "name": name}


@app.get("/api/campaigns/{campaign_id}/encounters/{encounter_id}")
def get_encounter(
    campaign_id: str, encounter_id: str
) -> dict[str, Any]:
    """Возвращает файл боя целиком."""
    campaign_dir = campaign_path(campaign_id)
    path = encounter_path(campaign_dir, encounter_id)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Бой не найден")
    try:
        data = read_json(path)
    except (OSError, json.JSONDecodeError) as error:
        raise HTTPException(
            status_code=500, detail="Файл боя повреждён"
        ) from error
    if not isinstance(data, dict):
        raise HTTPException(status_code=500, detail="Файл боя повреждён")
    return data


@app.put("/api/campaigns/{campaign_id}/encounters/{encounter_id}")
def save_encounter(
    campaign_id: str,
    encounter_id: str,
    payload: dict[str, Any] = Body(...),
) -> dict[str, Any]:
    """Сохраняет бой целиком, не удаляя неизвестные поля."""
    if "version" not in payload:
        raise HTTPException(
            status_code=400, detail="В бое обязательно поле version"
        )

    campaign_dir = campaign_path(campaign_id)
    path = encounter_path(campaign_dir, encounter_id)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Бой не найден")

    atomic_write_json(path, payload)
    return payload


@app.delete("/api/campaigns/{campaign_id}/encounters/{encounter_id}")
def delete_encounter(
    campaign_id: str, encounter_id: str
) -> dict[str, bool]:
    """Удаляет файл боя."""
    campaign_dir = campaign_path(campaign_id)
    path = encounter_path(campaign_dir, encounter_id)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Бой не найден")

    try:
        path.unlink()
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Бой не найден")
    return {"ok": True}


@app.put("/api/campaigns/{campaign_id}/scenes/{scene_id}")
def save_scene(
    campaign_id: str,
    scene_id: str,
    payload: dict[str, Any] = Body(...),
) -> dict[str, Any]:
    """Сохраняет сцену целиком, не удаляя неизвестные поля."""
    if "version" not in payload:
        raise HTTPException(
            status_code=400, detail="В сцене обязательно поле version"
        )

    campaign_dir = campaign_path(campaign_id)
    path = scene_path(campaign_dir, scene_id)
    campaign = load_campaign(campaign_id)
    if scene_id not in scene_ids(campaign):
        raise HTTPException(status_code=404, detail="Сцена не найдена")

    # Не даём переименовать сцену в название другой существующей сцены
    new_name = payload.get("name")
    if isinstance(new_name, str) and new_name.strip():
        if scene_name_taken(
            campaign_dir, new_name.strip(), exclude_scene_id=scene_id
        ):
            raise HTTPException(
                status_code=409,
                detail=f"Сцена с названием «{new_name.strip()}» уже существует",
            )

    atomic_write_json(path, payload)
    return payload


@app.post("/api/campaigns/{campaign_id}/scenes", status_code=201)
def create_scene(campaign_id: str, payload: NamePayload) -> dict[str, str]:
    """Создаёт пустую сцену и добавляет её id в campaign.json."""
    name = payload.name.strip()
    if not name:
        raise HTTPException(
            status_code=400, detail="Название сцены не может быть пустым"
        )

    campaign_dir = campaign_path(campaign_id)
    campaign = load_campaign(campaign_id)

    if scene_name_taken(campaign_dir, name):
        raise HTTPException(
            status_code=409,
            detail=f"Сцена с названием «{name}» уже существует",
        )

    new_scene_id = unique_scene_id(campaign, campaign_dir, name)

    new_scene = {
        "version": 1,
        "name": name,
        "map": None,
        "grid": {"size": 70},
        "tokens": [],
        "walls": [],
        "fog": {"enabled": False, "revealed": {}},
    }
    atomic_write_json(scene_path(campaign_dir, new_scene_id), new_scene)

    scenes = campaign.get("scenes")
    if not isinstance(scenes, list):
        scenes = []
    scenes.append(new_scene_id)
    campaign["scenes"] = scenes
    atomic_write_json(campaign_dir / "campaign.json", campaign)

    return {"id": new_scene_id, "name": name}


@app.delete("/api/campaigns/{campaign_id}/scenes/{scene_id}")
def delete_scene(campaign_id: str, scene_id: str) -> dict[str, bool]:
    """Удаляет сцену: убирает id из campaign.json и удаляет файл."""
    campaign_dir = campaign_path(campaign_id)
    path = scene_path(campaign_dir, scene_id)
    campaign = load_campaign(campaign_id)

    scenes = campaign.get("scenes")
    if not isinstance(scenes, list) or scene_id not in scenes:
        raise HTTPException(status_code=404, detail="Сцена не найдена")

    campaign["scenes"] = [scene for scene in scenes if scene != scene_id]
    atomic_write_json(campaign_dir / "campaign.json", campaign)

    try:
        path.unlink()
    except FileNotFoundError:
        pass

    return {"ok": True}


# Статика интерфейса, ассетов и файлов кампаний
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
app.mount("/assets", StaticFiles(directory=ASSETS_DIR), name="assets")
app.mount("/campaigns", StaticFiles(directory=CAMPAIGNS_DIR), name="campaigns")
app.mount("/library", StaticFiles(directory=LIBRARY_DIR), name="library")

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
                # Валидируем только mode; campaign, scene, sceneData
                # и любые будущие поля сохраняются и рассылаются как есть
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
