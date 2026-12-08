// Музыкальный плеер с кроссфейдом на двух <audio>.
// Используется окном мастера (sink "master") и страницей /players (sink "players").

const CROSSFADE_MS = 1500;
const STOP_FADE_MS = 1500;
const FADE_STEP_MS = 30;
const DEFAULT_VOLUME = 0.8;

/** URL файла музыки внутри кампании или null для небезопасного пути. */
export function musicFileUrl(campaignId, track) {
    if (!campaignId || typeof track !== "string") return null;

    const parts = track.replace(/\\/g, "/").split("/").filter(Boolean);
    if (parts.length === 0) return null;
    if (parts.some((part) => part === "." || part === "..")) return null;

    return `/campaigns/${encodeURIComponent(campaignId)}/${parts
        .map((part) => encodeURIComponent(part))
        .join("/")}`;
}

/** Приводит состояние музыки к предсказуемому виду. */
export function normalizeMusicState(music) {
    if (!music || typeof music !== "object") return null;

    const rawVolume = Number(music.volume);
    const volume = Number.isFinite(rawVolume)
        ? Math.min(Math.max(rawVolume, 0), 1)
        : DEFAULT_VOLUME;

    return {
        track:
            typeof music.track === "string" && music.track
                ? music.track
                : null,
        campaign:
            typeof music.campaign === "string" && music.campaign
                ? music.campaign
                : null,
        playing: Boolean(music.playing),
        volume,
        sink: music.sink === "players" ? "players" : "master",
    };
}

export class MusicPlayer {
    /**
     * @param {{
     *   sink: "master"|"players",
     *   onBlockedChange?: (blocked: boolean) => void,
     * }} options
     */
    constructor(options = {}) {
        this.role = options.sink === "players" ? "players" : "master";
        this.onBlockedChange =
            typeof options.onBlockedChange === "function"
                ? options.onBlockedChange
                : null;

        this.audios = [this.createAudio(), this.createAudio()];
        this.activeIndex = 0;

        this.state = null;
        this.currentUrl = null;
        this.targetUrl = null;
        this.currentTrack = null;
        this.currentCampaign = null;

        this.volume = DEFAULT_VOLUME;
        this.playing = false;
        this.blocked = false;

        this.fadeTimer = null;
        this.fadeGeneration = 0;
    }

    createAudio() {
        const audio = new Audio();
        audio.loop = true;
        audio.preload = "auto";
        audio.volume = 0;
        return audio;
    }

    get activeAudio() {
        return this.audios[this.activeIndex];
    }

    get idleAudio() {
        return this.audios[1 - this.activeIndex];
    }

    setBlocked(blocked) {
        const next = Boolean(blocked);
        if (this.blocked === next) return;

        this.blocked = next;
        if (this.onBlockedChange) {
            this.onBlockedChange(next);
        }
    }

    stopFade() {
        if (this.fadeTimer !== null) {
            clearInterval(this.fadeTimer);
            this.fadeTimer = null;
        }
        this.fadeGeneration += 1;
    }

    stopImmediately({ clearBlocked = false } = {}) {
        this.stopFade();

        for (const audio of this.audios) {
            try {
                audio.pause();
            } catch {
                // Игнорируем ошибки остановки
            }
            try {
                audio.removeAttribute("src");
                audio.load();
            } catch {
                // Игнорируем ошибки очистки
            }
            audio.volume = 0;
        }

        this.currentUrl = null;
        this.targetUrl = null;
        this.currentTrack = null;
        this.currentCampaign = null;
        this.playing = false;

        if (clearBlocked) {
            this.setBlocked(false);
        }
    }

    /** Плавное появление трека, когда ничего не играло. */
    fadeInCurrent(url, track, campaign) {
        const audio = this.activeAudio;

        this.stopFade();
        this.targetUrl = url;

        try {
            audio.pause();
            audio.src = url;
            audio.currentTime = 0;
            audio.volume = 0;
            audio.loop = true;
        } catch {
            this.stopImmediately({ clearBlocked: true });
            return;
        }

        this.tryPlay(audio, () => {
            this.stopImmediately();
            this.setBlocked(true);
        });

        const generation = this.fadeGeneration;
        const start = performance.now();

        // play() мог синхронно упасть и всё уже остановить
        if (generation !== this.fadeGeneration) return;

        this.fadeTimer = setInterval(() => {
            if (generation !== this.fadeGeneration) return;

            const progress = Math.min(
                1,
                (performance.now() - start) / CROSSFADE_MS
            );
            audio.volume = this.volume * progress;

            if (progress < 1) return;

            clearInterval(this.fadeTimer);
            this.fadeTimer = null;
            audio.volume = this.volume;
            this.currentUrl = url;
            this.targetUrl = null;
            this.currentTrack = track;
            this.currentCampaign = campaign;
        }, FADE_STEP_MS);
    }

    crossfadeTo(url, track, campaign) {
        const from = this.activeAudio;
        const to = this.idleAudio;
        const fromVolume = from.paused ? 0 : from.volume;

        this.stopFade();
        this.targetUrl = url;

        try {
            to.pause();
            to.src = url;
            to.currentTime = 0;
            to.volume = 0;
            to.loop = true;
        } catch {
            this.stopImmediately({ clearBlocked: true });
            return;
        }

        this.tryPlay(to, () => {
            this.stopImmediately();
            this.setBlocked(true);
        });

        const generation = this.fadeGeneration;
        const start = performance.now();

        // play() мог синхронно упасть и всё уже остановить
        if (generation !== this.fadeGeneration) return;

        this.fadeTimer = setInterval(() => {
            if (generation !== this.fadeGeneration) return;

            const progress = Math.min(
                1,
                (performance.now() - start) / CROSSFADE_MS
            );

            from.volume = Math.max(0, fromVolume * (1 - progress));
            to.volume = Math.max(0, this.volume * progress);

            if (progress < 1) return;

            clearInterval(this.fadeTimer);
            this.fadeTimer = null;

            try {
                from.pause();
                from.removeAttribute("src");
                from.load();
            } catch {
                // Игнорируем ошибки очистки старого трека
            }
            from.volume = 0;

            this.activeIndex = this.activeIndex === 0 ? 1 : 0;
            to.volume = this.volume;

            this.currentUrl = url;
            this.targetUrl = null;
            this.currentTrack = track;
            this.currentCampaign = campaign;
        }, FADE_STEP_MS);
    }

    fadeOutAndClear() {
        this.stopFade();

        const audioA = this.audios[0];
        const audioB = this.audios[1];

        const hasAudio =
            !audioA.paused ||
            !audioB.paused ||
            this.currentUrl !== null ||
            this.targetUrl !== null;

        if (!hasAudio) {
            this.stopImmediately({ clearBlocked: true });
            return;
        }

        this.playing = false;
        this.setBlocked(false);

        const startVolumeA = audioA.paused ? 0 : audioA.volume;
        const startVolumeB = audioB.paused ? 0 : audioB.volume;
        const generation = this.fadeGeneration;
        const start = performance.now();

        this.fadeTimer = setInterval(() => {
            if (generation !== this.fadeGeneration) return;

            const progress = Math.min(
                1,
                (performance.now() - start) / STOP_FADE_MS
            );

            audioA.volume = Math.max(
                0,
                startVolumeA * (1 - progress)
            );
            audioB.volume = Math.max(
                0,
                startVolumeB * (1 - progress)
            );

            if (progress < 1) return;

            this.stopImmediately();
            this.setBlocked(false);
        }, FADE_STEP_MS);
    }

    tryPlay(audio, onBlocked = null) {
        let promise;

        try {
            promise = audio.play();
        } catch (error) {
            console.warn("Не удалось запустить музыку:", error);
            if (onBlocked) {
                onBlocked();
            } else {
                this.setBlocked(true);
            }
            return;
        }

        if (promise && typeof promise.then === "function") {
            promise
                .then(() => {
                    this.setBlocked(false);
                })
                .catch((error) => {
                    if (error && error.name === "AbortError") return;

                    console.warn(
                        "Автовоспроизведение музыки заблокировано:",
                        error
                    );
                    try {
                        audio.pause();
                    } catch {
                        // Игнорируем
                    }

                    if (onBlocked) {
                        onBlocked();
                    } else {
                        this.setBlocked(true);
                    }
                });
        }
    }

    /**
     * Применяет музыкальное состояние.
     * Дубли (тот же трек и кампания) не перезапускают воспроизведение.
     */
    setState(rawMusic) {
        const music = normalizeMusicState(rawMusic);
        this.state = music;

        // Звук воспроизводит только та страница, для которой предназначен sink
        if (!music || music.sink !== this.role) {
            this.stopImmediately({ clearBlocked: true });
            return;
        }

        this.volume = music.volume;

        if (!music.track) {
            this.fadeOutAndClear();
            return;
        }

        const url = musicFileUrl(music.campaign, music.track);
        if (!url) {
            this.stopImmediately({ clearBlocked: true });
            return;
        }

        if (!music.playing) {
            // Пауза: позиция сохраняется, если это тот же трек
            this.stopFade();
            this.playing = false;
            this.setBlocked(false);

            if (this.currentUrl === url) {
                try {
                    this.activeAudio.pause();
                    this.idleAudio.pause();
                } catch {
                    // Игнорируем
                }
            } else {
                this.stopImmediately();
                this.currentTrack = music.track;
                this.currentCampaign = music.campaign;
                this.currentUrl = null;
            }
            return;
        }

        this.playing = true;

        if (this.currentUrl === url) {
            // Тот же трек уже выбран — не перезапускаем
            if (this.fadeTimer !== null) {
                const idle = this.idleAudio;

                this.stopFade();
                this.targetUrl = null;

                // Если шёл кроссфейд на другой трек, гасим его
                try {
                    idle.pause();
                    idle.removeAttribute("src");
                    idle.load();
                } catch {
                    // Игнорируем
                }
                idle.volume = 0;
            }

            const audio = this.activeAudio;
            audio.volume = this.volume;

            if (audio.paused) {
                this.tryPlay(audio);
            } else {
                this.setBlocked(false);
            }
            return;
        }

        if (this.targetUrl === url && this.fadeTimer !== null) {
            // Кроссфейд на этот трек уже идёт
            return;
        }

        if (!this.currentUrl) {
            this.fadeInCurrent(url, music.track, music.campaign);
        } else {
            this.crossfadeTo(
                url,
                music.track,
                music.campaign
            );
        }
    }

    /** Повторная попытка запуска после клика пользователя. */
    unlock() {
        this.setBlocked(false);

        if (this.state && this.state.playing) {
            this.setState(this.state);
        }
    }
}
