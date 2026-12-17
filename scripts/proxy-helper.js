const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const tls = require('tls');
const { httpRequest } = require('./ci-helper');

const DEFAULT_PROXY_CONFIG_PATH = path.join(__dirname, 'proxy.config.json');
const DEFAULT_PROBE_TIMEOUT_MS = 5000;
const DEFAULT_PROBE_CONCURRENCY = 10;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_REGISTRY_PROBE_URLS = {
  yarn: 'https://registry.yarnpkg.com',
  npm: 'https://registry.npmjs.org',
  pnpm: 'https://registry.npmjs.org',
  bun: 'https://registry.npmjs.org',
};
const DEFAULT_SOURCES = [
  {
    protocol: 'http',
    url: 'https://raw.githubusercontent.com/proxygenerator1/ProxyGenerator/main/Stable/country/Indonesia/http.txt',
  },
  {
    protocol: 'https',
    url: 'https://raw.githubusercontent.com/proxygenerator1/ProxyGenerator/main/Stable/country/Indonesia/https.txt',
  },
];

/**
 * Load and validate the repository proxy configuration file.
 */
function loadProxyConfig(configPath = DEFAULT_PROXY_CONFIG_PATH) {
  if (!fs.existsSync(configPath)) {
    return {
      enabled: false,
      sources: DEFAULT_SOURCES,
      probeTimeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
      probeConcurrency: DEFAULT_PROBE_CONCURRENCY,
      maxAttempts: DEFAULT_MAX_ATTEMPTS,
      probeUrl: '',
      registryProbeUrls: { ...DEFAULT_REGISTRY_PROBE_URLS },
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid proxy config JSON at "${configPath}": ${err.message}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Proxy config at "${configPath}" must be a JSON object.`);
  }

  if (parsed.enabled !== undefined && typeof parsed.enabled !== 'boolean') {
    throw new Error(`Proxy config "enabled" at "${configPath}" must be a boolean.`);
  }

  let maxAttempts = DEFAULT_MAX_ATTEMPTS;
  if (parsed.maxAttempts !== undefined) {
    if (parsed.maxAttempts === null) {
      maxAttempts = null;
    } else if (Number.isInteger(parsed.maxAttempts) && parsed.maxAttempts > 0) {
      maxAttempts = parsed.maxAttempts;
    } else {
      throw new Error(
        `Proxy config "maxAttempts" at "${configPath}" must be a positive integer or null.`
      );
    }
  }

  const sources =
    Array.isArray(parsed.sources) && parsed.sources.length > 0 ? parsed.sources : DEFAULT_SOURCES;
  const probeTimeoutMs =
    Number.isInteger(parsed.probeTimeoutMs) && parsed.probeTimeoutMs > 0
      ? parsed.probeTimeoutMs
      : DEFAULT_PROBE_TIMEOUT_MS;
  const probeConcurrency =
    Number.isInteger(parsed.probeConcurrency) && parsed.probeConcurrency > 0
      ? parsed.probeConcurrency
      : DEFAULT_PROBE_CONCURRENCY;
  const probeUrl = typeof parsed.probeUrl === 'string' ? parsed.probeUrl.trim() : '';

  const registryProbeUrls = { ...DEFAULT_REGISTRY_PROBE_URLS };
  if (
    parsed.registryProbeUrls &&
    typeof parsed.registryProbeUrls === 'object' &&
    !Array.isArray(parsed.registryProbeUrls)
  ) {
    for (const [manager, url] of Object.entries(parsed.registryProbeUrls)) {
      if (typeof url === 'string' && url.trim()) {
        registryProbeUrls[manager.toLowerCase()] = url.trim();
      }
    }
  }

  return {
    enabled: parsed.enabled === true,
    sources,
    probeTimeoutMs,
    probeConcurrency,
    maxAttempts,
    probeUrl,
    registryProbeUrls,
  };
}

/**
 * Parse a newline-delimited proxy list into normalized http:// or https:// proxy URLs.
 */
function parseProxyList(rawText, defaultProtocol = 'http') {
  const proto = String(defaultProtocol || 'http').trim().toLowerCase();
  if (proto !== 'http' && proto !== 'https') {
    throw new Error(`Unsupported proxy protocol "${defaultProtocol}". Expected "http" or "https".`);
  }

  const seen = new Set();
  const proxies = [];
  const lines = String(rawText || '').split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(line) ? line : `${proto}://${line}`;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      if (!parsed.hostname) continue;

      const defaultPort = parsed.protocol === 'https:' ? '443' : '80';
      const explicitDefaultPort = candidate.endsWith(`:${defaultPort}`);
      const portStr = parsed.port || (explicitDefaultPort ? defaultPort : '');
      if (!portStr) continue;

      const portNum = Number(portStr);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) continue;

      const normalized = `${parsed.protocol}//${parsed.hostname}:${portNum}`;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        proxies.push(normalized);
      }
    } catch {
      // Skip malformed proxy entries
    }
  }

  return proxies;
}

/**
 * Fetch and deduplicate proxy candidates from all configured ProxyGenerator list URLs.
 */
async function fetchProxyCandidates(sources = DEFAULT_SOURCES, { fetchFn = httpRequest } = {}) {
  const seen = new Set();
  const candidates = [];
  const errors = [];

  const results = await Promise.allSettled(
    sources.map(async (source) => {
      if (!source || !source.url) {
        throw new Error('Proxy source entry is missing a URL.');
      }
      const res = await fetchFn(source.url, { method: 'GET' });
      if (!res || !res.ok) {
        const status = res ? `${res.status} ${res.statusText}`.trim() : 'no response';
        throw new Error(`HTTP ${status} from ${source.url}`);
      }
      return parseProxyList(res.body, source.protocol || 'http');
    })
  );

  for (const result of results) {
    if (result.status === 'fulfilled') {
      for (const proxyUrl of result.value) {
        if (!seen.has(proxyUrl)) {
          seen.add(proxyUrl);
          candidates.push(proxyUrl);
        }
      }
    } else {
      errors.push(result.reason ? result.reason.message : String(result.reason));
    }
  }

  if (candidates.length === 0) {
    const detail = errors.length > 0 ? ` (${errors.join('; ')})` : '';
    throw new Error(`Failed to load any proxy candidates from configured sources${detail}.`);
  }

  if (errors.length > 0) {
    console.warn(`[proxy] Warning: some proxy sources failed: ${errors.join('; ')}`);
  }

  return candidates;
}

/**
 * Probe a single HTTP/HTTPS proxy end-to-end against targetUrl.
 * For HTTPS targets, verifies CONNECT tunneling, TLS verification, and an HTTP HEAD response.
 */
function probeProxy(proxyUrl, targetUrl, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let proxyParsed;
    let targetParsed;
    try {
      proxyParsed = new URL(proxyUrl);
      targetParsed = new URL(targetUrl);
    } catch (err) {
      resolve({ ok: false, proxyUrl, latencyMs: Infinity, reason: err.message });
      return;
    }

    const startedAt = Date.now();
    const proxyClient = proxyParsed.protocol === 'https:' ? https : http;
    const proxyPort = Number(proxyParsed.port) || (proxyParsed.protocol === 'https:' ? 443 : 80);
    const targetPort = Number(targetParsed.port) || (targetParsed.protocol === 'https:' ? 443 : 80);
    const targetAuthority = `${targetParsed.hostname}:${targetPort}`;

    let settled = false;
    let activeReq = null;
    let activeSocket = null;
    let activeTlsSocket = null;

    const cleanup = () => {
      if (activeTlsSocket && !activeTlsSocket.destroyed) activeTlsSocket.destroy();
      if (activeSocket && !activeSocket.destroyed) activeSocket.destroy();
      if (activeReq && !activeReq.destroyed) activeReq.destroy();
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, proxyUrl, latencyMs: Infinity, reason: 'timeout' });
    }, timeoutMs);

    if (targetParsed.protocol === 'https:') {
      activeReq = proxyClient.request({
        host: proxyParsed.hostname,
        port: proxyPort,
        method: 'CONNECT',
        path: targetAuthority,
        headers: {
          Host: targetAuthority,
          'Proxy-Connection': 'close',
        },
      });

      activeReq.on('connect', (res, socket) => {
        activeSocket = socket;
        if (settled) {
          cleanup();
          return;
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          finish({ ok: false, proxyUrl, latencyMs: Infinity, reason: `CONNECT HTTP ${res.statusCode}` });
          return;
        }

        const tlsSocket = tls.connect({ socket, servername: targetParsed.hostname }, () => {
          if (settled) return;
          tlsSocket.write(
            `HEAD / HTTP/1.1\r\nHost: ${targetParsed.host}\r\nUser-Agent: mobileapps-ci-proxy-probe\r\nConnection: close\r\n\r\n`
          );
        });
        activeTlsSocket = tlsSocket;

        let buffer = '';
        tlsSocket.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          const match = buffer.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/);
          if (match) {
            finish({
              ok: true,
              proxyUrl,
              latencyMs: Date.now() - startedAt,
              statusCode: Number(match[1]),
            });
          } else if (buffer.length > 1024) {
            finish({ ok: false, proxyUrl, latencyMs: Infinity, reason: 'invalid HTTP response' });
          }
        });

        tlsSocket.on('error', (err) => {
          finish({ ok: false, proxyUrl, latencyMs: Infinity, reason: `TLS error: ${err.message}` });
        });

        tlsSocket.on('close', () => {
          finish({ ok: false, proxyUrl, latencyMs: Infinity, reason: 'closed before HTTP response' });
        });
      });

      activeReq.on('response', (res) => {
        res.resume();
        finish({
          ok: false,
          proxyUrl,
          latencyMs: Infinity,
          reason: `unexpected HTTP ${res.statusCode} to CONNECT`,
        });
      });

      activeReq.on('error', (err) => {
        finish({ ok: false, proxyUrl, latencyMs: Infinity, reason: err.message });
      });

      activeReq.end();
      return;
    }

    activeReq = proxyClient.request({
      host: proxyParsed.hostname,
      port: proxyPort,
      method: 'HEAD',
      path: targetParsed.toString(),
      headers: {
        Host: targetParsed.host,
        'User-Agent': 'mobileapps-ci-proxy-probe',
        Connection: 'close',
      },
    });

    activeReq.on('response', (res) => {
      res.resume();
      if (res.statusCode && res.statusCode >= 100 && res.statusCode < 600) {
        finish({
          ok: true,
          proxyUrl,
          latencyMs: Date.now() - startedAt,
          statusCode: res.statusCode,
        });
      } else {
        finish({ ok: false, proxyUrl, latencyMs: Infinity, reason: 'invalid HTTP status' });
      }
    });

    activeReq.on('error', (err) => {
      finish({ ok: false, proxyUrl, latencyMs: Infinity, reason: err.message });
    });

    activeReq.end();
  });
}

/**
 * Probe candidate proxies with bounded concurrency and return working proxies sorted by latency.
 */
async function probeProxies(
  candidates,
  targetUrl,
  { timeoutMs = DEFAULT_PROBE_TIMEOUT_MS, concurrency = DEFAULT_PROBE_CONCURRENCY, probeFn = probeProxy } = {}
) {
  const working = [];
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), candidates.length);

  async function worker() {
    while (nextIndex < candidates.length) {
      const idx = nextIndex++;
      const candidate = candidates[idx];
      const result = await probeFn(candidate, targetUrl, timeoutMs);
      if (result && result.ok) {
        working.push(result);
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  working.sort((a, b) => a.latencyMs - b.latencyMs);
  return working;
}

/**
 * Resolve ranked working Indonesia proxies when proxy config is enabled, or return null when disabled.
 * Throws immediately in strict mode if enabled and no working proxy is reachable.
 */
async function resolveStableProxies({
  targetUrl,
  config,
  configPath = DEFAULT_PROXY_CONFIG_PATH,
  fetchFn = httpRequest,
  probeFn = probeProxy,
} = {}) {
  const resolvedConfig = config || loadProxyConfig(configPath);
  if (!resolvedConfig.enabled) {
    return null;
  }

  const effectiveTarget = resolvedConfig.probeUrl || targetUrl;
  if (!effectiveTarget) {
    throw new Error('Proxy target URL is required when proxy is enabled.');
  }

  console.log(`[proxy] Proxy enabled in config; fetching Indonesia proxy list...`);
  const candidates = await fetchProxyCandidates(resolvedConfig.sources, { fetchFn });

  console.log(
    `[proxy] Probing ${candidates.length} Indonesia proxy candidates against ${effectiveTarget}...`
  );
  const working = await probeProxies(candidates, effectiveTarget, {
    timeoutMs: resolvedConfig.probeTimeoutMs,
    concurrency: resolvedConfig.probeConcurrency,
    probeFn,
  });

  if (working.length === 0) {
    throw new Error(
      `No reachable working Indonesia proxy found (tested ${candidates.length} candidates against ${effectiveTarget}).`
    );
  }

  const best = working[0];
  console.log(
    `[proxy] Selected ${best.proxyUrl} (${best.latencyMs}ms; ${working.length}/${candidates.length} reachable).`
  );

  return {
    primary: best.proxyUrl,
    proxies: working.map((entry) => entry.proxyUrl),
    maxAttempts: resolvedConfig.maxAttempts,
    testedCount: candidates.length,
    working,
  };
}

/**
 * Return the ordered list of proxy URLs to try (bounded by maxAttempts, or [null] when disabled).
 */
function selectAttemptProxies(proxyInfo, fallbackMaxAttempts = DEFAULT_MAX_ATTEMPTS) {
  if (!proxyInfo || !Array.isArray(proxyInfo.proxies) || proxyInfo.proxies.length === 0) {
    return [null];
  }
  if (proxyInfo.maxAttempts === null) {
    return [...proxyInfo.proxies];
  }
  const limit =
    Number.isInteger(proxyInfo.maxAttempts) && proxyInfo.maxAttempts > 0
      ? proxyInfo.maxAttempts
      : fallbackMaxAttempts;
  return proxyInfo.proxies.slice(0, limit);
}

/**
 * Apply a proxy URL to standard HTTP/HTTPS proxy environment variables.
 */
function applyProxyEnv(env, proxyUrl, extraVars = {}) {
  if (!proxyUrl) return { ...env };
  return {
    ...env,
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    ...extraVars,
  };
}

module.exports = {
  DEFAULT_PROXY_CONFIG_PATH,
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_PROBE_CONCURRENCY,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_REGISTRY_PROBE_URLS,
  DEFAULT_SOURCES,
  loadProxyConfig,
  parseProxyList,
  fetchProxyCandidates,
  probeProxy,
  probeProxies,
  resolveStableProxies,
  selectAttemptProxies,
  applyProxyEnv,
};
