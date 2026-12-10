"""
Актёры: шаблоны NPC, экземпляры NPC и игроки.

Модуль подключается к FastAPI через APIRouter. Все данные читаются
с диска при каждом запросе, чтобы правки в проводнике были видны сразу.
Экран игроков, WebSocket и состояние эфира здесь не затрагиваются.
"""

from __future__ import annotations

import copy
import ipaddress
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import quote

from fastapi import APIRouter, Body, HTTPException, Request

BASE_DIR = Path(__file__).resolve().parent
CAMPAIGNS_DIR = BASE_DIR / "campaigns"
LIBRARY_DIR = BASE_DIR / "library"
LIBRARY_NPCS_DIR = LIBRARY_DIR / "npcs"

ID_RE = re.compile(r"^[a-z0-9_-]+$")

TRANSLIT = {
    "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "e",
    "ж": "zh", "з": "z", "и": "i", "й": "y", "к": "k", "л": "l", "м": "m",
    "н": "n", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t", "у": "u",
    "ф": "f", "х": "kh", "ц": "ts", "ч": "ch", "ш": "sh", "щ": "shch",
    "ъ": "", "ы": "y", "ь": "", "э": "e", "ю": "yu", "я": "ya",
}

DEFAULT_ABILITIES = {
    "str": 0,
    "dex": 0,
    "con": 0,
    "int": 0,
    "wis": 0,
    "cha": 0,
}

router = APIRouter()


# ---------------------------------------------------------------------------
# JSON, id и пути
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
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def is_valid_id(value: str) -> bool:
    """Проверяет id: только символы [a-z0-9-_]."""
    return bool(value) and bool(ID_RE.fullmatch(value))


def slugify(text: str, fallback: str) -> str:
    """Транслитерирует название в безопасный id [a-z0-9-_]."""
    transliterated = "".join(
        TRANSLIT.get(char, char) for char in text.lower()
    )
    slug = re.sub(r"[^a-z0-9]+", "-", transliterated).strip("-")
    slug = slug[:48].strip("-")
    return slug or fallback


def unique_dir_id(parent: Path, name: str, fallback: str) -> str:
    """Свободный id папки: base, base-2, base-3, ..."""
    base = slugify(name, fallback)
    candidate = base
    suffix = 2
    while (parent / candidate).exists():
        candidate = f"{base}-{suffix}"
        suffix += 1
    return candidate


def campaign_dir_or_404(campaign_id: str) -> Path:
    """Безопасная папка существующей кампании."""
    if not is_valid_id(campaign_id):
        raise HTTPException(
            status_code=400, detail="Недопустимый id кампании"
        )

    path = (CAMPAIGNS_DIR / campaign_id).resolve()
    campaigns_root = CAMPAIGNS_DIR.resolve()
    if path.parent != campaigns_root:
        raise HTTPException(
            status_code=400, detail="Недопустимый путь кампании"
        )
    if not path.is_dir() or not (path / "campaign.json").is_file():
        raise HTTPException(status_code=404, detail="Кампания не найдена")

    ensure_actors_structure(path)
    return path


def ensure_actors_structure(campaign_dir: Path) -> None:
    """Создаёт actors/npcs, actors/players и actors/.trash."""
    actors = campaign_dir / "actors"
    (actors / "npcs").mkdir(parents=True, exist_ok=True)
    (actors / "players").mkdir(parents=True, exist_ok=True)
    (actors / ".trash").mkdir(parents=True, exist_ok=True)


def ensure_library_structure() -> None:
    LIBRARY_NPCS_DIR.mkdir(parents=True, exist_ok=True)


def template_dir(
    campaign_dir: Path,
    template_id: str,
    source: str,
) -> Path:
    """Папка шаблона в библиотеке или в кампании."""
    if not is_valid_id(template_id):
        raise HTTPException(
            status_code=400, detail="Недопустимый id шаблона"
        )
    if source == "library":
        parent = LIBRARY_NPCS_DIR
    elif source == "campaign":
        parent = campaign_dir / "actors" / "npcs"
    else:
        raise HTTPException(
            status_code=400,
            detail="source должен быть library или campaign",
        )

    path = (parent / template_id).resolve()
    if path.parent != parent.resolve():
        raise HTTPException(
            status_code=400, detail="Недопустимый путь шаблона"
        )
    if not path.is_dir():
        raise HTTPException(status_code=404, detail="Шаблон не найден")
    return path


def player_dir(campaign_dir: Path, player_id: str) -> Path:
    """Безопасная папка игрока (может ещё не существовать)."""
    if not is_valid_id(player_id):
        raise HTTPException(
            status_code=400, detail="Недопустимый id игрока"
        )
    parent = campaign_dir / "actors" / "players"
    path = (parent / player_id).resolve()
    if path.parent != parent.resolve():
        raise HTTPException(
            status_code=400, detail="Недопустимый путь игрока"
        )
    return path


def safe_asset_relative(folder: Path, value: Any) -> str | None:
    """Безопасный относительный путь файла картинки внутри папки."""
    if not isinstance(value, str):
        return None
    relative = value.strip().replace("\\", "/")
    if not relative or relative.startswith("/"):
        return None
    if re.match(r"^[A-Za-z]:", relative):
        return None

    try:
        folder_resolved = folder.resolve()
        target = (folder / relative).resolve()
        if not target.is_relative_to(folder_resolved):
            return None
        return target.relative_to(folder_resolved).as_posix()
    except (OSError, ValueError):
        return None


def safe_asset_url(folder: Path, value: Any, prefix: str) -> str | None:
    """URL картинки внутри папки шаблона/игрока."""
    relative = safe_asset_relative(folder, value)
    if relative is None:
        return None
    return f"{prefix}/{quote(relative, safe='/')}"


def safe_text_file(folder: Path, value: Any) -> str:
    """Читает текстовый файл внутри папки; при ошибке возвращает пустую строку."""
    relative = safe_asset_relative(folder, value)
    if relative is None:
        return ""
    path = folder / relative
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        return ""


def number_or_none(value: Any) -> int | float | None:
    """Число из JSON без bool-исключений."""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = float(value)
    else:
        try:
            number = float(value)
        except (TypeError, ValueError):
            return None
    if not number == number:  # NaN
        return None
    return int(number) if number.is_integer() else number


def int_value(value: Any, default: int = 0) -> int:
    """Целое значение с запасным вариантом."""
    number = number_or_none(value)
    if number is None:
        return default
    return int(number)


def json_error_message(error: Exception) -> str:
    """Короткое понятное сообщение об ошибке JSON."""
    if isinstance(error, json.JSONDecodeError):
        return f"Ошибка JSON: {error.msg} (строка {error.lineno})"
    return f"Не удалось прочитать JSON: {error}"


# ---------------------------------------------------------------------------
# Шаблоны NPC
# ---------------------------------------------------------------------------


def template_entry(
    folder: Path,
    source: str,
    url_prefix: str,
) -> dict[str, Any]:
    """Карточка шаблона для списка. Битый шаблон получает поле error."""
    entry: dict[str, Any] = {
        "id": folder.name,
        "name": folder.name,
        "kind": None,
        "source": source,
        "token": None,
        "portrait": None,
        "tokenPath": None,
        "portraitPath": None,
        "hasToken": False,
        "hasPortrait": False,
        "color": None,
        "speed": None,
        "ac": None,
        "hpMax": None,
    }

    if not is_valid_id(folder.name):
        entry["error"] = "Недопустимый id папки"
        return entry

    npc_path = folder / "npc.json"
    if not npc_path.is_file():
        entry["error"] = "Нет файла npc.json"
        return entry

    try:
        data = read_json(npc_path)
    except (OSError, json.JSONDecodeError) as error:
        entry["error"] = json_error_message(error)
        return entry

    if not isinstance(data, dict):
        entry["error"] = "npc.json должен содержать объект"
        return entry

    name = data.get("name")
    entry["name"] = (
        name.strip()
        if isinstance(name, str) and name.strip()
        else folder.name
    )
    kind = data.get("kind")
    entry["kind"] = kind if isinstance(kind, str) else None
    entry["speed"] = number_or_none(data.get("speed"))
    entry["ac"] = number_or_none(data.get("ac"))
    entry["hpMax"] = number_or_none(data.get("hpMax"))
    color = data.get("color")
    entry["color"] = (
        color.strip()
        if isinstance(color, str) and color.strip()
        else None
    )

    token_relative = safe_asset_relative(
        folder, data.get("token")
    )
    portrait_relative = safe_asset_relative(
        folder, data.get("portrait")
    )
    if token_relative is not None:
        entry["token"] = safe_asset_url(
            folder, data.get("token"), url_prefix
        )
        base = (
            f"actors/npcs/{folder.name}"
            if source == "campaign"
            else f"library/npcs/{folder.name}"
        )
        entry["tokenPath"] = f"{base}/{token_relative}"
        entry["hasToken"] = (folder / token_relative).is_file()
    if portrait_relative is not None:
        entry["portrait"] = safe_asset_url(
            folder, data.get("portrait"), url_prefix
        )
        base = (
            f"actors/npcs/{folder.name}"
            if source == "campaign"
            else f"library/npcs/{folder.name}"
        )
        entry["portraitPath"] = f"{base}/{portrait_relative}"
        entry["hasPortrait"] = (
            folder / portrait_relative
        ).is_file()

    return entry


def list_template_entries(
    parent: Path,
    source: str,
    url_prefix_for,
) -> list[dict[str, Any]]:
    """Все папки шаблонов; битые не ломают список."""
    if not parent.is_dir():
        return []

    entries: list[dict[str, Any]] = []
    try:
        children = sorted(
            parent.iterdir(),
            key=lambda path: path.name.casefold(),
        )
    except OSError:
        return entries

    for child in children:
        if not child.is_dir():
            continue
        url_prefix = url_prefix_for(child.name)
        entries.append(
            template_entry(child, source, url_prefix)
        )

    entries.sort(
        key=lambda item: (
            str(item.get("name", "")).casefold(),
            item.get("id", ""),
        )
    )
    return entries


def library_url_prefix(template_id: str) -> str:
    return f"/library/npcs/{quote(template_id, safe='')}"


def campaign_template_url_prefix(
    campaign_id: str, template_id: str
) -> str:
    return (
        f"/campaigns/{quote(campaign_id, safe='')}"
        f"/actors/npcs/{quote(template_id, safe='')}"
    )


def read_template_npc(folder: Path) -> dict[str, Any]:
    """npc.json шаблона для операций; при ошибке — HTTPException."""
    npc_path = folder / "npc.json"
    if not npc_path.is_file():
        raise HTTPException(
            status_code=400, detail="В шаблоне нет npc.json"
        )
    try:
        data = read_json(npc_path)
    except (OSError, json.JSONDecodeError) as error:
        raise HTTPException(
            status_code=400, detail=json_error_message(error)
        ) from error
    if not isinstance(data, dict):
        raise HTTPException(
            status_code=400, detail="npc.json должен содержать объект"
        )
    return data


def copy_template_folder(
    source_folder: Path,
    target_folder: Path,
    target_id: str,
) -> None:
    """Копирует папку шаблона и выставляет id в npc.json."""
    if target_folder.exists():
        raise HTTPException(
            status_code=409,
            detail=f"Шаблон «{target_id}» уже есть в кампании",
        )

    target_folder.parent.mkdir(parents=True, exist_ok=True)
    try:
        shutil.copytree(source_folder, target_folder)
        npc_path = target_folder / "npc.json"
        data = read_json(npc_path)
        if not isinstance(data, dict):
            raise ValueError("npc.json должен содержать объект")
        data["id"] = target_id
        data.setdefault("version", 1)
        atomic_write_json(npc_path, data)
    except HTTPException:
        raise
    except Exception as error:
        shutil.rmtree(target_folder, ignore_errors=True)
        raise HTTPException(
            status_code=500,
            detail=f"Не удалось скопировать шаблон: {error}",
        ) from error


@router.get("/api/library/npcs")
def list_library_templates() -> list[dict[str, Any]]:
    """Шаблоны общей библиотеки."""
    ensure_library_structure()
    return list_template_entries(
        LIBRARY_NPCS_DIR,
        "library",
        library_url_prefix,
    )


@router.get("/api/campaigns/{campaign_id}/templates")
def list_campaign_templates(
    campaign_id: str,
) -> dict[str, list[dict[str, Any]]]:
    """Шаблоны кампании и общей библиотеки."""
    campaign_dir = campaign_dir_or_404(campaign_id)
    campaign_parent = campaign_dir / "actors" / "npcs"

    campaign_entries = list_template_entries(
        campaign_parent,
        "campaign",
        lambda template_id: campaign_template_url_prefix(
            campaign_id, template_id
        ),
    )
    library_entries = list_template_entries(
        LIBRARY_NPCS_DIR,
        "library",
        library_url_prefix,
    )
    return {
        "campaign": campaign_entries,
        "library": library_entries,
    }


@router.get("/api/campaigns/{campaign_id}/templates/{template_id}")
def get_template(
    campaign_id: str,
    template_id: str,
    source: str = "campaign",
) -> dict[str, Any]:
    """npc.json шаблона и текст statblock.md."""
    campaign_dir = campaign_dir_or_404(campaign_id)
    folder = template_dir(campaign_dir, template_id, source)
    npc = read_template_npc(folder)
    statblock_text = safe_text_file(
        folder, npc.get("statblock")
    )

    if source == "library":
        prefix = library_url_prefix(template_id)
    else:
        prefix = campaign_template_url_prefix(
            campaign_id, template_id
        )

    result = dict(npc)
    result["source"] = source
    result["statblockText"] = statblock_text
    result["tokenUrl"] = safe_asset_url(
        folder, npc.get("token"), prefix
    )
    result["portraitUrl"] = safe_asset_url(
        folder, npc.get("portrait"), prefix
    )
    return result


@router.post("/api/campaigns/{campaign_id}/templates/import")
def import_template(
    campaign_id: str,
    payload: dict[str, Any] = Body(...),
) -> dict[str, Any]:
    """Копирует шаблон из библиотеки в кампанию."""
    campaign_dir = campaign_dir_or_404(campaign_id)
    source_id = payload.get("id")
    if not isinstance(source_id, str) or not is_valid_id(source_id):
        raise HTTPException(
            status_code=400, detail="Недопустимый id шаблона"
        )

    new_id_value = payload.get("newId")
    if new_id_value is not None:
        if not isinstance(new_id_value, str) or not is_valid_id(
            new_id_value
        ):
            raise HTTPException(
                status_code=400,
                detail="Недопустимый новый id шаблона",
            )
        target_id = new_id_value
    else:
        target_id = source_id

    source_folder = template_dir(
        campaign_dir, source_id, "library"
    )
    read_template_npc(source_folder)
    target_folder = (
        campaign_dir / "actors" / "npcs" / target_id
    )
    if target_folder.exists():
        raise HTTPException(
            status_code=409,
            detail=f"Шаблон «{target_id}» уже есть в кампании",
        )

    copy_template_folder(
        source_folder, target_folder, target_id
    )
    return template_entry(
        target_folder,
        "campaign",
        campaign_template_url_prefix(campaign_id, target_id),
    )


@router.post("/api/campaigns/{campaign_id}/templates")
def create_campaign_template(
    campaign_id: str,
    payload: dict[str, Any] = Body(...),
) -> dict[str, Any]:
    """Пустой шаблон в кампании для ручного заполнения."""
    campaign_dir = campaign_dir_or_404(campaign_id)
    name_value = payload.get("name")
    if not isinstance(name_value, str) or not name_value.strip():
        raise HTTPException(
            status_code=400,
            detail="Название шаблона не может быть пустым",
        )
    name = name_value.strip()

    kind_value = payload.get("kind", "monster")
    if not isinstance(kind_value, str):
        raise HTTPException(
            status_code=400, detail="Недопустимый kind"
        )
    kind = kind_value.strip().lower()
    if kind not in {"monster", "npc"}:
        raise HTTPException(
            status_code=400,
            detail="kind должен быть monster или npc",
        )

    parent = campaign_dir / "actors" / "npcs"
    template_id = unique_dir_id(parent, name, "npc")
    folder = parent / template_id
    folder.mkdir(parents=True, exist_ok=False)

    npc = {
        "version": 1,
        "id": template_id,
        "name": name,
        "kind": kind,
        "token": "token.png",
        "portrait": "portrait.png",
        "size": 1,
        "speed": 0,
        "ac": 0,
        "hpMax": 0,
        "abilities": copy.deepcopy(DEFAULT_ABILITIES),
        "statblock": "statblock.md",
        "tags": [],
    }
    atomic_write_json(folder / "npc.json", npc)
    (folder / "statblock.md").write_text("", encoding="utf-8")

    return template_entry(
        folder,
        "campaign",
        campaign_template_url_prefix(campaign_id, template_id),
    )


# ---------------------------------------------------------------------------
# Игроки
# ---------------------------------------------------------------------------


def player_url_prefix(campaign_id: str, player_id: str) -> str:
    return (
        f"/campaigns/{quote(campaign_id, safe='')}"
        f"/actors/players/{quote(player_id, safe='')}"
    )


def player_entry(
    folder: Path,
    campaign_id: str,
) -> dict[str, Any]:
    """Карточка игрока для списка."""
    entry: dict[str, Any] = {
        "id": folder.name,
        "name": folder.name,
        "class": None,
        "level": None,
        "size": None,
        "speed": None,
        "dead": False,
        "color": None,
        "hp": None,
        "token": None,
        "portrait": None,
        "tokenPath": None,
        "portraitPath": None,
        "hasToken": False,
        "hasPortrait": False,
    }

    if not is_valid_id(folder.name):
        entry["error"] = "Недопустимый id папки"
        return entry

    path = folder / "player.json"
    if not path.is_file():
        entry["error"] = "Нет файла player.json"
        return entry
    try:
        data = read_json(path)
    except (OSError, json.JSONDecodeError) as error:
        entry["error"] = json_error_message(error)
        return entry
    if not isinstance(data, dict):
        entry["error"] = "player.json должен содержать объект"
        return entry

    name = data.get("name")
    entry["name"] = (
        name.strip()
        if isinstance(name, str) and name.strip()
        else folder.name
    )
    class_value = data.get("class")
    entry["class"] = (
        class_value if isinstance(class_value, str) else None
    )
    entry["level"] = number_or_none(data.get("level"))
    entry["size"] = number_or_none(data.get("size"))
    entry["speed"] = number_or_none(data.get("speed"))
    entry["dead"] = bool(data.get("dead"))
    entry["ac"] = number_or_none(data.get("ac"))
    # У старых игроков полей нет — по умолчанию HP и AC показываются
    entry["showHp"] = data.get("showHp") is not False
    entry["showAc"] = data.get("showAc") is not False
    color = data.get("color")
    entry["color"] = (
        color.strip()
        if isinstance(color, str) and color.strip()
        else None
    )

    hp = data.get("hp")
    entry["hp"] = hp if isinstance(hp, dict) else None
    prefix = player_url_prefix(campaign_id, folder.name)

    token_relative = safe_asset_relative(
        folder, data.get("token")
    )
    portrait_relative = safe_asset_relative(
        folder, data.get("portrait")
    )
    base = f"actors/players/{folder.name}"
    if token_relative is not None:
        entry["token"] = safe_asset_url(
            folder, data.get("token"), prefix
        )
        entry["tokenPath"] = f"{base}/{token_relative}"
        entry["hasToken"] = (folder / token_relative).is_file()
    if portrait_relative is not None:
        entry["portrait"] = safe_asset_url(
            folder, data.get("portrait"), prefix
        )
        entry["portraitPath"] = f"{base}/{portrait_relative}"
        entry["hasPortrait"] = (
            folder / portrait_relative
        ).is_file()

    return entry


def default_player(
    player_id: str,
    name: str,
    clazz: str,
    level: int,
) -> dict[str, Any]:
    """Новый игрок с разумными стартовыми значениями."""
    abilities = {key: 10 for key in DEFAULT_ABILITIES}
    return {
        "version": 1,
        "id": player_id,
        "name": name,
        "class": clazz,
        "level": level,
        "token": "token.png",
        "portrait": "portrait.png",
        "size": 1,
        "speed": 30,
        "ac": 10,
        "hp": {"current": 10, "max": 10, "temp": 0},
        "abilities": abilities,
        "features": [],
        "effects": "",
        "notes": "",
        "wikiClass": None,
        "spells": {
            "known": [],
            "prepared": [],
            "maxLevel": None,
            "prepLimit": None,
        },
        "dead": False,
        "showHp": True,
        "showAc": True,
    }


@router.get("/api/campaigns/{campaign_id}/players")
def list_players(campaign_id: str) -> list[dict[str, Any]]:
    """Игроки кампании."""
    campaign_dir = campaign_dir_or_404(campaign_id)
    parent = campaign_dir / "actors" / "players"
    entries: list[dict[str, Any]] = []

    try:
        children = sorted(
            parent.iterdir(),
            key=lambda path: path.name.casefold(),
        )
    except OSError:
        children = []

    for child in children:
        if child.is_dir():
            entries.append(player_entry(child, campaign_id))

    entries.sort(
        key=lambda item: (
            str(item.get("name", "")).casefold(),
            item.get("id", ""),
        )
    )
    return entries


@router.get("/api/campaigns/{campaign_id}/players/{player_id}")
def get_player(
    campaign_id: str, player_id: str
) -> dict[str, Any]:
    """player.json игрока."""
    campaign_dir = campaign_dir_or_404(campaign_id)
    folder = player_dir(campaign_dir, player_id)
    path = folder / "player.json"
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Игрок не найден")
    try:
        data = read_json(path)
    except (OSError, json.JSONDecodeError) as error:
        raise HTTPException(
            status_code=400, detail=json_error_message(error)
        ) from error
    if not isinstance(data, dict):
        raise HTTPException(
            status_code=400,
            detail="player.json должен содержать объект",
        )
    return data


@router.post("/api/campaigns/{campaign_id}/players", status_code=201)
def create_player(
    campaign_id: str,
    payload: dict[str, Any] = Body(...),
) -> dict[str, Any]:
    """Создаёт папку игрока и player.json."""
    campaign_dir = campaign_dir_or_404(campaign_id)
    name_value = payload.get("name")
    if not isinstance(name_value, str) or not name_value.strip():
        raise HTTPException(
            status_code=400,
            detail="Имя игрока не может быть пустым",
        )
    name = name_value.strip()

    class_value = payload.get("class", "")
    clazz = class_value.strip() if isinstance(class_value, str) else ""

    level_value = payload.get("level", 1)
    level = int_value(level_value, 1)
    level = max(1, min(level, 99))

    parent = campaign_dir / "actors" / "players"
    player_id = unique_dir_id(parent, name, "player")
    folder = parent / player_id
    folder.mkdir(parents=True, exist_ok=False)

    player = default_player(player_id, name, clazz, level)
    atomic_write_json(folder / "player.json", player)
    return player


@router.put("/api/campaigns/{campaign_id}/players/{player_id}")
def save_player(
    campaign_id: str,
    player_id: str,
    payload: dict[str, Any] = Body(...),
) -> dict[str, Any]:
    """Сохраняет player.json целиком, не удаляя неизвестные поля."""
    campaign_dir = campaign_dir_or_404(campaign_id)
    folder = player_dir(campaign_dir, player_id)
    path = folder / "player.json"
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Игрок не найден")
    if "version" not in payload:
        raise HTTPException(
            status_code=400,
            detail="В player.json обязательно поле version",
        )

    data = dict(payload)
    data["id"] = player_id
    atomic_write_json(path, data)
    return data


@router.delete("/api/campaigns/{campaign_id}/players/{player_id}")
def delete_player(
    campaign_id: str, player_id: str
) -> dict[str, Any]:
    """Мягкое удаление: перенос папки игрока в actors/.trash."""
    campaign_dir = campaign_dir_or_404(campaign_id)
    folder = player_dir(campaign_dir, player_id)
    if not folder.is_dir():
        raise HTTPException(status_code=404, detail="Игрок не найден")

    trash = campaign_dir / "actors" / ".trash"
    trash.mkdir(parents=True, exist_ok=True)

    target_name = player_id
    suffix = datetime.now().strftime("%Y%m%d-%H%M%S")
    if (trash / target_name).exists():
        target_name = f"{player_id}-{suffix}"

    target = trash / target_name
    try:
        shutil.move(str(folder), str(target))
    except OSError as error:
        raise HTTPException(
            status_code=500,
            detail=f"Не удалось переместить игрока в корзину: {error}",
        ) from error

    return {"ok": True, "trash": target_name}


# ---------------------------------------------------------------------------
# Экземпляры NPC
# ---------------------------------------------------------------------------


def instances_path(campaign_dir: Path) -> Path:
    return campaign_dir / "actors" / "instances.json"


def read_instances_document(campaign_dir: Path) -> dict[str, Any]:
    """Читает instances.json; если файла нет — пустой документ."""
    path = instances_path(campaign_dir)
    if not path.is_file():
        return {"version": 1, "instances": []}
    try:
        data = read_json(path)
    except (OSError, json.JSONDecodeError) as error:
        raise HTTPException(
            status_code=500,
            detail=f"Не удалось прочитать instances.json: {error}",
        ) from error
    if not isinstance(data, dict):
        raise HTTPException(
            status_code=500,
            detail="instances.json должен содержать объект",
        )
    instances = data.get("instances")
    if not isinstance(instances, list):
        raise HTTPException(
            status_code=500,
            detail="В instances.json поле instances должно быть массивом",
        )
    return data


def save_instances_document(
    campaign_dir: Path, data: dict[str, Any]
) -> None:
    """Сохраняет документ экземпляров, оставляя неизвестные поля."""
    payload = dict(data)
    payload.setdefault("version", 1)
    if not isinstance(payload.get("instances"), list):
        payload["instances"] = []
    atomic_write_json(instances_path(campaign_dir), payload)


def instance_from_template(
    template_id: str,
    npc: dict[str, Any],
    base_name: str,
    number: int,
    instance_id: str,
) -> dict[str, Any]:
    """Новый экземпляр: числа копируются из шаблона."""
    hp_max = int_value(npc.get("hpMax"), 0)
    abilities = npc.get("abilities")
    if not isinstance(abilities, dict):
        abilities = {}
    return {
        "id": instance_id,
        "template": template_id,
        "name": f"{base_name} {number}",
        "hp": {"current": hp_max, "max": hp_max},
        "ac": number_or_none(npc.get("ac")),
        "speed": number_or_none(npc.get("speed")),
        "size": number_or_none(npc.get("size")),
        "abilities": copy.deepcopy(abilities),
        "effects": "",
        "dead": False,
        "showHp": False,
        "showAc": False,
    }


def next_instance_number(
    instances: list[Any],
    template_id: str,
    base_name: str,
) -> int:
    """Следующий номер с учётом занятых имён вида «Имя N»."""
    pattern = re.compile(
        rf"^{re.escape(base_name)}\s+(\d+)$"
    )
    max_number = 0
    used_ids = set()
    used_names = set()

    for instance in instances:
        if not isinstance(instance, dict):
            continue
        instance_id = instance.get("id")
        if isinstance(instance_id, str):
            used_ids.add(instance_id)
        name = instance.get("name")
        if not isinstance(name, str):
            continue
        used_names.add(name)
        match = pattern.match(name)
        if match:
            max_number = max(max_number, int(match.group(1)))

    number = max_number + 1
    while (
        f"{template_id}-{number}" in used_ids
        or f"{base_name} {number}" in used_names
    ):
        number += 1
    return number


@router.get("/api/campaigns/{campaign_id}/instances")
def list_instances(campaign_id: str) -> dict[str, Any]:
    """Все экземпляры NPC кампании."""
    campaign_dir = campaign_dir_or_404(campaign_id)
    return read_instances_document(campaign_dir)


@router.post("/api/campaigns/{campaign_id}/instances", status_code=201)
def create_instances(
    campaign_id: str,
    payload: dict[str, Any] = Body(...),
) -> dict[str, Any]:
    """Создаёт count экземпляров из шаблона."""
    campaign_dir = campaign_dir_or_404(campaign_id)

    template_id = payload.get("template")
    if not isinstance(template_id, str) or not is_valid_id(
        template_id
    ):
        raise HTTPException(
            status_code=400, detail="Недопустимый id шаблона"
        )

    source = payload.get("source")
    if source not in {"library", "campaign"}:
        raise HTTPException(
            status_code=400,
            detail="source должен быть library или campaign",
        )

    count_value = payload.get("count", 1)
    count = int_value(count_value, 1)
    count = max(1, min(count, 200))

    # Для library при отсутствии копии в кампании — автокопирование
    campaign_template = (
        campaign_dir / "actors" / "npcs" / template_id
    )
    if source == "library":
        library_folder = template_dir(
            campaign_dir, template_id, "library"
        )
        read_template_npc(library_folder)
        if not campaign_template.is_dir():
            copy_template_folder(
                library_folder,
                campaign_template,
                template_id,
            )
    elif not campaign_template.is_dir():
        raise HTTPException(
            status_code=404,
            detail="Шаблон не найден в кампании",
        )

    template_folder = campaign_template.resolve()
    if not template_folder.is_dir():
        raise HTTPException(
            status_code=404, detail="Шаблон не найден в кампании"
        )
    npc = read_template_npc(template_folder)

    template_name = npc.get("name")
    template_name = (
        template_name.strip()
        if isinstance(template_name, str) and template_name.strip()
        else template_id
    )
    name_override = payload.get("name")
    base_name = (
        name_override.strip()
        if isinstance(name_override, str) and name_override.strip()
        else template_name
    )

    document = read_instances_document(campaign_dir)
    instances = document["instances"]
    number = next_instance_number(
        instances, template_id, base_name
    )

    created: list[dict[str, Any]] = []
    for _ in range(count):
        instance_id = f"{template_id}-{number}"
        while any(
            isinstance(item, dict)
            and item.get("id") == instance_id
            for item in instances
        ):
            number += 1
            instance_id = f"{template_id}-{number}"

        instance = instance_from_template(
            template_id,
            npc,
            base_name,
            number,
            instance_id,
        )
        instances.append(instance)
        created.append(instance)
        number += 1

    save_instances_document(campaign_dir, document)
    return {"created": created, "instances": instances}


@router.put(
    "/api/campaigns/{campaign_id}/instances/{instance_id}"
)
def save_instance(
    campaign_id: str,
    instance_id: str,
    payload: dict[str, Any] = Body(...),
) -> dict[str, Any]:
    """Сохраняет один экземпляр в instances.json."""
    if not is_valid_id(instance_id):
        raise HTTPException(
            status_code=400, detail="Недопустимый id экземпляра"
        )
    campaign_dir = campaign_dir_or_404(campaign_id)
    document = read_instances_document(campaign_dir)
    instances = document["instances"]

    index = next(
        (
            i
            for i, item in enumerate(instances)
            if isinstance(item, dict)
            and item.get("id") == instance_id
        ),
        -1,
    )
    if index < 0:
        raise HTTPException(
            status_code=404, detail="Экземпляр не найден"
        )

    data = dict(payload)
    data["id"] = instance_id
    instances[index] = data
    save_instances_document(campaign_dir, document)
    return data


@router.delete(
    "/api/campaigns/{campaign_id}/instances/{instance_id}"
)
def delete_instance(
    campaign_id: str, instance_id: str
) -> dict[str, Any]:
    """Удаляет экземпляр из instances.json."""
    if not is_valid_id(instance_id):
        raise HTTPException(
            status_code=400, detail="Недопустимый id экземпляра"
        )
    campaign_dir = campaign_dir_or_404(campaign_id)
    document = read_instances_document(campaign_dir)
    instances = document["instances"]

    next_instances = [
        item
        for item in instances
        if not (
            isinstance(item, dict)
            and item.get("id") == instance_id
        )
    ]
    if len(next_instances) == len(instances):
        raise HTTPException(
            status_code=404, detail="Экземпляр не найден"
        )

    document["instances"] = next_instances
    save_instances_document(campaign_dir, document)
    return {"ok": True}


# ---------------------------------------------------------------------------
# Открытие папки в проводнике
# ---------------------------------------------------------------------------


def is_loopback_host(host: str | None) -> bool:
    if not host:
        return False
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return host in {"localhost", "127.0.0.1", "::1"}


def open_directory(path: Path) -> None:
    """Открывает папку системным файловым менеджером."""
    if sys.platform.startswith("win"):
        os.startfile(str(path))  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(path)])
    else:
        subprocess.Popen(["xdg-open", str(path)])


@router.post("/api/open-folder")
def open_folder(
    request: Request,
    payload: dict[str, Any] = Body(...),
) -> dict[str, bool]:
    """Открывает папку только для loopback и только внутри campaigns/ или library/."""
    client_host = request.client.host if request.client else None
    if not is_loopback_host(client_host):
        raise HTTPException(
            status_code=403,
            detail="Открывать папки можно только с этого компьютера",
        )

    raw = payload.get("path")
    if not isinstance(raw, str) or not raw.strip():
        raise HTTPException(
            status_code=400, detail="Путь не указан"
        )

    normalized = raw.strip().replace("\\", "/")
    if (
        normalized.startswith("/")
        or re.match(r"^[A-Za-z]:", normalized)
        or Path(normalized).is_absolute()
    ):
        raise HTTPException(
            status_code=400, detail="Нужен относительный путь"
        )

    try:
        target = (BASE_DIR / normalized).resolve()
    except (OSError, ValueError) as error:
        raise HTTPException(
            status_code=400, detail="Некорректный путь"
        ) from error

    campaigns_root = CAMPAIGNS_DIR.resolve()
    library_root = LIBRARY_DIR.resolve()
    if not (
        target.is_relative_to(campaigns_root)
        or target.is_relative_to(library_root)
    ):
        raise HTTPException(
            status_code=403,
            detail="Можно открывать только папки campaigns/ и library/",
        )

    if not target.is_dir():
        raise HTTPException(status_code=404, detail="Папка не найдена")

    try:
        open_directory(target)
    except OSError as error:
        raise HTTPException(
            status_code=500,
            detail=f"Не удалось открыть папку: {error}",
        ) from error

    return {"ok": True}


# ---------------------------------------------------------------------------
# Первый запуск
# ---------------------------------------------------------------------------


def ensure_library_example() -> None:
    """Создаёт пример library/npcs/goblin при первом запуске."""
    ensure_library_structure()
    goblin = LIBRARY_NPCS_DIR / "goblin"
    if goblin.exists():
        return

    goblin.mkdir(parents=True, exist_ok=True)
    _write_goblin_files(goblin)


def _write_goblin_files(folder: Path) -> None:
    npc = {
        "version": 1,
        "id": "goblin",
        "name": "Гоблин",
        "kind": "monster",
        "token": "token.png",
        "portrait": "portrait.png",
        "size": 1,
        "speed": 30,
        "ac": 15,
        "hpMax": 7,
        "abilities": {
            "str": 8,
            "dex": 14,
            "con": 10,
            "int": 10,
            "wis": 8,
            "cha": 8,
        },
        "statblock": "statblock.md",
        "tags": [],
    }
    atomic_write_json(folder / "npc.json", npc)
    (folder / "statblock.md").write_text(
        "Впиши статблок из своей книги\n",
        encoding="utf-8",
    )


ensure_library_example()
