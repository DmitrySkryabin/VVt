// Чистые функции для стен, клеток и радиуса хода.
// Никакого DOM — модуль можно использовать в тестах и рендере.

const CELL_COST_FEET = 5;

// ---------------------------------------------------------------------------
// Стены
// ---------------------------------------------------------------------------

/**
 * Нормализует стены: целые координаты, x1<=x2, y1<=y2, только горизонтальные
 * и вертикальные отрезки, без нулевой длины. Перекрывающиеся и соседние
 * отрезки на одной линии объединяются.
 */
export function normalizeWalls(walls) {
    if (!Array.isArray(walls)) return [];

    const horizontal = new Map(); // y -> [[x1, x2], ...]
    const vertical = new Map(); // x -> [[y1, y2], ...]

    for (const wall of walls) {
        if (!wall || typeof wall !== "object") continue;

        let x1 = Math.round(Number(wall.x1));
        let y1 = Math.round(Number(wall.y1));
        let x2 = Math.round(Number(wall.x2));
        let y2 = Math.round(Number(wall.y2));

        if (![x1, y1, x2, y2].every(Number.isFinite)) continue;

        if (x1 > x2) [x1, x2] = [x2, x1];
        if (y1 > y2) [y1, y2] = [y2, y1];

        if (x1 === x2 && y1 === y2) continue;

        if (y1 === y2) {
            const list = horizontal.get(y1) || [];
            list.push([x1, x2]);
            horizontal.set(y1, list);
        } else if (x1 === x2) {
            const list = vertical.get(x1) || [];
            list.push([y1, y2]);
            vertical.set(x1, list);
        }
        // Диагональные стены не поддерживаются и отбрасываются
    }

    const result = [];

    for (const [y, intervals] of horizontal) {
        intervals.sort((a, b) => a[0] - b[0]);
        let current = null;

        for (const [start, end] of intervals) {
            if (!current) {
                current = [start, end];
                continue;
            }

            if (start <= current[1]) {
                current[1] = Math.max(current[1], end);
            } else {
                result.push({
                    x1: current[0],
                    y1: y,
                    x2: current[1],
                    y2: y,
                });
                current = [start, end];
            }
        }

        if (current) {
            result.push({
                x1: current[0],
                y1: y,
                x2: current[1],
                y2: y,
            });
        }
    }

    for (const [x, intervals] of vertical) {
        intervals.sort((a, b) => a[0] - b[0]);
        let current = null;

        for (const [start, end] of intervals) {
            if (!current) {
                current = [start, end];
                continue;
            }

            if (start <= current[1]) {
                current[1] = Math.max(current[1], end);
            } else {
                result.push({
                    x1: x,
                    y1: current[0],
                    x2: x,
                    y2: current[1],
                });
                current = [start, end];
            }
        }

        if (current) {
            result.push({
                x1: x,
                y1: current[0],
                x2: x,
                y2: current[1],
            });
        }
    }

    result.sort((a, b) => {
        const aHorizontal = a.y1 === a.y2;
        const bHorizontal = b.y1 === b.y2;

        if (aHorizontal !== bHorizontal) return aHorizontal ? -1 : 1;
        if (aHorizontal) {
            return a.y1 - b.y1 || a.x1 - b.x1;
        }
        return a.x1 - b.x1 || a.y1 - b.y1;
    });

    return result;
}

/**
 * Заблокировано ли ребро сетки между двумя соседними узлами.
 * Координаты — узлы (целые), ребро должно быть горизонтальным или
 * вертикальным и длиной в одну клетку.
 */
export function edgeBlocked(walls, ax, ay, bx, by) {
    return edgeBlockedNormalized(
        normalizeWalls(walls),
        ax,
        ay,
        bx,
        by
    );
}

function edgeBlockedNormalized(normalized, ax, ay, bx, by) {
    if (ay === by) {
        if (Math.abs(ax - bx) !== 1) return false;

        const left = Math.min(ax, bx);
        return normalized.some(
            (wall) =>
                wall.y1 === wall.y2 &&
                wall.y1 === ay &&
                wall.x1 <= left &&
                wall.x2 >= left + 1
        );
    }

    if (ax === bx) {
        if (Math.abs(ay - by) !== 1) return false;

        const top = Math.min(ay, by);
        return normalized.some(
            (wall) =>
                wall.x1 === wall.x2 &&
                wall.x1 === ax &&
                wall.y1 <= top &&
                wall.y2 >= top + 1
        );
    }

    return false;
}

/**
 * Удаляет одно ребро (между двумя соседними узлами) из стен.
 * Длинный отрезок при необходимости разрезается на два.
 */
export function removeWallEdge(walls, ax, ay, bx, by) {
    const normalized = normalizeWalls(walls);
    const horizontalEdge =
        ay === by && Math.abs(ax - bx) === 1;
    const verticalEdge =
        ax === bx && Math.abs(ay - by) === 1;

    if (!horizontalEdge && !verticalEdge) return normalized;

    const result = [];

    if (horizontalEdge) {
        const y = ay;
        const start = Math.min(ax, bx);
        const end = start + 1;

        for (const wall of normalized) {
            if (
                wall.y1 === wall.y2 &&
                wall.y1 === y &&
                wall.x1 <= start &&
                wall.x2 >= end
            ) {
                if (wall.x1 < start) {
                    result.push({
                        x1: wall.x1,
                        y1: y,
                        x2: start,
                        y2: y,
                    });
                }
                if (end < wall.x2) {
                    result.push({
                        x1: end,
                        y1: y,
                        x2: wall.x2,
                        y2: y,
                    });
                }
            } else {
                result.push(wall);
            }
        }
    } else {
        const x = ax;
        const start = Math.min(ay, by);
        const end = start + 1;

        for (const wall of normalized) {
            if (
                wall.x1 === wall.x2 &&
                wall.x1 === x &&
                wall.y1 <= start &&
                wall.y2 >= end
            ) {
                if (wall.y1 < start) {
                    result.push({
                        x1: x,
                        y1: wall.y1,
                        x2: x,
                        y2: start,
                    });
                }
                if (end < wall.y2) {
                    result.push({
                        x1: x,
                        y1: end,
                        x2: x,
                        y2: wall.y2,
                    });
                }
            } else {
                result.push(wall);
            }
        }
    }

    return normalizeWalls(result);
}

// ---------------------------------------------------------------------------
// Проходимость клеток
// ---------------------------------------------------------------------------

function cellStepBlocked(normalized, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;

    // Шаг по стороне
    if (dx === 0 && Math.abs(dy) === 1) {
        const edgeY = Math.max(ay, by);
        return edgeBlockedNormalized(
            normalized,
            ax,
            edgeY,
            ax + 1,
            edgeY
        );
    }

    if (dy === 0 && Math.abs(dx) === 1) {
        const edgeX = Math.max(ax, bx);
        return edgeBlockedNormalized(
            normalized,
            edgeX,
            ay,
            edgeX,
            ay + 1
        );
    }

    // Диагональ: нельзя срезать угол, если один из двух
    // «обходных» путей по сторонам заблокирован
    if (Math.abs(dx) === 1 && Math.abs(dy) === 1) {
        const byX = cellStepBlocked(
            normalized,
            ax,
            ay,
            ax + dx,
            ay
        );
        const byY = cellStepBlocked(
            normalized,
            ax,
            ay,
            ax,
            ay + dy
        );
        if (byX || byY) return true;

        // Общий узел диагонали: если у целевой клетки обе стороны,
        // сходящиеся в этом узле, закрыты стенами, это сплошной стык
        // стен. Проскользнуть сквозь него по диагонали нельзя — иначе
        // радиус «протекает» наружу через внешние углы подземелья.
        const sharedEdgeY = dy > 0 ? by : by + 1;
        const sharedHorizontalBlocked = edgeBlockedNormalized(
            normalized,
            bx,
            sharedEdgeY,
            bx + 1,
            sharedEdgeY
        );

        const sharedEdgeX = dx > 0 ? bx : bx + 1;
        const sharedVerticalBlocked = edgeBlockedNormalized(
            normalized,
            sharedEdgeX,
            by,
            sharedEdgeX,
            by + 1
        );

        return sharedHorizontalBlocked && sharedVerticalBlocked;
    }

    return false;
}

class MinHeap {
    constructor() {
        this.items = [];
    }

    get size() {
        return this.items.length;
    }

    push(item) {
        const items = this.items;
        items.push(item);
        let index = items.length - 1;

        while (index > 0) {
            const parent = Math.floor((index - 1) / 2);
            if (items[parent].cost <= item.cost) break;
            items[index] = items[parent];
            index = parent;
        }
        items[index] = item;
    }

    pop() {
        const items = this.items;
        if (items.length === 0) return null;

        const result = items[0];
        const last = items.pop();

        if (items.length > 0) {
            let index = 0;

            while (true) {
                const left = index * 2 + 1;
                const right = left + 1;
                if (left >= items.length) break;

                let child = left;
                if (
                    right < items.length &&
                    items[right].cost < items[left].cost
                ) {
                    child = right;
                }

                if (items[child].cost >= last.cost) break;

                items[index] = items[child];
                index = child;
            }

            items[index] = last;
        }

        return result;
    }
}

/** Ключ клетки для Map. */
export function cellKey(x, y) {
    return `${x},${y}`;
}

/** Разбор ключа клетки. */
export function parseCellKey(key) {
    const [x, y] = key.split(",").map(Number);
    return { x, y };
}

/**
 * Достижимые клетки за maxFeet футов.
 * Возвращает Map: ключ "x,y" -> минимальная стоимость в футах.
 * startCell — клетка токена {x, y}.
 * diagonals — "simple" (5 фт за диагональ) или "alternate" (5/10...).
 */
export function reachableCells(
    walls,
    startCell,
    maxFeet,
    diagonals = "simple"
) {
    const normalized = normalizeWalls(walls);

    const startX = Math.floor(Number(startCell && startCell.x));
    const startY = Math.floor(Number(startCell && startCell.y));
    if (!Number.isFinite(startX) || !Number.isFinite(startY)) {
        return new Map();
    }

    const maxCost = Math.max(0, Number(maxFeet) || 0);
    const mode =
        diagonals === "alternate" ? "alternate" : "simple";

    const cells = new Map();
    const distances = new Map();
    const heap = new MinHeap();

    const startState = `${startX},${startY},0`;
    distances.set(startState, 0);
    heap.push({
        cost: 0,
        x: startX,
        y: startY,
        parity: 0,
        state: startState,
    });

    const directions = [
        [-1, 0],
        [1, 0],
        [0, -1],
        [0, 1],
        [-1, -1],
        [-1, 1],
        [1, -1],
        [1, 1],
    ];

    while (heap.size > 0) {
        const current = heap.pop();
        if (!current) break;

        if (distances.get(current.state) !== current.cost) {
            continue;
        }
        if (current.cost > maxCost) break;

        const key = cellKey(current.x, current.y);
        const previous = cells.get(key);
        if (previous === undefined || current.cost < previous) {
            cells.set(key, current.cost);
        }

        for (const [dx, dy] of directions) {
            const nx = current.x + dx;
            const ny = current.y + dy;

            if (
                cellStepBlocked(
                    normalized,
                    current.x,
                    current.y,
                    nx,
                    ny
                )
            ) {
                continue;
            }

            const isDiagonal = dx !== 0 && dy !== 0;
            let stepCost = CELL_COST_FEET;
            let nextParity = current.parity;

            if (isDiagonal && mode === "alternate") {
                stepCost = current.parity === 0 ? 5 : 10;
                nextParity = current.parity === 0 ? 1 : 0;
            }

            const nextCost = current.cost + stepCost;
            if (nextCost > maxCost) continue;

            const state = `${nx},${ny},${nextParity}`;
            const known = distances.get(state);
            if (known !== undefined && known <= nextCost) continue;

            distances.set(state, nextCost);
            heap.push({
                cost: nextCost,
                x: nx,
                y: ny,
                parity: nextParity,
                state,
            });
        }
    }

    return cells;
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

    // Нормализация и объединение
    const normalized = normalizeWalls([
        { x1: 2, y1: 1, x2: 0, y2: 1 },
        { x1: 2, y1: 1, x2: 4, y2: 1 },
        { x1: 3, y1: 0, x2: 3, y2: 2 },
        { x1: 0, y1: 0, x2: 0, y2: 0 },
        { x1: 1, y1: 1, x2: 2, y2: 2 },
    ]);
    check(
        normalized.length === 2 &&
            normalized[0].x1 === 0 &&
            normalized[0].x2 === 4 &&
            normalized[1].x1 === 3 &&
            normalized[1].y2 === 2,
        "normalizeWalls объединяет соседние и отбрасывает диагонали"
    );

    // Блокировка ребра стеной
    const wall = [{ x1: 1, y1: 0, x2: 1, y2: 5 }];
    check(
        edgeBlocked(wall, 1, 2, 1, 3) === true,
        "edgeBlocked: ребро внутри вертикальной стены"
    );
    check(
        edgeBlocked(wall, 1, 5, 1, 6) === false,
        "edgeBlocked: ребро за концом стены"
    );

    // Пустое поле: старт + 8 соседей за 5 фт
    const emptySimple = reachableCells([], { x: 0, y: 0 }, 5, "simple");
    check(
        emptySimple.size === 9 &&
            emptySimple.get(cellKey(0, 0)) === 0 &&
            emptySimple.get(cellKey(1, 1)) === 5,
        "reachableCells: 9 клеток на пустом поле за 5 фт"
    );

    // Срез угла запрещён
    const cornerWalls = [{ x1: 1, y1: 0, x2: 1, y2: 1 }];
    const cornerCells = reachableCells(
        cornerWalls,
        { x: 0, y: 0 },
        5,
        "simple"
    );
    check(
        !cornerCells.has(cellKey(1, 1)) &&
            cornerCells.has(cellKey(1, 0)) === false &&
            cornerCells.has(cellKey(0, 1)) === true,
        "reachableCells: нельзя срезать угол стены"
    );

    // Сплошной стык стен у общего узла диагонали
    // (частый случай на внешней границе подземелья).
    // Проверяем все четыре диагональных направления.
    const farCornerCases = [
        {
            start: { x: 0, y: 0 },
            walls: [
                { x1: 1, y1: 1, x2: 2, y2: 1 },
                { x1: 1, y1: 1, x2: 1, y2: 2 },
            ],
        },
        {
            start: { x: 2, y: 0 },
            walls: [
                { x1: 1, y1: 1, x2: 2, y2: 1 },
                { x1: 2, y1: 1, x2: 2, y2: 2 },
            ],
        },
        {
            start: { x: 0, y: 2 },
            walls: [
                { x1: 1, y1: 2, x2: 2, y2: 2 },
                { x1: 1, y1: 1, x2: 1, y2: 2 },
            ],
        },
        {
            start: { x: 2, y: 2 },
            walls: [
                { x1: 1, y1: 2, x2: 2, y2: 2 },
                { x1: 2, y1: 1, x2: 2, y2: 2 },
            ],
        },
    ];
    check(
        farCornerCases.every(
            (testCase) =>
                !reachableCells(
                    testCase.walls,
                    testCase.start,
                    5,
                    "simple"
                ).has(cellKey(1, 1))
        ),
        "reachableCells: закрытый стык стен у общего узла не проходится по диагонали"
    );

    // simple/alternate на двух диагоналях
    const simpleCells = reachableCells(
        [],
        { x: 0, y: 0 },
        10,
        "simple"
    );
    const alternateCells = reachableCells(
        [],
        { x: 0, y: 0 },
        10,
        "alternate"
    );
    check(
        simpleCells.has(cellKey(2, 2)) &&
            simpleCells.get(cellKey(2, 2)) === 10,
        "alternate/simple: две простые диагонали за 10 фт"
    );
    check(
        !alternateCells.has(cellKey(2, 2)) &&
            alternateCells.has(cellKey(1, 1)) &&
            alternateCells.get(cellKey(1, 1)) === 5,
        "alternate: вторая диагональ стоит 10 фт"
    );

    // Удаление ребра режет длинную стену
    const split = removeWallEdge(wall, 1, 2, 1, 3);
    check(
        split.length === 2 &&
            split[0].y2 === 2 &&
            split[1].y1 === 3,
        "removeWallEdge: длинная стена режется на две"
    );

    console.log(
        `Movement self-test: ${passed} passed, ${failed} failed`
    );
    return failed === 0;
}

if (typeof window !== "undefined") {
    window.__movementSelfTest = runSelfTests;
}
