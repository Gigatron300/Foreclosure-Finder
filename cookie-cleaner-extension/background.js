const allowed = chrome.runtime.getManifest().content_scripts[0].matches.map(pattern => pattern.slice(0, -1));

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request?.action !== 'clearCookies' || sender.frameId !== 0 ||
      !allowed.some(prefix => sender.url?.startsWith(prefix))) return;

  const origin = new URL(sender.url).origin;
  Promise.all([
    chrome.browsingData.remove({ since: 0 }, { cookies: true }),
    chrome.browsingData.remove({ origins: [origin] }, { localStorage: true })
  ]).then(
    () => sendResponse({ success: true }),
    () => sendResponse({ success: false })
  );
  return true;
});
