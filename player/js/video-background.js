/**
 * 视频当前帧模糊背景：为每个 <video> 定时截帧、模糊处理后作为 video 背景，切换时交叉淡化。
 * 首次取视频第一帧（loadeddata / 就绪后立刻），之后按周期取当前帧。
 * 由 ScreenController 在创建与销毁 video 时调用 registerVideo / unregisterVideo。
 */
const BACKGROUND_INTERVAL = 10000;
const TRANSITION_DURATION = 3000;
const FIRST_FRAME_RETRY = 200;
const FRAME_DRAW_INTERVAL = 100;
const BLUR_PX = 12;
const MAX_CAPTURE_WIDTH = 480;

let enabled = true;
const entries = new Map(); // HTMLVideoElement -> entry
let regularTimer = null;
let firstFrameTimer = null;
let taintWarned = false;

// 缓入缓出，让背景变化更柔和
function easeInOut(t) {
    return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

function createEntry(video) {
    return {
        video,
        generation: 0, // 注销或关闭时自增，使进行中的交叉淡化失效
        lastFrame: null,
        transitioning: false,
        originalStyle: {
            backgroundImage: video.style.backgroundImage,
            backgroundSize: video.style.backgroundSize,
            backgroundPosition: video.style.backgroundPosition,
            backgroundRepeat: video.style.backgroundRepeat
        }
    };
}

function restoreStyle(entry) {
    const { video, originalStyle } = entry;
    video.style.backgroundImage = originalStyle.backgroundImage;
    video.style.backgroundSize = originalStyle.backgroundSize;
    video.style.backgroundPosition = originalStyle.backgroundPosition;
    video.style.backgroundRepeat = originalStyle.backgroundRepeat;
}

function captureFrame(video) {
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
        return null;
    }
    const scale = Math.min(1, MAX_CAPTURE_WIDTH / video.videoWidth);
    const width = Math.max(1, Math.round(video.videoWidth * scale));
    const height = Math.max(1, Math.round(video.videoHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    // 模糊画在图像上，而不是给 video 加 filter，避免连播放画面一起模糊
    ctx.filter = `blur(${BLUR_PX}px)`;
    const bleed = BLUR_PX * 2;
    ctx.drawImage(video, -bleed, -bleed, width + bleed * 2, height + bleed * 2);
    ctx.filter = "none";
    return canvas;
}

function frameToUrl(canvas) {
    try {
        return canvas.toDataURL("image/jpeg", 0.7);
    } catch (e) {
        if (!taintWarned) {
            console.warn("无法读取视频帧作为背景：视频源可能跨域，浏览器禁止导出画布。", e);
            taintWarned = true;
        }
        return null;
    }
}

function setImage(entry, canvas) {
    const url = frameToUrl(canvas);
    if (!url) {
        return false;
    }
    const { video } = entry;
    video.style.backgroundRepeat = "no-repeat";
    video.style.backgroundPosition = "center";
    video.style.backgroundSize = "cover";
    video.style.backgroundImage = `url("${url}")`;
    return true;
}

// background-image 不能用 CSS transition 过渡，这里用 canvas 逐帧交叉淡化
function transitionBackground(entry, from, to) {
    if (entry.transitioning) {
        return;
    }
    entry.transitioning = true;
    const generation = entry.generation;
    const canvas = document.createElement("canvas");
    canvas.width = to.width;
    canvas.height = to.height;
    const ctx = canvas.getContext("2d");
    const start = performance.now();
    let lastDraw = 0;

    function step(now) {
        if (generation !== entry.generation) {
            return;
        }
        const progress = Math.min(1, (now - start) / TRANSITION_DURATION);
        if (progress === 1 || now - lastDraw >= FRAME_DRAW_INTERVAL) {
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(from, 0, 0, canvas.width, canvas.height);
            ctx.globalAlpha = easeInOut(progress);
            ctx.drawImage(to, 0, 0, canvas.width, canvas.height);
            ctx.globalAlpha = 1;
            if (!setImage(entry, canvas)) {
                entry.transitioning = false;
                return;
            }
            lastDraw = now;
        }
        if (progress < 1) {
            requestAnimationFrame(step);
        } else {
            entry.lastFrame = to;
            entry.transitioning = false;
        }
    }
    requestAnimationFrame(step);
}

// 返回是否已有背景帧；first 为 true 时直接应用首帧，不做交叉淡化
function updateBackground(entry, first = false) {
    const { video } = entry;
    let frame = null;
    try {
        frame = captureFrame(video);
    } catch (e) {
        console.warn("截取视频帧失败：", e);
        return false;
    }
    if (!frame) {
        return false;
    }
    if (first || !entry.lastFrame) {
        if (!setImage(entry, frame)) {
            return false;
        }
        entry.lastFrame = frame;
        return true;
    }
    // 暂停时当前帧没变，跳过无意义的截帧与淡化
    if (!video.paused) {
        transitionBackground(entry, entry.lastFrame, frame);
    }
    return true;
}

function onFirstFrame(event) {
    const entry = entries.get(event.currentTarget);
    if (!entry || entry.lastFrame) return;

    // 等待浏览器完成一帧合成后再 drawImage，避免 loadeddata 刚触发时画到空帧。
    requestAnimationFrame(() => {
        if (entries.get(entry.video) === entry && !entry.lastFrame) {
            updateBackground(entry, true);
            requestAnimationFrame(() => {
                if (entries.get(entry.video) === entry && !entry.lastFrame) {
                    updateBackground(entry, true);
                }
            });
        }
    });
}

function onDecodedFrame(entry) {
    if (!entry || entry.lastFrame) return;
    onFirstFrame({ currentTarget: entry.video });
}

function hasPendingFirstFrame() {
    for (const entry of entries.values()) {
        if (!entry.lastFrame) {
            return true;
        }
    }
    return false;
}

function syncTimers() {
    if (!enabled || !entries.size) {
        if (regularTimer) {
            clearInterval(regularTimer);
            regularTimer = null;
        }
        if (firstFrameTimer) {
            clearInterval(firstFrameTimer);
            firstFrameTimer = null;
        }
        return;
    }
    if (!regularTimer) {
        regularTimer = setInterval(() => {
            for (const entry of [...entries.values()]) {
                updateBackground(entry);
            }
        }, BACKGROUND_INTERVAL);
    }
    if (!firstFrameTimer) {
        // 视频未就绪时高频重试，取到首帧后自动停止
        firstFrameTimer = setInterval(() => {
            for (const entry of [...entries.values()]) {
                if (!entry.lastFrame) {
                    updateBackground(entry, true);
                }
            }
            if (!hasPendingFirstFrame()) {
                clearInterval(firstFrameTimer);
                firstFrameTimer = null;
            }
        }, FIRST_FRAME_RETRY);
    }
}

export function registerVideo(video) {
    if (!video || entries.has(video)) {
        return;
    }
    const entry = createEntry(video);
    entries.set(video, entry);

    for (const eventName of ["loadedmetadata", "loadeddata", "canplay", "seeked", "playing"]) {
        video.addEventListener(eventName, onFirstFrame);
    }
    if (typeof video.requestVideoFrameCallback === "function") {
        const retryDecodedFrame = () => {
            onDecodedFrame(entry);
            if (entries.get(video) === entry && !entry.lastFrame) {
                entry.videoFrameCallbackId = video.requestVideoFrameCallback(retryDecodedFrame);
            }
        };
        entry.videoFrameCallbackId = video.requestVideoFrameCallback(retryDecodedFrame);
    }

    if (enabled) {
        updateBackground(entry, true); // 已就绪时立即取到第一帧
    }
    syncTimers();
}

export function unregisterVideo(video) {
    const entry = entries.get(video);
    if (!entry) {
        return;
    }
    for (const eventName of ["loadedmetadata", "loadeddata", "canplay", "seeked", "playing"]) {
        video.removeEventListener(eventName, onFirstFrame);
    }
    if (entry.videoFrameCallbackId != null
        && typeof video.cancelVideoFrameCallback === "function") {
        video.cancelVideoFrameCallback(entry.videoFrameCallbackId);
    }
    entry.generation++;
    entry.transitioning = false;
    restoreStyle(entry);
    entries.delete(video);
    syncTimers();
}

export function setBackgroundEnabled(value) {
    const next = Boolean(value);
    if (next === enabled) {
        return;
    }
    enabled = next;
    for (const entry of entries.values()) {
        entry.generation++;
        entry.transitioning = false;
        if (enabled) {
            updateBackground(entry, true);
        } else {
            restoreStyle(entry);
            entry.lastFrame = null;
        }
    }
    syncTimers();
}
