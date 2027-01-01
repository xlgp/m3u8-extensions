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
// 多屏同播时主要内存来自 MSE SourceBuffer 与解码帧缓冲，这里收紧缓冲相关参数。
const HLS_LOW_MEMORY_CONFIG = {
  autoStartLoad: false, // 由 MemoryManager 决定哪几路可以开始拉流
  maxBufferLength: 10,
  maxMaxBufferLength: 30,
  maxBufferSize: 15 * 1000 * 1000,
  backBufferLength: 10,
  frontBufferFlushThreshold: 20, // 限制前向缓冲继续膨胀
  capLevelToPlayerSize: true, // 小播放区不拉高分辨率流
  lowLatencyMode: false,
  enableWorker: true,
  // MV3 的 extension_pages CSP 只允许 script-src/worker-src 'self'，
  // 指向包内同源文件，避免 hls.js 回退到 blob: Worker。
  workerPath: new URL('../vendor/hls.worker.js', import.meta.url).href
};

const MEDIA_RETRY_LIMIT = 3;
const RECOVERY_TIMEOUT_MS = 5000; // 恢复标志最长保留时间，防止未收到缓冲成功事件时永久锁死
const VIDEO_ERROR_FALLBACK_MS = 1500; // 原生 video error 后等待 hls 错误上报的兜底时间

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
    onRemove = () => {},
    onToggleOrientation = () => {},
    onEditUrl = () => {}
  }) {
    this.mount = mount;
    this.onEvent = onEvent;
    this.destroyed = false;
    this.loadingEnabled = false; // 内存调度当前是否允许这一路拉流
    this.loadingStarted = false; // 是否已首次 startLoad，之后只做 pause/resumeBuffering
    this.recovering = false; // 媒体错误恢复互斥，防止同一错误重复触发
    this.retryCount = 0;
    this._pendingResumeTime = 0; // 恢复时恰好被停用，待下次激活续播的位置
    this._recoveryTimer = null;
    this._nativeErrorTimer = null;
    this._onVideoError = null;

    const dp = new window.DPlayer({
      ...DPLAYER_OPTIONS,
      container: mount,
      contextmenu: [
        { text: '复制链接', click: () => navigator.clipboard && navigator.clipboard.writeText(url) },
        { text: '更换链接', click: () => onEditUrl() },
        { text: '切换横竖屏', click: () => onToggleOrientation() },
        { text: '重新加载', click: () => onReload() },
        { text: '删除播放区', click: () => onRemove() }
      ],
      video: {
        // 传入空 url，避免 DPlayer 模板给 <video> 写入原生 src 先触发浏览器原生 HLS。
        url: '',
        type: 'hls',
        // DPlayer 1.27 在浏览器声称支持原生 HLS 时（Chrome 142+ canPlayType 返回 "maybe"）
        // 会把 hls 类型降级为 normal 而不创建 hls.js 实例，导致走浏览器原生 HLS 并在部分
        // TS 流上报 DTS 乱序。这里通过 customType.hls 绕过其降级判断，固定使用 hls.js + MSE。
        customType: {
          hls: (video, player) => {
            const hls = new window.Hls(HLS_LOW_MEMORY_CONFIG);
            player.plugins.hls = hls;
            player.options.video.url = url;
            hls.loadSource(url);
            hls.attachMedia(video);
            player.events.on('destroy', () => {
              hls.destroy();
              delete player.plugins.hls;
            });
          }
        }
      }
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
    // 原生 video 错误：优先交给 hls.js 的 ERROR 事件处理。
    // 若短时间内没有收到 hls 错误且错误仍在，兜底触发一次媒体恢复，避免静默卡死。
    this._onVideoError = (event) => {
      if (this.destroyed) return;
      const mediaError = this.video.error;
      console.error('video error', {
        code: mediaError ? mediaError.code : null,
        message: mediaError ? mediaError.message : '',
        src: this.video.currentSrc,
        event
      });
      if (this.hls) {
        clearTimeout(this._nativeErrorTimer);
        this._nativeErrorTimer = setTimeout(() => {
          this._nativeErrorTimer = null;
          if (this.destroyed || this.recovering || !this.video || this.video.error !== mediaError) return;
          this._recoverMediaError({ details: 'videoError' });
        }, VIDEO_ERROR_FALLBACK_MS);
        return;
      }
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
    // 有新分片成功追加即说明播放恢复，清零重试计数并解除恢复锁。
    hls.on(Hls.Events.FRAG_BUFFERED, () => {
      if (this.destroyed) return;
      this.retryCount = 0;
      this._clearRecovery();
    });
  }

  _clearRecovery() {
    this.recovering = false;
    clearTimeout(this._recoveryTimer);
    this._recoveryTimer = null;
    clearTimeout(this._nativeErrorTimer);
    this._nativeErrorTimer = null;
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
    if (this._nativeErrorTimer) {
      clearTimeout(this._nativeErrorTimer);
      this._nativeErrorTimer = null;
    }
    const Hls = window.Hls;
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
      if (this.loadingEnabled && this.retryCount < MEDIA_RETRY_LIMIT) {
        this.retryCount++;
        this.loadingStarted = true;
        this.hls.startLoad();
        return;
      }
      this._emit('error', `播放失败：${data.details || '网络错误'}`);
      return;
    }
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
      this._recoverMediaError(data);
      return;
    }
    this._emit('error', `播放失败：${data.details || '未知错误'}`);
  }

  // 媒体错误恢复：hls.js 的 recoverMediaError 内部只在 currentTime 为真时 startLoad，
  // autoStartLoad:false 下 0 秒处会静默停住；这里统一接管续播位置：
  // 首次原位恢复，连续失败则跳过出错分片，避免在同一坏片循环重试。
  _recoverMediaError(data) {
    if (this.recovering) return;
    if (this.retryCount >= MEDIA_RETRY_LIMIT) {
      this._emit('error', `播放失败：${(data && data.details) || '媒体解码错误'}`);
      return;
    }
    this.retryCount++;
    this.recovering = true;
    clearTimeout(this._recoveryTimer);
    this._recoveryTimer = setTimeout(() => {
      this.recovering = false;
      this._recoveryTimer = null;
    }, RECOVERY_TIMEOUT_MS);

    const video = this.video;
    const currentTime = video ? video.currentTime : 0;
    const frag = data && data.frag;
    if (this.retryCount > 1 && frag && frag.end && currentTime < frag.end) {
      this._restartLoading(frag.end + 0.1);
      return;
    }
    if (this.retryCount === 1) {
      this.hls.recoverMediaError();
      if (this.loadingEnabled) {
        this.loadingStarted = true;
        if (!currentTime) this.hls.startLoad();
      } else {
        this.loadingStarted = false;
        this._pendingResumeTime = currentTime;
        this.hls.stopLoad();
      }
      return;
    }
    this._restartLoading(currentTime);
  }

  // 重建 MediaSource 并从指定位置继续拉流，用于跳过出错分片或原位重试。
  _restartLoading(resumeTime) {
    const hls = this.hls;
    const video = this.video;
    if (!hls || !video) return;
    this.loadingStarted = false;
    hls.stopLoad();
    hls.detachMedia();
    hls.attachMedia(video);
    if (!this.loadingEnabled) {
      this._pendingResumeTime = resumeTime;
      return;
    }
    this.loadingStarted = true;
    if (resumeTime > 0) hls.startLoad(resumeTime);
    else hls.startLoad();
  }

  // 内存调度开关：首次激活才 startLoad；之后只暂停/恢复缓冲调度，
  // 避免 stopLoad 中断在途分片或 append 后重新追加同一分片导致 DTS 乱序。
  setLoading(enabled) {
    this.loadingEnabled = Boolean(enabled);
    if (!this.hls) return;
    if (this.loadingEnabled) {
      if (!this.loadingStarted) {
        this.loadingStarted = true;
        const resumeTime = this._pendingResumeTime;
        this._pendingResumeTime = 0;
        if (resumeTime > 0) this.hls.startLoad(resumeTime);
        else this.hls.startLoad();
      } else {
        this.hls.resumeBuffering();
      }
    } else if (this.loadingStarted) {
      this.hls.pauseBuffering();
    }
  }

  // DPlayer#destroy 会清空 DOM、解绑全局快捷键/右键监听，
  // 并通过 destroy 事件销毁 customType.hls 中创建的 Hls 实例，释放 MediaSource 与解码器。
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this._clearRecovery();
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
