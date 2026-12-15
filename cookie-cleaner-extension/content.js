// Content script: bridges between Tampermonkey (page context) and the extension background
// Uses a hidden DOM element as a communication channel since CustomEvent.detail
// doesn't cross the content script / page script boundary reliably

document.addEventListener('njcourts-clear-cookies', () => {
  console.log('Cookie Cleaner: Received clear request');
  chrome.runtime.sendMessage({ action: 'clearCookies' }, (response) => {
    if (chrome.runtime.lastError) console.warn(chrome.runtime.lastError.message);
    // Signal success by adding a data attribute to a hidden element
    let signal = document.getElementById('njcourts-cookie-signal');
    if (!signal) {
      signal = document.createElement('div');
      signal.id = 'njcourts-cookie-signal';
      signal.style.display = 'none';
      document.documentElement.appendChild(signal);
    }
    signal.setAttribute('data-status', (response && response.success) ? 'done' : 'error');
    // Also dispatch a simple event (no detail needed)
    document.dispatchEvent(new Event('njcourts-cookies-cleared'));
  });
});

console.log('Courts Cookie Cleaner content script ready');
