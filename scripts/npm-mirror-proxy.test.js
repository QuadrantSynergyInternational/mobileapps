const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { describe, it } = require('node:test');

const {
  extractRegistryHosts,
  shouldUseUpstreamProxy,
  parseYarnLockTarballs,
  parseNpmLockTarballs,
  parsePnpmLockTarballs,
  parseBunLockTarballs,
  verifyTarballBuffer,
  startNpmMirrorProxy,
} = require('./npm-mirror-proxy');

const TEST_NEXUS_HTTP = 'http://nexus.example.test/repository/npm-group';
const TEST_NEXUS_HTTPS = 'https://nexus.example.test/repository/npm-group';

function sha512Integrity(buf) {
  return `sha512-${crypto.createHash('sha512').update(buf).digest('base64')}`;
}

function sha1Hex(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

function proxyGet(proxyPort, targetUrl) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port: proxyPort,
        path: targetUrl,
        headers: { Host: new URL(targetUrl).host },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode, body: Buffer.concat(chunks) });
        });
      }
    );
    req.on('error', reject);
  });
}

describe('npm-mirror-proxy', () => {
  it('parses yarn.lock entries for both http and https variants of an https secret registry', () => {
    const lockContent = [
      '# yarn lockfile v1',
      '',
      '"@babel/core@^7.24.0":',
      '  version "7.24.7"',
      `  resolved "${TEST_NEXUS_HTTP}/@babel/core/-/core-7.24.7.tgz#0123456789abcdef0123456789abcdef01234567"`,
      '  integrity sha512-abcdef==',
      '',
      '"unscoped-internal@^1.0.0":',
      '  version "1.0.0"',
      `  resolved "${TEST_NEXUS_HTTPS}/unscoped-internal/-/unscoped-internal-1.0.0.tgz#fedcba9876543210fedcba9876543210fedcba98"`,
      '',
      '"other-registry@^1.0.0":',
      '  version "1.0.0"',
      '  resolved "https://registry.npmjs.org/other-registry/-/other-registry-1.0.0.tgz#1111111111111111111111111111111111111111"',
      '  integrity sha512-zzzz==',
    ].join('\n');

    const map = parseYarnLockTarballs(lockContent, [TEST_NEXUS_HTTPS]);
    assert.equal(map.size, 2);
    assert.deepEqual(
      map.get('nexus.example.test/repository/npm-group/@babel/core/-/core-7.24.7.tgz'),
      {
        relativePath: '/@babel/core/-/core-7.24.7.tgz',
        hashes: [
          { algo: 'sha512', encoding: 'base64', expected: 'abcdef==' },
          {
            algo: 'sha1',
            encoding: 'hex',
            expected: '0123456789abcdef0123456789abcdef01234567',
          },
        ],
      }
    );
    assert.equal(
      map.has('nexus.example.test/repository/npm-group/unscoped-internal/-/unscoped-internal-1.0.0.tgz'),
      true
    );
  });

  it('verifies tarball buffers strictly using strongest available hash', () => {
    const validBuf = Buffer.from('tarball-bytes');
    const badBuf = Buffer.from('tampered-bytes');
    const hashes = [
      {
        algo: 'sha512',
        encoding: 'base64',
        expected: crypto.createHash('sha512').update(validBuf).digest('base64'),
      },
    ];

    assert.equal(verifyTarballBuffer(validBuf, hashes), true);
    assert.equal(verifyTarballBuffer(badBuf, hashes), false);
    assert.equal(verifyTarballBuffer(validBuf, []), false);
  });

  it('serves hash-verified public tarballs directly and falls back to upstream proxy on 404 or hash mismatch', async () => {
    const publicPkgBytes = Buffer.from('real-lodash-tgz');
    const realInternalBytes = Buffer.from('real-internal-pkg-tgz');
    const spoofedPublicBytes = Buffer.from('public-collision-pkg-tgz');
    const metadataJson = Buffer.from('{"name":"internal"}');

    const publicServer = http.createServer((req, res) => {
      if (req.url === '/lodash/-/lodash-4.17.21.tgz') {
        res.writeHead(200);
        res.end(publicPkgBytes);
        return;
      }
      if (req.url === '/collision-pkg/-/collision-pkg-1.0.0.tgz') {
        res.writeHead(200);
        res.end(spoofedPublicBytes);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    const upstreamHits = [];
    const upstreamProxyServer = http.createServer((req, res) => {
      upstreamHits.push(req.url);
      if (req.url.includes('internal-only-1.0.0.tgz')) {
        res.writeHead(200);
        res.end(realInternalBytes);
        return;
      }
      if (req.url.includes('collision-pkg-1.0.0.tgz')) {
        res.writeHead(200);
        res.end(realInternalBytes);
        return;
      }
      if (req.url.endsWith('/internal-only')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(metadataJson);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => publicServer.listen(0, '127.0.0.1', resolve));
    await new Promise((resolve) => upstreamProxyServer.listen(0, '127.0.0.1', resolve));

    const publicPort = publicServer.address().port;
    const upstreamPort = upstreamProxyServer.address().port;

    const lockContent = [
      '"lodash@^4.17.21":',
      '  version "4.17.21"',
      `  resolved "${TEST_NEXUS_HTTP}/lodash/-/lodash-4.17.21.tgz#${sha1Hex(publicPkgBytes)}"`,
      `  integrity ${sha512Integrity(publicPkgBytes)}`,
      '',
      '"internal-only@^1.0.0":',
      '  version "1.0.0"',
      `  resolved "${TEST_NEXUS_HTTP}/internal-only/-/internal-only-1.0.0.tgz#${sha1Hex(realInternalBytes)}"`,
      `  integrity ${sha512Integrity(realInternalBytes)}`,
      '',
      '"collision-pkg@^1.0.0":',
      '  version "1.0.0"',
      `  resolved "${TEST_NEXUS_HTTP}/collision-pkg/-/collision-pkg-1.0.0.tgz#${sha1Hex(realInternalBytes)}"`,
      `  integrity ${sha512Integrity(realInternalBytes)}`,
    ].join('\n');

    const mirror = await startNpmMirrorProxy({
      tarballMap: parseYarnLockTarballs(lockContent, [TEST_NEXUS_HTTPS]),
      upstreamProxyUrl: `http://127.0.0.1:${upstreamPort}`,
      upstreamRegistry: `http://127.0.0.1:${publicPort}`,
      timeoutMs: 2000,
    });

    try {
      const lodashRes = await proxyGet(mirror.port, `${TEST_NEXUS_HTTP}/lodash/-/lodash-4.17.21.tgz`);
      assert.equal(lodashRes.status, 200);
      assert.deepEqual(lodashRes.body, publicPkgBytes);

      const internalRes = await proxyGet(
        mirror.port,
        `${TEST_NEXUS_HTTP}/internal-only/-/internal-only-1.0.0.tgz`
      );
      assert.equal(internalRes.status, 200);
      assert.deepEqual(internalRes.body, realInternalBytes);

      const collisionRes = await proxyGet(
        mirror.port,
        `${TEST_NEXUS_HTTP}/collision-pkg/-/collision-pkg-1.0.0.tgz`
      );
      assert.equal(collisionRes.status, 200);
      assert.deepEqual(collisionRes.body, realInternalBytes);

      const metaRes = await proxyGet(mirror.port, `${TEST_NEXUS_HTTP}/internal-only`);
      assert.equal(metaRes.status, 200);
      assert.deepEqual(metaRes.body, metadataJson);

      assert.equal(mirror.stats.publicHits, 1);
      assert.equal(mirror.stats.upstreamFallbacks, 2);
      assert.equal(mirror.stats.passthrough, 1);
      assert.equal(upstreamHits.some((u) => u.includes('lodash')), false);
    } finally {
      await mirror.close();
      upstreamProxyServer.close();
      publicServer.close();
    }
  });

  it('parses npm package-lock.json, pnpm-lock.yaml, and bun.lock entries cleanly', () => {
    const npmLock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        'node_modules/lodash': {
          version: '4.17.21',
          resolved: `${TEST_NEXUS_HTTP}/lodash/-/lodash-4.17.21.tgz`,
          integrity: 'sha512-abcdef==',
        },
      },
      dependencies: {
        'legacy-pkg': {
          version: '1.0.0',
          resolved: `${TEST_NEXUS_HTTP}/legacy-pkg/-/legacy-pkg-1.0.0.tgz`,
          integrity: 'sha512-legacy==',
        },
      },
    });
    const npmMap = parseNpmLockTarballs(npmLock, [TEST_NEXUS_HTTPS]);
    assert.equal(npmMap.size, 2);
    assert.ok(npmMap.has('nexus.example.test/repository/npm-group/lodash/-/lodash-4.17.21.tgz'));
    assert.ok(npmMap.has('nexus.example.test/repository/npm-group/legacy-pkg/-/legacy-pkg-1.0.0.tgz'));

    const pnpmLock = [
      "lockfileVersion: '9.0'",
      'packages:',
      "  'lodash@4.17.21':",
      '    resolution: {integrity: sha512-pnpm1==}',
      "  '@babel/core@7.24.7(@types/node@20.0.0)':",
      '    resolution:',
      '      integrity: sha512-pnpm2==',
      `      tarball: '${TEST_NEXUS_HTTP}/@babel/core/-/core-7.24.7.tgz'`,
      '  /legacy-slash/2.0.0:',
      '    resolution: {integrity: sha512-pnpm3==}',
      'snapshots:',
      "  'lodash@4.17.21': {}",
    ].join('\n');
    const pnpmMap = parsePnpmLockTarballs(pnpmLock, [TEST_NEXUS_HTTPS]);
    assert.ok(pnpmMap.has('nexus.example.test/repository/npm-group/lodash/-/lodash-4.17.21.tgz'));
    assert.ok(pnpmMap.has('nexus.example.test/repository/npm-group/@babel/core/-/core-7.24.7.tgz'));
    assert.ok(pnpmMap.has('nexus.example.test/repository/npm-group/legacy-slash/-/legacy-slash-2.0.0.tgz'));

    const bunLock = `{
      "lockfileVersion": 0,
      "packages": {
        "lodash": ["lodash@4.17.21", "", {}, "sha512-bun1==",],
        "@babel/core": ["@babel/core@7.24.7", "${TEST_NEXUS_HTTP}", {}, "sha512-bun2==",],
      },
    }`;
    const bunMap = parseBunLockTarballs(bunLock, [TEST_NEXUS_HTTPS]);
    assert.ok(bunMap.has('nexus.example.test/repository/npm-group/lodash/-/lodash-4.17.21.tgz'));
    assert.ok(bunMap.has('nexus.example.test/repository/npm-group/@babel/core/-/core-7.24.7.tgz'));
  });

  it('routes only proxyOnlyHosts through upstreamProxyUrl and connects public hosts directly', async () => {
    const hosts = extractRegistryHosts([TEST_NEXUS_HTTPS, 'not-a-url', 'https://NPM.Internal.Test/']);
    assert.deepEqual(hosts, new Set(['nexus.example.test', 'npm.internal.test']));

    assert.equal(
      shouldUseUpstreamProxy('devops.internal.test', 'http://127.0.0.1:3128', new Set(), ['*.internal.test']),
      true
    );
    assert.equal(
      shouldUseUpstreamProxy('downloads.sentry-cdn.com', 'http://127.0.0.1:3128', new Set(), ['*.internal.test']),
      false
    );
    assert.equal(
      shouldUseUpstreamProxy('registry.npmjs.org', 'http://127.0.0.1:3128', new Set(['registry.npmjs.org']), null),
      false
    );

    const directHits = [];
    const directServer = http.createServer((req, res) => {
      directHits.push(req.url);
      res.writeHead(200);
      res.end('direct-public-ok');
    });

    const upstreamHits = [];
    const upstreamProxyServer = http.createServer((req, res) => {
      upstreamHits.push(req.url);
      res.writeHead(200);
      res.end('proxied-internal-ok');
    });

    await new Promise((resolve) => directServer.listen(0, '127.0.0.1', resolve));
    await new Promise((resolve) => upstreamProxyServer.listen(0, '127.0.0.1', resolve));

    const directPort = directServer.address().port;
    const upstreamPort = upstreamProxyServer.address().port;

    const mirror = await startNpmMirrorProxy({
      tarballMap: new Map(),
      upstreamProxyUrl: `http://127.0.0.1:${upstreamPort}`,
      proxyOnlyHosts: ['*.example.test'],
      timeoutMs: 2000,
    });

    try {
      const publicRes = await proxyGet(mirror.port, `http://127.0.0.1:${directPort}/sentry-cli`);
      assert.equal(publicRes.status, 200);
      assert.equal(publicRes.body.toString(), 'direct-public-ok');
      assert.deepEqual(directHits, ['/sentry-cli']);
      assert.equal(upstreamHits.length, 0);

      const internalRes = await proxyGet(mirror.port, 'http://internal.example.test/pkg');
      assert.equal(internalRes.status, 200);
      assert.equal(internalRes.body.toString(), 'proxied-internal-ok');
      assert.deepEqual(upstreamHits, ['http://internal.example.test/pkg']);
    } finally {
      await mirror.close();
      upstreamProxyServer.close();
      directServer.close();
    }
  });
});
