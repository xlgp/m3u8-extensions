// 通用播放策略配置：并发路数、内存上限、初始音量。
// 具体播放器（DPlayer / xgplayer / ArtPlayer）的选项与 hls.js 参数在 player-adapter.js 中维护。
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

// 默认音量 100%，由播放器适配器在初始化时显式设置。
export const INITIAL_VOLUME = 1;
