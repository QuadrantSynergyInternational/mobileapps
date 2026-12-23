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

  it('clones private GitHub repo, forwards tunnel proxy env vars, and fetches target commit', () => {
    const calls = [];
    const logged = [];
    const origLog = console.log;
    console.log = (...args) => logged.push(args.join(' '));

    try {
      cloneRepo({
        params: {
          repo: 'git@github.com:acme/private-app.git',
          branch: 'main',
          commit_hash: 'deadbeef1234',
        },
        env: {
          GH_PAT: 'ghp_dummy_github_pat',
          HTTP_PROXY: 'http://127.0.0.1:45678',
          HTTPS_PROXY: 'http://127.0.0.1:45678',
        },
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
    assert.equal(calls[0].opts.env.HTTPS_PROXY, 'http://127.0.0.1:45678');

    assert.ok(calls[2].args.includes('fetch'));
    assert.ok(calls[2].args.includes('deadbeef1234'));
    assert.equal(calls[2].opts.env.HTTP_PROXY, 'http://127.0.0.1:45678');
    assert.deepEqual(calls[3].args, ['-C', 'input', 'checkout', 'deadbeef1234']);
    assert.ok(logged.includes('::add-mask::ghp_dummy_github_pat'));
  });

  it('applies CLOUDFLARED_PROXY_URL only for hosts matching proxyHosts', () => {
    const calls = [];
    const logged = [];
    const origLog = console.log;
    console.log = (...args) => logged.push(args.join(' '));

    try {
      cloneRepo({
        params: {
          repo: 'https://github.com/acme/public-app.git',
          branch: 'main',
        },
        env: {
          GH_PAT: 'ghp_dummy_github_pat',
          CLOUDFLARED_PROXY_URL: 'http://127.0.0.1:45678',
        },
        proxyHosts: ['*.internal.test'],
        runGit: (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return '';
        },
      });

      cloneRepo({
        params: {
          repo: 'gitlab.other.test/team/app.git',
          branch: 'main',
        },
        env: {
          GIT_USERNAME: 'gitlab-bot',
          GIT_PASSWORD: 'glpat-dummy-gitlab-token',
          CLOUDFLARED_PROXY_URL: 'http://127.0.0.1:45678',
        },
        proxyHosts: ['*.internal.test'],
        runGit: (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return '';
        },
      });

      cloneRepo({
        params: {
          repo: 'git.internal.test/team/app.git',
          branch: 'main',
        },
        env: {
          GIT_USERNAME: 'gitlab-bot',
          GIT_PASSWORD: 'glpat-dummy-gitlab-token',
          CLOUDFLARED_PROXY_URL: 'http://127.0.0.1:45678',
        },
        proxyHosts: ['*.internal.test'],
        runGit: (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return '';
        },
      });
    } finally {
      console.log = origLog;
    }

    assert.equal(calls.length, 3);
    assert.equal(calls[0].opts.env.HTTP_PROXY, undefined);
    assert.equal(calls[0].opts.env.HTTPS_PROXY, undefined);
    assert.equal(calls[1].opts.env.HTTP_PROXY, undefined);
    assert.equal(calls[1].opts.env.HTTPS_PROXY, undefined);
    assert.equal(calls[2].opts.env.HTTP_PROXY, 'http://127.0.0.1:45678');
    assert.equal(calls[2].opts.env.HTTPS_PROXY, 'http://127.0.0.1:45678');
  });

  it('throws a helpful hint when cloning a GitHub repo fails without a token', () => {
    assert.throws(
      () =>
        cloneRepo({
          params: {
            repo: 'https://github.com/acme/private-app.git',
            branch: 'main',
          },
          env: {},
          runGit: () => {
            throw new Error('Authentication failed');
          },
        }),
      /No GitHub token \(GH_PAT \/ GH_TOKEN \/ GITHUB_TOKEN\) was found/
    );
  });
});
