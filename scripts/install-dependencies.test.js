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

function makeTempProject(pkgJson, extraFiles = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'install-deps-test-'));
  if (pkgJson) {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkgJson), 'utf8');
  }
  for (const [file, content] of Object.entries(extraFiles)) {
    fs.writeFileSync(path.join(dir, file), content, 'utf8');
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

    const pnpmDir = makeTempProject(null, { 'pnpm-lock.yaml': '' });
    try {
      assert.equal(detectPackageManager(pnpmDir).manager, 'pnpm');
    } finally {
      fs.rmSync(pnpmDir, { recursive: true, force: true });
    }
  });

  it('passes --prefer-offline, --network-timeout, --proxy, and --https-proxy for Yarn v1', async () => {
    const dir = makeTempProject({ name: 'sample', packageManager: 'yarn@1.22.22' });
    const calls = [];

    try {
      await installDependencies(dir, {
        env: {
          PATH: '/usr/bin',
          HTTP_PROXY: 'http://127.0.0.1:41000',
          HTTPS_PROXY: 'http://127.0.0.1:41000',
        },
        prepareManager: (_detected, env) => env,
        runSpawn: async (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return { status: 0 };
        },
      });

      assert.equal(calls.length, 1);
      assert.equal(calls[0].cmd, 'yarn');
      assert.deepEqual(calls[0].args, [
        'install',
        '--prefer-offline',
        '--network-timeout',
        '300000',
        '--proxy',
        'http://127.0.0.1:41000',
        '--https-proxy',
        'http://127.0.0.1:41000',
      ]);
      assert.equal(calls[0].opts.env.YARN_HTTP_PROXY, 'http://127.0.0.1:41000');
      assert.equal(calls[0].opts.env.YARN_HTTPS_PROXY, 'http://127.0.0.1:41000');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits --proxy CLI flags on Yarn v1 for socks5 proxy URLs and on Yarn Berry', async () => {
    const v1Dir = makeTempProject({ name: 'v1-socks', packageManager: 'yarn@1.22.22' });
    const berryDir = makeTempProject({ name: 'berry-app', packageManager: 'yarn@4.5.1' });
    const calls = [];

    try {
      await installDependencies(v1Dir, {
        env: { HTTPS_PROXY: 'socks5://127.0.0.1:41001' },
        prepareManager: (_detected, env) => env,
        runSpawn: async (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return { status: 0 };
        },
      });

      await installDependencies(berryDir, {
        env: { HTTPS_PROXY: 'http://127.0.0.1:41002' },
        prepareManager: (_detected, env) => env,
        runSpawn: async (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return { status: 0 };
        },
      });

      assert.deepEqual(calls[0].args, [
        'install',
        '--prefer-offline',
        '--network-timeout',
        '300000',
      ]);
      assert.deepEqual(calls[1].args, ['install']);
      assert.equal(calls[1].opts.env.YARN_HTTPS_PROXY, 'http://127.0.0.1:41002');
    } finally {
      fs.rmSync(v1Dir, { recursive: true, force: true });
      fs.rmSync(berryDir, { recursive: true, force: true });
    }
  });

  it('sets npm_config proxy vars for pnpm when proxy env exists and leaves direct runs unmodified', async () => {
    const dir = makeTempProject({ name: 'pnpm-app' }, { 'pnpm-lock.yaml': '' });
    const calls = [];

    try {
      await installDependencies(dir, {
        env: { PATH: '/usr/bin', HTTPS_PROXY: 'http://127.0.0.1:41003' },
        prepareManager: (_detected, env) => env,
        runSpawn: async (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return { status: 0 };
        },
      });

      await installDependencies(dir, {
        env: { PATH: '/usr/bin' },
        prepareManager: (_detected, env) => env,
        runSpawn: async (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return { status: 0 };
        },
      });

      assert.equal(calls[0].opts.env.npm_config_https_proxy, 'http://127.0.0.1:41003');
      assert.equal(calls[1].opts.env.HTTP_PROXY, undefined);
      assert.equal(calls[1].opts.env.npm_config_https_proxy, undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
