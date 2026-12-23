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

const TEST_NEXUS_HTTP = 'http://nexus.example.test/repository/npm-group';
const TEST_NEXUS_HTTPS = 'https://nexus.example.test/repository/npm-group';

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
        mirrorConfig: { enabled: false },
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

  it('reads NEXUS_NPM_REGISTRY secret, masks it, and starts local npm mirror proxy', async () => {
    const lockContent = [
      '"lodash@^4.17.21":',
      '  version "4.17.21"',
      `  resolved "${TEST_NEXUS_HTTP}/lodash/-/lodash-4.17.21.tgz#0123456789abcdef0123456789abcdef01234567"`,
      '  integrity sha512-v2kDEe57lecTulaDIuNTPy3Ry4gLGJ6Z1O3vE1krgXZNrsQ+LFTGHVxVjcXPs17LhbZVGedAJv8XZ1tvj5FvSg==',
    ].join('\n');
    const dir = makeTempProject(
      { name: 'nexus-app', packageManager: 'yarn@1.22.22' },
      { 'yarn.lock': lockContent }
    );
    const calls = [];
    const logged = [];
    const origLog = console.log;
    console.log = (...args) => logged.push(args.join(' '));

    try {
      await installDependencies(dir, {
        env: {
          PATH: '/usr/bin',
          NEXUS_NPM_REGISTRY: TEST_NEXUS_HTTPS,
          HTTP_PROXY: 'http://127.0.0.1:3128',
          HTTPS_PROXY: 'http://127.0.0.1:3128',
          YARN_HTTP_PROXY: 'http://127.0.0.1:3128',
          YARN_HTTPS_PROXY: 'http://127.0.0.1:3128',
        },
        prepareManager: (_detected, env) => env,
        runSpawn: async (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return { status: 0 };
        },
      });

      assert.equal(calls.length, 1);
      const mirrorProxy = calls[0].opts.env.HTTPS_PROXY;
      assert.match(mirrorProxy, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.notEqual(mirrorProxy, 'http://127.0.0.1:3128');
      assert.equal(calls[0].opts.env.YARN_HTTP_PROXY, mirrorProxy);
      assert.equal(calls[0].opts.env.YARN_HTTPS_PROXY, mirrorProxy);
      assert.ok(calls[0].args.includes('--proxy'));
      assert.ok(calls[0].args.includes(mirrorProxy));
      assert.ok(logged.includes(`::add-mask::${TEST_NEXUS_HTTPS}`));
    } finally {
      console.log = origLog;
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
        mirrorConfig: { enabled: false },
        prepareManager: (_detected, env) => env,
        runSpawn: async (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return { status: 0 };
        },
      });

      await installDependencies(berryDir, {
        env: { HTTPS_PROXY: 'http://127.0.0.1:41002' },
        mirrorConfig: { enabled: false },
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
        mirrorConfig: { enabled: false },
        prepareManager: (_detected, env) => env,
        runSpawn: async (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return { status: 0 };
        },
      });

      await installDependencies(dir, {
        env: { PATH: '/usr/bin' },
        mirrorConfig: { enabled: false },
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

  it('starts local npm mirror proxy for npm, pnpm, and bun lockfiles using NEXUS_NPM_REGISTRY', async () => {
    const pnpmDir = makeTempProject(
      { name: 'pnpm-mirror' },
      {
        'pnpm-lock.yaml': [
          "lockfileVersion: '9.0'",
          'packages:',
          "  'lodash@4.17.21':",
          '    resolution: {integrity: sha512-pnpm1==}',
        ].join('\n'),
      }
    );
    const bunDir = makeTempProject(
      { name: 'bun-mirror' },
      {
        'bun.lock': '{"lockfileVersion":0,"packages":{"lodash":["lodash@4.17.21","",{}, "sha512-bun1=="]}}',
      }
    );
    const npmDir = makeTempProject(
      { name: 'npm-mirror', packageManager: 'npm@10.9.0' },
      {
        'package-lock.json': JSON.stringify({
          lockfileVersion: 3,
          packages: {
            'node_modules/lodash': {
              resolved: `${TEST_NEXUS_HTTP}/lodash/-/lodash-4.17.21.tgz`,
              integrity: 'sha512-npm1==',
            },
          },
        }),
      }
    );

    const calls = [];
    const logged = [];
    const origLog = console.log;
    console.log = (...args) => logged.push(args.join(' '));
    try {
      for (const dir of [pnpmDir, bunDir, npmDir]) {
        await installDependencies(dir, {
          env: {
            NEXUS_NPM_REGISTRY: TEST_NEXUS_HTTPS,
            HTTP_PROXY: 'http://127.0.0.1:3128',
            HTTPS_PROXY: 'http://127.0.0.1:3128',
          },
          prepareManager: (_detected, env) => env,
          runSpawn: async (cmd, args, opts) => {
            calls.push({ cmd, args, opts });
            return { status: 0 };
          },
        });
      }

      assert.equal(calls.length, 3);
      for (const call of calls) {
        assert.match(call.opts.env.HTTPS_PROXY, /^http:\/\/127\.0\.0\.1:\d+$/);
        assert.notEqual(call.opts.env.HTTPS_PROXY, 'http://127.0.0.1:3128');
      }
      assert.equal(calls[0].opts.env.npm_config_https_proxy, calls[0].opts.env.HTTPS_PROXY);
      assert.equal(calls[2].opts.env.npm_config_https_proxy, calls[2].opts.env.HTTPS_PROXY);
    } finally {
      console.log = origLog;
      fs.rmSync(pnpmDir, { recursive: true, force: true });
      fs.rmSync(bunDir, { recursive: true, force: true });
      fs.rmSync(npmDir, { recursive: true, force: true });
    }
  });

  it('uses CLOUDFLARED_PROXY_URL only via mirror when internal registry is set and skips proxy for public repos', async () => {
    const publicDir = makeTempProject({ name: 'public-app', packageManager: 'yarn@1.22.22' });
    const internalDir = makeTempProject({ name: 'internal-app', packageManager: 'yarn@1.22.22' });
    const calls = [];
    const logged = [];
    const origLog = console.log;
    console.log = (...args) => logged.push(args.join(' '));

    try {
      await installDependencies(publicDir, {
        env: {
          PATH: '/usr/bin',
          CLOUDFLARED_PROXY_URL: 'http://127.0.0.1:3128',
        },
        prepareManager: (_detected, env) => env,
        runSpawn: async (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return { status: 0 };
        },
      });

      await installDependencies(internalDir, {
        env: {
          PATH: '/usr/bin',
          NEXUS_NPM_REGISTRY: TEST_NEXUS_HTTPS,
          CLOUDFLARED_PROXY_URL: 'http://127.0.0.1:3128',
        },
        proxyHosts: ['*.example.test'],
        prepareManager: (_detected, env) => env,
        runSpawn: async (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return { status: 0 };
        },
      });

      assert.equal(calls.length, 2);
      assert.equal(calls[0].opts.env.HTTP_PROXY, undefined);
      assert.equal(calls[0].opts.env.HTTPS_PROXY, undefined);
      assert.ok(!calls[0].args.includes('--proxy'));

      assert.match(calls[1].opts.env.HTTPS_PROXY, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.notEqual(calls[1].opts.env.HTTPS_PROXY, 'http://127.0.0.1:3128');
      assert.ok(calls[1].args.includes('--proxy'));
    } finally {
      console.log = origLog;
      fs.rmSync(publicDir, { recursive: true, force: true });
      fs.rmSync(internalDir, { recursive: true, force: true });
    }
  });
});
