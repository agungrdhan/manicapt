const statusEl = document.getElementById('status');
const namesEl = document.getElementById('names');
const controlsEl = document.getElementById('controls');
const pauseBtn = document.getElementById('pause');
const resumeBtn = document.getElementById('resumeLoad');
const mainButtons = ['find', 'loadAll', 'resumeLoad', 'capture'].map((id) =>
  document.getElementById(id),
);

let paused = false;

// --- tunable delays, persisted across popup openings ---

const DEFAULTS = { scrollWait: 800, captureDelay: 650 };
const settingInputs = {
  scrollWait: document.getElementById('scrollWait'),
  captureDelay: document.getElementById('captureDelay'),
};

chrome.storage.local.get(DEFAULTS).then((saved) => {
  for (const [key, input] of Object.entries(settingInputs)) {
    input.value = saved[key];
  }
});

for (const [key, input] of Object.entries(settingInputs)) {
  input.addEventListener('change', () => {
    chrome.storage.local.set({ [key]: Number(input.value) || DEFAULTS[key] });
  });
}

function setting(key) {
  return Number(settingInputs[key].value) || DEFAULTS[key];
}

// --- talking to the page ---

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function injectAndSend(message) {
  const tab = await activeTab();

  if (!/^https:\/\/www\.google\.[a-z.]+\/maps\//.test(tab.url || '')) {
    throw new Error('This is not a Google Maps page — open a business and its Ulasan tab first.');
  }
  if (!chrome.scripting) {
    throw new Error('Reload the extension at chrome://extensions — its manifest changed.');
  }

  // Always inject fresh from disk so the tab can never run a stale copy
  // of content.js; the script replaces its own old handler, so repeat
  // injection is safe.
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files: ['content.js'],
  });

  const response = await chrome.tabs.sendMessage(tab.id, message);
  if (!response) throw new Error('Content script gave no response — check the page console.');
  if (response.error) throw new Error(`Page error: ${response.error}`);
  return response;
}

async function run(message, handler) {
  namesEl.textContent = '';
  mainButtons.forEach((b) => (b.disabled = true));
  try {
    handler(await injectAndSend(message));
  } catch (err) {
    statusEl.textContent = err.message;
  } finally {
    mainButtons.forEach((b) => (b.disabled = false));
    showControls(false);
  }
}

function showControls(visible) {
  controlsEl.style.display = visible ? 'flex' : 'none';
  if (!visible) {
    paused = false;
    pauseBtn.textContent = 'Pause';
  }
}

// Pause/resume/stop talk to the capture loop already running in the page,
// so no injection here — just a direct message.
async function sendControl(action) {
  try {
    const response = await chrome.tabs.sendMessage((await activeTab()).id, {
      type: 'manicapt:captureControl',
      action,
    });
    if (response && response.error) statusEl.textContent = response.error;
    return response && response.ok;
  } catch (err) {
    statusEl.textContent = err.message;
    return false;
  }
}

// --- buttons ---

document.getElementById('find').addEventListener('click', () => {
  run({ type: 'manicapt:findReviews' }, (response) => {
    if (response.outlined) {
      statusEl.textContent = `Found ${response.count} review blocks (outlined)`;
      namesEl.textContent = response.names.join('\n');
    } else {
      statusEl.textContent = `Outlines removed (${response.count} blocks)`;
    }
  });
});

function startLoad() {
  statusEl.textContent = 'Scrolling…';
  resumeBtn.style.display = 'none';
  showControls(true);
  run(
    { type: 'manicapt:loadAllReviews', scrollWait: setting('scrollWait') },
    (response) => {
      const ofTarget = response.target ? ` of ~${response.target}` : '';
      const tally = `${response.count}${ofTarget} (${response.expanded} expanded)`;
      if (response.stopped) {
        statusEl.textContent = `Stopped at ${tally}. Click Resume loading to continue.`;
        resumeBtn.style.display = 'block';
      } else if (response.stalled) {
        statusEl.textContent =
          `Stuck at ${tally}. Scroll the reviews panel manually until new ` +
          'reviews appear, then click Resume loading.';
        resumeBtn.style.display = 'block';
      } else {
        statusEl.textContent = `All reviews loaded: ${tally}`;
      }
    },
  );
}

document.getElementById('loadAll').addEventListener('click', startLoad);
resumeBtn.addEventListener('click', startLoad);

document.getElementById('capture').addEventListener('click', () => {
  statusEl.textContent = 'Capturing…';
  showControls(true);
  run(
    {
      type: 'manicapt:captureAll',
      captureDelay: setting('captureDelay'),
      startIndex: Number(document.getElementById('captureStart').value) || 1,
    },
    (response) => {
      const csvNote = response.csvSaved ? ' — CSV saved' : '';
      statusEl.textContent = `${response.stopped ? 'Stopped' : 'Captured'} ${response.captured} / ${response.total}${csvNote}`;
      if (response.warnings.length) {
        namesEl.textContent = response.warnings.join('\n');
      }
    },
  );
});

pauseBtn.addEventListener('click', async () => {
  if (await sendControl(paused ? 'resume' : 'pause')) {
    paused = !paused;
    pauseBtn.textContent = paused ? 'Resume' : 'Pause';
  }
});

document.getElementById('stop').addEventListener('click', () => {
  statusEl.textContent = 'Stopping…';
  sendControl('stop');
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'manicapt:progress') {
    statusEl.textContent = message.text;
    // Keeps the controls in sync even if the popup was closed and
    // reopened mid-run (jobs heartbeat while paused).
    controlsEl.style.display = message.capturing ? 'flex' : 'none';
    if (message.capturing) {
      paused = Boolean(message.paused);
      pauseBtn.textContent = paused ? 'Resume' : 'Pause';
      // While a job is paused the main buttons unlock, so another job
      // can interleave (e.g. capture while loading is paused).
      mainButtons.forEach((b) => (b.disabled = !paused));
    } else {
      paused = false;
      pauseBtn.textContent = 'Pause';
    }
  }
});
