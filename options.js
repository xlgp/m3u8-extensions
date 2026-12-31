(function () {
  const input = document.getElementById('webPlayerUrl');
  const status = document.getElementById('status');
  const saveBtn = document.getElementById('saveBtn');
  const resetBtn = document.getElementById('resetBtn');
  let statusTimer = null;

  function showStatus(text, isError) {
    status.textContent = text;
    status.classList.toggle('error', Boolean(isError));
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      status.textContent = '';
      status.classList.remove('error');
      statusTimer = null;
    }, 3000);
  }

  function isValidWebUrl(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch (_) {
      return false;
    }
  }

  chrome.storage.local.get(['webPlayerUrl'], function (result) {
    input.value = result.webPlayerUrl || '';
  });

  saveBtn.addEventListener('click', function () {
    const value = input.value.trim();
    if (value && !isValidWebUrl(value)) {
      showStatus('请输入有效的 http(s) 地址', true);
      return;
    }
    chrome.storage.local.set({ webPlayerUrl: value }, function () {
      input.value = value;
      showStatus(value ? '已保存' : '已清空，将使用扩展内置播放器', false);
    });
  });

  resetBtn.addEventListener('click', function () {
    chrome.storage.local.set({ webPlayerUrl: '' }, function () {
      input.value = '';
      showStatus('已清空，将使用扩展内置播放器', false);
    });
  });

  input.addEventListener('keydown', function (event) {
    if (event.key === 'Enter') saveBtn.click();
  });
})();
