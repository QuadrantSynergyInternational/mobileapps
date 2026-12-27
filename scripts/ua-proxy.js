#!/usr/bin/env node
/**
 * Lightweight local forward HTTP/HTTPS proxy for CI runners.
 *
 * - Plain HTTP requests to matching hosts have User-Agent set to APPCENTER_USER_AGENT.
 * - HTTPS CONNECT tunnels to matching hosts are terminated locally using an ephemeral
 *   runner CA so User-Agent can be injected, then re-sent over verified upstream TLS.
 * - All other hosts are passed through as raw TCP tunnels without TLS interception.
 */
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');

const { APPCENTER_USER_AGENT, isQuadrantHost, parseCliArgs } = require('./ci-helper');

const DEFAULT_CERT_HOSTS = ['quadrant-si.id', '*.quadrant-si.id'];
const NO_PROXY_HOSTS = 'localhost,127.0.0.1,::1';
const READY_FILE = 'ready.json';
const ERROR_FILE = 'error.txt';
const CONNECT_TARGET = Symbol('connectTarget');
const READY_TIMEOUT_MS = 15000;
const READY_POLL_MS = 50;

function resolveOpensslBinary() {
  if (process.env.OPENSSL_BIN) {
    return process.env.OPENSSL_BIN;
  }

  if (process.platform === 'win32') {
    const candidates = [
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'usr', 'bin', 'openssl.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'OpenSSL-Win64', 'bin', 'openssl.exe'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }

  return 'openssl';
}

function formatSanList(hosts) {
  return hosts
    .map((host) => (net.isIP(host) ? `IP:${host}` : `DNS:${host}`))
    .join(',');
}

function resolveSystemCaBundle() {
  const candidates = [
    process.env.SSL_CERT_FILE,
    process.env.CURL_CA_BUNDLE,
    process.env.GIT_SSL_CAINFO,
    '/etc/ssl/certs/ca-certificates.crt',
    '/etc/pki/tls/certs/ca-bundle.crt',
    '/etc/ssl/ca-bundle.pem',
    '/etc/ssl/cert.pem',
    '/opt/homebrew/etc/openssl@3/cert.pem',
    '/usr/local/etc/openssl@3/cert.pem',
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'mingw64', 'etc', 'ssl', 'certs', 'ca-bundle.crt'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'mingw64', 'ssl', 'certs', 'ca-bundle.crt'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'usr', 'ssl', 'certs', 'ca-bundle.crt'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const content = fs.readFileSync(candidate, 'utf8');
      if (content.includes('BEGIN CERTIFICATE')) {
        return content;
      }
    }
  }

  return tls.rootCertificates.join('\n');
}

function generateCaAndCert(certDir, { hosts = DEFAULT_CERT_HOSTS, opensslBin = resolveOpensslBinary() } = {}) {
  fs.mkdirSync(certDir, { recursive: true, mode: 0o700 });

  const caKeyPath = path.join(certDir, 'ca.key');
  const caCertPath = path.join(certDir, 'ca.pem');
  const caExtPath = path.join(certDir, 'ca.ext');
  const leafKeyPath = path.join(certDir, 'leaf.key');
  const leafCsrPath = path.join(certDir, 'leaf.csr');
  const leafCertPath = path.join(certDir, 'leaf.pem');
  const leafExtPath = path.join(certDir, 'leaf.ext');
  const serialPath = path.join(certDir, 'ca.srl');

  const execOpts = { stdio: ['ignore', 'ignore', 'pipe'] };

  fs.writeFileSync(
    caExtPath,
    [
      '[req]',
      'distinguished_name = dn',
      'x509_extensions = v3_ca',
      'prompt = no',
      '[dn]',
      'CN = AppCenter Local UA Proxy CA',
      '[v3_ca]',
      'basicConstraints = critical,CA:TRUE',
      'keyUsage = critical,keyCertSign,cRLSign',
      'subjectKeyIdentifier = hash',
    ].join('\n'),
    'utf8'
  );

  execFileSync(
    opensslBin,
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      caKeyPath,
      '-out',
      caCertPath,
      '-days',
      '2',
      '-config',
      caExtPath,
    ],
    execOpts
  );
  fs.chmodSync(caKeyPath, 0o600);

  fs.writeFileSync(
    leafExtPath,
    [
      'basicConstraints = critical,CA:FALSE',
      'keyUsage = critical,digitalSignature,keyEncipherment',
      'extendedKeyUsage = serverAuth',
      `subjectAltName = ${formatSanList(hosts)}`,
    ].join('\n'),
    'utf8'
  );

  execFileSync(
    opensslBin,
    [
      'req',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      leafKeyPath,
      '-out',
      leafCsrPath,
      '-subj',
      `/CN=${hosts[0]}`,
    ],
    execOpts
  );
  fs.chmodSync(leafKeyPath, 0o600);

  execFileSync(
    opensslBin,
    [
      'x509',
      '-req',
      '-in',
      leafCsrPath,
      '-CA',
      caCertPath,
      '-CAkey',
      caKeyPath,
      '-CAcreateserial',
      '-CAserial',
      serialPath,
      '-out',
      leafCertPath,
      '-days',
      '2',
      '-extfile',
      leafExtPath,
    ],
    execOpts
  );

  const ca = fs.readFileSync(caCertPath);
  const key = fs.readFileSync(leafKeyPath);
  const cert = fs.readFileSync(leafCertPath);

  // SSL_CERT_FILE, CURL_CA_BUNDLE, and GIT_SSL_CAINFO replace (not append to) the root store,
  // so ship a combined bundle containing both system roots and the ephemeral proxy CA.
  const caBundlePath = path.join(certDir, 'ca-bundle.pem');
  const systemCa = resolveSystemCaBundle();
  fs.writeFileSync(caBundlePath, `${systemCa.trimEnd()}\n${ca.toString('utf8').trimStart()}\n`, 'utf8');

  for (const tempFile of [caExtPath, leafCsrPath, leafExtPath, serialPath]) {
    fs.rmSync(tempFile, { force: true });
  }

  return {
    caPath: caCertPath,
    caBundlePath,
    caKeyPath,
    keyPath: leafKeyPath,
    certPath: leafCertPath,
    ca,
    key,
    cert,
  };
}

function parseConnectTarget(rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!value) return null;

  let host = '';
  let portStr = '443';

  if (value.startsWith('[')) {
    const closeIdx = value.indexOf(']');
    if (closeIdx === -1) return null;
    host = value.slice(1, closeIdx);
    const rest = value.slice(closeIdx + 1);
    if (rest.startsWith(':')) {
      portStr = rest.slice(1);
    }
  } else {
    const colonIdx = value.lastIndexOf(':');
    if (colonIdx !== -1) {
      host = value.slice(0, colonIdx);
      portStr = value.slice(colonIdx + 1);
    } else {
      host = value;
    }
  }

  const port = Number(portStr);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }

  return { host, port };
}

function parseTargetUrl(req, defaultTarget = null) {
  const rawUrl = String(req.url || '/');
  if (/^https?:\/\//i.test(rawUrl)) {
    try {
      return new URL(rawUrl);
    } catch {
      return null;
    }
  }

  if (defaultTarget) {
    const hostAuthority = net.isIPv6(defaultTarget.host) ? `[${defaultTarget.host}]` : defaultTarget.host;
    const defaultHost = defaultTarget.port === 443 ? hostAuthority : `${hostAuthority}:${defaultTarget.port}`;
    try {
      return new URL(rawUrl, `https://${defaultHost}`);
    } catch {
      return null;
    }
  }

  if (!req.headers.host) return null;
  try {
    return new URL(rawUrl, `http://${req.headers.host}`);
  } catch {
    return null;
  }
}

function buildForwardHeaders(headers, targetUrl, matchHost, userAgent) {
  const isTargetMatch = matchHost(targetUrl.hostname);
  const next = {};

  for (const [key, value] of Object.entries(headers || {})) {
    const lower = key.toLowerCase();
    if (lower === 'proxy-connection' || lower === 'proxy-authorization' || lower === 'host') {
      continue;
    }
    if (isTargetMatch && lower === 'user-agent') {
      continue;
    }
    next[key] = value;
  }

  next.host = targetUrl.host;
  if (isTargetMatch) {
    next['user-agent'] = userAgent;
  }

  return next;
}

function forwardHttpRequest(req, res, { defaultTarget = null, matchHost, userAgent, upstreamCa }) {
  const targetUrl = parseTargetUrl(req, defaultTarget);
  if (!targetUrl) {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('Bad Request');
    return;
  }

  const isHttps = targetUrl.protocol === 'https:';
  const client = isHttps ? https : http;
  const hostname = targetUrl.hostname.replace(/^\[|\]$/g, '');
  const reqOptions = {
    protocol: targetUrl.protocol,
    hostname,
    port: Number(targetUrl.port) || (isHttps ? 443 : 80),
    method: req.method,
    path: `${targetUrl.pathname}${targetUrl.search}`,
    headers: buildForwardHeaders(req.headers, targetUrl, matchHost, userAgent),
  };

  if (isHttps) {
    if (!net.isIP(hostname)) {
      reqOptions.servername = hostname;
    }
    if (upstreamCa) {
      reqOptions.ca = upstreamCa;
    }
  }

  const upstreamReq = client.request(reqOptions, (upstreamRes) => {
    res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
    upstreamRes.pipe(res);
  });

  upstreamReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end(`Bad Gateway: ${err.message}`);
    } else {
      res.destroy();
    }
  });

  req.on('aborted', () => upstreamReq.destroy());
  req.pipe(upstreamReq);
}

function tunnelRawTcp(clientSocket, head, target, activeSockets) {
  const targetSocket = net.connect(target.port, target.host, () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length > 0) {
      targetSocket.write(head);
    }
    targetSocket.pipe(clientSocket);
    clientSocket.pipe(targetSocket);
  });

  if (activeSockets) {
    activeSockets.add(clientSocket);
    activeSockets.add(targetSocket);
    clientSocket.once('close', () => activeSockets.delete(clientSocket));
    targetSocket.once('close', () => activeSockets.delete(targetSocket));
  }

  targetSocket.on('error', () => {
    if (!clientSocket.destroyed) {
      clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    }
  });
  clientSocket.on('error', () => targetSocket.destroy());
}

function closeHttpServer(server) {
  return new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

async function startUaProxy({
  host = '127.0.0.1',
  port = 0,
  userAgent = APPCENTER_USER_AGENT,
  matchHost = isQuadrantHost,
  certHosts = DEFAULT_CERT_HOSTS,
  cert = null,
  certDir = null,
  upstreamCa = null,
} = {}) {
  const ownsCertDir = !cert && !certDir;
  const resolvedCertDir =
    certDir || (cert ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'appcenter-ua-proxy-')));
  const resolvedCert = cert || generateCaAndCert(resolvedCertDir, { hosts: certHosts });

  const activeSockets = new Set();

  const innerServer = http.createServer((req, res) => {
    const target = req.socket[CONNECT_TARGET] || null;
    forwardHttpRequest(req, res, { defaultTarget: target, matchHost, userAgent, upstreamCa });
  });

  const server = http.createServer((req, res) => {
    forwardHttpRequest(req, res, { matchHost, userAgent, upstreamCa });
  });

  server.on('connect', (req, clientSocket, head) => {
    const target = parseConnectTarget(req.url);
    if (!target) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }

    if (!matchHost(target.host)) {
      tunnelRawTcp(clientSocket, head, target, activeSockets);
      return;
    }

    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length > 0) {
      clientSocket.unshift(head);
    }

    const tlsSocket = new tls.TLSSocket(clientSocket, {
      isServer: true,
      key: resolvedCert.key,
      cert: resolvedCert.cert,
      ALPNProtocols: ['http/1.1'],
    });
    tlsSocket[CONNECT_TARGET] = target;
    activeSockets.add(tlsSocket);
    activeSockets.add(clientSocket);
    tlsSocket.once('close', () => activeSockets.delete(tlsSocket));
    clientSocket.once('close', () => activeSockets.delete(clientSocket));

    tlsSocket.on('error', () => tlsSocket.destroy());
    clientSocket.on('error', () => tlsSocket.destroy());

    innerServer.emit('connection', tlsSocket);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  const address = server.address();
  const proxyUrl = `http://${host}:${address.port}`;

  return {
    proxyUrl,
    port: address.port,
    caPath: resolvedCert.caPath,
    caBundlePath: resolvedCert.caBundlePath,
    ca: resolvedCert.ca,
    certDir: resolvedCertDir,
    async close() {
      for (const socket of activeSockets) {
        socket.destroy();
      }
      activeSockets.clear();
      await Promise.all([closeHttpServer(server), closeHttpServer(innerServer)]);
      if (ownsCertDir && resolvedCertDir) {
        fs.rmSync(resolvedCertDir, { recursive: true, force: true });
      }
    },
  };
}

function buildProxyEnv(proxyUrl, caPath, pid, stateDir, caBundlePath = caPath) {
  return {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    NO_PROXY: NO_PROXY_HOSTS,
    no_proxy: NO_PROXY_HOSTS,
    YARN_HTTP_PROXY: proxyUrl,
    YARN_HTTPS_PROXY: proxyUrl,
    npm_config_proxy: proxyUrl,
    npm_config_https_proxy: proxyUrl,
    NODE_EXTRA_CA_CERTS: caPath,
    NODE_USE_ENV_PROXY: '1',
    GIT_SSL_CAINFO: caBundlePath,
    SSL_CERT_FILE: caBundlePath,
    CURL_CA_BUNDLE: caBundlePath,
    APPCENTER_UA_PROXY_PID: String(pid),
    APPCENTER_UA_PROXY_DIR: stateDir,
  };
}

function writeAtomic(filePath, content) {
  const tempPath = `${filePath}.tmp`;
  fs.writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tempPath, filePath);
}

function writeGithubEnv(vars) {
  const envFile = process.env.GITHUB_ENV;
  if (!envFile) return;

  const lines = Object.entries(vars).map(([key, value]) => `${key}=${value}`);
  fs.appendFileSync(envFile, `${lines.join('\n')}\n`, 'utf8');
}

async function runServe(stateDir) {
  const readyPath = path.join(stateDir, READY_FILE);
  const errorPath = path.join(stateDir, ERROR_FILE);
  const certDir = path.join(stateDir, 'certs');

  try {
    const proxy = await startUaProxy({ certDir });
    const cleanup = async () => {
      await proxy.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      process.exit(0);
    };

    process.once('SIGTERM', cleanup);
    process.once('SIGINT', cleanup);

    writeAtomic(
      readyPath,
      JSON.stringify({
        pid: process.pid,
        proxyUrl: proxy.proxyUrl,
        port: proxy.port,
        caPath: proxy.caPath,
        caBundlePath: proxy.caBundlePath,
      })
    );
  } catch (err) {
    writeAtomic(errorPath, err.message || String(err));
    process.exit(1);
  }
}

async function waitForDaemonReady(stateDir, child) {
  const readyPath = path.join(stateDir, READY_FILE);
  const errorPath = path.join(stateDir, ERROR_FILE);
  const deadline = Date.now() + READY_TIMEOUT_MS;

  while (Date.now() < deadline) {
    if (fs.existsSync(errorPath)) {
      const details = fs.readFileSync(errorPath, 'utf8').trim();
      throw new Error(`Local UA proxy failed to start: ${details}`);
    }
    if (fs.existsSync(readyPath)) {
      return JSON.parse(fs.readFileSync(readyPath, 'utf8'));
    }
    if (child.exitCode !== null) {
      throw new Error(`Local UA proxy exited early with code ${child.exitCode}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
  }

  try {
    child.kill('SIGTERM');
  } catch {
    // Best-effort cleanup on startup timeout
  }
  throw new Error('Timed out waiting for local UA proxy to start.');
}

async function startDaemon() {
  const baseTemp = process.env.RUNNER_TEMP || os.tmpdir();
  const stateDir = fs.mkdtempSync(path.join(baseTemp, 'appcenter-ua-proxy-'));

  const daemonEnv = { ...process.env };
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NODE_USE_ENV_PROXY']) {
    delete daemonEnv[key];
  }

  const child = spawn(process.execPath, [__filename, '--serve', '--state-dir', stateDir], {
    detached: true,
    stdio: 'ignore',
    env: daemonEnv,
  });
  child.unref();

  const ready = await waitForDaemonReady(stateDir, child);
  const proxyEnv = buildProxyEnv(
    ready.proxyUrl,
    ready.caPath,
    ready.pid,
    stateDir,
    ready.caBundlePath
  );
  writeGithubEnv(proxyEnv);

  console.log(`[ua-proxy] Started local proxy at ${ready.proxyUrl} (pid ${ready.pid}).`);
  console.log(`[ua-proxy] Trusting ephemeral CA at ${ready.caPath} (bundle: ${ready.caBundlePath}).`);
}

function stopDaemon() {
  const pid = Number(process.env.APPCENTER_UA_PROXY_PID || 0);
  const stateDir = process.env.APPCENTER_UA_PROXY_DIR || '';

  if (pid > 0) {
    try {
      process.kill(pid, 'SIGTERM');
      console.log(`[ua-proxy] Stopped local proxy (pid ${pid}).`);
    } catch (err) {
      if (err.code !== 'ESRCH') {
        throw err;
      }
    }
  }

  if (stateDir && fs.existsSync(stateDir)) {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = parseCliArgs();
  if (args.serve) {
    const stateDir = args['state-dir'];
    if (!stateDir) {
      throw new Error('Missing --state-dir for --serve mode.');
    }
    await runServe(stateDir);
    return;
  }

  if (args.stop) {
    stopDaemon();
    return;
  }

  await startDaemon();
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[ua-proxy] ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_CERT_HOSTS,
  NO_PROXY_HOSTS,
  resolveOpensslBinary,
  formatSanList,
  generateCaAndCert,
  parseConnectTarget,
  buildForwardHeaders,
  buildProxyEnv,
  startUaProxy,
};
