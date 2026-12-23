#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const { parseCliArgs, maskValue } = require('./ci-helper');
const { loadCloudflaredConfig, shouldProxyHost } = require('./cloudflared-tunnel');
const {
  extractRegistryHosts,
  loadLockfileTarballs,
  startNpmMirrorProxy,
} = require('./npm-mirror-proxy');

const SUPPORTED_MANAGERS = new Set(['pnpm', 'bun', 'yarn', 'npm']);
const MARKER_RULES = [
  { manager: 'pnpm', files: ['pnpm-workspace.yaml', 'pnpm-lock.yaml', '.pnpmfile.cjs'] },
  { manager: 'bun', files: ['bun.lock', 'bun.lockb', 'bunfig.toml'] },
];

/**
 * Parse a package.json `packageManager` field (e.g. "pnpm@9.15.0" or "yarn@4.5.1+sha512...").
 */
function parsePackageManagerField(rawValue) {
  if (typeof rawValue !== 'string') return null;
  const trimmed = rawValue.trim();
  if (!trimmed) return null;

  const match = trimmed.match(/^([a-zA-Z0-9_-]+)(?:@(.+))?$/);
  if (!match) return null;

  const manager = match[1].toLowerCase();
  if (!SUPPORTED_MANAGERS.has(manager)) return null;

  const rawVersion = match[2] ? match[2].trim() : null;
  const versionWithoutHash = rawVersion ? rawVersion.split('+')[0].trim() : null;
  const version = versionWithoutHash ? versionWithoutHash.replace(/^v/i, '') || null : null;

  return { manager, version, rawSpec: trimmed };
}

/**
 * Detect primary package manager for targetDir:
 * 1. `packageManager` in package.json
 * 2. pnpm-specific files (`pnpm-workspace.yaml`, `pnpm-lock.yaml`, `.pnpmfile.cjs`) -> pnpm
 * 3. bun-specific files (`bun.lock`, `bun.lockb`, `bunfig.toml`) -> bun
 * 4. fallback -> yarn
 */
function detectPackageManager(targetDir) {
  const pkgPath = path.join(targetDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg && typeof pkg.packageManager === 'string' && pkg.packageManager.trim()) {
        const parsed = parsePackageManagerField(pkg.packageManager);
        if (parsed) {
          return { ...parsed, source: 'package.json#packageManager' };
        }
        console.warn(
          `[install-dependencies] Unsupported packageManager "${pkg.packageManager}" in package.json; falling back to repository file detection.`
        );
      }
    } catch (err) {
      console.warn(`[install-dependencies] Failed to parse package.json: ${err.message}`);
    }
  }

  for (const { manager, files } of MARKER_RULES) {
    const matched = files.find((file) => fs.existsSync(path.join(targetDir, file)));
    if (matched) {
      return { manager, version: null, rawSpec: null, source: matched };
    }
  }

  return { manager: 'yarn', version: null, rawSpec: null, source: 'default' };
}

function prependPath(env, dir) {
  if (!dir) return env;
  const current = env.PATH || '';
  const parts = current.split(path.delimiter).filter(Boolean);
  if (!parts.includes(dir)) {
    return {
      ...env,
      PATH: [dir, ...parts].join(path.delimiter),
    };
  }
  return env;
}

function appendGithubPath(dir) {
  const githubPath = process.env.GITHUB_PATH;
  if (!githubPath || !dir || !fs.existsSync(dir)) return;
  try {
    fs.appendFileSync(githubPath, `${dir}\n`, 'utf8');
  } catch (err) {
    console.warn(`[install-dependencies] Failed to update GITHUB_PATH: ${err.message}`);
  }
}

function isCommandAvailable(cmd, env) {
  const res = spawnSync(cmd, ['--version'], {
    stdio: 'ignore',
    env,
  });
  return res.status === 0;
}

function ensureCorepackManager(manager, version, env) {
  const nextEnv = {
    ...env,
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
  };

  if (isCommandAvailable('corepack', nextEnv)) {
    const enableRes = spawnSync('corepack', ['enable'], {
      stdio: 'inherit',
      env: nextEnv,
    });
    if (enableRes.status === 0) {
      return nextEnv;
    }

    // Fallback when global Node bin directory is not writable.
    const localBin = path.join(os.tmpdir(), 'ci-corepack-bin');
    fs.mkdirSync(localBin, { recursive: true });
    const localEnableRes = spawnSync(
      'corepack',
      ['enable', '--install-directory', localBin],
      { stdio: 'inherit', env: nextEnv }
    );
    if (localEnableRes.status === 0) {
      appendGithubPath(localBin);
      return prependPath(nextEnv, localBin);
    }
  }

  if (isCommandAvailable(manager, nextEnv)) {
    return nextEnv;
  }

  const pkgSpec = version ? `${manager}@${version}` : manager;
  console.log(`[install-dependencies] Corepack unavailable; installing ${pkgSpec} globally via npm...`);
  const npmInstallRes = spawnSync('npm', ['install', '-g', pkgSpec], {
    stdio: 'inherit',
    env: nextEnv,
  });
  if (npmInstallRes.status !== 0) {
    console.error(`[install-dependencies] Failed to install ${pkgSpec}.`);
    process.exit(npmInstallRes.status || 1);
  }
  return nextEnv;
}

function ensureBun(version, env) {
  const bunBinDir = path.join(os.homedir(), '.bun', 'bin');
  let nextEnv = fs.existsSync(bunBinDir) ? prependPath(env, bunBinDir) : { ...env };

  const verCheck = spawnSync('bun', ['--version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: nextEnv,
  });
  const currentVersion = verCheck.status === 0 ? verCheck.stdout.trim() : null;

  if (!currentVersion || (version && currentVersion !== version)) {
    const label = version ? `bun@${version}` : 'bun';
    console.log(`[install-dependencies] Installing ${label}...`);

    const installCmd = version
      ? `curl -fsSL https://bun.sh/install | bash -s "bun-v${version}"`
      : 'curl -fsSL https://bun.sh/install | bash';
    const curlRes = spawnSync('bash', ['-c', installCmd], {
      stdio: 'inherit',
      env: nextEnv,
    });

    if (curlRes.status === 0 && fs.existsSync(bunBinDir)) {
      nextEnv = prependPath(nextEnv, bunBinDir);
      appendGithubPath(bunBinDir);
    } else {
      const npmSpec = version ? `bun@${version}` : 'bun';
      console.warn(`[install-dependencies] Official bun installer failed; falling back to npm install -g ${npmSpec}...`);
      const npmRes = spawnSync('npm', ['install', '-g', npmSpec], {
        stdio: 'inherit',
        env: nextEnv,
      });
      if (npmRes.status !== 0) {
        console.error(`[install-dependencies] Failed to install ${npmSpec}.`);
        process.exit(npmRes.status || 1);
      }
    }
  }

  return nextEnv;
}

function isYarnV1(detected, env, runSpawn = spawnSync) {
  if (detected.manager !== 'yarn') return false;
  if (detected.version) {
    const major = parseInt(String(detected.version).split('.')[0], 10);
    return Number.isNaN(major) ? true : major === 1;
  }

  const verRes = runSpawn('yarn', ['--version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env,
  });
  if (verRes && verRes.status === 0 && typeof verRes.stdout === 'string') {
    const major = parseInt(verRes.stdout.trim().split('.')[0], 10);
    if (!Number.isNaN(major)) {
      return major === 1;
    }
  }
  return true;
}

function isHttpProxyUrl(proxyUrl) {
  return /^https?:\/\//i.test(String(proxyUrl || '').trim());
}

function resolveEnvProxy(env = {}) {
  const httpProxy = String(env.HTTP_PROXY || env.http_proxy || '').trim();
  const httpsProxy = String(env.HTTPS_PROXY || env.https_proxy || '').trim();
  return { httpProxy, httpsProxy, anyProxy: httpsProxy || httpProxy };
}

function runSpawnAsync(cmd, args, opts) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      ...opts,
      shell: process.platform === 'win32',
    });
    child.once('error', (error) => resolve({ status: 1, error }));
    child.once('close', (status) => resolve({ status: status ?? 1 }));
  });
}

function buildInstallArgs(manager, env, yarnV1) {
  const { httpProxy, httpsProxy } = resolveEnvProxy(env);
  if (manager === 'yarn' && yarnV1) {
    const args = ['install', '--prefer-offline', '--network-timeout', '300000'];
    if (isHttpProxyUrl(httpProxy)) {
      args.push('--proxy', httpProxy);
    }
    if (isHttpProxyUrl(httpsProxy || httpProxy)) {
      args.push('--https-proxy', httpsProxy || httpProxy);
    }
    return args;
  }
  return ['install'];
}

function buildInstallEnv(baseEnv, manager, overrideProxyUrl = '') {
  if (overrideProxyUrl) {
    const nextEnv = {
      ...baseEnv,
      HTTP_PROXY: overrideProxyUrl,
      HTTPS_PROXY: overrideProxyUrl,
      http_proxy: overrideProxyUrl,
      https_proxy: overrideProxyUrl,
    };
    if (manager === 'yarn') {
      nextEnv.YARN_HTTP_PROXY = overrideProxyUrl;
      nextEnv.YARN_HTTPS_PROXY = overrideProxyUrl;
    } else if (manager === 'npm' || manager === 'pnpm') {
      nextEnv.npm_config_proxy = overrideProxyUrl;
      nextEnv.npm_config_https_proxy = overrideProxyUrl;
    }
    return nextEnv;
  }

  const { httpProxy, httpsProxy, anyProxy } = resolveEnvProxy(baseEnv);
  if (!anyProxy) {
    return { ...baseEnv };
  }

  const nextEnv = { ...baseEnv };
  if (manager === 'yarn') {
    if (!nextEnv.YARN_HTTP_PROXY && (httpProxy || httpsProxy)) {
      nextEnv.YARN_HTTP_PROXY = httpProxy || httpsProxy;
    }
    if (!nextEnv.YARN_HTTPS_PROXY && (httpsProxy || httpProxy)) {
      nextEnv.YARN_HTTPS_PROXY = httpsProxy || httpProxy;
    }
  } else if (manager === 'npm' || manager === 'pnpm') {
    if (!nextEnv.npm_config_proxy && (httpProxy || httpsProxy)) {
      nextEnv.npm_config_proxy = httpProxy || httpsProxy;
    }
    if (!nextEnv.npm_config_https_proxy && (httpsProxy || httpProxy)) {
      nextEnv.npm_config_https_proxy = httpsProxy || httpProxy;
    }
  }
  return nextEnv;
}

function prepareManagerEnv(detected, env) {
  if (detected.manager === 'bun') {
    return ensureBun(detected.version, env);
  }
  if (detected.manager === 'yarn' || detected.manager === 'pnpm') {
    return ensureCorepackManager(detected.manager, detected.version, env);
  }
  return env;
}

function resolveMirrorConfig(baseMirrorConfig, env = {}) {
  const base = baseMirrorConfig || {};
  const envRaw = String(env.NEXUS_NPM_REGISTRY || '').trim();
  const envRegistries = envRaw
    ? envRaw
        .split(/[\s,]+/)
        .map((item) => item.trim().replace(/\/+$/, ''))
        .filter(Boolean)
    : [];

  for (const reg of envRegistries) {
    maskValue(reg);
  }

  const configRegistries = Array.isArray(base.sourceRegistries) ? base.sourceRegistries : [];
  const mergedRegistries = [...new Set([...envRegistries, ...configRegistries])];

  return {
    ...base,
    sourceRegistries: mergedRegistries,
  };
}

async function maybeStartNpmMirror(targetDir, manager, preparedEnv, mirrorConfig, proxyHosts = []) {
  const resolvedMirror = resolveMirrorConfig(mirrorConfig, preparedEnv);
  if (!SUPPORTED_MANAGERS.has(manager) || !resolvedMirror || resolvedMirror.enabled === false) {
    return null;
  }

  const { anyProxy } = resolveEnvProxy(preparedEnv);
  const tunnelProxy = String(preparedEnv.CLOUDFLARED_PROXY_URL || '').trim();
  const upstreamProxyUrl = anyProxy || tunnelProxy;
  if (upstreamProxyUrl && !isHttpProxyUrl(upstreamProxyUrl)) {
    return null;
  }

  const configuredProxyHosts = Array.isArray(proxyHosts) ? proxyHosts : [];
  const registryHosts = Array.from(extractRegistryHosts(resolvedMirror.sourceRegistries));
  const effectiveProxyHosts =
    configuredProxyHosts.length > 0 ? configuredProxyHosts : registryHosts;
  const tarballMap = loadLockfileTarballs(targetDir, manager, resolvedMirror.sourceRegistries);
  const hasProxiedRegistry = registryHosts.some((host) =>
    shouldProxyHost(host, effectiveProxyHosts)
  );
  const needsProxyOnlyMirror =
    tarballMap.size === 0 && !anyProxy && Boolean(tunnelProxy) && hasProxiedRegistry;
  if (tarballMap.size === 0 && !needsProxyOnlyMirror) {
    return null;
  }

  const mirror = await startNpmMirrorProxy({
    tarballMap,
    upstreamProxyUrl,
    upstreamRegistry: resolvedMirror.upstreamRegistry,
    timeoutMs: resolvedMirror.timeoutMs,
    proxyOnlyHosts: effectiveProxyHosts.length > 0 ? effectiveProxyHosts : null,
  });

  console.log(
    tarballMap.size > 0
      ? `[install-dependencies] Started local npm mirror proxy for ${tarballMap.size} lockfile tarballs.`
      : `[install-dependencies] Started local npm mirror proxy for ${effectiveProxyHosts.join(', ')}.`
  );
  return mirror;
}

async function installDependencies(
  targetDir,
  {
    env = process.env,
    runSpawn = runSpawnAsync,
    runSync = spawnSync,
    prepareManager = prepareManagerEnv,
    mirrorConfig,
    proxyHosts,
    startMirror = maybeStartNpmMirror,
  } = {}
) {
  const detected = detectPackageManager(targetDir);
  const specLabel = detected.rawSpec || detected.manager;
  console.log(
    `[install-dependencies] Using "${specLabel}" (detected from ${detected.source}) in ${targetDir}`
  );

  const preparedEnv = prepareManager(detected, { ...env });
  const yarnV1 = isYarnV1(detected, preparedEnv, runSync);
  const cfConfig = mirrorConfig && proxyHosts !== undefined ? null : loadCloudflaredConfig();
  const resolvedMirrorConfig = mirrorConfig || cfConfig.npmMirror;
  const resolvedProxyHosts = proxyHosts !== undefined ? proxyHosts : cfConfig.proxyHosts;
  const mirror = await startMirror(
    targetDir,
    detected.manager,
    preparedEnv,
    resolvedMirrorConfig,
    resolvedProxyHosts
  );

  try {
    const installEnv = buildInstallEnv(
      preparedEnv,
      detected.manager,
      mirror ? mirror.proxyUrl : ''
    );
    const installArgs = buildInstallArgs(detected.manager, installEnv, yarnV1);

    const installRes = await runSpawn(detected.manager, installArgs, {
      cwd: targetDir,
      stdio: 'inherit',
      env: installEnv,
    });

    if (installRes.error) {
      const err = new Error(
        `Failed to run "${detected.manager} install": ${installRes.error.message}`
      );
      err.exitCode = 1;
      throw err;
    }
    if (installRes.status !== 0) {
      const err = new Error(`"${detected.manager} install" exited with status ${installRes.status}.`);
      err.exitCode = installRes.status || 1;
      throw err;
    }

    if (mirror && mirror.stats) {
      console.log(
        `[install-dependencies] Mirror stats: ${mirror.stats.publicHits} public verified, ${mirror.stats.upstreamFallbacks} upstream fallback, ${mirror.stats.passthrough} passthrough.`
      );
    }

    return {
      manager: detected.manager,
      args: installArgs,
      env: installEnv,
      mirrorStats: mirror ? mirror.stats : null,
    };
  } finally {
    if (mirror) {
      await mirror.close();
    }
  }
}

async function main() {
  const args = parseCliArgs();
  const explicitDir = args.dir || args.target;
  const cwd = process.cwd();
  const inputDir = path.join(cwd, 'input');
  const targetDir = explicitDir
    ? path.resolve(cwd, explicitDir)
    : fs.existsSync(inputDir)
      ? inputDir
      : cwd;

  await installDependencies(targetDir);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[install-dependencies] ${err.message}`);
    process.exit(err.exitCode || 1);
  });
}

module.exports = {
  parsePackageManagerField,
  detectPackageManager,
  isYarnV1,
  buildInstallArgs,
  buildInstallEnv,
  installDependencies,
};
