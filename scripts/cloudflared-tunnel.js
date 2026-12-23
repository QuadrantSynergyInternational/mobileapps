#!/usr/bin/env node
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { parseCliArgs, maskValue, setOutput } = require('./ci-helper');

const DEFAULT_CONFIG_PATH = path.join(__dirname, 'cloudflared.config.json');
const DEFAULT_READY_TIMEOUT_MS = 15000;
const SUPPORTED_PROTOCOLS = new Set(['http', 'https', 'socks5', 'socks5h']);
const CLOUDFLARED_RELEASE_BASE =
  'https://github.com/cloudflare/cloudflared/releases/latest/download';

const DEFAULT_NPM_MIRROR_CONFIG = {
  enabled: true,
  upstreamRegistry: 'https://registry.yarnpkg.com',
  sourceRegistries: [],
  timeoutMs: 30000,
};

function normalizeNpmMirrorConfig(rawMirror) {
  const mirror = rawMirror && typeof rawMirror === 'object' && !Array.isArray(rawMirror) ? rawMirror : {};
  const sourceRegistries = Array.isArray(mirror.sourceRegistries)
    ? mirror.sourceRegistries.map((item) => String(item || '').trim().replace(/\/+$/, '')).filter(Boolean)
    : [];

  return {
    enabled: mirror.enabled !== false,
    upstreamRegistry:
      typeof mirror.upstreamRegistry === 'string' && mirror.upstreamRegistry.trim()
        ? mirror.upstreamRegistry.trim().replace(/\/+$/, '')
        : DEFAULT_NPM_MIRROR_CONFIG.upstreamRegistry,
    sourceRegistries,
    timeoutMs:
      Number.isInteger(mirror.timeoutMs) && mirror.timeoutMs > 0
        ? mirror.timeoutMs
        : DEFAULT_NPM_MIRROR_CONFIG.timeoutMs,
  };
}

function normalizeHostPatterns(rawPatterns) {
  if (!Array.isArray(rawPatterns)) return [];
  return rawPatterns
    .map((item) => String(item || '').trim().toLowerCase().replace(/\.$/, ''))
    .filter(Boolean);
}

function matchesHostPattern(hostname, pattern) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  const pat = String(pattern || '').trim().toLowerCase().replace(/\.$/, '');
  if (!host || !pat) return false;
  if (pat.startsWith('*.')) {
    const base = pat.slice(2);
    return Boolean(base) && host.endsWith(`.${base}`);
  }
  return host === pat;
}

function shouldProxyHost(hostname, proxyHosts) {
  const patterns = normalizeHostPatterns(proxyHosts);
  if (patterns.length === 0) return false;
  return patterns.some((pattern) => matchesHostPattern(hostname, pattern));
}

function loadCloudflaredConfig(configPath = DEFAULT_CONFIG_PATH) {
  const defaults = {
    enabled: true,
    hostname: '',
    localHost: '127.0.0.1',
    localPort: 0,
    protocol: 'http',
    readyTimeoutMs: DEFAULT_READY_TIMEOUT_MS,
    proxyHosts: [],
    npmMirror: {
      ...DEFAULT_NPM_MIRROR_CONFIG,
      sourceRegistries: [...DEFAULT_NPM_MIRROR_CONFIG.sourceRegistries],
    },
  };

  if (!fs.existsSync(configPath)) {
    return defaults;
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid cloudflared config JSON at "${configPath}": ${err.message}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Cloudflared config at "${configPath}" must be a JSON object.`);
  }

  if (parsed.enabled !== undefined && typeof parsed.enabled !== 'boolean') {
    throw new Error(`Cloudflared config "enabled" at "${configPath}" must be a boolean.`);
  }

  if (parsed.proxyHosts !== undefined && !Array.isArray(parsed.proxyHosts)) {
    throw new Error(`Cloudflared config "proxyHosts" at "${configPath}" must be an array.`);
  }

  return {
    enabled: parsed.enabled !== false,
    hostname: typeof parsed.hostname === 'string' ? parsed.hostname.trim() : '',
    localHost:
      typeof parsed.localHost === 'string' && parsed.localHost.trim()
        ? parsed.localHost.trim()
        : defaults.localHost,
    localPort:
      Number.isInteger(parsed.localPort) && parsed.localPort >= 0 && parsed.localPort <= 65535
        ? parsed.localPort
        : defaults.localPort,
    protocol:
      typeof parsed.protocol === 'string' && parsed.protocol.trim()
        ? parsed.protocol.trim().toLowerCase()
        : defaults.protocol,
    readyTimeoutMs:
      Number.isInteger(parsed.readyTimeoutMs) && parsed.readyTimeoutMs > 0
        ? parsed.readyTimeoutMs
        : defaults.readyTimeoutMs,
    proxyHosts: normalizeHostPatterns(parsed.proxyHosts),
    npmMirror: normalizeNpmMirrorConfig(parsed.npmMirror),
  };
}

function parseBoolEnv(raw) {
  if (typeof raw !== 'string') return undefined;
  const val = raw.trim().toLowerCase();
  if (val === 'true' || val === '1') return true;
  if (val === 'false' || val === '0') return false;
  return undefined;
}

function resolveCloudflaredAsset(platform = process.platform, arch = process.arch) {
  if (platform === 'linux') {
    if (arch === 'x64') return { asset: 'cloudflared-linux-amd64', archive: false, binary: 'cloudflared' };
    if (arch === 'arm64') return { asset: 'cloudflared-linux-arm64', archive: false, binary: 'cloudflared' };
  }
  if (platform === 'darwin') {
    if (arch === 'x64') return { asset: 'cloudflared-darwin-amd64.tgz', archive: true, binary: 'cloudflared' };
    if (arch === 'arm64') return { asset: 'cloudflared-darwin-arm64.tgz', archive: true, binary: 'cloudflared' };
  }
  if (platform === 'win32') {
    if (arch === 'x64') return { asset: 'cloudflared-windows-amd64.exe', archive: false, binary: 'cloudflared.exe' };
    if (arch === 'ia32') return { asset: 'cloudflared-windows-386.exe', archive: false, binary: 'cloudflared.exe' };
  }
  throw new Error(`Unsupported platform/architecture for cloudflared: ${platform}/${arch}.`);
}

function appendGithubPath(dir, env = process.env) {
  const githubPath = env.GITHUB_PATH;
  if (!githubPath || !dir || !fs.existsSync(dir)) return;
  try {
    fs.appendFileSync(githubPath, `${dir}\n`, 'utf8');
  } catch (err) {
    console.warn(`[cloudflared] Failed to update GITHUB_PATH: ${err.message}`);
  }
}

async function ensureCloudflaredBinary({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  runSpawn = spawnSync,
  fetchFn = globalThis.fetch,
  installDir = path.join(os.tmpdir(), 'cloudflared-bin'),
} = {}) {
  const spec = resolveCloudflaredAsset(platform, arch);

  const pathCheck = runSpawn(spec.binary, ['--version'], {
    stdio: 'ignore',
    env,
  });
  if (pathCheck && pathCheck.status === 0) {
    return spec.binary;
  }

  const targetBin = path.join(installDir, spec.binary);
  const cachedCheck = runSpawn(targetBin, ['--version'], {
    stdio: 'ignore',
    env,
  });
  if (cachedCheck && cachedCheck.status === 0) {
    appendGithubPath(installDir, env);
    return targetBin;
  }

  if (typeof fetchFn !== 'function') {
    throw new Error('Fetch API is unavailable to download cloudflared.');
  }

  fs.mkdirSync(installDir, { recursive: true });
  const downloadUrl = `${CLOUDFLARED_RELEASE_BASE}/${spec.asset}`;
  console.log('[cloudflared] Downloading cloudflared binary...');

  const res = await fetchFn(downloadUrl, { method: 'GET' });
  if (!res || !res.ok) {
    const status = res ? `${res.status} ${res.statusText}`.trim() : 'no response';
    throw new Error(`Failed to download cloudflared binary (HTTP ${status}).`);
  }

  const buffer = Buffer.from(await res.arrayBuffer());
  if (spec.archive) {
    const archivePath = path.join(installDir, spec.asset);
    fs.writeFileSync(archivePath, buffer);
    const extractRes = runSpawn('tar', ['-xzf', archivePath, '-C', installDir], {
      stdio: 'inherit',
      env,
    });
    fs.rmSync(archivePath, { force: true });
    if (!extractRes || extractRes.status !== 0) {
      throw new Error('Failed to extract cloudflared archive.');
    }
  } else {
    fs.writeFileSync(targetBin, buffer);
  }

  if (platform !== 'win32') {
    fs.chmodSync(targetBin, 0o755);
  }

  const verifyRes = runSpawn(targetBin, ['--version'], {
    stdio: 'ignore',
    env,
  });
  if (!verifyRes || verifyRes.status !== 0) {
    throw new Error('Downloaded cloudflared binary failed verification.');
  }

  appendGithubPath(installDir, env);
  return targetBin;
}

function findFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function waitForPort(host, port, child, timeoutMs = DEFAULT_READY_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    let settled = false;
    let exitError = null;

    const onExit = (code, signal) => {
      if (settled) return;
      exitError = new Error(
        `cloudflared exited before tunnel became ready (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`
      );
      settled = true;
      reject(exitError);
    };

    if (child && typeof child.once === 'function') {
      child.once('exit', onExit);
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        reject(new Error(`Failed to launch cloudflared: ${err.message}`));
      });
    }

    const attemptConnect = () => {
      if (settled || exitError) return;
      const socket = net.connect({ host, port });
      socket.once('connect', () => {
        socket.destroy();
        if (settled) return;
        settled = true;
        if (child && typeof child.removeListener === 'function') {
          child.removeListener('exit', onExit);
        }
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (settled || exitError) return;
        if (Date.now() >= deadline) {
          settled = true;
          if (child && typeof child.removeListener === 'function') {
            child.removeListener('exit', onExit);
          }
          reject(new Error(`Timed out waiting for cloudflared listener on ${host}:${port}.`));
          return;
        }
        setTimeout(attemptConnect, 150);
      });
    };

    attemptConnect();
  });
}

function buildTunnelEnvVars(proxyUrl, _protocol, pid) {
  return {
    CLOUDFLARED_PROXY_URL: proxyUrl,
    CLOUDFLARED_PID: String(pid || ''),
  };
}

function exportEnvVars(vars, githubEnvPath) {
  if (!githubEnvPath) return;
  const lines = Object.entries(vars)
    .filter(([, val]) => val !== undefined && val !== null && String(val) !== '')
    .map(([key, val]) => `${key}=${String(val).replace(/[\r\n]/g, '')}`);
  if (lines.length > 0) {
    fs.appendFileSync(githubEnvPath, `${lines.join('\n')}\n`, 'utf8');
  }
}

async function startCloudflaredTunnel({
  args = parseCliArgs(),
  env = process.env,
  configPath = DEFAULT_CONFIG_PATH,
  config,
  ensureBinary = ensureCloudflaredBinary,
  spawnProcess = spawn,
  allocatePort = findFreePort,
  waitPort = waitForPort,
} = {}) {
  const resolvedConfig = config || loadCloudflaredConfig(configPath);
  const envEnabled = parseBoolEnv(env.CF_TUNNEL_ENABLED);
  const enabled = envEnabled !== undefined ? envEnabled : resolvedConfig.enabled;

  const cfClientId = String(env.CF_CLIENT_ID || '').trim();
  const cfClientSecret = String(env.CF_CLIENT_SECRET || '').trim();
  if (cfClientId) maskValue(cfClientId);
  if (cfClientSecret) maskValue(cfClientSecret);

  if (!enabled) {
    console.log('[cloudflared] Tunnel is disabled; skipping.');
    return { started: false, skipped: true };
  }

  if (!cfClientId && !cfClientSecret) {
    console.log('[cloudflared] CF_CLIENT_ID and CF_CLIENT_SECRET are not set; skipping tunnel setup.');
    return { started: false, skipped: true };
  }

  if (!cfClientId || !cfClientSecret) {
    throw new Error(
      'Both CF_CLIENT_ID and CF_CLIENT_SECRET are required to connect to Cloudflare Zero Trust TCP Tunnel.'
    );
  }

  const hostname = String(args.hostname || env.CF_TUNNEL_HOSTNAME || resolvedConfig.hostname || '').trim();
  if (!hostname) {
    throw new Error(
      'Missing Cloudflare tunnel hostname. Set CF_TUNNEL_HOSTNAME in GitHub Secrets/Variables or "hostname" in scripts/cloudflared.config.json.'
    );
  }

  const protocol = String(args.protocol || env.CF_PROXY_PROTOCOL || resolvedConfig.protocol || 'http')
    .trim()
    .toLowerCase();
  if (!SUPPORTED_PROTOCOLS.has(protocol)) {
    throw new Error(
      `Unsupported proxy protocol "${protocol}". Expected one of: ${Array.from(SUPPORTED_PROTOCOLS).join(', ')}.`
    );
  }

  const rawPort = args.port || env.CF_TUNNEL_PORT || resolvedConfig.localPort;
  let localPort = Number(rawPort || 0);
  if (!Number.isInteger(localPort) || localPort < 0 || localPort > 65535) {
    throw new Error(`Invalid local port "${rawPort}" for cloudflared tunnel.`);
  }
  const localHost = resolvedConfig.localHost || '127.0.0.1';
  if (localPort === 0) {
    localPort = await allocatePort(localHost);
  }

  const binPath = await ensureBinary({ env });
  const localListenAddr = `${localHost}:${localPort}`;
  const logPath = path.join(os.tmpdir(), 'cloudflared-tunnel.log');
  const logFd = fs.openSync(logPath, 'a');

  console.log('[cloudflared] Starting Cloudflare Zero Trust TCP tunnel...');

  let child;
  try {
    child = spawnProcess(
      binPath,
      [
        'access',
        'tcp',
        '--hostname',
        hostname,
        '--url',
        localListenAddr,
        '--service-token-id',
        cfClientId,
        '--service-token-secret',
        cfClientSecret,
      ],
      {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env,
      }
    );
    if (child && typeof child.unref === 'function') {
      child.unref();
    }
  } finally {
    fs.closeSync(logFd);
  }

  try {
    await waitPort(localHost, localPort, child, resolvedConfig.readyTimeoutMs);
  } catch (err) {
    if (child && child.pid) {
      try {
        process.kill(child.pid, 'SIGTERM');
      } catch {
        // Ignore if already exited
      }
    }
    throw err;
  }

  const proxyUrl = `${protocol}://${localListenAddr}`;
  const exportedVars = buildTunnelEnvVars(proxyUrl, protocol, child && child.pid);
  exportEnvVars(exportedVars, env.GITHUB_ENV);
  setOutput('proxy_url', proxyUrl);
  if (child && child.pid) {
    setOutput('pid', String(child.pid));
  }

  console.log(
    `[cloudflared] Tunnel listener ready on ${localListenAddr} (pid ${child && child.pid ? child.pid : 'unknown'}).`
  );

  return {
    started: true,
    skipped: false,
    proxyUrl,
    localHost,
    localPort,
    pid: child ? child.pid : undefined,
    exportedVars,
  };
}

if (require.main === module) {
  startCloudflaredTunnel().catch((err) => {
    console.error('[cloudflared] Error:', err.message);
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_CONFIG_PATH,
  normalizeHostPatterns,
  matchesHostPattern,
  shouldProxyHost,
  loadCloudflaredConfig,
  resolveCloudflaredAsset,
  ensureCloudflaredBinary,
  findFreePort,
  waitForPort,
  buildTunnelEnvVars,
  exportEnvVars,
  startCloudflaredTunnel,
};
