import { INITIAL_VOLUME } from './config.js';
import { createPlayerAdapter, isPlayerSupported } from './player-adapter.js';
import { registerVideo, unregisterVideo } from './video-background.js';

const PLAYABLE_STATES = ['loading', 'active', 'paused'];
const UI_AUTO_HIDE_MS = 3000; // 鼠标移出且失焦 3 秒后隐藏操作条与已加载视频的 form
const HOTZONE_DWELL_MS = 350; // 边缘热区悬停停留时间，避免鼠标路过误触发
const FORM_HOTZONE_HEIGHT = 28; // 顶部边缘热区高度
const TOOLBAR_HOTZONE_WIDTH = 28; // 右侧边缘热区宽度
const TOOLBAR_HOTZONE_TOP_RATIO = 0.15; // 右侧热区避开顶部区域
const TOOLBAR_HOTZONE_BOTTOM_GAP = 64; // 右侧热区避开底部播放器控制条
let fullscreenCount = 0; // 同时处于全屏/网页全屏的播放器数量

// 单个播放区：负责区域 UI、状态机与内存调度接入。
// 具体播放器（当前为 DPlayer + hls.js）由 player-adapter 封装，这里只使用适配器接口。
// 布局变化不需要改动这里，只要 DOM 上仍是 .vd-wapper > .player-mount 结构即可。
export class ScreenController {
  constructor(wrapper, { onActivity, onStateChange, onOrientationDetected, onToggleOrientation, onRemove } = {}) {
    this.wrapper = wrapper;
    this.mount = wrapper.querySelector('.player-mount');
    this.toolbar = wrapper.querySelector('.area-toolbar');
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

    this.adapter = null; // 播放器适配器实例
    this.video = null;   // 适配器暴露的 <video>
    this.url = '';
    this.state = 'idle';
    this.visible = true;
    this.lastActiveAt = 0;
    this.loaded = false; // 视频是否真的加载成功，由播放器的媒体事件驱动
    this._wantedActive = false;
    this._awaitingGesture = false; // 自动播放被浏览器策略拒绝，等待用户操作后再播放
    this._userPaused = false; // 用户通过播放器控件手动暂停，切回页面时不自动恢复
    this._tearingDown = false;
    this._orientationReported = false; // 每条流只自动判定一次横竖屏，避免覆盖用户手动切换
    this._orientationUserSet = false; // 用户手动切换过方向后，不再按视频元数据自动调整
    this._uiHideTimer = null; // 操作条自动隐藏计时器
    this._formHideTimer = null; // 已加载 form 自动隐藏计时器
    this._formHotzoneTimer = null; // 顶部边缘热区停留计时器
    this._toolbarHotzoneTimer = null; // 右侧边缘热区停留计时器
    this._formHotzoneActive = false;
    this._toolbarHotzoneActive = false;
    this._pointerInside = false;
    this._pointerInForm = false;
    this._pointerInToolbar = false;
    this._videoHandlers = null; // 当前 video 实例注册的媒体事件回调，用于销毁前显式解绑
    this._fullscreenRaised = false; // 当前播放区是否已进入全屏提升状态

    this.wrapper.dataset.ui = 'hide';
    this.wrapper.dataset.formReveal = 'hide';
    this._bindEvents();
    this.setState('idle');
    this._syncForm();
  }

  _bindEvents() {
    // 加载视频后不再随普通鼠标移动显示 UI：顶部边缘悬停显示 form，右侧边缘悬停显示操作条；
    // 鼠标停留在控件上或输入框聚焦时保持显示，移出且失焦后计时隐藏。
    this.wrapper.addEventListener('pointermove', (event) => this._onPointerMove(event));
    this.wrapper.addEventListener('pointerleave', () => this._onPointerLeave());
    this.wrapper.addEventListener('pointerdown', () => this.onActivity(this));

    this.form.addEventListener('focusin', () => {
      this._clearFormHideTimer();
      this._revealForm();
    });
    this.form.addEventListener('focusout', (event) => {
      if (event.relatedTarget && this.form.contains(event.relatedTarget)) return;
      if (this._pointerInForm) return;
      if (!this._pointerInside) {
        this._clearFormHideTimer();
        this.wrapper.dataset.formReveal = 'hide';
        return;
      }
      this._scheduleFormHide();
    });

    this.form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (this.load(this.input.value)) this.input.blur();
    });

    this.clearInputBtn.addEventListener('click', () => {
      this.input.value = '';
      this.input.focus();
    });

    this.clearBtn.addEventListener('click', () => this.onRemove(this));
    if (this.orientationBtn) {
      this.orientationBtn.addEventListener('click', () => this._toggleOrientation());
    }
  }

  // 手动切换横竖方向；成功后记录用户偏好，后续不再被元数据自动覆盖。
  _toggleOrientation() {
    if (!this.onToggleOrientation(this)) return false;
    this._orientationUserSet = true;
    return true;
  }

  // 右键菜单「更换链接」：展开表单并选中当前地址，便于直接输入新链接。
  _editUrl() {
    this._revealForm();
    this.input.focus();
    this.input.select();
  }

  setState(state, message = '') {
    this.state = state;
    this.wrapper.dataset.state = state;
    this.hint.textContent = message;
  }

  isPlayable() {
    return this.url !== '' && PLAYABLE_STATES.includes(this.state);
  }

  // 指针在播放区内移动：维护 form/操作条的悬停停留、边缘热区与离开计时。
  _onPointerMove(event) {
    if (this._fullscreenRaised) return;
    this._pointerInside = true;
    const inForm = this.form.contains(event.target);
    const inToolbar = this.toolbar.contains(event.target);

    if (inForm !== this._pointerInForm) {
      this._pointerInForm = inForm;
      if (inForm) {
        this._clearFormHideTimer();
        this._revealForm();
      } else if (this.wrapper.dataset.formReveal === 'show') {
        this._scheduleFormHide();
      }
    }
    if (inToolbar !== this._pointerInToolbar) {
      this._pointerInToolbar = inToolbar;
      if (inToolbar) {
        this._clearToolbarHideTimer();
        this._revealToolbar();
      } else if (this.wrapper.dataset.ui === 'show') {
        this._scheduleToolbarHide();
      }
    }

    // 未加载视频或加载失败时用户更可能需要切换方向/删除播放区，
    // 鼠标进入播放区立即显示操作条，不启用观看状态下的边缘热区与停留等待。
    if (!this.loaded) {
      this._formHotzoneActive = false;
      this._toolbarHotzoneActive = false;
      this._clearHotzoneTimer('form');
      this._clearHotzoneTimer('toolbar');
      this._revealToolbar();
      return;
    }

    const rect = this.wrapper.getBoundingClientRect();
    const nearTop = !inForm
      && event.clientY - rect.top <= FORM_HOTZONE_HEIGHT;
    const nearRight = !inToolbar
      && rect.right - event.clientX <= TOOLBAR_HOTZONE_WIDTH
      && event.clientY - rect.top >= rect.height * TOOLBAR_HOTZONE_TOP_RATIO
      && rect.bottom - event.clientY > TOOLBAR_HOTZONE_BOTTOM_GAP;
    this._updateHotzone('form', nearTop);
    this._updateHotzone('toolbar', nearRight);
  }

  // 指针离开播放区时立即收起操作条；form 若处于输入聚焦状态则保留，失焦后再隐藏。
  _onPointerLeave() {
    this._pointerInside = false;
    this._pointerInForm = false;
    this._pointerInToolbar = false;
    this._formHotzoneActive = false;
    this._toolbarHotzoneActive = false;
    this._clearHotzoneTimer('form');
    this._clearHotzoneTimer('toolbar');
    this._clearToolbarHideTimer();
    this.wrapper.dataset.ui = 'hide';
    this._hideForm();
  }

  // 边缘热区需要在同一位置停留片刻才显示，避免鼠标路过误触发。
  _updateHotzone(kind, active) {
    const isForm = kind === 'form';
    const activeKey = isForm ? '_formHotzoneActive' : '_toolbarHotzoneActive';
    if (this[activeKey] === active) return;
    this[activeKey] = active;

    if (!active) {
      this._clearHotzoneTimer(kind);
      if (isForm) {
        if (this.wrapper.dataset.formReveal === 'show') this._scheduleFormHide();
      } else if (this.wrapper.dataset.ui === 'show') {
        this._scheduleToolbarHide();
      }
      return;
    }

    const shown = isForm
      ? this.wrapper.dataset.formReveal === 'show'
      : this.wrapper.dataset.ui === 'show';
    if (shown) return;

    const timer = setTimeout(() => {
      if (isForm) {
        this._formHotzoneTimer = null;
        if (this._formHotzoneActive) this._revealForm();
      } else {
        this._toolbarHotzoneTimer = null;
        if (this._toolbarHotzoneActive) this._revealToolbar();
      }
    }, HOTZONE_DWELL_MS);
    if (isForm) this._formHotzoneTimer = timer;
    else this._toolbarHotzoneTimer = timer;
  }

  _clearHotzoneTimer(kind) {
    const key = kind === 'form' ? '_formHotzoneTimer' : '_toolbarHotzoneTimer';
    if (this[key]) {
      clearTimeout(this[key]);
      this[key] = null;
    }
  }

  _revealForm() {
    this._clearFormHideTimer();
    this.wrapper.dataset.formReveal = 'show';
  }

  _hideForm() {
    this._clearFormHideTimer();
    if (this._pointerInForm || this.form.contains(document.activeElement)) return;
    this.wrapper.dataset.formReveal = 'hide';
  }

  _clearFormHideTimer() {
    if (this._formHideTimer) {
      clearTimeout(this._formHideTimer);
      this._formHideTimer = null;
    }
  }

  _scheduleFormHide() {
    this._clearFormHideTimer();
    if (!this.loaded || this._pointerInForm || this.form.contains(document.activeElement)) return;
    this._formHideTimer = setTimeout(() => {
      this._formHideTimer = null;
      if (!this.loaded || this._pointerInForm || this.form.contains(document.activeElement)) return;
      this.wrapper.dataset.formReveal = 'hide';
    }, UI_AUTO_HIDE_MS);
  }

  _revealToolbar() {
    this._clearToolbarHideTimer();
    this.wrapper.dataset.ui = 'show';
  }

  _clearToolbarHideTimer() {
    if (this._uiHideTimer) {
      clearTimeout(this._uiHideTimer);
      this._uiHideTimer = null;
    }
  }

  _scheduleToolbarHide() {
    this._clearToolbarHideTimer();
    if (this._pointerInToolbar) return;
    this._uiHideTimer = setTimeout(() => {
      this._uiHideTimer = null;
      if (this._pointerInToolbar) return;
      this.wrapper.dataset.ui = 'hide';
    }, UI_AUTO_HIDE_MS);
  }

  // 销毁播放区前收起全部临时 UI 并清理计时器。
  _hideUi() {
    this._clearToolbarHideTimer();
    this._clearFormHideTimer();
    this._clearHotzoneTimer('form');
    this._clearHotzoneTimer('toolbar');
    this._formHotzoneActive = false;
    this._toolbarHotzoneActive = false;
    this._pointerInside = false;
    this._pointerInForm = false;
    this._pointerInToolbar = false;
    this.wrapper.dataset.ui = 'hide';
    this.wrapper.dataset.formReveal = 'hide';
  }

  // form 在「没有加载视频」或「加载失败」时始终显示；
  // 加载成功后默认隐藏，仅在顶部边缘悬停或输入聚焦时临时显示。
  _syncForm() {
    this.wrapper.dataset.form = this.loaded ? 'hide' : 'show';
    if (!this.loaded) {
      this.wrapper.dataset.formReveal = 'hide';
      this._clearFormHideTimer();
      return;
    }
    if (!this._pointerInForm && !this.form.contains(document.activeElement)) {
      this.wrapper.dataset.formReveal = 'hide';
    }
    // 从「未加载」进入加载成功状态后，操作条不再常显，交还给边缘热区逻辑。
    if (this.wrapper.dataset.ui === 'show' && !this._pointerInToolbar) {
      this._scheduleToolbarHide();
    }
  }

  // 依据视频真实宽高判定横竖屏；每条流只上报一次，且不覆盖用户手动切换。
  _reportOrientation(width, height) {
    if (this._orientationReported || this._orientationUserSet || !width || !height) return;
    this._orientationReported = true;
    this.onOrientationDetected(this, width >= height ? 'landscape' : 'portrait');
  }

  // 播放器适配器事件入口：把不同播放器的事件归一成播放区状态变化。
  _handlePlayerEvent(event, payload) {
    if (this._tearingDown) return;
    switch (event) {
      case 'loaded':
        this._markLoaded();
        break;
      case 'metadata':
        if (payload) this._reportOrientation(payload.width, payload.height);
        break;
      case 'fullscreen':
        if (payload) this._raiseFullscreen();
        else this._dropFullscreen();
        break;
      case 'error':
        this._fail(payload || '播放失败');
        break;
    }
  }

  // 全屏时提升所在层，否则 mount 的 z-index:0 会把全屏播放器压在表单之下；
  // 同时隐藏栅格的缩放手柄与浮动按钮，避免它们盖在放大的视频上。
  _raiseFullscreen() {
    if (this._fullscreenRaised) return;
    this._fullscreenRaised = true;
    this._hideUi();
    this.mount.style.zIndex = '100';
    fullscreenCount++;
    document.body.classList.add('player-fullscreen');
  }

  _dropFullscreen() {
    if (!this._fullscreenRaised) return;
    this._fullscreenRaised = false;
    this.mount.style.zIndex = '';
    fullscreenCount = Math.max(0, fullscreenCount - 1);
    if (!fullscreenCount) document.body.classList.remove('player-fullscreen');
  }

  // 媒体的加载成功信号由播放器适配器检测后通过 loaded 事件上报。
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
    if (!isPlayerSupported()) {
      this._fail('播放器组件未就绪或当前浏览器不支持 HLS');
      return false;
    }

    this._teardown({ clearInput: false });
    this.url = url;
    this.input.value = url;
    this.wrapper.classList.add('loaded');
    this.setState('loading', '等待播放配额…');

    this.adapter = createPlayerAdapter(this.mount, {
      url,
      volume: INITIAL_VOLUME,
      onReload: () => this.load(url),
      onRemove: () => this.onRemove(this),
      onToggleOrientation: () => this._toggleOrientation(),
      onEditUrl: () => this._editUrl(),
      onEvent: (event, payload) => this._handlePlayerEvent(event, payload)
    });
    this.video = this.adapter.video;
    // 每个视频独立取当前帧作背景，首次用第一帧
    registerVideo(this.video);
    this._bindVideoEvents();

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

    this._videoHandlers = {
      video,
      volumechange: volumeChangeHandler,
      play: playHandler,
      pause: pauseHandler
    };

    video.addEventListener('volumechange', volumeChangeHandler);
    video.addEventListener('play', playHandler);
    video.addEventListener('pause', pauseHandler);
  }

  _unbindVideoEvents(video = this.video) {
    if (!this._videoHandlers) return;

    const handlers = this._videoHandlers;
    const target = handlers.video || video;
    if (target) {
      target.removeEventListener('volumechange', handlers.volumechange);
      target.removeEventListener('play', handlers.play);
      target.removeEventListener('pause', handlers.pause);
    }
    this._videoHandlers = null;
  }

  // 由 MemoryManager 调用：允许这一路开始拉流并解码。
  activate() {
    if (!this.isPlayable()) return;
    const wasActive = this._wantedActive;
    this._wantedActive = true;

    // 仅在状态跃迁时启动：startLoad 内部会 abort 在途分片；
    // 同时避免用户通过播放器控件手动暂停后被重复调度强行恢复播放。
    if (!wasActive) {
      if (this.adapter) this.adapter.setLoading(true);
      // 用户手动暂停的播放区，切回页面 / 重新调度时保持暂停，不自动播放。
      if (this.video && this.video.paused && !this._awaitingGesture && !this._userPaused) this._tryPlay();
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
    if (wasActive && this.adapter) this.adapter.setLoading(false);
    this.setState('paused', reason);
  }

  // 彻底卸载：销毁播放器适配器（释放 MediaSource 与解码器）并复位区域状态。
  destroy() {
    this._teardown();
    this.setState('idle');
    this.onStateChange();
  }

  _teardown({ clearInput = true } = {}) {
    this._tearingDown = true;
    this._hideUi();
    // 播放区在全屏状态下被删除时也要退出全屏态，避免 body 标记残留。
    this._dropFullscreen();
    unregisterVideo(this.video);
    this._unbindVideoEvents(this.video);
    if (this.adapter) {
      this.adapter.destroy();
      this.adapter = null;
    }
    this.video = null;
    this.url = '';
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
}
