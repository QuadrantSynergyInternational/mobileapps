const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const { shouldProxyHost } = require('./cloudflared-tunnel');

const DEFAULT_UPSTREAM_REGISTRY = 'https://registry.yarnpkg.com';
const DEFAULT_SOURCE_REGISTRIES = [];
const DEFAULT_TIMEOUT_MS = 30000;
const DIRECT_BYPASS_HOSTS = new Set(['registry.yarnpkg.com', 'registry.npmjs.org']);

function normalizePrefixes(sourceRegistries = DEFAULT_SOURCE_REGISTRIES) {
  const seen = new Set();
  const prefixes = [];

  for (const rawUrl of sourceRegistries) {
    const cleaned = String(rawUrl || '').trim().replace(/\/+$/, '');
    if (!cleaned) continue;

    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      prefixes.push(cleaned);
    }

    // Match both http:// and https:// lockfile resolved URLs for the same registry path.
    if (/^https:\/\//i.test(cleaned)) {
      const httpVariant = `http://${cleaned.slice('https://'.length)}`;
      if (!seen.has(httpVariant)) {
        seen.add(httpVariant);
        prefixes.push(httpVariant);
      }
    } else if (/^http:\/\//i.test(cleaned)) {
      const httpsVariant = `https://${cleaned.slice('http://'.length)}`;
      if (!seen.has(httpsVariant)) {
        seen.add(httpsVariant);
        prefixes.push(httpsVariant);
      }
    }
  }

  return prefixes;
}

function parseIntegrityHeader(rawIntegrity) {
  const hashes = [];
  const tokens = String(rawIntegrity || '').trim().split(/\s+/);
  for (const token of tokens) {
    const match = token.match(/^(sha512|sha256|sha1)-([A-Za-z0-9+/=]+)$/);
    if (match) {
      hashes.push({ algo: match[1], encoding: 'base64', expected: match[2] });
    }
  }
  return hashes;
}

function registerTarballEntry(tarballMap, resolvedUrl, rawIntegrity, normalizedPrefixes) {
  if (!resolvedUrl || normalizedPrefixes.length === 0) return;

  const [cleanUrl, fragment = ''] = String(resolvedUrl).trim().split('#');
  const matchedPrefix = normalizedPrefixes.find(
    (prefix) => cleanUrl === prefix || cleanUrl.startsWith(`${prefix}/`)
  );
  if (!matchedPrefix) return;

  const relativePath = cleanUrl.slice(matchedPrefix.length);
  if (!relativePath.includes('/-/') && !relativePath.endsWith('.tgz')) return;

  const hashes = parseIntegrityHeader(rawIntegrity);
  if (/^[0-9a-f]{40}$/i.test(fragment)) {
    hashes.push({ algo: 'sha1', encoding: 'hex', expected: fragment.toLowerCase() });
  }
  if (hashes.length === 0) return;

  try {
    const parsed = new URL(cleanUrl);
    const key = `${parsed.host.toLowerCase()}${parsed.pathname}`;
    tarballMap.set(key, { relativePath, hashes });
  } catch {
    // Ignore malformed resolved URLs
  }
}

function buildPackageTarballRelativePath(pkgName, version) {
  if (!pkgName || !version) return '';
  const baseName = pkgName.includes('/') ? pkgName.split('/').pop() : pkgName;
  return `/${pkgName}/-/${baseName}-${version}.tgz`;
}

function registerPackageSpecEntries(
  tarballMap,
  pkgName,
  version,
  rawIntegrity,
  normalizedPrefixes,
  explicitRegistry = ''
) {
  const relativePath = buildPackageTarballRelativePath(pkgName, version);
  if (!relativePath) return;

  const cleanRegistry = String(explicitRegistry || '').trim().replace(/\/+$/, '');
  const targets = cleanRegistry ? [cleanRegistry] : normalizedPrefixes;
  for (const prefix of targets) {
    registerTarballEntry(tarballMap, `${prefix}${relativePath}`, rawIntegrity, normalizedPrefixes);
  }
}

/**
 * Parse yarn.lock entries whose resolved URLs match sourceRegistries and carry cryptographic hashes.
 */
function parseYarnLockTarballs(lockContent, sourceRegistries = DEFAULT_SOURCE_REGISTRIES) {
  const normalizedPrefixes = normalizePrefixes(sourceRegistries);
  const tarballMap = new Map();
  if (!lockContent || normalizedPrefixes.length === 0) {
    return tarballMap;
  }

  let currentResolved = null;
  let currentIntegrity = null;

  const commitBlock = () => {
    if (!currentResolved) return;
    registerTarballEntry(tarballMap, currentResolved, currentIntegrity, normalizedPrefixes);
  };

  for (const rawLine of String(lockContent).split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '');
    if (line && !line.startsWith('#') && !/^\s/.test(line)) {
      commitBlock();
      currentResolved = null;
      currentIntegrity = null;
      continue;
    }

    const resolvedMatch = line.match(/^\s+resolved\s+"?([^"\s]+)"?/);
    if (resolvedMatch) {
      currentResolved = resolvedMatch[1].trim();
      continue;
    }

    const integrityMatch = line.match(/^\s+integrity\s+"?([^"\n]+)"?/);
    if (integrityMatch) {
      currentIntegrity = integrityMatch[1].trim();
    }
  }
  commitBlock();

  return tarballMap;
}

/**
 * Parse npm package-lock.json (v1/v2/v3) entries matching sourceRegistries.
 */
function parseNpmLockTarballs(lockContent, sourceRegistries = DEFAULT_SOURCE_REGISTRIES) {
  const normalizedPrefixes = normalizePrefixes(sourceRegistries);
  const tarballMap = new Map();
  if (!lockContent || normalizedPrefixes.length === 0) {
    return tarballMap;
  }

  let parsed;
  try {
    parsed = JSON.parse(String(lockContent));
  } catch {
    return tarballMap;
  }

  if (parsed && parsed.packages && typeof parsed.packages === 'object') {
    for (const pkg of Object.values(parsed.packages)) {
      if (pkg && typeof pkg === 'object') {
        registerTarballEntry(tarballMap, pkg.resolved, pkg.integrity, normalizedPrefixes);
      }
    }
  }

  const walkDeps = (deps) => {
    if (!deps || typeof deps !== 'object') return;
    for (const dep of Object.values(deps)) {
      if (!dep || typeof dep !== 'object') continue;
      registerTarballEntry(tarballMap, dep.resolved, dep.integrity, normalizedPrefixes);
      if (dep.dependencies) {
        walkDeps(dep.dependencies);
      }
    }
  };
  walkDeps(parsed && parsed.dependencies);

  return tarballMap;
}

function parsePnpmPackageKey(rawKey) {
  let key = String(rawKey || '').trim().replace(/:$/, '');
  if ((key.startsWith("'") && key.endsWith("'")) || (key.startsWith('"') && key.endsWith('"'))) {
    key = key.slice(1, -1);
  }
  key = key.replace(/^\/+/, '');
  const peerParenIdx = key.indexOf('(');
  if (peerParenIdx !== -1) {
    key = key.slice(0, peerParenIdx);
  }
  const peerUnderscoreIdx = key.indexOf('_');
  if (peerUnderscoreIdx !== -1 && /\d/.test(key.slice(0, peerUnderscoreIdx))) {
    key = key.slice(0, peerUnderscoreIdx);
  }

  const atMatch = key.match(/^(@[^/]+\/[^@/]+|[^@/]+)@([^/(:]+)$/);
  if (atMatch) {
    return { pkgName: atMatch[1], version: atMatch[2] };
  }

  const slashMatch = key.match(/^(@[^/]+\/[^/]+|[^/]+)\/([^/(:]+)$/);
  if (slashMatch) {
    return { pkgName: slashMatch[1], version: slashMatch[2] };
  }

  return null;
}

function unquoteYamlValue(raw) {
  const trimmed = String(raw || '').trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Parse pnpm-lock.yaml (v5/v6/v9) package resolutions matching sourceRegistries.
 */
function parsePnpmLockTarballs(lockContent, sourceRegistries = DEFAULT_SOURCE_REGISTRIES) {
  const normalizedPrefixes = normalizePrefixes(sourceRegistries);
  const tarballMap = new Map();
  if (!lockContent || normalizedPrefixes.length === 0) {
    return tarballMap;
  }

  let inPackages = false;
  let currentKey = null;
  let currentIntegrity = '';
  let currentTarball = '';
  let inResolution = false;

  const commitEntry = () => {
    if (!currentKey || !currentIntegrity) return;
    if (currentTarball) {
      registerTarballEntry(tarballMap, currentTarball, currentIntegrity, normalizedPrefixes);
      return;
    }
    const parsedKey = parsePnpmPackageKey(currentKey);
    if (parsedKey) {
      registerPackageSpecEntries(
        tarballMap,
        parsedKey.pkgName,
        parsedKey.version,
        currentIntegrity,
        normalizedPrefixes
      );
    }
  };

  for (const rawLine of String(lockContent).split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;

    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (indent === 0) {
      commitEntry();
      currentKey = null;
      currentIntegrity = '';
      currentTarball = '';
      inResolution = false;
      inPackages = trimmed === 'packages:' || trimmed === 'snapshots:';
      if (trimmed === 'snapshots:') inPackages = false;
      continue;
    }

    if (!inPackages) continue;

    if (indent === 2 && trimmed.endsWith(':')) {
      commitEntry();
      currentKey = trimmed;
      currentIntegrity = '';
      currentTarball = '';
      inResolution = false;
      continue;
    }

    if (!currentKey) continue;

    if (indent === 4) {
      if (trimmed.startsWith('resolution:')) {
        inResolution = true;
        const inline = trimmed.slice('resolution:'.length).trim();
        if (inline.startsWith('{') && inline.endsWith('}')) {
          const intMatch = inline.match(/integrity:\s*([^,}]+)/);
          const tarMatch = inline.match(/tarball:\s*([^,}]+)/);
          if (intMatch) currentIntegrity = unquoteYamlValue(intMatch[1]);
          if (tarMatch) currentTarball = unquoteYamlValue(tarMatch[1]);
          inResolution = false;
        }
      } else {
        inResolution = false;
      }
      continue;
    }

    if (inResolution && indent >= 6) {
      if (trimmed.startsWith('integrity:')) {
        currentIntegrity = unquoteYamlValue(trimmed.slice('integrity:'.length));
      } else if (trimmed.startsWith('tarball:')) {
        currentTarball = unquoteYamlValue(trimmed.slice('tarball:'.length));
      }
    }
  }
  commitEntry();

  return tarballMap;
}

function stripJsonTrailingCommas(jsoncText) {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < jsoncText.length; i += 1) {
    const ch = jsoncText[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < jsoncText.length && /\s/.test(jsoncText[j])) j += 1;
      if (j < jsoncText.length && (jsoncText[j] === '}' || jsoncText[j] === ']')) {
        continue;
      }
    }

    out += ch;
  }

  return out;
}

/**
 * Parse Bun text lockfile (bun.lock) entries matching sourceRegistries.
 */
function parseBunLockTarballs(lockContent, sourceRegistries = DEFAULT_SOURCE_REGISTRIES) {
  const normalizedPrefixes = normalizePrefixes(sourceRegistries);
  const tarballMap = new Map();
  if (!lockContent || normalizedPrefixes.length === 0) {
    return tarballMap;
  }

  let parsed;
  try {
    parsed = JSON.parse(stripJsonTrailingCommas(String(lockContent)));
  } catch {
    return tarballMap;
  }

  if (!parsed || !parsed.packages || typeof parsed.packages !== 'object') {
    return tarballMap;
  }

  for (const tuple of Object.values(parsed.packages)) {
    if (!Array.isArray(tuple) || tuple.length < 2) continue;
    const spec = typeof tuple[0] === 'string' ? tuple[0].trim() : '';
    const registryOrTarball = typeof tuple[1] === 'string' ? tuple[1].trim() : '';
    const integrity = typeof tuple[tuple.length - 1] === 'string' ? tuple[tuple.length - 1].trim() : '';

    if (!integrity) continue;
    if (registryOrTarball.includes('/-/') || registryOrTarball.endsWith('.tgz')) {
      registerTarballEntry(tarballMap, registryOrTarball, integrity, normalizedPrefixes);
      continue;
    }

    const lastAt = spec.lastIndexOf('@');
    if (lastAt <= 0) continue;
    const pkgName = spec.slice(0, lastAt);
    const version = spec.slice(lastAt + 1);
    registerPackageSpecEntries(
      tarballMap,
      pkgName,
      version,
      integrity,
      normalizedPrefixes,
      registryOrTarball
    );
  }

  return tarballMap;
}

/**
 * Load tarball hash entries from the lockfile matching the detected package manager.
 */
function loadLockfileTarballs(targetDir, manager, sourceRegistries = DEFAULT_SOURCE_REGISTRIES) {
  const candidatesByManager = {
    yarn: [{ file: 'yarn.lock', parser: parseYarnLockTarballs }],
    npm: [
      { file: 'package-lock.json', parser: parseNpmLockTarballs },
      { file: 'npm-shrinkwrap.json', parser: parseNpmLockTarballs },
    ],
    pnpm: [{ file: 'pnpm-lock.yaml', parser: parsePnpmLockTarballs }],
    bun: [{ file: 'bun.lock', parser: parseBunLockTarballs }],
  };

  const candidates = candidatesByManager[manager] || [];
  for (const { file, parser } of candidates) {
    const fullPath = path.join(targetDir, file);
    if (fs.existsSync(fullPath)) {
      const content = fs.readFileSync(fullPath, 'utf8');
      return parser(content, sourceRegistries);
    }
  }
  return new Map();
}

function verifyTarballBuffer(buffer, expectedHashes) {
  if (!Buffer.isBuffer(buffer) || !Array.isArray(expectedHashes) || expectedHashes.length === 0) {
    return false;
  }

  for (const algo of ['sha512', 'sha256', 'sha1']) {
    const matchingAlgo = expectedHashes.filter((h) => h.algo === algo);
    if (matchingAlgo.length > 0) {
      return matchingAlgo.some((h) => {
        const actual = crypto.createHash(h.algo).update(buffer).digest(h.encoding);
        return actual === h.expected;
      });
    }
  }

  return false;
}

function fetchPublicTarball(urlStr, timeoutMs = DEFAULT_TIMEOUT_MS, agent = null, redirectsLeft = 5) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      resolve(null);
      return;
    }

    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.get(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        headers: {
          'User-Agent': 'mobileapps-ci-npm-mirror',
          Accept: 'application/octet-stream,*/*',
        },
        agent: parsed.protocol === 'https:' ? agent : undefined,
        timeout: timeoutMs,
      },
      (res) => {
        if (
          res.statusCode &&
          [301, 302, 303, 307, 308].includes(res.statusCode) &&
          res.headers.location &&
          redirectsLeft > 0
        ) {
          res.resume();
          const nextUrl = new URL(res.headers.location, parsed).toString();
          resolve(fetchPublicTarball(nextUrl, timeoutMs, agent, redirectsLeft - 1));
          return;
        }

        if (res.statusCode !== 200) {
          res.resume();
          resolve(null);
          return;
        }

        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', () => resolve(null));
      }
    );

    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
  });
}

function reconstructTargetUrl(req) {
  if (/^https?:\/\//i.test(req.url || '')) {
    return req.url;
  }
  const host = req.headers.host;
  if (!host) return null;
  return `http://${host}${req.url || '/'}`;
}

function sanitizeForwardHeaders(headers, targetHost) {
  const next = { ...headers, host: targetHost };
  delete next['proxy-connection'];
  delete next['proxy-authorization'];
  return next;
}

function extractRegistryHosts(sourceRegistries = DEFAULT_SOURCE_REGISTRIES) {
  const hosts = new Set();
  for (const rawUrl of sourceRegistries) {
    const cleaned = String(rawUrl || '').trim();
    if (!cleaned) continue;
    try {
      const parsed = new URL(cleaned);
      if (parsed.hostname) {
        hosts.add(parsed.hostname.toLowerCase());
      }
    } catch {
      // Ignore malformed registry URLs
    }
  }
  return hosts;
}

function shouldUseUpstreamProxy(hostname, upstreamProxyUrl, directBypassHosts, proxyOnlyHosts) {
  if (!upstreamProxyUrl) return false;
  const normalizedHost = String(hostname || '').trim().toLowerCase();
  if (!normalizedHost) return false;
  if (directBypassHosts && directBypassHosts.has(normalizedHost)) return false;
  if (proxyOnlyHosts) {
    const patterns = proxyOnlyHosts instanceof Set ? Array.from(proxyOnlyHosts) : proxyOnlyHosts;
    return shouldProxyHost(normalizedHost, patterns);
  }
  return true;
}

function forwardHttpRequest(req, res, fullUrl, upstreamProxyUrl, directBypassHosts, proxyOnlyHosts) {
  let targetParsed;
  try {
    targetParsed = new URL(fullUrl);
  } catch {
    res.writeHead(400);
    res.end('Invalid proxy target URL');
    return;
  }

  const effectiveProxy = shouldUseUpstreamProxy(
    targetParsed.hostname,
    upstreamProxyUrl,
    directBypassHosts,
    proxyOnlyHosts
  )
    ? upstreamProxyUrl
    : '';

  let reqOptions;
  let client;
  if (effectiveProxy) {
    const proxyParsed = new URL(effectiveProxy);
    client = proxyParsed.protocol === 'https:' ? https : http;
    reqOptions = {
      hostname: proxyParsed.hostname,
      port: Number(proxyParsed.port) || (proxyParsed.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: fullUrl,
      headers: sanitizeForwardHeaders(req.headers, targetParsed.host),
    };
  } else {
    client = targetParsed.protocol === 'https:' ? https : http;
    reqOptions = {
      hostname: targetParsed.hostname,
      port: Number(targetParsed.port) || (targetParsed.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: `${targetParsed.pathname}${targetParsed.search}`,
      headers: sanitizeForwardHeaders(req.headers, targetParsed.host),
    };
  }

  const upstreamReq = client.request(reqOptions, (upstreamRes) => {
    res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
    upstreamRes.pipe(res);
  });

  upstreamReq.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502);
    }
    res.end('Bad Gateway');
  });

  req.pipe(upstreamReq);
}

function handleConnectTunnel(req, clientSocket, head, upstreamProxyUrl, directBypassHosts, proxyOnlyHosts) {
  const [rawHost, rawPort] = String(req.url || '').split(':');
  const targetHost = (rawHost || '').trim();
  const targetPort = Number(rawPort || 443);
  if (!targetHost || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }

  const useDirect = !shouldUseUpstreamProxy(
    targetHost,
    upstreamProxyUrl,
    directBypassHosts,
    proxyOnlyHosts
  );
  if (useDirect) {
    const targetSocket = net.connect(targetPort, targetHost, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) targetSocket.write(head);
      targetSocket.pipe(clientSocket);
      clientSocket.pipe(targetSocket);
    });
    targetSocket.on('error', () => {
      clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    clientSocket.on('error', () => targetSocket.destroy());
    return;
  }

  const proxyParsed = new URL(upstreamProxyUrl);
  const proxyClient = proxyParsed.protocol === 'https:' ? https : http;
  const proxyReq = proxyClient.request({
    hostname: proxyParsed.hostname,
    port: Number(proxyParsed.port) || (proxyParsed.protocol === 'https:' ? 443 : 80),
    method: 'CONNECT',
    path: `${targetHost}:${targetPort}`,
    headers: { Host: `${targetHost}:${targetPort}` },
  });

  proxyReq.on('connect', (proxyRes, proxySocket, proxyHead) => {
    if (proxyRes.statusCode !== 200) {
      proxySocket.destroy();
      clientSocket.end(`HTTP/1.1 ${proxyRes.statusCode || 502} Bad Gateway\r\n\r\n`);
      return;
    }
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (proxyHead && proxyHead.length > 0) clientSocket.write(proxyHead);
    if (head && head.length > 0) proxySocket.write(head);
    proxySocket.pipe(clientSocket);
    clientSocket.pipe(proxySocket);
    clientSocket.on('error', () => proxySocket.destroy());
    proxySocket.on('error', () => clientSocket.destroy());
  });

  proxyReq.on('error', () => {
    clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  proxyReq.end();
}

/**
 * Start a local HTTP proxy that serves hash-verified public tarballs directly from upstreamRegistry
 * and transparently forwards internal/unverified requests through upstreamProxyUrl (e.g. cloudflared).
 */
async function startNpmMirrorProxy({
  tarballMap,
  upstreamProxyUrl = '',
  upstreamRegistry = DEFAULT_UPSTREAM_REGISTRY,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  directBypassHosts = DIRECT_BYPASS_HOSTS,
  proxyOnlyHosts = null,
  fetchTarballFn,
} = {}) {
  const normalizedRegistry = String(upstreamRegistry || DEFAULT_UPSTREAM_REGISTRY).replace(/\/+$/, '');
  const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32 });
  const fetchPublic =
    fetchTarballFn || ((url) => fetchPublicTarball(url, timeoutMs, httpsAgent));

  const stats = {
    publicHits: 0,
    upstreamFallbacks: 0,
    passthrough: 0,
  };

  const server = http.createServer(async (req, res) => {
    const fullUrl = reconstructTargetUrl(req);
    if (!fullUrl) {
      res.writeHead(400);
      res.end('Missing Host header');
      return;
    }

    let parsed;
    try {
      parsed = new URL(fullUrl);
    } catch {
      res.writeHead(400);
      res.end('Invalid URL');
      return;
    }

    const key = `${parsed.host.toLowerCase()}${parsed.pathname}`;
    const entry = req.method === 'GET' && tarballMap ? tarballMap.get(key) : null;

    if (entry) {
      const publicUrl = `${normalizedRegistry}${entry.relativePath}`;
      const tarballBuf = await fetchPublic(publicUrl);
      if (tarballBuf && verifyTarballBuffer(tarballBuf, entry.hashes)) {
        stats.publicHits += 1;
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(tarballBuf.length),
        });
        res.end(tarballBuf);
        return;
      }
      stats.upstreamFallbacks += 1;
    } else {
      stats.passthrough += 1;
    }

    forwardHttpRequest(req, res, fullUrl, upstreamProxyUrl, directBypassHosts, proxyOnlyHosts);
  });

  server.on('connect', (req, clientSocket, head) => {
    handleConnectTunnel(req, clientSocket, head, upstreamProxyUrl, directBypassHosts, proxyOnlyHosts);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : 0;

  return {
    port,
    proxyUrl: `http://127.0.0.1:${port}`,
    stats,
    close: () =>
      new Promise((resolve) => {
        httpsAgent.destroy();
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
        server.close(() => resolve());
      }),
  };
}

module.exports = {
  DEFAULT_UPSTREAM_REGISTRY,
  DEFAULT_SOURCE_REGISTRIES,
  DEFAULT_TIMEOUT_MS,
  DIRECT_BYPASS_HOSTS,
  extractRegistryHosts,
  shouldUseUpstreamProxy,
  parseYarnLockTarballs,
  parseNpmLockTarballs,
  parsePnpmLockTarballs,
  parseBunLockTarballs,
  loadLockfileTarballs,
  verifyTarballBuffer,
  fetchPublicTarball,
  startNpmMirrorProxy,
};
