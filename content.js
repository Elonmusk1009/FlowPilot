// content.js - ISOLATED world bridge + DOM queries
// Mirrors FlowPilot's zr-7f2a1b3c.js

// Bridge: MAIN world postMessage → chrome.runtime.sendMessage
window.addEventListener("message", (event) => {
  if (event.source !== window) return;
  if (event.data && event.data.type === "FLOW_AUTO_INTERCEPT") {
    chrome.runtime.sendMessage(event.data).catch(() => {});
  }
});

// Handle queries from background script
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.type === "GET_PAGE_STATE") {
    const editor = document.querySelector('div[data-slate-editor="true"]');
    sendResponse({
      hasEditor: !!editor,
      currentPrompt: editor ? editor.textContent || "" : "",
      url: window.location.href
    });
    return true;
  }

  if (request.type === "GET_ALL_IMAGES") {
    const elements = document.querySelectorAll('img[alt="Generated image"], video');
    const mediaData = Array.from(elements).map(el => {
      const tileDiv = el.closest('div[data-tile-id]');
      let src = el.src || "";

      if (el.tagName.toLowerCase() === "video" && !src) {
        const source = el.querySelector('source');
        if (source) src = source.src;
      }

      const match = src.match(/name=([a-f0-9-]+)/);
      return {
        src: src,
        tileId: tileDiv ? tileDiv.getAttribute('data-tile-id') : null,
        mediaId: match ? match[1] : null,
        type: el.tagName.toLowerCase() === "video" ? "video" : "image"
      };
    });

    sendResponse({ images: mediaData });
    return true;
  }
});

// ─── FlowPilot Auto-Skip & Auto-Start ────────────────────────────────
if (window.location.href.includes("labs.google/fx/tools/flow")) {
  let skipAttempts = 0;
  const skipInterval = setInterval(() => {
    skipAttempts++;
    if (skipAttempts > 40) {
      clearInterval(skipInterval);
      return;
    }
    
    // 1. Click "New project" if on dashboard
    if (!window.location.href.includes("/project/")) {
      const newBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes("New project") || (b.querySelector('i') && b.querySelector('i').textContent.includes("add_2")));
      if (newBtn) {
        newBtn.click();
      }
    }

    // 2. Dismiss introductory popups
    const dialogs = document.querySelectorAll('div[role="dialog"]');
    dialogs.forEach(dialog => {
      const btns = Array.from(dialog.querySelectorAll('button'));
      const dismissBtn = btns.find(b => {
        const t = b.textContent.trim().toLowerCase();
        return t === "got it" || t === "skip" || t === "close" || (b.querySelector('i') && b.querySelector('i').textContent.includes("close"));
      });
      if (dismissBtn) {
        dismissBtn.click();
      }
    });
  }, 500);
}
