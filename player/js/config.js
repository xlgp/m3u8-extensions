// 播放策略的唯一配置来源：并发路数、内存上限、hls.js 低内存参数。
// 后续「按视频横竖屏/尺寸动态生成大小不一的播放区」时，布局模块应通过
// resolveMaxActivePlayers() 取得配额并调用 MemoryManager#setMaxActivePlayers() 更新，
// 使同时播放路数随播放区数量、渲染尺寸、视口面积联动，不要在布局里另写死数字。

export const DEFAULT_MAX_ACTIVE_PLAYERS = 4;

export const playerConfig = {
  maxActivePlayers: DEFAULT_MAX_ACTIVE_PLAYERS,
  // JS 堆的软阈值，仅作降级参考；视频解码帧与 GPU 内存不在 performance.memory 统计内。
  memorySoftLimitMB: 400,
  memoryRecoverMB: 240,
  memorySampleIntervalMs: 5000
};

// 动态布局接入点：layout 形如 { screenCount, viewportWidth, viewportHeight, totalRenderArea }。
// 配额以 maxActivePlayers（默认 2）为上限，且不超过实际播放区数量；
// 后续如需按视口面积/渲染尺寸进一步放大或收紧，只需在此函数内调整。
export function resolveMaxActivePlayers(layout) {
  const count = layout && layout.screenCount ? layout.screenCount : 1;
  return Math.max(1, Math.min(playerConfig.maxActivePlayers, count));
}

// 默认值对照：maxBufferLength 30s、maxMaxBufferLength 600s、maxBufferSize 60MB、
// backBufferLength 90s、frontBufferFlushThreshold Infinity、capLevelToPlayerSize false。
// 多屏同播时主要内存来自 MSE SourceBuffer 与解码帧缓冲，这里全部收紧。
export const HLS_LOW_MEMORY_CONFIG = {
  autoStartLoad: false, // 由 MemoryManager 决定哪几路可以开始拉流
  maxBufferLength: 10,
  maxMaxBufferLength: 30,
  maxBufferSize: 15 * 1000 * 1000,
  backBufferLength: 10,
  frontBufferFlushThreshold: 20,
  capLevelToPlayerSize: true, // 小播放区不拉高分辨率流
  lowLatencyMode: false,
  enableWorker: true,
  // MV3 的 extension_pages CSP 只允许 script-src/worker-src 'self'，
  // 指向包内同源文件，避免 hls.js 回退到 blob: Worker。
  workerPath: new URL('../vendor/hls.worker.js', import.meta.url).href
};

// 默认音量 100%。DPlayer 初始化读 localStorage 音量、忽略 options.volume，
// 因此由 ScreenController 显式调用 dp.volume(INITIAL_VOLUME, true, true) 设置。
export const INITIAL_VOLUME = 1;

// DPlayer 全局选项。mutex 必须为 false，否则其默认互斥逻辑会在一路播放时暂停其他屏。
// autoplay 交给 MemoryManager 控制；danmaku 不启用，避免外部弹幕接口与额外开销。
export const DPLAYER_OPTIONS = {
  lang: 'zh-cn',
  screenshot: true,
  hotkey: true,
  preload: 'none',
  autoplay: false,
  mutex: false
};
