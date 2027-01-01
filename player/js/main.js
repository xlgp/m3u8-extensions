import { playerConfig, resolveMaxActivePlayers } from './config.js';
import { LayoutManager, ORIENTATION } from './layout.js';
import { ScreenController } from './screen.js';
import { MemoryManager } from './memory.js';

const toast = document.getElementById('toast');
let toastTimer = null;

function showToast(message) {
  toast.textContent = message;
  toast.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2000);
}

const manager = new MemoryManager({
  maxActivePlayers: playerConfig.maxActivePlayers
});

// wrapper -> ScreenController 的映射，便于按 DOM 反查控制器
const screens = new Map();
const clearAllBtn = document.getElementById('clearAllBtn');

function updateClearAllButton() {
  const hasScreens = screens.size > 0;
  clearAllBtn.disabled = !hasScreens;
  document.body.classList.toggle('has-screens', hasScreens);
}

let layout = null;

function syncLayoutBudget(info) {
  // 构造期间 gridstack 可能派发 change 事件，此时 layout 尚未就绪。
  if (!layout) return;
  manager.setMaxActivePlayers(resolveMaxActivePlayers(info || layout.getLayoutInfo()));
}

layout = new LayoutManager(document.getElementById('grid'), {
  onLayoutChange: syncLayoutBudget
});

function findAreaByWrapper(wrapper) {
  return layout.areas.find((area) => area.wrapper === wrapper);
}

// 在最大空余区域创建一个新的播放区并绑定控制器；放不下时返回 null。
function createScreen(orientation) {
  const area = layout.addArea(orientation);
  if (!area) return null;
  const screen = new ScreenController(area.wrapper, {
    onActivity: (item) => manager.touch(item),
    onStateChange: () => manager.enforce(),
    // 元数据（清单 RESOLUTION 或视频宽高）判定的方向与当前区块不同时自动旋转；
    // 剩余空间不足则保持原方向，用户仍可手动切换。
    onOrientationDetected: (item, orientation) => {
      const target = findAreaByWrapper(item.wrapper);
      if (target && target.orientation !== orientation) layout.toggleOrientation(target.itemEl);
    },
    onToggleOrientation: (item) => {
      const target = findAreaByWrapper(item.wrapper);
      if (!target) return false;
      if (layout.toggleOrientation(target.itemEl)) return true;
      showToast('空间不足，无法切换方向');
      return false;
    },
    onRemove: (item) => removeScreen(item)
  });
  manager.register(screen);
  screens.set(area.wrapper, screen);
  updateClearAllButton();
  return screen;
}

function removeScreen(screen) {
  const area = findAreaByWrapper(screen.wrapper);
  if (!area) return;
  screen.destroy();
  manager.unregister(screen);
  screens.delete(screen.wrapper);
  layout.removeArea(area.itemEl);
  syncLayoutBudget();
  updateClearAllButton();
}

// 删除全部播放区，保留右下角入口以便重新添加。
function clearAllScreens() {
  if (!screens.size) return;
  if (!window.confirm('确定删除所有播放区吗？')) return;
  for (const screen of [...screens.values()]) removeScreen(screen);
  showToast('已删除所有播放区');
}

// 右下角浮动按钮：指定方向新增播放区
document.querySelectorAll('.add-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const orientation = btn.dataset.orientation || ORIENTATION.LANDSCAPE;
    const screen = createScreen(orientation);
    if (!screen) {
      showToast('剩余空间不足，无法创建最小尺寸的播放区');
      return;
    }
    screen.input.focus();
  });
});

clearAllBtn.addEventListener('click', clearAllScreens);

// 新链接优先使用空闲播放区；没有空闲时在最大空余区域新增一个区块。
// 视频元数据不再驱动布局，区块方向只由用户手动调整。
function assignUrl(url) {
  let target = [...screens.values()].find((screen) => screen.state === 'idle');
  if (!target) {
    target = createScreen();
    if (!target) {
      showToast('剩余空间不足，无法创建最小尺寸的播放区');
      return false;
    }
  }
  manager.touch(target);
  return target.load(url);
}

// 供扩展注入脚本调用：先判断是否有空闲区/可新增空间，再直接分配播放区。
// 这样扩展可在多个已打开的在线播放页之间优先复用有容量的页面，全部已满时再新建标签页。
function canAcceptUrl() {
  return [...screens.values()].some((screen) => screen.state === 'idle')
    || layout.findPlacement() !== null;
}

window.__m3u8Player = {
  canAccept: canAcceptUrl,
  play: (url) => {
    if (!canAcceptUrl()) {
      showToast('剩余空间不足，无法创建最小尺寸的播放区');
      return false;
    }
    return assignUrl(url);
  }
};

// 自动播放被浏览器策略拒绝的播放区，在用户首次交互后重试播放。
function resumeAfterGesture() {
  for (const screen of screens.values()) screen.resumeAfterGesture();
}
document.addEventListener('pointerdown', resumeAfterGesture, true);
document.addEventListener('keydown', resumeAfterGesture, true);

// 背景版本号：扩展内置页读取 manifest，独立网页版使用与 manifest 同步的默认版本。
const pageVersion = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest)
  ? chrome.runtime.getManifest().version
  : '2.0';
document.querySelectorAll('.player-version').forEach((el) => {
  el.textContent = pageVersion;
});

// 页面默认一个播放区（取当前最大的合法形状）
createScreen();

const initialUrl = new URLSearchParams(location.search).get('url');
if (initialUrl) assignUrl(initialUrl);

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((message) => {
    if (message && message.type === 'PLAY_M3U8' && message.url) assignUrl(message.url);
  });
}

// 在线网页版播放器：扩展通过注入脚本转发链接，不刷新页面直接复用/新增播放区。
window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const message = event.data;
  if (message && message.type === 'PLAY_M3U8' && message.url) assignUrl(message.url);
});
