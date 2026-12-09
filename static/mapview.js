// Общий модуль отрисовки карты сцены на canvas.
// Используется редактором мастера и экраном игроков.
// Здесь же собрана вся математика координат: клетки, пиксели карты, экран.

import { normalizeWalls, reachableCells } from "./movement.js";
import {
    getGridCellCount,
    isRevealed,
    normalizeFog,
} from "./fog.js";

// ---------------------------------------------------------------------------
// Пинг: рука и палка
// ---------------------------------------------------------------------------

// Кончик пальца в долях ширины/высоты картинки pointer.png.
// Именно эта точка совпадает с точкой клика по карте.
export const POINTER_HOTSPOT = { x: 0.10, y: 0.02 };

// Точка на руке, откуда начинается процедурная палка (доли картинки).
export const POINTER_WRIST = { x: 0.89, y: 0.86 };

// Направление палки от руки: градусы от горизонтали, вниз-вправо.
export const POINTER_ANGLE_DEG = 48;

const POINTER_ICON_URL = "/assets/icons/pointer.png";

const PING_STATE_MS = 4000;
const PING_POKE_MS = 250;
const PING_SWAY_PERIOD_MS = 800;
const PING_FADE_START_MS = 3000;
const PING_FADE_MS = 400;
const PING_RING_MS = 1000;

export const CAMERA_ASPECT = 16 / 9;

const DEFAULT_GRID_SIZE = 70;
const DEFAULT_CAMERA = { x: 0, y: 0, w: 1920, h: 1080 };
const GRID_LINE_COLOR = "rgba(255, 255, 255, 0.18)";
const GAME_CAMERA_COLOR = "#ffd34d";
const WALL_COLOR = "#ff7a45";
const RANGE_FILL = "rgba(72, 220, 120, 0.28)";
const FOG_PLAYER_COLOR = "#000000";
const FOG_MASTER_COLOR = "rgba(0, 0, 0, 0.55)";
const FOG_EDGE_COLOR = "rgba(235, 235, 250, 0.38)";

// ---------------------------------------------------------------------------
// Кэш картинок
// ---------------------------------------------------------------------------

const imageCache = new Map(); // url -> HTMLImageElement
const imagePending = new Map(); // url -> Promise

/**
 * Собирает URL файла кампании по относительному пути из JSON сцены.
 * Возвращает null для некорректного пути.
 */
export function assetUrl(campaignId, relativePath) {
    if (!campaignId || typeof relativePath !== "string") {
        return null;
    }

    const parts = relativePath.replace(/\\/g, "/").split("/").filter(Boolean);
    if (parts.length === 0) {
        return null;
    }
    if (parts.some((part) => part === "." || part === "..")) {
        return null;
    }

    const encoded = parts.map((part) => encodeURIComponent(part)).join("/");
    return `/campaigns/${encodeURIComponent(campaignId)}/${encoded}`;
}

/**
 * Загружает картинку один раз и кэширует её.
 * Ошибка загрузки не выбрасывается: Promise разрешается в null.
 */
export function loadImage(url) {
    if (!url) return Promise.resolve(null);

    const cached = imageCache.get(url);
    if (cached) return Promise.resolve(cached);

    const pending = imagePending.get(url);
    if (pending) return pending;

    const promise = new Promise((resolve) => {
        const image = new Image();
        image.decoding = "async";

        image.onload = () => {
            imagePending.delete(url);
            imageCache.set(url, image);
            resolve(image);
        };

        image.onerror = () => {
            imagePending.delete(url);
            resolve(null);
        };

        image.src = url;
    });

    imagePending.set(url, promise);
    return promise;
}

/** Уже загруженная картинка или null. */
export function getCachedImage(url) {
    if (!url) return null;
    return imageCache.get(url) || null;
}

// ---------------------------------------------------------------------------
// Геометрия: клетки, пиксели карты, экран
// ---------------------------------------------------------------------------

function finiteNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

/** Нормализованная сетка сцены (по умолчанию size 70, offset 0). */
export function getGrid(sceneData) {
    const raw =
        sceneData && sceneData.grid && typeof sceneData.grid === "object"
            ? sceneData.grid
            : {};

    const size = finiteNumber(raw.size);
    const offsetX = finiteNumber(raw.offsetX);
    const offsetY = finiteNumber(raw.offsetY);

    return {
        size: size !== null && size > 0 ? size : DEFAULT_GRID_SIZE,
        offsetX: offsetX !== null ? offsetX : 0,
        offsetY: offsetY !== null ? offsetY : 0,
        diagonals: raw.diagonals === "alternate" ? "alternate" : "simple",
    };
}

/** Массив токенов сцены (пустой, если поля нет). */
export function getTokens(sceneData) {
    return sceneData && Array.isArray(sceneData.tokens)
        ? sceneData.tokens
        : [];
}

/** Центр клетки в пикселях карты. */
export function cellCenterToMap(cellX, cellY, grid) {
    return {
        x: grid.offsetX + cellX * grid.size,
        y: grid.offsetY + cellY * grid.size,
    };
}

/** Координаты пикселя карты в координатах клеток (дробные). */
export function mapToCell(mapX, mapY, grid) {
    return {
        x: (mapX - grid.offsetX) / grid.size,
        y: (mapY - grid.offsetY) / grid.size,
    };
}

/** Привязка координат клетки к центру клетки. */
export function snapToCellCenter(cellX, cellY) {
    return {
        x: Math.floor(cellX) + 0.5,
        y: Math.floor(cellY) + 0.5,
    };
}

/** Прямоугольник токена в пикселях карты (квадрат size x size клеток). */
export function tokenMapRect(token, grid) {
    const rawSize = finiteNumber(token && token.size);
    const sizeCells = rawSize !== null && rawSize > 0 ? rawSize : 1;
    const side = sizeCells * grid.size;

    const cellX = finiteNumber(token && token.x);
    const cellY = finiteNumber(token && token.y);
    const center = cellCenterToMap(cellX || 0, cellY || 0, grid);

    return {
        x: center.x - side / 2,
        y: center.y - side / 2,
        w: side,
        h: side,
    };
}

/** Камера сцены, приведённая к 16:9. Для старых сцен — вся карта. */
export function cameraFromScene(sceneData, image) {
    const raw = sceneData && sceneData.camera;

    if (raw && typeof raw === "object") {
        const x = finiteNumber(raw.x);
        const y = finiteNumber(raw.y);
        const w = finiteNumber(raw.w);
        if (x !== null && y !== null && w !== null && w > 0) {
            return { x, y, w, h: w / CAMERA_ASPECT };
        }
    }

    if (image) {
        const width = image.naturalWidth || image.width;
        const height = image.naturalHeight || image.height;
        if (width > 0 && height > 0) {
            return fitViewport(width, height, CAMERA_ASPECT);
        }
    }

    return { ...DEFAULT_CAMERA };
}

/**
 * Область 16:9 (или с заданным соотношением), полностью вмещающая картинку.
 * Используется для «вся карта»: по краям могут быть чёрные поля.
 */
export function fitViewport(imageWidth, imageHeight, aspectRatio = CAMERA_ASPECT) {
    if (
        !(imageWidth > 0) ||
        !(imageHeight > 0) ||
        !(aspectRatio > 0)
    ) {
        return { ...DEFAULT_CAMERA };
    }

    let width;
    let height;

    if (imageWidth / imageHeight > aspectRatio) {
        width = imageWidth;
        height = width / aspectRatio;
    } else {
        height = imageHeight;
        width = height * aspectRatio;
    }

    return {
        x: (imageWidth - width) / 2,
        y: (imageHeight - height) / 2,
        w: width,
        h: height,
    };
}

/** Не даёт камере полностью уехать с карты. */
export function clampCamera(camera, imageWidth, imageHeight) {
    if (!(imageWidth > 0) || !(imageHeight > 0)) return camera;

    const minX = Math.min(0, imageWidth - camera.w);
    const maxX = Math.max(0, imageWidth - camera.w);
    const minY = Math.min(0, imageHeight - camera.h);
    const maxY = Math.max(0, imageHeight - camera.h);

    return {
        x: Math.min(Math.max(camera.x, minX), maxX),
        y: Math.min(Math.max(camera.y, minY), maxY),
        w: camera.w,
        h: camera.h,
    };
}

/** Новый размер камеры при перетаскивании правого нижнего уголка. */
export function resizeCameraKeepingAspect(camera, pointer, minWidth = 80) {
    const byX = pointer.x - camera.x;
    const byY = (pointer.y - camera.y) * CAMERA_ASPECT;
    const width = Math.max(minWidth, byX, byY);
    return {
        x: camera.x,
        y: camera.y,
        w: width,
        h: width / CAMERA_ASPECT,
    };
}

/** Экранные координаты (CSS px) -> пиксели карты. */
export function screenToMap(x, y, viewport, width, height) {
    if (!viewport || width <= 0 || height <= 0) {
        return { x: 0, y: 0 };
    }
    return {
        x: viewport.x + (x / width) * viewport.w,
        y: viewport.y + (y / height) * viewport.h,
    };
}

/** Пиксели карты -> экранные координаты (CSS px). */
export function mapToScreen(x, y, viewport, width, height) {
    if (!viewport || width <= 0 || height <= 0) {
        return { x: 0, y: 0 };
    }
    return {
        x: ((x - viewport.x) / viewport.w) * width,
        y: ((y - viewport.y) / viewport.h) * height,
    };
}

/** Прямоугольник в пикселях карты -> прямоугольник на экране. */
export function mapRectToScreen(rect, viewport, width, height) {
    const topLeft = mapToScreen(rect.x, rect.y, viewport, width, height);
    const bottomRight = mapToScreen(
        rect.x + rect.w,
        rect.y + rect.h,
        viewport,
        width,
        height
    );
    return {
        x: topLeft.x,
        y: topLeft.y,
        w: bottomRight.x - topLeft.x,
        h: bottomRight.y - topLeft.y,
    };
}

/** Точка внутри прямоугольника. */
export function isPointInRect(x, y, rect) {
    return (
        x >= rect.x &&
        x <= rect.x + rect.w &&
        y >= rect.y &&
        y <= rect.y + rect.h
    );
}

// ---------------------------------------------------------------------------
// Вспомогательные функции отрисовки
// ---------------------------------------------------------------------------

function isValidViewport(viewport) {
    return (
        viewport &&
        Number.isFinite(viewport.x) &&
        Number.isFinite(viewport.y) &&
        Number.isFinite(viewport.w) &&
        Number.isFinite(viewport.h) &&
        viewport.w > 0 &&
        viewport.h > 0
    );
}

function drawMapImage(ctx, image, viewport, width, height) {
    const imageWidth = image.naturalWidth || image.width;
    const imageHeight = image.naturalHeight || image.height;
    if (!imageWidth || !imageHeight) return;

    const left = Math.max(viewport.x, 0);
    const top = Math.max(viewport.y, 0);
    const right = Math.min(viewport.x + viewport.w, imageWidth);
    const bottom = Math.min(viewport.y + viewport.h, imageHeight);
    if (right <= left || bottom <= top) return;

    const scaleX = width / viewport.w;
    const scaleY = height / viewport.h;

    ctx.drawImage(
        image,
        left,
        top,
        right - left,
        bottom - top,
        (left - viewport.x) * scaleX,
        (top - viewport.y) * scaleY,
        (right - left) * scaleX,
        (bottom - top) * scaleY
    );
}

function drawGrid(ctx, grid, viewport, width, height, mapImage) {
    const firstX = Math.floor((viewport.x - grid.offsetX) / grid.size);
    const lastX = Math.ceil((viewport.x + viewport.w - grid.offsetX) / grid.size);
    const firstY = Math.floor((viewport.y - grid.offsetY) / grid.size);
    const lastY = Math.ceil((viewport.y + viewport.h - grid.offsetY) / grid.size);

    // Защита от бесконечного цикла при крошечной сетке
    if (lastX - firstX > 5000 || lastY - firstY > 5000) return;

    const scaleX = width / viewport.w;
    const scaleY = height / viewport.h;

    ctx.save();

    if (mapImage) {
        const imageWidth = mapImage.naturalWidth || mapImage.width;
        const imageHeight = mapImage.naturalHeight || mapImage.height;
        const imageRect = mapRectToScreen(
            { x: 0, y: 0, w: imageWidth, h: imageHeight },
            viewport,
            width,
            height
        );
        ctx.beginPath();
        ctx.rect(imageRect.x, imageRect.y, imageRect.w, imageRect.h);
        ctx.clip();
    }

    ctx.strokeStyle = GRID_LINE_COLOR;
    ctx.lineWidth = 1;
    ctx.beginPath();

    for (let i = firstX; i <= lastX; i += 1) {
        const mapX = grid.offsetX + i * grid.size;
        const screenX = Math.round((mapX - viewport.x) * scaleX) + 0.5;
        ctx.moveTo(screenX, 0);
        ctx.lineTo(screenX, height);
    }

    for (let j = firstY; j <= lastY; j += 1) {
        const mapY = grid.offsetY + j * grid.size;
        const screenY = Math.round((mapY - viewport.y) * scaleY) + 0.5;
        ctx.moveTo(0, screenY);
        ctx.lineTo(width, screenY);
    }

    ctx.stroke();
    ctx.restore();
}

function drawImageCover(ctx, image, dx, dy, dw, dh) {
    if (!(dw > 0) || !(dh > 0)) return;

    const imageWidth = image.naturalWidth || image.width;
    const imageHeight = image.naturalHeight || image.height;
    if (!imageWidth || !imageHeight) return;

    const imageRatio = imageWidth / imageHeight;
    const targetRatio = dw / dh;

    let sx = 0;
    let sy = 0;
    let sw = imageWidth;
    let sh = imageHeight;

    if (imageRatio > targetRatio) {
        sw = imageHeight * targetRatio;
        sx = (imageWidth - sw) / 2;
    } else {
        sh = imageWidth / targetRatio;
        sy = (imageHeight - sh) / 2;
    }

    ctx.drawImage(image, sx, sy, sw, sh, dx, dy, dw, dh);
}

function drawTokenName(ctx, text, centerX, topY, screenSize, extraNote) {
    if (!text) return;

    const fontSize = Math.max(10, Math.min(24, screenSize * 0.16));
    const label = extraNote ? `${text} ${extraNote}` : text;

    ctx.save();
    ctx.font = `${fontSize}px "Segoe UI", system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.lineWidth = 3;
    ctx.strokeStyle = "rgba(0, 0, 0, 0.8)";
    ctx.strokeText(label, centerX, topY);
    ctx.fillStyle = "#f2efe6";
    ctx.fillText(label, centerX, topY);
    ctx.restore();
}

function tokenInitial(token) {
    if (token && token.lost) return "?";
    const name =
        token && typeof token.name === "string" ? token.name.trim() : "";
    return name ? name[0].toUpperCase() : "?";
}

function drawTokenFallback(ctx, token, rect) {
    // Картинки нет: кружок с первой буквой имени. Потерянная ссылка — «?».
    const centerX = rect.x + rect.w / 2;
    const centerY = rect.y + rect.h / 2;
    const radius = Math.max(4, Math.min(rect.w, rect.h) * 0.34);

    ctx.save();
    ctx.beginPath();
    ctx.arc(centerX, centerY, radius, 0, Math.PI * 2);
    ctx.fillStyle = token && token.lost
        ? "rgba(70, 24, 28, 0.95)"
        : "rgba(44, 48, 58, 0.95)";
    ctx.fill();
    ctx.strokeStyle = token && token.lost ? "#ff6b6b" : "rgba(255, 255, 255, 0.55)";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    const letterSize = Math.max(10, radius * 1.25);
    ctx.font = `600 ${letterSize}px "Segoe UI", system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "#f2efe6";
    ctx.fillText(tokenInitial(token), centerX, centerY + 1);
    ctx.restore();
}

function drawDeadMark(ctx, rect) {
    // Небольшой крест поверх «трупа» — заметен и игрокам, и мастеру
    const centerX = rect.x + rect.w / 2;
    const centerY = rect.y + rect.h / 2;
    const arm = Math.max(4, Math.min(rect.w, rect.h) * 0.16);
    const lineWidth = Math.max(2, arm * 0.32);

    ctx.save();
    ctx.lineCap = "round";
    ctx.strokeStyle = "rgba(0, 0, 0, 0.8)";
    ctx.lineWidth = lineWidth + 3;
    ctx.beginPath();
    ctx.moveTo(centerX - arm, centerY - arm);
    ctx.lineTo(centerX + arm, centerY + arm);
    ctx.moveTo(centerX + arm, centerY - arm);
    ctx.lineTo(centerX - arm, centerY + arm);
    ctx.stroke();

    ctx.strokeStyle = "#ff5d5d";
    ctx.lineWidth = lineWidth;
    ctx.beginPath();
    ctx.moveTo(centerX - arm, centerY - arm);
    ctx.lineTo(centerX + arm, centerY + arm);
    ctx.moveTo(centerX + arm, centerY - arm);
    ctx.lineTo(centerX - arm, centerY + arm);
    ctx.stroke();
    ctx.restore();
}

function drawToken(
    ctx,
    token,
    image,
    grid,
    viewport,
    width,
    height,
    role,
    selected
) {
    const mapRect = tokenMapRect(token, grid);
    const rect = mapRectToScreen(mapRect, viewport, width, height);

    if (
        rect.x + rect.w < -300 ||
        rect.y + rect.h < -300 ||
        rect.x > width + 300 ||
        rect.y > height + 300
    ) {
        return;
    }

    const hidden = token.visible === false;
    const dead = token.dead === true;
    const lost = token.lost === true;
    const screenSide = Math.min(Math.abs(rect.w), Math.abs(rect.h));

    ctx.save();
    // Потерянная ссылка видна только мастеру: полупрозрачная и с «?»
    ctx.globalAlpha = hidden ? 0.35 : lost ? 0.55 : 1;

    if (image) {
        // Подложка на случай, если картинка ещё не загрузилась
        ctx.fillStyle = "rgba(18, 18, 24, 0.75)";
        ctx.fillRect(rect.x, rect.y, rect.w, rect.h);

        // Мёртвый токен: серый и затемнённый примерно на половину
        if (dead) {
            ctx.filter = "grayscale(1) brightness(0.65)";
        }
        drawImageCover(ctx, image, rect.x, rect.y, rect.w, rect.h);
        ctx.filter = "none";

        if (dead) {
            ctx.fillStyle = "rgba(8, 8, 12, 0.18)";
            ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
        }

        ctx.strokeStyle = "rgba(0, 0, 0, 0.65)";
        ctx.lineWidth = 1;
        ctx.strokeRect(
            rect.x + 0.5,
            rect.y + 0.5,
            rect.w - 1,
            rect.h - 1
        );
    } else {
        // Без картинки — только кружок, без квадратной подложки
        drawTokenFallback(ctx, token, rect);
    }

    ctx.restore();

    if (dead) {
        drawDeadMark(ctx, rect);
    }

    if (role === "master" && lost) {
        // Красная пунктирная рамка потерянной ссылки
        ctx.save();
        ctx.strokeStyle = "rgba(255, 72, 72, 0.95)";
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 4]);
        ctx.strokeRect(rect.x, rect.y, rect.w, rect.h);
        ctx.restore();
    }

    if (role === "master" && hidden) {
        // Пометка скрытого токена видна только мастеру
        ctx.save();
        ctx.strokeStyle = "rgba(255, 196, 110, 0.9)";
        ctx.lineWidth = 1.5;
        ctx.setLineDash([5, 4]);
        ctx.strokeRect(rect.x, rect.y, rect.w, rect.h);
        ctx.restore();
    }

    const noteParts = [];
    if (role === "master" && hidden) noteParts.push("(скрыт)");
    if (role === "master" && dead) noteParts.push("(мёртв)");

    drawTokenName(
        ctx,
        lost ? "потерян" : token.name || "",
        rect.x + rect.w / 2,
        rect.y + rect.h + 2,
        screenSide,
        noteParts.join(" ")
    );

    if (role === "master" && selected) {
        // Рамка выбранного токена
        ctx.save();
        ctx.strokeStyle = "#f0d9a0";
        ctx.lineWidth = 2.5;
        ctx.strokeRect(rect.x - 1.5, rect.y - 1.5, rect.w + 3, rect.h + 3);
        ctx.restore();
    }
}

function drawWalls(ctx, walls, grid, viewport, width, height) {
    const normalized = normalizeWalls(walls);
    if (normalized.length === 0) return;

    ctx.save();
    ctx.lineCap = "butt";

    for (const wall of normalized) {
        const start = mapToScreen(
            grid.offsetX + wall.x1 * grid.size,
            grid.offsetY + wall.y1 * grid.size,
            viewport,
            width,
            height
        );
        const end = mapToScreen(
            grid.offsetX + wall.x2 * grid.size,
            grid.offsetY + wall.y2 * grid.size,
            viewport,
            width,
            height
        );

        ctx.beginPath();
        ctx.moveTo(start.x, start.y);
        ctx.lineTo(end.x, end.y);

        // Тёмная подложка для контраста
        ctx.strokeStyle = "rgba(0, 0, 0, 0.6)";
        ctx.lineWidth = 5;
        ctx.stroke();

        ctx.strokeStyle = WALL_COLOR;
        ctx.lineWidth = 3;
        ctx.stroke();
    }

    ctx.restore();
}

function drawWallPreview(ctx, wall, grid, viewport, width, height) {
    if (!wall) return;

    const start = mapToScreen(
        grid.offsetX + wall.x1 * grid.size,
        grid.offsetY + wall.y1 * grid.size,
        viewport,
        width,
        height
    );
    const end = mapToScreen(
        grid.offsetX + wall.x2 * grid.size,
        grid.offsetY + wall.y2 * grid.size,
        viewport,
        width,
        height
    );

    ctx.save();
    ctx.globalAlpha = 0.55;
    ctx.strokeStyle = WALL_COLOR;
    ctx.lineWidth = 3;
    ctx.setLineDash([7, 5]);
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    ctx.lineTo(end.x, end.y);
    ctx.stroke();
    ctx.restore();
}

function drawReachableCells(
    ctx,
    token,
    walls,
    grid,
    viewport,
    width,
    height
) {
    const speed = Number(token && token.speed);
    if (!Number.isFinite(speed) || speed <= 0) return;

    const tokenX = Number(token.x);
    const tokenY = Number(token.y);
    if (!Number.isFinite(tokenX) || !Number.isFinite(tokenY)) return;

    const startCell = {
        x: Math.floor(tokenX),
        y: Math.floor(tokenY),
    };

    const cells = reachableCells(
        walls,
        startCell,
        speed,
        grid.diagonals
    );

    if (cells.size === 0) return;

    ctx.save();
    ctx.fillStyle = RANGE_FILL;
    ctx.beginPath();

    for (const key of cells.keys()) {
        const [cellX, cellY] = key.split(",").map(Number);
        const rect = mapRectToScreen(
            {
                x: grid.offsetX + cellX * grid.size,
                y: grid.offsetY + cellY * grid.size,
                w: grid.size,
                h: grid.size,
            },
            viewport,
            width,
            height
        );

        if (
            rect.x + rect.w < 0 ||
            rect.y + rect.h < 0 ||
            rect.x > width ||
            rect.y > height
        ) {
            continue;
        }

        ctx.rect(rect.x, rect.y, rect.w, rect.h);
    }

    ctx.fill();
    ctx.restore();
}

// Диапазон клеток, которые могут быть видны на экране (с запасом
// в две клетки для сглаживания края тумана).
function getVisibleCellRange(grid, viewport, gridCells) {
    const firstX = Math.max(
        0,
        Math.floor((viewport.x - grid.offsetX) / grid.size) - 2
    );
    const lastX = Math.min(
        gridCells.width - 1,
        Math.ceil(
            (viewport.x + viewport.w - grid.offsetX) / grid.size
        ) + 2
    );
    const firstY = Math.max(
        0,
        Math.floor((viewport.y - grid.offsetY) / grid.size) - 2
    );
    const lastY = Math.min(
        gridCells.height - 1,
        Math.ceil(
            (viewport.y + viewport.h - grid.offsetY) / grid.size
        ) + 2
    );

    return { firstX, lastX, firstY, lastY };
}

function drawFog(ctx, fog, grid, viewport, width, height, role, gridCells) {
    const cols = gridCells.width;
    const rows = gridCells.height;
    if (cols <= 0 || rows <= 0) return;

    const range = getVisibleCellRange(grid, viewport, gridCells);

    ctx.save();
    ctx.beginPath();

    let hasClosed = false;

    for (let y = range.firstY; y <= range.lastY; y += 1) {
        for (let x = range.firstX; x <= range.lastX; x += 1) {
            if (isRevealed(fog, x, y)) continue;

            const rect = mapRectToScreen(
                {
                    x: grid.offsetX + x * grid.size,
                    y: grid.offsetY + y * grid.size,
                    w: grid.size,
                    h: grid.size,
                },
                viewport,
                width,
                height
            );

            ctx.rect(rect.x, rect.y, rect.w, rect.h);
            hasClosed = true;
        }
    }

    if (!hasClosed) {
        ctx.restore();
        return;
    }

    if (role === "players") {
        // Игроки: непрозрачный туман с мягким краем.
        const cellScreen = grid.size * (width / viewport.w);
        const blur = Math.max(1.5, Math.min(10, cellScreen * 0.18));
        ctx.filter = `blur(${blur}px)`;
        ctx.fillStyle = FOG_PLAYER_COLOR;
    } else {
        // Мастер: полупрозрачный туман, карта видна под ним.
        ctx.fillStyle = FOG_MASTER_COLOR;
    }

    ctx.fill();
    ctx.restore();

    if (role === "master") {
        drawFogBorder(
            ctx,
            fog,
            grid,
            viewport,
            width,
            height,
            gridCells
        );
    }
}

function drawFogBorder(
    ctx,
    fog,
    grid,
    viewport,
    width,
    height,
    gridCells
) {
    const cols = gridCells.width;
    const rows = gridCells.height;
    const range = getVisibleCellRange(grid, viewport, gridCells);

    ctx.save();
    ctx.strokeStyle = FOG_EDGE_COLOR;
    ctx.lineWidth = 1;
    ctx.beginPath();

    const addEdge = (x1, y1, x2, y2) => {
        const start = mapToScreen(
            x1,
            y1,
            viewport,
            width,
            height
        );
        const end = mapToScreen(
            x2,
            y2,
            viewport,
            width,
            height
        );
        ctx.moveTo(start.x, start.y);
        ctx.lineTo(end.x, end.y);
    };

    for (let y = range.firstY; y <= range.lastY; y += 1) {
        for (let x = range.firstX; x <= range.lastX; x += 1) {
            if (isRevealed(fog, x, y)) continue;

            const x0 = grid.offsetX + x * grid.size;
            const y0 = grid.offsetY + y * grid.size;
            const x1 = x0 + grid.size;
            const y1 = y0 + grid.size;

            // Тонкая светлая линия только на границе с открытыми клетками
            if (x > 0 && isRevealed(fog, x - 1, y)) {
                addEdge(x0, y0, x0, y1);
            }
            if (x < cols - 1 && isRevealed(fog, x + 1, y)) {
                addEdge(x1, y0, x1, y1);
            }
            if (y > 0 && isRevealed(fog, x, y - 1)) {
                addEdge(x0, y0, x1, y0);
            }
            if (y < rows - 1 && isRevealed(fog, x, y + 1)) {
                addEdge(x0, y1, x1, y1);
            }
        }
    }

    ctx.stroke();
    ctx.restore();
}

function drawFogRectPreview(
    ctx,
    rect,
    grid,
    viewport,
    width,
    height
) {
    if (!rect) return;

    const minX = Math.min(rect.x1, rect.x2);
    const maxX = Math.max(rect.x1, rect.x2);
    const minY = Math.min(rect.y1, rect.y2);
    const maxY = Math.max(rect.y1, rect.y2);

    const screenRect = mapRectToScreen(
        {
            x: grid.offsetX + minX * grid.size,
            y: grid.offsetY + minY * grid.size,
            w: (maxX - minX + 1) * grid.size,
            h: (maxY - minY + 1) * grid.size,
        },
        viewport,
        width,
        height
    );

    ctx.save();
    ctx.fillStyle =
        rect.mode === "hide"
            ? "rgba(255, 90, 90, 0.2)"
            : "rgba(80, 230, 130, 0.2)";
    ctx.strokeStyle = rect.mode === "hide" ? "#ff8a8a" : "#8dffb0";
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.fillRect(screenRect.x, screenRect.y, screenRect.w, screenRect.h);
    ctx.strokeRect(
        screenRect.x,
        screenRect.y,
        screenRect.w,
        screenRect.h
    );
    ctx.restore();
}

function hasActivePings(pings) {
    if (!Array.isArray(pings)) return false;

    const now = Date.now();

    return pings.some((ping) => {
        if (!ping) return false;

        const t = Number(ping.t);
        if (!Number.isFinite(t)) return false;

        const age = now - t;
        return age >= 0 && age < PING_STATE_MS;
    });
}

function drawDrawings(
    ctx,
    drawings,
    grid,
    viewport,
    width,
    height
) {
    if (!Array.isArray(drawings) || drawings.length === 0) return;

    const now = Date.now();
    const scaleX = width / viewport.w;
    const scaleY = height / viewport.h;
    const scale = (scaleX + scaleY) / 2;

    for (const stroke of drawings) {
        if (!stroke || !Array.isArray(stroke.points)) continue;

        if (stroke.ttl != null) {
            const ttl = Number(stroke.ttl);
            const t = Number(stroke.t);
            if (
                Number.isFinite(ttl) &&
                Number.isFinite(t) &&
                now - t > ttl
            ) {
                continue;
            }
        }

        const rawWidth = Number(stroke.width);
        const mapWidth =
            Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : 4;
        const margin = mapWidth + 2;

        const points = [];
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;

        for (const point of stroke.points) {
            if (!Array.isArray(point) || point.length < 2) continue;

            const x = Number(point[0]);
            const y = Number(point[1]);
            if (!Number.isFinite(x) || !Number.isFinite(y)) continue;

            points.push([x, y]);
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
        }

        if (points.length === 0) continue;

        // Игроки не тратят время на штрихи вне камеры
        if (
            maxX < viewport.x - margin ||
            minX > viewport.x + viewport.w + margin ||
            maxY < viewport.y - margin ||
            minY > viewport.y + viewport.h + margin
        ) {
            continue;
        }

        const screenPoints = points.map(([x, y]) =>
            mapToScreen(x, y, viewport, width, height)
        );
        const screenWidth = Math.max(1, mapWidth * scale);

        ctx.save();
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.lineWidth = screenWidth;

        // Некорректный цвет не должен ломать отрисовку
        ctx.strokeStyle = "#ff4d4f";
        ctx.fillStyle = "#ff4d4f";
        if (
            typeof stroke.color === "string" &&
            stroke.color.trim()
        ) {
            ctx.strokeStyle = stroke.color;
            ctx.fillStyle = stroke.color;
        }

        if (screenPoints.length === 1) {
            const point = screenPoints[0];
            ctx.beginPath();
            ctx.arc(
                point.x,
                point.y,
                screenWidth / 2,
                0,
                Math.PI * 2
            );
            ctx.fill();
        } else {
            ctx.beginPath();
            ctx.moveTo(screenPoints[0].x, screenPoints[0].y);

            for (let i = 1; i < screenPoints.length - 1; i += 1) {
                const current = screenPoints[i];
                const next = screenPoints[i + 1];
                const midX = (current.x + next.x) / 2;
                const midY = (current.y + next.y) / 2;
                ctx.quadraticCurveTo(
                    current.x,
                    current.y,
                    midX,
                    midY
                );
            }

            const last = screenPoints[screenPoints.length - 1];
            ctx.lineTo(last.x, last.y);
            ctx.stroke();
        }

        ctx.restore();
    }
}

function drawPings(ctx, pings, grid, viewport, width, height) {
    if (!Array.isArray(pings) || pings.length === 0) return;

    const now = Date.now();
    const image = getCachedImage(POINTER_ICON_URL);
    const cellScreen = grid.size * (width / viewport.w);
    const margin = Math.max(140, cellScreen * 4);

    for (const ping of pings) {
        if (!ping) continue;

        const x = Number(ping.x);
        const y = Number(ping.y);
        const t = Number(ping.t);
        if (
            !Number.isFinite(x) ||
            !Number.isFinite(y) ||
            !Number.isFinite(t)
        ) {
            continue;
        }

        const age = now - t;
        if (age < 0 || age >= PING_STATE_MS) continue;

        const point = mapToScreen(
            x,
            y,
            viewport,
            width,
            height
        );

        if (
            point.x < -margin ||
            point.y < -margin ||
            point.x > width + margin ||
            point.y > height + margin
        ) {
            continue;
        }

        drawPing(ctx, point, age, width, height, image, cellScreen);
    }
}

// Общая отрисовка руки и палки: используется и для пинга, и для указки
function drawPointerAssembly(
    ctx,
    tipX,
    tipY,
    scale,
    alpha,
    width,
    height,
    image,
    cellScreen,
    ringAge
) {
    if (alpha <= 0) return;

    const handHeight = Math.max(90, cellScreen * 1.5);
    const imageWidth = image
        ? image.naturalWidth || image.width
        : 267;
    const imageHeight = image
        ? image.naturalHeight || image.height
        : 292;
    const aspect =
        imageHeight > 0 ? imageWidth / imageHeight : 267 / 292;
    const handWidth = handHeight * aspect;

    // Кольцо вокруг кончика пальца
    if (
        ringAge != null &&
        ringAge >= 0 &&
        ringAge < PING_RING_MS
    ) {
        const ringT = ringAge / PING_RING_MS;
        const maxRadius = Math.max(28, cellScreen * 1.2);
        const radius = 8 + maxRadius * ringT;

        ctx.save();
        ctx.globalAlpha = (1 - ringT) * 0.7;
        ctx.strokeStyle = "#f2f2f2";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(tipX, tipY, radius, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
    }

    const angle = (POINTER_ANGLE_DEG * Math.PI) / 180;
    const dirX = Math.cos(angle);
    const dirY = Math.sin(angle);

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(tipX, tipY);
    ctx.scale(scale, scale);

    const wristX =
        (POINTER_WRIST.x - POINTER_HOTSPOT.x) * handWidth;
    const wristY =
        (POINTER_WRIST.y - POINTER_HOTSPOT.y) * handHeight;
    const stickLength =
        Math.hypot(width, height) * 2 + handHeight;
    const stickWidth = Math.max(2, cellScreen * 0.35);

    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    // Палка под рукой
    ctx.beginPath();
    ctx.moveTo(wristX, wristY);
    ctx.lineTo(
        wristX + dirX * stickLength,
        wristY + dirY * stickLength
    );

    ctx.shadowColor = "rgba(0, 0, 0, 0.5)";
    ctx.shadowBlur = 8;
    ctx.shadowOffsetY = 2;

    ctx.strokeStyle = "rgba(136, 136, 136, 0.5)";
    ctx.lineWidth = stickWidth + 3;
    ctx.stroke();

    ctx.strokeStyle = "#1a1a1a";
    ctx.lineWidth = stickWidth;
    ctx.stroke();

    // Мягкая тень под белой рукой
    ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
    ctx.shadowBlur = 6;
    ctx.shadowOffsetY = 3;

    const handX = -POINTER_HOTSPOT.x * handWidth;
    const handY = -POINTER_HOTSPOT.y * handHeight;

    if (image) {
        ctx.drawImage(
            image,
            handX,
            handY,
            handWidth,
            handHeight
        );
    } else {
        // Запасной вариант: белый кружок вместо руки
        ctx.beginPath();
        ctx.arc(
            0,
            0,
            Math.max(10, handHeight * 0.14),
            0,
            Math.PI * 2
        );
        ctx.fillStyle = "#ffffff";
        ctx.strokeStyle = "rgba(0, 0, 0, 0.75)";
        ctx.lineWidth = 2;
        ctx.fill();
        ctx.stroke();
    }

    ctx.restore();
}

function drawPing(ctx, point, age, width, height, image, cellScreen) {
    let scale = 1;
    if (age < 160) {
        scale = 0.6 + (1.1 - 0.6) * (age / 160);
    } else if (age < PING_POKE_MS) {
        scale =
            1.1 -
            0.1 * ((age - 160) / (PING_POKE_MS - 160));
    }

    const angle = (POINTER_ANGLE_DEG * Math.PI) / 180;
    const dirX = Math.cos(angle);
    const dirY = Math.sin(angle);

    const sway =
        age < PING_POKE_MS
            ? 0
            : Math.sin(
                  ((age - PING_POKE_MS) / PING_SWAY_PERIOD_MS) *
                      Math.PI *
                      2
              ) * 5;

    let alpha = 1;
    if (age > PING_FADE_START_MS) {
        alpha = Math.max(
            0,
            1 -
                (age - PING_FADE_START_MS) / PING_FADE_MS
        );
    }
    if (alpha <= 0) return;

    const tipX = point.x + dirX * sway;
    const tipY = point.y + dirY * sway;
    const ringAge = age < PING_RING_MS ? age : null;

    drawPointerAssembly(
        ctx,
        tipX,
        tipY,
        scale,
        alpha,
        width,
        height,
        image,
        cellScreen,
        ringAge
    );
}

function hasActivePointerPulse(pointer) {
    if (!pointer || pointer.visible !== true) return false;

    const pulseT = Number(pointer.pulseT);
    if (!Number.isFinite(pulseT) || pulseT <= 0) return false;

    const age = Date.now() - pulseT;
    return age >= 0 && age < PING_RING_MS;
}

// Указка-курсор: рука постоянно стоит в точке мастера
function drawPointerCursor(
    ctx,
    pointer,
    grid,
    viewport,
    width,
    height
) {
    if (!pointer || pointer.visible !== true) return;

    const x = Number(pointer.x);
    const y = Number(pointer.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;

    const point = mapToScreen(x, y, viewport, width, height);
    const cellScreen = grid.size * (width / viewport.w);
    const margin = Math.max(140, cellScreen * 4);

    if (
        point.x < -margin ||
        point.y < -margin ||
        point.x > width + margin ||
        point.y > height + margin
    ) {
        return;
    }

    const image = getCachedImage(POINTER_ICON_URL);
    const pulseT = Number(pointer.pulseT);
    const pulseAge =
        Number.isFinite(pulseT) && pulseT > 0
            ? Date.now() - pulseT
            : Infinity;

    let scale = 1;
    if (pulseAge >= 0 && pulseAge < 160) {
        scale = 0.6 + (1.1 - 0.6) * (pulseAge / 160);
    } else if (pulseAge >= 0 && pulseAge < PING_POKE_MS) {
        scale =
            1.1 -
            0.1 * ((pulseAge - 160) / (PING_POKE_MS - 160));
    }

    const ringAge =
        pulseAge >= 0 && pulseAge < PING_RING_MS
            ? pulseAge
            : null;

    drawPointerAssembly(
        ctx,
        point.x,
        point.y,
        scale,
        1,
        width,
        height,
        image,
        cellScreen,
        ringAge
    );
}

function drawTokenSpeedLabel(
    ctx,
    token,
    grid,
    viewport,
    width,
    height
) {
    const rect = mapRectToScreen(
        tokenMapRect(token, grid),
        viewport,
        width,
        height
    );

    const speed = Number(token.speed);
    const text = `${Number.isFinite(speed) ? Math.round(speed) : 0} фт`;
    const fontSize = 12;

    ctx.save();
    ctx.font = `${fontSize}px "Segoe UI", system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";

    const textWidth = ctx.measureText(text).width;
    const centerX = rect.x + rect.w / 2;
    const topY = rect.y - 6;

    ctx.fillStyle = "rgba(0, 0, 0, 0.7)";
    ctx.fillRect(
        centerX - textWidth / 2 - 4,
        topY - fontSize - 2,
        textWidth + 8,
        fontSize + 5
    );
    ctx.fillStyle = "#f0d9a0";
    ctx.fillText(text, centerX, topY);
    ctx.restore();
}

function drawCameraFrame(ctx, camera, viewport, width, height) {
    const rect = mapRectToScreen(
        { x: camera.x, y: camera.y, w: camera.w, h: camera.h },
        viewport,
        width,
        height
    );

    ctx.save();
    ctx.strokeStyle = GAME_CAMERA_COLOR;
    ctx.lineWidth = 2;
    ctx.setLineDash([]);
    ctx.strokeRect(rect.x, rect.y, rect.w, rect.h);

    // Уголок для изменения размера
    const handleSize = 12;
    const handleX = rect.x + rect.w - handleSize;
    const handleY = rect.y + rect.h - handleSize;
    ctx.fillStyle = GAME_CAMERA_COLOR;
    ctx.fillRect(handleX, handleY, handleSize, handleSize);
    ctx.strokeStyle = "rgba(0, 0, 0, 0.6)";
    ctx.lineWidth = 1;
    ctx.strokeRect(handleX, handleY, handleSize, handleSize);
    ctx.restore();
}

// ---------------------------------------------------------------------------
// MapView — canvas с картой, автоматически следящий за размером контейнера
// ---------------------------------------------------------------------------

export class MapView {
    /**
     * @param {HTMLCanvasElement} canvas
     * @param {{ role?: "master"|"players", onResize?: (size: {width: number, height: number}) => void }} options
     */
    constructor(canvas, options = {}) {
        this.canvas = canvas;
        this.ctx = canvas.getContext("2d");
        this.role = options.role === "master" ? "master" : "players";
        this.onResize =
            typeof options.onResize === "function" ? options.onResize : null;

        this.scene = null;
        this.campaignId = null;
        this.viewport = null; // используется только в роли master
        this.selectedTokenId = null;
        // Рамки возможных целей в режиме «Атаковать» (только мастер)
        this.attackTargetIds = new Set();
        this.wallPreview = null;
        this.fogRectPreview = null;
        this.drawings = [];
        this.pings = [];
        this.pointer = null;
        this.drawingExpiryTimer = null;
        // Короткая подсветка токена (например, при попытке добавить дубль)
        this.flashTokenId = null;
        this.flashUntil = 0;
        this.flashTimer = null;
        // В диалоговом фоне токены не нужны — только карта и сетка
        this.showTokens = options.showTokens !== false;

        this.width = 0;
        this.height = 0;
        this.dpr = 1;
        this.frameId = null;

        this.container = canvas.parentElement || canvas;
        this.canvas.style.display = "block";
        this.canvas.style.width = "100%";
        this.canvas.style.height = "100%";

        this.resizeObserver = new ResizeObserver(() => this.handleResize());
        this.resizeObserver.observe(this.container);
        this.handleResize();
    }

    handleResize() {
        const width = Math.floor(this.container.clientWidth);
        const height = Math.floor(this.container.clientHeight);
        if (width <= 0 || height <= 0) return;

        const dpr = window.devicePixelRatio || 1;

        if (width === this.width && height === this.height && dpr === this.dpr) {
            this.requestRender();
            return;
        }

        this.width = width;
        this.height = height;
        this.dpr = dpr;
        this.canvas.width = Math.max(1, Math.round(width * dpr));
        this.canvas.height = Math.max(1, Math.round(height * dpr));

        if (this.onResize) {
            this.onResize({ width, height });
        }

        this.requestRender();
    }

    getCanvasSize() {
        return { width: this.width, height: this.height };
    }

    setScene(sceneData, campaignId) {
        this.scene = sceneData || null;
        this.campaignId = campaignId || null;
        this.ensureAssets();
        this.requestRender();
    }

    setViewport(viewport) {
        this.viewport = viewport;
        this.requestRender();
    }

    setSelectedTokenId(tokenId) {
        this.selectedTokenId = tokenId;
        this.requestRender();
    }

    // Подсветка всех токенов-целей в режиме прицеливания.
    // Пустой массив выключает подсветку.
    setAttackTargets(tokenIds) {
        this.attackTargetIds = new Set(
            Array.isArray(tokenIds)
                ? tokenIds.filter((id) => typeof id === "string" && id)
                : []
        );
        this.requestRender();
    }

    // Подсветить токен на ~1 секунду (рамка пульсирует).
    flashToken(tokenId, duration = 1000) {
        if (!tokenId) return;

        this.flashTokenId = tokenId;
        this.flashUntil = Date.now() + Math.max(100, Number(duration) || 1000);

        if (this.flashTimer === null) {
            this.flashTimer = window.setInterval(() => {
                if (Date.now() >= this.flashUntil) {
                    this.stopTokenFlash();
                    return;
                }
                this.requestRender();
            }, 50);
        }

        this.requestRender();
    }

    stopTokenFlash() {
        if (this.flashTimer !== null) {
            window.clearInterval(this.flashTimer);
            this.flashTimer = null;
        }
        this.flashTokenId = null;
        this.flashUntil = 0;
        this.requestRender();
    }

    setWallPreview(wall) {
        this.wallPreview = wall || null;
        this.requestRender();
    }

    setFogRectPreview(rect) {
        this.fogRectPreview = rect || null;
        this.requestRender();
    }

    setDrawings(drawings) {
        this.drawings = Array.isArray(drawings) ? drawings : [];
        this.scheduleDrawingExpiry();
        this.requestRender();
    }

    setPings(pings) {
        this.pings = Array.isArray(pings) ? pings : [];
        this.requestRender();
    }

    setPointer(pointer) {
        this.pointer =
            pointer && typeof pointer === "object" ? pointer : null;
        this.requestRender();
    }

    // Перерисовываемся ровно тогда, когда истекает ближайший штрих с ttl.
    scheduleDrawingExpiry() {
        if (this.drawingExpiryTimer !== null) {
            window.clearTimeout(this.drawingExpiryTimer);
            this.drawingExpiryTimer = null;
        }

        const now = Date.now();
        let nextExpiry = null;

        for (const stroke of this.drawings) {
            if (!stroke || stroke.ttl == null) continue;

            const ttl = Number(stroke.ttl);
            const t = Number(stroke.t);
            if (!Number.isFinite(ttl) || ttl <= 0) continue;
            if (!Number.isFinite(t)) continue;

            const expiresAt = t + ttl + 20;
            if (expiresAt <= now) continue;
            if (nextExpiry === null || expiresAt < nextExpiry) {
                nextExpiry = expiresAt;
            }
        }

        if (nextExpiry === null) return;

        this.drawingExpiryTimer = window.setTimeout(() => {
            this.drawingExpiryTimer = null;
            this.requestRender();
            this.scheduleDrawingExpiry();
        }, Math.max(0, nextExpiry - now));
    }

    requestRender() {
        if (this.frameId !== null) return;
        this.frameId = window.requestAnimationFrame(() => {
            this.frameId = null;
            this.render();
        });
    }

    ensureAssets() {
        // Картинка руки для пинга не зависит от кампании
        loadImage(POINTER_ICON_URL).then(() => this.requestRender());

        if (!this.scene || !this.campaignId) return;

        const mapUrl = assetUrl(this.campaignId, this.scene.map);
        if (mapUrl) {
            loadImage(mapUrl).then(() => this.requestRender());
        }

        for (const token of getTokens(this.scene)) {
            const tokenUrl = assetUrl(this.campaignId, token && token.image);
            if (tokenUrl) {
                loadImage(tokenUrl).then(() => this.requestRender());
            }
        }
    }

    render() {
        const ctx = this.ctx;
        const width = this.width;
        const height = this.height;
        if (!ctx || width <= 0 || height <= 0) return;

        ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        ctx.clearRect(0, 0, width, height);
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, width, height);

        if (!this.scene) return;

        const mapUrl = assetUrl(this.campaignId, this.scene.map);
        const mapImage = getCachedImage(mapUrl);
        const grid = getGrid(this.scene);

        const viewport =
            this.role === "master" && isValidViewport(this.viewport)
                ? this.viewport
                : cameraFromScene(this.scene, mapImage);

        if (!isValidViewport(viewport)) return;

        if (mapImage) {
            drawMapImage(ctx, mapImage, viewport, width, height);
        }

        drawGrid(ctx, grid, viewport, width, height, mapImage);

        const walls = Array.isArray(this.scene.walls)
            ? this.scene.walls
            : [];
        const tokens = getTokens(this.scene);

        const fog = normalizeFog(this.scene.fog);
        const fogEnabled = fog.enabled === true;
        const gridCells = getGridCellCount(
            mapImage
                ? mapImage.naturalWidth || mapImage.width
                : 0,
            mapImage
                ? mapImage.naturalHeight || mapImage.height
                : 0,
            grid
        );

        // Токен, центр которого закрыт туманом, игрокам не рисуется:
        // ни сам токен, ни его радиус хода.
        const isFoggedToken = (token) => {
            if (this.role !== "players" || !fogEnabled) return false;

            const tokenX = Number(token && token.x);
            const tokenY = Number(token && token.y);
            if (!Number.isFinite(tokenX) || !Number.isFinite(tokenY)) {
                return false;
            }

            return !isRevealed(
                fog,
                Math.floor(tokenX),
                Math.floor(tokenY)
            );
        };

        // Радиус хода: у мастера — у выбранного токена; у игроков —
        // у выбранного мастером токена (если showRange), либо у всех
        // видимых токенов с showRange, когда никто не выбран
        if (this.showTokens) {
            if (this.role === "master") {
                const selected = tokens.find(
                    (token) =>
                        token.id === this.selectedTokenId &&
                        token.dead !== true
                );
                if (selected) {
                    drawReachableCells(
                        ctx,
                        selected,
                        walls,
                        grid,
                        viewport,
                        width,
                        height
                    );
                }
            } else {
                // Игроки: если мастер выбрал токен, показываем радиус
                // только у него (при включённом showRange). Без фокуса —
                // у всех видимых токенов с showRange, как раньше.
                if (this.selectedTokenId) {
                    const focused = tokens.find(
                        (token) =>
                            token &&
                            token.id === this.selectedTokenId &&
                            token.visible !== false &&
                            token.showRange === true &&
                            token.dead !== true &&
                            !isFoggedToken(token)
                    );
                    if (focused) {
                        drawReachableCells(
                            ctx,
                            focused,
                            walls,
                            grid,
                            viewport,
                            width,
                            height
                        );
                    }
                } else {
                    for (const token of tokens) {
                        if (
                            token.visible === false ||
                            token.showRange !== true ||
                            token.dead === true ||
                            isFoggedToken(token)
                        ) {
                            continue;
                        }
                        drawReachableCells(
                            ctx,
                            token,
                            walls,
                            grid,
                            viewport,
                            width,
                            height
                        );
                    }
                }
            }
        }

        if (this.role === "master" || this.scene.showWalls === true) {
            drawWalls(ctx, walls, grid, viewport, width, height);
        }

        if (this.showTokens) {
            // Токены: у игроков скрытые и закрытые туманом не рисуются;
            // выбранный рисуется последним
            const visibleTokens = tokens.filter(
                (token) =>
                    this.role !== "players" ||
                    (token.visible !== false && !isFoggedToken(token))
            );
            const ordered = visibleTokens
                .filter((token) => token.id !== this.selectedTokenId)
                .concat(
                    visibleTokens.filter(
                        (token) => token.id === this.selectedTokenId
                    )
                );

            for (const token of ordered) {
                const tokenUrl = assetUrl(
                    this.campaignId, token && token.image
                );
                const tokenImage = getCachedImage(tokenUrl);
                drawToken(
                    ctx,
                    token,
                    tokenImage,
                    grid,
                    viewport,
                    width,
                    height,
                    this.role,
                    token.id === this.selectedTokenId
                );
            }
        }

        // Туман рисуется после токенов и радиуса, но до служебных
        // элементов мастера. У игроков он непрозрачный, у мастера — 55%.
        // В фоне диалога и боя (showTokens=false) туман не рисуем.
        if (this.showTokens && fogEnabled) {
            drawFog(
                ctx,
                fog,
                grid,
                viewport,
                width,
                height,
                this.role,
                gridCells
            );
        }

        // Короткая подсветка токена поверх тумана (только мастер)
        if (
            this.role === "master" &&
            this.flashTokenId &&
            Date.now() < this.flashUntil
        ) {
            const flashed = tokens.find(
                (token) => token.id === this.flashTokenId
            );
            if (flashed) {
                const rect = mapRectToScreen(
                    tokenMapRect(flashed, grid),
                    viewport,
                    width,
                    height
                );
                const pulse =
                    0.5 + 0.5 * Math.sin((Date.now() % 360) / 360 * Math.PI * 2);
                ctx.save();
                ctx.strokeStyle = `rgba(255, 226, 120, ${0.55 + pulse * 0.45})`;
                ctx.lineWidth = 3 + pulse * 2.5;
                ctx.strokeRect(
                    rect.x - 4,
                    rect.y - 4,
                    rect.w + 8,
                    rect.h + 8
                );
                ctx.restore();
            }
        }

        // Рамки возможных целей в режиме «Атаковать» (только мастер)
        if (
            this.role === "master" &&
            this.attackTargetIds &&
            this.attackTargetIds.size > 0
        ) {
            for (const token of tokens) {
                if (!token || !this.attackTargetIds.has(token.id)) {
                    continue;
                }
                const rect = mapRectToScreen(
                    tokenMapRect(token, grid),
                    viewport,
                    width,
                    height
                );
                ctx.save();
                ctx.strokeStyle = "rgba(255, 92, 92, 0.95)";
                ctx.lineWidth = 2.5;
                ctx.setLineDash([7, 4]);
                ctx.shadowColor = "rgba(255, 60, 60, 0.65)";
                ctx.shadowBlur = 8;
                ctx.strokeRect(
                    rect.x - 3,
                    rect.y - 3,
                    rect.w + 6,
                    rect.h + 6
                );
                ctx.restore();
            }
        }

        // Рисунки и пинги лежат поверх тумана
        if (this.showTokens) {
            drawDrawings(
                ctx,
                this.drawings,
                grid,
                viewport,
                width,
                height
            );
            drawPings(
                ctx,
                this.pings,
                grid,
                viewport,
                width,
                height
            );
            drawPointerCursor(
                ctx,
                this.pointer,
                grid,
                viewport,
                width,
                height
            );

            if (hasActivePings(this.pings)) {
                this.requestRender();
            }
            if (hasActivePointerPulse(this.pointer)) {
                this.requestRender();
            }
        }

        if (this.role === "master") {
            const selected = tokens.find(
                (token) => token.id === this.selectedTokenId
            );
            if (selected) {
                drawTokenSpeedLabel(
                    ctx,
                    selected,
                    grid,
                    viewport,
                    width,
                    height
                );
            }

            if (this.wallPreview) {
                drawWallPreview(
                    ctx,
                    this.wallPreview,
                    grid,
                    viewport,
                    width,
                    height
                );
            }

            if (this.fogRectPreview) {
                drawFogRectPreview(
                    ctx,
                    this.fogRectPreview,
                    grid,
                    viewport,
                    width,
                    height
                );
            }

            const camera = cameraFromScene(this.scene, mapImage);
            drawCameraFrame(ctx, camera, viewport, width, height);
        }
    }

    destroy() {
        this.resizeObserver.disconnect();
        if (this.frameId !== null) {
            window.cancelAnimationFrame(this.frameId);
            this.frameId = null;
        }
        if (this.drawingExpiryTimer !== null) {
            window.clearTimeout(this.drawingExpiryTimer);
            this.drawingExpiryTimer = null;
        }
        if (this.flashTimer !== null) {
            window.clearInterval(this.flashTimer);
            this.flashTimer = null;
        }
    }
}
