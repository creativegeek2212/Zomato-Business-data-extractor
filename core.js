(() => {
  'use strict';

  const unique = values => [...new Set(values.filter(value => value !== undefined && value !== null && value !== ''))];
  const normalizeId = value => String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  const optionId = option => option?.value ?? option?.id ?? option?.entity_id ?? option?.key;
  const isSelected = option => Boolean(option?.isSelected ?? option?.is_selected ?? option?.selected ?? option?.checked);

  function toLocalISODate(value) {
    if (!(value instanceof Date) || Number.isNaN(value.valueOf())) return '';
    const pad = number => String(number).padStart(2, '0');
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }

  function csvCell(value) {
    const originalIsString = typeof value === 'string';
    let text = value === null || value === undefined ? '' : String(value);
    if (originalIsString && /^[\t\r\n ]*[=+\-@]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  function filterOptionIds(root, aliases, options = {}) {
    const wanted = new Set((Array.isArray(aliases) ? aliases : [aliases]).map(normalizeId));
    const groups = [];
    const seen = new WeakSet();
    const visit = value => {
      if (!value || typeof value !== 'object' || seen.has(value)) return;
      seen.add(value);
      if (!Array.isArray(value)) {
        const identity = normalizeId(value.id ?? value.key ?? value.name ?? value.title);
        if (wanted.has(identity) && Array.isArray(value.options)) groups.push({ options: value.options, defaults: Array.isArray(value.default) ? value.default : [] });
      }
      Object.values(value).forEach(visit);
    };
    visit(root);
    const all = groups.flatMap(group => group.options).filter(item => item && typeof item === 'object');
    const selected = all.filter(isSelected);
    const defaultIds = new Set(groups.flatMap(group => group.defaults).map(value => String(value)));
    const defaults = defaultIds.has('0') ? all : all.filter(item => defaultIds.has(String(optionId(item))));
    const candidates = options.preferSelected === false ? all : selected.length ? selected : defaults.length ? defaults : all;
    return unique(candidates.map(optionId)).map(value => /^\d+$/.test(String(value)) ? Number(value) : String(value));
  }

  function financeRequestPairs(bootstrap) {
    const findArray = (value, key) => {
      if (!value || typeof value !== 'object') return [];
      if (Array.isArray(value[key])) return value[key];
      for (const child of Object.values(value)) {
        const found = findArray(child, key);
        if (found.length) return found;
      }
      return [];
    };
    const tabs = findArray(bootstrap, 'tabsConfig').map(item => String(item?.id ?? '')).filter(Boolean);
    const filters = findArray(bootstrap, 'filtersConfig').map(item => String(item?.id ?? '')).filter(Boolean);
    const validTabs = tabs.filter(tab => tab === 'orders');
    const selectedTab = findArray(bootstrap, 'tabsConfig').find(item => item?.isSelected)?.id;
    const orderedTabs = unique([selectedTab, ...validTabs].map(value => String(value ?? '')).filter(tab => tab === 'orders'));
    const finalTabs = orderedTabs.length ? orderedTabs : ['orders'];
    const finalFilters = filters.length ? unique(filters) : [''];
    return finalTabs.flatMap(tab => finalFilters.map(filter => [tab, filter]));
  }

  function financePageConfigBody(pageName, restaurantId, cycleDateRange = '') {
    const page = String(pageName ?? '').trim();
    const outlet = String(restaurantId ?? '').trim();
    if (!page || !/^\d+$/.test(outlet)) throw Error('A valid Finance page and Restaurant / Partner ID are required.');
    return {
      pageName: page,
      filters: [{ entityType: 'outlets', entityIds: [outlet] }],
      ...(cycleDateRange ? { cycleDateRange: String(cycleDateRange) } : {}),
    };
  }

  function collectFinanceTransactionRequests(root) {
    const output = [];
    const seen = new WeakSet();
    const visit = value => {
      if (!value || typeof value !== 'object' || seen.has(value)) return;
      seen.add(value);
      const relativeUrl = value.relativeUrl ?? value.relative_url;
      const requestId = value.requestId ?? value.request_id;
      if (typeof relativeUrl === 'string' && /(?:^|\/)transactions(?:[/?#]|$)/i.test(relativeUrl) && requestId) {
        let parsedRequest = {};
        try { parsedRequest = JSON.parse(String(requestId)); } catch {}
        let url;
        try { url = new URL(relativeUrl, 'https://www.zomato.com'); } catch {}
        output.push({
          cycleDateRange: String(requestId),
          tab: url?.searchParams.get('tab') || 'orders',
          filter: url?.searchParams.get('filter') || '',
          isSummary: parsedRequest?.is_summary === true,
        });
      }
      Object.values(value).forEach(visit);
    };
    visit(root);
    const uniqueRequests = new Map();
    for (const item of output) uniqueRequests.set(item.cycleDateRange, item);
    const values = [...uniqueRequests.values()];
    const summaries = values.filter(item => item.isSummary);
    return summaries.length ? summaries : values;
  }

  function collectFinanceDownloadRequests(root, defaultType = 'invoices') {
    const output = [];
    const seen = new WeakSet();
    const visit = (value, downloadContext = false, inheritedType = defaultType) => {
      if (!value || typeof value !== 'object' || seen.has(value)) return;
      seen.add(value);
      const localAction = String(value.type ?? value.actionType ?? '').toLowerCase();
      const nextContext = downloadContext || localAction.includes('download');
      const nextType = typeof value.path === 'string' && value.path ? value.path : inheritedType;
      if (nextContext) {
        const requestId = value.requestId ?? value.postbackParams;
        const requestHash = value.requestHash ?? value.request_hash;
        if (requestId || requestHash) {
          output.push({
            ...(requestId ? { requestId: String(requestId) } : {}),
            ...(requestHash ? { requestHash: String(requestHash) } : {}),
            type: String(nextType || defaultType),
            pollingConfig: value.pollingConfig && typeof value.pollingConfig === 'object' ? value.pollingConfig : undefined,
          });
        }
      }
      Object.values(value).forEach(child => visit(child, nextContext, nextType));
    };
    visit(root);
    const keyed = new Map();
    for (const item of output) keyed.set(`${item.type}|${item.requestId || ''}|${item.requestHash || ''}`, item);
    return [...keyed.values()];
  }

  function retryAfterMilliseconds(value, now = Date.now()) {
    if (value === null || value === undefined || value === '') return 0;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
    const timestamp = Date.parse(String(value));
    return Number.isFinite(timestamp) ? Math.max(0, timestamp - now) : 0;
  }

  function safeName(value, fallback = 'export') {
    const cleaned = String(value || fallback)
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
      .replace(/\.{2,}/g, '.')
      .replace(/-+/g, '-')
      .replace(/^[. -]+|[. -]+$/g, '')
      .slice(0, 180);
    return cleaned || fallback;
  }

  function trustedRemoteUrl(value) {
    try {
      const parsed = new URL(String(value));
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
      const host = parsed.hostname.toLowerCase();
      if (host === 'zomato.com' || host.endsWith('.zomato.com') || host === 'zmtcdn.com' || host.endsWith('.zmtcdn.com')) return true;
      if (host.endsWith('.amazonaws.com')) {
        const bucket = host.split('.')[0] === 's3'
          ? parsed.pathname.split('/').filter(Boolean)[0] || ''
          : host.split('.')[0];
        return /(?:^|-)(?:zomato|zmt)(?:-|$)/i.test(bucket);
      }
      return false;
    } catch {
      return false;
    }
  }

  function remoteFilename(url, label = 'report') {
    const base = safeName(label, 'report');
    if (/\.[a-z0-9]{1,8}$/i.test(base)) return base;
    try {
      const pathname = new URL(url).pathname;
      const match = pathname.match(/\.(csv|xlsx?|zip|pdf|json)$/i);
      return match ? `${base}.${match[1].toLowerCase()}` : base;
    } catch {
      return base;
    }
  }

  const api = Object.freeze({
    toLocalISODate,
    csvCell,
    filterOptionIds,
    financeRequestPairs,
    financePageConfigBody,
    collectFinanceTransactionRequests,
    collectFinanceDownloadRequests,
    retryAfterMilliseconds,
    safeName,
    trustedRemoteUrl,
    remoteFilename,
  });
  Object.defineProperty(globalThis, '__PDECore', { value: api, configurable: false, writable: false });
})();
