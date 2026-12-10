"""
Вики мастера: заклинания, справочники классов и способности из папки wiki/.

Заклинания лежат один раз в wiki/spells/level-<уровень>/ и не дублируются
по классам. Принадлежность классам хранится в шапке заметки:

    classes: [cleric, wizard]

Способности классов лежат в wiki/<класс>/features/.

Сервер только читает wiki/. Исключение — первый запуск, когда папки ещё
нет: тогда создаются пустые шаблоны, папки уровней и один пример.

Файлы читаются с диска при каждом запросе, поэтому правки из Obsidian
видны сразу после «обновить».
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Request

from actors import is_loopback_host, open_directory

BASE_DIR = Path(__file__).resolve().parent
WIKI_DIR = BASE_DIR / "wiki"
SPELLS_DIR = WIKI_DIR / "spells"

# Папки верхнего уровня, которые не являются справочниками классов.
RESERVED_TOP_DIRS = {"spells"}

router = APIRouter()

BOM = "﻿"

# ---------------------------------------------------------------------------
# Первый запуск
# ---------------------------------------------------------------------------

TEMPLATE_SPELL = """---
# Шаблон заклинания.
# Файл клади в spells/level-<уровень>/ (level-0 — заговоры).
# Имя файла = id, например fireball.md. Поле level должно совпадать с папкой.
# classes — список всех классов, у которых есть это заклинание (slug через запятую).
# В Obsidian фильтр по классу: [classes:cleric] в поиске.
id:
name:
name_en:
level: 0
school:
casting_time:
range:
components:
duration:
concentration: false
ritual: false
classes: []
source:
---

Опиши заклинание своими словами.
"""

TEMPLATE_FEATURE = """---
# Шаблон способности класса.
# Скопируй файл в <класс>/features/ (например, cleric/features/)
# и заполни поля.
name:
level:
---

Опиши способность своими словами.
"""

EXAMPLE_SPELL = """---
id: example-spell
name: Пример заклинания
name_en: Example Spell
level: 1
school: Воплощение
casting_time: 1 действие
range: Касание
components: В, С
duration: Мгновенная
concentration: false
ritual: false
classes: [cleric, wizard]
source: PHB
---

Впиши описание заклинания из своей книги.
"""


def ensure_wiki_example() -> None:
    """Создаёт wiki/ с шаблонами, только если папки ещё нет."""
    if WIKI_DIR.exists():
        return

    try:
        templates_dir = WIKI_DIR / "_templates"
        templates_dir.mkdir(parents=True, exist_ok=True)
        (templates_dir / "spell.md").write_text(
            TEMPLATE_SPELL, encoding="utf-8"
        )
        (templates_dir / "feature.md").write_text(
            TEMPLATE_FEATURE, encoding="utf-8"
        )

        # Папки уровней создаём заранее, чтобы было куда складывать
        # заклинания из скрипта-краулера.
        for level in range(0, 10):
            (SPELLS_DIR / f"level-{level}").mkdir(
                parents=True, exist_ok=True
            )

        example_dir = SPELLS_DIR / "level-1"
        (example_dir / "example-spell.md").write_text(
            EXAMPLE_SPELL, encoding="utf-8"
        )
    except OSError as error:
        print(f"Не удалось создать пример вики: {error}")


# ---------------------------------------------------------------------------
# Разбор шапки (простое подмножество YAML)
# ---------------------------------------------------------------------------


def strip_yaml_comment(value: str) -> str:
    """Отрезает комментарий « #...», не трогая # внутри кавычек."""
    result = []
    quote = None

    for index, char in enumerate(value):
        if quote is not None:
            result.append(char)
            if char == quote:
                quote = None
            continue

        if char in ("'", '"'):
            quote = char
            result.append(char)
            continue

        if (
            char == "#"
            and index > 0
            and value[index - 1].isspace()
        ):
            break

        result.append(char)

    return "".join(result).rstrip()


def split_quoted_list(value: str) -> list[str]:
    """Делит [a, b] по запятым, не разрезая кавычки."""
    inner = value.strip()
    if inner.startswith("["):
        inner = inner[1:]
    if inner.endswith("]"):
        inner = inner[:-1]

    parts: list[str] = []
    current: list[str] = []
    quote = None

    for char in inner:
        if quote is not None:
            current.append(char)
            if char == quote:
                quote = None
            continue
        if char in ("'", '"'):
            quote = char
            current.append(char)
            continue
        if char == ",":
            parts.append("".join(current).strip())
            current = []
            continue
        current.append(char)

    tail = "".join(current).strip()
    if tail:
        parts.append(tail)

    return parts


def parse_scalar(value: str) -> Any:
    """Строка, число, bool или список из простого YAML-значения."""
    text = value.strip()
    if text == "":
        return None

    quoted = False
    if (
        len(text) >= 2
        and text[0] in ("'", '"')
        and text[-1] == text[0]
    ):
        text = text[1:-1]
        quoted = True

    if not quoted:
        low = text.lower()
        if low == "true":
            return True
        if low == "false":
            return False
        if re.fullmatch(r"-?\d+", text):
            try:
                return int(text)
            except ValueError:
                pass
        if re.fullmatch(r"-?(?:\d+\.\d*|\d*\.\d+)", text):
            try:
                return float(text)
            except ValueError:
                pass

        stripped = text.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            return [
                parse_scalar(part)
                for part in split_quoted_list(stripped)
            ]

    return text


def parse_frontmatter_lines(lines: list[str]) -> tuple[dict[str, Any], str | None]:
    """Разбирает строки шапки. Возвращает meta и текст ошибки (или None)."""
    meta: dict[str, Any] = {}
    error: str | None = None
    pending_list_key: str | None = None

    for offset, raw in enumerate(lines):
        line_number = offset + 2
        stripped = raw.strip()

        if not stripped:
            continue
        if stripped.startswith("#"):
            continue

        list_match = re.match(r"^\s*-\s*(.*)$", raw)
        if list_match is not None:
            if pending_list_key is None:
                if error is None:
                    error = (
                        f"строка {line_number}: элемент списка "
                        "без ключа"
                    )
                continue

            item = parse_scalar(
                strip_yaml_comment(list_match.group(1))
            )
            current = meta.get(pending_list_key)
            if current is None:
                current = []
                meta[pending_list_key] = current
            if not isinstance(current, list):
                if error is None:
                    error = (
                        f"строка {line_number}: список после "
                        "обычного значения"
                    )
                continue
            current.append(item)
            continue

        if ":" not in raw:
            if error is None:
                error = (
                    f"строка {line_number}: ожидается «ключ: "
                    "значение»"
                )
            pending_list_key = None
            continue

        key, value = raw.split(":", 1)
        key = key.strip()
        if not key:
            if error is None:
                error = f"строка {line_number}: пустой ключ"
            pending_list_key = None
            continue

        pending_list_key = None
        clean = strip_yaml_comment(value).strip()

        if clean == "":
            meta[key] = None
            pending_list_key = key
            continue

        meta[key] = parse_scalar(clean)

    return meta, error


def split_frontmatter(text: str) -> tuple[dict[str, Any], str, str | None]:
    """Возвращает meta, текст без шапки и ошибку разбора."""
    if text.startswith(BOM):
        text = text[1:]

    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    lines = normalized.split("\n")

    if not lines or lines[0].strip() != "---":
        return {}, normalized, None

    closing = None
    for index in range(1, len(lines)):
        if lines[index].strip() == "---":
            closing = index
            break

    if closing is None:
        return (
            {},
            normalized,
            "не найден закрывающий разделитель ---",
        )

    meta, error = parse_frontmatter_lines(lines[1:closing])
    body = "\n".join(lines[closing + 1:]).lstrip("\n")
    return meta, body, error


# ---------------------------------------------------------------------------
# Файлы и пути
# ---------------------------------------------------------------------------


def is_ignored_name(name: str) -> bool:
    """Служебные папки и файлы Obsidian: .obsidian, _templates и т.п."""
    return name.startswith(".") or name.startswith("_")


def is_markdown(path: Path) -> bool:
    return path.is_file() and path.suffix.lower() == ".md"


def iter_markdown(folder: Path) -> list[Path]:
    """Все .md внутри папки, кроме служебных и скрытых."""
    if not folder.is_dir():
        return []

    result: list[Path] = []
    for path in folder.rglob("*"):
        try:
            relative_parts = path.relative_to(folder).parts
        except ValueError:
            continue
        if any(is_ignored_name(part) for part in relative_parts):
            continue
        if not is_markdown(path):
            continue

        # Симлинк, ведущий за пределы wiki/, не читаем
        try:
            if not path.resolve().is_relative_to(wiki_root()):
                continue
        except (OSError, ValueError):
            continue

        result.append(path)

    result.sort(
        key=lambda item: item.relative_to(folder).as_posix().casefold()
    )
    return result


def wiki_root() -> Path:
    """Корень wiki/ (без создания)."""
    try:
        return WIKI_DIR.resolve()
    except OSError:
        return WIKI_DIR


def validate_class_id(class_id: str) -> str:
    """Проверяет slug класса и возвращает его без изменений."""
    if (
        not class_id
        or "/" in class_id
        or "\\" in class_id
        or class_id in (".", "..")
        or is_ignored_name(class_id)
        or class_id.casefold() in RESERVED_TOP_DIRS
    ):
        raise HTTPException(
            status_code=404, detail="Справочник класса не найден"
        )
    return class_id


def class_folder(class_id: str) -> Path | None:
    """Папка класса верхнего уровня, если она есть; иначе None."""
    validate_class_id(class_id)
    root = wiki_root()
    folder = (root / class_id).resolve()
    if folder.parent != root or not folder.is_dir():
        return None
    return folder


def relative_wiki_path(path: Path) -> str:
    """Путь относительно wiki/ в стиле posix."""
    return path.resolve().relative_to(wiki_root()).as_posix()


def read_text_file(path: Path) -> str:
    """Читает markdown в UTF-8."""
    try:
        return path.read_text(encoding="utf-8")
    except UnicodeError as error:
        raise HTTPException(
            status_code=400, detail="Файл вики не в UTF-8"
        ) from error
    except OSError as error:
        raise HTTPException(
            status_code=500, detail="Не удалось прочитать файл вики"
        ) from error


def as_string(value: Any) -> str:
    """Строковое значение поля шапки."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, str):
        return value.strip()
    return ""


def as_string_list(value: Any) -> list[str]:
    """Список строк из значения шапки без пустых и повторов."""
    if isinstance(value, list):
        raw = [as_string(item) for item in value]
    elif isinstance(value, str):
        raw = [value.strip()]
    else:
        raw = []

    result: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if not item:
            continue
        key = item.casefold()
        if key in seen:
            continue
        seen.add(key)
        result.append(item)
    return result


def as_bool(value: Any) -> bool:
    """Bool из значения шапки."""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        return value.strip().lower() in {
            "true",
            "1",
            "yes",
            "да",
        }
    return False


def as_level(value: Any, default: int | None = 0) -> int | None:
    """Целый уровень заклинания или None."""
    if isinstance(value, bool):
        return default
    if isinstance(value, (int, float)):
        return max(0, int(value))
    if isinstance(value, str) and value.strip() != "":
        try:
            return max(0, int(float(value.strip())))
        except ValueError:
            return default
    return default


def spell_entry(path: Path) -> dict[str, Any]:
    """Одна строка списка заклинаний; битая шапка не роняет список."""
    relative = relative_wiki_path(path)
    error: str | None = None
    meta: dict[str, Any] = {}

    try:
        text = read_text_file(path)
        meta, _body, error = split_frontmatter(text)
    except HTTPException as exc:
        error = str(exc.detail)

    fallback_name = path.stem
    spell_id = as_string(meta.get("id")) or fallback_name
    name = as_string(meta.get("name")) or fallback_name
    level = as_level(meta.get("level"), 0)

    return {
        "id": spell_id,
        "name": name,
        "name_en": as_string(meta.get("name_en")),
        "level": level if level is not None else 0,
        "school": as_string(meta.get("school")),
        "casting_time": as_string(meta.get("casting_time")),
        "range": as_string(meta.get("range")),
        "components": as_string(meta.get("components")),
        "duration": as_string(meta.get("duration")),
        "concentration": as_bool(meta.get("concentration")),
        "ritual": as_bool(meta.get("ritual")),
        "classes": as_string_list(meta.get("classes")),
        "source": as_string(meta.get("source")),
        "path": relative,
        "error": error,
    }


def feature_entry(path: Path) -> dict[str, Any]:
    """Одна строка списка способностей."""
    meta: dict[str, Any] = {}
    try:
        text = read_text_file(path)
        meta, _body, _error = split_frontmatter(text)
    except HTTPException:
        meta = {}

    level = as_level(meta.get("level"), None)
    return {
        "id": path.stem,
        "name": as_string(meta.get("name")) or path.stem,
        "level": level,
        "path": relative_wiki_path(path),
    }


def all_spells() -> list[dict[str, Any]]:
    """Все заклинания из wiki/spells/, сначала по уровню, потом по имени."""
    items = [
        spell_entry(path)
        for path in iter_markdown(SPELLS_DIR)
    ]
    items.sort(
        key=lambda item: (
            item["level"],
            str(item["name"]).casefold(),
            str(item["id"]).casefold(),
        )
    )
    return items


def spells_for_class(class_id: str) -> list[dict[str, Any]]:
    """Заклинания, у которых в шапке в classes указан этот класс."""
    needle = class_id.casefold()
    return [
        item
        for item in all_spells()
        if needle in {value.casefold() for value in item["classes"]}
    ]


def features_for_class(folder: Path) -> list[dict[str, Any]]:
    items = [
        feature_entry(path)
        for path in iter_markdown(folder / "features")
    ]
    items.sort(
        key=lambda item: (
            item["level"] if item["level"] is not None else 10**9,
            str(item["name"]).casefold(),
            str(item["id"]).casefold(),
        )
    )
    return items


def resolve_note_path(raw_path: str) -> Path:
    """Безопасно превращает относительный путь в файл внутри wiki/."""
    if not isinstance(raw_path, str) or not raw_path.strip():
        raise HTTPException(
            status_code=400, detail="Путь заметки не указан"
        )

    normalized = raw_path.strip().replace("\\", "/")
    if (
        normalized.startswith("/")
        or re.match(r"^[A-Za-z]:", normalized)
    ):
        raise HTTPException(
            status_code=400, detail="Нужен относительный путь внутри wiki/"
        )

    parts = [part for part in normalized.split("/") if part]
    if not parts or any(part in (".", "..") for part in parts):
        raise HTTPException(
            status_code=400, detail="Недопустимый путь заметки"
        )
    if any(is_ignored_name(part) for part in parts):
        raise HTTPException(
            status_code=404, detail="Заметка не найдена"
        )
    if not parts[-1].lower().endswith(".md"):
        raise HTTPException(
            status_code=400, detail="Заметка должна быть .md"
        )

    root = wiki_root()
    try:
        target = (root / Path(*parts)).resolve()
    except (OSError, ValueError) as error:
        raise HTTPException(
            status_code=400, detail="Некорректный путь заметки"
        ) from error

    if not target.is_relative_to(root):
        raise HTTPException(
            status_code=403, detail="Файл вне папки wiki/"
        )
    if not target.is_file():
        raise HTTPException(status_code=404, detail="Заметка не найдена")
    return target


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------


@router.get("/api/wiki/classes")
def list_wiki_classes() -> list[dict[str, Any]]:
    """Классы: папки классов плюс все классы, упомянутые в заклинаниях."""
    root = wiki_root()
    if not root.is_dir():
        return []

    spells = all_spells()
    spell_counts: dict[str, int] = {}
    spell_names: dict[str, str] = {}
    for item in spells:
        for class_id in item["classes"]:
            key = class_id.casefold()
            spell_names.setdefault(key, class_id)
            spell_counts[key] = spell_counts.get(key, 0) + 1

    classes: dict[str, dict[str, Any]] = {}
    for child in root.iterdir():
        if not child.is_dir() or is_ignored_name(child.name):
            continue
        key = child.name.casefold()
        if key in RESERVED_TOP_DIRS:
            continue
        classes[key] = {
            "id": child.name,
            "spells": spell_counts.get(key, 0),
            "features": len(iter_markdown(child / "features")),
        }

    for key, count in spell_counts.items():
        if key in classes:
            continue
        classes[key] = {
            "id": spell_names[key],
            "spells": count,
            "features": 0,
        }

    return sorted(
        classes.values(), key=lambda item: str(item["id"]).casefold()
    )


@router.get("/api/wiki/note")
def get_wiki_note(path: str = "") -> dict[str, Any]:
    """Заметка целиком: meta, текст без шапки и абсолютный путь."""
    target = resolve_note_path(path)
    text = read_text_file(target)
    meta, body, error = split_frontmatter(text)

    result: dict[str, Any] = {
        "path": relative_wiki_path(target),
        "meta": meta,
        "body": body,
        "absPath": str(target),
    }
    if error is not None:
        result["error"] = error
    return result


@router.post("/api/wiki/open-folder")
def open_wiki_folder(request: Request) -> dict[str, bool]:
    """Открывает wiki/ в проводнике только с этого компьютера."""
    client_host = request.client.host if request.client else None
    if not is_loopback_host(client_host):
        raise HTTPException(
            status_code=403,
            detail="Открывать папки можно только с этого компьютера",
        )

    try:
        open_directory(WIKI_DIR)
    except OSError as error:
        raise HTTPException(
            status_code=500,
            detail=f"Не удалось открыть папку: {error}",
        ) from error

    return {"ok": True}


@router.get("/api/wiki/{class_id}/spells")
def list_wiki_spells(class_id: str) -> list[dict[str, Any]]:
    """Заклинания класса из общего каталога (по полю classes)."""
    validate_class_id(class_id)
    return spells_for_class(class_id)


@router.get("/api/wiki/{class_id}/features")
def list_wiki_features(class_id: str) -> list[dict[str, Any]]:
    """Способности класса; пусто, если папки класса ещё нет."""
    folder = class_folder(class_id)
    if folder is None:
        return []
    return features_for_class(folder)


# Выполняется при импорте: пример создаётся только при отсутствии wiki/
ensure_wiki_example()
