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
