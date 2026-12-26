import { playerConfig, resolveMaxActivePlayers } from './config.js';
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

const screens = [...document.querySelectorAll('.vd-wapper')].map((wrapper) => {
  const screen = new ScreenController(wrapper, {
    onActivity: (item) => manager.touch(item),
    onStateChange: () => manager.enforce()
  });
  manager.register(screen);
  return screen;
});

// 动态布局接入点：布局模块生成/调整播放区后调用 syncLayoutBudget()，
// 活跃路数由播放区数量与各区渲染尺寸统一换算。
function syncLayoutBudget() {
  manager.setMaxActivePlayers(resolveMaxActivePlayers({
    screenCount: screens.length,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight
  }));
}
window.addEventListener('resize', syncLayoutBudget);
syncLayoutBudget();

// 新链接优先占用空闲播放区，没有空闲时回收最久未活跃的一路。
function assignUrl(url) {
  const target = screens.find((screen) => screen.state === 'idle')
    || screens.find((screen) => screen.state === 'error')
    || [...screens].sort((a, b) => a.lastActiveAt - b.lastActiveAt)[0];
  if (!target) return;
  manager.touch(target);
  target.load(url);
}

// 自动播放被浏览器策略拒绝的播放区，在用户首次交互（仍在用户激活窗口内）后重试播放。
function resumeAfterGesture() {
  for (const screen of screens) screen.resumeAfterGesture();
}
document.addEventListener('pointerdown', resumeAfterGesture, true);
document.addEventListener('keydown', resumeAfterGesture, true);

const initialUrl = new URLSearchParams(location.search).get('url');
if (initialUrl) assignUrl(initialUrl);

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((message) => {
    if (message && message.type === 'PLAY_M3U8' && message.url) assignUrl(message.url);
  });
}
