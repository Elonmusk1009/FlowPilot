// background.js - FlowPilot Core Engine v2.0
// Full rewrite matching FlowPilot's mx-a3f8b2c1.js step-by-step

// ─── Constants ──────────────────────────────────────────────────────
const RECAPTCHA_SITE_KEY = "6LdsFiUsAAAAAIjVDZcuLhaHiDn5nnHVXVRQGeMV";
const API_BASE = "https://aisandbox-pa.googleapis.com/v1";
const MEDIA_URL_BASE = "https://labs.google/fx/api/trpc/media.getMediaUrlRedirect";
const TOKEN_CACHE_TTL = 300000; // 5 minutes

// Speed configs (exact FlowPilot values)
const SPEED = {
  fast:     { concurrent: 3, stagger: 100 },
  balanced: { concurrent: 2, stagger: 2000 },
  slow:     { concurrent: 1, stagger: 3000 }
};

// Video endpoint map
const VIDEO_ACTIONS = {
  text:            "batchAsyncGenerateVideoText",
  start_frame:     "batchAsyncGenerateVideoStartImage",
  start_end_frame: "batchAsyncGenerateVideoStartAndEndImage",
  reference:       "batchAsyncGenerateVideoReferenceImages"
};

// ─── State ──────────────────────────────────────────────────────────
let activeTabId = null;
let accessToken = null;
let projectId = null;
let tokenCacheTime = 0;

let isRunning = false;
let stopRequested = false;

// Concurrency control
let consecutiveFailures = 0;
const MAX_CONSECUTIVE_FAIL = 15;
let currentExtraDelay = 0;
let rateLimitedAt = 0;

// reCAPTCHA recovery
let recoveryAttempts = 0;
let recoveryPromise = null;
const MAX_RECOVERY = 3;

// ─── Helpers ────────────────────────────────────────────────────────
const wait = ms => new Promise(r => setTimeout(r, ms));

function uuid() {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === "x" ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

function mediaUrl(mediaId) {
  return `${MEDIA_URL_BASE}?name=${mediaId}`;
}

// ─── Broadcasting ───────────────────────────────────────────────────
function broadcast(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

function log(message, logType = "info") {
  broadcast({ type: "LOG", message, logType });
}

function updatePromptStatus(promptIndex, status) {
  broadcast({ type: "PROMPT_STATUS", promptIndex, status });
}

// ─── Side Panel Setup ───────────────────────────────────────────────
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (tab.url && tab.url.includes("labs.google/fx/tools/flow")) {
    await chrome.sidePanel.setOptions({
      tabId, path: "sidepanel.html", enabled: true
    }).catch(() => {});
  }
});

// ─── Message Router ─────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg.type) {
    case "NAVIGATE_TO_FLOW":
      chrome.tabs.create({ url: "https://labs.google/fx/tools/flow" });
      sendResponse({ success: true });
      return true;
    case "CHECK_CONNECTION":
      checkConnection(msg.deep)
        .then(state => sendResponse({ state }))
        .catch(e => sendResponse({ state: { status: "disconnected", lastError: e.message } }));
      return true;

    case "START_BATCH":
      startBatch(msg.payload);
      sendResponse({ ok: true });
      return true;

    case "STOP_BATCH":
      stopRequested = true;
      isRunning = false;
      log("⏹️ Batch stopped by user.", "warn");
      sendResponse({ ok: true });
      return true;

    case "UPLOAD_IMAGE":
      uploadImage(msg.base64Data, msg.fileName, msg.mimeType)
        .then(mediaId => sendResponse({ ok: true, mediaId }))
        .catch(e => { log(`📤 Upload failed: ${e.message}`, "error"); sendResponse({ ok: false, error: e.message }); });
      return true;

    case "DOWNLOAD_MEDIA":
      // Build settings object from message — gallery/preview downloads send folder separately
      const dlSettings = typeof msg.settings === "object" ? msg.settings : {
        folder: msg.folder || "flowpilot",
        naming: msg.naming || "numbered",
        startNumber: msg.startNumber || 1,
        namingPrefix: msg.namingPrefix || "img",
        namingSeparator: msg.namingSeparator !== undefined ? msg.namingSeparator : "-"
      };
      downloadMedia(msg.media, msg.quality, dlSettings)
        .then(() => sendResponse({ ok: true }))
        .catch(e => sendResponse({ ok: false, error: e.message }));
      return true;

    case "FLOW_AUTO_INTERCEPT":
      // Received from content script bridge — intercepted fetch responses
      handleInterceptedResponse(msg);
      return false;
  }
});

// ─── Connection Management ──────────────────────────────────────────
async function checkConnection(deep = false) {
  const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const isActiveTabFlow = activeTabs.length > 0 && activeTabs[0].url && activeTabs[0].url.includes("labs.google/fx");

  const tabs = await chrome.tabs.query({ url: "https://labs.google/fx/*" });
  const flowTab = tabs.find(t => t.url && t.url.includes("tools/flow"));

  if (!flowTab) {
    activeTabId = null;
    projectId = null;
    accessToken = null;
    return { status: "disconnected", lastError: "Open Google Flow to get started.", isActiveTabFlow };
  }

  activeTabId = flowTab.id;
  // Use a looser regex to match project IDs in case Google changed their format
  const m = flowTab.url.match(/project\/([^\/\?#]+)/);
  if (!m) {
    projectId = null;
    return { status: "connecting", flowTabId: activeTabId, lastError: "Open or create a project in Flow. URL: " + flowTab.url.split('?')[0], isActiveTabFlow };
  }
  projectId = m[1];

  let debugError = "";
  const now = Date.now();
  if (deep || !accessToken || (now - tokenCacheTime > TOKEN_CACHE_TTL)) {
    try {
      const result = await chrome.scripting.executeScript({
        target: { tabId: activeTabId },
        world: "MAIN",
        func: async () => {
          try {
            const r = await fetch("/fx/api/auth/session", { credentials: "include" });
            const text = await r.text();
            try {
              const d = JSON.parse(text);
              if (d.access_token) return { token: d.access_token };
              return { error: "No access_token found. Payload: " + text.substring(0, 50) };
            } catch (e) {
              return { error: "Not JSON. Response: " + text.substring(0, 50) };
            }
          } catch (e) {
            return { error: "Fetch failed: " + e.message };
          }
        }
      });
      
      const resData = result[0]?.result;
      if (resData && resData.token) {
        accessToken = resData.token;
        tokenCacheTime = now;
      } else {
        accessToken = null;
        debugError = resData ? resData.error : "Unknown script error";
      }
    } catch (e) {
      accessToken = null;
      debugError = "Script injection failed: " + e.message;
    }
  }

  if (!accessToken) {
    return { status: "connecting", flowTabId: activeTabId, lastError: "Session expired: " + debugError, isActiveTabFlow };
  }

  return { status: "connected", flowTabId: activeTabId, hasProject: true, lastError: null, isActiveTabFlow };
}

// ─── reCAPTCHA Token ────────────────────────────────────────────────
async function getRecaptchaToken(action = "IMAGE_GENERATION") {
  const result = await chrome.scripting.executeScript({
    target: { tabId: activeTabId },
    world: "MAIN",
    func: async (key, act) => {
      if (typeof grecaptcha !== "undefined" && grecaptcha.enterprise) {
        return await grecaptcha.enterprise.execute(key, { action: act });
      }
      return null;
    },
    args: [RECAPTCHA_SITE_KEY, action]
  });
  return result[0]?.result;
}

// ─── reCAPTCHA Recovery (Multi-level, matches FlowPilot) ────────────
async function recoverRecaptcha() {
  // Deduplicate: if recovery already in progress, wait for it
  if (recoveryPromise) return recoveryPromise;

  recoveryPromise = (async () => {
    try {
      if (recoveryAttempts >= MAX_RECOVERY) {
        log("⛔ Max reCAPTCHA recovery attempts reached. Refresh Flow tab manually.", "error");
        return false;
      }

      // ── Level 1: Reload the Flow tab ──
      recoveryAttempts++;
      log(`🔄 reCAPTCHA recovery #${recoveryAttempts}: Reloading Flow tab...`, "warn");

      const tabs = await chrome.tabs.query({ url: "https://labs.google/fx/*" });
      const flowTab = tabs.find(t => t.url && t.url.includes("tools/flow"));
      if (!flowTab) return false;

      // Reload with cache-bust
      const url = new URL(flowTab.url);
      url.searchParams.set("t", Date.now().toString());
      await chrome.tabs.update(flowTab.id, { url: url.toString() });

      // Wait for page load complete
      await new Promise(resolve => {
        const onUpdate = (tabId, info) => {
          if (tabId === flowTab.id && info.status === "complete") {
            chrome.tabs.onUpdated.removeListener(onUpdate);
            resolve();
          }
        };
        chrome.tabs.onUpdated.addListener(onUpdate);
        setTimeout(() => { chrome.tabs.onUpdated.removeListener(onUpdate); resolve(); }, 15000);
      });

      await wait(3000);
      await checkConnection(true);

      // Test reCAPTCHA
      const token1 = await getRecaptchaToken("IMAGE_GENERATION");
      if (token1) {
        log("✅ reCAPTCHA recovery successful after tab reload!", "success");
        recoveryAttempts = 0;
        return true;
      }

      // ── Level 2: Create new project ──
      if (recoveryAttempts < MAX_RECOVERY) {
        recoveryAttempts++;
        log("🔄 Creating new project for reCAPTCHA recovery...", "warn");

        const newProjResult = await chrome.scripting.executeScript({
          target: { tabId: activeTabId },
          world: "MAIN",
          func: async (token) => {
            try {
              let recaptcha = "PLACEHOLDER";
              try {
                if (typeof grecaptcha !== "undefined" && grecaptcha.enterprise) {
                  recaptcha = await grecaptcha.enterprise.execute(
                    "6LdsFiUsAAAAAIjVDZcuLhaHiDn5nnHVXVRQGeMV",
                    { action: "IMAGE_GENERATION" }
                  );
                }
              } catch {}
              const res = await fetch("/fx/api/trpc/project.createProject", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token },
                body: JSON.stringify({
                  json: { tool: "FLOW", recaptchaToken: recaptcha, recaptchaAction: "IMAGE_GENERATION" }
                })
              });
              const data = await res.json();
              return data?.result?.data?.json?.projectId || null;
            } catch { return null; }
          },
          args: [accessToken]
        });

        const newProjId = newProjResult[0]?.result;
        if (newProjId) {
          await chrome.tabs.update(flowTab.id, {
            url: `https://labs.google/fx/tools/flow/project/${newProjId}`
          });
          await wait(5000);
          await checkConnection(true);

          const token2 = await getRecaptchaToken("IMAGE_GENERATION");
          if (token2) {
            log("✅ reCAPTCHA recovery via new project successful!", "success");
            recoveryAttempts = 0;
            return true;
          }
        }
      }

      return false;
    } finally {
      recoveryPromise = null;
    }
  })();

  return recoveryPromise;
}

// ─── API Call in Page Context (bypass CORS) ─────────────────────────
async function fetchFlowAPI(url, payload) {
  const result = await chrome.scripting.executeScript({
    target: { tabId: activeTabId },
    world: "MAIN",
    func: async (apiUrl, body, token) => {
      try {
        const res = await fetch(apiUrl, {
          method: "POST",
          headers: {
            "Content-Type": "text/plain;charset=UTF-8",
            "Authorization": "Bearer " + token
          },
          body: JSON.stringify(body)
        });
        const text = await res.text();
        if (!res.ok) return { error: `HTTP ${res.status}: ${text.substring(0, 500)}`, status: res.status };
        try {
          return { success: true, data: JSON.parse(text), status: res.status };
        } catch {
          return { success: true, data: text, status: res.status };
        }
      } catch (e) {
        return { error: e.message, status: 0 };
      }
    },
    args: [url, payload, accessToken]
  });
  return result[0]?.result;
}

// ─── Error Classification (matches FlowPilot) ──────────────────────
function classifyError(errorMsg, status) {
  const msg = (errorMsg || "").toLowerCase();
  if (msg.includes("captcha") || msg.includes("recaptcha") || msg.includes("bot") || msg.includes("unusual")) return "recaptcha_blocked";
  if (msg.includes("daily_quota") || msg.includes("resource_exhausted") || msg.includes("quota")) return "daily_quota";
  if (status === 401 || msg.includes("session expired") || msg.includes("unauthenticated")) return "auth_expired";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server_error";
  if (status === 403) return "access_denied";
  if (status === 400) return "bad_request";
  if (msg.includes("timeout")) return "timeout";
  if (msg.includes("network") || msg.includes("failed to fetch")) return "network_error";
  return "unknown";
}

// ─── Retry with Exponential Backoff (matches FlowPilot) ───────────────────
async function executeWithRetry(fn, maxRetries = 3) {
  let lastError;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (stopRequested) throw new Error("Stopped by user.");

    // WAIT FOR RECOVERY IF IT IS HAPPENING BEFORE ATTEMPTING!
    if (recoveryPromise) {
      // Don't log if we are the ones who initiated it (attempt > 0 usually)
      if (attempt === 0) log("⏳ Pausing execution while reCAPTCHA recovers...", "warn");
      await recoveryPromise;
    }

    try {
      return await fn();
    } catch (e) {
      lastError = e;
      const status = e.status || 0;
      const errType = classifyError(e.message, status);

      // Never retry quota errors
      if (errType === "daily_quota") {
        log("⛔ Daily quota reached! Generation stopped.", "error");
        stopRequested = true;
        throw e;
      }

      // reCAPTCHA blocked -> attempt recovery
      if (errType === "recaptcha_blocked") {
        log("⚠️ reCAPTCHA blocked. Attempting recovery...", "warn");
        const recovered = await recoverRecaptcha();
        if (recovered) {
          await wait(2000);
          continue;
        }
        throw e;
      }

      // Auth expired -> refresh token
      if (errType === "auth_expired") {
        log("⚠️ Token expired. Refreshing...", "warn");
        await checkConnection(true);
        if (accessToken) continue;
        throw e;
      }

      // Retryable errors: 429, 5xx, 403, network errors
      if (attempt < maxRetries && (errType === "rate_limited" || errType === "server_error" || errType === "access_denied" || errType === "network_error" || errType === "timeout" || errType === "unknown")) {
        // Exponential backoff: 5000 * 2.5^attempt + random(0-2000)
        const backoff = Math.round(5000 * Math.pow(2.5, attempt) + Math.random() * 2000);
        log(`⏳ Retry ${attempt + 1}/${maxRetries} in ${Math.round(backoff / 1000)}s (${errType})...`, "warn");

        if (errType === "rate_limited") {
          currentExtraDelay = Math.min((currentExtraDelay || 5000) * 2, 30000);
          rateLimitedAt = Date.now();
        }

        await wait(backoff);
        await checkConnection(true);
        continue;
      }

      throw e;
    }
  }
  throw lastError;
}

// ─── Concurrency Engine (matches FlowPilot's batch throttle) ────────
async function runConcurrent(tasks, maxConcurrent, staggerMs) {
  let active = 0;
  let taskIdx = 0;
  let doneCount = 0;
  let currentMax = maxConcurrent;

  return new Promise(resolve => {
    async function launchTask() {
      if (stopRequested || taskIdx >= tasks.length) {
        if (active === 0 && (doneCount >= tasks.length || stopRequested)) resolve();
        return;
      }

      const myIdx = taskIdx++;
      active++;

      try {
        await tasks[myIdx]();
        consecutiveFailures = 0;

        // After 2 min without rate limit, restore concurrency
        if (rateLimitedAt && Date.now() - rateLimitedAt > 120000) {
          currentMax = maxConcurrent;
          currentExtraDelay = 0;
          rateLimitedAt = 0;
        }
      } catch (e) {
        const errType = classifyError(e.message, e.status || 0);
        consecutiveFailures++;

        if (errType === "daily_quota") {
          stopRequested = true;
        } else if (errType === "rate_limited") {
          currentMax = 1;
        }

        if (consecutiveFailures >= MAX_CONSECUTIVE_FAIL) {
          log(`⛔ ${MAX_CONSECUTIVE_FAIL} consecutive failures. Stopping batch.`, "error");
          stopRequested = true;
        }
      }

      active--;
      doneCount++;

      // Extra delay if rate limited
      if (currentExtraDelay > 0) await wait(currentExtraDelay);

      if (doneCount >= tasks.length || stopRequested) {
        if (active === 0) resolve();
      } else {
        launchTask();
      }
    }

    // Launch initial batch with stagger
    const initialBatch = Math.min(maxConcurrent, tasks.length);
    for (let i = 0; i < initialBatch; i++) {
      setTimeout(() => launchTask(), i * staggerMs);
    }

    if (tasks.length === 0) resolve();
  });
}

// ─── Upload Image ───────────────────────────────────────────────────
async function uploadImage(base64Data, fileName, mimeType) {
  await checkConnection(true);
  if (!accessToken || !projectId) throw new Error("Not connected. Open Flow project.");

  return executeWithRetry(async () => {
    const res = await fetchFlowAPI(`${API_BASE}/flow/uploadImage`, {
      clientContext: { projectId, tool: "PINHOLE" },
      fileName,
      imageBytes: base64Data,
      isHidden: false,
      isUserUploaded: true,
      mimeType
    });
    if (!res || res.error) throw Object.assign(new Error(res?.error || "Upload failed"), { status: res?.status || 0 });
    return res.data?.media?.name;
  });
}

// ─── Image Upscale ──────────────────────────────────────────────────
async function upscaleImage(mediaId, quality) {
  const resolution = quality === "4k" ? "UPSAMPLE_IMAGE_RESOLUTION_4K" : "UPSAMPLE_IMAGE_RESOLUTION_2K";
  const tier = quality === "4k" ? "PAYGATE_TIER_TWO" : "PAYGATE_TIER_NOT_PAID";

  const recaptchaToken = await getRecaptchaToken("IMAGE_GENERATION");

  const res = await fetchFlowAPI(`${API_BASE}/flow/upsampleImage`, {
    mediaId,
    targetResolution: resolution,
    clientContext: {
      projectId, tool: "PINHOLE",
      recaptchaContext: { applicationType: "RECAPTCHA_APPLICATION_TYPE_WEB", token: recaptchaToken },
      sessionId: ";" + Date.now() + Math.random(),
      userPaygateTier: tier
    }
  });

  if (!res || res.error) throw new Error(res?.error || "Upscale failed");

  if (res.data?.encodedImage) {
    const blobResult = await chrome.scripting.executeScript({
      target: { tabId: activeTabId },
      world: "MAIN",
      func: (b64) => {
        const bin = atob(b64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        return URL.createObjectURL(new Blob([arr], { type: "image/png" }));
      },
      args: [res.data.encodedImage]
    });
    return blobResult[0]?.result;
  }
  throw new Error("No upscaled image data returned.");
}

// ─── Video Status Polling (matches FlowPilot exactly) ───────────────
async function pollVideoStatus(mediaId, promptIndex, maxPolls = 180) {
  let consecutivePollFails = 0;
  const pollStartTime = Date.now();

  for (let i = 0; i < maxPolls; i++) {
    if (stopRequested) return null;

    try {
      const authToken = accessToken;
      if (!authToken) {
        consecutivePollFails++;
        if (consecutivePollFails >= 5) throw new Error("Polling failed — lost auth token after 5 consecutive failures");
        await wait(5000);
        continue;
      }

      // FlowPilot polls using media:[{name, projectId}] — NOT requests:[{workflowId}]
      const pollResult = await chrome.scripting.executeScript({
        target: { tabId: activeTabId },
        world: "MAIN",
        func: async (mId, projId, token) => {
          try {
            const r = await fetch("https://aisandbox-pa.googleapis.com/v1/video:batchCheckAsyncVideoGenerationStatus", {
              method: "POST",
              headers: {
                "Content-Type": "text/plain;charset=UTF-8",
                "Authorization": "Bearer " + token
              },
              body: JSON.stringify({ media: [{ name: mId, projectId: projId }] })
            });
            if (!r.ok) {
              const errText = await r.text();
              return { error: "HTTP " + r.status, errText: errText.substring(0, 300) };
            }
            return { success: true, data: await r.json() };
          } catch (e) {
            return { error: e.message };
          }
        },
        args: [mediaId, projectId, authToken]
      });

      const pollRes = pollResult?.[0]?.result;

      if (!pollRes || pollRes.error) {
        consecutivePollFails++;
        const errMsg = pollRes?.error || "Script execution failed";
        if (errMsg.includes("429")) {
          await wait(15000);
        }
        if (consecutivePollFails >= 5) throw new Error(`Polling failed after 5 consecutive errors: ${errMsg}`);
        await wait(5000);
        continue;
      }

      consecutivePollFails = 0;
      const media = pollRes.data?.media?.[0];
      const status = media?.mediaMetadata?.mediaStatus?.mediaGenerationStatus;

      // Debug log every 6th poll + broadcast per-prompt progress
      const elapsedSec = Math.round((Date.now() - pollStartTime) / 1000);
      const elapsedMin = Math.floor(elapsedSec / 60);
      const elapsedSecRem = elapsedSec % 60;
      const elapsedStr = elapsedMin > 0 ? `${elapsedMin}m ${elapsedSecRem}s` : `${elapsedSec}s`;

      broadcast({
        type: "PROMPT_POLL_UPDATE",
        promptIndex,
        pollStatus: status || "processing",
        elapsed: elapsedStr,
        pollNum: i,
        maxPolls
      });

      if (i > 0 && i % 6 === 0) {
        log(`⏳ Video still processing... (${Math.round(i * 5 / 60)}min elapsed) [status: ${status || "unknown"}]`, "info");
      }

      if (status === "MEDIA_GENERATION_STATUS_COMPLETED" ||
          status === "MEDIA_GENERATION_STATUS_COMPLETE" ||
          status === "MEDIA_GENERATION_STATUS_SUCCESSFUL") {
        return media;
      }

      if (status === "MEDIA_GENERATION_STATUS_FAILED") {
        const reason = media?.mediaMetadata?.mediaStatus?.failureReason ||
                       media?.mediaMetadata?.mediaStatus?.errorMessage || "unknown";
        throw new Error(`Google rejected video: ${reason}`);
      }
    } catch (e) {
      if (e.message.includes("Google rejected") || e.message.includes("Polling failed")) throw e;
      consecutivePollFails++;
      if (consecutivePollFails >= 5) throw new Error(`Polling crashed after 5 consecutive errors: ${e.message}`);
    }

    await wait(5000);
  }

  throw new Error("Video generation timed out after 15 minutes.");
}

// ─── Video Upscale ──────────────────────────────────────────────────
async function upscaleVideo(mediaId, workflowId, quality, aspectRatio) {
  const is4K = quality === "4k";
  const resolution = is4K ? "VIDEO_RESOLUTION_4K" : "VIDEO_RESOLUTION_1080P";
  const modelKey = is4K ? "veo_3_1_upsampler_4k" : "veo_3_1_upsampler_1080p";
  const tier = is4K ? "PAYGATE_TIER_TWO" : "PAYGATE_TIER_NOT_PAID";
  const batchId = uuid();

  const recaptchaToken = await getRecaptchaToken("VIDEO_GENERATION");

  const res = await fetchFlowAPI(`${API_BASE}/video:batchAsyncGenerateVideoUpsampleVideo`, {
    mediaGenerationContext: { batchId },
    clientContext: {
      projectId, tool: "PINHOLE",
      userPaygateTier: tier,
      sessionId: ";" + Date.now() + Math.random(),
      recaptchaContext: { applicationType: "RECAPTCHA_APPLICATION_TYPE_WEB", token: recaptchaToken }
    },
    requests: [{
      resolution,
      aspectRatio: aspectRatio === "portrait" ? "VIDEO_ASPECT_RATIO_PORTRAIT" : "VIDEO_ASPECT_RATIO_LANDSCAPE",
      seed: Math.floor(300000 * Math.random()),
      videoModelKey: modelKey,
      metadata: { workflowId },
      videoInput: { mediaId }
    }],
    useV2ModelConfig: true
  });

  if (!res || res.error) throw new Error(res?.error || "Video upscale request failed");

  const upWfId = res.data?.workflows?.[0]?.id || res.data?.workflows?.[0]?.metadata?.workflowId;
  if (!upWfId) throw new Error("No upscale workflow ID returned.");

  const completed = await pollVideoStatus(upWfId);
  if (!completed) throw new Error("Video upscale timed out.");

  return mediaUrl(completed.name || completed.mediaId);
}

// ─── Download Filename Enforcer ─────────────────────────────────────
// Chrome overrides the filename parameter on redirect URLs (fifeUrls).
// We must use onDeterminingFilename to force the subfolder and filename.
const downloadMap = new Map();

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  const customFilename = downloadMap.get(item.id);
  if (customFilename) {
    suggest({ filename: customFilename, conflictAction: "uniquify" });
    downloadMap.delete(item.id); // Clean up
  } else {
    suggest({ filename: item.filename || "download", conflictAction: "uniquify" });
  }
});

// ─── Download Media ─────────────────────────────────────────────────
async function downloadMedia(media, quality, settings) {
  // Sanitize folder name exactly like FlowPilot
  let folder = (settings.folder || "flowpilot").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .substring(0, 40) || "flowpilot";
  
  let downloadUrl = media.fifeUrl;

  try {
    if (media.type === "image" && (quality === "2k" || quality === "4k")) {
      log(`🔍 Upscaling image to ${quality.toUpperCase()}...`, "info");
      downloadUrl = await upscaleImage(media.mediaId, quality);
    } else if (media.type === "video" && (quality === "1080p" || quality === "4k")) {
      log(`🔍 Upscaling video to ${quality}...`, "info");
      downloadUrl = await upscaleVideo(media.mediaId, media.workflowId, quality, media.aspectRatio || "landscape");
    }

    const ext = media.type === "video" ? "mp4" : "png";
    const pIdx = media.promptIndex;
    const separator = settings.namingSeparator !== undefined ? settings.namingSeparator : "-";
    const startNum = parseInt(settings.startNumber) || 1;
    const fileNum = String(startNum + pIdx).padStart(3, "0");
    const variantSuffix = media.variantIndex !== undefined ? `${separator}v${media.variantIndex + 1}` : "";

    let filename = "";
    
    if (settings.naming === "prompt") {
      const cleanPrompt = (media.prompt || "image").toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .substring(0, 30)
        .replace(/-+$/, "");
      filename = `${folder}/${cleanPrompt || "image"}-${fileNum}${variantSuffix}.${ext}`;
    } else if (settings.naming === "prefix") {
      const prefix = (settings.namingPrefix || "img").replace(/[^a-zA-Z0-9_\-\.]/g, "-").replace(/[-_\.]+$/, "");
      filename = `${folder}/${prefix}${separator}${fileNum}${variantSuffix}.${ext}`;
    } else {
      filename = `${folder}/${fileNum}${variantSuffix}.${ext}`;
    }

    // Download with retry (up to 3 attempts) like FlowPilot
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await new Promise((resolve, reject) => {
          chrome.downloads.download({
            url: downloadUrl,
            filename: filename,
            saveAs: false,
            conflictAction: "uniquify"
          }, (downloadId) => {
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
            } else {
              // Register the downloadId in our map so onDeterminingFilename can force the path
              downloadMap.set(downloadId, filename);
              resolve(downloadId);
            }
          });
        });
        log(`✅ Downloaded: ${filename}`, "success");
        broadcast({ type: "DOWNLOAD_PROGRESS", downloaded: 1 });
        return;
      } catch (e) {
        lastErr = e;
        if (attempt < 2) await wait(2000);
      }
    }
    throw lastErr || new Error("Download failed after 3 attempts");
  } catch (e) {
    log(`❌ Download error: ${e.message}. Falling back to standard.`, "error");
    const ext = media.type === "video" ? "mp4" : "png";
    const fallbackName = `${folder}/fp-${String(media.promptIndex + 1).padStart(3, "0")}-std.${ext}`;
    try {
      await new Promise((resolve, reject) => {
        chrome.downloads.download({
          url: media.fifeUrl,
          filename: fallbackName,
          saveAs: false,
          conflictAction: "uniquify"
        }, (downloadId) => {
          if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
          else {
            downloadMap.set(downloadId, fallbackName);
            resolve(downloadId);
          }
        });
      });
    } catch (e2) {
      log(`❌ Fallback download also failed: ${e2.message}`, "error");
    }
  }
}

// ─── Video Model Key Builder (matches FlowPilot's Tt function) ──────
function getVideoModelKey(quality, mode, duration, ratio) {
  // Omni Flash
  if (quality === "omni_flash") {
    const modeMap = { text: "t2v", start_frame: "i2v", start_end_frame: "i2v", reference: "r2v" };
    return `abra_${modeMap[mode] || "t2v"}_${duration}s`;
  }

  // Veo 3.1 variants
  const modeMap = { text: "t2v", start_frame: "i2v_s", start_end_frame: "interpolation", reference: "r2v" };
  let key = `veo_3_1_${modeMap[mode] || "t2v"}`;

  if (quality === "lite") key += "_lite";
  else if (quality === "fast") key += "_fast";
  // "quality" mode has no quality suffix

  // Portrait suffix for text and reference modes
  if (ratio === "portrait" && (mode === "text" || mode === "reference")) {
    key += "_portrait";
  }

  // Duration suffix (8s is default = no suffix)
  if (duration && duration !== 8) {
    key += `_${duration}s`;
  }

  return key;
}

// ─── Main Batch Orchestrator ────────────────────────────────────────
async function startBatch(payload) {
  if (isRunning) {
    log("⚠️ A batch is already running.", "warn");
    return;
  }

  isRunning = true;
  stopRequested = false;
  consecutiveFailures = 0;
  currentExtraDelay = 0;
  rateLimitedAt = 0;
  recoveryAttempts = 0;

  const { prompts, mode, settings, referenceMapping } = payload;
  const isVideo = mode === "video";
  const speedKey = settings.speedMode || "fast";
  const speedCfg = SPEED[speedKey] || SPEED.fast;
  const folder = settings.folder || "flowpilot";

  log(`🚀 Starting ${isVideo ? "video" : "image"} generation for ${prompts.length} prompt(s)`, "info");
  log(`⚙️ Mode: ${speedKey} (${speedCfg.concurrent} concurrent, ${speedCfg.stagger}ms stagger)`, "info");

  // ── Pre-flight checks ──
  const conn = await checkConnection(true);
  if (conn.status !== "connected") {
    log(`❌ Not connected: ${conn.lastError}`, "error");
    isRunning = false;
    broadcast({ type: "BATCH_GENERATION_DONE", total: prompts.length, success: 0, failed: prompts.length });
    return;
  }

  // Test reCAPTCHA
  const testAction = isVideo ? "VIDEO_GENERATION" : "IMAGE_GENERATION";
  const testToken = await getRecaptchaToken(testAction);
  if (!testToken) {
    log("⚠️ reCAPTCHA unavailable. Attempting recovery...", "warn");
    const recovered = await recoverRecaptcha();
    if (!recovered) {
      log("❌ Cannot obtain reCAPTCHA. Refresh Flow tab manually.", "error");
      isRunning = false;
      broadcast({ type: "BATCH_GENERATION_DONE", total: prompts.length, success: 0, failed: prompts.length });
      return;
    }
  }

  let success = 0;
  let failed = 0;

  if (!isVideo) {
    // ──────────── IMAGE GENERATION ────────────
    const count = settings.imageCount || 2;

    const tasks = prompts.map((prompt, pIdx) => async () => {
      if (stopRequested) return;

      updatePromptStatus(pIdx, "running");
      log(`🖊️ [${pIdx + 1}/${prompts.length}] "${prompt.substring(0, 60)}${prompt.length > 60 ? "..." : ""}"`, "info");

      try {
        await executeWithRetry(async () => {
          await checkConnection(true);
          if (!accessToken || !projectId) throw Object.assign(new Error("Connection lost."), { status: 0 });

          const recaptchaToken = await getRecaptchaToken("IMAGE_GENERATION");
          if (!recaptchaToken) throw Object.assign(new Error("reCAPTCHA token unavailable"), { status: 403 });

          const sessionId = ";" + Date.now() + pIdx;
          const batchId = uuid();

          // Reference images
          let imageInputs = [];
          const refs = referenceMapping ? referenceMapping[pIdx] : null;
          if (refs && refs.length > 0) {
            refs.forEach(refId => {
              imageInputs.push({ imageInputType: "IMAGE_INPUT_TYPE_REFERENCE", name: refId });
            });
          }

          const clientCtx = {
            recaptchaContext: { applicationType: "RECAPTCHA_APPLICATION_TYPE_WEB", token: recaptchaToken },
            projectId, tool: "PINHOLE", sessionId
          };

          const apiPayload = {
            clientContext: { ...clientCtx },
            mediaGenerationContext: { batchId },
            useNewMedia: true,
            requests: Array.from({ length: count }).map(() => ({
              clientContext: { ...clientCtx },
              imageAspectRatio: settings.imageRatio || "IMAGE_ASPECT_RATIO_LANDSCAPE",
              imageInputs,
              imageModelName: settings.imageModel || "NARWHAL",
              seed: Math.floor(300000 * Math.random()),
              structuredPrompt: { parts: [{ text: prompt }] }
            }))
          };

          const res = await fetchFlowAPI(
            `${API_BASE}/projects/${projectId}/flowMedia:batchGenerateImages`,
            apiPayload
          );

          if (!res) throw Object.assign(new Error("Empty response from API"), { status: 0 });
          if (res.error) throw Object.assign(new Error(res.error), { status: res.status || 0 });

          const workflows = res.data?.workflows || [];
          const mediaItems = res.data?.media || [];

          if (workflows.length === 0) throw Object.assign(new Error("No workflows returned"), { status: 0 });

          // Process each generated variant
          for (let wIdx = 0; wIdx < workflows.length; wIdx++) {
            const wf = workflows[wIdx];
            const mId = wf?.metadata?.primaryMediaId;
            if (!mId) continue;

            // Get URL from media array or construct it
            let fifeUrl;
            const found = mediaItems.find(m => m.name === mId);
            fifeUrl = found?.fifeUrl || mediaUrl(mId);

            log(`🎨 Generated #${pIdx + 1} variant ${wIdx + 1}: ${mId.substring(0, 12)}...`, "success");

            // Broadcast per-prompt progress for images
            broadcast({
              type: "PROMPT_POLL_UPDATE",
              promptIndex: pIdx,
              pollStatus: "completed",
              elapsed: "done",
              pollNum: 1,
              maxPolls: 1
            });

            // Preview
            broadcast({
              type: "PREVIEW_READY",
              mediaId: mId, fifeUrl,
              promptIndex: pIdx, prompt,
              mediaType: "image",
              workflowId: wf.id || wf.metadata?.workflowId
            });

            // Auto-download
            if (settings.autoDownloadImages) {
              await downloadMedia(
                { mediaId: mId, fifeUrl, promptIndex: pIdx, prompt, variantIndex: wIdx, type: "image", workflowId: wf.id },
                settings.imageDownloadQuality || "standard", settings
              );
            }
          }
        });

        success++;
        updatePromptStatus(pIdx, "submitted");
      } catch (e) {
        failed++;
        updatePromptStatus(pIdx, "failed");
        log(`❌ Failed #${pIdx + 1}: ${e.message}`, "error");
      }

      // Progress
      const pct = Math.round(((success + failed) / prompts.length) * 100);
      broadcast({ type: "PROGRESS_UPDATE", current: success + failed, total: prompts.length, percentage: pct, success, failed });
    });

    await runConcurrent(tasks, speedCfg.concurrent, speedCfg.stagger);

  } else {
    // ──────────── VIDEO GENERATION ────────────
    const videoMode = settings.videoMode || "text";
    const endpoint = `${API_BASE}/video:${VIDEO_ACTIONS[videoMode] || VIDEO_ACTIONS.text}`;
    const modelKey = getVideoModelKey(
      settings.videoQuality || "fast",
      videoMode,
      settings.videoDuration || 8,
      settings.videoRatio || "landscape"
    );

    log(`🎬 Video model: ${modelKey}`, "info");
    log(`🎬 Endpoint: ${VIDEO_ACTIONS[videoMode] || VIDEO_ACTIONS.text}`, "info");

    const tasks = prompts.map((prompt, pIdx) => async () => {
      if (stopRequested) return;

      updatePromptStatus(pIdx, "running");
      log(`🎬 [${pIdx + 1}/${prompts.length}] "${prompt.substring(0, 60)}${prompt.length > 60 ? "..." : ""}"`, "info");

      try {
        await executeWithRetry(async () => {
          await checkConnection(true);
          if (!accessToken || !projectId) throw Object.assign(new Error("Connection lost."), { status: 0 });

          const recaptchaToken = await getRecaptchaToken("VIDEO_GENERATION");
          if (!recaptchaToken) throw Object.assign(new Error("reCAPTCHA token unavailable"), { status: 403 });

          const sessionId = ";" + Date.now() + pIdx;
          const batchId = uuid();

          const clientCtx = {
            recaptchaContext: { applicationType: "RECAPTCHA_APPLICATION_TYPE_WEB", token: recaptchaToken },
            projectId, tool: "PINHOLE", sessionId, userPaygateTier: "PAYGATE_TIER_NOT_PAID"
          };

          // Build video request payload element
          const request = {
            aspectRatio: settings.videoRatio === "portrait" ? "VIDEO_ASPECT_RATIO_PORTRAIT" : "VIDEO_ASPECT_RATIO_LANDSCAPE",
            seed: Math.floor(300000 * Math.random()),
            metadata: {},
            textInput: {
              structuredPrompt: { parts: [{ text: prompt }] }
            },
            videoModelKey: modelKey
          };

          // Mode-specific inputs
          if (videoMode === "start_frame" || videoMode === "start_end_frame") {
            const sId = settings.startFrameMediaId;
            if (sId) request.startImage = { mediaId: sId, cropCoordinates: { top: 0, left: 0, bottom: 1, right: 1 } };
          }
          if (videoMode === "start_end_frame") {
            const eId = settings.endFrameMediaId;
            if (eId) request.endImage = { mediaId: eId, cropCoordinates: { top: 0, left: 0, bottom: 1, right: 1 } };
          }
          if (videoMode === "reference") {
            const refs = referenceMapping ? referenceMapping[pIdx] : null;
            if (refs && refs.length > 0) {
              request.referenceImages = refs.map(r => ({ mediaId: r, imageUsageType: "IMAGE_USAGE_TYPE_ASSET" }));
            }
          }

          const apiPayload = {
            clientContext: { ...clientCtx },
            mediaGenerationContext: { batchId, audioFailurePreference: "BLOCK_SILENCED_VIDEOS" },
            requests: [request],
            useV2ModelConfig: true
          };

          const res = await fetchFlowAPI(endpoint, apiPayload);

          if (!res) throw Object.assign(new Error("Empty response"), { status: 0 });
          if (res.error) throw Object.assign(new Error(res.error), { status: res.status || 0 });

          // FlowPilot extracts mediaId from media array first
          const mId = res.data?.media?.[0]?.name;
          if (!mId) throw Object.assign(new Error("No mediaId in response"), { status: 0 });

          const workflowId = res.data?.workflows?.[0]?.name || res.data?.workflows?.[0]?.metadata?.workflowId;

          log(`⏳ Video submitted #${pIdx + 1}. Polling for completion (mediaId: ${mId.substring(0, 12)}...)`, "info");

          // Poll for video completion using mediaId (not workflowId)
          let videoUrl = null;
          const completedMedia = await pollVideoStatus(mId, pIdx);
          if (!completedMedia) {
            if (stopRequested) return;
            throw new Error("Video polling returned null.");
          }

          // Build the redirect URL for the completed video
          const fifeUrl = `https://labs.google/fx/api/trpc/media.getMediaUrlRedirect?name=${mId}`;

          log(`🎬 Video ready #${pIdx + 1}!`, "success");

          broadcast({
            type: "PREVIEW_READY",
            mediaId: mId, fifeUrl,
            promptIndex: pIdx, prompt,
            mediaType: "video",
            workflowId
          });

          // Auto-download
          if (settings.autoDownloadVideos) {
            await downloadMedia(
              { mediaId: mId, fifeUrl, promptIndex: pIdx, prompt, type: "video", workflowId, aspectRatio: settings.videoRatio },
              settings.videoDownloadQuality || "standard", settings
            );
          }
        });

        success++;
        updatePromptStatus(pIdx, "submitted");
      } catch (e) {
        failed++;
        updatePromptStatus(pIdx, "failed");
        log(`❌ Failed #${pIdx + 1}: ${e.message}`, "error");
      }

      const pct = Math.round(((success + failed) / prompts.length) * 100);
      broadcast({ type: "PROGRESS_UPDATE", current: success + failed, total: prompts.length, percentage: pct, success, failed });
    });

    // Videos: lower concurrency (max 2)
    const vidConcurrent = Math.min(speedCfg.concurrent, 2);
    await runConcurrent(tasks, vidConcurrent, speedCfg.stagger);
  }

  // ── Batch Complete ──
  isRunning = false;
  failed = prompts.length - success;

  const emoji = success > 0 ? "🏁" : "❌";
  const logType = success > 0 ? "success" : "error";
  log(`${emoji} Batch complete! ✅ ${success} succeeded, ❌ ${failed} failed out of ${prompts.length} total.`, logType);

  broadcast({ type: "BATCH_GENERATION_DONE", total: prompts.length, success, failed });
}

// ─── Intercepted Response Handler ───────────────────────────────────
function handleInterceptedResponse(msg) {
  // Handle intercepted fetch responses from the content script
  // This can be used to track manual generations or workflow updates
  // For now, log interesting events for debugging
  if (msg.eventType === "WORKFLOW_UPDATE" || msg.eventType === "WORKFLOW_STATUS") {
    // Could track workflow completions here for manual gens
  }
}
