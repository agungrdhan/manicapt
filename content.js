// Injected fresh from disk by the popup on every click. The IIFE keeps
// re-evaluation safe (no top-level const collisions in the shared isolated
// world), and the handler swap below replaces whatever an older copy of
// this script registered.
(() => {
  function findReviewBlocks() {
    // The review container is a <div> carrying both data-review-id and
    // aria-label (the reviewer's name). Child elements (e.g. the "more
    // options" button) can repeat the same data-review-id but are not divs
    // with this shape; the outermost-per-id filter guards the leftovers.
    const elements = document.querySelectorAll('div[data-review-id][aria-label]');
    const blocks = new Map();

    for (const el of elements) {
      if (el.parentElement.closest('[data-review-id]')) continue;
      const id = el.getAttribute('data-review-id');
      if (!blocks.has(id)) {
        blocks.set(id, { id, name: el.getAttribute('aria-label'), el });
      }
    }

    return [...blocks.values()];
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function findScrollContainer(el) {
    let node = el.parentElement;
    while (node) {
      const style = getComputedStyle(node);
      if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight) {
        return node;
      }
      node = node.parentElement;
    }
    return null;
  }

  function findExpandButtons() {
    // Prefer the jsaction hook (stable across languages); fall back to the
    // button label for older/translated variants.
    const labels = new Set(['lainnya', 'selengkapnya', 'more', 'see more']);
    const buttons = [];
    for (const block of findReviewBlocks()) {
      for (const btn of block.el.querySelectorAll('button')) {
        const jsaction = btn.getAttribute('jsaction') || '';
        const text = btn.textContent.trim().toLowerCase();
        if (jsaction.includes('review.expandReview') || labels.has(text)) {
          buttons.push(btn);
        }
      }
    }
    return buttons;
  }

  async function expandAllReviews(reportProgress) {
    const clicked = new Set();

    // Multiple passes in case expanding reveals more buttons; the Set
    // makes sure a button that sticks around is never clicked twice
    // (in case it toggles back to collapsed).
    for (let pass = 0; pass < 3; pass++) {
      const buttons = findExpandButtons().filter((btn) => !clicked.has(btn));
      if (buttons.length === 0) break;

      for (const btn of buttons) {
        btn.click();
        clicked.add(btn);
      }
      reportProgress(`Expanding… ${clicked.size} so far`);
      await sleep(400);
    }

    return clicked.size;
  }

  async function loadAllReviews(reportProgress) {
    const blocks = findReviewBlocks();
    if (blocks.length === 0) {
      throw new Error('No review blocks on the page — open the Ulasan tab first.');
    }
    const panel = findScrollContainer(blocks[0].el);
    if (!panel) {
      throw new Error('Could not find the scrollable review panel.');
    }

    let count = blocks.length;
    let stagnant = 0;

    // Stop after ~4s without growth (5 checks x 800ms); the iteration cap
    // is a safety net so a page with thousands of reviews can't run forever.
    for (let i = 0; i < 1000 && stagnant < 5; i++) {
      panel.scrollTop = panel.scrollHeight;
      await sleep(800);

      const newCount = findReviewBlocks().length;
      if (newCount > count) {
        count = newCount;
        stagnant = 0;
      } else {
        stagnant++;
      }
      reportProgress(`Loading… ${count} reviews so far`);
    }

    return count;
  }

  async function captureAllReviews(reportProgress) {
    const blocks = findReviewBlocks();
    if (blocks.length === 0) {
      throw new Error('No review blocks on the page — open the Ulasan tab first.');
    }

    // Clear any red outlines from "Find reviews" so they don't end up in
    // the screenshots.
    for (const block of blocks) {
      block.el.style.outline = '';
    }

    const dpr = window.devicePixelRatio;
    const pad = Math.max(2, String(blocks.length).length);
    const warnings = [];
    let captured = 0;

    for (let i = 0; i < blocks.length; i++) {
      reportProgress(`Capturing ${i + 1} / ${blocks.length}…`);

      blocks[i].el.scrollIntoView({ block: 'center' });
      await sleep(400); // let the panel finish rendering before measuring

      // Measure at capture time — heights changed after expansion. Clamp
      // to the viewport: a block taller than the window can only have its
      // visible part captured (stitching is out of scope for v1).
      const r = blocks[i].el.getBoundingClientRect();
      const x = Math.max(r.left, 0);
      const y = Math.max(r.top, 0);
      const width = Math.min(r.right, window.innerWidth) - x;
      const height = Math.min(r.bottom, window.innerHeight) - y;

      if (width <= 0 || height <= 0) {
        warnings.push(`review ${i + 1}: not visible after scroll — skipped`);
        continue;
      }
      if (height < r.height - 1) {
        warnings.push(`review ${i + 1}: taller than the viewport — captured visible part only`);
      }

      const response = await chrome.runtime.sendMessage({
        type: 'manicapt:capture',
        rect: { x, y, width, height },
        dpr,
        filename: `reviews/review_${String(i + 1).padStart(pad, '0')}.png`,
      });

      if (response && response.ok) {
        captured++;
      } else {
        warnings.push(`review ${i + 1}: ${response ? response.error : 'no response from background'}`);
      }

      await sleep(650); // stay under captureVisibleTab's ~2 calls/second limit
    }

    if (warnings.length) console.warn('[manicapt] capture warnings:', warnings);
    return { captured, total: blocks.length, warnings };
  }

  function reportProgress(text) {
    // The popup may be closed mid-run; dropped messages are fine.
    chrome.runtime.sendMessage({ type: 'manicapt:progress', text }).catch(() => {});
  }

  function handleMessage(message, sender, sendResponse) {
    if (message.type === 'manicapt:findReviews') {
      try {
        const blocks = findReviewBlocks();
        for (const block of blocks) {
          block.el.style.outline = '2px solid red';
        }
        console.log(`[manicapt] found ${blocks.length} review blocks:`, blocks.map(b => b.name));
        sendResponse({ count: blocks.length, names: blocks.map(b => b.name) });
      } catch (err) {
        console.error('[manicapt]', err);
        sendResponse({ error: err.message });
      }
      return;
    }

    if (message.type === 'manicapt:loadAllReviews') {
      if (window.__manicaptScrolling) {
        sendResponse({ error: 'Already scrolling — wait for it to finish.' });
        return;
      }
      window.__manicaptScrolling = true;

      loadAllReviews(reportProgress)
        .then((count) => {
          console.log(`[manicapt] finished loading, ${count} reviews`);
          sendResponse({ count });
        })
        .catch((err) => {
          console.error('[manicapt]', err);
          sendResponse({ error: err.message });
        })
        .finally(() => {
          window.__manicaptScrolling = false;
        });
      return true; // keep the message channel open for the async response
    }

    if (message.type === 'manicapt:captureAll') {
      if (window.__manicaptCapturing) {
        sendResponse({ error: 'Already capturing — wait for it to finish.' });
        return;
      }
      window.__manicaptCapturing = true;

      captureAllReviews(reportProgress)
        .then((result) => {
          console.log(`[manicapt] captured ${result.captured} / ${result.total}`);
          sendResponse(result);
        })
        .catch((err) => {
          console.error('[manicapt]', err);
          sendResponse({ error: err.message });
        })
        .finally(() => {
          window.__manicaptCapturing = false;
        });
      return true; // keep the message channel open for the async response
    }

    if (message.type === 'manicapt:expandAll') {
      expandAllReviews(reportProgress)
        .then((clicked) => {
          console.log(`[manicapt] expanded ${clicked} reviews`);
          sendResponse({ clicked });
        })
        .catch((err) => {
          console.error('[manicapt]', err);
          sendResponse({ error: err.message });
        });
      return true; // keep the message channel open for the async response
    }
  }

  if (window.__manicaptHandler) {
    chrome.runtime.onMessage.removeListener(window.__manicaptHandler);
  }
  window.__manicaptHandler = handleMessage;
  chrome.runtime.onMessage.addListener(handleMessage);
  console.log('[manicapt] content script ready');
})();
