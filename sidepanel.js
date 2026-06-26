// sidepanel.js - FlowPilot Full UI Controller v2.0
// FlowPilot Extension UI Logic

// ─── License & Auth Core ──────────────────────────────────────────
const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEArQouldzkReFtzWkhp0Bm
KeXMFwyZRhB2KoDLRDylWDXNnarYZyTf+FyyZ1QnO+zcAkIzSq7XKZdulWRPqA0a
tfVE7pDzk2Z5g0PIKN1Dgb9wYu2L59q98jQ3dTzt7XEGXHoN82+ixKk25ozZuBIC
EkAcGsIwK3ET5oS99hREaCd9yJXjYePNMlQ7fOak+Y/MG6AvuP1392WCz/I08hKW
aL4FH7gUP4gy5IsTQQl5NniDCdkGqPwNDtlpK6PPGOVcdV1DVFiST00V77/irdil
niLWxn9qZoiFDeFPqojz09fTlJTpy5tLAAAvVRTchDUMQr/MflcZbwaAhXrlVtzC
kQIDAQAB
-----END PUBLIC KEY-----`;

function str2ab(str) {
  const buf = new ArrayBuffer(str.length);
  const bufView = new Uint8Array(buf);
  for (let i = 0, strLen = str.length; i < strLen; i++) {
    bufView[i] = str.charCodeAt(i);
  }
  return buf;
}

async function importPublicKey() {
  const pemHeader = "-----BEGIN PUBLIC KEY-----";
  const pemFooter = "-----END PUBLIC KEY-----";
  const pemContents = PUBLIC_KEY.replace(pemHeader, "").replace(pemFooter, "").replace(/\s/g, "");
  const binaryDerString = window.atob(pemContents);
  const binaryDer = str2ab(binaryDerString);
  return await window.crypto.subtle.importKey(
    "spki", binaryDer, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, true, ["verify"]
  );
}

async function verifyLicense(licenseKey, deviceId) {
  try {
    if (!licenseKey || !licenseKey.includes('.')) return { success: false, error: "Invalid format" };
    const [encodedData, signature] = licenseKey.split('.');
    const dataStr = decodeURIComponent(escape(window.atob(encodedData)));
    const data = JSON.parse(dataStr);
    if (data.mid !== deviceId) return { success: false, error: "License not bound to this device" };
    if (data.exp && new Date(data.exp) < new Date()) return { success: false, error: "License expired" };
    const key = await importPublicKey();
    const signatureBuffer = str2ab(window.atob(signature));
    const dataBuffer = new TextEncoder().encode(dataStr);
    const isValid = await window.crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signatureBuffer, dataBuffer);
    if (!isValid) return { success: false, error: "Tampered key detected" };
    return { success: true, data };
  } catch (e) {
    return { success: false, error: "Verification failed" };
  }
}

async function getDeviceId() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['machineId'], (res) => {
      if (res.machineId) {
        resolve(res.machineId);
      } else {
        const id = 'EXT-' + Math.random().toString(36).substr(2, 9).toUpperCase();
        chrome.storage.local.set({ machineId: id }, () => resolve(id));
      }
    });
  });
}

// ─── Global State ─────────────────────────────────────────────────
const state = {
  queue: [],
  batches: [],
  activeBatchId: null,
  gallery: [],
  library: [],
  mode: "image",
  singlePromptMode: false,
  stripTagsOnSave: false,
  speedMode: "fast",
  settings: {
    imageModel: "NARWHAL",
    imageRatio: "IMAGE_ASPECT_RATIO_LANDSCAPE",
    imageCount: 2,
    videoQuality: "fast",
    videoRatio: "landscape",
    videoMode: "text",
    videoCount: 1,
    videoDuration: 8,
    autoDownloadImages: true,
    autoDownloadVideos: true,
    imageDownloadQuality: "standard",
    videoDownloadQuality: "standard",
    folder: "flowpilot",
    naming: "numbered",
    namingPrefix: "",
    namingSeparator: "-",
    startNumber: 1
  },
  startFrameMediaId: null,
  endFrameMediaId: null,
  referenceMediaIds: [],
  imageReferenceMediaIds: [],
  referenceMode: "shared",
  promptReferenceMap: {},
  promptStartFrameMap: {},
  promptEndFrameMap: {},
  activePrompts: [],
  progress: null,
  stats: { total: 0, downloaded: 0, failed: 0 }
};

// ─── Helpers ────────────────────────────────────────────────────────
const r = s => document.querySelector(s);
const o = s => document.querySelectorAll(s);

let logEntries = { all: 0, errors: 0, activity: 0 };
let currentLogFilter = "all";
let autoScroll = true;
let galleryMap = new Map(); // mediaId -> metadata
let gallerySelection = new Set();
let previewIndex = -1;
let undoTimeout = null;
let undoData = null;
let pickerResolve = null;
let pickerMode = "single"; // "single" | "multi"
let mapperType = "image-ref"; // "image-ref" | "start-frame" | "end-frame" | "video-ref"
let onboardingDone = false;

// ─── Logging ────────────────────────────────────────────────────────
function appendLog(message, logType = "info") {
  const logList = r("#log-list");
  if (!logList) return;
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const entry = document.createElement("div");
  entry.className = `log-entry log-${logType}`;
  const category = logType === "error" || logType === "warn" ? "error" : "activity";
  entry.dataset.category = category;
  entry.innerHTML = `<span class="log-time">${time}</span><span class="log-msg">${escapeHtml(message)}</span>`;
  if (currentLogFilter !== "all" && currentLogFilter !== category) entry.classList.add("log-hidden");
  logList.appendChild(entry);
  logEntries.all++;
  if (category === "error") logEntries.errors++; else logEntries.activity++;
  updateLogCountsUI();
  if (autoScroll) logList.scrollTop = logList.scrollHeight;
}

function updateLogCountsUI() {
  const a = r("#lfc-all"), e = r("#lfc-errors"), c = r("#lfc-activity");
  if (a) a.textContent = logEntries.all;
  if (e) e.textContent = logEntries.errors;
  if (c) c.textContent = logEntries.activity;
}

function escapeHtml(str) {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ─── File Utils ─────────────────────────────────────────────────────
function getBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onload = () => {
      let encoded = reader.result.toString().replace(/^data:(.*,)?/, "");
      if (encoded.length % 4 > 0) encoded += "=".repeat(4 - (encoded.length % 4));
      resolve(encoded);
    };
    reader.onerror = reject;
  });
}

function createThumbnail(file, maxWidth = 120) {
  return new Promise(resolve => {
    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onload = event => {
      const img = new Image();
      img.src = event.target.result;
      img.onload = () => {
        const canvas = document.createElement("canvas");
        let w = img.width, h = img.height;
        if (w > h) { if (w > maxWidth) { h = Math.round(h * maxWidth / w); w = maxWidth; } }
        else { if (h > maxWidth) { w = Math.round(w * maxWidth / h); h = maxWidth; } }
        canvas.width = w; canvas.height = h;
        canvas.getContext("2d").drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL("image/jpeg", 0.7));
      };
      img.onerror = () => resolve(null);
    };
    reader.onerror = () => resolve(null);
  });
}

// ─── Init ───────────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", async () => {
  // Load saved state
  await loadSavedState();

  // License Check
  r("#loading-screen").style.display = "none";
  r("#auth-screen").style.display = "none";

  const deviceId = await getDeviceId();
  const res = await chrome.storage.local.get(['licenseKey']);
  let isLocked = true;
  
  if (res.licenseKey) {
    const result = await verifyLicense(res.licenseKey, deviceId);
    if (result.success) {
      isLocked = false;
    }
  }

  if (isLocked) {
    r("#license-screen").style.display = "block";
    r("#main-app").style.display = "none";
    r("#license-device-id").textContent = deviceId;
    
    r("#btn-copy-device-id").onclick = () => {
      navigator.clipboard.writeText(deviceId);
      r("#btn-copy-device-id").textContent = "Copied!";
      setTimeout(() => r("#btn-copy-device-id").textContent = "Copy", 2000);
    };
    
    r("#btn-unlock-license").onclick = async () => {
      const key = r("#license-key-input").value.trim();
      if (!key) return;
      r("#btn-unlock-license").textContent = "Verifying...";
      
      const result = await verifyLicense(key, deviceId);
      if (result.success) {
        chrome.storage.local.set({ licenseKey: key }, () => {
          r("#license-error-msg").style.color = "#34d399";
          r("#license-error-msg").textContent = "Success! Reloading...";
          setTimeout(() => location.reload(), 1000);
        });
      } else {
        r("#license-error-msg").textContent = result.error;
        r("#btn-unlock-license").textContent = "Unlock Software";
      }
    };
    
    return; // Stops outer DOMContentLoaded execution!
  }
  
  // If unlocked, show main app
  r("#license-screen").style.display = "none";
  r("#main-app").style.display = "block";
  r("#plan-banner").style.display = "block";
  r("#plan-free").style.display = "block";
  r("#user-name").textContent = "Unlimited Flow User";
  r("#user-email-display").textContent = "unlocked@flowpilot.net";
  r("#plan-limit-fill").style.width = "100%";
  r("#plan-limit-fill").style.background = "#34a853";
  r("#plan-remaining").textContent = "Unlimited prompts remaining";
  const badge = r(".plan-badge-free");
  if (badge) { badge.textContent = "UNLOCKED"; badge.className = "plan-badge plan-badge-pro"; }
  const upgradeBtn = r("#btn-upgrade");
  if (upgradeBtn) upgradeBtn.style.display = "none";

  // Hide pro-only badges
  o(".pro-feature-badge").forEach(b => b.style.display = "none");

  // Enable all count buttons
  o("[data-img-count], [data-vid-count], [data-vid-duration], [data-vid-mode]").forEach(b => {
    b.disabled = false;
    b.style.opacity = "1";
    b.style.cursor = "pointer";
  });

  // Enable 4K options
  const dl4k = r("#dl-quality-4k");
  if (dl4k) { dl4k.disabled = false; dl4k.style.opacity = "1"; dl4k.style.cursor = "pointer"; }
  const dlv4k = r("#dl-quality-video-4k");
  if (dlv4k) { dlv4k.disabled = false; dlv4k.style.opacity = "1"; dlv4k.style.cursor = "pointer"; }
  const vid4k = r('select#setting-video-quality-dl option[value="4k"]');
  if (vid4k) vid4k.disabled = false;

  bindUIElements();
  updateTabViews();
  loadLibraryGrid();
  loadGalleryGrid();
  loadBatchList();
  updatePromptCount();

  // Onboarding
  const obDone = await chrome.storage.local.get(["flowpilotOnboardingDone"]);
  if (!obDone.flowpilotOnboardingDone) {
    showOnboarding();
  }

  // Initial connection check
  chrome.runtime.sendMessage({ type: "CHECK_CONNECTION", deep: true }).then(conn => {
    if (conn && conn.state) updateConnectionUI(conn.state);
  });
  appendLog("FlowPilot v2.0 — Ready.", "success");
});

// ─── Load Saved State ───────────────────────────────────────────────
async function loadSavedState() {
  const keys = [
    "flowAutoQueue", "flowAutoSettings", "flowAutoMode", "flowAutoSpeedMode",
    "flowAutoBatches", "flowpilotGallery", "flowpilotImageLibrary",
    "flowAutoRefMap", "flowAutoRefMode", "flowAutoStartFrameMap",
    "flowAutoEndFrameMap", "flowAutoSinglePromptMode", "flowAutoStripTagsOnSave"
  ];
  const data = await chrome.storage.local.get(keys);

  if (data.flowAutoSettings) Object.assign(state.settings, data.flowAutoSettings);
  if (data.flowAutoMode) state.mode = data.flowAutoMode;
  if (data.flowAutoSpeedMode) state.speedMode = data.flowAutoSpeedMode;
  if (data.flowAutoBatches) state.batches = data.flowAutoBatches;
  if (data.flowpilotGallery) state.gallery = data.flowpilotGallery;
  if (data.flowpilotImageLibrary) state.library = data.flowpilotImageLibrary;
  if (data.flowAutoRefMap) state.promptReferenceMap = data.flowAutoRefMap;
  if (data.flowAutoRefMode) state.referenceMode = data.flowAutoRefMode;
  if (data.flowAutoStartFrameMap) state.promptStartFrameMap = data.flowAutoStartFrameMap;
  if (data.flowAutoEndFrameMap) state.promptEndFrameMap = data.flowAutoEndFrameMap;
  if (data.flowAutoSinglePromptMode) state.singlePromptMode = data.flowAutoSinglePromptMode;
  if (data.flowAutoStripTagsOnSave) state.stripTagsOnSave = data.flowAutoStripTagsOnSave;
}

// ─── Save Helpers ───────────────────────────────────────────────────
function saveSettings() {
  chrome.storage.local.set({ flowAutoSettings: state.settings }).catch(() => {});
}
function saveMode() {
  chrome.storage.local.set({ flowAutoMode: state.mode }).catch(() => {});
}
function saveSpeed() {
  chrome.storage.local.set({ flowAutoSpeedMode: state.speedMode }).catch(() => {});
}
function saveBatches() {
  chrome.storage.local.set({ flowAutoBatches: state.batches }).catch(() => {});
}
function saveGallery() {
  chrome.storage.local.set({ flowpilotGallery: state.gallery }).catch(() => {});
}
function saveLibrary() {
  chrome.storage.local.set({ flowpilotImageLibrary: state.library }).catch(() => {});
}
function saveRefMap() {
  chrome.storage.local.set({
    flowAutoRefMap: state.promptReferenceMap,
    flowAutoRefMode: state.referenceMode
  }).catch(() => {});
}

// ─── UI Bindings ────────────────────────────────────────────────────
function bindUIElements() {
  // Settings initial values
  r("#setting-folder").value = state.settings.folder;
  r("#setting-naming").value = state.settings.naming;
  r("#setting-image-model").value = state.settings.imageModel;
  r("#setting-autodownload-images").checked = state.settings.autoDownloadImages;
  r("#setting-autodownload-videos").checked = state.settings.autoDownloadVideos;
  r("#setting-image-quality").value = state.settings.imageDownloadQuality;
  r("#setting-video-quality-dl").value = state.settings.videoDownloadQuality;
  const startNum = r("#setting-start-number");
  if (startNum) startNum.value = state.settings.startNumber;
  const prefixEl = r("#setting-prefix");
  if (prefixEl) prefixEl.value = state.settings.namingPrefix || "";
  const sepEl = r("#setting-separator");
  if (sepEl) sepEl.value = state.settings.namingSeparator;

  // Show/hide naming sub-options
  updateNamingUI();

  // Video quality selector
  const vidQualSel = r("#setting-video-quality");
  if (vidQualSel) {
    vidQualSel.value = state.settings.videoQuality;
    vidQualSel.addEventListener("change", e => {
      state.settings.videoQuality = e.target.value;
      saveSettings();
    });
  }

  // ── Tab navigation ──
  o(".tabs .tab").forEach(tab => {
    tab.addEventListener("click", () => {
      o(".tabs .tab").forEach(t => t.classList.remove("active"));
      tab.classList.add("active");
      o(".tab-content").forEach(c => c.classList.remove("active"));
      const target = tab.getAttribute("data-tab");
      r(`#tab-${target}`).classList.add("active");
    });
  });

  // ── Mode select ──
  o("[data-mode]").forEach(btn => {
    btn.addEventListener("click", () => {
      o("[data-mode]").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      state.mode = btn.getAttribute("data-mode");
      updateTabViews();
      saveMode();
    });
  });

  // ── Speed select ──
  o("[data-speed]").forEach(btn => {
    btn.addEventListener("click", () => {
      o("[data-speed]").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      state.speedMode = btn.getAttribute("data-speed");
      saveSpeed();
    });
  });

  // ── Aspect ratio (Image) ──
  o("[data-img-ratio]").forEach(btn => {
    btn.addEventListener("click", () => {
      o("[data-img-ratio]").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      state.settings.imageRatio = btn.getAttribute("data-img-ratio");
      saveSettings();
    });
  });

  // ── Aspect ratio (Video) ──
  o("[data-vid-ratio]").forEach(btn => {
    btn.addEventListener("click", () => {
      o("[data-vid-ratio]").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      state.settings.videoRatio = btn.getAttribute("data-vid-ratio");
      saveSettings();
    });
  });

  // ── Image count ──
  o("[data-img-count]").forEach(btn => {
    btn.addEventListener("click", () => {
      o("[data-img-count]").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      state.settings.imageCount = parseInt(btn.getAttribute("data-img-count"));
      saveSettings();
    });
  });

  // ── Video count ──
  o("[data-vid-count]").forEach(btn => {
    btn.addEventListener("click", () => {
      o("[data-vid-count]").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      state.settings.videoCount = parseInt(btn.getAttribute("data-vid-count"));
      saveSettings();
    });
  });

  // ── Video duration ──
  o("[data-vid-duration]").forEach(btn => {
    btn.addEventListener("click", () => {
      o("[data-vid-duration]").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      state.settings.videoDuration = parseInt(btn.getAttribute("data-vid-duration"));
      saveSettings();
    });
  });

  // ── Video mode ──
  o("[data-vid-mode]").forEach(btn => {
    btn.addEventListener("click", () => {
      o("[data-vid-mode]").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      state.settings.videoMode = btn.getAttribute("data-vid-mode");
      updateVideoModeUI();
      saveSettings();
    });
  });

  // ── Settings inputs ──
  r("#setting-folder").addEventListener("input", e => { state.settings.folder = e.target.value; saveSettings(); });
  r("#setting-naming").addEventListener("change", e => { state.settings.naming = e.target.value; updateNamingUI(); saveSettings(); });
  r("#setting-image-model").addEventListener("change", e => { state.settings.imageModel = e.target.value; saveSettings(); });
  r("#setting-autodownload-images").addEventListener("change", e => { state.settings.autoDownloadImages = e.target.checked; saveSettings(); });
  r("#setting-autodownload-videos").addEventListener("change", e => { state.settings.autoDownloadVideos = e.target.checked; saveSettings(); });
  r("#setting-image-quality").addEventListener("change", e => { state.settings.imageDownloadQuality = e.target.value; saveSettings(); });
  r("#setting-video-quality-dl").addEventListener("change", e => { state.settings.videoDownloadQuality = e.target.value; saveSettings(); });
  if (startNum) startNum.addEventListener("change", e => { state.settings.startNumber = parseInt(e.target.value) || 1; saveSettings(); });
  if (prefixEl) prefixEl.addEventListener("input", e => { state.settings.namingPrefix = e.target.value; saveSettings(); });
  if (sepEl) sepEl.addEventListener("change", e => { state.settings.namingSeparator = e.target.value; saveSettings(); });

  // ── Prompt input ──
  r("#prompt-input").addEventListener("input", updatePromptCount);
  r("#btn-import-txt").addEventListener("click", () => r("#file-input").click());
  r("#file-input").addEventListener("change", e => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = ev => { r("#prompt-input").value = ev.target.result; updatePromptCount(); };
    reader.readAsText(file);
  });

  // ── Start/Stop ──
  r("#btn-start").addEventListener("click", startGeneration);
  r("#btn-start-locked")?.addEventListener("click", startGeneration);
  r("#btn-stop").addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "STOP_BATCH" });
    r("#btn-stop").disabled = true;
  });

  // ── Add to Queue ──
  r("#btn-add-queue")?.addEventListener("click", addToQueue);
  r("#btn-add-queue-locked")?.addEventListener("click", addToQueue);

  // ── Queue buttons ──
  r("#btn-run-all")?.addEventListener("click", runAllBatches);
  r("#btn-reset-all")?.addEventListener("click", () => {
    state.batches.forEach(b => { if (b.status !== "running") b.status = "pending"; });
    saveBatches(); loadBatchList();
  });
  r("#btn-delete-all")?.addEventListener("click", () => {
    showConfirm("Delete all batches?", "This will remove all batches from the queue.", () => {
      undoData = { batches: [...state.batches] };
      state.batches = [];
      saveBatches(); loadBatchList();
      showUndoToast("All batches deleted");
    });
  });
  r("#btn-export-batches")?.addEventListener("click", exportBatches);
  r("#btn-import-batches")?.addEventListener("click", () => r("#import-file-input")?.click());
  r("#import-file-input")?.addEventListener("change", importBatches);

  // ── Batch search ──
  r("#batch-search")?.addEventListener("input", e => {
    const q = e.target.value.toLowerCase();
    o(".batch-card").forEach(card => {
      const name = card.querySelector(".batch-name")?.textContent?.toLowerCase() || "";
      card.style.display = name.includes(q) || !q ? "" : "none";
    });
  });

  // ── Gallery ──
  r("#btn-select-all")?.addEventListener("click", handleGallerySelectAll);
  r("#btn-clear-gallery")?.addEventListener("click", () => {
    state.gallery = [];
    galleryMap.clear();
    gallerySelection.clear();
    loadGalleryGrid();
    saveGallery();
    appendLog("🧹 Gallery cleared.", "info");
  });
  r("#btn-download-selected")?.addEventListener("click", downloadSelected);

  // ── Library ──
  r("#btn-library-upload").addEventListener("click", () => r("#library-upload-input").click());
  r("#library-upload-input").addEventListener("change", handleLibraryUploads);
  r("#btn-library-autotag")?.addEventListener("click", autoTagLibrary);
  r("#btn-library-clear")?.addEventListener("click", () => {
    showConfirm("Clear library?", "All uploaded images will be removed.", () => {
      state.library = [];
      saveLibrary(); loadLibraryGrid();
    });
  });

  // ── Reference Mapper ──
  r("#btn-open-mapper")?.addEventListener("click", () => openMapper("image-ref"));
  r("#btn-open-mapper-video")?.addEventListener("click", () => openMapper("start-frame"));
  r("#btn-open-mapper-vidref")?.addEventListener("click", () => openMapper("video-ref"));
  r("#btn-close-mapper")?.addEventListener("click", closeMapper);
  r("#btn-mapper-cancel")?.addEventListener("click", closeMapper);
  r("#btn-mapper-save")?.addEventListener("click", saveMapper);
  r("#btn-mapper-clear")?.addEventListener("click", clearMapper);
  r("#btn-mapper-1to1")?.addEventListener("click", autoMap1to1);
  r("#btn-mapper-autotag")?.addEventListener("click", autoMapByTag);
  r("#btn-mapper-all")?.addEventListener("click", mapSameForAll);

  // ── Shared reference buttons ──
  r("#btn-add-img-reference")?.addEventListener("click", () => openPicker("multi", ids => {
    state.imageReferenceMediaIds = ids;
    saveRefMap();
    renderSharedReferences("img");
  }));
  r("#btn-add-reference")?.addEventListener("click", () => openPicker("multi", ids => {
    state.referenceMediaIds = ids;
    saveRefMap();
    renderSharedReferences("vid");
  }));

  // ── Start/End frame buttons ──
  r("#btn-upload-start")?.addEventListener("click", () => openPicker("single", ids => {
    state.startFrameMediaId = ids[0] || null;
    saveSettings();
    renderFramePreview("start");
  }));
  r("#btn-upload-end")?.addEventListener("click", () => openPicker("single", ids => {
    state.endFrameMediaId = ids[0] || null;
    saveSettings();
    renderFramePreview("end");
  }));

  // ── Picker modal ──
  r("#btn-close-picker")?.addEventListener("click", closePicker);
  r("#btn-picker-done")?.addEventListener("click", () => {
    const selected = Array.from(o("#picker-grid .picker-item.selected")).map(el => el.dataset.mediaId);
    if (pickerResolve) pickerResolve(selected);
    closePicker();
  });
  r("#btn-picker-upload")?.addEventListener("click", () => r("#picker-upload-input")?.click());
  r("#btn-picker-upload-more")?.addEventListener("click", () => r("#picker-upload-more-input")?.click());
  r("#picker-upload-input")?.addEventListener("change", handlePickerUpload);
  r("#picker-upload-more-input")?.addEventListener("change", handlePickerUpload);

  // ── Preview modal ──
  r("#btn-close-preview")?.addEventListener("click", () => r("#preview-modal").style.display = "none");
  r("#btn-preview-prev")?.addEventListener("click", () => navigatePreview(-1));
  r("#btn-preview-next")?.addEventListener("click", () => navigatePreview(1));
  r("#btn-preview-download")?.addEventListener("click", downloadPreviewItem);

  // ── Confirm modal ──
  r("#btn-confirm-cancel")?.addEventListener("click", () => r("#confirm-modal").style.display = "none");

  // ── Validation modal ──
  r("#btn-validation-ok")?.addEventListener("click", () => r("#validation-modal").style.display = "none");

  // ── Limit/Upgrade modals (hidden) ──
  r("#btn-close-upgrade")?.addEventListener("click", () => r("#upgrade-modal").style.display = "none");
  r("#btn-close-limit")?.addEventListener("click", () => r("#limit-modal").style.display = "none");

  // ── Fix unusual ──
  r("#btn-fix-unusual")?.addEventListener("click", () => {
    const modal = r("#fix-unusual-modal");
    if (modal) modal.style.display = "flex";
  });
  r("#btn-close-fix-unusual")?.addEventListener("click", () => r("#fix-unusual-modal").style.display = "none");
  r("#btn-open-clear-data")?.addEventListener("click", () => {
    chrome.tabs.create({ url: "chrome://settings/clearBrowserData" });
  });

  // ── Onboarding ──
  r("#btn-restart-tour")?.addEventListener("click", showOnboarding);

  // ── Log filters ──
  o(".log-filter").forEach(btn => {
    btn.addEventListener("click", () => {
      o(".log-filter").forEach(f => f.classList.remove("active"));
      btn.classList.add("active");
      currentLogFilter = btn.getAttribute("data-log-filter");
      o(".log-entry").forEach(entry => {
        const cat = entry.dataset.category;
        entry.classList.toggle("log-hidden", currentLogFilter !== "all" && currentLogFilter !== cat);
      });
      r("#log-list").scrollTop = r("#log-list").scrollHeight;
    });
  });
  r("#btn-autoscroll")?.addEventListener("click", () => {
    autoScroll = !autoScroll;
    r("#btn-autoscroll").classList.toggle("active", autoScroll);
  });
  r("#btn-clear-logs")?.addEventListener("click", () => {
    r("#log-list").innerHTML = "";
    logEntries = { all: 0, errors: 0, activity: 0 };
    updateLogCountsUI();
    appendLog("Console cleared.", "info");
  });
  r("#btn-export-logs")?.addEventListener("click", () => {
    const logs = Array.from(o(".log-entry")).map(e => e.textContent).join("\n");
    navigator.clipboard.writeText(logs).then(() => appendLog("📋 Logs copied to clipboard.", "info"));
  });

  // Log search
  r("#log-search")?.addEventListener("input", e => {
    const q = e.target.value.toLowerCase();
    o(".log-entry").forEach(entry => {
      const text = entry.textContent.toLowerCase();
      if (q && !text.includes(q)) entry.style.display = "none";
      else entry.style.display = "";
    });
  });

  // ── Re-check connection ──
  r("#btn-recheck")?.addEventListener("click", async () => {
    const conn = await chrome.runtime.sendMessage({ type: "CHECK_CONNECTION", deep: true });
    updateConnectionUI(conn.state);
  });

  // ── Set initial active states ──
  setActiveButtons();

  // ── Connection poll ──
  setInterval(async () => {
    const conn = await chrome.runtime.sendMessage({ type: "CHECK_CONNECTION", deep: false });
    updateConnectionUI(conn.state);
  }, 5000);
}

// ─── Set Active Buttons ─────────────────────────────────────────────
function setActiveButtons() {
  o("[data-mode]").forEach(b => b.classList.toggle("active", b.getAttribute("data-mode") === state.mode));
  o("[data-speed]").forEach(b => b.classList.toggle("active", b.getAttribute("data-speed") === state.speedMode));
  o("[data-img-ratio]").forEach(b => b.classList.toggle("active", b.getAttribute("data-img-ratio") === state.settings.imageRatio));
  o("[data-vid-ratio]").forEach(b => b.classList.toggle("active", b.getAttribute("data-vid-ratio") === state.settings.videoRatio));
  o("[data-img-count]").forEach(b => b.classList.toggle("active", b.getAttribute("data-img-count") === String(state.settings.imageCount)));
  o("[data-vid-count]").forEach(b => b.classList.toggle("active", b.getAttribute("data-vid-count") === String(state.settings.videoCount)));
  o("[data-vid-duration]").forEach(b => b.classList.toggle("active", b.getAttribute("data-vid-duration") === String(state.settings.videoDuration)));
  o("[data-vid-mode]").forEach(b => b.classList.toggle("active", b.getAttribute("data-vid-mode") === state.settings.videoMode));
}

// ─── Start Generation ───────────────────────────────────────────────
async function startGeneration() {
  const text = r("#prompt-input").value.trim();
  if (!text) { appendLog("⚠️ Enter prompts before starting.", "warn"); return; }
  const prompts = text.split("\n").map(p => p.trim()).filter(p => p.length > 0);

  appendLog("🔍 Connecting to Google Flow...", "info");
  const conn = await chrome.runtime.sendMessage({ type: "CHECK_CONNECTION", deep: true });
  if (conn.state.status !== "connected") {
    appendLog(`❌ ${conn.state.lastError}`, "error");
    updateConnectionUI(conn.state);
    return;
  }
  updateConnectionUI(conn.state);

  // Build reference mapping
  const refMapping = buildReferenceMapping(prompts);

  // UI state
  r("#btn-start").disabled = true;
  r("#stop-section").style.display = "block";
  r("#btn-stop").disabled = false;
  r("#progress-section").style.display = "block";
  r("#progress-fill").style.width = "0%";
  r("#progress-text").textContent = `0 / ${prompts.length}`;

  state.gallery = [];
  galleryMap.clear();
  gallerySelection.clear();
  state.activePrompts = prompts.map((p, idx) => ({ prompt: p, promptIndex: idx, status: "pending" }));
  state.progress = { current: 0, total: prompts.length, percentage: 0 };
  loadGalleryGrid();
  saveGallery();

  // Switch to Gallery tab
  o(".tabs .tab").forEach(t => t.classList.remove("active"));
  const galTab = r('.tab[data-tab="gallery"]');
  if (galTab) galTab.classList.add("active");
  o(".tab-content").forEach(c => c.classList.remove("active"));
  const galCont = r(`#tab-gallery`);
  if (galCont) galCont.classList.add("active");

  chrome.runtime.sendMessage({
    type: "START_BATCH",
    payload: {
      prompts: state.stripTagsOnSave ? prompts.map(p => p.replace(/@\w+/g, "").trim()) : prompts,
      mode: state.mode,
      settings: { ...state.settings, speedMode: state.speedMode },
      referenceMapping: refMapping
    }
  });
}

// ─── Build Reference Mapping ────────────────────────────────────────
function buildReferenceMapping(prompts) {
  const mapping = {};

  if (state.mode === "image") {
    if (Object.keys(state.promptReferenceMap).length > 0) {
      // Mapped mode
      for (const [idx, refs] of Object.entries(state.promptReferenceMap)) {
        mapping[idx] = refs;
      }
    } else if (state.imageReferenceMediaIds.length > 0) {
      // Shared mode
      prompts.forEach((_, i) => { mapping[i] = [...state.imageReferenceMediaIds]; });
    }
  } else if (state.mode === "video" && state.settings.videoMode === "reference") {
    if (state.referenceMediaIds.length > 0) {
      prompts.forEach((_, i) => { mapping[i] = [...state.referenceMediaIds]; });
    }
  }

  return Object.keys(mapping).length > 0 ? mapping : null;
}

// ─── Queue / Batch Management ───────────────────────────────────────
function addToQueue() {
  const text = r("#prompt-input").value.trim();
  if (!text) { appendLog("⚠️ Enter prompts first.", "warn"); return; }
  const prompts = text.split("\n").map(p => p.trim()).filter(p => p.length > 0);

  const batch = {
    id: "batch-" + Date.now() + "-" + Math.random().toString(36).substring(2, 6),
    name: `Batch ${state.batches.length + 1}`,
    prompts,
    mode: state.mode,
    settings: { ...state.settings, speedMode: state.speedMode },
    referenceMapping: buildReferenceMapping(prompts),
    status: "pending",
    createdAt: Date.now(),
    success: 0,
    failed: 0
  };

  state.batches.push(batch);
  saveBatches();
  loadBatchList();
  r("#prompt-input").value = "";
  updatePromptCount();
  appendLog(`📋 Added "${batch.name}" to queue (${prompts.length} prompts).`, "info");
}

async function runAllBatches() {
  const pending = state.batches.filter(b => b.status === "pending");
  if (pending.length === 0) { appendLog("⚠️ No pending batches.", "warn"); return; }
  await runBatch(pending[0].id);
}

async function runBatch(batchId) {
  const batch = state.batches.find(b => b.id === batchId);
  if (!batch || batch.status === "running") return;

  batch.status = "running";
  state.activeBatchId = batchId;
  saveBatches();
  loadBatchList();

  appendLog(`▶️ Running "${batch.name}"...`, "info");

  const conn = await chrome.runtime.sendMessage({ type: "CHECK_CONNECTION", deep: true });
  if (conn.state.status !== "connected") {
    appendLog(`❌ ${conn.state.lastError}`, "error");
    batch.status = "failed";
    saveBatches(); loadBatchList();
    return;
  }

  r("#btn-start").disabled = true;
  r("#stop-section").style.display = "block";
  r("#btn-stop").disabled = false;
  r("#progress-section").style.display = "block";
  r("#progress-fill").style.width = "0%";
  r("#progress-text").textContent = `0 / ${batch.prompts.length}`;
  
  state.activePrompts = batch.prompts.map((p, idx) => ({ prompt: p, promptIndex: idx, status: "pending" }));
  state.progress = { current: 0, total: batch.prompts.length, percentage: 0 };
  loadGalleryGrid();

  // Switch to Gallery tab
  o(".tabs .tab").forEach(t => t.classList.remove("active"));
  const galTab = r('.tab[data-tab="gallery"]');
  if (galTab) galTab.classList.add("active");
  o(".tab-content").forEach(c => c.classList.remove("active"));
  const galCont = r(`#tab-gallery`);
  if (galCont) galCont.classList.add("active");

  chrome.runtime.sendMessage({
    type: "START_BATCH",
    payload: {
      prompts: batch.prompts,
      mode: batch.mode,
      settings: batch.settings,
      referenceMapping: batch.referenceMapping
    }
  });
}

// Auto-chain: run next pending batch
function autoChainNext() {
  if (state.activeBatchId) {
    const batch = state.batches.find(b => b.id === state.activeBatchId);
    if (batch) {
      batch.status = batch.failed > 0 ? "partial" : "done";
    }
    state.activeBatchId = null;
  }

  const nextPending = state.batches.find(b => b.status === "pending");
  if (nextPending) {
    appendLog(`🔗 Auto-chaining to "${nextPending.name}"...`, "info");
    setTimeout(() => runBatch(nextPending.id), 2000);
  }

  saveBatches();
  loadBatchList();
}

function exportBatches() {
  const data = JSON.stringify(state.batches, null, 2);
  const blob = new Blob([data], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = "flowpilot-batches.json";
  a.click(); URL.revokeObjectURL(url);
  appendLog("📦 Batches exported.", "info");
}

function importBatches(e) {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = ev => {
    try {
      const imported = JSON.parse(ev.target.result);
      if (Array.isArray(imported)) {
        state.batches.push(...imported);
        saveBatches(); loadBatchList();
        appendLog(`📦 Imported ${imported.length} batches.`, "success");
      }
    } catch { appendLog("❌ Invalid batch file.", "error"); }
  };
  reader.readAsText(file);
}

function loadBatchList() {
  const list = r("#batch-list");
  if (!list) return;
  const statsBar = r("#queue-stats-bar");

  if (state.batches.length === 0) {
    list.innerHTML = `<div class="empty-state"><span class="material-symbols-outlined">inventory_2</span>No batches yet — add prompts and queue or start them</div>`;
    if (statsBar) statsBar.style.display = "none";
    return;
  }

  // Stats
  if (statsBar) {
    statsBar.style.display = "flex";
    const p = state.batches.filter(b => b.status === "pending").length;
    const ru = state.batches.filter(b => b.status === "running").length;
    const d = state.batches.filter(b => b.status === "done" || b.status === "partial").length;
    const f = state.batches.filter(b => b.status === "failed").length;
    r("#qs-pending").textContent = `⏳ ${p} queued`;
    r("#qs-running").textContent = `⚡ ${ru} generating`;
    r("#qs-done").textContent = `✅ ${d} complete`;
    r("#qs-failed").textContent = `❌ ${f} failed`;
  }

  list.innerHTML = "";
  state.batches.forEach(batch => {
    const card = document.createElement("div");
    card.className = `batch-card batch-${batch.status}`;
    const statusIcons = { pending: "schedule", running: "play_circle", done: "check_circle", partial: "warning", failed: "error" };
    const statusColors = { pending: "#9aa0a6", running: "#a8c7fa", done: "#34a853", partial: "#fbbc04", failed: "#ea4335" };

    card.innerHTML = `
      <div class="batch-card-header">
        <div class="batch-card-left">
          <span class="material-symbols-outlined" style="color:${statusColors[batch.status]};font-size:18px">${statusIcons[batch.status] || "schedule"}</span>
          <div>
            <div class="batch-name">${escapeHtml(batch.name)}</div>
            <div class="batch-meta">${batch.prompts.length} prompts · ${batch.mode}</div>
          </div>
        </div>
        <div class="batch-card-actions">
          ${batch.status === "pending" ? `<button class="btn-flow-icon batch-run-btn" title="Run"><span class="material-symbols-outlined">play_arrow</span></button>` : ""}
          <button class="btn-flow-icon batch-delete-btn" title="Delete"><span class="material-symbols-outlined">delete</span></button>
        </div>
      </div>`;

    card.querySelector(".batch-delete-btn")?.addEventListener("click", () => {
      undoData = { batch, index: state.batches.indexOf(batch) };
      state.batches = state.batches.filter(b => b.id !== batch.id);
      saveBatches(); loadBatchList();
      showUndoToast(`"${batch.name}" deleted`);
    });

    card.querySelector(".batch-run-btn")?.addEventListener("click", () => runBatch(batch.id));

    list.appendChild(card);
  });
}

// ─── Undo Toast ─────────────────────────────────────────────────────
function showUndoToast(msg) {
  const toast = r("#undo-toast");
  if (!toast) return;
  r("#undo-toast-msg").textContent = msg;
  toast.style.display = "flex";
  if (undoTimeout) clearTimeout(undoTimeout);
  undoTimeout = setTimeout(() => { toast.style.display = "none"; undoData = null; }, 5000);
  r("#btn-undo").onclick = () => {
    if (undoData?.batch) {
      state.batches.splice(undoData.index, 0, undoData.batch);
    } else if (undoData?.batches) {
      state.batches = undoData.batches;
    }
    saveBatches(); loadBatchList();
    toast.style.display = "none";
    undoData = null;
  };
}

// ─── Confirm Modal ──────────────────────────────────────────────────
function showConfirm(title, message, onOk) {
  r("#confirm-title").textContent = title;
  r("#confirm-message").textContent = message;
  r("#confirm-modal").style.display = "flex";
  r("#btn-confirm-ok").onclick = () => { r("#confirm-modal").style.display = "none"; onOk(); };
}

// ─── Naming UI ──────────────────────────────────────────────────────
function updateNamingUI() {
  const naming = state.settings.naming;
  const prefixRow = r("#setting-prefix-row");
  const sepRow = r("#setting-separator-row");
  if (prefixRow) prefixRow.style.display = naming === "prefix" ? "flex" : "none";
  if (sepRow) sepRow.style.display = naming !== "numbered" ? "flex" : "none";
}

// ─── Library ────────────────────────────────────────────────────────
async function handleLibraryUploads(e) {
  const files = Array.from(e.target.files);
  if (files.length === 0) return;
  appendLog(`📤 Uploading ${files.length} images...`, "info");

  for (const file of files) {
    try {
      const base64 = await getBase64(file);
      const thumbnail = await createThumbnail(file);
      const uploadRes = await chrome.runtime.sendMessage({
        type: "UPLOAD_IMAGE", base64Data: base64, fileName: file.name, mimeType: file.type
      });

      if (uploadRes?.ok) {
        const tag = file.name.split(".")[0].replace(/[^a-zA-Z0-9]/g, "").substring(0, 20).toLowerCase();
        state.library.push({
          id: "lib-" + Date.now() + "-" + Math.random().toString(36).substring(2, 6),
          mediaId: uploadRes.mediaId,
          fileName: file.name,
          thumbnail: thumbnail || "",
          uploadedAt: Date.now(),
          mimeType: file.type,
          tag: tag
        });
        saveLibrary(); loadLibraryGrid();
        appendLog(`✅ Uploaded: ${file.name} (@${tag})`, "success");
      } else {
        throw new Error(uploadRes?.error || "Upload failed");
      }
    } catch (err) {
      appendLog(`❌ Upload failed: ${file.name} — ${err.message}`, "error");
    }
  }
}

function autoTagLibrary() {
  let count = 0;
  state.library.forEach(item => {
    if (!item.tag) {
      item.tag = item.fileName.split(".")[0].replace(/[^a-zA-Z0-9]/g, "").substring(0, 20).toLowerCase();
      count++;
    }
  });
  saveLibrary(); loadLibraryGrid();
  appendLog(`🏷️ Auto-tagged ${count} images.`, "info");
}

function loadLibraryGrid() {
  const grid = r("#library-grid");
  if (!grid) return;
  grid.innerHTML = "";
  const footer = r("#library-footer");

  if (state.library.length === 0) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1"><span class="material-symbols-outlined">photo_library</span>Upload images to use as references</div>`;
    r("#library-count").textContent = "0 images";
    if (footer) footer.style.display = "none";
    return;
  }

  r("#library-count").textContent = `${state.library.length} images`;
  if (footer) footer.style.display = "flex";

  state.library.forEach(item => {
    const card = document.createElement("div");
    card.className = "library-item-card";
    card.style.cssText = "position:relative;border:1px solid rgba(255,255,255,0.1);border-radius:8px;padding:4px;background:#1e1f20;display:inline-block;width:calc(33% - 8px);margin:4px;vertical-align:top;";
    card.innerHTML = `
      <img src="${item.thumbnail}" style="width:100%;border-radius:6px;height:60px;object-fit:cover;" />
      <div style="display:flex;align-items:center;gap:4px;margin-top:2px;">
        <input type="text" class="lib-tag-input" value="${item.tag || ""}" placeholder="tag"
          style="flex:1;background:transparent;border:1px solid rgba(255,255,255,0.1);border-radius:4px;color:#c4c7c5;font-size:9px;padding:2px 4px;outline:none;width:100%;" />
      </div>
      <button class="delete-lib-item" style="position:absolute;top:2px;right:2px;background:rgba(0,0,0,0.6);border:none;border-radius:100%;width:16px;height:16px;color:#f28b82;font-size:10px;cursor:pointer;display:flex;align-items:center;justify-content:center;">×</button>`;

    card.querySelector(".lib-tag-input").addEventListener("change", e => {
      item.tag = e.target.value.replace(/[^a-zA-Z0-9]/g, "").substring(0, 20).toLowerCase();
      saveLibrary();
    });

    card.querySelector(".delete-lib-item").addEventListener("click", e => {
      e.stopPropagation();
      state.library = state.library.filter(l => l.id !== item.id);
      saveLibrary(); loadLibraryGrid();
    });

    grid.appendChild(card);
  });
}

// ─── Gallery ────────────────────────────────────────────────────────
function loadGalleryGrid() {
  const container = r("#gallery-groups");
  if (!container) return;
  container.innerHTML = "";
  gallerySelection.clear();
  updateGallerySelectionUI();

  if (state.gallery.length === 0 && (!state.activePrompts || state.activePrompts.length === 0)) {
    container.innerHTML = `<div class="gallery-empty-v2"><span class="material-symbols-outlined">auto_awesome</span>Images will appear here as they generate</div>`;
    return;
  }

  // Show progress header if running
  if (state.progress && state.progress.total > 0) {
    const p = state.progress;
    const hdr = document.createElement("div");
    hdr.style.cssText = "width:100%; padding:10px 12px; margin:4px 6px 10px 6px; background:rgba(168, 199, 250, 0.08); border:1px solid rgba(168,199,250,0.2); color:#a8c7fa; border-radius:10px; font-size:12px;";
    
    const successCount = p.success || 0;
    const failedCount = p.failed || 0;
    const remaining = p.total - p.current;
    
    hdr.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <div style="display:flex;align-items:center;gap:6px;">
          <div class="uploading-spinner" style="width:14px;height:14px;border-width:2px;border-color:rgba(168,199,250,0.3);border-top-color:#a8c7fa;"></div>
          <span style="font-weight:600;">Batch Generating...</span>
        </div>
        <div style="font-weight:bold;font-size:16px;">${p.percentage}%</div>
      </div>
      <div style="width:100%;height:6px;background:rgba(255,255,255,0.08);border-radius:4px;overflow:hidden;margin-bottom:8px;">
        <div style="width:${p.percentage}%;height:100%;background:linear-gradient(90deg,#a8c7fa,#7cacf8);border-radius:4px;transition:width 0.5s ease;"></div>
      </div>
      <div style="display:flex;justify-content:space-between;font-size:11px;opacity:0.8;">
        <span>✅ ${successCount} done</span>
        ${failedCount > 0 ? `<span style="color:#f28b82;">❌ ${failedCount} failed</span>` : ''}
        <span>⏳ ${remaining} remaining</span>
        <span>${p.current} / ${p.total}</span>
      </div>`;
    container.appendChild(hdr);
  }

  // Combine items to sort them top-to-bottom
  const combined = [];
  
  state.gallery.forEach((item, idx) => {
    item._idx = idx; // Preserve original index for selection mapping
    combined.push({ type: 'completed', item: item, promptIndex: item.promptIndex });
  });

  if (state.activePrompts && state.activePrompts.length > 0) {
    state.activePrompts.forEach(ap => {
      // Hide skeleton if we already have completed items for this prompt
      const hasCompleted = state.gallery.some(g => g.promptIndex === ap.promptIndex);
      if (!hasCompleted) {
        combined.push({ type: 'skeleton', item: ap, promptIndex: ap.promptIndex });
      }
    });
  }

  // Sort by promptIndex ascending (Top to bottom)
  combined.sort((a, b) => a.promptIndex - b.promptIndex);

  combined.forEach(entry => {
    if (entry.type === 'skeleton') {
      const ap = entry.item;
      const el = document.createElement("div");
      el.className = "gallery-item-wrapper skeleton-wrapper";
      
      // Color-code border based on status
      const isRunning = ap.status === "running";
      const isPending = ap.status === "pending";
      const isFailed = ap.status === "failed";
      const borderColor = isRunning ? "rgba(168,199,250,0.4)" : isFailed ? "rgba(242,139,130,0.3)" : "rgba(255,255,255,0.1)";
      el.style.cssText = `margin:6px;border:1px solid ${borderColor};border-radius:8px;padding:8px;background:#1e1f20;display:inline-block;width:calc(50% - 12px);vertical-align:top;position:relative;`;

      // Status badge
      let statusColor = "#8e918f";
      let statusText = "\u23f3 Queued";
      let statusBg = "rgba(255,255,255,0.05)";
      if (ap.status === "running") {
        statusColor = "#a8c7fa";
        statusText = ap.pollData ? `\ud83d\udd04 Processing (${ap.pollData.elapsed})` : "\ud83d\udd04 Generating...";
        statusBg = "rgba(168,199,250,0.1)";
      } else if (ap.status === "submitted") {
        statusColor = "#81c995";
        statusText = "\u2705 Done";
        statusBg = "rgba(129,201,149,0.1)";
      } else if (ap.status === "failed") {
        statusColor = "#f28b82";
        statusText = "\u274c Failed";
        statusBg = "rgba(242,139,130,0.1)";
      }

      // Per-item progress bar for video polling
      let progressBarHtml = "";
      if (ap.pollData && ap.status === "running") {
        const pct = Math.min(95, Math.round((ap.pollData.pollNum / ap.pollData.maxPolls) * 100));
        progressBarHtml = `
          <div style="width:100%;height:3px;background:rgba(255,255,255,0.08);border-radius:2px;margin-top:4px;overflow:hidden;">
            <div style="width:${pct}%;height:100%;background:linear-gradient(90deg,#a8c7fa,#7cacf8);border-radius:2px;transition:width 0.5s ease;"></div>
          </div>`;
      }

      el.innerHTML = `
        <div style="width:100%;border-radius:6px;height:80px;background:${statusBg};display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;">
          ${isRunning ? '<div class="uploading-spinner" style="width:22px;height:22px;border-width:2px;"></div>' : 
            isPending ? '<span class="material-symbols-outlined" style="font-size:24px;color:#8e918f;opacity:0.5;">hourglass_empty</span>' :
            isFailed ? '<span class="material-symbols-outlined" style="font-size:24px;color:#f28b82;">error</span>' :
            '<span class="material-symbols-outlined" style="font-size:24px;color:#81c995;">check_circle</span>'}
          <div style="font-size:10px;color:${statusColor};font-weight:600;">${statusText}</div>
        </div>
        ${progressBarHtml}
        <div style="font-size:9px;color:#c4c7c5;margin-top:4px;text-overflow:ellipsis;overflow:hidden;white-space:nowrap;" title="${escapeHtml(ap.prompt || "")}">
          #${ap.promptIndex + 1}: ${escapeHtml((ap.prompt || "").substring(0, 50))}
        </div>`;
      container.appendChild(el);
    } else {
      const item = entry.item;
      const idx = item._idx;
      galleryMap.set(item.mediaId, item);
      const el = document.createElement("div");
      el.className = "gallery-item-wrapper";
      el.dataset.idx = idx;
      el.style.cssText = "margin:6px;border:1px solid rgba(255,255,255,0.1);border-radius:8px;padding:6px;background:#1e1f20;display:inline-block;width:calc(50% - 12px);vertical-align:top;position:relative;cursor:pointer;";

      const media = item.mediaType === "video"
        ? `<video src="${item.fifeUrl}" style="width:100%;border-radius:6px;max-height:100px;object-fit:cover;" muted></video>`
        : `<img src="${item.fifeUrl}" style="width:100%;border-radius:6px;max-height:100px;object-fit:cover;" loading="lazy" />`;

      el.innerHTML = `
        <div class="gallery-checkbox" style="position:absolute;top:10px;left:10px;z-index:2;">
          <input type="checkbox" class="gallery-cb" data-idx="${idx}" style="cursor:pointer;width:16px;height:16px;" />
        </div>
        ${media}
        <div style="font-size:9px;color:#c4c7c5;margin-top:4px;text-overflow:ellipsis;overflow:hidden;white-space:nowrap;" title="${escapeHtml(item.prompt || "")}">
          #${item.promptIndex + 1}: ${escapeHtml((item.prompt || "").substring(0, 50))}
        </div>`;

      el.querySelector(".gallery-cb").addEventListener("change", e => {
        if (e.target.checked) gallerySelection.add(item.mediaId);
        else gallerySelection.delete(item.mediaId);
        updateGallerySelectionUI();
      });

      el.addEventListener("click", e => {
        if (e.target.classList.contains("gallery-cb")) return;
        openPreview(idx);
      });

      container.appendChild(el);
    }
  });
}

function updateGallerySelectionUI() {
  const count = gallerySelection.size;
  const countEl = r("#gallery-selection-count");
  if (countEl) countEl.textContent = `${count} items`;
  const bar = r("#gallery-download-bar");
  if (bar) bar.classList.toggle("hidden", count === 0);
  const dlBtn = r("#btn-download-selected");
  if (dlBtn) dlBtn.disabled = count === 0;
  const countBar = r("#download-bar-count");
  if (countBar) countBar.textContent = count;
}

function handleGallerySelectAll() {
  if (gallerySelection.size === state.gallery.length) {
    gallerySelection.clear();
    o(".gallery-cb").forEach(cb => cb.checked = false);
  } else {
    state.gallery.forEach((_, i) => gallerySelection.add(state.gallery[i].mediaId));
    o(".gallery-cb").forEach(cb => cb.checked = true);
  }
  updateGallerySelectionUI();
}

function downloadSelected() {
  gallerySelection.forEach(mediaId => {
    const item = state.gallery.find(g => g.mediaId === mediaId);
    if (item) {
      chrome.runtime.sendMessage({
        type: "DOWNLOAD_MEDIA",
        media: item,
        quality: item.mediaType === "video" ? state.settings.videoDownloadQuality : state.settings.imageDownloadQuality,
        folder: state.settings.folder
      });
    }
  });
  appendLog(`📥 Downloading ${gallerySelection.size} items...`, "info");
}

// ─── Preview Modal ──────────────────────────────────────────────────
function openPreview(idx) {
  previewIndex = idx;
  renderPreview();
  r("#preview-modal").style.display = "flex";
}

function renderPreview() {
  const item = state.gallery[previewIndex];
  if (!item) return;
  const img = r("#preview-image");
  const vid = r("#preview-video");

  if (item.mediaType === "video") {
    img.style.display = "none";
    vid.style.display = "block";
    vid.src = item.fifeUrl;
  } else {
    vid.style.display = "none";
    img.style.display = "block";
    img.src = item.fifeUrl;
  }

  r("#preview-number").textContent = `#${item.promptIndex + 1}`;
  r("#preview-prompt").textContent = item.prompt || "";
}

function navigatePreview(dir) {
  previewIndex = (previewIndex + dir + state.gallery.length) % state.gallery.length;
  renderPreview();
}

function downloadPreviewItem() {
  const item = state.gallery[previewIndex];
  if (!item) return;
  chrome.runtime.sendMessage({
    type: "DOWNLOAD_MEDIA",
    media: item,
    quality: item.mediaType === "video" ? state.settings.videoDownloadQuality : state.settings.imageDownloadQuality,
    folder: state.settings.folder
  });
}

// ─── Picker Modal ───────────────────────────────────────────────────
function openPicker(mode, callback) {
  pickerMode = mode;
  pickerResolve = callback;
  r("#picker-modal").style.display = "flex";
  renderPickerGrid();
}

function closePicker() {
  r("#picker-modal").style.display = "none";
  pickerResolve = null;
}

function renderPickerGrid() {
  const grid = r("#picker-grid");
  const empty = r("#picker-empty");
  if (!grid) return;

  if (state.library.length === 0) {
    grid.style.display = "none";
    if (empty) empty.style.display = "flex";
    return;
  }

  grid.style.display = "grid";
  if (empty) empty.style.display = "none";
  grid.innerHTML = "";

  state.library.forEach(item => {
    const el = document.createElement("div");
    el.className = "picker-item";
    el.dataset.mediaId = item.mediaId;
    el.style.cssText = "position:relative;border:2px solid transparent;border-radius:8px;cursor:pointer;overflow:hidden;";
    el.innerHTML = `
      <img src="${item.thumbnail}" style="width:100%;height:60px;object-fit:cover;border-radius:6px;" />
      <div style="font-size:8px;color:#9aa0a6;text-align:center;margin-top:2px;">@${item.tag || "—"}</div>`;

    el.addEventListener("click", () => {
      if (pickerMode === "single") {
        o("#picker-grid .picker-item").forEach(i => { i.classList.remove("selected"); i.style.borderColor = "transparent"; });
        el.classList.add("selected");
        el.style.borderColor = "#a8c7fa";
      } else {
        el.classList.toggle("selected");
        el.style.borderColor = el.classList.contains("selected") ? "#a8c7fa" : "transparent";
      }
      const selected = o("#picker-grid .picker-item.selected").length;
      r("#picker-selected-count").textContent = `${selected} selected`;
    });

    grid.appendChild(el);
  });
}

async function handlePickerUpload(e) {
  const files = Array.from(e.target.files);
  for (const file of files) {
    try {
      const base64 = await getBase64(file);
      const thumbnail = await createThumbnail(file);
      const res = await chrome.runtime.sendMessage({
        type: "UPLOAD_IMAGE", base64Data: base64, fileName: file.name, mimeType: file.type
      });
      if (res?.ok) {
        state.library.push({
          id: "lib-" + Date.now() + "-" + Math.random().toString(36).substring(2, 6),
          mediaId: res.mediaId, fileName: file.name, thumbnail: thumbnail || "",
          uploadedAt: Date.now(), mimeType: file.type,
          tag: file.name.split(".")[0].replace(/[^a-zA-Z0-9]/g, "").substring(0, 20).toLowerCase()
        });
      }
    } catch {}
  }
  saveLibrary(); loadLibraryGrid(); renderPickerGrid();
}

// ─── Reference Mapper ───────────────────────────────────────────────
function openMapper(type) {
  mapperType = type;
  r("#reference-mapper-modal").style.display = "flex";

  const titles = {
    "image-ref": "📎 Map References to Prompts",
    "start-frame": "🎬 Map Start Frames to Prompts",
    "end-frame": "🎬 Map End Frames to Prompts",
    "video-ref": "📎 Map Video References to Prompts"
  };
  r("#mapper-modal-title").textContent = titles[type] || titles["image-ref"];
  renderMapperPrompts();
}

function closeMapper() {
  r("#reference-mapper-modal").style.display = "none";
}

function renderMapperPrompts() {
  const list = r("#mapper-prompt-list");
  if (!list) return;
  list.innerHTML = "";

  const text = r("#prompt-input").value.trim();
  const prompts = text.split("\n").map(p => p.trim()).filter(p => p.length > 0);
  let mapped = 0;

  prompts.forEach((prompt, idx) => {
    const refs = state.promptReferenceMap[idx] || [];
    if (refs.length > 0) mapped++;

    const row = document.createElement("div");
    row.className = "mapper-prompt-row";
    row.style.cssText = "display:flex;align-items:center;gap:8px;padding:8px;border-bottom:1px solid rgba(255,255,255,0.06);";

    const refThumbs = refs.map(refId => {
      const lib = state.library.find(l => l.mediaId === refId);
      return lib ? `<img src="${lib.thumbnail}" style="width:24px;height:24px;border-radius:4px;object-fit:cover;" />` : "";
    }).join("");

    row.innerHTML = `
      <span style="color:#5f6368;font-size:11px;min-width:28px;">#${idx + 1}</span>
      <span style="flex:1;font-size:11px;color:#c4c7c5;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(prompt.substring(0, 60))}</span>
      <div style="display:flex;gap:2px;">${refThumbs}</div>
      <button class="mapper-pick-btn btn-flow-icon" data-idx="${idx}" style="min-width:28px;" title="Choose image">
        <span class="material-symbols-outlined" style="font-size:16px">add_photo_alternate</span>
      </button>`;

    row.querySelector(".mapper-pick-btn").addEventListener("click", () => {
      openPicker(mapperType === "image-ref" || mapperType === "video-ref" ? "multi" : "single", ids => {
        state.promptReferenceMap[idx] = ids;
        renderMapperPrompts();
      });
    });

    list.appendChild(row);
  });

  r("#mapper-prompt-count").textContent = `${prompts.length} prompts • ${mapped} mapped`;
}

function saveMapper() {
  saveRefMap();
  closeMapper();
  appendLog(`📎 Reference mapping saved (${Object.keys(state.promptReferenceMap).filter(k => state.promptReferenceMap[k]?.length > 0).length} prompts mapped).`, "success");
}

function clearMapper() {
  state.promptReferenceMap = {};
  saveRefMap();
  renderMapperPrompts();
  appendLog("🧹 Reference mapping cleared.", "info");
}

function autoMap1to1() {
  const prompts = r("#prompt-input").value.trim().split("\n").filter(p => p.trim().length > 0);
  if (state.library.length === 0) {
    appendLog("⚠️ Upload images to library first.", "warn");
    return;
  }
  prompts.forEach((_, idx) => {
    if (idx < state.library.length) {
      state.promptReferenceMap[idx] = [state.library[idx].mediaId];
    }
  });
  renderMapperPrompts();
  appendLog(`🔗 Auto-mapped ${Math.min(prompts.length, state.library.length)} prompts 1:1.`, "info");
}

function autoMapByTag() {
  const prompts = r("#prompt-input").value.trim().split("\n").filter(p => p.trim().length > 0);
  let matched = 0;

  prompts.forEach((prompt, idx) => {
    const tags = prompt.match(/@(\w+)/g);
    if (!tags) return;

    const refs = [];
    tags.forEach(tag => {
      const tagName = tag.substring(1).toLowerCase();
      const lib = state.library.find(l => l.tag === tagName);
      if (lib) refs.push(lib.mediaId);
    });

    if (refs.length > 0) {
      state.promptReferenceMap[idx] = refs;
      matched++;
    }
  });

  renderMapperPrompts();
  const stripRow = r("#mapper-strip-row");
  if (stripRow && matched > 0) stripRow.style.display = "flex";
  appendLog(`🏷️ Auto-tag matched ${matched} prompts.`, "info");
}

function mapSameForAll() {
  openPicker("multi", ids => {
    const prompts = r("#prompt-input").value.trim().split("\n").filter(p => p.trim().length > 0);
    prompts.forEach((_, idx) => { state.promptReferenceMap[idx] = [...ids]; });
    renderMapperPrompts();
    appendLog(`📋 Same ${ids.length} references assigned to all ${prompts.length} prompts.`, "info");
  });
}

function renderSharedReferences(type) {
  const list = r(type === "img" ? "#img-reference-list" : "#reference-list");
  if (!list) return;
  const ids = type === "img" ? state.imageReferenceMediaIds : state.referenceMediaIds;
  list.innerHTML = ids.map(id => {
    const lib = state.library.find(l => l.mediaId === id);
    return lib ? `<img src="${lib.thumbnail}" style="width:32px;height:32px;border-radius:6px;object-fit:cover;" title="@${lib.tag}" />` : "";
  }).join(" ");
}

function renderFramePreview(type) {
  const id = type === "start" ? state.startFrameMediaId : state.endFrameMediaId;
  const preview = r(type === "start" ? "#start-frame-preview" : "#end-frame-preview");
  if (!preview || !id) return;
  const lib = state.library.find(l => l.mediaId === id);
  if (lib) {
    preview.innerHTML = `<img src="${lib.thumbnail}" style="width:100%;height:80px;object-fit:cover;border-radius:6px;" />`;
  }
}

// ─── Video Mode UI ──────────────────────────────────────────────────
function updateVideoModeUI() {
  const mode = state.settings.videoMode;
  const sf = r("#start-frame-section");
  const ef = r("#end-frame-section");
  const ref = r("#reference-section");

  if (sf) sf.style.display = (mode === "start_frame" || mode === "start_end_frame") ? "block" : "none";
  if (ef) ef.style.display = mode === "start_end_frame" ? "block" : "none";
  if (ref) ref.style.display = mode === "reference" ? "block" : "none";

  // Single prompt toggle for start_frame mode
  const sptw = r("#single-prompt-toggle-wrapper");
  if (sptw) sptw.style.display = (mode === "start_frame" || mode === "start_end_frame") ? "flex" : "none";
}

// ─── Onboarding Tour ────────────────────────────────────────────────
function showOnboarding() {
  const container = r("#onboarding-container");
  if (!container) return;

  const steps = [
    { title: "Welcome to FlowPilot! ⚡", text: "Generate images and videos in bulk using Google Flow — completely free and unlimited.", icon: "rocket_launch" },
    { title: "1. Connect to Flow", text: "Open Google Flow (labs.google/fx/tools/flow) and create or open a project. FlowPilot connects automatically.", icon: "link" },
    { title: "2. Enter Prompts", text: "Type one prompt per line. You can also import from a .txt file.", icon: "edit_note" },
    { title: "3. Configure Settings", text: "Choose model, aspect ratio, images per prompt, speed mode, and download quality.", icon: "tune" },
    { title: "4. Start Generating!", text: "Click the arrow button to start. FlowPilot runs prompts concurrently for maximum speed.", icon: "play_arrow" },
    { title: "5. Queue & Auto-Chain", text: "Add batches to the queue and they'll run one after another automatically.", icon: "queue" }
  ];

  let currentStep = 0;

  function renderStep() {
    const step = steps[currentStep];
    container.innerHTML = `
      <div style="position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.85);z-index:9999;display:flex;align-items:center;justify-content:center;padding:20px;">
        <div style="background:#1e1f20;border:1px solid rgba(168,199,250,0.2);border-radius:16px;padding:28px;max-width:320px;text-align:center;">
          <span class="material-symbols-outlined" style="font-size:48px;color:#a8c7fa;margin-bottom:12px;display:block;">${step.icon}</span>
          <h3 style="font-size:16px;color:#e3e3e3;margin-bottom:8px;">${step.title}</h3>
          <p style="font-size:13px;color:#9aa0a6;line-height:1.6;margin-bottom:20px;">${step.text}</p>
          <div style="display:flex;gap:8px;justify-content:center;margin-bottom:12px;">
            ${steps.map((_, i) => `<div style="width:8px;height:8px;border-radius:50%;background:${i === currentStep ? "#a8c7fa" : "rgba(255,255,255,0.15)"};"></div>`).join("")}
          </div>
          <div style="display:flex;gap:8px;justify-content:center;">
            <button id="ob-skip" class="btn-flow-secondary" style="padding:8px 16px;font-size:12px;">Skip</button>
            <button id="ob-next" class="btn-flow-primary" style="padding:8px 20px;font-size:12px;">
              ${currentStep === steps.length - 1 ? "Get Started" : "Next"}
            </button>
          </div>
        </div>
      </div>`;

    r("#ob-skip").addEventListener("click", finishOnboarding);
    r("#ob-next").addEventListener("click", () => {
      if (currentStep < steps.length - 1) { currentStep++; renderStep(); }
      else finishOnboarding();
    });
  }

  function finishOnboarding() {
    container.innerHTML = "";
    chrome.storage.local.set({ flowpilotOnboardingDone: true });
  }

  renderStep();
}

// ─── Connection UI ──────────────────────────────────────────────────
function updateConnectionUI(connState) {
  const badge = r("#status-badge");
  const tabIcon = r("#sc-tab");
  const projectIcon = r("#sc-project");
  const errorMsg = r("#status-error-msg");
  
  const notOnFlowScreen = r("#not-on-flow-screen");
  const mainApp = r("#main-app");

  // Navigate to flow button listener
  const btnNavigateFlow = r("#btn-navigate-flow");
  if (btnNavigateFlow && !btnNavigateFlow.hasAttribute("data-bound")) {
    btnNavigateFlow.setAttribute("data-bound", "true");
    btnNavigateFlow.addEventListener("click", () => {
      chrome.runtime.sendMessage({ type: "NAVIGATE_TO_FLOW" });
    });
  }

  // Force not-on-flow screen if the user is looking at a different tab
  if (connState.isActiveTabFlow === false) {
    if (notOnFlowScreen) notOnFlowScreen.style.display = "block";
    if (mainApp) mainApp.style.display = "none";
  } else {
    // Only show main app if they are looking at the Flow tab
    if (notOnFlowScreen) notOnFlowScreen.style.display = "none";
    if (mainApp) mainApp.style.display = "block";
  }

  if (connState.status === "disconnected") {
    badge.textContent = "Disconnected";
    badge.className = "badge badge-disconnected";
    tabIcon.textContent = "cancel";
    tabIcon.className = "material-symbols-outlined status-check-icon fail";
    projectIcon.textContent = "cancel";
    projectIcon.className = "material-symbols-outlined status-check-icon fail";
    errorMsg.textContent = connState.lastError || "Open Google Flow.";
    errorMsg.style.display = "block";
  } else {
    if (connState.status === "connected") {
      badge.textContent = "Connected";
      badge.className = "badge badge-connected";
      tabIcon.textContent = "check_circle";
      tabIcon.className = "material-symbols-outlined status-check-icon ok";
      projectIcon.textContent = "check_circle";
      projectIcon.className = "material-symbols-outlined status-check-icon ok";
      errorMsg.style.display = "none";
    } else if (connState.status === "connecting") {
      badge.textContent = "Connecting...";
      badge.className = "badge badge-connecting";
      tabIcon.textContent = connState.flowTabId ? "check_circle" : "cancel";
      tabIcon.className = connState.flowTabId ? "material-symbols-outlined status-check-icon ok" : "material-symbols-outlined status-check-icon fail";
      projectIcon.textContent = "cancel";
      projectIcon.className = "material-symbols-outlined status-check-icon fail";
      errorMsg.textContent = connState.lastError || "Open a project in Flow.";
      errorMsg.style.display = "block";
    }
  }
}

// ─── View Updates ───────────────────────────────────────────────────
function updateTabViews() {
  r("#image-settings").style.display = state.mode === "image" ? "block" : "none";
  r("#video-settings").style.display = state.mode === "video" ? "block" : "none";
  if (state.mode === "video") updateVideoModeUI();
}

function updatePromptCount() {
  const text = r("#prompt-input").value.trim();
  const prompts = text.split("\n").filter(p => p.trim().length > 0);
  const el = r("#prompt-count");
  if (el) el.textContent = `${prompts.length} prompts`;
  const el2 = r("#prompt-count-locked");
  if (el2) el2.textContent = `${prompts.length} prompts`;
}

// ─── Message Listener ───────────────────────────────────────────────
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "LOG") {
    appendLog(message.message, message.logType);
  }
  if (message.type === "PROGRESS_UPDATE") {
    // Update control area progress bar
    const fill = r("#progress-fill");
    const label = r("#progress-text");
    if (fill) fill.style.width = `${message.percentage}%`;
    if (label) label.textContent = `${message.current} / ${message.total}`;
    // Save progress and update gallery UI to show the dynamic banner
    state.progress = { percentage: message.percentage, current: message.current, total: message.total, success: message.success, failed: message.failed };
    loadGalleryGrid();
  }
  if (message.type === "PROMPT_STATUS") {
    if (state.activePrompts && state.activePrompts[message.promptIndex]) {
      state.activePrompts[message.promptIndex].status = message.status;
      loadGalleryGrid();
    }
  }
  if (message.type === "PROMPT_POLL_UPDATE") {
    if (state.activePrompts && state.activePrompts[message.promptIndex]) {
      state.activePrompts[message.promptIndex].pollData = {
        pollStatus: message.pollStatus,
        elapsed: message.elapsed,
        pollNum: message.pollNum,
        maxPolls: message.maxPolls
      };
      // Throttle UI updates: only re-render every 3rd poll or on significant events
      if (message.pollNum % 3 === 0 || message.pollStatus === "completed") {
        loadGalleryGrid();
      }
    }
  }
  if (message.type === "PREVIEW_READY") {
    state.gallery.push(message);
    galleryMap.set(message.mediaId, message);
    loadGalleryGrid();
    saveGallery();
  }
  if (message.type === "DOWNLOAD_PROGRESS") {
    state.stats.downloaded += message.downloaded || 0;
  }
  if (message.type === "BATCH_GENERATION_DONE") {
    const logType = message.success > 0 ? "success" : "error";
    appendLog(`🏁 Batch Complete — ✅ ${message.success} succeeded, ❌ ${message.failed} failed out of ${message.total} total.`, logType);

    r("#btn-start").disabled = false;
    r("#stop-section").style.display = "none";
    r("#progress-section").style.display = "none";
    r("#btn-stop").disabled = true;

    // Update active batch status
    if (state.activeBatchId) {
      const batch = state.batches.find(b => b.id === state.activeBatchId);
      if (batch) {
        batch.success = message.success;
        batch.failed = message.failed;
      }
    }

    // Clear active UI elements
    state.activePrompts = [];
    state.progress = null;
    loadGalleryGrid();
    
    // Auto-chain to next batch
    autoChainNext();
  }
  if (message.type === "QUOTA_EXHAUSTED") {
    appendLog("⛔ Daily quota exhausted by Google. Try again later.", "error");
  }
});
