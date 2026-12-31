
function getDisplayTime(timestamp) {
  const targetTime = new Date(timestamp);
  const currentTime = new Date();
  if (currentTime.getTime() - targetTime.getTime() < 60 * 1000) {
    return "刚刚"
  }
  return targetTime.toLocaleString()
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

  const displayTime = getDisplayTime(item.timestamp);

  return `
        <div class="item">
          <span class="url-text" title="${url}">${displayPathname}</span>    
            <div class="action-box">
            <span class="time">${displayTime}</span>
              <span class="url-extra">${domain}</span>
              <div class="actions">
                <button class="play-btn" data-url="${url}">▶ 播放</button>
                <button class="web-btn" data-url="${url}" title="用独立网页版播放器打开">🌐 网页</button>
                <button class="copy-btn" data-url="${url}">📋</button>
                <button class="delete-btn" data-index="${index}">✕</button>
              </div>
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

function openWebPlayerForUrl(url) {
  if (!webPlayerUrl) {
    showToast('请先在选项页配置网页版播放器地址');
    return;
  }
  chrome.tabs.create({ url: buildWebPlayerUrl(webPlayerUrl, url) });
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
    elem.textContent = '✓';
    setTimeout(() => { elem.textContent = '📋'; }, 1500);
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
  startClock()
  chrome.storage.onChanged.addListener(loadList);
});