const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');

const {
  DEFAULT_PROXY_CONFIG_PATH,
  loadProxyConfig,
  parseProxyList,
  fetchProxyCandidates,
  probeProxy,
  probeProxies,
  resolveStableProxies,
  selectAttemptProxies,
  applyProxyEnv,
} = require('./proxy-helper');

describe('proxy-helper', () => {
  it('loads the repository proxy.config.json with Indonesia http and https sources', () => {
    const config = loadProxyConfig(DEFAULT_PROXY_CONFIG_PATH);
    assert.equal(typeof config.enabled, 'boolean');
    assert.ok(
      config.maxAttempts === null || (Number.isInteger(config.maxAttempts) && config.maxAttempts > 0)
    );
    assert.equal(typeof config.registryProbeUrls.yarn, 'string');
    assert.equal(config.sources.length, 2);
    assert.deepEqual(
      config.sources.map((s) => s.protocol),
      ['http', 'https']
    );
    assert.ok(config.sources[0].url.includes('/Stable/country/Indonesia/http.txt'));
    assert.ok(config.sources[1].url.includes('/Stable/country/Indonesia/https.txt'));
  });

  it('returns disabled defaults when config file is absent and rejects invalid configs', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-cfg-'));
    try {
      const missing = loadProxyConfig(path.join(tmpDir, 'missing.json'));
      assert.equal(missing.enabled, false);
      assert.equal(missing.maxAttempts, 3);

      const badJsonPath = path.join(tmpDir, 'bad.json');
      fs.writeFileSync(badJsonPath, '{not-json', 'utf8');
      assert.throws(() => loadProxyConfig(badJsonPath), /Invalid proxy config JSON/);

      const badEnabledPath = path.join(tmpDir, 'bad-enabled.json');
      fs.writeFileSync(badEnabledPath, JSON.stringify({ enabled: 'false' }), 'utf8');
      assert.throws(() => loadProxyConfig(badEnabledPath), /must be a boolean/);

      const badAttemptsPath = path.join(tmpDir, 'bad-attempts.json');
      fs.writeFileSync(badAttemptsPath, JSON.stringify({ maxAttempts: 0 }), 'utf8');
      assert.throws(() => loadProxyConfig(badAttemptsPath), /must be a positive integer or null/);

      const unlimitedPath = path.join(tmpDir, 'unlimited.json');
      fs.writeFileSync(
        unlimitedPath,
        JSON.stringify({
          maxAttempts: null,
          registryProbeUrls: { yarn: 'https://npm.example.id' },
        }),
        'utf8'
      );
      const unlimitedCfg = loadProxyConfig(unlimitedPath);
      assert.equal(unlimitedCfg.maxAttempts, null);
      assert.equal(unlimitedCfg.registryProbeUrls.yarn, 'https://npm.example.id');
      assert.equal(unlimitedCfg.registryProbeUrls.npm, 'https://registry.npmjs.org');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('parses, normalizes, validates, and deduplicates proxy lists', () => {
    const raw = [
      '# comment line',
      '',
      ' 103.10.10.1:8080 ',
      '103.10.10.1:8080',
      'invalid-entry',
      '103.10.10.2:99999',
      '103.10.10.2:0',
      'socks4://103.10.10.3:1080',
      'https://103.10.10.4:443',
    ].join('\n');

    assert.deepEqual(parseProxyList(raw, 'http'), [
      'http://103.10.10.1:8080',
      'https://103.10.10.4:443',
    ]);
  });

  it('fetches candidates across sources and tolerates a single failed source when another succeeds', async () => {
    const candidates = await fetchProxyCandidates(
      [
        { protocol: 'http', url: 'https://example.test/http.txt' },
        { protocol: 'https', url: 'https://example.test/https.txt' },
      ],
      {
        fetchFn: async (url) => {
          if (url.endsWith('http.txt')) {
            return { ok: true, status: 200, statusText: 'OK', body: '103.1.1.1:8080\n103.1.1.2:3128\n' };
          }
          return { ok: false, status: 503, statusText: 'Service Unavailable', body: '' };
        },
      }
    );

    assert.deepEqual(candidates, ['http://103.1.1.1:8080', 'http://103.1.1.2:3128']);
  });

  it('throws when all proxy sources fail', async () => {
    await assert.rejects(
      () =>
        fetchProxyCandidates([{ protocol: 'http', url: 'https://example.test/http.txt' }], {
          fetchFn: async () => ({ ok: false, status: 500, statusText: 'Error', body: '' }),
        }),
      /Failed to load any proxy candidates/
    );
  });

  it('probes a live HTTP proxy end-to-end and ranks working proxies by latency', async () => {
    const targetServer = http.createServer((req, res) => {
      res.writeHead(200);
      res.end();
    });
    const proxyServer = http.createServer((req, res) => {
      res.writeHead(200);
      res.end();
    });

    await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
    await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));

    try {
      const targetPort = targetServer.address().port;
      const proxyPort = proxyServer.address().port;
      const probeResult = await probeProxy(
        `http://127.0.0.1:${proxyPort}`,
        `http://127.0.0.1:${targetPort}`,
        2000
      );
      assert.equal(probeResult.ok, true);
      assert.equal(probeResult.statusCode, 200);

      const ranked = await probeProxies(
        ['http://slow.proxy:8080', 'http://dead.proxy:8080', 'http://fast.proxy:8080'],
        'https://github.com',
        {
          concurrency: 2,
          probeFn: async (proxyUrl) => {
            if (proxyUrl.includes('dead')) {
              return { ok: false, proxyUrl, latencyMs: Infinity, reason: 'timeout' };
            }
            return {
              ok: true,
              proxyUrl,
              latencyMs: proxyUrl.includes('fast') ? 45 : 320,
              statusCode: 200,
            };
          },
        }
      );

      assert.deepEqual(
        ranked.map((r) => r.proxyUrl),
        ['http://fast.proxy:8080', 'http://slow.proxy:8080']
      );
    } finally {
      proxyServer.close();
      targetServer.close();
    }
  });

  it('returns null when disabled and throws in strict mode when no proxy is reachable', async () => {
    const disabled = await resolveStableProxies({
      targetUrl: 'https://github.com',
      config: { enabled: false, sources: [] },
    });
    assert.equal(disabled, null);

    await assert.rejects(
      () =>
        resolveStableProxies({
          targetUrl: 'https://github.com',
          config: {
            enabled: true,
            sources: [{ protocol: 'http', url: 'https://example.test/http.txt' }],
            probeTimeoutMs: 1000,
            probeConcurrency: 2,
          },
          fetchFn: async () => ({
            ok: true,
            status: 200,
            statusText: 'OK',
            body: '103.1.1.1:8080\n',
          }),
          probeFn: async (proxyUrl) => ({
            ok: false,
            proxyUrl,
            latencyMs: Infinity,
            reason: 'timeout',
          }),
        }),
      /No reachable working proxy found/
    );

    const logged = [];
    const origLog = console.log;
    console.log = (...args) => logged.push(args.join(' '));
    try {
      await resolveStableProxies({
        targetUrl: 'https://github.com',
        config: {
          enabled: true,
          sources: [{ protocol: 'http', url: 'https://example.test/http.txt' }],
          probeTimeoutMs: 1000,
          probeConcurrency: 2,
        },
        fetchFn: async () => ({
          ok: true,
          status: 200,
          statusText: 'OK',
          body: '103.1.1.1:8080\n',
        }),
        probeFn: async (proxyUrl) => ({
          ok: true,
          proxyUrl,
          latencyMs: 25,
          statusCode: 200,
        }),
      });
    } finally {
      console.log = origLog;
    }

    const joinedLogs = logged.join('\n');
    assert.ok(!joinedLogs.includes('103.1.1.1'));
    assert.ok(!joinedLogs.includes('https://'));
    assert.ok(!joinedLogs.includes('http://'));
    assert.ok(!/indonesia/i.test(joinedLogs));
  });

  it('applies standard proxy environment variables cleanly', () => {
    const env = applyProxyEnv(
      { PATH: '/usr/bin' },
      'http://103.1.1.1:8080',
      { YARN_HTTP_PROXY: 'http://103.1.1.1:8080' }
    );
    assert.deepEqual(env, {
      PATH: '/usr/bin',
      HTTP_PROXY: 'http://103.1.1.1:8080',
      HTTPS_PROXY: 'http://103.1.1.1:8080',
      http_proxy: 'http://103.1.1.1:8080',
      https_proxy: 'http://103.1.1.1:8080',
      YARN_HTTP_PROXY: 'http://103.1.1.1:8080',
    });
  });

  it('caps or keeps all attempt proxies based on maxAttempts', () => {
    const proxies = ['http://p1:8080', 'http://p2:8080', 'http://p3:8080', 'http://p4:8080'];
    assert.deepEqual(selectAttemptProxies(null), [null]);
    assert.deepEqual(selectAttemptProxies({ proxies, maxAttempts: 2 }), [
      'http://p1:8080',
      'http://p2:8080',
    ]);
    assert.deepEqual(selectAttemptProxies({ proxies, maxAttempts: null }), proxies);
  });
});
