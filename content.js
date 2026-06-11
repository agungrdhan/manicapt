// Injected fresh from disk by the popup on every click. The IIFE keeps
// re-evaluation safe (no top-level const collisions in the shared isolated
// world), and the handler swap below replaces whatever an older copy of
// this script registered.
(() => {
  // Breathing room (CSS px) above and below each review in the crop, so
  // the screenshot doesn't cut right at the text edges.
  const CAPTURE_PADDING = 12;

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

  // "Gebby Levin!" -> "gebby-levin", for safe filename parts. Returns ''
  // for names with no usable characters (the caller falls back to index only).
  function slugify(text, maxLen = 30) {
    return (text || '')
      .toLowerCase()
      .normalize('NFKD') // split accented letters into letter + accent
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, maxLen)
      .replace(/-+$/, '');
  }

  function businessFolder() {
    // The place panel's [role="main"] carries the business name as its
    // aria-label; the visible <h1> is the fallback.
    const main = document.querySelector('div[role="main"][aria-label]');
    const name = main ? main.getAttribute('aria-label') : document.querySelector('h1')?.textContent;
    const slug = slugify(name);
    return slug ? `reviews/${slug}` : 'reviews';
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

  async function loadAllReviews(reportProgress, scrollWait) {
    const wait = Number(scrollWait) || 800;
    const blocks = findReviewBlocks();
    if (blocks.length === 0) {
      throw new Error('No review blocks on the page — open the Ulasan tab first.');
    }
    const panel = findScrollContainer(blocks[0].el);
    if (!panel) {
      throw new Error('Could not find the scrollable review panel.');
    }

    // Expand-as-we-go: while waiting for the next batch of reviews to
    // load, click "Lainnya" on the ones already in the DOM. The Set makes
    // sure a button is never clicked twice (in case it toggles back).
    const clicked = new Set();
    const expandNew = () => {
      for (const btn of findExpandButtons()) {
        if (!clicked.has(btn)) {
          btn.click();
          clicked.add(btn);
        }
      }
    };

    let count = blocks.length;
    let stagnant = 0;

    // Stop after 5 checks without growth (~4s at the default wait); the
    // iteration cap is a safety net so a page with thousands of reviews
    // can't run forever.
    for (let i = 0; i < 1000 && stagnant < 5; i++) {
      expandNew();
      panel.scrollTop = panel.scrollHeight;
      await sleep(wait);

      const newCount = findReviewBlocks().length;
      if (newCount > count) {
        count = newCount;
        stagnant = 0;
      } else {
        stagnant++;
      }
      reportProgress(`Loading… ${count} reviews, ${clicked.size} expanded`);
    }

    // Final sweep for buttons that arrived with the last batch.
    expandNew();
    await sleep(400);
    expandNew();

    return { count, expanded: clicked.size };
  }

  async function captureAllReviews(reportProgress, captureDelay) {
    // Floor of 300ms even if the user tunes lower — below that the
    // captureVisibleTab throttle rejects most calls.
    const delay = Math.max(Number(captureDelay) || 650, 300);
    const blocks = findReviewBlocks();
    if (blocks.length === 0) {
      throw new Error('No review blocks on the page — open the Ulasan tab first.');
    }

    // Clear any red outlines from "Find reviews" so they don't end up in
    // the screenshots.
    for (const block of blocks) {
      block.el.style.outline = '';
    }
    window.__manicaptOutlined = false;

    const folder = businessFolder();
    const dpr = window.devicePixelRatio;
    const pad = Math.max(2, String(blocks.length).length);
    const warnings = [];
    let captured = 0;

    window.__manicaptCaptureState = 'running';

    for (let i = 0; i < blocks.length; i++) {
      // Pause/stop are set by the popup via 'manicapt:captureControl';
      // checked between blocks, so reacting can take up to ~1s.
      if (window.__manicaptCaptureState === 'paused') {
        reportProgress(`Paused — ${captured} / ${blocks.length} captured`, true);
        while (window.__manicaptCaptureState === 'paused') {
          await sleep(300);
        }
      }
      if (window.__manicaptCaptureState === 'stopped') break;

      reportProgress(`Capturing ${i + 1} / ${blocks.length}…`, true);

      blocks[i].el.scrollIntoView({ block: 'center' });
      await sleep(400); // let the panel finish rendering before measuring

      // Measure at capture time — heights changed after expansion.
      const r = blocks[i].el.getBoundingClientRect();
      const nameSlug = slugify(blocks[i].name);
      const num = String(i + 1).padStart(pad, '0');
      const filename = `${folder}/review_${num}${nameSlug ? '_' + nameSlug : ''}.png`;

      // Blocks that don't comfortably fit the viewport (the panel's
      // floating header eats ~240px) go through the debugger path in the
      // background worker, which captures the whole block in one shot.
      if (r.height + 2 * CAPTURE_PADDING > window.innerHeight - 240) {
        reportProgress(`Capturing ${i + 1} / ${blocks.length} (tall review)…`, true);
        const tallResponse = await chrome.runtime.sendMessage({
          type: 'manicapt:captureTall',
          reviewId: blocks[i].id,
          filename,
          padding: CAPTURE_PADDING,
        });

        if (tallResponse && tallResponse.ok) {
          captured++;
          await sleep(delay);
          continue;
        }
        // Fall through to the normal path: capture the visible part
        // rather than losing the review entirely.
        warnings.push(
          `review ${i + 1}: tall capture failed (${tallResponse ? tallResponse.error : 'no response'}) — captured visible part only`,
        );
        blocks[i].el.scrollIntoView({ block: 'center' });
        await sleep(400);
      }

      // Normal path: re-measure (the tall fallback may have re-scrolled),
      // pad top/bottom for breathing room, then clamp to the viewport.
      const n = blocks[i].el.getBoundingClientRect();
      const x = Math.max(n.left, 0);
      const y = Math.max(n.top - CAPTURE_PADDING, 0);
      const width = Math.min(n.right, window.innerWidth) - x;
      const height = Math.min(n.bottom + CAPTURE_PADDING, window.innerHeight) - y;

      if (width <= 0 || height <= 0) {
        warnings.push(`review ${i + 1}: not visible after scroll — skipped`);
        continue;
      }

      const response = await chrome.runtime.sendMessage({
        type: 'manicapt:capture',
        rect: { x, y, width, height },
        dpr,
        filename,
      });

      if (response && response.ok) {
        captured++;
      } else {
        warnings.push(`review ${i + 1}: ${response ? response.error : 'no response from background'}`);
      }

      await sleep(delay); // stay under captureVisibleTab's ~2 calls/second limit
    }

    const stopped = window.__manicaptCaptureState === 'stopped';
    window.__manicaptCaptureState = null;

    if (warnings.length) console.warn('[manicapt] capture warnings:', warnings);
    reportProgress(
      `${stopped ? 'Stopped' : 'Done'} — captured ${captured} / ${blocks.length}`,
      false,
    );
    return { captured, total: blocks.length, warnings, stopped };
  }

  function reportProgress(text, capturing = false) {
    // The popup may be closed mid-run; dropped messages are fine. The
    // `capturing` flag tells the popup whether to show pause/stop buttons.
    chrome.runtime.sendMessage({ type: 'manicapt:progress', text, capturing }).catch(() => {});
  }

  function handleMessage(message, sender, sendResponse) {
    if (message.type === 'manicapt:findReviews') {
      try {
        const blocks = findReviewBlocks();
        // Toggle: first click outlines, second click clears.
        const outlined = !window.__manicaptOutlined;
        for (const block of blocks) {
          block.el.style.outline = outlined ? '2px solid red' : '';
        }
        window.__manicaptOutlined = outlined;
        console.log(`[manicapt] found ${blocks.length} review blocks:`, blocks.map(b => b.name));
        sendResponse({ count: blocks.length, names: blocks.map(b => b.name), outlined });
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

      loadAllReviews(reportProgress, message.scrollWait)
        .then((result) => {
          console.log(`[manicapt] finished loading: ${result.count} reviews, ${result.expanded} expanded`);
          sendResponse(result);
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

      captureAllReviews(reportProgress, message.captureDelay)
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

    if (message.type === 'manicapt:measureReview') {
      // Called by the background worker during a tall capture: position
      // the block and report where it is. Runs twice per tall review —
      // once at normal size, once after the viewport override.
      (async () => {
        const block = findReviewBlocks().find((b) => b.id === message.reviewId);
        if (!block) {
          sendResponse({ error: `review ${message.reviewId} not found` });
          return;
        }
        block.el.scrollIntoView({ block: 'center' });
        await sleep(500); // viewport override relayouts take a moment
        const r = block.el.getBoundingClientRect();
        sendResponse({
          left: r.left,
          top: r.top,
          width: r.width,
          height: r.height,
          viewportWidth: window.innerWidth,
          dpr: window.devicePixelRatio,
        });
      })();
      return true; // keep the message channel open for the async response
    }

    if (message.type === 'manicapt:captureControl') {
      if (!window.__manicaptCapturing) {
        sendResponse({ error: 'No capture in progress.' });
        return;
      }
      if (message.action === 'pause') window.__manicaptCaptureState = 'paused';
      if (message.action === 'resume') window.__manicaptCaptureState = 'running';
      if (message.action === 'stop') window.__manicaptCaptureState = 'stopped';
      sendResponse({ ok: true });
      return;
    }
  }

  if (window.__manicaptHandler) {
    chrome.runtime.onMessage.removeListener(window.__manicaptHandler);
  }
  window.__manicaptHandler = handleMessage;
  chrome.runtime.onMessage.addListener(handleMessage);
  console.log('[manicapt] content script ready');
})();
