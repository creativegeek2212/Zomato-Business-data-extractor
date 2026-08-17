(() => {
  const $ = selector => document.querySelector(selector);
  const form = $('#export-form');
  const startButton = $('#start');
  const cancelButton = $('#cancel');
  const wrongPage = $('#wrong-page');
  const title = $('#state-title');
  const count = $('#state-count');
  const message = $('#state-message');
  const bar = $('#bar-fill');
  const licenseConfig = globalThis.__PDELicenseConfig || {};
  let activeTabId = null;
  let partnerPage = false;
  let exportRunning = false;
  let licenseConfigured = false;
  let licensed = false;
  let entitlement = null;

  const isPartnerPage = value => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && url.hostname === 'www.zomato.com'
        && (url.pathname === '/partners/onlineordering' || url.pathname.startsWith('/partners/onlineordering/'));
    } catch {
      return false;
    }
  };

  const today = new Date();
  const prior = new Date(today);
  prior.setDate(prior.getDate() - 9);
  const iso = value => __PDECore.toLocalISODate(value);
  const todayIso = iso(today);
  $('#date-from').max = todayIso;
  $('#date-to').max = todayIso;
  $('#date-to').value = todayIso;
  $('#date-from').value = iso(prior);

  function refreshExportControls() {
    const enabled = partnerPage && licenseConfigured;
    for (const control of form.querySelectorAll('input,select,button')) control.disabled = !enabled;
    const allowed = new Set(entitlement?.modules || []);
    for (const input of form.querySelectorAll('input[name="module"]')) {
      const locked = enabled && !allowed.has(input.value);
      input.disabled = !enabled || locked;
      input.closest('.choice')?.classList.toggle('locked', locked);
      if (locked) input.checked = false;
    }
    startButton.disabled = !enabled || exportRunning;
    cancelButton.disabled = !enabled || (exportRunning && cancelButton.dataset.stopping === 'true');
  }

  function setState(state = {}) {
    exportRunning = Boolean(state.running);
    title.textContent = state.phase === 'done' ? 'Export finished' : state.phase === 'error' ? 'Needs attention' : exportRunning ? 'Export running' : 'Ready';
    count.textContent = state.total ? `${state.completed || 0}/${state.total}` : '';
    message.textContent = state.message || 'Keep the Zomato tab open while an export is running.';
    bar.style.width = `${Math.max(0, Math.min(100, Number(state.percent || 0)))}%`;
    cancelButton.hidden = !exportRunning;
    cancelButton.dataset.stopping = state.phase === 'stopping' ? 'true' : 'false';
    refreshExportControls();
  }

  function setLicenseState(state = {}) {
    licenseConfigured = Boolean(state.configured);
    licensed = Boolean(state.licensed);
    entitlement = state.entitlement || null;
    const badge = $('#plan-status');
    const planName = entitlement?.planName || (licenseConfigured ? 'Unavailable' : 'Setup required');
    $('#plan-name').textContent = planName;
    badge.textContent = entitlement?.status || (licenseConfigured ? 'Error' : 'Not configured');
    badge.className = `plan-badge${!licenseConfigured || state.ok === false ? ' error' : licensed ? '' : ' warning'}`;
    $('#plan-details').textContent = entitlement
      ? `${entitlement.exportsRemaining} of ${entitlement.monthlyExportLimit} exports remaining this month · ${entitlement.outletLimit} outlet${entitlement.outletLimit === 1 ? '' : 's'} · up to ${entitlement.maxRangeDays} days.`
      : 'Deploy and configure the licensing server before packaging this paid release.';
    $('#license-message').textContent = state.error || '';
    $('#activation-row').hidden = !licenseConfigured || licensed;
    $('#upgrade-plan').hidden = !licenseConfigured || licensed;
    $('#manage-plan').hidden = !licensed;
    $('#deactivate-license').hidden = !licensed;
    $('#cancel-plan').hidden = !licensed || Boolean(state.cancelRequested);
    refreshExportControls();
  }

  async function sendToTab(payload) {
    if (!activeTabId) throw Error('No active Zomato Partner tab found.');
    return chrome.tabs.sendMessage(activeTabId, payload);
  }

  async function licenseMessage(payload) {
    const response = await chrome.runtime.sendMessage(payload);
    if (!response?.ok) {
      const error = Error(response?.error || 'Licensing request failed.');
      error.code = response?.code;
      throw error;
    }
    return response;
  }

  async function savePreferences() {
    const modules = [...form.querySelectorAll('input[name="module"]:checked')].map(input => input.value);
    await chrome.storage.local.set({
      pdePreferences: {
        restaurantId: $('#restaurant-id').value.trim(),
        format: $('#format').value,
        modules,
      },
    });
  }

  async function restorePreferences() {
    const { pdePreferences = {} } = await chrome.storage.local.get('pdePreferences');
    if (pdePreferences.restaurantId) $('#restaurant-id').value = pdePreferences.restaurantId;
    if (pdePreferences.format) $('#format').value = pdePreferences.format;
    if (Array.isArray(pdePreferences.modules)) {
      form.querySelectorAll('input[name="module"]').forEach(input => {
        input.checked = pdePreferences.modules.includes(input.value);
      });
    }
    $('#consent').checked = false;
  }

  $('#select-all').addEventListener('click', () => {
    form.querySelectorAll('input[name="module"]:not(:disabled)').forEach(input => { input.checked = true; });
  });
  $('#clear-all').addEventListener('click', () => {
    form.querySelectorAll('input[name="module"]:not(:disabled)').forEach(input => { input.checked = false; });
  });

  $('#activate-license').addEventListener('click', async () => {
    const key = $('#license-key').value.trim();
    if (!key) return setLicenseState({ configured: true, licensed: false, entitlement, ok: false, error: 'Enter your activation key.' });
    $('#activate-license').disabled = true;
    $('#license-message').textContent = 'Activating this device…';
    try {
      const response = await licenseMessage({ type: 'pde:license-activate', licenseKey: key });
      $('#license-key').value = '';
      setLicenseState({ ...response, configured: true });
    } catch (error) {
      setLicenseState({ configured: true, licensed: false, entitlement, ok: false, error: error.message });
    } finally {
      $('#activate-license').disabled = false;
    }
  });

  $('#deactivate-license').addEventListener('click', async () => {
    if (!confirm('Deactivate this installation? This does not cancel your subscription.')) return;
    try {
      await licenseMessage({ type: 'pde:license-deactivate' });
      const response = await licenseMessage({ type: 'pde:license-state' });
      setLicenseState({ ...response, configured: true });
    } catch (error) {
      $('#license-message').textContent = error.message;
    }
  });

  $('#cancel-plan').addEventListener('click', async () => {
    if (!confirm('Cancel renewal at the end of the current billing cycle?')) return;
    try {
      await licenseMessage({ type: 'pde:license-cancel-subscription' });
      $('#cancel-plan').hidden = true;
      $('#license-message').textContent = 'Cancellation scheduled for the end of the current billing cycle.';
    } catch (error) {
      $('#license-message').textContent = error.message;
    }
  });

  $('#upgrade-plan').addEventListener('click', () => {
    if (licenseConfig.pricingUrl) chrome.tabs.create({ url: licenseConfig.pricingUrl });
  });
  $('#manage-plan').addEventListener('click', () => {
    if (licenseConfig.accountUrl) chrome.tabs.create({ url: licenseConfig.accountUrl });
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const modules = [...form.querySelectorAll('input[name="module"]:checked')].map(input => input.value);
    const restaurantId = $('#restaurant-id').value.trim();
    const dateFrom = $('#date-from').value;
    const dateTo = $('#date-to').value;
    if (!modules.length) return setState({ phase: 'error', message: 'Select at least one permitted data file.' });
    if (!/^\d{1,20}$/.test(restaurantId)) return setState({ phase: 'error', message: 'Enter a numeric Restaurant / Partner ID (maximum 20 digits).' });
    if (!dateFrom || !dateTo || dateFrom > dateTo) return setState({ phase: 'error', message: 'Choose a valid From and To date.' });
    if (dateTo > todayIso) return setState({ phase: 'error', message: 'The To date cannot be in the future.' });
    if (!$('#consent').checked) return setState({ phase: 'error', message: 'Confirm that you are authorized to export this outlet.' });

    const job = {
      restaurantId,
      dateFrom,
      dateTo,
      format: $('#format').value,
      modules,
      requestedAt: new Date().toISOString(),
    };

    try {
      setState({ running: true, phase: 'authorizing', message: 'Authorizing this export with your plan…', percent: 0 });
      await savePreferences();
      const authorization = await licenseMessage({ type: 'pde:license-authorize-export', job });
      if (authorization.entitlement) setLicenseState({ ok: true, configured: true, licensed, entitlement: authorization.entitlement });
      const response = await sendToTab({ type: 'pde:start', job });
      if (!response?.ok) throw Error(response?.error || 'Could not start the export.');
      setState({ running: true, phase: 'starting', message: 'Starting selected export…', percent: 0 });
    } catch (error) {
      setState({ phase: 'error', message: error.message });
    }
  });

  cancelButton.addEventListener('click', async () => {
    cancelButton.disabled = true;
    try { await sendToTab({ type: 'pde:cancel' }); } catch {}
    setState({ running: true, phase: 'stopping', message: 'Stopping active requests and cooldowns…' });
  });

  chrome.runtime.onMessage.addListener(messageEvent => {
    if (messageEvent?.type === 'pde:state') setState(messageEvent.state);
  });

  (async () => {
    await restorePreferences();
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabId = tab?.id || null;
    partnerPage = isPartnerPage(tab?.url);
    wrongPage.hidden = partnerPage;
    try {
      const licenseState = await chrome.runtime.sendMessage({ type: 'pde:license-state' });
      setLicenseState({ ...(licenseState || {}), configured: licenseState?.configured !== false });
    } catch (error) {
      setLicenseState({ ok: false, configured: false, error: error.message });
    }
    if (!partnerPage) return setState({ phase: 'error', message: 'Open the Zomato Partner dashboard first.' });
    try {
      const response = await sendToTab({ type: 'pde:get-state' });
      if (response?.state) setState(response.state);
    } catch {
      setState({ phase: 'error', message: 'Reload the Zomato Partner page once after installing this extension.' });
    }
  })();
})();
