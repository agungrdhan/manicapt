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

  function businessSlug() {
    // The place panel's [role="main"] carries the business name as its
    // aria-label; the visible <h1> is the fallback.
    const main = document.querySelector('div[role="main"][aria-label]');
    const name = main ? main.getAttribute('aria-label') : document.querySelector('h1')?.textContent;
    return slugify(name);
  }

  // --- Phase 7: structured data extraction ---

  // Review detail metrics ("Jenis pesanan", "Makanan: 5", ...) mapped to
  // standardized CSV columns. Keys are lowercase visible labels, both
  // Indonesian and English. Unknown labels land in other_details.
  const DETAIL_KEYS = {
    'jenis pesanan': 'service_type',
    'service': 'service_rating', // English "Service" is ambiguous, see assignDetail
    'layanan': 'service_rating',
    'jenis makanan': 'meal_type',
    'meal type': 'meal_type',
    'tarif per orang': 'price_per_person',
    'price per person': 'price_per_person',
    'makanan': 'food_rating',
    'food': 'food_rating',
    'suasana': 'atmosphere_rating',
    'atmosphere': 'atmosphere_rating',
    'tingkat kebisingan': 'noise_level',
    'noise level': 'noise_level',
    'ukuran grup': 'group_size',
    'group size': 'group_size',
    'waktu tunggu': 'wait_time',
    'wait time': 'wait_time',
    'batasan diet': 'dietary_restrictions',
    'dietary restrictions': 'dietary_restrictions',
    'pilihan menu vegetarian': 'vegetarian_options',
    'vegetarian offerings': 'vegetarian_options',
    'jenis tempat duduk': 'seating_type',
    'seating type': 'seating_type',
    'rekomendasi hidangan': 'recommended_dishes',
    'recommended dishes': 'recommended_dishes',
    'tempat parkir': 'parking_space',
    'parking space': 'parking_space',
    'opsi tempat parkir': 'parking_options',
    'parking options': 'parking_options',
    'parkir': 'parking',
    'parking': 'parking',
    'kesesuaian untuk anak-anak': 'kid_friendliness',
    'kid-friendliness': 'kid_friendliness',
    'aksesibilitas kursi roda': 'wheelchair_accessibility',
    'wheelchair accessibility': 'wheelchair_accessibility',
  };

  const DETAIL_COLUMNS = [
    'service_type',
    'meal_type',
    'price_per_person',
    'food_rating',
    'service_rating',
    'atmosphere_rating',
    'noise_level',
    'group_size',
    'wait_time',
    'dietary_restrictions',
    'vegetarian_options',
    'seating_type',
    'recommended_dishes',
    'parking_space',
    'parking_options',
    'parking',
    'kid_friendliness',
    'wheelchair_accessibility',
    'other_details',
  ];

  function assignDetail(data, other, key, value) {
    const k = key.toLowerCase().trim();
    let col = DETAIL_KEYS[k];
    // English Maps uses "Service" for both the 1-5 sub-rating and the
    // dine-in/takeaway type — the value's shape tells them apart.
    if ((k === 'service' || k === 'layanan') && !/^[1-5]$/.test(value.trim())) {
      col = 'service_type';
    }
    if (col) {
      if (!data[col]) data[col] = value;
      else if (data[col] !== value) data[col] += ' | ' + value;
    } else {
      other.push(`${key}: ${value}`);
    }
  }

  // Detail metrics come in two visual shapes: inline ("Makanan: 5") and
  // key line followed by value line ("Jenis pesanan" / "Makan di tempat").
  // Parsed from the block's visible text so it survives class renames;
  // lines belonging to the free-text review/reply are excluded.
  function extractDetails(el, data, excludeTexts) {
    const lines = el.innerText.split('\n').map((l) => l.trim()).filter(Boolean);
    const inFreeText = (line) => excludeTexts.some((t) => t && t.includes(line));
    const other = [];

    for (let j = 0; j < lines.length; j++) {
      const line = lines[j];
      if (line.length > 80 || inFreeText(line)) continue;

      const inline = line.match(/^([^:]{2,40}):\s*(.+)$/);
      if (inline) {
        assignDetail(data, other, inline[1], inline[2]);
        continue;
      }
      if (DETAIL_KEYS[line.toLowerCase()] && lines[j + 1] && !inFreeText(lines[j + 1])) {
        assignDetail(data, other, line, lines[j + 1]);
        j++; // the next line was consumed as this key's value
      }
    }

    if (other.length) data.other_details = other.join(' | ');
  }

  // Drop the "Tanggapan dari pemilik …" header line and a relative-date
  // line (at most two lines) from a reply container's text; what's left
  // is the reply itself.
  function stripReplyHeader(text) {
    const HEADER = /^(tanggapan dari pemilik|response from the owner)/i;
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    let start = 0;
    while (
      start < lines.length &&
      start < 2 &&
      (HEADER.test(lines[start]) ||
        (lines[start].length <= 30 && /(lalu|ago)$/i.test(lines[start])))
    ) {
      start++;
    }
    return lines.slice(start).join('\n');
  }

  function extractOwnerReply(el) {
    // Real structure (per DevTools): div.CDe7pd > [header row > exact
    // "Tanggapan dari pemilik" span + date span, reply div.wiI7pd].
    // Anchor on the exact header leaf, then climb until stripping the
    // header/date lines leaves text — that ancestor is the container.
    // Text-anchored, so it survives Google's class renames.
    const HEADER = /^(tanggapan dari pemilik|response from the owner)$/i;
    const headerLeaf = [...el.querySelectorAll('span, div')].find(
      (e) => e.childElementCount === 0 && HEADER.test(e.textContent.trim()),
    );
    if (!headerLeaf) return { root: null, reply: '' };

    let node = headerLeaf.parentElement;
    while (node && node !== el) {
      const reply = stripReplyHeader(node.innerText || '');
      if (reply) return { root: node, reply };
      node = node.parentElement;
    }
    return { root: headerLeaf.parentElement, reply: '' };
  }

  // Pull the CSV fields out of one review block. A missing field becomes
  // an empty value plus a console warning — one odd block must never
  // crash the whole run.
  function extractReviewData(block, index, imageFile) {
    const el = block.el;
    const data = {
      index,
      image_file: imageFile,
      reviewer_name: block.name,
      rating: '',
      date: '',
      review_text: '',
      owner_reply: '',
      local_guide: 'no',
      photo_count: 0,
    };
    for (const col of DETAIL_COLUMNS) data[col] = '';
    const warn = (field) => console.warn(`[manicapt] review ${index}: could not extract ${field}`);

    try {
      // Rating: read the stars element's aria-label ("5 bintang",
      // "Bintang 5", "5 stars") — never count star icons visually.
      const starEl = [...el.querySelectorAll('[aria-label]')].find((e) =>
        /bintang|star/i.test(e.getAttribute('aria-label')),
      );
      const num = starEl && starEl.getAttribute('aria-label').match(/\d+/);
      if (num) data.rating = Number(num[0]);
      else warn('rating');
    } catch (err) {
      warn('rating');
    }

    try {
      // Date: the relative-date span ("2 bulan lalu", "a year ago").
      // Matched by its trailing word since it has no stable attribute.
      const dateEl = [...el.querySelectorAll('span')].find(
        (s) => s.childElementCount === 0 && /^.{0,30}\b(lalu|ago)$/i.test(s.textContent.trim()),
      );
      if (dateEl) data.date = dateEl.textContent.trim();
      else warn('date');
    } catch (err) {
      warn('date');
    }

    try {
      const owner = extractOwnerReply(el);
      if (owner.reply) data.owner_reply = owner.reply;
      else if (owner.root) warn('owner_reply');

      // Review text: .wiI7pd is the only handle Google gives for free-text
      // bodies (commented fallback class) — a span for the review, a div
      // for the owner reply, so match the class on any tag and skip hits
      // inside the owner reply container.
      const textEls = [...el.querySelectorAll('.wiI7pd')];
      const reviewTextEl = textEls.find((t) => !owner.root || !owner.root.contains(t));
      if (reviewTextEl) data.review_text = reviewTextEl.innerText.trim();
      // No element at all is legitimate: rating-only review.

      extractDetails(el, data, [data.review_text, data.owner_reply]);
    } catch (err) {
      warn('review_text/owner_reply/details');
    }

    try {
      data.local_guide = /local guide/i.test(el.innerText) ? 'yes' : 'no';

      // Photo thumbnails are the only background-image elements inside a
      // block (the avatar is an <img>). Counts visible thumbnails; a
      // "+3" overflow tile still counts as one.
      data.photo_count = el.querySelectorAll(
        'button[style*="background-image"], div[style*="background-image"]',
      ).length;
    } catch (err) {
      warn('local_guide/photo_count');
    }

    return data;
  }

  function csvEscape(value) {
    const s = String(value ?? '');
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function buildCsv(rows) {
    const columns = [
      'index',
      'image_file',
      'reviewer_name',
      'rating',
      'date',
      'review_text',
      'owner_reply',
      'local_guide',
      'photo_count',
      ...DETAIL_COLUMNS,
    ];
    const lines = [columns.join(',')];
    for (const row of rows) {
      lines.push(columns.map((c) => csvEscape(row[c])).join(','));
    }
    return lines.join('\r\n'); // CRLF: friendliest line ending for Excel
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

  // Prefer the jsaction hook (stable across languages); fall back to the
  // button label for older/translated variants.
  const EXPAND_LABELS = new Set(['lainnya', 'selengkapnya', 'more', 'see more']);

  function findExpandButtons(blocks) {
    const buttons = [];
    for (const block of blocks) {
      for (const btn of block.el.querySelectorAll('button')) {
        // Already-expanded toggles must not be clicked again (a repeat
        // "Load & expand" run would collapse them).
        if (btn.getAttribute('aria-expanded') === 'true') continue;
        const jsaction = btn.getAttribute('jsaction') || '';
        const text = btn.textContent.trim().toLowerCase();
        // 'review.expand' covers both expandReview (review text) and
        // expandOwnerResponse (truncated owner replies).
        if (jsaction.includes('review.expand') || EXPAND_LABELS.has(text)) {
          buttons.push(btn);
        }
      }
    }
    return buttons;
  }

  function expectedReviewCount() {
    // The business total ("354 ulasan" / "354 reviews") is the FIRST such
    // text inside the place panel — it sits in the rating summary, above
    // the review list. Never take the largest match: reviewer subtitles
    // ("Local Guide · 869 ulasan") can exceed the business's own total.
    const main = document.querySelector('div[role="main"]') || document.body;
    const m = main.innerText.match(/([\d.,]+)\s+(ulasan|reviews)\b/i);
    if (!m) return null;
    const n = parseInt(m[1].replace(/[.,]/g, ''), 10);
    return Number.isFinite(n) && n > 0 ? n : null;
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

    // The page's own review total ("8.006 ulasan") tells us when we're
    // actually done, instead of guessing from a quiet network.
    const target = expectedReviewCount();

    // Start from the last loaded block, not wherever the panel happens to
    // be — this is what makes "Resume loading" continue a previous run
    // (including after the user un-stuck the loader by scrolling manually).
    blocks[blocks.length - 1].el.scrollIntoView({ block: 'center' });
    await sleep(300);

    // Expand-as-we-go: while waiting for the next batch of reviews to
    // load, click "Lainnya" on the ones already in the DOM. Only blocks
    // beyond the last scan are checked — rescanning thousands of earlier
    // blocks every iteration is what made huge lists crawl. The Set makes
    // sure a button is never clicked twice (in case it toggles back).
    const clicked = new Set();
    let scanned = 0;
    const expandNew = (rescanAll = false) => {
      const current = findReviewBlocks();
      const from = rescanAll ? 0 : Math.max(0, scanned - 2); // small overlap for the batch boundary
      for (const btn of findExpandButtons(current.slice(from))) {
        // Full rescans ignore the Set: clicks can get silently lost on
        // heavy pages (handler not attached yet), and a button that's
        // still present and not aria-expanded is unexpanded by definition.
        if (rescanAll || !clicked.has(btn)) {
          btn.click();
          clicked.add(btn);
        }
      }
      scanned = current.length;
      return current.length;
    };

    let count = blocks.length;
    let lastGrowth = Date.now();
    // Google serves batches slower the deeper the list goes, so the wait
    // adapts to the observed time between batches instead of staying at
    // the user's base setting (which acts as the floor).
    let dynamicWait = wait;
    let nudges = 0;

    window.__manicaptLoadState = 'running';

    // Reviews arrive ~10 per batch, so thousands of reviews need
    // thousands of iterations — the cap is only a runaway brake.
    for (let i = 0; i < 5000; i++) {
      // Pause/stop are set by the popup via 'manicapt:captureControl';
      // checked between iterations, so reacting can take a few seconds.
      if (window.__manicaptLoadState === 'paused') {
        // Heartbeat keeps any popup (even one opened later) showing the
        // paused state, and tells it the main buttons may be unlocked.
        let beat = 0;
        while (window.__manicaptLoadState === 'paused') {
          if (beat % 8 === 0) {
            reportProgress(
              `Load paused — ${count}${target ? ' / ' + target : ''} reviews loaded. You can Capture all now.`,
              true,
              true,
            );
          }
          beat++;
          await sleep(300);
        }
        lastGrowth = Date.now(); // paused time must not count as a stall
      }
      if (window.__manicaptLoadState === 'stopped') break;

      expandNew();
      panel.scrollTop = panel.scrollHeight;
      await sleep(dynamicWait);

      const newCount = findReviewBlocks().length;
      if (newCount > count) {
        const interval = Date.now() - lastGrowth;
        dynamicWait = Math.min(
          5000,
          Math.max(wait, Math.round(dynamicWait * 0.7 + interval * 0.3)),
        );
        count = newCount;
        lastGrowth = Date.now();
        nudges = 0;
      }
      if (target && count >= target) break;

      const stalledFor = Date.now() - lastGrowth;
      if (stalledFor > dynamicWait * 2) {
        // Google's lazy loader can stop reacting when the panel is already
        // pinned at the bottom (re-assigning scrollTop fires no scroll
        // event). Cycle through escalating un-stick moves, each followed
        // by a return to the bottom.
        nudges++;
        reportProgress(
          `Stuck at ${count}${target ? ' / ' + target : ''} — un-sticking, attempt ${nudges}…`,
          true,
        );
        if (nudges % 3 === 1) {
          panel.scrollTop = Math.max(0, panel.scrollHeight - panel.clientHeight * 3);
        } else if (nudges % 3 === 2) {
          panel.scrollTop = 0;
        } else {
          const last = findReviewBlocks().at(-1);
          if (last) last.el.scrollIntoView({ block: 'center' });
        }
        await sleep(500);
        panel.scrollTop = panel.scrollHeight;
      }

      // Conclude "no more reviews" only after a long true stall, scaled
      // to the observed pace (45-75s), nudges included.
      if (stalledFor > Math.max(45000, dynamicWait * 15)) break;

      reportProgress(
        `Loading… ${count}${target ? ' / ' + target : ''} reviews, ${clicked.size} expanded` +
          (dynamicWait > wait ? ` — pace ${(dynamicWait / 1000).toFixed(1)}s` : ''),
        true,
      );
    }

    // Final sweep over every block for buttons that arrived late.
    expandNew(true);
    await sleep(400);
    expandNew(true);

    const stopped = window.__manicaptLoadState === 'stopped';
    window.__manicaptLoadState = null;
    const stalled = Boolean(target && count < target);

    // Broadcast the final state: the loop can break before its last
    // progress line prints (stale "538 / 545"), and the popup that
    // started the run may be long closed.
    reportProgress(
      `${stopped ? 'Stopped' : stalled ? 'Stuck' : 'All reviews loaded'} — ` +
        `${count}${target ? ' / ' + target : ''} reviews, ${clicked.size} expanded`,
      false,
    );

    // stalled = gave up short of the page's own total; the popup offers
    // Resume loading for both the stalled and the stopped case.
    return { count, expanded: clicked.size, target, stopped, stalled };
  }

  async function captureAllReviews(reportProgress, captureDelay, startIndex) {
    // Floor of 300ms even if the user tunes lower — below that the
    // captureVisibleTab throttle rejects most calls.
    const delay = Math.max(Number(captureDelay) || 650, 300);
    const blocks = findReviewBlocks();
    if (blocks.length === 0) {
      throw new Error('No review blocks on the page — open the Ulasan tab first.');
    }

    // "Start capture at #" lets a second pass skip reviews already
    // captured before more were loaded; numbering stays global.
    const start = Math.max(1, Math.floor(Number(startIndex) || 1));
    if (start > blocks.length) {
      throw new Error(`Start index ${start} is beyond the ${blocks.length} loaded reviews.`);
    }

    // Clear any red outlines from "Find reviews" so they don't end up in
    // the screenshots.
    for (const block of blocks) {
      block.el.style.outline = '';
    }
    window.__manicaptOutlined = false;

    const slug = businessSlug();
    const folder = slug ? `reviews/${slug}` : 'reviews';
    const dpr = window.devicePixelRatio;
    const pad = Math.max(2, String(blocks.length).length);
    const warnings = [];
    const rows = [];
    let captured = 0;
    let lastProcessed = start - 1;

    window.__manicaptCaptureState = 'running';

    for (let i = start - 1; i < blocks.length; i++) {
      // Pause/stop are set by the popup via 'manicapt:captureControl';
      // checked between blocks, so reacting can take up to ~1s.
      if (window.__manicaptCaptureState === 'paused') {
        let beat = 0;
        while (window.__manicaptCaptureState === 'paused') {
          if (beat % 8 === 0) {
            reportProgress(`Capture paused — ${captured} / ${blocks.length} captured`, true, true);
          }
          beat++;
          await sleep(300);
        }
      }
      if (window.__manicaptCaptureState === 'stopped') break;

      reportProgress(`Capturing ${i + 1} / ${blocks.length}…`, true);
      lastProcessed = i + 1;

      blocks[i].el.scrollIntoView({ block: 'center' });
      await sleep(400); // let the panel finish rendering before measuring

      // Backstop for clicks lost during loading: if this block still has
      // an unexpanded "Lainnya", expand it now, before the screenshot.
      const stragglers = findExpandButtons([blocks[i]]);
      if (stragglers.length > 0) {
        for (const btn of stragglers) btn.click();
        await sleep(300);
      }

      // Measure at capture time — heights changed after expansion.
      const r = blocks[i].el.getBoundingClientRect();
      const nameSlug = slugify(blocks[i].name);
      const num = String(i + 1).padStart(pad, '0');
      const basename = `review_${num}${nameSlug ? '_' + nameSlug : ''}.png`;
      const filename = `${folder}/${basename}`;

      // Extract the CSV row while the block is in view and expanded.
      // image_file is the bare filename since the CSV sits in the same folder.
      rows.push(extractReviewData(blocks[i], i + 1, basename));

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

    // Download the CSV for whatever was processed — a stopped run still
    // gets rows for the reviews it captured. Partial runs (range capture
    // or stopped early) get a range-tagged filename so multiple passes
    // over one business don't look interchangeable.
    let csvSaved = false;
    if (rows.length > 0) {
      const partial = stopped || start > 1 || lastProcessed < blocks.length;
      const rangeTag = partial
        ? `_${String(start).padStart(pad, '0')}-${String(lastProcessed).padStart(pad, '0')}`
        : '';
      const csvResponse = await chrome.runtime.sendMessage({
        type: 'manicapt:downloadCsv',
        csv: buildCsv(rows),
        filename: `${folder}/reviews_${slug || 'export'}${rangeTag}.csv`,
      });
      if (csvResponse && csvResponse.ok) csvSaved = true;
      else warnings.push(`CSV: ${csvResponse ? csvResponse.error : 'no response from background'}`);
    }

    if (warnings.length) console.warn('[manicapt] capture warnings:', warnings);
    reportProgress(
      `${stopped ? 'Stopped' : 'Done'} — captured ${captured} / ${blocks.length}`,
      false,
    );
    return { captured, total: blocks.length, warnings, stopped, csvSaved };
  }

  function reportProgress(text, capturing = false, paused = false) {
    // The popup may be closed mid-run; dropped messages are fine. The
    // `capturing` flag tells the popup whether to show pause/stop buttons;
    // `paused` unlocks the main buttons so jobs can interleave.
    chrome.runtime
      .sendMessage({ type: 'manicapt:progress', text, capturing, paused })
      .catch(() => {});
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
      // Interleaving is only safe when the other job is paused — two live
      // loops would fight over the same scrollbar.
      if (window.__manicaptCapturing && window.__manicaptCaptureState !== 'paused') {
        sendResponse({ error: 'Capture is running — pause or stop it first.' });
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
      // Interleaving is only safe when the other job is paused — two live
      // loops would fight over the same scrollbar.
      if (window.__manicaptScrolling && window.__manicaptLoadState !== 'paused') {
        sendResponse({ error: 'Loading is running — pause or stop it first.' });
        return;
      }
      window.__manicaptCapturing = true;

      captureAllReviews(reportProgress, message.captureDelay, message.startIndex)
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
      // Controls whichever long job is running — capture or load.
      const stateKey = window.__manicaptCapturing
        ? '__manicaptCaptureState'
        : window.__manicaptScrolling
          ? '__manicaptLoadState'
          : null;
      if (!stateKey) {
        sendResponse({ error: 'Nothing is running.' });
        return;
      }
      if (message.action === 'pause') window[stateKey] = 'paused';
      if (message.action === 'resume') window[stateKey] = 'running';
      if (message.action === 'stop') window[stateKey] = 'stopped';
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
