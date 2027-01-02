
function getTimeDisplay(timestamp) {
  const target = new Date(timestamp);
  const full = target.toLocaleString();
  const diff = Date.now() - target.getTime();
  if (!Number.isFinite(diff) || diff < 60 * 1000) {
    return { text: '刚刚', tier: 'fresh', full };
  }
  const minutes = Math.floor(diff / (60 * 1000));
  if (minutes <= 10) {
    return { text: `${minutes} 分钟前`, tier: 'recent', full };
  }
  const now = new Date();
  const datePart = target.getFullYear() === now.getFullYear()
    ? `${target.getMonth() + 1}月${target.getDate()}日`
    : `${target.getFullYear()}年${target.getMonth() + 1}月${target.getDate()}日`;
  const hh = String(target.getHours()).padStart(2, '0');
  const mm = String(target.getMinutes()).padStart(2, '0');
  return { text: `${datePart} ${hh}:${mm}`, tier: 'old', full };
}

function refreshTimeBadges() {
  document.querySelectorAll('.item-time[data-timestamp]').forEach((el) => {
    const info = getTimeDisplay(Number(el.dataset.timestamp));
    el.textContent = info.text;
    el.title = info.full;
    el.className = `item-time tier-${info.tier}`;
    const item = el.closest('.item');
    if (item) item.classList.toggle('is-fresh', info.tier === 'fresh');
  });
}

function getUrlInfo(url) {
  // 提取域名用于展示
  let domain = '', displayPathname = url;
  try {
    const u = new URL(url);
    domain = u.hostname;
    displayPathname = u.pathname;
  } catch (_) { /* ignore */ }
  return { domain, displayPathname, url }
}

function createElement(item, index) {

  const { domain, displayPathname, url } = getUrlInfo(item.url);

  const timeInfo = getTimeDisplay(item.timestamp);

  return `
        <div class="item${timeInfo.tier === 'fresh' ? ' is-fresh' : ''}">
          <span class="url-text" title="${url}">${displayPathname}</span>
          <div class="item-meta">
            <span class="item-time tier-${timeInfo.tier}" data-timestamp="${item.timestamp}" title="${timeInfo.full}">${timeInfo.text}</span>
            <span class="url-extra" title="${domain}">${domain}</span>
          </div>
          <div class="actions">
            <button class="delete-btn" data-index="${index}" title="删除">✕</button>
            <button class="web-btn" data-url="${url}" title="用独立网页版播放器打开">🌐 网页</button>
            <button class="copy-btn" data-url="${url}" title="复制链接">📋 复制</button>
            <button class="play-btn" data-url="${url}" title="在扩展内置播放器中播放">▶ 播放</button>  
          </div>
        </div>
      `;
}

function openPageForUrl(url) {
  const playerPage = chrome.runtime.getURL('player/index.html');
  chrome.tabs.query({}, function (tabs) {
    const existing = tabs.find(tab => (tab.url || '').startsWith(playerPage));
    if (!existing) {
      chrome.tabs.create({ url: `${playerPage}?url=${encodeURIComponent(url)}` });
      return;
    }
    // 先投递消息再切换标签页，避免 popup 失焦关闭导致消息丢失
    chrome.runtime.sendMessage({ type: 'PLAY_M3U8', url }, function () {
      chrome.tabs.update(existing.id, { active: true });
    });
  });
}

let webPlayerUrl = '';
let toastTimer = null;

function showToast(message) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.textContent = message;
  toast.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.remove('show');
    toastTimer = null;
  }, 2000);
}

function buildWebPlayerUrl(baseUrl, url) {
  const base = baseUrl.trim();
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}url=${encodeURIComponent(url)}`;
}

function normalizeWebPlayerPath(pathname) {
  let path = pathname;
  if (path.endsWith('/index.html')) path = path.slice(0, -'/index.html'.length);
  if (!path.endsWith('/')) path += '/';
  return path;
}

function isSameWebPlayer(tabUrl, baseUrl) {
  if (!tabUrl) return false;
  try {
    const current = new URL(tabUrl);
    const base = new URL(baseUrl);
    return current.origin === base.origin
      && normalizeWebPlayerPath(current.pathname) === normalizeWebPlayerPath(base.pathname);
  } catch (_) {
    return false;
  }
}

function activateTab(tab) {
  chrome.tabs.update(tab.id, { active: true }, function () {
    if (tab.windowId != null) chrome.windows.update(tab.windowId, { focused: true });
  });
}

function tryWebPlayerTabs(tabs, index, url, targetUrl) {
  if (index >= tabs.length) {
    // 所有已打开的在线播放页都放不下（或页面版本不支持注入），新建标签页播放
    chrome.tabs.create({ url: targetUrl });
    return;
  }
  const tab = tabs[index];
  chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: 'MAIN',
    func: (url) => {
      const api = window.__m3u8Player;
      if (api && typeof api.canAccept === 'function' && typeof api.play === 'function') {
        if (!api.canAccept()) return 'full';
        return api.play(url) ? 'accepted' : 'failed';
      }
      // 兼容尚未暴露 __m3u8Player 的在线页面：通过 window 消息通道投递
      window.postMessage({ type: 'PLAY_M3U8', url }, window.location.origin);
      return 'fallback';
    },
    args: [url]
  }, function (results) {
    const status = !chrome.runtime.lastError
      && results && results[0] && results[0].result;
    if (status === 'accepted' || status === 'fallback') {
      activateTab(tab);
      return;
    }
    tryWebPlayerTabs(tabs, index + 1, url, targetUrl);
  });
}

function openWebPlayerForUrl(url) {
  const base = webPlayerUrl.trim();
  if (!base) {
    showToast('请先在选项页配置网页版播放器地址');
    return;
  }
  const targetUrl = buildWebPlayerUrl(base, url);
  chrome.tabs.query({}, function (tabs) {
    // 多个在线播放页同时打开时：优先当前激活的标签，其次最近访问，最后最近创建
    const matching = tabs
      .filter(tab => isSameWebPlayer(tab.url || tab.pendingUrl, base))
      .sort((a, b) => {
        if (Boolean(a.active) !== Boolean(b.active)) return a.active ? -1 : 1;
        const accessDiff = (b.lastAccessed || 0) - (a.lastAccessed || 0);
        if (accessDiff) return accessDiff;
        return (b.id || 0) - (a.id || 0);
      });
    if (!matching.length) {
      chrome.tabs.create({ url: targetUrl });
      return;
    }
    tryWebPlayerTabs(matching, 0, url, targetUrl);
  });
}

// 加载并显示m3u8列表
function loadList() {
  chrome.storage.local.get(['m3u8List', 'webPlayerUrl'], function (result) {
    const list = result.m3u8List || [];
    webPlayerUrl = result.webPlayerUrl || '';
    const container = document.getElementById('listWrap');
    const count = document.getElementById('countNum');
    const length = list.length;

    count.textContent = `${length}`;
    if (length === 0) {
      container.innerHTML = '<div class="empty">暂无捕获的M3U8链接</div>';
      return;
    }

    container.innerHTML = list.toReversed().map((item, index) => createElement(item, index)).join("");
  });
}

function addEventListener() {
  const container = document.getElementById('listWrap');
  container.addEventListener("click", function (e) {
    const elem = e.target;
    if (elem.className.includes("play-btn")) {
      openPageForUrl(elem.dataset.url)
    } else if (elem.className.includes("web-btn")) {
      openWebPlayerForUrl(elem.dataset.url)
    } else if (elem.className.includes("copy-btn")) {
      copyItem(elem)
    } else if (elem.className.includes("delete-btn")) {
      deleteItem(elem.dataset.index);
    }
  });
}

function copyItem(elem) {
  const url = elem.dataset.url;
  navigator.clipboard.writeText(url).then(() => {
    // 简单反馈
    elem.textContent = '✓ 已复制';
    setTimeout(() => { elem.textContent = '📋 复制'; }, 1500);
  });
}

function deleteItem(index) {
  const i = parseInt(index)
  chrome.storage.local.get(['m3u8List'], function (result) {
    const list = result.m3u8List || [];
    if (i >= 0 && i < list.length) {
      list.splice(i, 1);
      chrome.storage.local.set({ m3u8List: list }, function () {
        loadList();
      });
    }
  });
}

// 清空列表
document.getElementById('clearBtn').addEventListener('click', function () {
  if (confirm('确定要清空所有链接吗？')) {
    chrome.storage.local.set({ m3u8List: [] }, function () {
      loadList();
    });
  }
});

// 刷新
document.getElementById('refreshBtn').addEventListener('click', function () {
  loadList();
});

document.querySelector('#go-to-options').addEventListener('click', function () {
  if (chrome.runtime.openOptionsPage) {
    chrome.runtime.openOptionsPage();
  } else {
    window.open(chrome.runtime.getURL('options.html'));
  }
});

function startClock() {
  const elem = document.getElementById('currentTime');
  if (!elem) return;

  let timerId = null;

  function update() {
    const now = new Date();
    elem.innerText = now.toLocaleTimeString();

    // 计算到下一个整秒的毫秒数（1000 - 当前毫秒数），延迟执行下次更新
    const delay = 1000 - now.getMilliseconds();
    timerId = setTimeout(update, delay);
  }

  update();

  return () => clearTimeout(timerId);
}

// 初始化
document.addEventListener('DOMContentLoaded', function () {
  const versionEl = document.getElementById('version');
  if (versionEl) versionEl.textContent = `v${chrome.runtime.getManifest().version}`;
  loadList();
  addEventListener();
  startClock();
  setInterval(refreshTimeBadges, 30 * 1000);
  chrome.storage.onChanged.addListener(loadList);
});