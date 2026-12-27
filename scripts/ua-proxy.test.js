const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { after, before, describe, it } = require('node:test');

const { APPCENTER_USER_AGENT, formatError, isQuadrantHost } = require('./ci-helper');
const {
  buildForwardHeaders,
  buildProxyEnv,
  formatSanList,
  generateCaAndCert,
  parseConnectTarget,
  startUaProxy,
} = require('./ua-proxy');

function sendHttpViaProxy(proxyPort, targetUrl, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method,
        path: targetUrl,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

function sendHttpsViaConnectProxy(
  proxyPort,
  targetPort,
  { ca, method = 'GET', requestPath = '/', headers = {}, body = null } = {}
) {
  return new Promise((resolve, reject) => {
    const connectReq = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: `127.0.0.1:${targetPort}`,
    });

    connectReq.on('connect', (res, socket) => {
      assert.equal(res.statusCode, 200);
      const tlsSocket = tls.connect({
        socket,
        ca,
        rejectUnauthorized: true,
      });

      const req = https.request(
        {
          hostname: '127.0.0.1',
          port: targetPort,
          method,
          path: requestPath,
          headers: { Host: `127.0.0.1:${targetPort}`, ...headers },
          createConnection: () => tlsSocket,
        },
        (httpsRes) => {
          const chunks = [];
          httpsRes.on('data', (chunk) => chunks.push(chunk));
          httpsRes.on('end', () => {
            resolve({
              statusCode: httpsRes.statusCode,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        }
      );

      req.on('error', reject);
      if (body !== null) {
        req.write(body);
      }
      req.end();
    });

    connectReq.on('error', reject);
    connectReq.end();
  });
}

describe('ua-proxy helpers', () => {
  it('formats DNS and IP SAN entries properly', () => {
    assert.equal(
      formatSanList(['quadrant-si.id', '*.quadrant-si.id', '127.0.0.1']),
      'DNS:quadrant-si.id,DNS:*.quadrant-si.id,IP:127.0.0.1'
    );
  });

  it('parses CONNECT targets including IPv6 and rejects invalid input', () => {
    assert.deepEqual(parseConnectTarget('oktapod.quadrant-si.id:443'), {
      host: 'oktapod.quadrant-si.id',
      port: 443,
    });
    assert.deepEqual(parseConnectTarget('oktapod.quadrant-si.id'), {
      host: 'oktapod.quadrant-si.id',
      port: 443,
    });
    assert.deepEqual(parseConnectTarget('[::1]:8443'), {
      host: '::1',
      port: 8443,
    });
    assert.equal(parseConnectTarget(''), null);
    assert.equal(parseConnectTarget('bad.host:99999'), null);
    assert.equal(parseConnectTarget('[::1'), null);
  });

  it('rewrites User-Agent only for matching hosts and strips proxy headers', () => {
    const quadrantUrl = new URL('https://oktapod.quadrant-si.id/api/v4/user');
    const quadrantHeaders = buildForwardHeaders(
      {
        'User-Agent': 'got/12',
        'Proxy-Authorization': 'Basic secret',
        'Proxy-Connection': 'keep-alive',
        Authorization: 'Bearer token',
      },
      quadrantUrl,
      isQuadrantHost,
      APPCENTER_USER_AGENT
    );

    assert.equal(quadrantHeaders['user-agent'], APPCENTER_USER_AGENT);
    assert.equal(quadrantHeaders['User-Agent'], undefined);
    assert.equal(quadrantHeaders['Proxy-Authorization'], undefined);
    assert.equal(quadrantHeaders['Proxy-Connection'], undefined);
    assert.equal(quadrantHeaders.Authorization, 'Bearer token');
    assert.equal(quadrantHeaders.host, 'oktapod.quadrant-si.id');

    const externalUrl = new URL('https://registry.npmjs.org/left-pad');
    const externalHeaders = buildForwardHeaders(
      { 'User-Agent': 'yarn/4.5.1' },
      externalUrl,
      isQuadrantHost,
      APPCENTER_USER_AGENT
    );

    assert.equal(externalHeaders['User-Agent'], 'yarn/4.5.1');
    assert.equal(externalHeaders['user-agent'], undefined);
  });

  it('builds proxy and CA trust environment variables without bypassing quadrant-si.id', () => {
    const env = buildProxyEnv('http://127.0.0.1:41234', '/tmp/ca.pem', 42, '/tmp/state', '/tmp/ca-bundle.pem');
    assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:41234');
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:41234');
    assert.equal(env.YARN_HTTPS_PROXY, 'http://127.0.0.1:41234');
    assert.equal(env.npm_config_https_proxy, 'http://127.0.0.1:41234');
    assert.equal(env.NODE_EXTRA_CA_CERTS, '/tmp/ca.pem');
    assert.equal(env.NODE_USE_ENV_PROXY, '1');
    assert.equal(env.GIT_SSL_CAINFO, '/tmp/ca-bundle.pem');
    assert.equal(env.SSL_CERT_FILE, '/tmp/ca-bundle.pem');
    assert.equal(env.CURL_CA_BUNDLE, '/tmp/ca-bundle.pem');
    assert.equal(env.NO_PROXY, 'localhost,127.0.0.1,::1');
    assert.equal(env.APPCENTER_UA_PROXY_PID, '42');
    assert.equal(env.APPCENTER_UA_PROXY_DIR, '/tmp/state');
  });

  it('formats fetch errors with their underlying cause details', () => {
    const errWithCode = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    });
    assert.equal(formatError(errWithCode), 'fetch failed (ECONNREFUSED)');
    assert.equal(formatError(new Error('boom')), 'boom');
  });
});

describe('ua-proxy end-to-end', () => {
  let tempDir;
  let upstreamCert;
  let httpUpstream;
  let httpsUpstream;
  let interceptProxy;
  let passthroughProxy;

  const echoHandler = (req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          method: req.method,
          url: req.url,
          userAgent: req.headers['user-agent'] || null,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      );
    });
  };

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ua-proxy-test-'));
    upstreamCert = generateCaAndCert(path.join(tempDir, 'upstream-certs'), {
      hosts: ['127.0.0.1', 'localhost'],
    });

    httpUpstream = http.createServer(echoHandler);
    httpsUpstream = https.createServer(
      { key: upstreamCert.key, cert: upstreamCert.cert },
      echoHandler
    );

    await Promise.all([
      new Promise((resolve) => httpUpstream.listen(0, '127.0.0.1', resolve)),
      new Promise((resolve) => httpsUpstream.listen(0, '127.0.0.1', resolve)),
    ]);

    interceptProxy = await startUaProxy({
      matchHost: (host) => host === '127.0.0.1',
      certHosts: ['127.0.0.1', 'localhost'],
      upstreamCa: upstreamCert.ca,
    });

    passthroughProxy = await startUaProxy({
      matchHost: () => false,
      certHosts: ['127.0.0.1', 'localhost'],
      upstreamCa: upstreamCert.ca,
    });
  });

  after(async () => {
    httpUpstream.closeAllConnections();
    httpsUpstream.closeAllConnections();
    await Promise.all([
      interceptProxy.close(),
      passthroughProxy.close(),
      new Promise((resolve) => httpUpstream.close(resolve)),
      new Promise((resolve) => httpsUpstream.close(resolve)),
    ]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('overrides User-Agent on matching plain HTTP requests', async () => {
    const port = httpUpstream.address().port;
    const res = await sendHttpViaProxy(interceptProxy.port, `http://127.0.0.1:${port}/hello`, {
      headers: { 'User-Agent': 'original-http-agent' },
    });

    assert.equal(res.statusCode, 200);
    const payload = JSON.parse(res.body);
    assert.equal(payload.userAgent, APPCENTER_USER_AGENT);
    assert.equal(payload.url, '/hello');
  });

  it('preserves User-Agent on non-matching plain HTTP requests', async () => {
    const port = httpUpstream.address().port;
    const res = await sendHttpViaProxy(passthroughProxy.port, `http://127.0.0.1:${port}/hello`, {
      headers: { 'User-Agent': 'original-http-agent' },
    });

    assert.equal(res.statusCode, 200);
    const payload = JSON.parse(res.body);
    assert.equal(payload.userAgent, 'original-http-agent');
  });

  it('terminates TLS and overrides User-Agent on matching HTTPS CONNECT requests', async () => {
    const port = httpsUpstream.address().port;
    const res = await sendHttpsViaConnectProxy(interceptProxy.port, port, {
      ca: interceptProxy.ca,
      method: 'POST',
      requestPath: '/api/v4/projects?page=1',
      headers: { 'User-Agent': 'got (https://github.com/sindresorhus/got)' },
      body: 'payload-body',
    });

    assert.equal(res.statusCode, 200);
    const payload = JSON.parse(res.body);
    assert.equal(payload.method, 'POST');
    assert.equal(payload.url, '/api/v4/projects?page=1');
    assert.equal(payload.userAgent, APPCENTER_USER_AGENT);
    assert.equal(payload.body, 'payload-body');
  });

  it('tunnels non-matching HTTPS CONNECT requests without TLS interception', async () => {
    const port = httpsUpstream.address().port;
    const res = await sendHttpsViaConnectProxy(passthroughProxy.port, port, {
      ca: upstreamCert.ca,
      requestPath: '/passthrough',
      headers: { 'User-Agent': 'yarn/4.5.1' },
    });

    assert.equal(res.statusCode, 200);
    const payload = JSON.parse(res.body);
    assert.equal(payload.userAgent, 'yarn/4.5.1');
    assert.equal(payload.url, '/passthrough');
  });
});
