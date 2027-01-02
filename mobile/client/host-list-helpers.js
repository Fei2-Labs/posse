// Host-list helpers for the mobile PWA multi-host support.
// Pure functions (no DOM): host config validation, legacy single-host migration,
// and per-host API/WebSocket URL building. Loaded as a plain script tag (UMD),
// same pattern as session-list-helpers.js.
(function (root, factory) {
  const exported = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
  root.PosseHostListHelpers = exported;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const STORAGE_HOSTS_KEY = 'duocli_hosts';
  const STORAGE_ACTIVE_HOST_KEY = 'duocli_active_host';

  function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function trim(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function isPrivateHost(hostPart) {
    const host = hostPart.toLowerCase();
    return (
      host === 'localhost' ||
      host.endsWith('.local') ||
      /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host)
    );
  }

  function defaultSchemeFor(raw) {
    const authority = raw.split('/')[0];
    const hostPart = authority.startsWith('[')
      ? authority.slice(1, authority.indexOf(']'))
      : authority.split(':')[0];
    return isPrivateHost(hostPart) ? 'http' : 'https';
  }

  // Normalize a user-entered backend base URL. Missing schemes get http:// for
  // private/LAN hosts and https:// for public hostnames; trailing slashes and
  // query/hash fragments are dropped. Keeps a reverse-proxy path prefix.
  function normalizeBaseUrl(input) {
    let raw = trim(input);
    if (!raw) throw new Error('后端地址不能为空');
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      raw = `${defaultSchemeFor(raw)}://${raw}`;
    }
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw new Error('后端地址无效');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('后端地址必须是 http 或 https');
    }
    if (!url.hostname) throw new Error('后端地址无效');
    const pathname = url.pathname.replace(/\/+$/, '');
    return `${url.protocol}//${url.host}${pathname === '/' ? '' : pathname}`;
  }

  function hostIdForUrl(input) {
    const base = normalizeBaseUrl(input);
    let hash = 0x811c9dc5;
    for (let i = 0; i < base.length; i++) {
      hash ^= base.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return `host-${hash.toString(36)}`;
  }

  function defaultHostLabel(baseUrl) {
    try {
      return new URL(normalizeBaseUrl(baseUrl)).host;
    } catch {
      return String(baseUrl || '');
    }
  }

  function normalizeHost(raw) {
    if (!isObject(raw)) return null;
    let baseUrl;
    try {
      baseUrl = normalizeBaseUrl(raw.baseUrl);
    } catch {
      return null;
    }
    const id = trim(raw.id) || hostIdForUrl(baseUrl);
    const label = trim(raw.label) || defaultHostLabel(baseUrl);
    const token = typeof raw.token === 'string' ? raw.token.trim() : '';
    return { id, label, baseUrl, token };
  }

  function normalizeHostList(rawList) {
    if (!Array.isArray(rawList)) return [];
    const out = [];
    const seenIds = new Set();
    const seenUrls = new Set();
    for (const item of rawList) {
      const host = normalizeHost(item);
      if (!host || seenUrls.has(host.baseUrl)) continue;
      let id = host.id;
      if (seenIds.has(id)) {
        let n = 2;
        while (seenIds.has(`${host.id}-${n}`)) n++;
        id = `${host.id}-${n}`;
      }
      seenIds.add(id);
      seenUrls.add(host.baseUrl);
      out.push({ ...host, id });
    }
    return out;
  }

  function parseStoredHosts(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return [];
    try {
      return normalizeHostList(JSON.parse(raw));
    } catch {
      return [];
    }
  }

  function serializeHosts(hosts) {
    return JSON.stringify(Array.isArray(hosts) ? hosts : []);
  }

  // Add a host or update an existing one (matched by id, then by base URL).
  // Updating keeps the stored id and preserves token/label when omitted.
  function upsertHost(hosts, candidate) {
    const list = normalizeHostList(Array.isArray(hosts) ? hosts : []);
    if (!isObject(candidate)) throw new Error('主机配置无效');
    const baseUrl = normalizeBaseUrl(candidate.baseUrl);
    const candidateId = trim(candidate.id);
    let index = -1;
    if (candidateId) index = list.findIndex((host) => host.id === candidateId);
    if (index === -1) index = list.findIndex((host) => host.baseUrl === baseUrl);

    if (index !== -1) {
      const prev = list[index];
      const next = {
        id: prev.id,
        baseUrl,
        label: trim(candidate.label) || prev.label,
        token: typeof candidate.token === 'string' ? candidate.token.trim() : prev.token,
      };
      const copy = list.slice();
      copy[index] = next;
      return copy;
    }

    let id = candidateId || hostIdForUrl(baseUrl);
    const usedIds = new Set(list.map((host) => host.id));
    if (usedIds.has(id)) {
      let n = 2;
      while (usedIds.has(`${id}-${n}`)) n++;
      id = `${id}-${n}`;
    }
    return [
      ...list,
      {
        id,
        baseUrl,
        label: trim(candidate.label) || defaultHostLabel(baseUrl),
        token: typeof candidate.token === 'string' ? candidate.token.trim() : '',
      },
    ];
  }

  function removeHost(hosts, id) {
    return normalizeHostList(Array.isArray(hosts) ? hosts : []).filter((host) => host.id !== id);
  }

  function activeHost(hosts, activeId) {
    if (!Array.isArray(hosts)) return null;
    return hosts.find((host) => host.id === activeId) || null;
  }

  function resolveActiveHostId(hosts, activeId) {
    if (!Array.isArray(hosts) || hosts.length === 0) return '';
    if (hosts.some((host) => host.id === activeId)) return activeId;
    return hosts[0].id;
  }

  // Migrate the old single-host config (duocli_token for location.origin) into
  // the host list. A ?token= URL always upserts/activates the current origin;
  // once a host list exists the legacy key is only a compatibility mirror and
  // is ignored so it never overwrites another host's token.
  function migrateLegacyHosts(options = {}) {
    const originalHosts = parseStoredHosts(options.storedHosts);
    let hosts = originalHosts;
    let activeId = trim(options.storedActiveId);
    const legacyToken = trim(options.legacyToken);
    const urlToken = trim(options.urlToken);
    let normalizedOrigin = '';
    try {
      normalizedOrigin = normalizeBaseUrl(options.origin);
    } catch {
      normalizedOrigin = '';
    }

    if (urlToken && normalizedOrigin) {
      const existing = hosts.find((host) => host.baseUrl === normalizedOrigin);
      hosts = upsertHost(hosts, {
        id: existing ? existing.id : undefined,
        baseUrl: normalizedOrigin,
        token: urlToken,
      });
      const host = hosts.find((item) => item.baseUrl === normalizedOrigin);
      if (host) activeId = host.id;
    } else if (originalHosts.length === 0 && legacyToken && normalizedOrigin) {
      hosts = upsertHost(hosts, { baseUrl: normalizedOrigin, token: legacyToken });
      activeId = hosts[0].id;
    }

    const resolvedActiveId = resolveActiveHostId(hosts, activeId);
    const changed =
      JSON.stringify(originalHosts) !== JSON.stringify(hosts) ||
      resolvedActiveId !== trim(options.storedActiveId) ||
      (urlToken !== '' && normalizedOrigin !== '');
    return { hosts, activeId: resolvedActiveId, changed };
  }

  function buildApiUrl(baseUrl, path) {
    const base = normalizeBaseUrl(baseUrl);
    const suffix = String(path || '');
    if (!suffix) return base;
    return `${base}${suffix.startsWith('/') ? suffix : `/${suffix}`}`;
  }

  function buildWsUrl(baseUrl, path, token) {
    const url = new URL(normalizeBaseUrl(baseUrl));
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const basePath = url.pathname.replace(/\/+$/, '');
    const suffix = String(path || '/ws');
    url.pathname = `${basePath}${suffix.startsWith('/') ? suffix : `/${suffix}`}`;
    if (token !== undefined && token !== null && token !== '') {
      url.searchParams.set('token', String(token));
    }
    return url.toString();
  }

  function hostDisplayLabel(host) {
    if (!isObject(host)) return '';
    return trim(host.label) || defaultHostLabel(host.baseUrl);
  }

  function hostMatchesOrigin(host, origin) {
    try {
      return new URL(normalizeBaseUrl(host.baseUrl)).origin === new URL(normalizeBaseUrl(origin)).origin;
    } catch {
      return false;
    }
  }

  return {
    STORAGE_HOSTS_KEY,
    STORAGE_ACTIVE_HOST_KEY,
    normalizeBaseUrl,
    hostIdForUrl,
    defaultHostLabel,
    normalizeHostList,
    parseStoredHosts,
    serializeHosts,
    upsertHost,
    removeHost,
    activeHost,
    resolveActiveHostId,
    migrateLegacyHosts,
    buildApiUrl,
    buildWsUrl,
    hostDisplayLabel,
    hostMatchesOrigin,
  };
});
