// content-main.js - MAIN world fetch interceptor
// Mirrors FlowPilot's qw-4d5e6f7a.js — intercepts Google Flow API responses
(function() {
  const INTERCEPT_URLS = [
    "flowWorkflows",
    "media.getMediaUrlRedirect",
    "batchGenerateImages",
    "batchAsyncGenerateVideo",
    "batchCheckAsyncVideoGenerationStatus"
  ];
  const SKIP_URLS = [
    "upsampleImage", "recaptcha", "gstatic.com",
    "googleapis.com/v1/flow/upsample"
  ];

  const originalFetch = window.fetch;

  window.fetch = async function(...args) {
    const response = await originalFetch.apply(this, args);
    const url = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
    const method = (args[1]?.method || "GET").toUpperCase();

    // Skip non-matching or excluded URLs
    if (SKIP_URLS.some(s => url.includes(s))) return response;
    if (!INTERCEPT_URLS.some(u => url.includes(u))) return response;

    try {
      const clone = response.clone();
      clone.json().then(data => {
        let eventType = "UNKNOWN";

        if (url.includes("batchGenerateImages") && method === "POST") {
          eventType = "BATCH_GENERATE_RESPONSE";
        } else if (url.includes("batchAsyncGenerateVideo") && method === "POST" && !url.includes("Check") && !url.includes("Upsample")) {
          eventType = "VIDEO_GENERATE_RESPONSE";
        } else if (url.includes("batchCheckAsyncVideoGenerationStatus") && method === "POST") {
          eventType = "VIDEO_STATUS_CHECK";
        } else if (url.includes("flowWorkflows") && method === "PATCH") {
          eventType = "WORKFLOW_UPDATE";
        } else if (url.includes("flowWorkflows") && method === "GET") {
          eventType = "WORKFLOW_STATUS";
        } else if (url.includes("media.getMediaUrlRedirect")) {
          eventType = "MEDIA_REDIRECT";
        }

        window.postMessage({
          type: "FLOW_AUTO_INTERCEPT",
          eventType: eventType,
          url: url,
          method: method,
          data: data,
          timestamp: Date.now()
        }, "*");
      }).catch(() => {});
    } catch (e) {}

    return response;
  };
})();
