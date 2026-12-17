const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');

const {
  parsePackageManagerField,
  detectPackageManager,
  installDependencies,
} = require('./install-dependencies');

function makeTempProject(pkgJson, extraFiles = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'install-deps-test-'));
  if (pkgJson) {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkgJson), 'utf8');
  }
  for (const file of extraFiles) {
    fs.writeFileSync(path.join(dir, file), '', 'utf8');
  }
  return dir;
}

describe('install-dependencies', () => {
  it('parses packageManager fields and detects managers cleanly', () => {
    assert.deepEqual(parsePackageManagerField('yarn@1.22.22+sha512.abc'), {
      manager: 'yarn',
      version: '1.22.22',
      rawSpec: 'yarn@1.22.22+sha512.abc',
    });

    const pnpmDir = makeTempProject(null, ['pnpm-lock.yaml']);
    try {
      assert.equal(detectPackageManager(pnpmDir).manager, 'pnpm');
    } finally {
      fs.rmSync(pnpmDir, { recursive: true, force: true });
    }
  });

  it('passes --proxy, --https-proxy, and proxy env vars for Yarn v1 and retries next proxy on failure', async () => {
    const dir = makeTempProject({ name: 'sample', packageManager: 'yarn@1.22.22' });
    const calls = [];
    let attempt = 0;

    try {
      const result = await installDependencies(dir, {
        env: { PATH: '/usr/bin' },
        prepareManager: (_detected, env) => env,
        resolveProxy: async ({ targetUrl }) => {
          assert.equal(targetUrl, 'https://registry.yarnpkg.com');
          return {
            primary: 'http://103.1.1.1:8080',
            proxies: ['http://103.1.1.1:8080', 'https://103.2.2.2:443'],
          };
        },
        runSpawn: (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          attempt += 1;
          return { status: attempt === 1 ? 1 : 0 };
        },
      });

      assert.equal(calls.length, 2);
      assert.equal(calls[0].cmd, 'yarn');
      assert.deepEqual(calls[0].args, [
        'install',
        '--proxy',
        'http://103.1.1.1:8080',
        '--https-proxy',
        'http://103.1.1.1:8080',
      ]);
      assert.equal(calls[0].opts.env.HTTP_PROXY, 'http://103.1.1.1:8080');
      assert.equal(calls[0].opts.env.HTTPS_PROXY, 'http://103.1.1.1:8080');
      assert.equal(calls[0].opts.env.YARN_HTTPS_PROXY, 'http://103.1.1.1:8080');

      assert.deepEqual(calls[1].args, [
        'install',
        '--proxy',
        'https://103.2.2.2:443',
        '--https-proxy',
        'https://103.2.2.2:443',
      ]);
      assert.equal(result.proxyUrl, 'https://103.2.2.2:443');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses YARN_HTTP_PROXY and YARN_HTTPS_PROXY without --proxy flags on Yarn Berry', async () => {
    const dir = makeTempProject({ name: 'berry-app', packageManager: 'yarn@4.5.1' });
    const calls = [];

    try {
      await installDependencies(dir, {
        env: {},
        prepareManager: (_detected, env) => env,
        resolveProxy: async () => ({
          primary: 'http://103.3.3.3:8080',
          proxies: ['http://103.3.3.3:8080'],
        }),
        runSpawn: (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return { status: 0 };
        },
      });

      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].args, ['install']);
      assert.equal(calls[0].opts.env.YARN_HTTP_PROXY, 'http://103.3.3.3:8080');
      assert.equal(calls[0].opts.env.YARN_HTTPS_PROXY, 'http://103.3.3.3:8080');
      assert.equal(calls[0].opts.env.HTTPS_PROXY, 'http://103.3.3.3:8080');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes proxy environment variables to pnpm and preserves direct behavior when proxy is disabled', async () => {
    const dir = makeTempProject({ name: 'pnpm-app' }, ['pnpm-lock.yaml']);
    const calls = [];

    try {
      await installDependencies(dir, {
        env: { PATH: '/usr/bin' },
        proxyConfig: {
          enabled: true,
          registryProbeUrls: { pnpm: 'https://custom-npm.example.id' },
        },
        prepareManager: (_detected, env) => env,
        resolveProxy: async ({ targetUrl }) => {
          assert.equal(targetUrl, 'https://custom-npm.example.id');
          return {
            primary: 'http://103.4.4.4:3128',
            proxies: ['http://103.4.4.4:3128'],
          };
        },
        runSpawn: (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return { status: 0 };
        },
      });

      assert.equal(calls[0].cmd, 'pnpm');
      assert.deepEqual(calls[0].args, ['install']);
      assert.equal(calls[0].opts.env.HTTP_PROXY, 'http://103.4.4.4:3128');
      assert.equal(calls[0].opts.env.npm_config_https_proxy, 'http://103.4.4.4:3128');

      const directCalls = [];
      await installDependencies(dir, {
        env: { PATH: '/usr/bin' },
        proxyConfig: { enabled: false },
        prepareManager: (_detected, env) => env,
        runSpawn: (cmd, args, opts) => {
          directCalls.push({ cmd, args, opts });
          return { status: 0 };
        },
      });

      assert.equal(directCalls[0].opts.env.HTTP_PROXY, undefined);
      assert.deepEqual(directCalls[0].args, ['install']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails immediately in strict proxy mode when no working proxy is reachable', async () => {
    const dir = makeTempProject({ name: 'yarn-app' });
    let spawned = false;

    try {
      await assert.rejects(
        () =>
          installDependencies(dir, {
            prepareManager: (_detected, env) => env,
            resolveProxy: async () => {
              throw new Error('No reachable working Indonesia proxy found');
            },
            runSpawn: () => {
              spawned = true;
              return { status: 0 };
            },
          }),
        /No reachable working Indonesia proxy found/
      );
      assert.equal(spawned, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
