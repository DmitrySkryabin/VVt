// Чистые функции ручного тумана войны.
// Формат: { enabled: boolean, revealed: { "y": [[x1, x2], ...] } }
// Ключ — номер строки клеток, интервалы включительные, отсортированы,
// не пересекаются и не соприкасаются. Всё вне revealed считается закрытым.

const FOG_DEFAULT = Object.freeze({
    enabled: false,
    revealed: Object.freeze({}),
});

function toInteger(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.round(number) : null;
}

function parseCell(cell) {
    let x;
    let y;

    if (Array.isArray(cell)) {
        x = Number(cell[0]);
        y = Number(cell[1]);
    } else if (cell && typeof cell === "object") {
        x = Number(cell.x);
        y = Number(cell.y);
    } else {
        return null;
    }

    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x: Math.round(x), y: Math.round(y) };
}

function normalizeRow(intervals) {
    if (!Array.isArray(intervals)) return [];

    const cleaned = [];

    for (const interval of intervals) {
        if (!Array.isArray(interval) || interval.length < 2) continue;

        let x1 = toInteger(interval[0]);
        let x2 = toInteger(interval[1]);
        if (x1 === null || x2 === null) continue;

        if (x1 > x2) [x1, x2] = [x2, x1];
        cleaned.push([x1, x2]);
    }

    cleaned.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

    const result = [];

    for (const [start, end] of cleaned) {
        if (result.length === 0) {
            result.push([start, end]);
            continue;
        }

        const current = result[result.length - 1];
        // Объединяем и соприкасающиеся интервалы: [1,2] и [3,4] -> [1,4]
        if (start <= current[1] + 1) {
            if (end > current[1]) current[1] = end;
        } else {
            result.push([start, end]);
        }
    }

    return result;
}

/**
 * Нормализует объект revealed: целые ключи строк, объединённые интервалы,
 * отсортированные строки. Неизвестные поля не участвуют.
 */
export function normalizeRevealed(revealed) {
    const source =
        revealed && typeof revealed === "object" ? revealed : {};

    const rows = new Map();

    for (const [rawY, intervals] of Object.entries(source)) {
        const y = toInteger(rawY);
        if (y === null) continue;

        const row = normalizeRow(intervals);
        if (row.length === 0) continue;

        const key = String(y);
        if (rows.has(key)) {
            rows.set(key, normalizeRow([...rows.get(key), ...row]));
        } else {
            rows.set(key, row);
        }
    }

    const result = {};
    const keys = [...rows.keys()].sort(
        (a, b) => Number(a) - Number(b)
    );

    for (const key of keys) {
        result[key] = rows.get(key);
    }

    return result;
}

/** Приводит туман к полному виду, сохраняя неизвестные поля. */
export function normalizeFog(fog) {
    const source = fog && typeof fog === "object" ? fog : {};

    return {
        ...source,
        enabled: Boolean(source.enabled),
        revealed: normalizeRevealed(source.revealed),
    };
}

/**
 * Открыта ли клетка по данным тумана.
 * Флаг enabled здесь не проверяется: его учитывает отрисовка.
 */
export function isRevealed(fog, x, y) {
    const cx = Number(x);
    const cy = Number(y);
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) return false;

    const cellX = Math.floor(cx);
    const cellY = Math.floor(cy);
    const revealed = fog && fog.revealed;

    if (!revealed || typeof revealed !== "object") return false;

    const row = revealed[String(cellY)];
    if (!Array.isArray(row)) return false;

    for (const interval of row) {
        if (!Array.isArray(interval) || interval.length < 2) continue;

        const start = Number(interval[0]);
        const end = Number(interval[1]);
        if (
            Number.isFinite(start) &&
            Number.isFinite(end) &&
            cellX >= start &&
            cellX <= end
        ) {
            return true;
        }
    }

    return false;
}

/**
 * Открывает переданные клетки. cells — массив {x,y} или [x,y].
 * Возвращает новый объект тумана, вход не изменяется.
 */
export function revealCells(fog, cells) {
    const source = normalizeFog(fog);
    if (!Array.isArray(cells) || cells.length === 0) {
        return source;
    }

    const rows = new Map();
    for (const [key, intervals] of Object.entries(source.revealed)) {
        rows.set(key, intervals.map((interval) => interval.slice()));
    }

    let changed = false;

    for (const cell of cells) {
        const parsed = parseCell(cell);
        if (!parsed) continue;

        const key = String(parsed.y);
        const row = rows.get(key) || [];
        row.push([parsed.x, parsed.x]);
        rows.set(key, row);
        changed = true;
    }

    if (!changed) return source;

    return normalizeFog({
        ...source,
        revealed: Object.fromEntries(rows),
    });
}

/**
 * Закрывает переданные клетки, при необходимости разрезая интервалы.
 * Возвращает новый объект тумана, вход не изменяется.
 */
export function hideCells(fog, cells) {
    const source = normalizeFog(fog);
    if (!Array.isArray(cells) || cells.length === 0) {
        return source;
    }

    const hiddenByRow = new Map();
    for (const cell of cells) {
        const parsed = parseCell(cell);
        if (!parsed) continue;

        const key = String(parsed.y);
        const row = hiddenByRow.get(key) || new Set();
        row.add(parsed.x);
        hiddenByRow.set(key, row);
    }

    if (hiddenByRow.size === 0) return source;

    const revealed = {};
    let changed = false;

    for (const [key, intervals] of Object.entries(source.revealed)) {
        const hidden = hiddenByRow.get(key);
        if (!hidden || hidden.size === 0) {
            revealed[key] = intervals.map((interval) => interval.slice());
            continue;
        }

        const nextRow = [];

        for (const [start, end] of intervals) {
            const hiddenInside = [...hidden]
                .filter((x) => x >= start && x <= end)
                .sort((a, b) => a - b);

            if (hiddenInside.length === 0) {
                nextRow.push([start, end]);
                continue;
            }

            changed = true;
            let cursor = start;

            for (const x of hiddenInside) {
                if (x >= cursor) {
                    if (x > cursor) nextRow.push([cursor, x - 1]);
                    cursor = x + 1;
                }
            }

            if (cursor <= end) nextRow.push([cursor, end]);
        }

        if (nextRow.length > 0) {
            revealed[key] = nextRow;
        }
    }

    if (!changed) return source;

    return normalizeFog({ ...source, revealed });
}

/** Открывает все клетки сетки размером gridW x gridH. */
export function revealAll(fog, gridW, gridH) {
    const source = fog && typeof fog === "object" ? fog : {};
    const width = Math.floor(Number(gridW));
    const height = Math.floor(Number(gridH));

    if (
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        width <= 0 ||
        height <= 0
    ) {
        return normalizeFog({ ...source, revealed: {} });
    }

    const revealed = {};
    for (let y = 0; y < height; y += 1) {
        revealed[String(y)] = [[0, width - 1]];
    }

    return normalizeFog({ ...source, revealed });
}

/** Закрывает все клетки. */
export function hideAll(fog) {
    const source = fog && typeof fog === "object" ? fog : {};
    return normalizeFog({ ...source, revealed: {} });
}

/**
 * Размер сетки в клетках по размеру картинки и параметрам сетки.
 * Используется для кисти, «открыть всё» и отрисовки тумана.
 */
export function getGridCellCount(imageWidth, imageHeight, grid) {
    const width = Number(imageWidth);
    const height = Number(imageHeight);
    const size = Number(grid && grid.size);
    const offsetX = Number(grid && grid.offsetX);
    const offsetY = Number(grid && grid.offsetY);

    if (!(width > 0) || !(height > 0) || !(size > 0)) {
        return { width: 0, height: 0 };
    }

    const ox = Number.isFinite(offsetX) ? offsetX : 0;
    const oy = Number.isFinite(offsetY) ? offsetY : 0;

    return {
        width: Math.max(0, Math.ceil((width - ox) / size)),
        height: Math.max(0, Math.ceil((height - oy) / size)),
    };
}

/** Значение по умолчанию для сцен без тумана. */
export function defaultFog() {
    return normalizeFog(FOG_DEFAULT);
}

// ---------------------------------------------------------------------------
// Самопроверки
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

    const source = {
        enabled: 1,
        revealed: {
            "2": [
                [5, 3],
                [8, 9],
                [10, 10],
                [4, 4],
            ],
            "1": [[0, 0]],
            bad: [[1, 2]],
            "4": [],
        },
        extra: "keep",
    };
    const sourceSnapshot = JSON.stringify(source);
    const fog = normalizeFog(source);

    check(
        fog.enabled === true &&
            fog.extra === "keep" &&
            Object.keys(fog.revealed).length === 2 &&
            fog.revealed["2"].length === 2 &&
            fog.revealed["2"][0][0] === 3 &&
            fog.revealed["2"][0][1] === 5 &&
            fog.revealed["2"][1][0] === 8 &&
            fog.revealed["2"][1][1] === 10,
        "normalizeFog объединяет и сортирует интервалы, сохраняет поля"
    );
    check(
        JSON.stringify(source) === sourceSnapshot,
        "normalizeFog не изменяет входные данные"
    );

    check(
        isRevealed(fog, 3, 2) &&
            isRevealed(fog, 10, 2) &&
            !isRevealed(fog, 6, 2) &&
            isRevealed(fog, 0, 1) &&
            !isRevealed(fog, 0, 3),
        "isRevealed проверяет попадание в интервалы"
    );

    const revealed = revealCells(fog, [
        { x: 6, y: 2 },
        { x: 7, y: 2 },
        [11, 2],
    ]);

    check(
        revealed.revealed["2"].length === 1 &&
            revealed.revealed["2"][0][0] === 3 &&
            revealed.revealed["2"][0][1] === 11 &&
            revealed.enabled === true,
        "revealCells открывает клетки и объединяет интервалы"
    );
    check(
        JSON.stringify(fog) ===
            JSON.stringify(normalizeFog(source)),
        "revealCells не изменяет исходный туман"
    );

    const hidden = hideCells(revealed, [
        { x: 5, y: 2 },
        { x: 8, y: 2 },
    ]);

    check(
        hidden.revealed["2"].length === 3 &&
            hidden.revealed["2"][0][0] === 3 &&
            hidden.revealed["2"][0][1] === 4 &&
            hidden.revealed["2"][1][0] === 6 &&
            hidden.revealed["2"][1][1] === 7 &&
            hidden.revealed["2"][2][0] === 9 &&
            hidden.revealed["2"][2][1] === 11,
        "hideCells разрезает интервалы вокруг закрытых клеток"
    );

    const unchanged = hideCells(hidden, [{ x: 100, y: 2 }]);
    check(
        JSON.stringify(unchanged) === JSON.stringify(hidden),
        "hideCells не трогает туман, если клетки уже закрыты"
    );

    const all = revealAll(defaultFog(), 4, 3);
    check(
        Object.keys(all.revealed).length === 3 &&
            isRevealed(all, 3, 2) &&
            !isRevealed(all, 4, 2) &&
            all.enabled === false,
        "revealAll открывает сетку 4x3"
    );

    const none = hideAll({
        enabled: true,
        revealed: all.revealed,
        keep: 1,
    });
    check(
        Object.keys(none.revealed).length === 0 &&
            none.enabled === true &&
            none.keep === 1,
        "hideAll закрывает всё и сохраняет флаг и поля"
    );

    const count = getGridCellCount(3850, 3290, {
        size: 70,
        offsetX: 0,
        offsetY: 0,
    });
    check(
        count.width === 55 && count.height === 47,
        "getGridCellCount считает клетки по картинке и размеру сетки"
    );

    const empty = defaultFog();
    check(
        empty.enabled === false &&
            Object.keys(empty.revealed).length === 0 &&
            !isRevealed(empty, 0, 0),
        "Старая сцена без fog даёт выключенный пустой туман"
    );

    console.log(
        `Fog self-test: ${passed} passed, ${failed} failed`
    );
    return failed === 0;
}

if (typeof window !== "undefined") {
    window.__fogSelfTest = runSelfTests;
}
