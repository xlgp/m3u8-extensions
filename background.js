
const blackList = ["jiexi.niuniuzy.org/m3u8/?url="]

function isM3u8(details){
// 检查响应头中的Content-Type
    const headers = details.responseHeaders;
    // 检查Content-Type
    if (headers) {
      for (let header of headers) {
        if (header.name.toLowerCase() === 'content-type') {
          if (header.value.toLowerCase().includes('mpegurl') || 
              header.value.toLowerCase().includes('m3u8')) {
            return true;
          }
        }
      }
    }

    let url = details.url;
    
    // 检查URL是否以.m3u8结尾
    if (!url.toLowerCase().includes('.m3u8')) {
     return false;
    }

    url = new URL(details.url)

    return url.pathname.toLowerCase().includes(".m3u8");
}

function saveToStrorage(details,result){
        let list = result.m3u8List || [];
        const url = details.url;
        // 避免重复
        if (!blackList.some(item=>url.includes(item)) &&!list.some(item=>item.url.includes(url))) {
          let item = {url, timestamp:new Date().getTime()}
          list.push(item);
          chrome.storage.local.set({ m3u8List: list });
          
        }
}

function setBadge(count){
  let text = ''
    if(count >99){
      text = "99+"
    }else if(count > 0){
      text = count.toString();
    }
    chrome.action.setBadgeText({ text});
}

function filterLocalData(list){
        if(list.length == 0){
          return;
        }
        const least = 24*3600*1000;
        const m3u8List =  list.filter(item=> (new Date()).getTime()- item.timestamp <= least);
        chrome.storage.local.set({ m3u8List});
}

chrome.storage.onChanged.addListener((changes, namespace) => {
  for (let [key, { oldValue, newValue }] of Object.entries(changes)) {
    setBadge(newValue.length)
  }
});

chrome.runtime.onStartup.addListener(()=>{
  chrome.storage.local.get(['m3u8List'], function(result) {
    const list = result.m3u8List || [];
    setBadge(list.length);
    filterLocalData(list)
  })
});

chrome.webRequest.onHeadersReceived.addListener(function(details) {
  if(!isM3u8(details))  {
    return;
  }
  chrome.storage.local.get(['m3u8List'], function(result){
        saveToStrorage(details, result)
      });
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);