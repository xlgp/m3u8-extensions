import { playerConfig, resolveMaxActivePlayers } from './config.js';
import { LayoutManager, ORIENTATION } from './layout.js';
import { ScreenController } from './screen.js';
import { MemoryManager } from './memory.js';

const activeInfo = document.getElementById('activeInfo');
const memInfo = document.getElementById('memInfo');

const manager = new MemoryManager({
  maxActivePlayers: playerConfig.maxActivePlayers,
  onStatus: ({ active, max, degraded, heapMB }) => {
    activeInfo.textContent = `活跃 ${active}/${max}${degraded ? '（内存降级）' : ''}`;
    memInfo.textContent = heapMB === null ? '' : `JS 堆 ${heapMB} MB`;
  }
});

// wrapper -> ScreenController 的映射，便于按 DOM 反查控制器
const screens = new Map();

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

// 创建一个新的播放区并绑定控制器
function createScreen(orientation = ORIENTATION.LANDSCAPE) {
  const area = layout.addArea(orientation);
  const screen = new ScreenController(area.wrapper, {
    onActivity: (item) => manager.touch(item),
    onStateChange: () => manager.enforce(),
    onOrientationDetected: (item, detected) => {
      const target = findAreaByWrapper(item.wrapper);
      if (target) layout.setOrientation(target.itemEl, detected);
    },
    onToggleOrientation: (item) => {
      const target = findAreaByWrapper(item.wrapper);
      if (target) layout.toggleOrientation(target.itemEl);
    },
    onRemove: (item) => removeScreen(item)
  });
  manager.register(screen);
  screens.set(area.wrapper, screen);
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
}

// 顶部工具栏：新增横屏/竖屏播放区
document.querySelectorAll('.add-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const orientation = btn.dataset.orientation || ORIENTATION.LANDSCAPE;
    const screen = createScreen(orientation);
    screen.input.focus();
  });
});

// 新链接优先使用空闲播放区；没有空闲时按视频数量动态新增一个播放区。
// 新增时先按默认横屏占位，视频元数据到达后自动切换为横屏或竖屏。
function assignUrl(url) {
  let target = [...screens.values()].find((screen) => screen.state === 'idle');
  if (!target) {
    target = createScreen(ORIENTATION.LANDSCAPE);
  }
  manager.touch(target);
  target.load(url);
}

// 自动播放被浏览器策略拒绝的播放区，在用户首次交互后重试播放。
function resumeAfterGesture() {
  for (const screen of screens.values()) screen.resumeAfterGesture();
}
document.addEventListener('pointerdown', resumeAfterGesture, true);
document.addEventListener('keydown', resumeAfterGesture, true);

// 页面默认一个横屏播放区
createScreen(ORIENTATION.LANDSCAPE);

const initialUrl = new URLSearchParams(location.search).get('url');
if (initialUrl) assignUrl(initialUrl);

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((message) => {
    if (message && message.type === 'PLAY_M3U8' && message.url) assignUrl(message.url);
  });
}
