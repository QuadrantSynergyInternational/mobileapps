const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const {
  isGitHubHost,
  normalizeRepoUrl,
  resolveAuthConfig,
  cloneRepo,
} = require('./clone-repo');

describe('clone-repo', () => {
  it('detects github.com and subdomains as GitHub hosts', () => {
    assert.equal(isGitHubHost('github.com'), true);
    assert.equal(isGitHubHost('GITHUB.COM'), true);
    assert.equal(isGitHubHost('enterprise.github.com'), true);
    assert.equal(isGitHubHost('gitlab.example.com'), false);
    assert.equal(isGitHubHost('mygithub.com'), false);
  });

  it('normalizes HTTPS, SSH, bare host, and owner/repo GitHub formats', () => {
    assert.deepEqual(normalizeRepoUrl('https://github.com/acme/mobile-app.git'), {
      url: 'https://github.com/acme/mobile-app.git',
      origin: 'https://github.com',
      hostname: 'github.com',
    });

    assert.deepEqual(normalizeRepoUrl('https://user:oldpass@github.com/acme/mobile-app.git/'), {
      url: 'https://github.com/acme/mobile-app.git',
      origin: 'https://github.com',
      hostname: 'github.com',
    });

    assert.deepEqual(normalizeRepoUrl('git@github.com:acme/mobile-app.git'), {
      url: 'https://github.com/acme/mobile-app.git',
      origin: 'https://github.com',
      hostname: 'github.com',
    });

    assert.deepEqual(normalizeRepoUrl('ssh://git@github.com:22/acme/mobile-app.git'), {
      url: 'https://github.com/acme/mobile-app.git',
      origin: 'https://github.com',
      hostname: 'github.com',
    });

    assert.deepEqual(normalizeRepoUrl('acme/mobile-app'), {
      url: 'https://github.com/acme/mobile-app',
      origin: 'https://github.com',
      hostname: 'github.com',
    });

    assert.deepEqual(normalizeRepoUrl('gitlab.example.com/group/subgroup/app.git'), {
      url: 'https://gitlab.example.com/group/subgroup/app.git',
      origin: 'https://gitlab.example.com',
      hostname: 'gitlab.example.com',
    });

    assert.equal(normalizeRepoUrl('github.com'), null);
    assert.equal(normalizeRepoUrl(''), null);
  });

  it('uses GH_PAT with origin-scoped Basic auth for GitHub repos and ignores GitLab creds', () => {
    const repoInfo = normalizeRepoUrl('https://github.com/acme/private-app.git');
    const auth = resolveAuthConfig(repoInfo, {
      env: {
        GIT_USERNAME: 'gitlab-bot',
        GIT_PASSWORD: 'glpat-dummy-gitlab-token',
        GH_PAT: 'ghp_dummy_github_pat',
      },
    });

    const expectedHeader = `Authorization: Basic ${Buffer.from('x-access-token:ghp_dummy_github_pat').toString('base64')}`;
    assert.equal(auth.isGitHub, true);
    assert.equal(auth.hasAuth, true);
    assert.deepEqual(auth.authArgs, ['-c', `http.https://github.com/.extraheader=${expectedHeader}`]);
  });

  it('does not send GitLab GIT_PASSWORD to GitHub when GH_PAT is missing', () => {
    const repoInfo = normalizeRepoUrl('git@github.com:acme/public-app.git');
    const auth = resolveAuthConfig(repoInfo, {
      env: {
        GIT_USERNAME: 'gitlab-bot',
        GIT_PASSWORD: 'glpat-dummy-gitlab-token',
      },
    });

    assert.equal(auth.isGitHub, true);
    assert.equal(auth.hasAuth, false);
    assert.deepEqual(auth.authArgs, []);
  });

  it('accepts a GitHub-formatted token in GIT_PASSWORD when GH_PAT is unset', () => {
    const repoInfo = normalizeRepoUrl('acme/private-app');
    const auth = resolveAuthConfig(repoInfo, {
      env: {
        GIT_USERNAME: 'ignored-user',
        GIT_PASSWORD: 'github_pat_dummy_token',
      },
    });

    const expectedHeader = `Authorization: Basic ${Buffer.from('x-access-token:github_pat_dummy_token').toString('base64')}`;
    assert.equal(auth.isGitHub, true);
    assert.equal(auth.hasAuth, true);
    assert.deepEqual(auth.authArgs, ['-c', `http.https://github.com/.extraheader=${expectedHeader}`]);
  });

  it('uses GIT_USERNAME and GIT_PASSWORD for non-GitHub repositories even when GH_PAT exists', () => {
    const repoInfo = normalizeRepoUrl('gitlab.example.com/team/app.git');
    const auth = resolveAuthConfig(repoInfo, {
      env: {
        GIT_USERNAME: 'gitlab-bot',
        GIT_PASSWORD: 'glpat-dummy-gitlab-token',
        GH_PAT: 'ghp_dummy_github_pat',
      },
    });

    const expectedHeader = `Authorization: Basic ${Buffer.from('gitlab-bot:glpat-dummy-gitlab-token').toString('base64')}`;
    assert.equal(auth.isGitHub, false);
    assert.equal(auth.hasAuth, true);
    assert.deepEqual(auth.authArgs, [
      '-c',
      `http.https://gitlab.example.com/.extraheader=${expectedHeader}`,
    ]);
  });

  it('clones private GitHub repo and fetches target commit using scoped auth args', async () => {
    const calls = [];
    const logged = [];
    const origLog = console.log;
    console.log = (...args) => logged.push(args.join(' '));

    try {
      await cloneRepo({
        params: {
          repo: 'git@github.com:acme/private-app.git',
          branch: 'main',
          commit_hash: 'deadbeef1234',
        },
        env: {
          GH_PAT: 'ghp_dummy_github_pat',
        },
        proxyConfig: { enabled: false },
        runGit: (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          if (args.includes('rev-parse')) {
            return '000000000000\n';
          }
          return '';
        },
      });
    } finally {
      console.log = origLog;
    }

    assert.equal(calls.length, 4);
    assert.equal(calls[0].cmd, 'git');
    assert.ok(
      calls[0].args.some((arg) => arg.startsWith('http.https://github.com/.extraheader=Authorization: Basic '))
    );
    assert.deepEqual(calls[0].args.slice(-7), [
      'clone',
      '--depth=1',
      '--single-branch',
      '--branch',
      'main',
      'https://github.com/acme/private-app.git',
      'input',
    ]);
    assert.equal(calls[0].opts.env.GIT_TERMINAL_PROMPT, '0');

    assert.ok(calls[2].args.includes('fetch'));
    assert.ok(calls[2].args.includes('deadbeef1234'));
    assert.ok(
      calls[2].args.some((arg) => arg.startsWith('http.https://github.com/.extraheader=Authorization: Basic '))
    );
    assert.deepEqual(calls[3].args, ['-C', 'input', 'checkout', 'deadbeef1234']);
    assert.ok(logged.includes('::add-mask::ghp_dummy_github_pat'));
  });

  it('throws a helpful hint when cloning a GitHub repo fails without a token', async () => {
    await assert.rejects(
      () =>
        cloneRepo({
          params: {
            repo: 'https://github.com/acme/private-app.git',
            branch: 'main',
          },
          env: {},
          proxyConfig: { enabled: false },
          runGit: () => {
            throw new Error('Authentication failed');
          },
        }),
      /No GitHub token \(GH_PAT \/ GH_TOKEN \/ GITHUB_TOKEN\) was found/
    );
  });

  it('passes stable proxy config and env to git clone and fetch and rotates proxies on failure', async () => {
    const calls = [];
    let cloneAttempt = 0;
    let fetchAttempt = 0;

    await cloneRepo({
      params: {
        repo: 'https://github.com/acme/public-app.git',
        branch: 'main',
        commit_hash: 'abcdef123456',
      },
      env: {},
      resolveProxy: async ({ targetUrl }) => {
        assert.equal(targetUrl, 'https://github.com');
        return {
          primary: 'http://103.1.1.1:8080',
          proxies: ['http://103.1.1.1:8080', 'http://103.2.2.2:8080'],
          maxAttempts: 2,
        };
      },
      runGit: (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        if (args.includes('clone')) {
          cloneAttempt += 1;
          if (cloneAttempt === 1) {
            throw new Error('Proxy connection reset');
          }
        }
        if (args.includes('fetch')) {
          fetchAttempt += 1;
          if (fetchAttempt === 1) {
            throw new Error('Proxy fetch dropped');
          }
        }
        if (args.includes('rev-parse')) {
          return '000000000000\n';
        }
        return '';
      },
    });

    assert.equal(calls.length, 6);
    assert.deepEqual(calls[0].args.slice(0, 3), ['-c', 'http.proxy=http://103.1.1.1:8080', 'clone']);
    assert.equal(calls[0].opts.env.HTTPS_PROXY, 'http://103.1.1.1:8080');

    assert.deepEqual(calls[1].args.slice(0, 3), ['-c', 'http.proxy=http://103.2.2.2:8080', 'clone']);
    assert.equal(calls[1].opts.env.HTTPS_PROXY, 'http://103.2.2.2:8080');

    assert.ok(calls[3].args.includes('fetch'));
    assert.deepEqual(calls[3].args.slice(0, 2), ['-c', 'http.proxy=http://103.2.2.2:8080']);
    assert.ok(calls[4].args.includes('fetch'));
    assert.deepEqual(calls[4].args.slice(0, 2), ['-c', 'http.proxy=http://103.1.1.1:8080']);
    assert.equal(calls[4].opts.env.HTTP_PROXY, 'http://103.1.1.1:8080');
  });

  it('fails immediately in strict proxy mode when no working proxy is reachable', async () => {
    let gitCalled = false;
    await assert.rejects(
      () =>
        cloneRepo({
          params: {
            repo: 'https://github.com/acme/public-app.git',
            branch: 'main',
          },
          env: {},
          resolveProxy: async () => {
            throw new Error('No reachable working Indonesia proxy found');
          },
          runGit: () => {
            gitCalled = true;
            return '';
          },
        }),
      /No reachable working Indonesia proxy found/
    );
    assert.equal(gitCalled, false);
  });
});
