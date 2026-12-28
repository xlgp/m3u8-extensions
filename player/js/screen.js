import { HLS_LOW_MEMORY_CONFIG, DPLAYER_OPTIONS, INITIAL_VOLUME } from './config.js';
import { registerVideo, unregisterVideo } from './video-background.js';

const PLAYABLE_STATES = ['loading', 'active', 'paused'];
const UI_AUTO_HIDE_MS = 3000; // 鼠标静止 3 秒后隐藏操作条与已加载视频的 form
let fullscreenCount = 0; // 同时处于全屏/网页全屏的播放器数量

// 单个播放区：持有一个 DPlayer 实例（完整控制器 UI）以及它内部创建的 Hls 实例。
// Hls 由 DPlayer 用 pluginOptions.hls 创建，可通过 player.plugins.hls 取回继续做内存调度。
// 布局变化不需要改动这里，只要 DOM 上仍是 .vd-wapper > .dplayer-mount 结构即可。
export class ScreenController {
  constructor(wrapper, { onActivity, onStateChange, onOrientationDetected, onToggleOrientation, onRemove } = {}) {
    this.wrapper = wrapper;
    this.mount = wrapper.querySelector('.dplayer-mount');
    this.form = wrapper.querySelector('form');
    this.input = wrapper.querySelector('input[name="url"]');
    this.clearInputBtn = wrapper.querySelector('.close');
    this.clearBtn = wrapper.querySelector('.clear');
    this.orientationBtn = wrapper.querySelector('.orientation-btn');
    this.hint = wrapper.querySelector('.state-hint');

    this.onActivity = onActivity || (() => {});
    this.onStateChange = onStateChange || (() => {});
    this.onOrientationDetected = onOrientationDetected || (() => {});
    this.onToggleOrientation = onToggleOrientation || (() => {});
    this.onRemove = onRemove || (() => {});

    this.player = null; // DPlayer 实例
    this.video = null;  // DPlayer 创建的 <video>
    this.hls = null;    // DPlayer 插件创建的 Hls 实例
    this.url = '';
    this.state = 'idle';
    this.visible = true;
    this.lastActiveAt = 0;
    this.retryCount = 0;
    this.loaded = false; // 视频是否真的加载成功，由 DPlayer 的媒体事件驱动
    this._wantedActive = false;
    this._awaitingGesture = false; // 自动播放被浏览器策略拒绝，等待用户操作后再播放
    this._userPaused = false; // 用户通过 DPlayer 控件手动暂停，切回页面时不自动恢复
    this._tearingDown = false;
    this._orientationReported = false; // 每条流只自动判定一次横竖屏，避免覆盖用户手动切换
    this._uiHideTimer = null; // 鼠标静止后隐藏操作条与已加载 form 的计时器
    this._videoHandlers = null; // 当前 video 实例注册的媒体事件回调，用于销毁前显式解绑

    this.wrapper.dataset.ui = 'hide';
    this._bindEvents();
    this.setState('idle');
    this._syncForm();
  }

  _bindEvents() {
    // 鼠标在本播放区内移动时显示操作条与已加载视频的 form，静止数秒或移出时立即隐藏。
    this.wrapper.addEventListener('pointermove', () => this._revealUi());
    this.wrapper.addEventListener('pointerleave', () => this._hideUi());
    this.wrapper.addEventListener('pointerdown', () => this.onActivity(this));

    this.form.addEventListener('submit', (event) => {
      event.preventDefault();
      this.load(this.input.value);
    });

    this.clearInputBtn.addEventListener('click', () => {
      this.input.value = '';
      this.input.focus();
    });

    this.clearBtn.addEventListener('click', () => this.onRemove(this));
    if (this.orientationBtn) {
      this.orientationBtn.addEventListener('click', () => this.onToggleOrientation(this));
    }
  }

  setState(state, message = '') {
    this.state = state;
    this.wrapper.dataset.state = state;
    this.hint.textContent = message;
  }

  isPlayable() {
    return this.url !== '' && PLAYABLE_STATES.includes(this.state);
  }

  // 鼠标活动显示操作条（以及加载成功时的 form）；持续静止则计时隐藏。
  _revealUi() {
    this.wrapper.dataset.ui = 'show';
    if (this._uiHideTimer) clearTimeout(this._uiHideTimer);
    this._uiHideTimer = setTimeout(() => {
      this.wrapper.dataset.ui = 'hide';
      this._uiHideTimer = null;
    }, UI_AUTO_HIDE_MS);
  }

  // 鼠标移出播放区时立即隐藏，过渡动画时长与显示时一致（均为 0.3s）。
  _hideUi() {
    if (this._uiHideTimer) {
      clearTimeout(this._uiHideTimer);
      this._uiHideTimer = null;
    }
    this.wrapper.dataset.ui = 'hide';
  }

  // form 只在「没有加载视频」或「加载失败」时始终显示；
  // 加载成功后由 data-ui 控制，与操作条显示/隐藏逻辑一致。
  _syncForm() {
    this.wrapper.dataset.form = this.loaded ? 'hide' : 'show';
  }

  // 依据视频真实宽高判定横竖屏；每条流只上报一次，避免覆盖用户手动切换。
  _reportOrientation(width, height) {
    if (this._orientationReported || !width || !height) return;
    this._orientationReported = true;
    this.onOrientationDetected(this, width >= height ? 'landscape' : 'portrait');
  }

  // DPlayer 的媒体事件才是加载成功的可靠信号（MANIFEST_PARSED 只代表清单就绪）。
  _markLoaded() {
    if (this._tearingDown || this.state === 'error') return;
    this.loaded = true;
    this._syncForm();
    if (this.state === 'loading' && this._wantedActive) this.setState('active');
  }

  load(rawUrl) {
    const url = (rawUrl || '').trim();
    if (!/^https?:\/\//i.test(url)) {
      this._fail('请输入有效的 http(s) 链接');
      return false;
    }
    if (!window.DPlayer || !window.Hls || !window.Hls.isSupported()) {
      this._fail('播放器组件未就绪或当前浏览器不支持 HLS');
      return false;
    }

    this._teardown({ clearInput: false });
    this.url = url;
    this.input.value = url;
    this.wrapper.classList.add('loaded');
    this.setState('loading', '等待播放配额…');

    const dp = new window.DPlayer({
      ...DPLAYER_OPTIONS,
      container: this.mount,
      pluginOptions: { hls: HLS_LOW_MEMORY_CONFIG },
      contextmenu: [
        { text: '复制链接', click: () => navigator.clipboard && navigator.clipboard.writeText(url) },
        { text: '重新加载', click: () => this.load(url) },
        { text: '删除播放区', click: () => this.onRemove(this) }
      ],
      video: { url, type: 'hls' }
    });
    this.player = dp;
    this.video = dp.video;
    this.hls = dp.plugins.hls || null;
    // 每个视频独立取当前帧作背景，首次用第一帧
    registerVideo(this.video);

    // 无 link 的菜单项会被 DPlayer 渲染成 javascript: URL，在 MV3 CSP 下只是徒增警告。
    this.mount.querySelectorAll('.dplayer-menu-item a').forEach((anchor) => {
      if (anchor.getAttribute('href') === 'javascript:void(0);') anchor.removeAttribute('href');
    });

    // 音量固定 100% 且取消静音；不靠静音绕过自动播放策略，
    // 被策略拒绝时改为等待用户操作后再播放。
    dp.volume(INITIAL_VOLUME, true, true);
    this.video.muted = false;
    this._bindVideoEvents();
    if (this.hls) this._bindHlsEvents();

    // 全屏时提升所在层，否则 mount 的 z-index:0 会把全屏播放器压在表单之下；
    // 同时隐藏栅格的缩放手柄与浮动按钮，避免它们盖在放大的视频上。
    let raised = false;
    const raise = () => {
      if (raised) return;
      raised = true;
      this.mount.style.zIndex = '100';
      fullscreenCount++;
      document.body.classList.add('player-fullscreen');
    };
    const drop = () => {
      if (!raised) return;
      raised = false;
      this.mount.style.zIndex = '';
      fullscreenCount = Math.max(0, fullscreenCount - 1);
      if (!fullscreenCount) document.body.classList.remove('player-fullscreen');
    };
    this._dropFullscreen = drop;
    dp.on('fullscreen', raise);
    dp.on('webfullscreen', raise);
    dp.on('fullscreen_cancel', drop);
    dp.on('webfullscreen_cancel', drop);

    // 任一媒体事件到达即认为已加载，隐藏 form；播放中的状态以 playing 为准。
    for (const name of ['loadedmetadata', 'canplay', 'playing']) {
      dp.on(name, () => this._markLoaded());
    }
    dp.on('loadedmetadata', () => {
      this._reportOrientation(this.video.videoWidth, this.video.videoHeight);
    });
    if (this.video.readyState >= 1) {
      this._markLoaded();
      this._reportOrientation(this.video.videoWidth, this.video.videoHeight);
    }

    this.onActivity(this);
    return true;
  }

  _bindVideoEvents() {
    const video = this.video;

    const volumeChangeHandler = () => {
      if (this.video !== video) return;
      if (video.volume === 0 && !video.muted) video.muted = true;
      else if (video.volume > 0 && video.muted) video.muted = false;
    };

    const playHandler = () => {
      if (this.video !== video) return;
      this._awaitingGesture = false;
      this._userPaused = false;
      if (this._wantedActive && this.state === 'paused') this.setState('active');
    };

    const pauseHandler = () => {
      if (this.video === video && !this._tearingDown && this._wantedActive) this._userPaused = true;
    };

    const errorHandler = (event) => {
      // destroy() 后旧 video 仍可能异步派发 error，不能让它影响新播放器实例。
      if (this._tearingDown || this.video !== video || this.state === 'error') return;
      const mediaError = video.error;
      console.error('video error', {
        code: mediaError ? mediaError.code : null,
        message: mediaError ? mediaError.message : '',
        src: video.currentSrc,
        event
      });
      // hls.js handles media errors and reports unrecoverable ones through its own error event.
      if (this.hls) return;
      this._fail('视频加载失败');
    };

    this._videoHandlers = {
      video,
      volumechange: volumeChangeHandler,
      play: playHandler,
      pause: pauseHandler,
      error: errorHandler
    };

    video.addEventListener('volumechange', volumeChangeHandler);
    video.addEventListener('play', playHandler);
    video.addEventListener('pause', pauseHandler);
    video.addEventListener('error', errorHandler);
  }

  _unbindVideoEvents(video = this.video) {
    if (!this._videoHandlers) return;

    const handlers = this._videoHandlers;
    const target = handlers.video || video;
    if (target) {
      target.removeEventListener('volumechange', handlers.volumechange);
      target.removeEventListener('play', handlers.play);
      target.removeEventListener('pause', handlers.pause);
      target.removeEventListener('error', handlers.error);
    }
    this._videoHandlers = null;
  }

  _bindHlsEvents() {
    const Hls = window.Hls;
    const hls = this.hls;

    hls.on(Hls.Events.ERROR, (_event, data) => this._onHlsError(data));
    hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
      if (this._wantedActive && this.state === 'loading') this.setState('active');
      this._syncLiveState();
      // 清单里的分辨率比 loadedmetadata 更早到达，可提前判定横竖屏。
      const level = data && data.levels && data.levels[0];
      if (level) this._reportOrientation(level.width, level.height);
    });
  }

  // 直播流隐藏进度条/倍速，显示 LIVE 标记。
  _syncLiveState() {
    if (!this.player || !this.hls) return;
    const levels = this.hls.levels || [];
    const live = levels.length > 0 && !!(levels[0].details && levels[0].details.live);
    this.player.options.live = live;
    this.mount.classList.toggle('dplayer-live', live);
  }

  // 由 MemoryManager 调用：允许这一路开始拉流并解码。
  activate() {
    if (!this.isPlayable()) return;
    const wasActive = this._wantedActive;
    this._wantedActive = true;

    // 仅在状态跃迁时启动：startLoad 内部会 abort 在途分片；
    // 同时避免用户通过 DPlayer 控制器手动暂停后被重复调度强行恢复播放。
    if (!wasActive) {
      if (this.hls) this.hls.startLoad();
      // 用户手动暂停的播放区，切回页面 / 重新调度时保持暂停，不自动播放。
      if (this.video.paused && !this._awaitingGesture && !this._userPaused) this._tryPlay();
    }

    // 等待用户手势期间不改写提示文案，保留「点击页面开始播放」。
    if (this._awaitingGesture) return;
    if (this.state === 'loading') this.setState('loading', '加载中…');
    else this.setState('active');
  }

  _tryPlay() {
    if (!this.video) return;
    this._awaitingGesture = false;
    let pending;
    try {
      pending = this.video.play();
    } catch (_) {
      pending = null;
    }
    if (pending && pending.catch) {
      pending.catch((error) => {
        // 不符合浏览器自动播放策略时，不静音降级，标记等待用户操作后再播放。
        if (error && error.name === 'NotAllowedError' && this._wantedActive) {
          this._awaitingGesture = true;
          this.setState('paused', '点击页面开始播放');
        }
      });
    }
  }

  // 由全局用户手势监听调用：仅当确实因自动播放策略被拦截时才重试。
  resumeAfterGesture() {
    if (!this._awaitingGesture || !this._wantedActive || !this.video) return;
    this._awaitingGesture = false;
    this._tryPlay();
  }

  // 停止加载但保留 MSE 缓冲与最后一帧，恢复时无需重新初始化解码器。
  deactivate(reason) {
    if (!this.isPlayable()) return;
    const wasActive = this._wantedActive;
    this._wantedActive = false;
    this._awaitingGesture = false;
    if (this.video) this.video.pause();
    if (this.hls && wasActive) this.hls.stopLoad();
    this.setState('paused', reason);
  }

  // 彻底卸载：DPlayer#destroy 会清空 DOM、解绑全局快捷键/右键监听，
  // 并通过 destroy 事件销毁其内部 Hls 实例，释放 MediaSource 与解码器。
  destroy() {
    this._teardown();
    this.setState('idle');
    this.onStateChange();
  }

  _teardown({ clearInput = true } = {}) {
    this._tearingDown = true;
    this._hideUi();
    // 播放区在全屏状态下被删除时也要退出全屏态，避免 body 标记残留。
    if (this._dropFullscreen) {
      this._dropFullscreen();
      this._dropFullscreen = null;
    }
    unregisterVideo(this.video);
    this._unbindVideoEvents(this.video);
    if (this.player) {
      this.player.destroy();
      this.player = null;
    }
    this.hls = null;
    this.video = null;
    this.mount.className = 'dplayer-mount';
    this.mount.style.zIndex = '';
    this.url = '';
    this.retryCount = 0;
    this.loaded = false;
    this._orientationReported = false;
    this._wantedActive = false;
    this._awaitingGesture = false;
    this._userPaused = false;
    this.wrapper.classList.remove('loaded');
    this._syncForm();
    if (clearInput) this.input.value = '';
    this._tearingDown = false;
  }

  _fail(message) {
    this._teardown({ clearInput: false });
    this.setState('error', message);
    this.onStateChange();
  }

  _onHlsError(data) {
    if (!data || !data.fatal || !this.hls) return;
    const Hls = window.Hls;
    if (this.retryCount < 3) {
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR && this._wantedActive) {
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
    this._fail(`播放失败：${data.details || '未知错误'}`);
  }
}
