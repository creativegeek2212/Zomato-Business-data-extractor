(() => {
  if (globalThis.__partnerDataExporterMain) return;
  globalThis.__partnerDataExporterMain = true;

  const VERSION = '1.2.2';
  const API = 'https://api.zomato.com';
  const WWW = 'https://www.zomato.com';
  const originalFetch = globalThis.fetch.bind(globalThis);
  const DAY = 86400000;
  let queue = Promise.resolve();
  let cancelled = false;
  let jobAbortController = new AbortController();
  let gatewayCsrf = '';
  let pendingFiles = [];
  let currentState = {
    running: false,
    phase: 'ready',
    message: 'Ready.',
    completed: 0,
    total: 0,
    percent: 0,
  };

  const publish = update => {
    currentState = { ...currentState, ...update };
    document.documentElement.setAttribute('data-pde-status', JSON.stringify(currentState));
    document.dispatchEvent(new Event('pde:status'));
  };

  const cookie = name => document.cookie
    .split(';')
    .map(value => value.trim())
    .find(value => value.startsWith(`${name}=`))
    ?.slice(name.length + 1) || '';

  const decode = value => {
    try { return decodeURIComponent(value || ''); } catch { return value || ''; }
  };

  const headers = (overrides = {}) => ({
    'content-type': 'application/json',
    'x-zomato-csrft': decode(cookie('csrf')),
    'x-zomato-mx-csrf-token': gatewayCsrf || decode(cookie('__Host-zmxcsrft')),
    'x-zomato-source-identifier': 'merchant-dashboard',
    'x-zomato-app-version': '2',
    'x-client-id': 'zomato_web_merchant',
    'X-Zomato-Trace-Id': `web${crypto.randomUUID()}`,
    ...overrides,
  });

  const cancellationError = () => Object.assign(Error('Export stopped by the user.'), { cancelled: true });
  const ensureRunning = () => {
    if (cancelled || jobAbortController.signal.aborted) throw cancellationError();
  };
  const sleep = milliseconds => new Promise((resolve, reject) => {
    ensureRunning();
    const timer = setTimeout(() => {
      jobAbortController.signal.removeEventListener('abort', stop);
      resolve();
    }, milliseconds);
    const stop = () => {
      clearTimeout(timer);
      reject(cancellationError());
    };
    jobAbortController.signal.addEventListener('abort', stop, { once: true });
  });

  async function refreshCsrf() {
    ensureRunning();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const timeout = setTimeout(() => controller.abort(), 30000);
    jobAbortController.signal.addEventListener('abort', cancel, { once: true });
    let response;
    try {
      response = await originalFetch(`${API}/merchant-gw/set-csrf`, {
        method: 'POST',
        credentials: 'include',
        headers: headers(),
        signal: controller.signal,
      });
    } catch (error) {
      if (jobAbortController.signal.aborted) throw cancellationError();
      if (error?.name === 'AbortError') throw Error('Security-token refresh timed out.');
      throw error;
    } finally {
      clearTimeout(timeout);
      jobAbortController.signal.removeEventListener('abort', cancel);
    }
    if (!response.ok) throw Error(`Security-token refresh failed (HTTP ${response.status}).`);
    const body = await response.json();
    gatewayCsrf = body?.data?.csrf || body?.csrf || '';
    if (!gatewayCsrf) throw Error('Zomato returned an empty security token.');
  }

  async function parseResponse(response) {
    if (response.status === 204) return null;
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('json')) return response.json();
    const text = await response.text();
    try { return JSON.parse(text); } catch { return text; }
  }

  async function requestJson(url, options = {}, retryState = { security: true, attempt: 0 }) {
    ensureRunning();
    const {
      timeout: timeoutMs = 60000,
      maxRetries = 2,
      retryLabel = 'Zomato request',
      ...fetchOptions
    } = options;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    jobAbortController.signal.addEventListener('abort', cancel, { once: true });
    let response;
    try {
      response = await originalFetch(url, {
        credentials: 'include',
        ...fetchOptions,
        signal: controller.signal,
        headers: headers(fetchOptions.headers || {}),
      });
    } catch (error) {
      if (jobAbortController.signal.aborted) throw cancellationError();
      const normalized = error?.name === 'AbortError' ? Error('The Zomato request timed out.') : error;
      if (retryState.attempt < maxRetries) {
        const delay = Math.min(30000, 1500 * (2 ** retryState.attempt));
        publish({ message: `${retryLabel} failed temporarily. Retrying in ${Math.ceil(delay / 1000)} seconds…` });
        await sleep(delay);
        return requestJson(url, options, { ...retryState, attempt: retryState.attempt + 1 });
      }
      throw normalized;
    } finally {
      clearTimeout(timeout);
      jobAbortController.signal.removeEventListener('abort', cancel);
    }
    if (response.status === 419 && retryState.security) {
      await refreshCsrf();
      return requestJson(url, options, { ...retryState, security: false });
    }
    const body = await parseResponse(response);
    if (!response.ok) {
      const detail = typeof body === 'string' ? body : JSON.stringify(body);
      const error = Error(`HTTP ${response.status}${detail ? `: ${detail.slice(0, 260)}` : ''}`);
      error.status = response.status;
      error.retryAfter = __PDECore.retryAfterMilliseconds(response.headers.get('retry-after'));
      error.responseBody = body;
      if ([408, 425, 429, 500, 502, 503, 504].includes(response.status) && retryState.attempt < maxRetries) {
        const delay = error.retryAfter || Math.min(45000, 2000 * (2 ** retryState.attempt));
        publish({ message: `${retryLabel} returned HTTP ${response.status}. Retrying in ${Math.ceil(delay / 1000)} seconds…` });
        await sleep(delay);
        return requestJson(url, options, { ...retryState, attempt: retryState.attempt + 1 });
      }
      throw error;
    }
    return body;
  }

  const pad = value => String(value).padStart(2, '0');
  const parseDay = value => {
    const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    return Number.isNaN(date.valueOf()) || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day ? null : date;
  };
  const isoDay = date => `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  const addDays = (value, count) => isoDay(new Date(parseDay(value).valueOf() + count * DAY));
  function windows(start, end, days) {
    let cursor = parseDay(start);
    const last = parseDay(end);
    if (!cursor || !last || cursor > last) throw Error('Choose a valid From and To date.');
    const result = [];
    while (cursor <= last) {
      const chunkEnd = new Date(Math.min(last.valueOf(), cursor.valueOf() + (days - 1) * DAY));
      result.push({ start: isoDay(cursor), end: isoDay(chunkEnd) });
      cursor = new Date(chunkEnd.valueOf() + DAY);
    }
    return result;
  }

  const safeName = value => __PDECore.safeName(value, 'export');

  function queueBlob(blob, filename) {
    pendingFiles.push({ blob, name: safeName(filename), modifiedAt: new Date() });
  }

  async function saveRemote(url, filename = '') {
    if (!__PDECore.trustedRemoteUrl(url)) throw Error('Zomato returned an unsafe report URL.');
    const node = document.createElement('span');
    const requestId = crypto.randomUUID();
    node.hidden = true;
    node.setAttribute('data-pde-download-request', requestId);
    node.textContent = JSON.stringify({ url, filename: __PDECore.remoteFilename(url, filename) });
    document.documentElement.appendChild(node);
    try {
      return await new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          jobAbortController.signal.removeEventListener('abort', stop);
          node.removeEventListener('pde:download-result', done);
        };
        const finish = (handler, value) => {
          if (settled) return;
          settled = true;
          cleanup();
          handler(value);
        };
        const timer = setTimeout(() => finish(reject, Error('Chrome did not complete the report download within 16 minutes.')), 16 * 60 * 1000);
        const stop = () => {
          finish(reject, cancellationError());
        };
        const done = () => {
          let result = {};
          try { result = JSON.parse(node.getAttribute('data-pde-download-result') || '{}'); } catch {}
          if (result.ok) finish(resolve, result);
          else finish(reject, Error(result.error || 'Chrome could not download the report.'));
        };
        jobAbortController.signal.addEventListener('abort', stop, { once: true });
        node.addEventListener('pde:download-result', done);
        node.dispatchEvent(new Event('pde:download-request', { bubbles: true }));
      });
    } finally {
      node.remove();
    }
  }

  const csvCell = value => __PDECore.csvCell(value);

  function downloadCsv(filename, rows, fallbackColumns = ['status']) {
    const normalized = rows.length ? rows : [Object.fromEntries(fallbackColumns.map(key => [key, 'No records returned']))];
    const columns = [...new Set(normalized.flatMap(row => Object.keys(row)))];
    const csv = [columns.map(csvCell).join(',')]
      .concat(normalized.map(row => columns.map(column => csvCell(row[column])).join(',')))
      .join('\r\n');
    queueBlob(new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' }), filename);
  }

  function downloadJson(filename, value) {
    queueBlob(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }), filename);
  }

  async function finalizeLocalArchive(config) {
    if (!pendingFiles.length) return null;
    publish({ message: `Packaging ${pendingFiles.length} local data files into one ZIP…` });
    const blob = await __PDEZip.createZipBlob(pendingFiles);
    const filename = safeName(`Partner-Data-${config.restaurantId}-${config.dateFrom}-to-${config.dateTo}-v${VERSION}.zip`);
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.documentElement.appendChild(anchor);
    anchor.click();
    setTimeout(() => {
      anchor.remove();
      URL.revokeObjectURL(url);
    }, 60000);
    return { filename, files: pendingFiles.length, bytes: blob.size };
  }

  function emitDataset(config, slug, rows, raw, fallbackColumns) {
    const prefix = `Partner-Data-${config.restaurantId}-${slug}-${config.dateFrom}-to-${config.dateTo}`;
    let files = 0;
    if (config.format === 'csv' || config.format === 'both') {
      downloadCsv(`${prefix}.csv`, rows, fallbackColumns);
      files += 1;
    }
    if (config.format === 'json' || config.format === 'both') {
      downloadJson(`${prefix}.json`, raw);
      files += 1;
    }
    return files;
  }

  const findNamed = (value, name) => {
    if (!value || typeof value !== 'object') return undefined;
    if (Object.prototype.hasOwnProperty.call(value, name)) return value[name];
    for (const child of Object.values(value)) {
      const found = findNamed(child, name);
      if (found !== undefined) return found;
    }
  };

  const findFirstArray = (value, names) => {
    for (const name of names) {
      const found = findNamed(value, name);
      if (Array.isArray(found)) return found;
    }
    return [];
  };

  function collectValuesByKey(value, keyPattern, output = []) {
    if (!value || typeof value !== 'object') return output;
    for (const [key, child] of Object.entries(value)) {
      if (keyPattern.test(key) && (typeof child === 'string' || typeof child === 'number')) output.push(String(child));
      if (child && typeof child === 'object') collectValuesByKey(child, keyPattern, output);
    }
    return output;
  }

  function collectUrls(value, output = []) {
    if (typeof value === 'string' && /^https:\/\//.test(value)) output.push(value);
    else if (value && typeof value === 'object') Object.values(value).forEach(child => collectUrls(child, output));
    return [...new Set(output)];
  }

  function recordsFromArrays(value, source, maxRows = 100000) {
    const output = [];
    const seen = new WeakSet();
    let truncated = false;
    const visit = (current, path = 'root') => {
      if (!current || typeof current !== 'object' || seen.has(current) || truncated) return;
      seen.add(current);
      if (Array.isArray(current)) {
        current.forEach((item, index) => {
          if (truncated) return;
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            if (output.length >= maxRows) {
              truncated = true;
              return;
            }
            const flat = { _source: source, _path: path, _index: index + 1 };
            for (const [key, child] of Object.entries(item)) {
              if (child === null || ['string', 'number', 'boolean'].includes(typeof child)) flat[key] = child ?? '';
            }
            output.push(flat);
          }
          visit(item, `${path}[${index}]`);
        });
      } else {
        for (const [key, child] of Object.entries(current)) visit(child, `${path}.${key}`);
      }
    };
    visit(value);
    if (truncated) output.push({ _source: source, _path: '$truncated', _warning: `CSV projection stopped at ${maxRows} rows; the JSON file retains the complete response.` });
    return output;
  }

  const orderIdOf = order => String(order?.id ?? order?.orderId ?? order?.order_id ?? order?.tabId ?? order?.tab_id ?? '').trim();

  function orderRecordsFromResponse(response) {
    const direct = findFirstArray(response, ['orders', 'orderList', 'order_list', 'order_history', 'entities']);
    if (direct.length) return direct.filter(item => /^\d{7,14}$/.test(orderIdOf(item)));
    const result = [];
    const visit = value => {
      if (!value || typeof value !== 'object') return;
      if (!Array.isArray(value)) {
        const id = orderIdOf(value);
        const keys = Object.keys(value).join('|');
        if (/^\d{7,14}$/.test(id) && /(state|status|created|order|cart|amount|resId)/i.test(keys)) result.push(value);
      }
      Object.values(value).forEach(visit);
    };
    visit(response);
    return result;
  }

  async function discoverOrdersForWindow(config, range) {
    const collected = [];
    let postback = '';
    let v2Worked = false;
    for (let page = 0; page < 200; page += 1) {
      const body = {
        res_Id: config.restaurantId,
        limit: 50,
        order_type: '',
        created_at: `${range.start},${addDays(range.end, 1)}`,
        postback_params: postback,
        state: '',
        rating: '',
        get_filters: page === 0,
      };
      let response;
      try {
        response = await requestJson(`${API}/merchant-gw/web/order/history/get-all-v2`, {
          method: 'POST',
          body: JSON.stringify(body),
        });
        v2Worked = true;
      } catch (error) {
        if (page === 0) break;
        throw error;
      }
      const pageOrders = orderRecordsFromResponse(response);
      collected.push(...pageOrders);
      const next = String(findNamed(response, 'postback_params') ?? findNamed(response, 'postbackParams') ?? '');
      const hasMore = Boolean(findNamed(response, 'has_more') ?? findNamed(response, 'hasMore'));
      if (!next || next === postback || (!hasMore && pageOrders.length < 50)) break;
      postback = next;
      await sleep(250);
    }
    if (v2Worked && collected.length) return collected;

    const legacy = [];
    for (let offset = 0; offset < 10000; offset += 10) {
      const response = await requestJson(`${WWW}/merchant-api/orders/fetch-orders-by-states`, {
        method: 'POST',
        body: JSON.stringify({
          count: 10,
          offSet: offset,
          res_ids: [Number(config.restaurantId)],
          start_date: range.start,
          end_date: range.end,
        }),
      });
      const pageOrders = orderRecordsFromResponse(response);
      legacy.push(...pageOrders);
      if (pageOrders.length < 10) break;
      await sleep(250);
    }
    return legacy;
  }

  async function discoverOrders(config) {
    const map = new Map();
    const chunks = windows(config.dateFrom, config.dateTo, 10);
    for (let index = 0; index < chunks.length; index += 1) {
      ensureRunning();
      publish({ message: `[Order items] Finding orders ${chunks[index].start} to ${chunks[index].end} (${index + 1}/${chunks.length})…` });
      const records = await discoverOrdersForWindow(config, chunks[index]);
      records.forEach(record => {
        const id = orderIdOf(record);
        if (id) map.set(id, record);
      });
      await sleep(400);
    }
    return [...map.values()];
  }

  async function fetchOrderDetail(orderId) {
    const query = new URLSearchParams({ tab_id: orderId, view: 'order-history' });
    const response = await requestJson(`${WWW}/merchant-api/orders/order-details?${query}`, { method: 'GET' });
    const order = response?.data?.order || findNamed(response, 'order');
    if (!order || !orderIdOf(order)) throw Object.assign(Error('Order detail response did not contain an order.'), { status: 422 });
    return { response, order };
  }

  async function fetchOrderWithBackoff(orderId, position, total) {
    const waits = [45000, 75000, 120000, 180000];
    let lastError;
    for (let attempt = 0; attempt <= waits.length; attempt += 1) {
      ensureRunning();
      try {
        return { orderId, ...(await fetchOrderDetail(orderId)), attempts: attempt + 1 };
      } catch (error) {
        lastError = error;
        if ([400, 404, 422].includes(error.status)) break;
        if (error.status === 429 && attempt < waits.length) {
          const delay = error.retryAfter > 0 ? error.retryAfter : waits[attempt];
          publish({ message: `[Order items] Rate limit at ${position}/${total}. Pausing ${Math.ceil(delay / 1000)} seconds, then retrying…` });
          await sleep(delay);
          continue;
        }
        if (error.status >= 500 && attempt < 2) {
          await sleep((attempt + 1) * 10000);
          continue;
        }
        break;
      }
    }
    return { orderId, error: lastError?.message || 'Order detail unavailable.', status: lastError?.status || 0 };
  }

  function itemRowsForOrder(order) {
    const dishes = order?.cartDetails?.items?.dishes || [];
    return dishes.map((item = {}, index) => {
      const metadata = item.metadata || {};
      return {
        order_id: orderIdOf(order),
        order_created_at: order?.createdAt ?? order?.created_at ?? order?.orderPlacedAt ?? '',
        order_state: order?.state ?? order?.status ?? '',
        order_type: order?.orderType ?? order?.order_type ?? '',
        customer_id: order?.creator?.userId ?? order?.customer?.id ?? '',
        customer_name: order?.creator?.originalName ?? order?.customer?.name ?? '',
        item_index: index + 1,
        item_name: item.name ?? '',
        variant: item.variant?.name ?? item.variantName ?? metadata.variantName ?? item.chooseText ?? '',
        quantity: item.quantity ?? '',
        catalogue_id: metadata.catalogueId ?? item.catalogueId ?? '',
        unit_price: item.unitCost ?? item.unitPrice ?? item.price ?? '',
        line_total: item.displayCost ?? item.cost ?? item.totalCost ?? '',
        addons_and_details: Array.isArray(item.details) ? item.details.join(' | ') : (item.details ?? ''),
        addons_and_details_v2: Array.isArray(item.detailsV2) ? item.detailsV2.join(' | ') : (item.detailsV2 ?? ''),
        customisations_json: item.customisations ? JSON.stringify(item.customisations) : '',
        item_instruction_json: item.instruction ? JSON.stringify(item.instruction) : '',
        discounts_json: item.discounts ? JSON.stringify(item.discounts) : '',
        metadata_json: JSON.stringify(metadata),
        raw_item_json: JSON.stringify(item),
      };
    });
  }

  async function exportOrderItems(config) {
    const summaries = await discoverOrders(config);
    const ids = [...new Set(summaries.map(orderIdOf).filter(Boolean))];
    const details = [];
    const rows = [];
    for (let index = 0; index < ids.length; index += 1) {
      const result = await fetchOrderWithBackoff(ids[index], index + 1, ids.length);
      details.push(result);
      if (result.order) rows.push(...itemRowsForOrder(result.order));
      if ((index + 1) % 10 === 0 || index + 1 === ids.length) {
        publish({ message: `[Order items] ${index + 1}/${ids.length} order details checked; ${rows.length} item rows recovered.` });
      }
      if ((index + 1) % 100 === 0 && index + 1 < ids.length) await sleep(30000);
      else await sleep(900);
    }
    const failures = details.filter(item => item.error).map(item => ({ order_id: item.orderId, http_status: item.status, error: item.error }));
    const raw = {
      module: 'order_items',
      restaurantId: config.restaurantId,
      dateFrom: config.dateFrom,
      dateTo: config.dateTo,
      counts: { discoveredOrders: ids.length, recoveredDetails: details.length - failures.length, exactItemRows: rows.length, failedDetails: failures.length },
      orderSummaries: summaries,
      orderDetails: details,
      failures,
    };
    const files = emitDataset(config, 'Order-Level-Items', rows, raw, ['order_id', 'item_name', 'variant', 'quantity']);
    if ((config.format === 'csv' || config.format === 'both') && failures.length) {
      downloadCsv(`Partner-Data-${config.restaurantId}-Order-Detail-Errors-${config.dateFrom}-to-${config.dateTo}.csv`, failures);
    }
    return { records: rows.length, files: files + (failures.length && config.format !== 'json' ? 1 : 0), warnings: failures.length ? [`${failures.length} order details remained unavailable.`] : [] };
  }

  function snippetUiData(wrapper) {
    if (!wrapper || typeof wrapper !== 'object') return {};
    const type = wrapper?.layout_config?.snippet_type || wrapper.type;
    if (type && wrapper[type] && typeof wrapper[type] === 'object') return wrapper[type];
    return Object.values(wrapper).find(value => value && typeof value === 'object' && (value.identity || value.title)) || {};
  }

  function reportingBaseParams(downloadData) {
    const params = {};
    const filters = downloadData?.report_view_filter_data?.filter_data || [];
    for (const wrapper of filters) {
      const ui = snippetUiData(wrapper);
      if (ui.is_selected && ui?.identity?.id) params[ui.identity.id] = ui.identity.hash;
    }
    return params;
  }

  function collectDateParams(value, range, output = {}) {
    if (!value || typeof value !== 'object') return output;
    for (const [key, child] of Object.entries(value)) {
      if (child && typeof child === 'object') {
        const apiKey = child.key;
        if (apiKey && /start|from/i.test(key)) output[apiKey] = range.start;
        if (apiKey && /end|to/i.test(key)) output[apiKey] = range.end;
        collectDateParams(child, range, output);
      }
    }
    return output;
  }

  async function pollReportingDownload(response, label) {
    const direct = collectUrls(response).find(url => /(?:csv|xlsx|zip|download|presign)/i.test(url));
    if (direct) {
      await saveRemote(direct, label);
      return true;
    }
    const queryId = findNamed(response, 'queryId') ?? findNamed(response, 'query_id');
    if (!queryId) return false;
    let retryCount = Number(findNamed(response, 'retryCount') ?? findNamed(response, 'retry_count') ?? 12);
    for (let attempt = 0; attempt < 24 && retryCount > 0; attempt += 1) {
      await sleep(Math.min(10000, 2500 + attempt * 500));
      const poll = await requestJson(`${API}/merchant-gw/web/owner-hub/reporting/download-polling`, {
        method: 'POST',
        body: JSON.stringify({ query_id: queryId, retry_count: retryCount }),
      });
      const url = findNamed(poll, 'url') || collectUrls(poll)[0];
      if (url) {
        await saveRemote(url, label);
        return true;
      }
      retryCount = Number(findNamed(poll, 'retryCount') ?? findNamed(poll, 'retry_count') ?? retryCount - 1);
    }
    return false;
  }

  async function exportOfficialReports(config) {
    const response = await requestJson(`${API}/merchant-gw/web/owner-hub/reporting/get-download-data-response`, {
      method: 'POST',
      body: JSON.stringify({ selected_res_ids: [String(config.restaurantId)] }),
    });
    const downloadData = response?.data?.download_data || response?.download_data || findNamed(response, 'download_data') || {};
    const tabs = Array.isArray(downloadData.tabs) ? downloadData.tabs : [];
    const base = reportingBaseParams(downloadData);
    const plans = [];
    for (const tab of tabs) {
      const tabParams = { ...base };
      if (tab?.identity?.id) tabParams[tab.identity.id] = tab.identity.hash;
      const choices = Array.isArray(tab.filter_data) ? tab.filter_data : [];
      const customChoices = choices.filter(wrapper => Object.keys(collectDateParams(snippetUiData(wrapper), { start: 'x', end: 'y' })).length >= 2);
      const selectedChoices = customChoices.length ? customChoices : choices.filter(wrapper => snippetUiData(wrapper).is_selected);
      for (const wrapper of selectedChoices) {
        const ui = snippetUiData(wrapper);
        if (!ui?.identity?.id) continue;
        plans.push({
          title: ui?.title?.text || tab?.title?.text || ui.identity.hash || 'business-report',
          params: { ...tabParams, [ui.identity.id]: ui.identity.hash },
          ui,
        });
      }
    }
    if (!plans.length) throw Error('The account returned no authorized downloadable report choices.');

    const results = [];
    const chunks = windows(config.dateFrom, config.dateTo, 10);
    for (let planIndex = 0; planIndex < plans.length; planIndex += 1) {
      const plan = plans[planIndex];
      for (const range of chunks) {
        ensureRunning();
        const params = {
          ...plan.params,
          ...collectDateParams(plan.ui, range),
          selected_res_ids: String(config.restaurantId),
        };
        if (!Object.keys(params).some(key => /start|from/i.test(key))) params.start_date = range.start;
        if (!Object.keys(params).some(key => /end|to/i.test(key))) params.end_date = range.end;
        const label = `${safeName(plan.title)}-${range.start}-to-${range.end}`;
        publish({ message: `[Official reports] Submitting ${label}…` });
        try {
          const submit = await requestJson(`${API}/merchant-gw/web/owner-hub/reporting/download`, {
            method: 'POST',
            body: JSON.stringify(params),
            maxRetries: 0,
            retryLabel: 'Official report submission',
          });
          const downloaded = await pollReportingDownload(submit, label);
          results.push({ title: plan.title, ...range, status: downloaded ? 'downloaded' : 'submitted_without_file', request: params, response: submit });
        } catch (error) {
          results.push({ title: plan.title, ...range, status: 'failed', error: error.message, request: params });
        }
        await sleep(1200);
      }
    }
    const rows = results.map(item => ({ report: item.title, start_date: item.start, end_date: item.end, status: item.status, error: item.error || '' }));
    const metadataFiles = emitDataset(config, 'Official-Report-Index', rows, { module: 'official_reports', catalogue: downloadData, results });
    const failed = results.filter(item => item.status === 'failed').length;
    return { records: results.length, files: metadataFiles + results.filter(item => item.status === 'downloaded').length, warnings: failed ? [`${failed} report windows failed.`] : [] };
  }

  function reviewRows(reviews) {
    return reviews.map(review => ({
      review_id: review?.id ?? review?.review_id ?? '',
      order_id: review?.order_id ?? review?.orderId ?? review?.order?.id ?? '',
      review_date: review?.created_at ?? review?.createdAt ?? review?.date ?? '',
      rating: review?.rating ?? review?.food_rating ?? '',
      customer_name: review?.user?.name ?? review?.customer_name ?? review?.reviewer_name ?? '',
      review_text: review?.review_text ?? review?.text ?? review?.comment ?? review?.body ?? '',
      reply_text: review?.reply?.text ?? review?.reply_text ?? '',
      raw_review_json: JSON.stringify(review),
    }));
  }

  async function exportReviews(config) {
    const map = new Map();
    const rawPages = [];
    for (const range of windows(config.dateFrom, config.dateTo, 31)) {
      for (let offset = 0; offset < 20000; ) {
        const query = new URLSearchParams({
          res_id: config.restaurantId,
          offset: String(offset),
          start_date: range.start,
          end_date: range.end,
        });
        const response = await requestJson(`${API}/merchant-gw/web/reviews/get/all?${query}`, { method: 'GET' });
        rawPages.push({ range, offset, response });
        const reviews = findFirstArray(response, ['reviews', 'review_list', 'reviewList', 'entities']);
        for (const review of reviews) {
          const id = String(review?.id ?? review?.review_id ?? `${range.start}-${offset}-${map.size}`);
          map.set(id, review);
        }
        publish({ message: `[Reviews] ${map.size} submitted reviews found…` });
        const next = Number(findNamed(response, 'next_offset'));
        const hasMore = Boolean(findNamed(response, 'has_more') ?? findNamed(response, 'hasMore'));
        if (!reviews.length || (!hasMore && !Number.isFinite(next) && reviews.length < 10)) break;
        const proposed = Number.isFinite(next) && next > offset ? next : offset + reviews.length;
        if (proposed <= offset) break;
        offset = proposed;
        await sleep(350);
      }
    }
    let ratingSummary = null;
    try {
      ratingSummary = await requestJson(`${API}/merchant-gw/web/dining/reviews/get-restaurant-ratings?res_id=${encodeURIComponent(config.restaurantId)}`, { method: 'GET' });
    } catch (error) {
      ratingSummary = { unavailable: true, error: error.message };
    }
    const reviews = [...map.values()];
    const rows = reviewRows(reviews);
    const files = emitDataset(config, 'Ratings-and-Reviews', rows, { module: 'reviews', submittedReviewCount: reviews.length, reviews, ratingSummary, rawPages });
    return { records: rows.length, files, warnings: rows.length ? [] : ['No submitted reviews were returned for this date range.'] };
  }

  function adsContext(entities, restaurantId) {
    const candidates = [];
    const visit = value => {
      if (!value || typeof value !== 'object') return;
      if (!Array.isArray(value)) {
        const type = value.type ?? value.entity_type;
        const id = value.value ?? value.id ?? value.entity_id;
        if (type && id !== undefined) candidates.push({ type: String(type), id: String(id) });
      }
      Object.values(value).forEach(visit);
    };
    visit(entities);
    const exact = candidates.find(item => item.id === String(restaurantId));
    const custom = candidates.find(item => /custom/i.test(item.type));
    const selected = exact || custom || candidates[0];
    if (!selected) throw Error('Ads access is not enabled for this account or outlet.');
    return `${selected.type}:${selected.id}`;
  }

  async function exportAds(config) {
    const adsHeaders = { 'x-client-id': 'zomato_merchant_webview' };
    const entities = await requestJson(`${API}/merchant-gw/web/ads/platform/entities`, { method: 'GET', headers: adsHeaders });
    const context = adsContext(entities, config.restaurantId);
    const contextualHeaders = { ...adsHeaders, 'X-ADS-CTX': context };
    const filters = await requestJson(`${API}/merchant-gw/web/ads/platform/filters?page=AD_TRACKING`, { method: 'GET', headers: contextualHeaders });
    const productIds = __PDECore.filterOptionIds(filters, ['product_ids']).filter(id => Number(id) !== 0);
    const cityIds = __PDECore.filterOptionIds(filters, ['cities', 'city_ids']).filter(id => Number(id) !== 0);
    const restaurantOptions = __PDECore.filterOptionIds(filters, ['restaurants', 'res_ids'], { preferSelected: false }).filter(id => Number(id) !== 0);
    const requestedRestaurant = Number(config.restaurantId);
    if (!productIds.length) throw Error('Ads filters did not return any authorized products.');
    if (!cityIds.length) throw Error('Ads filters did not return an authorized city.');
    if (!restaurantOptions.map(Number).includes(requestedRestaurant)) throw Error('The selected Restaurant / Partner ID is not authorized in Ads filters.');
    const commonIds = {
      res_ids: [requestedRestaurant],
      product_ids: productIds,
      city_ids: cityIds,
    };
    const batches = [];
    for (const range of windows(config.dateFrom, config.dateTo, 31)) {
      const body = { ...commonIds, start_date: range.start, end_date: range.end };
      publish({ message: `[Ads] Loading ${range.start} to ${range.end}…` });
      const aggregated = await requestJson(`${API}/merchant-gw/web/ads/platform/aggregated-ads-performance-metrics`, {
        method: 'POST',
        headers: contextualHeaders,
        body: JSON.stringify(body),
        retryLabel: 'Ads metrics request',
      });
      const trends = [];
      const metrics = findFirstArray(aggregated, ['metrics']);
      const ids = [...new Set(metrics.map(metric => String(metric?.id ?? '')).filter(Boolean))].slice(0, 12);
      for (const id of ids) {
        try {
          const trend = await requestJson(`${API}/merchant-gw/web/ads/platform/ads-performance-trend-chart`, {
            method: 'POST',
            headers: contextualHeaders,
            body: JSON.stringify({ ...body, time_frame: 'daily', id }),
            retryLabel: `Ads trend ${id}`,
          });
          trends.push({ id, response: trend });
        } catch (error) {
          trends.push({ id, error: error.message });
        }
        await sleep(250);
      }
      batches.push({ range, request: body, aggregated, trends });
      await sleep(500);
    }
    const rows = recordsFromArrays(batches, 'ads');
    const files = emitDataset(config, 'Advertising-Performance', rows, { module: 'ads', context, entities, filters, batches });
    return { records: rows.length, files, warnings: rows.length ? [] : ['No campaign-performance rows were returned. This can mean no campaign ran in the selected period.'] };
  }

  function menuRows(response) {
    const rows = [];
    const visit = (value, path = 'root') => {
      if (!value || typeof value !== 'object') return;
      if (!Array.isArray(value)) {
        const name = value.name ?? value.title?.text ?? value.title ?? value.display_name;
        const id = value.id ?? value.item_id ?? value.catalogue_id ?? value.group_id ?? '';
        if (name && (id || /item|dish|menu|categor|addon|variant/i.test(path))) {
          rows.push({
            record_type: /addon/i.test(path) ? 'add_on' : /categor/i.test(path) ? 'category' : /variant/i.test(path) ? 'variant' : 'menu_item',
            id,
            name: typeof name === 'object' ? JSON.stringify(name) : name,
            price: value.price ?? value.unit_price ?? value.cost ?? '',
            active: value.active ?? value.is_active ?? value.enabled ?? '',
            path,
            raw_json: JSON.stringify(value),
          });
        }
      }
      if (Array.isArray(value)) value.forEach((child, index) => visit(child, `${path}[${index}]`));
      else Object.entries(value).forEach(([key, child]) => visit(child, `${path}.${key}`));
    };
    visit(response);
    return rows;
  }

  async function exportMenu(config) {
    const query = new URLSearchParams({
      action: 'get_content_menu',
      res_id: config.restaurantId,
      service_role: 'DELIVERY_TAKEAWAY',
    });
    const response = await requestJson(`${WWW}/php/online_ordering/menu_edit?${query}`, { method: 'GET' });
    const rows = menuRows(response);
    const files = emitDataset(config, 'Menu-Catalogue-and-Add-ons', rows, { module: 'menu', snapshotAt: new Date().toISOString(), response });
    return { records: rows.length, files, warnings: rows.length ? [] : ['The menu endpoint returned no classifiable menu rows. The JSON still contains the full response.'] };
  }

  const financeHeaders = { 'x-client-id': 'zomato_web_merchant', 'x-zomato-source-identifier': 'merchant_finance' };
  const financePost = async (path, body, retryLabel = `Finance ${path}`) => {
    try {
      return await requestJson(`${API}/merchant-gw/web${path}`, {
        method: 'POST',
        headers: financeHeaders,
        body: JSON.stringify(body),
        retryLabel,
      });
    } catch (error) {
      if (!error.cancelled && !String(error.message).startsWith(`${retryLabel}:`)) error.message = `${retryLabel}: ${error.message}`;
      throw error;
    }
  };

  async function financeContext(config, pageName, cycleDateRange = '') {
    const response = await financePost(
      '/finance/get-page-config',
      __PDECore.financePageConfigBody(pageName, config.restaurantId, cycleDateRange),
      `Finance ${pageName} configuration`,
    );
    const postbackParams = response?.data?.data?.outletFilterData?.postbackParams
      ?? response?.data?.outletFilterData?.postbackParams
      ?? findNamed(response, 'postbackParams')
      ?? '';
    if (!postbackParams) throw Error(`Finance ${pageName} configuration did not return outlet authorization parameters.`);
    return { response, postbackParams };
  }

  function paginationOf(response) {
    const pagination = findNamed(response, 'pagination') || {};
    return {
      pageIndex: Number(pagination.pageIndex ?? pagination.page_index ?? 1),
      totalPages: Number(pagination.totalPages ?? pagination.total_pages ?? 1),
      totalRecords: Number(pagination.totalRecords ?? pagination.total_records ?? 0),
    };
  }

  async function loadPayoutCyclePages(config, progressLabel) {
    const context = await financeContext(config, 'payouts');
    const pages = [];
    const configuredWindowDays = Number(findNamed(context.response, 'maxRangeInDays'));
    const payoutWindowDays = Number.isFinite(configuredWindowDays)
      ? Math.max(1, Math.min(31, configuredWindowDays))
      : 31;
    const payoutWindows = windows(config.dateFrom, config.dateTo, payoutWindowDays);
    for (let windowIndex = 0; windowIndex < payoutWindows.length; windowIndex += 1) {
      const range = payoutWindows[windowIndex];
      for (let pageIndex = 1; pageIndex <= 1000; pageIndex += 1) {
        const response = await financePost('/finance/payouts/get-payout-cycles', {
          cycle: 'past_cycle',
          postbackParams: context.postbackParams,
          pageIndex,
          rows: 100,
          startDate: range.start,
          endDate: range.end,
        }, `${progressLabel} ${range.start} to ${range.end}`);
        const pagination = paginationOf(response);
        pages.push({ range, pageIndex, response });
        publish({ message: `[${progressLabel}] Window ${windowIndex + 1}/${payoutWindows.length}, page ${pageIndex}/${pagination.totalPages || 1}…` });
        if (pageIndex >= (pagination.totalPages || 1)) break;
        await sleep(300);
      }
    }
    return { context, pages, payoutWindowDays };
  }

  async function exportSettlements(config) {
    const { context, pages } = await loadPayoutCyclePages(config, 'Settlements');
    const payoutIds = [...new Set(pages.flatMap(page => collectValuesByKey(page, /^(?:payoutId|payout_id|postbackParams)$/i)))]
      .filter(value => value && value !== context.postbackParams);
    const details = [];
    for (let index = 0; index < payoutIds.length; index += 1) {
      try {
        const response = await financePost('/finance/payouts/get-payout-details', { postbackParams: payoutIds[index], itemId: '' });
        details.push({ payoutId: payoutIds[index], response });
      } catch (error) {
        details.push({ payoutId: payoutIds[index], error: error.message });
      }
      publish({ message: `[Settlements] ${index + 1}/${payoutIds.length} payout breakups checked…` });
      await sleep(350);
    }
    const rows = recordsFromArrays({ pages, details }, 'settlements');
    const files = emitDataset(config, 'Settlement-and-Payout-Breakup', rows, { module: 'settlements', pageConfig: context.response, pages, details });
    const failed = details.filter(item => item.error).length;
    return { records: rows.length, files, warnings: failed ? [`${failed} payout breakups were unavailable.`] : [] };
  }

  async function exportFinanceTransactions(config) {
    const payoutDiscovery = await loadPayoutCyclePages(config, 'Finance transaction cycles');
    const cycles = __PDECore.collectFinanceTransactionRequests(payoutDiscovery.pages);
    if (!cycles.length) throw Error('Zomato returned no authorized transaction links for the selected payout period.');
    const successes = [];
    const failures = [];
    const cycleContexts = [];
    for (let cycleIndex = 0; cycleIndex < cycles.length; cycleIndex += 1) {
      const cycle = cycles[cycleIndex];
      try {
        const context = await financeContext(config, 'transactions', cycle.cycleDateRange);
        cycleContexts.push({ cycle, response: context.response });
        const seedPair = [cycle.tab || 'orders', cycle.filter || 'all_orders'];
        const seed = await financePost('/finance/payouts/get-transaction-details', {
          tabType: seedPair[0], filter: seedPair[1], pageIndex: 1, rows: 10, postbackParams: context.postbackParams,
        }, `Finance transactions window ${cycleIndex + 1}`);
        const pairMap = new Map();
        for (const pair of [seedPair, ...__PDECore.financeRequestPairs(seed)]) pairMap.set(`${pair[0]}|${pair[1]}`, pair);
        for (const [tabType, filter] of pairMap.values()) {
          try {
            const first = tabType === seedPair[0] && filter === seedPair[1]
              ? seed
              : await financePost('/finance/payouts/get-transaction-details', {
                tabType, filter, pageIndex: 1, rows: 10, postbackParams: context.postbackParams,
              }, `Finance ${tabType}/${filter || 'default'} window ${cycleIndex + 1}`);
            successes.push({ cycleIndex: cycleIndex + 1, cycle, tabType, filter, pageIndex: 1, response: first });
            const pagination = paginationOf(first);
            for (let pageIndex = 2; pageIndex <= pagination.totalPages; pageIndex += 1) {
              const response = await financePost('/finance/payouts/get-transaction-details', {
                tabType, filter, pageIndex, rows: 10, postbackParams: context.postbackParams,
              }, `Finance ${tabType}/${filter || 'default'} window ${cycleIndex + 1}, page ${pageIndex}`);
              successes.push({ cycleIndex: cycleIndex + 1, cycle, tabType, filter, pageIndex, response });
              await sleep(250);
            }
          } catch (error) {
            failures.push({ cycleIndex: cycleIndex + 1, cycle, tabType, filter, error: error.message });
          }
          publish({ message: `[Finance transactions] Window ${cycleIndex + 1}/${cycles.length}: ${tabType} / ${filter || 'default'}…` });
          await sleep(350);
        }
      } catch (error) {
        failures.push({ cycleIndex: cycleIndex + 1, cycle, error: error.message });
      }
    }
    if (!successes.length) throw Error(`No finance transaction request succeeded. ${failures[0]?.error || 'Zomato rejected the authorized cycle requests.'}`);
    const rows = recordsFromArrays(successes, 'finance_transactions');
    const files = emitDataset(config, 'Additions-Deductions-Fees-and-Taxes', rows, { module: 'finance_transactions', payoutDiscovery, cycles, cycleContexts, successes, failures });
    return { records: rows.length, files, warnings: failures.length ? [`${failures.length} finance transaction requests were rejected by Zomato.`] : [] };
  }

  async function pollFinanceDocument(request, label) {
    const polling = request.pollingConfig || {};
    const maxAttempts = Math.max(1, Math.min(60, Number(polling.maxAttempts) || 12));
    const delay = Math.max(2000, Math.min(60000, (Number(polling.pollingDurationInSeconds) || 5) * 1000));
    const body = {
      ...(request.requestId ? { requestId: request.requestId } : {}),
      ...(request.requestHash ? { requestHash: request.requestHash } : {}),
      type: request.type,
    };
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const response = await financePost('/finance/download-report', body);
      const status = findNamed(response, 'downloadStatus');
      const downloadURLs = findNamed(response, 'downloadURLs');
      const urls = Array.isArray(downloadURLs) ? downloadURLs.filter(__PDECore.trustedRemoteUrl) : [];
      if (status === 'COMPLETED') {
        if (!urls.length) throw Error('Invoice report completed without a download URL.');
        for (let index = 0; index < urls.length; index += 1) await saveRemote(urls[index], `${label}-${index + 1}`);
        return urls.length;
      }
      if (status === 'FAILED') throw Error('Zomato failed to generate the invoice document.');
      await sleep(delay);
    }
    throw Error(`Invoice report was still pending after ${maxAttempts} checks.`);
  }

  async function exportInvoices(config) {
    const context = await financeContext(config, 'invoices');
    const options = await financePost('/finance/invoices/options', { postbackParams: context.postbackParams });
    const cardConfig = options?.data?.cardConfig ?? findNamed(options, 'cardConfig') ?? [];
    const types = [...new Set(cardConfig.flatMap(card => (card.items || []).map(item => String(item.id || '')).filter(Boolean)))];
    const details = [];
    const documentFailures = [];
    let documentFiles = 0;
    for (let index = 0; index < types.length; index += 1) {
      try {
        const response = await financePost('/finance/invoices/get-invoice-details', {
          postbackParams: context.postbackParams,
          type: types[index],
        });
        details.push({ type: types[index], response });
      } catch (error) {
        details.push({ type: types[index], error: error.message });
      }
      publish({ message: `[Invoices] Loaded ${index + 1}/${types.length} invoice sections…` });
      await sleep(300);
    }
    const requests = __PDECore.collectFinanceDownloadRequests(details, 'invoices');
    for (let index = 0; index < requests.length; index += 1) {
      try {
        documentFiles += await pollFinanceDocument(requests[index], `invoice-${index + 1}`);
      } catch (error) {
        documentFailures.push({ index: index + 1, request: requests[index], error: error.message });
      }
      publish({ message: `[Invoices] Prepared document ${index + 1}/${requests.length}…` });
    }
    const rows = recordsFromArrays({ options, details }, 'invoices');
    const files = emitDataset(config, 'Tax-Commission-and-Invoices', rows, { module: 'invoices', pageConfig: context.response, options, details, documentRequests: requests, documentFailures });
    const failed = details.filter(item => item.error).length;
    const warnings = [];
    if (failed) warnings.push(`${failed} invoice sections were unavailable.`);
    if (documentFailures.length) warnings.push(`${documentFailures.length} invoice documents could not be generated or downloaded.`);
    return { records: rows.length, files: files + documentFiles, warnings };
  }

  const exporters = {
    order_items: exportOrderItems,
    official_reports: exportOfficialReports,
    reviews: exportReviews,
    ads: exportAds,
    menu: exportMenu,
    settlements: exportSettlements,
    finance_transactions: exportFinanceTransactions,
    invoices: exportInvoices,
  };

  function visibleRestaurantIds() {
    const output = [];
    const text = document.body?.innerText || '';
    for (const match of text.matchAll(/Restaurant\s*ID\s*:?\s*(\d{5,14})/gi)) output.push(match[1]);
    return [...new Set(output)];
  }

  async function runJob(config) {
    if (!/^\d+$/.test(String(config.restaurantId || ''))) throw Error('Enter a numeric Restaurant / Partner ID.');
    if (!parseDay(config.dateFrom) || !parseDay(config.dateTo) || config.dateFrom > config.dateTo) throw Error('Choose a valid From and To date.');
    const modules = [...new Set((config.modules || []).filter(module => exporters[module]))];
    if (!modules.length) throw Error('Select at least one data file.');
    config = { ...config, modules, format: ['csv', 'json', 'both'].includes(config.format) ? config.format : 'both' };
    cancelled = false;
    jobAbortController = new AbortController();
    pendingFiles = [];
    const visibleIds = visibleRestaurantIds();
    if (visibleIds.length && !visibleIds.includes(String(config.restaurantId))) {
      throw Error(`This page is showing restaurant ${visibleIds.join(', ')}, not ${config.restaurantId}. Open the intended outlet first.`);
    }
    const startedAt = new Date().toISOString();
    const results = [];
    publish({ running: true, phase: 'running', message: `Starting ${modules.length} selected data module(s)…`, completed: 0, total: modules.length, percent: 0 });

    for (let index = 0; index < modules.length; index += 1) {
      const module = modules[index];
      ensureRunning();
      publish({ message: `[${module}] Starting…`, completed: index, total: modules.length, percent: Math.round(index / modules.length * 100) });
      try {
        const result = await exporters[module](config);
        results.push({ module, status: 'completed', ...result });
      } catch (error) {
        if (error.cancelled) throw error;
        results.push({ module, status: 'failed', error: error.message, records: 0, files: 0, warnings: [] });
      }
      publish({ completed: index + 1, total: modules.length, percent: Math.round((index + 1) / modules.length * 100), message: `${index + 1}/${modules.length} selected modules finished.` });
    }

    const index = {
      extensionVersion: VERSION,
      restaurantId: config.restaurantId,
      dateFrom: config.dateFrom,
      dateTo: config.dateTo,
      format: config.format,
      selectedModules: modules,
      startedAt,
      finishedAt: new Date().toISOString(),
      results,
      queuedLocalFiles: pendingFiles.map(file => file.name),
      disclosure: 'Files were produced locally from the currently signed-in Zomato Partner account. Missing or rejected sections are listed rather than fabricated.',
    };
    downloadJson(`Partner-Data-${config.restaurantId}-Export-Index-${config.dateFrom}-to-${config.dateTo}.json`, index);
    const archive = await finalizeLocalArchive(config);
    pendingFiles = [];
    const completed = results.filter(result => result.status === 'completed').length;
    const failed = results.length - completed;
    publish({
      running: false,
      phase: failed ? 'error' : 'done',
      message: `Export finished: ${completed}/${results.length} modules completed${failed ? `; ${failed} failed.` : '.'}${archive ? ` Local files were packaged as ${archive.filename}.` : ''}`,
      completed: modules.length,
      total: modules.length,
      percent: 100,
    });
  }

  document.addEventListener('pde:start', () => {
    let config = {};
    try { config = JSON.parse(document.documentElement.getAttribute('data-pde-job') || '{}'); } catch {}
    if (currentState.running) {
      publish({ message: 'An export is already running in this tab.' });
      return;
    }
    queue = queue
      .then(() => runJob(config))
      .catch(async error => {
        let partialArchive = null;
        if (error.cancelled && pendingFiles.length) {
          try { partialArchive = await finalizeLocalArchive(config); } catch {}
          pendingFiles = [];
        }
        publish({
          running: false,
          phase: 'error',
          message: error.cancelled ? `Export stopped.${partialArchive ? ` Partial local files were packaged as ${partialArchive.filename}.` : ''}` : `Export stopped: ${error.message}`,
        });
      });
  });

  document.addEventListener('pde:cancel', () => {
    cancelled = true;
    jobAbortController.abort();
    publish({ phase: 'stopping', message: 'Stopping active requests and cooldowns…' });
  });

  publish({ message: `Partner Data Exporter ${VERSION} is ready.` });
})();
