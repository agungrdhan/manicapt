# Project: Review Capturer — Chrome Extension

## What we are building

A Chrome extension (Manifest V3, plain JavaScript, **no build step, no frameworks, no dependencies**) that captures pixel-perfect screenshots of individual Google Maps reviews.

The user (me) manually navigates to a business page on Google Maps and opens the Reviews ("Ulasan") tab. The extension then automates the tedious part:

1. Finds every review block in the reviews panel.
2. Auto-scrolls the panel to lazy-load all reviews.
3. Expands every truncated review by clicking its "Selengkapnya" / "More" / "Lainnya" button.
4. Captures each review block as its own cropped PNG screenshot.
5. Downloads the images as `review_01.png`, `review_02.png`, etc.

The UI language of my Google Maps is Indonesian, but the tool must work for both Indonesian and English UI labels.

## Why a Chrome extension (design constraints — do not change these)

- It must run inside my real, logged-in browser session. No headless browsers, no Playwright/Puppeteer, no automation that Google could fingerprint as a bot.
- Screenshots must be **real pixels from the rendered page** (via `chrome.tabs.captureVisibleTab`), NOT a DOM re-render. Never use html2canvas or similar libraries — they mangle Google's styling.
- Plain JS only. I want to read and tweak every file myself. I am a beginner-to-junior programmer, so keep code simple, well-commented, and explain what each part does when you write it.

## File structure

```
review-capturer/
├── manifest.json      # MV3 manifest
├── popup.html         # Minimal UI: status text + "Capture all reviews" button
├── popup.js           # UI logic; orchestrates via messages
├── background.js      # Service worker: captureVisibleTab + crop + download
└── content.js         # Injected into Google Maps: DOM work (find, scroll, expand, measure)
```

## Key technical knowledge (use this, don't rediscover it)

### Targeting review blocks
- Each review block on Google Maps carries a `data-review-id` attribute. Use `[data-review-id]` as the primary selector. Do NOT rely on Google's obfuscated class names (like `jftiEf`) as the main anchor — they change between deployments. Class names may be used only as fallbacks.
- Some DOM layouts nest two elements with the same `data-review-id` — deduplicate by ID and pick the outermost element that contains the full visual block (avatar, name, stars, text).

### The scrollable reviews panel
- Reviews live inside a scrollable `<div>` panel (the left-side feed on desktop Maps), NOT the window. Find the scrollable ancestor of the review blocks (an element with `scrollHeight > clientHeight`, often `[role="main"]` descendant).
- Lazy loading: scroll the panel to the bottom repeatedly (`panel.scrollTop = panel.scrollHeight`), wait ~800ms, re-count `[data-review-id]` elements. Stop when the count is stable across 2–3 consecutive attempts, or when a user-configurable max (default: all loaded reviews) is reached.

### Expanding truncated reviews
- Truncated reviews contain an expand button. Match it inside each block by:
  - `button` whose visible text is "Selengkapnya", "Lainnya", or "More", OR
  - `button[aria-label]` containing "See more" / "Selengkapnya" / "Lainnya", OR
  - the known fallback class `button.w8nwRe`.
- Keep the label list easy to extend (a single array of strings like `["Selengkapnya", "Lainnya", "More", "See more"]`) so new labels can be added in one place.
- Click each one, wait ~150–300ms between clicks. After expanding, the block's height changes — always re-measure `getBoundingClientRect()` AFTER all expansions, at capture time.

### Capturing (the critical part)
- `chrome.tabs.captureVisibleTab()` can only be called from the **background service worker or popup**, NEVER from the content script. Architecture:
  1. `content.js` scrolls a review block into view (`block.scrollIntoView({block: "center"})`), waits ~400ms for rendering, measures `getBoundingClientRect()`, and sends `{rect, devicePixelRatio, index, reviewerName}` to `background.js` via `chrome.runtime.sendMessage`.
  2. `background.js` calls `captureVisibleTab({format: "png"})`, draws the data URL onto an `OffscreenCanvas`, and crops to the rect. **Multiply all rect coordinates and dimensions by `devicePixelRatio`** — forgetting this produces misaligned crops on scaled displays.
  3. `background.js` converts the cropped canvas to a data URL and downloads via `chrome.downloads.download()` into a subfolder, e.g. `reviews/<business-name>/review_01.png`.
- **Rate limit:** Chrome throttles `captureVisibleTab` (roughly 2 calls/second). Add a delay of at least ~600ms between captures, and handle the "exceeds MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND" error by waiting and retrying once.
- Tall reviews: if an expanded block is taller than the viewport, v1 should capture what fits and log a warning with the review index. Viewport-slicing + stitching is a later phase, not v1.

### Manifest essentials
- `"manifest_version": 3`
- Permissions: `"activeTab"`, `"scripting"`, `"downloads"`, `"tabs"`
- Host permissions: `"https://www.google.com/*"` (Maps lives under google.com/maps; also include regional domains pattern if needed later)
- Content script matched to `https://www.google.com/maps/*`
- `background.service_worker: "background.js"`

## UX behavior

- Popup shows: number of review blocks currently detected, a "Scan & highlight" button (draws/removes a red outline on each detected block — my visual confirmation step), and a "Capture all" button.
- During capture: show progress in the popup ("Capturing 7 / 32…"). Content script may also show a small floating progress badge on the page.
- Filenames: `review_<NN>_<reviewer-name-slug>.png` (sanitize the name: lowercase, ASCII, dashes, max ~30 chars; fall back to index only).
- If the user is not on a Google Maps page, the popup says so instead of failing silently.

## Workflow rules (important — follow these every session)

1. **Build incrementally, one phase at a time.** After each phase, STOP and tell me exactly how to test it in the browser. Do not start the next phase until I confirm the current one works.
2. Initialize git at the start. After each confirmed working phase, make a commit with a clear message.
3. When something breaks, I will paste the error or describe the behavior. Fix the smallest thing that solves it; don't refactor unrelated code.
4. Keep each file small and readable. Comment the "why", not just the "what".
5. Remind me to reload the extension at `chrome://extensions` after every code change.

## Build phases

- **Phase 1 — Skeleton.** manifest.json + popup + content script + background worker. Popup button sends a ping; content script replies and logs "connected" in the page console. Test: see the log on a Maps page.
- **Phase 2 — Detect & highlight.** Find `[data-review-id]` blocks (deduplicated), show count in popup, toggle red outlines. Test: outlines wrap each full review correctly.
- **Phase 3 — Auto-scroll.** Scroll the reviews panel until the count stabilizes; popup shows live count. Test: count matches the business's review total (or grows substantially).
- **Phase 4 — Expand all.** Click every expand button (Selengkapnya / Lainnya / More) with delays. Test: no truncated reviews remain visible.
- **Phase 5 — Capture loop.** Per-block scroll-into-view → measure → captureVisibleTab → crop (devicePixelRatio-aware) → download with progress. Test: PNGs in Downloads match each review block exactly, full expanded text included.
- **Phase 6 — Polish.** Filename slugs, business-name subfolder, error handling, retry on rate limit, "not on Maps" guard, small delay tuning controls in the popup.

## Out of scope (do not build unless I ask)

- Automating the Google search / navigation to the business page (I do that manually on purpose).
- Headless or background operation.
- Stitching captures for reviews taller than the viewport (note it, skip it).
- Uploading images anywhere; local downloads only.