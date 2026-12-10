// Вики мастера: API справочников, вкладка колоды и небольшие помощники.
// Модуль только читает wiki/ через сервер и ничего не отправляет игрокам.

import { renderMarkdown } from "./mdlite.js";

const WIKI_API = "/api/wiki";

const deck = {
    initialized: false,
    classes: [],
    classId: null,
    mode: "spells",
    search: "",
    items: [],
    loadToken: 0,
    notes: new Map(),
};

const els = {};

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

async function api(path, options = {}) {
    const response = await fetch(path, options);
    let data = null;
    try {
        data = await response.json();
    } catch {
        data = null;
    }
    if (!response.ok) {
        const detail = data && data.detail;
        throw new Error(
            typeof detail === "string"
                ? detail
                : `Ошибка ${response.status}`
        );
    }
    return data;
}

export function getWikiClasses() {
    return api(`${WIKI_API}/classes`);
}

export function getWikiSpells(classId) {
    return api(
        `${WIKI_API}/${encodeURIComponent(classId)}/spells`
    );
}

export function getWikiFeatures(classId) {
    return api(
        `${WIKI_API}/${encodeURIComponent(classId)}/features`
    );
}

export function getWikiNote(path) {
    return api(
        `${WIKI_API}/note?path=${encodeURIComponent(path)}`
    );
}

export async function openWikiFolder() {
    return api(`${WIKI_API}/open-folder`, { method: "POST" });
}

// ---------------------------------------------------------------------------
// Вспомогательные подписи
// ---------------------------------------------------------------------------

export function spellMetaText(spell) {
    const parts = [
        spell.school,
        spell.casting_time,
        spell.range,
        spell.components,
        spell.duration,
    ]
        .map((value) => (typeof value === "string" ? value.trim() : ""))
        .filter(Boolean);

    return parts.length > 0 ? parts.join(" · ") : "—";
}

export function levelTitle(level, { cantrips = true } = {}) {
    if (level === null || level === undefined) {
        return "Без уровня";
    }
    if (Number(level) === 0) {
        return cantrips ? "Заговоры" : "0 уровень";
    }
    return `${level} уровень`;
}

function spellBadges(spell) {
    const badges = [];
    if (spell.concentration) {
        badges.push({ text: "К", title: "Концентрация" });
    }
    if (spell.ritual) {
        badges.push({ text: "Р", title: "Ритуал" });
    }
    return badges;
}

function el(tag, className = "", text = null) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== null && text !== undefined) {
        node.textContent = String(text);
    }
    return node;
}

function setMessage(node, message, isError = false) {
    if (!node) return;
    if (!message) {
        node.hidden = true;
        node.textContent = "";
        node.classList.remove("error");
        return;
    }
    node.hidden = false;
    node.textContent = message;
    node.classList.toggle("error", Boolean(isError));
}

// ---------------------------------------------------------------------------
// Разбор шапки на клиенте (для самотеста и будущих нужд)
// ---------------------------------------------------------------------------

function stripYamlComment(value) {
    const result = [];
    let quote = null;

    for (let index = 0; index < value.length; index += 1) {
        const char = value[index];
        if (quote !== null) {
            result.push(char);
            if (char === quote) quote = null;
            continue;
        }
        if (char === '"' || char === "'") {
            quote = char;
            result.push(char);
            continue;
        }
        if (
            char === "#" &&
            index > 0 &&
            /\s/.test(value[index - 1])
        ) {
            break;
        }
        result.push(char);
    }

    return result.join("").replace(/\s+$/, "");
}

function splitQuotedList(value) {
    let inner = value.trim();
    if (inner.startsWith("[")) inner = inner.slice(1);
    if (inner.endsWith("]")) inner = inner.slice(0, -1);

    const parts = [];
    let current = "";
    let quote = null;

    for (const char of inner) {
        if (quote !== null) {
            current += char;
            if (char === quote) quote = null;
            continue;
        }
        if (char === '"' || char === "'") {
            quote = char;
            current += char;
            continue;
        }
        if (char === ",") {
            parts.push(current.trim());
            current = "";
            continue;
        }
        current += char;
    }

    if (current.trim()) parts.push(current.trim());
    return parts;
}

function parseScalar(value) {
    let text = String(value).trim();
    if (!text) return null;

    let quoted = false;
    if (
        text.length >= 2 &&
        (text[0] === '"' || text[0] === "'") &&
        text[text.length - 1] === text[0]
    ) {
        text = text.slice(1, -1);
        quoted = true;
    }

    if (!quoted) {
        const low = text.toLowerCase();
        if (low === "true") return true;
        if (low === "false") return false;
        if (/^-?\d+$/.test(text)) return Number(text);
        if (/^-?(?:\d+\.\d*|\d*\.\d+)$/.test(text)) {
            return Number(text);
        }
        if (text.startsWith("[") && text.endsWith("]")) {
            return splitQuotedList(text).map((part) =>
                parseScalar(part)
            );
        }
    }

    return text;
}

/**
 * Разбирает простую YAML-шапку. Возвращает { meta, body, error }.
 * Используется самотестом; сервер делает то же самое для API.
 */
export function parseWikiFrontmatter(source) {
    const text = String(source ?? "")
        .replace(/^﻿/, "")
        .replace(/\r\n?/g, "\n");
    const lines = text.split("\n");

    if (!lines.length || lines[0].trim() !== "---") {
        return { meta: {}, body: text, error: null };
    }

    let closing = -1;
    for (let index = 1; index < lines.length; index += 1) {
        if (lines[index].trim() === "---") {
            closing = index;
            break;
        }
    }

    if (closing === -1) {
        return {
            meta: {},
            body: text,
            error: "не найден закрывающий разделитель ---",
        };
    }

    const meta = {};
    let error = null;
    let pendingListKey = null;

    for (let index = 1; index < closing; index += 1) {
        const raw = lines[index];
        const stripped = raw.trim();
        const lineNumber = index + 1;

        if (!stripped || stripped.startsWith("#")) continue;

        const listMatch = raw.match(/^\s*-\s*(.*)$/);
        if (listMatch) {
            if (pendingListKey === null) {
                if (!error) {
                    error = `строка ${lineNumber}: элемент списка без ключа`;
                }
                continue;
            }
            const item = parseScalar(
                stripYamlComment(listMatch[1])
            );
            if (meta[pendingListKey] === null ||
                meta[pendingListKey] === undefined) {
                meta[pendingListKey] = [];
            }
            if (!Array.isArray(meta[pendingListKey])) {
                if (!error) {
                    error = `строка ${lineNumber}: список после обычного значения`;
                }
                continue;
            }
            meta[pendingListKey].push(item);
            continue;
        }

        if (!raw.includes(":")) {
            if (!error) {
                error = `строка ${lineNumber}: ожидается «ключ: значение»`;
            }
            pendingListKey = null;
            continue;
        }

        const splitIndex = raw.indexOf(":");
        const key = raw.slice(0, splitIndex).trim();
        if (!key) {
            if (!error) error = `строка ${lineNumber}: пустой ключ`;
            pendingListKey = null;
            continue;
        }

        const clean = stripYamlComment(
            raw.slice(splitIndex + 1)
        ).trim();
        pendingListKey = null;

        if (!clean) {
            meta[key] = null;
            pendingListKey = key;
            continue;
        }

        meta[key] = parseScalar(clean);
    }

    const body = lines
        .slice(closing + 1)
        .join("\n")
        .replace(/^\n+/, "");

    return { meta, body, error };
}

// ---------------------------------------------------------------------------
// Вкладка колоды «Вики»
// ---------------------------------------------------------------------------

function initDom() {
    els.classSelect = document.getElementById("wiki-class-select");
    els.modeSelect = document.getElementById("wiki-mode-select");
    els.searchInput = document.getElementById("wiki-search-input");
    els.refreshBtn = document.getElementById("wiki-refresh-btn");
    els.folderBtn = document.getElementById("wiki-folder-btn");
    els.message = document.getElementById("wiki-message");
    els.list = document.getElementById("wiki-list");
}

function bindEvents() {
    if (els.classSelect) {
        els.classSelect.addEventListener("change", () => {
            deck.classId = els.classSelect.value || null;
            deck.notes.clear();
            void loadItems();
        });
    }

    if (els.modeSelect) {
        els.modeSelect.addEventListener("change", () => {
            deck.mode =
                els.modeSelect.value === "features"
                    ? "features"
                    : "spells";
            deck.notes.clear();
            void loadItems();
        });
    }

    if (els.searchInput) {
        els.searchInput.addEventListener("input", () => {
            deck.search = els.searchInput.value;
            renderList();
        });
    }

    if (els.refreshBtn) {
        els.refreshBtn.addEventListener("click", () => {
            deck.notes.clear();
            void loadClasses({ keepSelection: true });
        });
    }

    if (els.folderBtn) {
        els.folderBtn.addEventListener("click", () => {
            openWikiFolder().catch((error) => {
                setMessage(
                    els.message,
                    `Не удалось открыть папку: ${error.message}`,
                    true
                );
            });
        });
    }
}

function fillClassSelect() {
    if (!els.classSelect) return;
    const select = els.classSelect;
    select.replaceChildren();

    if (deck.classes.length === 0) {
        const option = document.createElement("option");
        option.value = "";
        option.textContent = "нет классов";
        select.appendChild(option);
        select.disabled = true;
        return;
    }

    select.disabled = false;
    for (const item of deck.classes) {
        const option = document.createElement("option");
        option.value = item.id;
        option.textContent = `${item.id} · заклинаний ${item.spells} · способностей ${item.features}`;
        select.appendChild(option);
    }

    if (!deck.classId || !deck.classes.some((item) => item.id === deck.classId)) {
        deck.classId = deck.classes[0].id;
    }
    select.value = deck.classId;
}

async function loadClasses({ keepSelection = false } = {}) {
    if (!els.list) return;

    if (!keepSelection) {
        setMessage(els.message, "загрузка…");
    }

    try {
        const data = await getWikiClasses();
        deck.classes = Array.isArray(data) ? data : [];
    } catch (error) {
        deck.classes = [];
        setMessage(
            els.message,
            `Не удалось загрузить вики: ${error.message}`,
            true
        );
    }

    if (deck.classes.length === 0) {
        fillClassSelect();
        if (els.list) els.list.replaceChildren();
        setMessage(
            els.message,
            "положи заклинания в папку wiki/spells/level-<уровень>"
        );
        return;
    }

    if (
        !deck.classId ||
        !deck.classes.some((item) => item.id === deck.classId)
    ) {
        deck.classId = deck.classes[0].id;
    }

    fillClassSelect();
    setMessage(els.message, "");
    await loadItems();
}

async function loadItems() {
    if (!deck.classId) {
        deck.items = [];
        renderList();
        return;
    }

    const classId = deck.classId;
    const mode = deck.mode;
    const token = deck.loadToken + 1;
    deck.loadToken = token;

    setMessage(els.message, "загрузка…");

    try {
        const data =
            mode === "features"
                ? await getWikiFeatures(classId)
                : await getWikiSpells(classId);

        if (token !== deck.loadToken) return;
        deck.items = Array.isArray(data) ? data : [];
    } catch (error) {
        if (token !== deck.loadToken) return;
        deck.items = [];
        setMessage(
            els.message,
            `Не удалось загрузить: ${error.message}`,
            true
        );
        renderList();
        return;
    }

    setMessage(els.message, "");
    renderList();
}

function makeSpellRow(item) {
    const row = el("div", "wiki-row");

    const head = el("div", "wiki-row-head");
    const title = el("button", "wiki-note-title", item.name || item.id);
    title.type = "button";
    head.appendChild(title);

    for (const badge of spellBadges(item)) {
        const node = el("span", "spell-badge", badge.text);
        node.title = badge.title;
        head.appendChild(node);
    }

    if (item.error) {
        head.appendChild(el("span", "wiki-row-error", "ошибка формата"));
    }

    row.appendChild(head);

    const meta = el("div", "wiki-row-meta", spellMetaText(item));
    if (item.error) {
        meta.textContent = `${item.error} · ${meta.textContent}`;
    }
    row.appendChild(meta);

    const note = el("div", "wiki-note-body");
    note.hidden = true;
    row.appendChild(note);

    title.addEventListener("click", () => {
        void toggleNote(item.path, note, row, title);
    });

    return row;
}

function makeFeatureRow(item) {
    const row = el("div", "wiki-row");

    const head = el("div", "wiki-row-head");
    const title = el("button", "wiki-note-title", item.name || item.id);
    title.type = "button";
    head.appendChild(title);
    row.appendChild(head);

    if (item.level !== null && item.level !== undefined) {
        row.appendChild(
            el("div", "wiki-row-meta", `${item.level} уровень`)
        );
    }

    const note = el("div", "wiki-note-body");
    note.hidden = true;
    row.appendChild(note);

    title.addEventListener("click", () => {
        void toggleNote(item.path, note, row, title);
    });

    return row;
}

async function toggleNote(path, noteEl, row, title) {
    const willShow = noteEl.hidden;

    if (!willShow) {
        noteEl.hidden = true;
        row.classList.remove("expanded");
        title.classList.remove("active");
        return;
    }

    noteEl.hidden = false;
    row.classList.add("expanded");
    title.classList.add("active");

    if (noteEl.dataset.loaded === "1") return;
    noteEl.textContent = "загрузка…";

    try {
        let note = deck.notes.get(path);
        if (!note) {
            note = await getWikiNote(path);
            deck.notes.set(path, note);
        }
        renderWikiNote(noteEl, note);
        noteEl.dataset.loaded = "1";
    } catch (error) {
        noteEl.replaceChildren(
            el("div", "wiki-note-error", `Не удалось открыть: ${error.message}`)
        );
    }
}

export function renderWikiNote(container, note) {
    container.replaceChildren();

    if (note && note.error) {
        container.appendChild(
            el("div", "wiki-note-error", `Ошибка шапки: ${note.error}`)
        );
    }

    const content = el("div", "wiki-note-content");
    content.innerHTML = renderMarkdown(
        note && typeof note.body === "string" ? note.body : ""
    );
    container.appendChild(content);

    if (note && typeof note.absPath === "string" && note.absPath) {
        const link = el("a", "wiki-obsidian-link", "открыть в Obsidian");
        link.href = `obsidian://open?path=${encodeURIComponent(note.absPath)}`;
        link.rel = "noopener";
        container.appendChild(link);
    }
}

function groupItems(items) {
    const groups = new Map();

    for (const item of items) {
        const level =
            item.level === null || item.level === undefined
                ? null
                : Number(item.level);
        const key = level === null ? "none" : String(level);
        if (!groups.has(key)) {
            groups.set(key, { level, items: [] });
        }
        groups.get(key).items.push(item);
    }

    const list = Array.from(groups.values());
    list.sort((a, b) => {
        if (a.level === null) return 1;
        if (b.level === null) return -1;
        return a.level - b.level;
    });
    return list;
}

function renderList() {
    if (!els.list) return;
    els.list.replaceChildren();

    if (deck.classes.length === 0) return;

    const needle = deck.search.trim().toLocaleLowerCase("ru");

    const filtered = deck.items.filter((item) => {
        const name = String(item.name || item.id || "");
        return name.toLocaleLowerCase("ru").includes(needle);
    });

    if (filtered.length === 0) {
        els.list.appendChild(
            el(
                "div",
                "wiki-empty",
                deck.mode === "features"
                    ? "способностей нет"
                    : "заклинаний нет"
            )
        );
        return;
    }

    for (const group of groupItems(filtered)) {
        const details = document.createElement("details");
        details.className = "wiki-group";
        details.open = true;

        const summary = document.createElement("summary");
        summary.textContent = levelTitle(group.level, {
            cantrips: deck.mode === "spells",
        });
        details.appendChild(summary);

        for (const item of group.items) {
            details.appendChild(
                deck.mode === "features"
                    ? makeFeatureRow(item)
                    : makeSpellRow(item)
            );
        }

        els.list.appendChild(details);
    }
}

/** Инициализация вкладки «Вики». Вызывается один раз из master.js. */
export function initWikiDeck() {
    if (deck.initialized) return;
    deck.initialized = true;

    initDom();
    if (!els.list) return;

    bindEvents();
    void loadClasses();
}

// ---------------------------------------------------------------------------
// Самопроверка парсера шапки
// ---------------------------------------------------------------------------

function runWikiSelfTest() {
    let passed = 0;
    let failed = 0;

    const check = (condition, message) => {
        if (condition) {
            passed += 1;
            console.log(`OK: ${message}`);
        } else {
            failed += 1;
            console.error(`FAIL: ${message}`);
        }
    };

    const parsed = parseWikiFrontmatter(`---
# комментарий
id: test-spell # хвостовой комментарий
name: "Пример"
level: 2
concentration: true
ritual: false
classes: [cleric, "rogue"]
tags:
  - fire
  - damage
unknown_key: keep
---

# Текст
Строка`);

    check(parsed.error === null, "шапка разбирается без ошибки");
    check(parsed.meta.id === "test-spell", "id и комментарий");
    check(parsed.meta.name === "Пример", "кавычки снимаются");
    check(parsed.meta.level === 2, "число");
    check(parsed.meta.concentration === true, "true");
    check(parsed.meta.ritual === false, "false");
    check(
        Array.isArray(parsed.meta.classes) &&
            parsed.meta.classes.length === 2 &&
            parsed.meta.classes[1] === "rogue",
        "список [a, b]"
    );
    check(
        Array.isArray(parsed.meta.tags) &&
            parsed.meta.tags.includes("fire"),
        "блочный список"
    );
    check(parsed.meta.unknown_key === "keep", "неизвестный ключ");
    check(parsed.body.startsWith("# Текст"), "текст без шапки");

    const broken = parseWikiFrontmatter("---\nname: x\n");
    check(
        typeof broken.error === "string" && broken.error.length > 0,
        "битая шапка даёт ошибку"
    );

    console.log(
        `Wiki self-test: ${passed} passed, ${failed} failed`
    );
    return failed === 0;
}

if (typeof window !== "undefined") {
    window.__wikiSelfTest = runWikiSelfTest;
}
