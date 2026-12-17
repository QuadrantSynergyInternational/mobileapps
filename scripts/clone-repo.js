#!/usr/bin/env node
const fs = require('fs');
const { execFileSync } = require('child_process');
const { parseCliArgs, loadParams, maskValue } = require('./ci-helper');
const { resolveStableProxies, selectAttemptProxies, applyProxyEnv } = require('./proxy-helper');

const GITHUB_TOKEN_PATTERN = /^(gh[pousr]_|github_pat_)/i;

function isGitHubHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase();
  return host === 'github.com' || host.endsWith('.github.com');
}

function normalizeRepoUrl(rawRepo) {
  const trimmed = String(rawRepo || '').trim();
  if (!trimmed) return null;

  let normalized = trimmed;
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(normalized);

  // SCP-style SSH URL: git@github.com:org/repo.git
  const scpMatch = !hasScheme && normalized.match(/^[^/@:\s]+@([^:/\s]+):(.+)$/);
  if (scpMatch) {
    const [, host, repoPath] = scpMatch;
    normalized = `https://${host}/${repoPath.replace(/^\/+/, '')}`;
  } else if (/^ssh:\/\//i.test(normalized)) {
    const withoutScheme = normalized.replace(/^ssh:\/\//i, '').replace(/^[^/@]+@/, '');
    const slashIdx = withoutScheme.indexOf('/');
    if (slashIdx === -1) return null;
    const hostPart = withoutScheme.slice(0, slashIdx).replace(/:22$/, '');
    const pathPart = withoutScheme.slice(slashIdx);
    normalized = `https://${hostPart}${pathPart}`;
  } else if (hasScheme) {
    const withoutScheme = normalized
      .replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '')
      .replace(/^[^/@]+@/, '');
    normalized = `https://${withoutScheme}`;
  } else {
    const withoutUser = normalized.replace(/^[^/@]+@/, '');
    const parts = withoutUser.split('/');
    if (parts.length === 2 && !parts[0].includes('.') && !parts[0].includes(':') && parts[1]) {
      normalized = `https://github.com/${withoutUser}`;
    } else {
      normalized = `https://${withoutUser}`;
    }
  }

  try {
    const parsed = new URL(normalized.replace(/\/+$/, ''));
    if (!parsed.hostname || parsed.pathname === '/') {
      return null;
    }
    return {
      url: parsed.toString(),
      origin: parsed.origin,
      hostname: parsed.hostname.toLowerCase(),
    };
  } catch {
    return null;
  }
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return '';
}

function resolveAuthConfig(repoInfo, { args = {}, params = {}, env = process.env } = {}) {
  const provider = String(args.provider || params.git_provider || params.provider || '')
    .trim()
    .toLowerCase();
  const isGitHub = provider === 'github' || isGitHubHost(repoInfo.hostname);

  if (isGitHub) {
    const explicitPasswordToken =
      typeof env.GIT_PASSWORD === 'string' && GITHUB_TOKEN_PATTERN.test(env.GIT_PASSWORD.trim())
        ? env.GIT_PASSWORD.trim()
        : '';

    const token = firstNonEmpty(
      args.token,
      params.git_token,
      params.gh_pat,
      params.github_token,
      env.GH_PAT,
      env.GH_TOKEN,
      env.GITHUB_TOKEN,
      env.GIT_TOKEN,
      explicitPasswordToken
    );

    if (!token) {
      return { authArgs: [], hasAuth: false, isGitHub: true, secretsToMask: [] };
    }

    const auth = Buffer.from(`x-access-token:${token}`).toString('base64');
    return {
      authArgs: ['-c', `http.${repoInfo.origin}/.extraheader=Authorization: Basic ${auth}`],
      hasAuth: true,
      isGitHub: true,
      secretsToMask: [token, auth],
    };
  }

  const username = firstNonEmpty(args.username, env.GIT_USERNAME);
  const password = firstNonEmpty(args.password, args.token, env.GIT_PASSWORD, env.GIT_TOKEN);

  if (!username || !password) {
    return { authArgs: [], hasAuth: false, isGitHub: false, secretsToMask: [] };
  }

  const auth = Buffer.from(`${username}:${password}`).toString('base64');
  return {
    authArgs: ['-c', `http.${repoInfo.origin}/.extraheader=Authorization: Basic ${auth}`],
    hasAuth: true,
    isGitHub: false,
    secretsToMask: [password, auth],
  };
}

async function cloneRepo({
  args = parseCliArgs(),
  params = loadParams(),
  env = process.env,
  runGit = execFileSync,
  proxyConfig,
  proxyConfigPath,
  resolveProxy = resolveStableProxies,
} = {}) {
  const branch = args.branch || params.branch;
  const repo = args.repo || params.repo;
  const targetDir = args.target || 'input';

  if (!branch || !repo) {
    throw new Error('Missing branch or repo in parameters.');
  }

  const repoInfo = normalizeRepoUrl(repo);
  if (!repoInfo) {
    throw new Error(`Invalid repository URL or path: "${repo}".`);
  }

  const auth = resolveAuthConfig(repoInfo, { args, params, env });
  for (const secret of auth.secretsToMask) {
    maskValue(secret);
  }

  const proxyInfo = await resolveProxy({
    targetUrl: repoInfo.origin,
    config: proxyConfig,
    configPath: proxyConfigPath,
  });
  const proxyCandidates = selectAttemptProxies(proxyInfo);

  const baseGitEnv = {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
  };

  console.log(
    `[clone-repo] Cloning branch "${branch}" from "${repoInfo.url}" into "${targetDir}"...`
  );

  const targetExistedBefore = fs.existsSync(targetDir);
  let activeProxy = null;
  let cloned = false;

  for (let i = 0; i < proxyCandidates.length; i += 1) {
    const proxyUrl = proxyCandidates[i];
    const proxyArgs = proxyUrl ? ['-c', `http.proxy=${proxyUrl}`] : [];
    const gitEnv = proxyUrl ? applyProxyEnv(baseGitEnv, proxyUrl) : baseGitEnv;
    const gitArgs = [
      ...proxyArgs,
      ...auth.authArgs,
      'clone',
      '--depth=1',
      '--single-branch',
      '--branch',
      branch,
      repoInfo.url,
      targetDir,
    ];

    if (proxyUrl) {
      console.log(`[clone-repo] Cloning via proxy (attempt ${i + 1}/${proxyCandidates.length})...`);
    }

    try {
      runGit('git', gitArgs, {
        stdio: ['ignore', 'inherit', 'inherit'],
        env: gitEnv,
      });
      activeProxy = proxyUrl;
      cloned = true;
      console.log(`[clone-repo] Successfully cloned repository into "${targetDir}".`);
      break;
    } catch {
      if (!targetExistedBefore && fs.existsSync(targetDir)) {
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
    }
  }

  if (!cloned) {
    if (auth.isGitHub && !auth.hasAuth) {
      throw new Error(
        `Failed to clone repository branch "${branch}" from "${repoInfo.url}". Hint: No GitHub token (GH_PAT / GH_TOKEN / GITHUB_TOKEN) was found; a token is required for private GitHub repositories.`
      );
    }
    throw new Error(`Failed to clone repository branch "${branch}" from "${repoInfo.url}".`);
  }

  const targetCommit = args.commit || params.commit_hash;
  if (targetCommit) {
    console.log(`[clone-repo] Checking out target commit "${targetCommit}"...`);
    let currentHead = '';
    try {
      currentHead = runGit('git', ['-C', targetDir, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      // ignore
    }

    if (currentHead && (currentHead === targetCommit || currentHead.startsWith(targetCommit))) {
      console.log(`[clone-repo] Target commit "${targetCommit}" is already checked out at HEAD.`);
      return;
    }

    const fetchProxies = activeProxy
      ? [activeProxy, ...proxyCandidates.filter((p) => p !== activeProxy)]
      : proxyCandidates;

    let fetched = false;
    for (const proxyUrl of fetchProxies) {
      const proxyArgs = proxyUrl ? ['-c', `http.proxy=${proxyUrl}`] : [];
      const gitEnv = proxyUrl ? applyProxyEnv(baseGitEnv, proxyUrl) : baseGitEnv;
      try {
        runGit(
          'git',
          [
            ...proxyArgs,
            ...auth.authArgs,
            '-C',
            targetDir,
            'fetch',
            '--depth=1',
            'origin',
            targetCommit,
          ],
          {
            stdio: ['ignore', 'inherit', 'inherit'],
            env: gitEnv,
          }
        );
        fetched = true;
        break;
      } catch {
        // Rotate to next proxy candidate if available
      }
    }

    if (fetched) {
      try {
        runGit('git', ['-C', targetDir, 'checkout', targetCommit], {
          stdio: ['ignore', 'inherit', 'inherit'],
        });
        console.log(`[clone-repo] Successfully checked out commit "${targetCommit}".`);
        return;
      } catch (err) {
        console.warn(
          `[clone-repo] Warning: Could not checkout commit "${targetCommit}": ${err.message}`
        );
        return;
      }
    }

    try {
      runGit('git', ['-C', targetDir, 'checkout', targetCommit], {
        stdio: ['ignore', 'inherit', 'inherit'],
      });
      console.log(`[clone-repo] Successfully checked out local commit "${targetCommit}".`);
    } catch (err) {
      console.warn(
        `[clone-repo] Warning: Could not checkout commit "${targetCommit}": ${err.message}`
      );
    }
  }
}

if (require.main === module) {
  cloneRepo().catch((err) => {
    console.error('[clone-repo] Error:', err.message);
    process.exit(1);
  });
}

module.exports = {
  isGitHubHost,
  normalizeRepoUrl,
  resolveAuthConfig,
  cloneRepo,
};
