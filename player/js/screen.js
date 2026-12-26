import { HLS_LOW_MEMORY_CONFIG } from './config.js';

const PLAYABLE_STATES = ['loading', 'active', 'paused'];

// 单个播放区：持有 <video> 与一个 Hls 实例的完整生命周期。
// 布局变化不需要改动这里，只要 DOM 上仍是 .vd-wapper 结构即可。
export class ScreenController {
  constructor(wrapper, { onActivity, onStateChange } = {}) {
    this.wrapper = wrapper;
    this.video = wrapper.querySelector('video');
    this.form = wrapper.querySelector('form');
    this.input = wrapper.querySelector('input[name="url"]');
    this.clearInputBtn = wrapper.querySelector('.close');
    this.clearBtn = wrapper.querySelector('.clear');
    this.muteBtn = wrapper.querySelector('.mute');
    this.hint = wrapper.querySelector('.state-hint');

    this.onActivity = onActivity || (() => {});
    this.onStateChange = onStateChange || (() => {});

    this.hls = null;
    this.url = '';
    this.state = 'idle';
    this.visible = true;
    this.lastActiveAt = 0;
    this.retryCount = 0;
    this._wantedActive = false;

    this.video.playsInline = true;
    this._bindEvents();
    this._syncMute();
    this.setState('idle');
  }

  _bindEvents() {
    this.wrapper.addEventListener('pointerdown', () => this.onActivity(this));

    this.form.addEventListener('submit', (event) => {
      event.preventDefault();
      this.load(this.input.value);
    });

    this.clearInputBtn.addEventListener('click', () => {
      this.input.value = '';
      this.input.focus();
    });

    this.clearBtn.addEventListener('click', () => this.destroy());

    this.muteBtn.addEventListener('click', () => {
      this.video.muted = !this.video.muted;
      this._syncMute();
    });

    this.video.addEventListener('error', () => {
      if (!this.hls && this.url) this._fail('视频加载失败');
    });
  }

  _syncMute() {
    this.muteBtn.textContent = this.video.muted ? '已静音' : '有声';
    this.muteBtn.title = this.video.muted ? '点击取消静音' : '点击静音';
  }

  setState(state, message = '') {
    this.state = state;
    this.wrapper.dataset.state = state;
    this.hint.textContent = message;
  }

  isPlayable() {
    return this.url !== '' && PLAYABLE_STATES.includes(this.state);
  }

  load(rawUrl) {
    const url = (rawUrl || '').trim();
    if (!/^https?:\/\//i.test(url)) {
      this._fail('请输入有效的 http(s) 链接');
      return false;
    }

    this._teardown({ clearInput: false });
    this.url = url;
    this.input.value = url;
    this.wrapper.classList.add('loaded');
    this.setState('loading', '等待播放配额…');

    const Hls = window.Hls;
    if (Hls && Hls.isSupported()) {
      const hls = new Hls(HLS_LOW_MEMORY_CONFIG);
      this.hls = hls;
      hls.on(Hls.Events.MEDIA_ATTACHED, () => hls.loadSource(url));
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (this._wantedActive && this.state === 'loading') this.setState('active');
      });
      hls.on(Hls.Events.ERROR, (_event, data) => this._onHlsError(data));
      hls.attachMedia(this.video);
    } else if (this.video.canPlayType('application/vnd.apple.mpegurl')) {
      this.video.src = url;
      this.video.addEventListener('loadedmetadata', () => {
        if (this._wantedActive && this.state === 'loading') this.setState('active');
      }, { once: true });
    } else {
      this._fail('当前浏览器不支持 HLS 播放');
      return false;
    }

    this.onActivity(this);
    return true;
  }

  // 由 MemoryManager 调用：允许这一路开始拉流并解码。
  activate() {
    if (!this.isPlayable()) return;
    const wasActive = this._wantedActive;
    this._wantedActive = true;
    // startLoad 内部会 abort 在途分片，只在状态跃迁时调用，避免调度震荡导致卡顿。
    if (this.hls && !wasActive) this.hls.startLoad();
    if (this.state === 'loading') this.setState('loading', '加载中…');
    else this.setState('active');

    if (this.video.paused) {
      const pending = this.video.play();
      if (pending && pending.catch) {
        pending.catch((error) => {
          // 自动播放策略拦截时静音重试，避免每屏都要手动点一次。
          if (error && error.name === 'NotAllowedError' && !this.video.muted) {
            this.video.muted = true;
            this._syncMute();
            this.video.play().catch(() => {});
          }
        });
      }
    }
  }

  // 停止加载但保留 MSE 缓冲与最后一帧，恢复时无需重新初始化解码器。
  deactivate(reason) {
    if (!this.isPlayable()) return;
    const wasActive = this._wantedActive;
    this._wantedActive = false;
    this.video.pause();
    if (this.hls && wasActive) this.hls.stopLoad();
    this.setState('paused', reason);
  }

  // 彻底卸载：释放 MediaSource、SourceBuffer、Worker 与解码器。
  destroy() {
    this._teardown();
    this.setState('idle');
    this.onStateChange();
  }

  _teardown({ clearInput = true } = {}) {
    if (this.hls) {
      this.hls.destroy(); // 同时取消在途的分片/清单请求
      this.hls = null;
    }
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    this.url = '';
    this.retryCount = 0;
    this._wantedActive = false;
    this.wrapper.classList.remove('loaded');
    if (clearInput) this.input.value = '';
  }

  _fail(message) {
    this._teardown({ clearInput: false });
    this.setState('error', message);
    this.onStateChange();
  }

  _onHlsError(data) {
    if (!data || !data.fatal) return;
    const Hls = window.Hls;
    if (this.retryCount < 3) {
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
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
