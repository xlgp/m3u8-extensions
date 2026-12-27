import { playerConfig } from './config.js';

// 全局并发与内存调度：只有进入配额的播放区才拉流和解码，其余停加载、保留最后一帧。
// 设备解码器并发有限，超出后浏览器会回退软解，这是多屏页面卡死的主要原因。
export class MemoryManager {
  constructor({ maxActivePlayers, onStatus } = {}) {
    this.screens = [];
    this.maxActivePlayers = maxActivePlayers ?? playerConfig.maxActivePlayers;
    this.onStatus = onStatus || (() => {});
    this.degraded = false;

    this.observer = new IntersectionObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        const screen = this.screens.find((item) => item.wrapper === entry.target);
        if (screen && screen.visible !== entry.isIntersecting) {
          screen.visible = entry.isIntersecting;
          changed = true;
        }
      }
      if (changed) this.enforce();
    }, { threshold: [0, 0.25] });

    // 页面隐藏（切标签 / 最小化 / 失焦）时仍保持播放，只重新按配额调度一次。
    document.addEventListener('visibilitychange', () => this.enforce());
    this._startMemoryWatch();
  }

  register(screen) {
    this.screens.push(screen);
    this.observer.observe(screen.wrapper);
  }

  unregister(screen) {
    const index = this.screens.indexOf(screen);
    if (index >= 0) this.screens.splice(index, 1);
    this.observer.unobserve(screen.wrapper);
  }

  // 动态布局生成播放区后，按播放区数量/尺寸/视口面积换算配额并调用此方法。
  setMaxActivePlayers(value) {
    const next = Math.max(1, Math.floor(Number(value) || 1));
    if (next === this.maxActivePlayers) return;
    this.maxActivePlayers = next;
    this.enforce();
  }

  touch(screen) {
    screen.lastActiveAt = Date.now();
    this.enforce();
  }

  effectiveMax() {
    return this.degraded ? Math.max(1, this.maxActivePlayers - 1) : this.maxActivePlayers;
  }

  enforce() {
    // 不检查 document.hidden：隐藏时也不暂停，仅由可见播放区数量与配额决定谁在播。
    const candidates = this.screens
      .filter((screen) => screen.isPlayable() && screen.visible)
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    const active = candidates.slice(0, this.effectiveMax());

    for (const screen of this.screens) {
      if (!screen.isPlayable()) continue;
      if (!screen.visible) screen.deactivate('播放区不可见，已暂停');
      else if (active.includes(screen)) screen.activate();
      else screen.deactivate(`超出同时播放上限 ${this.effectiveMax()} 路，点击本屏播放`);
    }

    for (const screen of this.screens) {
      screen.wrapper.classList.toggle('active', active.length > 0 && screen === active[0]);
    }
    this._report(active.length);
  }

  _report(active) {
    this.onStatus({
      active,
      max: this.effectiveMax(),
      degraded: this.degraded,
      heapMB: this._heapMB()
    });
  }

  _heapMB() {
    const memory = performance.memory;
    return memory && memory.usedJSHeapSize
      ? Math.round(memory.usedJSHeapSize / 1048576)
      : null;
  }

  // performance.memory 只统计 JS 堆，不含解码帧/GPU 内存，仅用于趋势性自动降级。
  _startMemoryWatch() {
    setInterval(() => {
      const heapMB = this._heapMB();
      if (heapMB === null) return;
      const wasDegraded = this.degraded;
      if (heapMB > playerConfig.memorySoftLimitMB) this.degraded = true;
      else if (heapMB < playerConfig.memoryRecoverMB) this.degraded = false;
      if (wasDegraded !== this.degraded) this.enforce();
      else this._report(this.screens.filter((screen) => screen.state === 'active').length);
    }, playerConfig.memorySampleIntervalMs);
  }
}
