'use strict';

importScripts('core.js', 'license-config.js', 'license-client.js');

const downloadRecordKey = 'pdeDownloadRecords';

async function downloadRecords() {
  const stored = await chrome.storage.session.get(downloadRecordKey);
  const records = stored[downloadRecordKey];
  return records && typeof records === 'object' ? records : {};
}

async function rememberDownload(downloadId, sender) {
  const records = await downloadRecords();
  const now = Date.now();
  for (const [id, record] of Object.entries(records)) {
    if (!record || now - Number(record.createdAt || 0) > 30 * 60 * 1000) delete records[id];
  }
  const token = crypto.randomUUID();
  records[downloadId] = { tabId: sender.tab.id, token, createdAt: now };
  await chrome.storage.session.set({ [downloadRecordKey]: records });
  return token;
}

async function ownedDownload(message, sender) {
  const downloadId = Number(message.downloadId);
  if (!Number.isInteger(downloadId) || typeof message.downloadToken !== 'string') return null;
  const records = await downloadRecords();
  const record = records[downloadId];
  return record && record.tabId === sender.tab.id && record.token === message.downloadToken
    ? { downloadId, records }
    : null;
}

async function forgetDownload(downloadId, records = null) {
  const next = records || await downloadRecords();
  delete next[downloadId];
  await chrome.storage.session.set({ [downloadRecordKey]: next });
}

function allowedSender(sender) {
  try {
    const url = new URL(sender?.tab?.url || '');
    return Number.isInteger(sender?.tab?.id)
      && url.protocol === 'https:' && url.hostname === 'www.zomato.com'
      && (url.pathname === '/partners/onlineordering' || url.pathname.startsWith('/partners/onlineordering/'));
  } catch {
    return false;
  }
}

function allowedExtensionSender(sender) {
  try {
    const url = new URL(sender?.url || '');
    return sender?.id === chrome.runtime.id
      && url.protocol === 'chrome-extension:'
      && url.hostname === chrome.runtime.id
      && url.pathname === '/popup.html';
  } catch {
    return false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const licenseActions = {
    'pde:license-state': () => __PDELicenseClient.getState(),
    'pde:license-activate': () => __PDELicenseClient.activate(message.licenseKey),
    'pde:license-deactivate': () => __PDELicenseClient.deactivate(),
    'pde:license-authorize-export': () => __PDELicenseClient.authorizeExport(message.job || {}),
    'pde:license-cancel-subscription': () => __PDELicenseClient.cancelSubscription(),
  };
  if (Object.hasOwn(licenseActions, message?.type)) {
    if (!allowedExtensionSender(sender)) {
      sendResponse({ ok: false, error: 'License request rejected: invalid sender.' });
      return false;
    }
    licenseActions[message.type]()
      .then(result => sendResponse(result || { ok: true }))
      .catch(error => sendResponse({ ok: false, code: error.code || 'license_error', error: error.message }));
    return true;
  }
  if (!['pde:download-remote', 'pde:download-status', 'pde:download-cancel'].includes(message?.type)) return false;
  if (!allowedSender(sender)) {
    sendResponse({ ok: false, error: 'Download request rejected: invalid sender.' });
    return false;
  }
  if (message.type === 'pde:download-status' || message.type === 'pde:download-cancel') {
    (async () => {
      const owned = await ownedDownload(message, sender);
      if (!owned) return sendResponse({ ok: false, error: 'Download request rejected: invalid owner token.' });
      if (message.type === 'pde:download-cancel') {
        chrome.downloads.cancel(owned.downloadId, async () => {
          const error = chrome.runtime.lastError?.message;
          await forgetDownload(owned.downloadId, owned.records);
          sendResponse(error ? { ok: false, error } : { ok: true });
        });
        return;
      }
      chrome.downloads.search({ id: owned.downloadId }, async items => {
        const item = items?.[0];
        const runtimeError = chrome.runtime.lastError?.message;
        if (runtimeError || !item) {
          await forgetDownload(owned.downloadId, owned.records);
          sendResponse({ ok: false, error: runtimeError || 'Download was not found.' });
          return;
        }
        if (item.state === 'complete' || item.state === 'interrupted') await forgetDownload(owned.downloadId, owned.records);
        sendResponse({ ok: true, state: item.state, error: item.error || '', bytesReceived: item.bytesReceived, totalBytes: item.totalBytes });
      });
    })().catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  const url = String(message.url || '');
  if (!__PDECore.trustedRemoteUrl(url)) {
    sendResponse({ ok: false, error: 'Download request rejected: only HTTPS report URLs are allowed.' });
    return false;
  }
  const filename = __PDECore.remoteFilename(url, message.filename);
  chrome.downloads.download({
    url,
    filename: `Partner Data Exporter/${__PDECore.safeName(filename, 'report')}`,
    conflictAction: 'uniquify',
    saveAs: false,
  }, async downloadId => {
    if (chrome.runtime.lastError || !Number.isInteger(downloadId)) sendResponse({ ok: false, error: chrome.runtime.lastError?.message || 'Chrome did not start the download.' });
    else {
      try {
        const downloadToken = await rememberDownload(downloadId, sender);
        sendResponse({ ok: true, downloadId, downloadToken });
      } catch (error) {
        chrome.downloads.cancel(downloadId, () => {});
        sendResponse({ ok: false, error: `Chrome started a download but ownership could not be secured: ${error.message}` });
      }
    }
  });
  return true;
});
