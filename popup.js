const statusEl = document.getElementById('status');
const namesEl = document.getElementById('names');
const buttons = document.querySelectorAll('button');

async function injectAndSend(type) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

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

  const response = await chrome.tabs.sendMessage(tab.id, { type });
  if (!response) throw new Error('Content script gave no response — check the page console.');
  if (response.error) throw new Error(`Page error: ${response.error}`);
  return response;
}

async function run(type, handler) {
  namesEl.textContent = '';
  buttons.forEach((b) => (b.disabled = true));
  try {
    handler(await injectAndSend(type));
  } catch (err) {
    statusEl.textContent = err.message;
  } finally {
    buttons.forEach((b) => (b.disabled = false));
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
    statusEl.textContent = `All reviews loaded: ${response.count}`;
  });
});

document.getElementById('expand').addEventListener('click', () => {
  statusEl.textContent = 'Expanding…';
  run('manicapt:expandAll', (response) => {
    statusEl.textContent = `Clicked ${response.clicked} "Lainnya" buttons`;
  });
});

document.getElementById('capture').addEventListener('click', () => {
  statusEl.textContent = 'Capturing…';
  run('manicapt:captureAll', (response) => {
    statusEl.textContent = `Captured ${response.captured} / ${response.total}`;
    if (response.warnings.length) {
      namesEl.textContent = response.warnings.join('\n');
    }
  });
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'manicapt:progress') {
    statusEl.textContent = message.text;
  }
});
