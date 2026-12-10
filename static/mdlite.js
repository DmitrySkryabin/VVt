// Небольшой безопасный markdown-рендер для заметок вики.
// Весь текст экранируется: HTML и скрипты из файлов не исполняются.
// Поддержано: заголовки, абзацы, переносы, **жирный**, *курсив*,
// ~~зачёркнутый~~, код, списки, цитаты, hr, простые таблицы,
// [[ссылки]] как текст и ![[картинки]] как курсивное имя файла.

const ESCAPE_MAP = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
};

function escapeHtml(text) {
    return String(text).replace(
        /[&<>"']/g,
        (char) => ESCAPE_MAP[char]
    );
}

// Инлайн-разметка. Сначала экранируем, потом расставляем теги.
function renderInline(raw) {
    let text = escapeHtml(raw);

    // Код прячем в плейсхолдеры, чтобы внутри него не работала разметка
    const codes = [];
    text = text.replace(/`([^`\n]+)`/g, (_match, code) => {
        codes.push(code);
        return `\u0000C${codes.length - 1}\u0000`;
    });

    // ![[картинка.png]] — курсивное имя файла без вставки картинки
    text = text.replace(
        /!\[\[([^\]\n]+)\]\]/g,
        (_match, name) => `<em class="md-embed">${name}</em>`
    );

    // [[заметка]] — обычный текст без перехода
    text = text.replace(
        /\[\[([^\]\n]+)\]\]/g,
        (_match, name) => name
    );

    text = text.replace(
        /\*\*([^*\n]+)\*\*/g,
        "<strong>$1</strong>"
    );
    text = text.replace(
        /~~([^~\n]+)~~/g,
        "<del>$1</del>"
    );
    text = text.replace(
        /(^|[^*])\*([^*\n]+)\*/g,
        "$1<em>$2</em>"
    );

    text = text.replace(
        /\u0000C(\d+)\u0000/g,
        (_match, index) => `<code>${codes[Number(index)]}</code>`
    );

    return text;
}

function splitTableRow(line) {
    let text = line.trim();
    if (text.startsWith("|")) text = text.slice(1);
    if (text.endsWith("|")) text = text.slice(0, -1);
    return text.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line) {
    if (typeof line !== "string") return false;
    if (!line.trim().startsWith("|")) return false;
    const cells = splitTableRow(line);
    return (
        cells.length > 0 &&
        cells.every((cell) => /^:?-{3,}:?$/.test(cell))
    );
}

function isHeading(line) {
    return /^ {0,3}#{1,6}\s+/.test(line);
}

function isHr(line) {
    return /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line);
}

function isQuote(line) {
    return /^\s{0,3}>/.test(line);
}

function isListItem(line) {
    return /^\s*(?:[-*+]|\d+\.)\s+/.test(line);
}

function isTableStart(lines, index) {
    return (
        index + 1 < lines.length &&
        lines[index].trim().startsWith("|") &&
        isTableSeparator(lines[index + 1])
    );
}

function isBlockBoundary(lines, index) {
    const line = lines[index];
    if (!line.trim()) return true;
    if (isHeading(line)) return true;
    if (isHr(line)) return true;
    if (isQuote(line)) return true;
    if (isListItem(line)) return true;
    if (isTableStart(lines, index)) return true;
    return false;
}

function renderHeading(line) {
    const match = line.match(/^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/);
    if (!match) return null;
    const level = match[1].length;
    return `<h${level}>${renderInline(match[2] || "")}</h${level}>`;
}

function renderQuote(lines, start) {
    const parts = [];
    let index = start;

    while (index < lines.length && isQuote(lines[index])) {
        parts.push(lines[index].replace(/^\s{0,3}>\s?/, ""));
        index += 1;
    }

    const inner = renderInline(parts.join("\n")).replace(
        /\n/g,
        "<br>"
    );
    return {
        html: `<blockquote>${inner}</blockquote>`,
        next: index,
    };
}

function renderTable(lines, start) {
    const header = splitTableRow(lines[start]);
    const rows = [];
    let index = start + 2;

    while (
        index < lines.length &&
        lines[index].trim().startsWith("|")
    ) {
        rows.push(splitTableRow(lines[index]));
        index += 1;
    }

    const headHtml = header
        .map((cell) => `<th>${renderInline(cell)}</th>`)
        .join("");

    const bodyHtml = rows
        .map((row) => {
            const cells = header.map(
                (_head, cellIndex) =>
                    `<td>${renderInline(row[cellIndex] || "")}</td>`
            );
            return `<tr>${cells.join("")}</tr>`;
        })
        .join("");

    return {
        html:
            "<table><thead><tr>" +
            headHtml +
            "</tr></thead><tbody>" +
            bodyHtml +
            "</tbody></table>",
        next: index,
    };
}

function renderList(lines, start) {
    const rows = [];
    let index = start;

    while (index < lines.length) {
        const match = lines[index].match(
            /^(\s*)([-*+]|\d+\.)\s+(.*)$/
        );
        if (!match) break;

        const indent = match[1].replace(/\t/g, "  ").length;
        rows.push({
            indent,
            ordered: /^\d+\.$/.test(match[2]),
            text: match[3],
        });
        index += 1;
    }

    const top = [];
    for (const row of rows) {
        if (top.length === 0 || row.indent === 0) {
            top.push({ ...row, children: [] });
        } else {
            top[top.length - 1].children.push(row);
        }
    }

    const renderItems = (items) => {
        const ordered = Boolean(items[0] && items[0].ordered);
        const tag = ordered ? "ol" : "ul";
        const html = items
            .map((item) => {
                let inner = renderInline(item.text);
                if (item.children && item.children.length > 0) {
                    inner += renderItems(item.children);
                }
                return `<li>${inner}</li>`;
            })
            .join("");
        return `<${tag}>${html}</${tag}>`;
    };

    return {
        html: renderItems(top),
        next: index,
    };
}

function renderParagraph(lines, start) {
    const parts = [];
    let index = start;

    while (
        index < lines.length &&
        !isBlockBoundary(lines, index)
    ) {
        parts.push(lines[index].trim());
        index += 1;
    }

    if (parts.length === 0) {
        // На всякий случай не зацикливаемся на нераспознанной строке
        return {
            html: `<p>${renderInline(lines[start] || "")}</p>`,
            next: start + 1,
        };
    }

    return {
        html: `<p>${renderInline(parts.join("\n")).replace(
            /\n/g,
            "<br>"
        )}</p>`,
        next: index,
    };
}

/**
 * Рендерит markdown в безопасный HTML.
 * Возвращает строку с тегами только из этого модуля.
 */
export function renderMarkdown(source) {
    if (typeof source !== "string" || source === "") {
        return "";
    }

    const lines = source
        .replace(/\r\n?/g, "\n")
        .split("\n");
    const output = [];
    let index = 0;

    while (index < lines.length) {
        const line = lines[index];

        if (!line.trim()) {
            index += 1;
            continue;
        }

        if (isHr(line)) {
            output.push("<hr>");
            index += 1;
            continue;
        }

        if (isHeading(line)) {
            output.push(renderHeading(line));
            index += 1;
            continue;
        }

        if (isQuote(line)) {
            const quote = renderQuote(lines, index);
            output.push(quote.html);
            index = quote.next;
            continue;
        }

        if (isTableStart(lines, index)) {
            const table = renderTable(lines, index);
            output.push(table.html);
            index = table.next;
            continue;
        }

        if (isListItem(line)) {
            const list = renderList(lines, index);
            output.push(list.html);
            index = list.next;
            continue;
        }

        const paragraph = renderParagraph(lines, index);
        output.push(paragraph.html);
        index = paragraph.next;
    }

    return output.join("\n");
}

// ---------------------------------------------------------------------------
// Самопроверка
// ---------------------------------------------------------------------------

function runSelfTests() {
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

    const html = renderMarkdown(
        "# Заголовок\n\n" +
            "- один\n" +
            "- **два**\n\n" +
            "| a | b |\n| --- | --- |\n| 1 | 2 |\n\n" +
            "Абзац с *курсивом* и ~~зачёркнутым~~.\n\n" +
            "<script>alert(1)</script>\n\n" +
            "[[ссылка]] и ![[картинка.png]]"
    );

    check(html.includes("<h1>Заголовок</h1>"), "заголовок");
    check(html.includes("<ul>") && html.includes("<li>"), "список");
    check(html.includes("<table>") && html.includes("<th>"), "таблица");
    check(html.includes("<strong>два</strong>"), "жирный");
    check(html.includes("<em>курсивом</em>"), "курсив");
    check(html.includes("<del>зачёркнутым</del>"), "зачёркнутый");
    check(
        html.includes("&lt;script&gt;") && !html.includes("<script>"),
        "HTML и script экранируются"
    );
    check(
        html.includes("ссылка") &&
            !html.includes("[["),
        "[[ссылки]] без перехода"
    );
    check(
        html.includes('md-embed') &&
            html.includes("картинка.png"),
        "![[картинка]] как имя файла"
    );

    console.log(
        `Markdown self-test: ${passed} passed, ${failed} failed`
    );
    return failed === 0;
}

if (typeof window !== "undefined") {
    window.__mdSelfTest = runSelfTests;
}
