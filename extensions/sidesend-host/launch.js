// No tabs, history, activeTab, native messaging, or host permissions.
chrome.action.onClicked.addListener(() => {
  void chrome.tabs.create({ url: chrome.runtime.getURL('host.html') });
});
