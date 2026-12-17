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

  it('passes --proxy and --https-proxy for Yarn v1 when HTTP tunnel proxy env vars are present', () => {
    const dir = makeTempProject({ name: 'sample', packageManager: 'yarn@1.22.22' });
    const calls = [];

    try {
      installDependencies(dir, {
        env: {
          PATH: '/usr/bin',
          HTTP_PROXY: 'http://127.0.0.1:41000',
          HTTPS_PROXY: 'http://127.0.0.1:41000',
        },
        prepareManager: (_detected, env) => env,
        runSpawn: (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return { status: 0 };
        },
      });

      assert.equal(calls.length, 1);
      assert.equal(calls[0].cmd, 'yarn');
      assert.deepEqual(calls[0].args, [
        'install',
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

  it('omits --proxy CLI flags on Yarn v1 for socks5 proxy URLs and on Yarn Berry', () => {
    const v1Dir = makeTempProject({ name: 'v1-socks', packageManager: 'yarn@1.22.22' });
    const berryDir = makeTempProject({ name: 'berry-app', packageManager: 'yarn@4.5.1' });
    const calls = [];

    try {
      installDependencies(v1Dir, {
        env: { HTTPS_PROXY: 'socks5://127.0.0.1:41001' },
        prepareManager: (_detected, env) => env,
        runSpawn: (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return { status: 0 };
        },
      });

      installDependencies(berryDir, {
        env: { HTTPS_PROXY: 'http://127.0.0.1:41002' },
        prepareManager: (_detected, env) => env,
        runSpawn: (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return { status: 0 };
        },
      });

      assert.deepEqual(calls[0].args, ['install']);
      assert.deepEqual(calls[1].args, ['install']);
      assert.equal(calls[1].opts.env.YARN_HTTPS_PROXY, 'http://127.0.0.1:41002');
    } finally {
      fs.rmSync(v1Dir, { recursive: true, force: true });
      fs.rmSync(berryDir, { recursive: true, force: true });
    }
  });

  it('sets npm_config proxy vars for pnpm when proxy env exists and leaves direct runs unmodified', () => {
    const dir = makeTempProject({ name: 'pnpm-app' }, ['pnpm-lock.yaml']);
    const calls = [];

    try {
      installDependencies(dir, {
        env: { PATH: '/usr/bin', HTTPS_PROXY: 'http://127.0.0.1:41003' },
        prepareManager: (_detected, env) => env,
        runSpawn: (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return { status: 0 };
        },
      });

      installDependencies(dir, {
        env: { PATH: '/usr/bin' },
        prepareManager: (_detected, env) => env,
        runSpawn: (cmd, args, opts) => {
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
