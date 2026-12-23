const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { describe, it } = require('node:test');

const {
  DEFAULT_CONFIG_PATH,
  shouldProxyHost,
  loadCloudflaredConfig,
  resolveCloudflaredAsset,
  waitForPort,
  startCloudflaredTunnel,
} = require('./cloudflared-tunnel');

describe('cloudflared-tunnel', () => {
  it('loads scripts/cloudflared.config.json and rejects malformed configs', () => {
    const repoCfg = loadCloudflaredConfig(DEFAULT_CONFIG_PATH);
    assert.equal(repoCfg.enabled, true);
    assert.equal(repoCfg.localHost, '127.0.0.1');
    assert.equal(repoCfg.protocol, 'http');
    assert.deepEqual(repoCfg.proxyHosts, ['*.quadrant-si.id']);
    assert.equal(repoCfg.npmMirror.enabled, true);
    assert.equal(repoCfg.npmMirror.upstreamRegistry, 'https://registry.yarnpkg.com');

    assert.equal(shouldProxyHost('devops.internal.test', ['*.internal.test']), true);
    assert.equal(shouldProxyHost('sub.devops.INTERNAL.TEST', ['*.internal.test']), true);
    assert.equal(shouldProxyHost('internal.test', ['*.internal.test']), false);
    assert.equal(shouldProxyHost('evilinternal.test', ['*.internal.test']), false);
    assert.equal(shouldProxyHost('downloads.sentry-cdn.com', ['*.internal.test']), false);
    assert.equal(shouldProxyHost('github.com', ['*.internal.test']), false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-cfg-'));
    try {
      const badJson = path.join(tmpDir, 'bad.json');
      fs.writeFileSync(badJson, '{bad', 'utf8');
      assert.throws(() => loadCloudflaredConfig(badJson), /Invalid cloudflared config JSON/);

      const badEnabled = path.join(tmpDir, 'bad-enabled.json');
      fs.writeFileSync(badEnabled, JSON.stringify({ enabled: 'true' }), 'utf8');
      assert.throws(() => loadCloudflaredConfig(badEnabled), /must be a boolean/);

      const badProxyHosts = path.join(tmpDir, 'bad-proxy-hosts.json');
      fs.writeFileSync(badProxyHosts, JSON.stringify({ proxyHosts: '*.internal.test' }), 'utf8');
      assert.throws(() => loadCloudflaredConfig(badProxyHosts), /must be an array/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves official release assets for supported runner platforms', () => {
    assert.equal(resolveCloudflaredAsset('linux', 'x64').asset, 'cloudflared-linux-amd64');
    assert.equal(resolveCloudflaredAsset('darwin', 'arm64').asset, 'cloudflared-darwin-arm64.tgz');
    assert.equal(resolveCloudflaredAsset('win32', 'x64').asset, 'cloudflared-windows-amd64.exe');
    assert.throws(() => resolveCloudflaredAsset('freebsd', 'x64'), /Unsupported platform/);
  });

  it('skips cleanly when secrets are unset or disabled and validates partial/missing config', async () => {
    const skippedNoSecrets = await startCloudflaredTunnel({
      env: {},
      config: { enabled: true, hostname: '', localHost: '127.0.0.1', localPort: 0, protocol: 'http', readyTimeoutMs: 1000 },
    });
    assert.deepEqual(skippedNoSecrets, { started: false, skipped: true });

    const skippedDisabled = await startCloudflaredTunnel({
      env: { CF_CLIENT_ID: 'id', CF_CLIENT_SECRET: 'sec', CF_TUNNEL_ENABLED: 'false' },
      config: { enabled: true, hostname: 'tcp.example.com', localHost: '127.0.0.1', localPort: 0, protocol: 'http', readyTimeoutMs: 1000 },
    });
    assert.deepEqual(skippedDisabled, { started: false, skipped: true });

    await assert.rejects(
      () =>
        startCloudflaredTunnel({
          env: { CF_CLIENT_ID: 'only-id' },
          config: { enabled: true, hostname: 'tcp.example.com', localHost: '127.0.0.1', localPort: 0, protocol: 'http', readyTimeoutMs: 1000 },
        }),
      /Both CF_CLIENT_ID and CF_CLIENT_SECRET are required/
    );

    await assert.rejects(
      () =>
        startCloudflaredTunnel({
          env: { CF_CLIENT_ID: 'id', CF_CLIENT_SECRET: 'sec' },
          config: { enabled: true, hostname: '', localHost: '127.0.0.1', localPort: 0, protocol: 'http', readyTimeoutMs: 1000 },
        }),
      /Missing Cloudflare tunnel hostname/
    );
  });

  it('masks credentials, starts cloudflared access tcp, and writes proxy vars to GITHUB_ENV', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-env-'));
    const githubEnv = path.join(tmpDir, 'github_env');
    const githubOutput = path.join(tmpDir, 'github_output');
    fs.writeFileSync(githubEnv, '', 'utf8');
    fs.writeFileSync(githubOutput, '', 'utf8');

    const spawned = [];
    const logged = [];
    const origLog = console.log;
    console.log = (...args) => logged.push(args.join(' '));

    try {
      const result = await startCloudflaredTunnel({
        env: {
          CF_CLIENT_ID: 'dummy-client-id.access',
          CF_CLIENT_SECRET: 'dummy-client-secret',
          CF_TUNNEL_HOSTNAME: 'proxy-tcp.example.com',
          GITHUB_ENV: githubEnv,
          GITHUB_OUTPUT: githubOutput,
        },
        config: {
          enabled: true,
          hostname: '',
          localHost: '127.0.0.1',
          localPort: 0,
          protocol: 'http',
          readyTimeoutMs: 2000,
        },
        allocatePort: async () => 43210,
        ensureBinary: async () => '/usr/local/bin/cloudflared',
        spawnProcess: (bin, args, opts) => {
          spawned.push({ bin, args, opts });
          const child = new EventEmitter();
          child.pid = 98765;
          child.unref = () => {};
          return child;
        },
        waitPort: async (host, port) => {
          assert.equal(host, '127.0.0.1');
          assert.equal(port, 43210);
        },
      });

      assert.equal(result.started, true);
      assert.equal(result.proxyUrl, 'http://127.0.0.1:43210');
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0].bin, '/usr/local/bin/cloudflared');
      assert.deepEqual(spawned[0].args, [
        'access',
        'tcp',
        '--hostname',
        'proxy-tcp.example.com',
        '--url',
        '127.0.0.1:43210',
        '--service-token-id',
        'dummy-client-id.access',
        '--service-token-secret',
        'dummy-client-secret',
      ]);
      assert.equal(spawned[0].opts.detached, true);

      const envFile = fs.readFileSync(githubEnv, 'utf8');
      assert.ok(envFile.includes('CLOUDFLARED_PROXY_URL=http://127.0.0.1:43210'));
      assert.ok(envFile.includes('CLOUDFLARED_PID=98765'));
      assert.ok(!envFile.includes('HTTP_PROXY='));
      assert.ok(!envFile.includes('HTTPS_PROXY='));
      assert.ok(!envFile.includes('YARN_HTTP_PROXY='));
      assert.ok(!envFile.includes('YARN_HTTPS_PROXY='));
      assert.ok(!envFile.includes('npm_config_proxy='));
      assert.ok(!envFile.includes('npm_config_https_proxy='));

      assert.ok(logged.includes('::add-mask::dummy-client-id.access'));
      assert.ok(logged.includes('::add-mask::dummy-client-secret'));
      const nonMaskLogs = logged.filter((line) => !line.startsWith('::add-mask::')).join('\n');
      assert.ok(!nonMaskLogs.includes('dummy-client-secret'));
      assert.ok(!nonMaskLogs.includes('proxy-tcp.example.com'));
    } finally {
      console.log = origLog;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('waits for local TCP listener and rejects if cloudflared exits early', async () => {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const healthyChild = new EventEmitter();
      await waitForPort('127.0.0.1', port, healthyChild, 1000);

      const dyingChild = new EventEmitter();
      setTimeout(() => dyingChild.emit('exit', 1, null), 50);
      await assert.rejects(
        () => waitForPort('127.0.0.1', 1, dyingChild, 1000),
        /exited before tunnel became ready/
      );
    } finally {
      server.close();
    }
  });
});
