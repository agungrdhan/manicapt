# Project: Review Capturer — Chrome Extension

## What we are building

A Chrome extension (Manifest V3, plain JavaScript, **no build step, no frameworks, no dependencies**) that captures pixel-perfect screenshots of individual Google Maps reviews.

The user (me) manually navigates to a business page on Google Maps and opens the Reviews ("Ulasan") tab. The extension then automates the tedious part:

1. Finds every review block in the reviews panel.
2. Auto-scrolls the panel to lazy-load all reviews, expanding truncated reviews ("Selengkapnya" / "Lainnya" / "More") as it goes — one combined action.
3. Captures each review block as its own cropped PNG screenshot (including reviews taller than the viewport, in one piece).
4. Downloads the images as `review_01.png`, `review_02.png`, etc.
5. Extracts each review's structured data (name, rating, date, full text, owner reply) from the DOM and downloads a `reviews.csv` — one row per review, linked to its image filename. *(Phase 7, not built yet)*

The UI language of my Google Maps is Indonesian, but the tool must work for both Indonesian and English UI labels.

## Why a Chrome extension (design constraints — do not change these)

- It must run inside my real, logged-in browser session. No headless browsers, no Playwright/Puppeteer, no automation that Google could fingerprint as a bot. (The `chrome.debugger` tall-capture path is an accepted exception: it briefly shows Chrome's "started debugging" banner but stays inside my real session.)
- Screenshots must be **real pixels from the rendered page** (via `chrome.tabs.captureVisibleTab`, or a DevTools-protocol screenshot for tall reviews), NOT a DOM re-render. Never use html2canvas or similar libraries — they mangle Google's styling.
- Plain JS only. I want to read and tweak every file myself. I am a beginner-to-junior programmer, so keep code simple, well-commented, and explain what each part does when you write it.

## File structure

```
manicapt/
├── manifest.json      # MV3 manifest
├── popup.html         # Minimal UI: action buttons + status text + pause/stop controls
├── popup.js           # UI logic; injects content.js and orchestrates via messages
├── background.js      # Service worker: capture + crop + download (normal & tall paths)
└── content.js         # Injected into Google Maps: DOM work (find, scroll, expand, measure)
```

## Key technical knowledge (use this, don't rediscover it)

### Content script injection (lesson learned the hard way)
- There is **no declared `content_scripts` entry** in the manifest. The popup injects `content.js` fresh from disk via `chrome.scripting.executeScript` on **every** click. Reason: declared content scripts freeze at page-load time, so after editing files the tab runs stale code while the popup runs new code — this produced confusing "undefined response" bugs during development. Do not reintroduce declared content scripts.
- `content.js` is wrapped in an IIFE (re-evaluation in the shared isolated world must not collide on top-level `const`) and swaps its previous message handler via `window.__manicaptHandler` instead of guarding with a boolean (booleans survive extension reloads and block re-registration).
- Message types are namespaced (`manicapt:*`) so stale listeners from old script copies ignore them.
- Async `sendResponse` requires `return true` from the listener — forgetting it makes the sender resolve `undefined`.

### Targeting review blocks
- Each review block is a `<div>` carrying **both** `data-review-id` and `aria-label` (the aria-label is the reviewer's display name — free data for filenames/CSV). Selector: `div[data-review-id][aria-label]`.
- Child elements (e.g. the ⋮ menu button) can repeat the same `data-review-id` — deduplicate by ID and keep only the outermost element (one whose ancestors have no `data-review-id`).
- Do NOT rely on Google's obfuscated class names (like `jftiEf`) as the main anchor — they change between deployments. Class names may be used only as commented fallbacks.

### The scrollable reviews panel (and surviving 8,000-review lists)
- Reviews live inside a scrollable `<div>` panel (the left-side feed on desktop Maps), NOT the window. Find it by walking up from a review block to the first ancestor with computed `overflow-y: auto|scroll` and `scrollHeight > clientHeight`.
- Lazy loading: scroll the panel to the bottom repeatedly (`panel.scrollTop = panel.scrollHeight`), re-count review blocks. Batches arrive ~10 at a time and **get slower the deeper the list goes**, so:
  - **Target count**: parse the business total ("8.006 ulasan" / "8,006 reviews") from the page — take the *largest* match (reviewer subtitles contain small "3 ulasan" counts). Finish when reached; report "N of ~target" when not.
  - **Dynamic pace**: adapt the wait to the observed time between batches (EMA, floored at the user's Scroll-wait setting, capped 5s).
  - **Un-stick nudges**: when the panel is pinned at the bottom, re-assigning `scrollTop` fires no scroll event and the lazy loader stalls. Cycle escalating moves — a few screens up, jump to top, re-center the last block — each followed by a return to the bottom.
  - **Stall budget**: declare "no more reviews" only after 45–75s (scaled to pace) of zero growth, nudges included. Iteration cap 5000 as a runaway brake.
  - **Resumable by construction**: loaded blocks stay in the DOM, so re-running the loader continues from the current count. The popup offers **Resume loading** after a stuck/stopped run; the loop first scrolls the last loaded block into view (this also makes "un-stick it by scrolling manually, then resume" work).
- **Expansion happens during the scroll loop** ("Load & expand reviews" button): each iteration scans only newly arrived blocks (full rescans of thousands of blocks made the loop crawl), tracked in a `Set` so no button is clicked twice; buttons with `aria-expanded="true"` are skipped so re-runs can't collapse what a previous run expanded. A full final sweep catches stragglers.

### Expanding truncated reviews
- Primary match: `button` whose `jsaction` contains `review.expandReview` (Google's own handler hook, language-independent).
- Fallback: button label in `["lainnya", "selengkapnya", "more", "see more"]` (lowercase-trimmed match; keep this list easy to extend).
- Search only **inside** review blocks, so other "Lainnya" UI on the page (menus, filter chips) is never clicked.
- After expanding, block heights change — always re-measure `getBoundingClientRect()` at capture time, never earlier.

### Capturing (the critical part)
- `chrome.tabs.captureVisibleTab()` can only be called from the **background service worker or popup**, NEVER from the content script. Architecture:
  1. `content.js` clears the red debug outlines, scrolls a review block into view (`scrollIntoView({block: "center"})`), waits ~400ms for rendering, measures `getBoundingClientRect()`, pads it ±12px vertically (`CAPTURE_PADDING` — breathing room; the inter-review spacer is 16px so this stays in whitespace), clamps to the viewport, and sends `{rect, dpr, filename}` to `background.js`.
  2. `background.js` calls `captureVisibleTab({format: "png"})`, draws onto an `OffscreenCanvas`, and crops to the rect. **Multiply all rect coordinates and dimensions by `devicePixelRatio`** — forgetting this produces misaligned crops on scaled displays.
  3. Service workers have no `URL.createObjectURL` — convert the cropped blob to a base64 data URL in chunks (spreading a whole Uint8Array into `String.fromCharCode` overflows the call stack), then `chrome.downloads.download()` into `reviews/`.
- **Rate limit:** Chrome throttles `captureVisibleTab` to ~2 calls/second. The content script sleeps 650ms between blocks; the background additionally catches `MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND`, waits 1s, and retries once.
- **Tall reviews** (block + padding > viewport − 240px, the floating panel header zone): captured in **one piece** via `chrome.debugger` — attach, `Emulation.setDeviceMetricsOverride` to a viewport tall enough for the whole block (cap 8000px), re-measure, `Page.captureScreenshot` clipped to the block at `scale: dpr`, then restore and detach. No stitching needed. On any failure it falls back to capturing the visible part and adds a warning. Expect the "started debugging" banner and a visible page jump during these.
- **Pause / Resume / Stop — both jobs:** the popup sends `manicapt:captureControl`; the content script routes it to whichever job is active (capture first, else load). Loops check their state flag between iterations. State lives in the page, so controls survive the popup closing and reopening; **paused jobs heartbeat a progress message every ~2.5s** so a reopened popup shows the right controls and label. A stopped run keeps everything already downloaded/loaded.
- **Interleaving:** starting one job while the other is *actively* running is rejected ("pause or stop it first" — two loops would fight over the scrollbar), but while one is **paused** the main buttons unlock and the other may run. Canonical flow: pause a long load → Capture all the loaded blocks → Resume the load → finish → capture the rest.
- **Capture ranges:** the popup's "Start capture at #" field (default 1) makes a second pass skip already-captured reviews; PNG numbering stays global. Partial captures (range start, or stopped early) download a **range-tagged CSV** (`reviews_<slug>_0001-5278.csv`); only a complete single pass uses the plain name.
- Scrolling past reviews containing videos can autoplay them, which hijacks the OS media session (pauses the user's music/YouTube elsewhere). Pause/stop releases it; muting the site helps.

### Manifest essentials
- `"manifest_version": 3`
- Permissions: `"activeTab"`, `"scripting"`, `"downloads"`, `"tabs"`, `"debugger"`
- Host permissions: `"https://www.google.com/*"`, `"https://www.google.co.id/*"` (add regional domains as needed)
- `background.service_worker: "background.js"`
- No `content_scripts` entry — see "Content script injection" above.

### Data extraction (Phase 7)
- Extract these fields from each review block's DOM, in this column order:
  1. `index` — capture order number (matches the image filename number).
  2. `image_file` — the PNG filename for this review (links spreadsheet rows to screenshots).
  3. `reviewer_name` — visible reviewer display name (already available: the block's `aria-label`).
  4. `rating` — numeric 1–5. Do NOT try to count star icons visually; read the rating element's `aria-label` (e.g. "5 bintang", "Bintang 5", "5 stars") and parse the number from it.
  5. `date` — the relative date text exactly as shown (e.g. "2 bulan lalu", "a year ago"). Do not attempt to convert to absolute dates in v1.
  6. `review_text` — the FULL expanded review text (extraction must run after expansion). Empty string if the review is rating-only.
  7. `owner_reply` — text of the owner's response ("Tanggapan dari pemilik") if present, else empty.
  8. `local_guide` — "yes"/"no" if the reviewer shows a Local Guide badge.
  9. `photo_count` — number of photos attached to the review (0 if none; visible thumbnails, a "+3" overflow tile counts as one).
  10. Detail metric columns — the per-review metadata Google shows below the text, standardized across Indonesian/English labels: `service_type` (Jenis pesanan), `meal_type`, `price_per_person` (Tarif per orang), `food_rating`/`service_rating`/`atmosphere_rating` (Makanan/Layanan/Suasana 1–5), `noise_level`, `group_size`, `wait_time`, `dietary_restrictions`, `vegetarian_options`, `seating_type`, `recommended_dishes`, `parking_space`, `parking_options`, `parking`, `kid_friendliness`, `wheelchair_accessibility`, plus `other_details` as the catch-all for unrecognized labels (never silently drop a metric). These come in two visual shapes — inline "Makanan: 5" and key-line/value-line pairs — parsed from the block's visible text (English "Service" is ambiguous: numeric value → rating, otherwise type). Most reviews fill only a few of these; empty is normal.
- Owner reply ("Tanggapan dari pemilik" / "Response from the owner") is located by its header **text**, not classes: the smallest element starting with the header phrase is the reply container; strip the header and relative-date lines from its text.
- Selector strategy: same philosophy as review blocks — prefer stable attributes (`aria-label`, `data-*`) over obfuscated class names; class names only as commented fallbacks.
- CSV details: UTF-8 with BOM (so Excel renders Indonesian text and emoji correctly), proper escaping of commas/quotes/newlines inside review text, header row included. Filename: `reviews_<business-name-slug>.csv`, downloaded into the same subfolder as the images.
- If a field can't be found for a block, write an empty value and log a console warning with the review index — never crash the whole run over one bad block.

## UX behavior

- Current popup: **Find reviews** (count + names list + red outline toggle), **Load & expand reviews** (combined scroll + expand with live progress, target-aware "5278 / 8006 — pace 2.4s"), **Resume loading** (appears after a stuck/stopped load), **Capture all** (live progress). Pause/Resume + Stop controls appear while either job runs. Settings: Scroll wait, Capture delay (persisted), Start capture at # (per-popup).
- Reloading the extension while a loop is running orphans it — Stop first, reload, then Resume loading (loaded blocks survive in the DOM).
- Outlines are drawn by "Find reviews" and automatically cleared before capturing so they never appear in screenshots. (A true outline *toggle* is Phase 6 polish.)
- Errors surface in the popup with real messages (page-side exceptions are caught and forwarded) — never fail silently, including the "not on a Maps page" case.
- Planned for Phase 6: filenames `review_<NN>_<reviewer-name-slug>.png` (sanitize: lowercase, ASCII, dashes, max ~30 chars; fall back to index only), business-name subfolder, delay tuning controls.

## Workflow rules (important — follow these every session)

1. **Build incrementally, one phase at a time.** After each phase, STOP and tell me exactly how to test it in the browser. Do not start the next phase until I confirm the current one works.
2. Initialize git at the start. After each confirmed working phase, make a commit with a clear message.
3. When something breaks, I will paste the error or describe the behavior. Fix the smallest thing that solves it; don't refactor unrelated code.
4. Keep each file small and readable. Comment the "why", not just the "what".
5. Remind me to reload the extension at `chrome://extensions` after every code change.

## Build phases

- **Phase 1 — Skeleton.** ✅ Done. Popup pings, content script replies, "connected" logged.
- **Phase 2 — Detect & highlight.** ✅ Done. `div[data-review-id][aria-label]` blocks, deduplicated, count + reviewer names in popup, red outlines.
- **Phase 3 — Auto-scroll.** ✅ Done. Panel scrolls until count stable; live count in popup.
- **Phase 4 — Expand all.** ✅ Done, and later merged into Phase 3's loop (one "Load & expand reviews" button).
- **Phase 5 — Capture loop.** ✅ Done. Scroll-into-view → measure (±12px padding) → capture → dpr-aware crop → download with progress. Plus: Pause/Resume/Stop controls and one-piece tall-review capture via `chrome.debugger`.
- **Phase 6 — Polish.** Filename slugs, business-name subfolder, "not on Maps" guard polish, outline toggle, delay tuning controls in the popup.
- **Phase 7 — Data extraction & CSV export.** While iterating the review blocks (during the capture loop, after expansion), also extract structured data from each block's DOM and download a `reviews.csv` at the end. See the "Data extraction" section above for field details. Test: open the CSV in Excel/Google Sheets — one row per review, fields match the screenshots, special characters (commas, quotes, newlines, emoji) intact.

## Out of scope (do not build unless I ask)

- Automating the Google search / navigation to the business page (I do that manually on purpose).
- Headless or background operation.
- Uploading images anywhere; local downloads only.
