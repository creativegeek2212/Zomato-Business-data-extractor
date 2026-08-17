(() => {
  if (globalThis.__partnerDataExporterBridge) return;
  globalThis.__partnerDataExporterBridge = true;

  let lastState = {
    running: false,
    phase: 'ready',
    message: 'Ready.',
    completed: 0,
    total: 0,
    percent: 0,
  };

  const readPageState = () => {
    try {
      return JSON.parse(document.documentElement.getAttribute('data-pde-status') || '{}');
    } catch {
      return {};
    }
  };

  const notify = () => {
    lastState = { ...lastState, ...readPageState() };
    chrome.runtime.sendMessage({ type: 'pde:state', state: lastState }).catch(() => {});
  };

  document.addEventListener('pde:status', notify);

  document.addEventListener('pde:download-request', event => {
    const node = event.target;
    if (!(node instanceof Element) || !node.hasAttribute('data-pde-download-request')) return;
    let request = {};
    try { request = JSON.parse(node.textContent || '{}'); } catch {}
    const requestId = node.getAttribute('data-pde-download-request');
    if (!requestId || typeof request.url !== 'string' || typeof request.filename !== 'string') {
      node.setAttribute('data-pde-download-result', JSON.stringify({ ok: false, error: 'Malformed download request.' }));
      node.dispatchEvent(new Event('pde:download-result'));
      return;
    }
    (async () => {
      const started = await chrome.runtime.sendMessage({ type: 'pde:download-remote', url: request.url, filename: request.filename });
      if (!started?.ok) return started || { ok: false, error: 'Chrome did not start the download.' };
      const deadline = Date.now() + 15 * 60 * 1000;
      while (Date.now() < deadline) {
        if (!node.isConnected) {
          await chrome.runtime.sendMessage({ type: 'pde:download-cancel', downloadId: started.downloadId, downloadToken: started.downloadToken }).catch(() => {});
          return { ok: false, error: 'Download cancelled.' };
        }
        const status = await chrome.runtime.sendMessage({ type: 'pde:download-status', downloadId: started.downloadId, downloadToken: started.downloadToken });
        if (!status?.ok) return status;
        if (status.state === 'complete') return { ok: true, downloadId: started.downloadId };
        if (status.state === 'interrupted') return { ok: false, error: status.error || 'Download was interrupted.' };
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
      await chrome.runtime.sendMessage({
        type: 'pde:download-cancel',
        downloadId: started.downloadId,
        downloadToken: started.downloadToken,
      }).catch(() => {});
      return { ok: false, error: 'Download did not complete within 15 minutes.' };
    })()
      .then(result => {
        node.setAttribute('data-pde-download-result', JSON.stringify(result || { ok: false, error: 'No download response.' }));
        node.dispatchEvent(new Event('pde:download-result'));
      })
      .catch(error => {
        node.setAttribute('data-pde-download-result', JSON.stringify({ ok: false, error: error.message }));
        node.dispatchEvent(new Event('pde:download-result'));
      });
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'pde:get-state') {
      lastState = { ...lastState, ...readPageState() };
      sendResponse({ ok: true, state: lastState });
      return false;
    }
    if (message?.type === 'pde:start') {
      document.documentElement.setAttribute('data-pde-job', JSON.stringify(message.job || {}));
      document.dispatchEvent(new Event('pde:start'));
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === 'pde:cancel') {
      document.dispatchEvent(new Event('pde:cancel'));
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });

  notify();
})();
