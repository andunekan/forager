// Open Forager cleanly in Chrome or Brave's native Side Panel when clicking the extension icon
if (chrome.sidePanel?.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {
    // Ignore on older Chrome versions
  });
}

// Relay Google sign-in credentials from our authorized Firebase Hosting auth bridge to the Side Panel
const ALLOWED_AUTH_ORIGINS = new Set([
  'https://forager-f0fbc.web.app',
  'https://forager-f0fbc.firebaseapp.com',
]);

if (chrome.runtime?.onMessageExternal) {
  chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
    if (
      sender?.origin &&
      ALLOWED_AUTH_ORIGINS.has(sender.origin) &&
      message &&
      message.type === 'FORAGER_EXTENSION_AUTH'
    ) {
      chrome.runtime.sendMessage(message).catch(() => {
        // Side Panel may have already received it directly via window.opener
      });
      sendResponse({ ok: true });
    }
  });
}
