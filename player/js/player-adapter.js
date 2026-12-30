// 播放器适配层：把具体播放器（当前为 DPlayer + hls.js）的初始化、事件、拉流控制、
// 销毁以及播放器私有 DOM/CSS 等细节集中在这里。
// ScreenController 只依赖下面的适配器接口；日后更换 xgplayer、ArtPlayer 等播放器时：
// 1. 新增一个实现相同接口的适配器类（或改写 DPlayerAdapter）；
// 2. 修改文件末尾的 createPlayerAdapter / isPlayerSupported；
// 3. 更新 index.html 里的 vendor 脚本、index.css 里的播放器样式，
//    以及下方 PLAYER_DRAG_CANCEL 选择器。
//
// 适配器接口：
// - video: HTMLVideoElement，供播放区做原生媒体事件监听、播放/暂停与背景截帧
// - onEvent(event, payload): 通过构造参数传入，事件约定：
//   - 'loaded'     媒体已有数据可播放（对应 loadedmetadata/canplay/playing）
//   - 'metadata'   分辨率就绪，payload = { width, height }
//   - 'fullscreen' 全屏/网页全屏状态变化，payload = boolean
//   - 'error'      不可恢复的播放错误，payload = 错误文案
// - setLoading(enabled): 开关拉流，供内存调度暂停/恢复
// - destroy(): 释放播放器与媒体资源，并还原挂载容器

// 拖拽区块时，播放器内部这些区域不触发 gridstack 拖拽。
export const PLAYER_DRAG_CANCEL = '.dplayer-controller, .dplayer-menu';

// 默认值对照：maxBufferLength 30s、maxMaxBufferLength 600s、maxBufferSize 60MB、
// backBufferLength 90s、frontBufferFlushThreshold Infinity、capLevelToPlayerSize false。
// 多屏同播时主要内存来自 MSE SourceBuffer 与解码帧缓冲，这里全部收紧。
const HLS_LOW_MEMORY_CONFIG = {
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

// DPlayer 全局选项。mutex 必须为 false，否则其默认互斥逻辑会在一路播放时暂停其他屏。
// autoplay 交给 MemoryManager 控制；danmaku 不启用，避免外部弹幕接口与额外开销。
const DPLAYER_OPTIONS = {
  lang: 'zh-cn',
  screenshot: true,
  hotkey: true,
  preload: 'none',
  autoplay: false,
  mutex: false
};

export class DPlayerAdapter {
  constructor(mount, {
    url,
    volume = 1,
    onEvent = () => {},
    onReload = () => {},
    onRemove = () => {}
  }) {
    this.mount = mount;
    this.onEvent = onEvent;
    this.destroyed = false;
    this.loadingEnabled = false; // 内存调度当前是否允许这一路拉流
    this.retryCount = 0;
    this._onVideoError = null;

    const dp = new window.DPlayer({
      ...DPLAYER_OPTIONS,
      container: mount,
      pluginOptions: { hls: HLS_LOW_MEMORY_CONFIG },
      contextmenu: [
        { text: '复制链接', click: () => navigator.clipboard && navigator.clipboard.writeText(url) },
        { text: '重新加载', click: () => onReload() },
        { text: '删除播放区', click: () => onRemove() }
      ],
      video: { url, type: 'hls' }
    });
    this.player = dp;
    this.video = dp.video;
    this.hls = dp.plugins.hls || null;

    // 无 link 的菜单项会被 DPlayer 渲染成 javascript: URL，在 MV3 CSP 下只是徒增警告。
    mount.querySelectorAll('.dplayer-menu-item a').forEach((anchor) => {
      if (anchor.getAttribute('href') === 'javascript:void(0);') anchor.removeAttribute('href');
    });

    // 音量固定 100% 且取消静音；不靠静音绕过自动播放策略，
    // 被策略拒绝时由 ScreenController 改为等待用户操作后再播放。
    dp.volume(volume, true, true);
    this.video.muted = false;

    this._bindPlayerEvents();
    this._bindVideoError();
    if (this.hls) this._bindHlsEvents();

    // 已就绪时立即补发，避免错过首个媒体事件。
    if (this.video.readyState >= 1) {
      this._emit('loaded');
      this._emitMetadata(this.video.videoWidth, this.video.videoHeight);
    }
  }

  _emit(event, payload) {
    if (this.destroyed) return;
    this.onEvent(event, payload);
  }

  _emitMetadata(width, height) {
    if (!width || !height) return;
    this._emit('metadata', { width, height });
  }

  _bindPlayerEvents() {
    const dp = this.player;
    const raise = () => this._emit('fullscreen', true);
    const drop = () => this._emit('fullscreen', false);
    dp.on('fullscreen', raise);
    dp.on('webfullscreen', raise);
    dp.on('fullscreen_cancel', drop);
    dp.on('webfullscreen_cancel', drop);

    // 任一媒体事件到达即认为已加载，隐藏表单；播放中的状态以 playing 为准。
    for (const name of ['loadedmetadata', 'canplay', 'playing']) {
      dp.on(name, () => this._emit('loaded'));
    }
    dp.on('loadedmetadata', () => {
      this._emitMetadata(this.video.videoWidth, this.video.videoHeight);
    });
  }

  _bindVideoError() {
    // 原生 video 错误：使用 hls.js 时错误由其自己的 ERROR 事件上报，避免重复触发。
    this._onVideoError = (event) => {
      if (this.destroyed) return;
      const mediaError = this.video.error;
      console.error('video error', {
        code: mediaError ? mediaError.code : null,
        message: mediaError ? mediaError.message : '',
        src: this.video.currentSrc,
        event
      });
      if (this.hls) return;
      this._emit('error', '视频加载失败');
    };
    this.video.addEventListener('error', this._onVideoError);
  }

  _bindHlsEvents() {
    const Hls = window.Hls;
    const hls = this.hls;

    hls.on(Hls.Events.ERROR, (_event, data) => this._onHlsError(data));
    hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
      if (this.destroyed) return;
      this._syncLiveState();
      // 清单里的分辨率比 loadedmetadata 更早到达，可提前判定横竖屏。
      const level = data && data.levels && data.levels[0];
      if (level) this._emitMetadata(level.width, level.height);
    });
  }

  // 直播流隐藏进度条/倍速，显示 LIVE 标记（DPlayer 私有行为）。
  _syncLiveState() {
    if (!this.player || !this.hls) return;
    const levels = this.hls.levels || [];
    const live = levels.length > 0 && !!(levels[0].details && levels[0].details.live);
    this.player.options.live = live;
    this.mount.classList.toggle('dplayer-live', live);
  }

  _onHlsError(data) {
    if (this.destroyed || !data || !data.fatal || !this.hls) return;
    const Hls = window.Hls;
    if (this.retryCount < 3) {
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR && this.loadingEnabled) {
        this.retryCount++;
        this.hls.startLoad();
        return;
      }
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
        this.retryCount++;
        this.hls.recoverMediaError();
        return;
      }
    }
    this._emit('error', `播放失败：${data.details || '未知错误'}`);
  }

  // 内存调度开关：只在允许拉流时启动加载，其余暂停拉流但保留缓冲与最后一帧。
  setLoading(enabled) {
    this.loadingEnabled = Boolean(enabled);
    if (!this.hls) return;
    if (this.loadingEnabled) this.hls.startLoad();
    else this.hls.stopLoad();
  }

  // DPlayer#destroy 会清空 DOM、解绑全局快捷键/右键监听，
  // 并通过 destroy 事件销毁其内部 Hls 实例，释放 MediaSource 与解码器。
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this._onVideoError && this.video) {
      this.video.removeEventListener('error', this._onVideoError);
      this._onVideoError = null;
    }
    if (this.player) {
      this.player.destroy();
      this.player = null;
    }
    this.hls = null;
    this.video = null;
    this.mount.className = 'player-mount';
    this.mount.style.zIndex = '';
  }
}

export function isPlayerSupported() {
  return Boolean(window.DPlayer && window.Hls && window.Hls.isSupported());
}

// 当前播放器工厂；更换播放器只需在这里返回新的适配器实例。
export function createPlayerAdapter(mount, options) {
  if (!isPlayerSupported()) return null;
  return new DPlayerAdapter(mount, options);
}
