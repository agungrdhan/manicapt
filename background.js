// Service worker. captureVisibleTab can only be called from here (or the
// popup), never from the content script — so content.js measures each
// review block and sends us the rect; we screenshot the tab, crop, and
// download.

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Chrome throttles captureVisibleTab to ~2 calls/second. The content
// script paces itself below that, but if we still hit the limit, wait
// and retry once.
async function captureWithRetry(windowId) {
  try {
    return await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
  } catch (err) {
    if (err.message.includes('MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND')) {
      await sleep(1000);
      return await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
    }
    throw err;
  }
}

// Service workers don't have URL.createObjectURL, so the cropped PNG has
// to be turned into a data: URL for chrome.downloads. Convert in chunks —
// String.fromCharCode(...allBytes) overflows the call stack on big images.
async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return 'data:image/png;base64,' + btoa(binary);
}

async function captureAndDownload({ rect, dpr, filename }, windowId) {
  const screenshotUrl = await captureWithRetry(windowId);
  const bitmap = await createImageBitmap(await (await fetch(screenshotUrl)).blob());

  // The screenshot is in physical pixels; the rect from the page is in
  // CSS pixels. Scale by devicePixelRatio or crops land in the wrong
  // place on scaled displays, then clamp to the bitmap just in case.
  const sx = Math.max(0, Math.round(rect.x * dpr));
  const sy = Math.max(0, Math.round(rect.y * dpr));
  const sw = Math.min(Math.round(rect.width * dpr), bitmap.width - sx);
  const sh = Math.min(Math.round(rect.height * dpr), bitmap.height - sy);
  if (sw <= 0 || sh <= 0) {
    throw new Error(`crop rect is outside the screenshot (${JSON.stringify(rect)})`);
  }

  const canvas = new OffscreenCanvas(sw, sh);
  canvas.getContext('2d').drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
  const cropped = await canvas.convertToBlob({ type: 'image/png' });

  await chrome.downloads.download({
    url: await blobToDataUrl(cropped),
    filename,
    saveAs: false,
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'manicapt:capture') {
    captureAndDownload(message, sender.tab.windowId)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => {
        console.error('[manicapt bg]', err);
        sendResponse({ error: err.message });
      });
    return true; // keep the message channel open for the async response
  }
});
