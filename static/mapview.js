// Общий модуль отрисовки карты сцены на canvas.
// Используется редактором мастера и экраном игроков.
// Здесь же собрана вся математика координат: клетки, пиксели карты, экран.

import { normalizeWalls, reachableCells } from "./movement.js";

export const CAMERA_ASPECT = 16 / 9;

const DEFAULT_GRID_SIZE = 70;
const DEFAULT_CAMERA = { x: 0, y: 0, w: 1920, h: 1080 };
const GRID_LINE_COLOR = "rgba(255, 255, 255, 0.18)";
const GAME_CAMERA_COLOR = "#ffd34d";
const WALL_COLOR = "#ff7a45";
const RANGE_FILL = "rgba(72, 220, 120, 0.28)";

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
    const screenSide = Math.min(Math.abs(rect.w), Math.abs(rect.h));

    ctx.save();
    ctx.globalAlpha = hidden ? 0.35 : 1;

    // Подложка на случай, если картинка ещё не загрузилась
    ctx.fillStyle = "rgba(18, 18, 24, 0.75)";
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h);

    if (image) {
        drawImageCover(ctx, image, rect.x, rect.y, rect.w, rect.h);
    } else {
        ctx.fillStyle = "rgba(255, 255, 255, 0.16)";
        ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    }

    ctx.strokeStyle = "rgba(0, 0, 0, 0.65)";
    ctx.lineWidth = 1;
    ctx.strokeRect(rect.x + 0.5, rect.y + 0.5, rect.w - 1, rect.h - 1);
    ctx.restore();

    if (role === "master" && hidden) {
        // Пометка скрытого токена видна только мастеру
        ctx.save();
        ctx.strokeStyle = "rgba(255, 196, 110, 0.9)";
        ctx.lineWidth = 1.5;
        ctx.setLineDash([5, 4]);
        ctx.strokeRect(rect.x, rect.y, rect.w, rect.h);
        ctx.restore();
    }

    drawTokenName(
        ctx,
        token.name || "",
        rect.x + rect.w / 2,
        rect.y + rect.h + 2,
        screenSide,
        role === "master" && hidden ? "(скрыт)" : ""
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
        this.wallPreview = null;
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

    setWallPreview(wall) {
        this.wallPreview = wall || null;
        this.requestRender();
    }

    requestRender() {
        if (this.frameId !== null) return;
        this.frameId = window.requestAnimationFrame(() => {
            this.frameId = null;
            this.render();
        });
    }

    ensureAssets() {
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

        // Радиус хода: у мастера — у выбранного токена; у игроков —
        // у выбранного мастером токена (если showRange), либо у всех
        // видимых токенов с showRange, когда никто не выбран
        if (this.showTokens) {
            if (this.role === "master") {
                const selected = tokens.find(
                    (token) => token.id === this.selectedTokenId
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
                            token.showRange === true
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
                            token.showRange !== true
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
            // Токены: у игроков скрытые не рисуются;
            // выбранный рисуется последним
            const visibleTokens = tokens.filter(
                (token) => this.role !== "players" || token.visible !== false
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
    }
}
