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

// Service workers don't have URL.createObjectURL, so downloads have to go
// through data: URLs. Convert in chunks — String.fromCharCode(...allBytes)
// overflows the call stack on big files.
function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return 'data:image/png;base64,' + bytesToBase64(bytes);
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
  bitmap.close(); // ImageBitmap holds a native pixel buffer the JS heap GC doesn't
  // account for — over thousands of captures in one run, leaving these open
  // balloons real memory far past what devtools shows, until something else
  // (e.g. refocusing the window) asks for one more allocation than is left.
  const cropped = await canvas.convertToBlob({ type: 'image/png' });

  await chrome.downloads.download({
    url: await blobToDataUrl(cropped),
    filename,
    saveAs: false,
  });
}

// Reviews taller than the viewport can't be photographed with
// captureVisibleTab. Instead: attach the DevTools protocol, temporarily
// make the rendering viewport tall enough for the whole block (the
// reviews panel stretches with it), take one screenshot clipped exactly
// to the block, then restore everything. Chrome shows a "started
// debugging" banner while this runs — that's expected.
async function captureTallReview({ reviewId, filename, padding }, tab) {
  const target = { tabId: tab.id };
  await chrome.debugger.attach(target, '1.3');
  try {
    // First pass: how tall is the block, really?
    const probe = await chrome.tabs.sendMessage(tab.id, {
      type: 'manicapt:measureReview',
      reviewId,
    });
    if (!probe || probe.error) {
      throw new Error(probe ? probe.error : 'no response measuring the review');
    }

    // +300 leaves room for the panel's sticky header; 8000px caps memory
    // use (a review taller than that gets cut — never seen one).
    const neededHeight = Math.min(Math.ceil(probe.height + padding * 2 + 300), 8000);
    await chrome.debugger.sendCommand(target, 'Emulation.setDeviceMetricsOverride', {
      width: probe.viewportWidth,
      height: neededHeight,
      deviceScaleFactor: 0, // 0 = keep the display's real scale factor
      mobile: false,
    });

    // Second pass: re-position and re-measure under the taller viewport,
    // since the override relayouts the page.
    const m = await chrome.tabs.sendMessage(tab.id, {
      type: 'manicapt:measureReview',
      reviewId,
    });
    if (!m || m.error) {
      throw new Error(m ? m.error : 'no response re-measuring the review');
    }

    const y = Math.max(m.top - padding, 0);
    const shot = await chrome.debugger.sendCommand(target, 'Page.captureScreenshot', {
      format: 'png',
      clip: {
        x: Math.max(m.left, 0),
        y,
        width: m.width,
        height: Math.min(m.height + padding * 2, neededHeight - y),
        scale: m.dpr, // output in physical pixels, same sharpness as the normal path
      },
    });

    await chrome.downloads.download({
      url: 'data:image/png;base64,' + shot.data,
      filename,
      saveAs: false,
    });
  } finally {
    // Always restore the real viewport and remove the banner, even on error.
    try {
      await chrome.debugger.sendCommand(target, 'Emulation.clearDeviceMetricsOverride');
    } catch (e) { /* already detached or tab gone */ }
    try {
      await chrome.debugger.detach(target);
    } catch (e) { /* already detached */ }
  }
}

async function downloadCsv({ csv, filename }) {
  // \uFEFF is the BOM — without it Excel misreads UTF-8 and garbles
  // Indonesian text and emoji.
  const bytes = new TextEncoder().encode('\uFEFF' + csv);
  await chrome.downloads.download({
    url: 'data:text/csv;charset=utf-8;base64,' + bytesToBase64(bytes),
    filename,
    saveAs: false,
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'manicapt:downloadCsv') {
    downloadCsv(message)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => {
        console.error('[manicapt bg]', err);
        sendResponse({ error: err.message });
      });
    return true; // keep the message channel open for the async response
  }

  if (message.type === 'manicapt:captureTall') {
    captureTallReview(message, sender.tab)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => {
        console.error('[manicapt bg]', err);
        sendResponse({ error: err.message });
      });
    return true; // keep the message channel open for the async response
  }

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
