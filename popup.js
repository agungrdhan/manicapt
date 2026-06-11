const statusEl = document.getElementById('status');
const namesEl = document.getElementById('names');
const controlsEl = document.getElementById('controls');
const pauseBtn = document.getElementById('pause');
const mainButtons = ['find', 'loadAll', 'capture'].map((id) => document.getElementById(id));

let paused = false;

async function activeTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab.id;
}

async function injectAndSend(type) {
  const tabId = await activeTabId();

  if (!chrome.scripting) {
    throw new Error('Reload the extension at chrome://extensions — its manifest changed.');
  }

  // Always inject fresh from disk so the tab can never run a stale copy
  // of content.js; the script replaces its own old handler, so repeat
  // injection is safe.
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content.js'],
  });

  const response = await chrome.tabs.sendMessage(tabId, { type });
  if (!response) throw new Error('Content script gave no response — check the page console.');
  if (response.error) throw new Error(`Page error: ${response.error}`);
  return response;
}

async function run(type, handler) {
  namesEl.textContent = '';
  mainButtons.forEach((b) => (b.disabled = true));
  try {
    handler(await injectAndSend(type));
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
    const response = await chrome.tabs.sendMessage(await activeTabId(), {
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

document.getElementById('find').addEventListener('click', () => {
  run('manicapt:findReviews', (response) => {
    statusEl.textContent = `Found ${response.count} review blocks`;
    namesEl.textContent = response.names.join('\n');
  });
});

document.getElementById('loadAll').addEventListener('click', () => {
  statusEl.textContent = 'Scrolling…';
  run('manicapt:loadAllReviews', (response) => {
    statusEl.textContent = `All reviews loaded: ${response.count} (${response.expanded} expanded)`;
  });
});

document.getElementById('capture').addEventListener('click', () => {
  statusEl.textContent = 'Capturing…';
  showControls(true);
  run('manicapt:captureAll', (response) => {
    statusEl.textContent = `${response.stopped ? 'Stopped' : 'Captured'} ${response.captured} / ${response.total}`;
    if (response.warnings.length) {
      namesEl.textContent = response.warnings.join('\n');
    }
  });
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
    // reopened mid-capture.
    showControls(Boolean(message.capturing));
  }
});
