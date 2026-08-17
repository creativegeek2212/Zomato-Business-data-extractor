'use strict';

globalThis.__PDELicenseClient = (() => {
  const config = globalThis.__PDELicenseConfig || {};
  const stateKey = 'pdeLicenseState';
  const installKey = 'pdeInstallId';

  function configurationError() {
    return !config.configured || !/^https:\/\//.test(String(config.apiBaseUrl || ''))
      || String(config.apiBaseUrl).includes('.invalid');
  }

  async function installationId() {
    const stored = await chrome.storage.local.get(installKey);
    if (typeof stored[installKey] === 'string' && /^[A-Za-z0-9-]{16,100}$/.test(stored[installKey])) {
      return stored[installKey];
    }
    const value = crypto.randomUUID();
    await chrome.storage.local.set({ [installKey]: value });
    return value;
  }

  async function storedState() {
    const stored = await chrome.storage.local.get(stateKey);
    const value = stored[stateKey];
    return value && typeof value === 'object' ? value : {};
  }

  async function api(path, payload, timeoutMs = 15_000) {
    if (configurationError()) throw Error('Paid licensing is not configured in this build.');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${String(config.apiBaseUrl).replace(/\/$/, '')}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal,
      });
      const text = await response.text();
      let body = {};
      try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
      if (!response.ok || body.ok === false) {
      const fallbackMessage = response.status === 404
        ? 'Licensing endpoint not found (HTTP 404). Update this extension from the Chrome Web Store, then retry.'
        : `License server returned HTTP ${response.status}.`;
      const error = Error(body.error || fallbackMessage);
        error.code = body.code || 'license_server_error';
        throw error;
      }
      return body;
    } catch (error) {
      if (error.name === 'AbortError') throw Error('License server timed out. Try again.');
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function getState() {
    const installId = await installationId();
    const stored = await storedState();
    if (configurationError()) {
      return {
        ok: false,
        configured: false,
        licensed: false,
        error: 'Paid licensing is not configured in this build.',
        entitlement: null,
      };
    }
    const response = await api('/v1/license/state', { installId, deviceToken: stored.deviceToken || '' });
    if (response.licensed && response.entitlement) {
      await chrome.storage.local.set({
        [stateKey]: { ...stored, entitlement: response.entitlement, checkedAt: new Date().toISOString() },
      });
    }
    return { ...response, configured: true };
  }

  async function activate(licenseKey) {
    const installId = await installationId();
    const response = await api('/v1/license/activate', {
      licenseKey: String(licenseKey || '').trim().toUpperCase(),
      installId,
      deviceLabel: 'Chrome extension',
    });
    if (!response.deviceToken || !response.entitlement) throw Error('License server returned an incomplete activation.');
    await chrome.storage.local.set({
      [stateKey]: {
        deviceToken: response.deviceToken,
        entitlement: response.entitlement,
        activatedAt: new Date().toISOString(),
        checkedAt: new Date().toISOString(),
      },
    });
    return { ok: true, licensed: true, entitlement: response.entitlement };
  }

  async function deactivate() {
    const installId = await installationId();
    const stored = await storedState();
    if (stored.deviceToken) {
      await api('/v1/license/deactivate', { installId, deviceToken: stored.deviceToken });
    }
    await chrome.storage.local.remove(stateKey);
    return { ok: true };
  }

  function inclusiveRangeDays(dateFrom, dateTo) {
    const from = Date.parse(`${dateFrom}T00:00:00Z`);
    const to = Date.parse(`${dateTo}T00:00:00Z`);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) throw Error('Choose a valid date range.');
    return Math.floor((to - from) / 86_400_000) + 1;
  }

  async function authorizeExport(job) {
    const installId = await installationId();
    const stored = await storedState();
    const attemptId = crypto.randomUUID();
    const response = await api('/v1/license/authorize-export', {
      installId,
      deviceToken: stored.deviceToken || '',
      attemptId,
      outletId: String(job.restaurantId || ''),
      rangeDays: inclusiveRangeDays(job.dateFrom, job.dateTo),
      modules: Array.isArray(job.modules) ? job.modules : [],
    });
    if (response.entitlement) {
      await chrome.storage.local.set({
        [stateKey]: { ...stored, entitlement: response.entitlement, checkedAt: new Date().toISOString() },
      });
    }
    return { ...response, attemptId };
  }

  async function cancelSubscription() {
    const installId = await installationId();
    const stored = await storedState();
    if (!stored.deviceToken) throw Error('No paid subscription is active.');
    return api('/v1/license/cancel', { installId, deviceToken: stored.deviceToken });
  }

  return Object.freeze({ getState, activate, deactivate, authorizeExport, cancelSubscription, inclusiveRangeDays });
})();
