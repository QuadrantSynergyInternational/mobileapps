#!/usr/bin/env node
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const https = require('https');
const {
  parseCliArgs,
  loadParams,
  maskValue,
  httpRequest,
  formatError,
} = require('./ci-helper');
const { prepareAndroidSigning } = require('./prepare-android-signing');

const SECRET_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const RESERVED_CI_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'PWD',
  'TMPDIR',
  'TEMP',
  'TMP',
  'CI',
  'GITHUB_ENV',
  'GITHUB_OUTPUT',
  'GITHUB_PATH',
  'GITHUB_STEP_SUMMARY',
  'GITHUB_TOKEN',
  'GITHUB_EVENT_PATH',
  'GITHUB_WORKSPACE',
  'APPCENTER_SECRET',
  'APPCENTER_DOMAIN',
  'GH_PAT',
  'GH_TOKEN',
  'GIT_USERNAME',
  'GIT_PASSWORD',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'NODE_OPTIONS',
]);

function maskSecretLines(value) {
  maskValue(value);
  const dotEnvVal = formatDotEnvValue(value);
  if (dotEnvVal !== value) {
    maskValue(dotEnvVal);
  }
  if (typeof value === 'string' && /[\r\n]/.test(value)) {
    for (const line of value.split(/\r?\n/)) {
      if (line.trim().length > 0) {
        maskValue(line);
      }
    }
  }
}

function formatGitHubEnvEntry(key, value) {
  let delimiter = `__APPCENTER_SECRET_${crypto.randomBytes(12).toString('hex')}__`;
  while (value.includes(delimiter)) {
    delimiter = `__APPCENTER_SECRET_${crypto.randomBytes(12).toString('hex')}__`;
  }
  return `${key}<<${delimiter}\n${value}\n${delimiter}\n`;
}

function formatDotEnvValue(value) {
  const needsQuotes =
    value.length === 0 ||
    /[\r\n"'`#\\]/.test(value) ||
    /^\s|\s$/.test(value) ||
    /\s/.test(value);
  if (!needsQuotes) {
    return value;
  }
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
  return `"${escaped}"`;
}

function filterValidSecrets(secrets) {
  if (!secrets || typeof secrets !== 'object') {
    return [];
  }
  const entries = [];
  for (const [key, value] of Object.entries(secrets)) {
    if (
      typeof value !== 'string' ||
      !SECRET_KEY_PATTERN.test(key) ||
      RESERVED_CI_KEYS.has(key.toUpperCase())
    ) {
      continue;
    }
    entries.push([key, value]);
  }
  return entries;
}

function exportSecretsToGitHubEnv(secrets, envFile = process.env.GITHUB_ENV) {
  const entries = filterValidSecrets(secrets);
  let output = '';

  for (const [key, value] of entries) {
    maskSecretLines(value);
    output += formatGitHubEnvEntry(key, value);
  }

  if (entries.length > 0 && envFile) {
    fs.appendFileSync(envFile, output, 'utf8');
  }

  return entries.length;
}

function writeSecretsToDotEnv(secrets, dotEnvPath) {
  const entries = filterValidSecrets(secrets);
  if (entries.length === 0 || !dotEnvPath) {
    return 0;
  }

  const secretMap = new Map(entries);
  const existingLines = fs.existsSync(dotEnvPath)
    ? fs.readFileSync(dotEnvPath, 'utf8').replace(/\r\n/g, '\n').split('\n')
    : [];

  const mergedLines = [];
  const writtenKeys = new Set();

  for (const rawLine of existingLines) {
    const trimmed = rawLine.trim();
    const withoutExport = trimmed.startsWith('export ')
      ? trimmed.slice(7).trim()
      : trimmed;
    const eqIndex = withoutExport.indexOf('=');
    const lineKey = eqIndex > 0 ? withoutExport.slice(0, eqIndex).trim() : null;

    if (lineKey && secretMap.has(lineKey)) {
      if (!writtenKeys.has(lineKey)) {
        mergedLines.push(`${lineKey}=${formatDotEnvValue(secretMap.get(lineKey))}`);
        writtenKeys.add(lineKey);
      }
    } else if (rawLine !== '' || mergedLines.length > 0) {
      mergedLines.push(rawLine);
    }
  }

  while (mergedLines.length > 0 && mergedLines[mergedLines.length - 1] === '') {
    mergedLines.pop();
  }

  for (const [key, value] of entries) {
    if (!writtenKeys.has(key)) {
      mergedLines.push(`${key}=${formatDotEnvValue(value)}`);
    }
  }

  fs.mkdirSync(path.dirname(dotEnvPath), { recursive: true });
  fs.writeFileSync(dotEnvPath, `${mergedLines.join('\n')}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });

  return entries.length;
}

function buildSecretsEndpoint(domain, projectId, { buildParamId, uniqueId } = {}) {
  const searchParams = new URLSearchParams();
  if (buildParamId !== undefined && buildParamId !== null && String(buildParamId).trim() !== '') {
    searchParams.set('buildParamId', String(buildParamId).trim());
  }
  if (uniqueId !== undefined && uniqueId !== null && String(uniqueId).trim() !== '') {
    searchParams.set('uniqueId', String(uniqueId).trim());
  }
  const qs = searchParams.toString();
  return `https://${domain}/projects/${encodeURIComponent(projectId)}/secrets${qs ? `?${qs}` : ''}`;
}

async function prepareSelectedAndroidKeystore(domain, projectId, name, secret) {
  const safeName = path.basename(name);
  if (safeName !== name || !/\.(p12|pfx|jks|keystore)$/i.test(safeName)) {
    throw new Error('Selected Android signing file name is invalid.');
  }

  const detailsUrl = `https://${domain}/projects/${encodeURIComponent(projectId)}/provision?name=${encodeURIComponent(safeName)}&details=true`;
  const detailsResponse = await httpRequest(detailsUrl, {
    headers: { 'X-AppCenter-Secret': secret },
  });
  if (!detailsResponse.ok) {
    throw new Error(`Failed to fetch signing credentials: HTTP ${detailsResponse.status}`);
  }

  let details;
  try {
    details = JSON.parse(detailsResponse.body);
  } catch {
    throw new Error('AppCenter returned invalid signing credentials.');
  }
  if (!details.password || !details.key_alias) {
    throw new Error('The selected Android keystore needs a store password and key alias in App Code Signing.');
  }

  const downloadUrl = `https://${domain}/projects/${encodeURIComponent(projectId)}/provision?name=${encodeURIComponent(safeName)}&download=true`;
  const fileBytes = await downloadBinary(downloadUrl, {
    'X-AppCenter-Secret': secret,
  });
  const base64 = fileBytes.toString('base64');
  prepareAndroidSigning({
    ...process.env,
    ANDROID_RELEASE_KEYSTORE_BASE64: base64,
    ANDROID_RELEASE_STORE_FILE_NAME: safeName,
    ANDROID_RELEASE_STORE_PASSWORD: details.password,
    ANDROID_RELEASE_KEY_PASSWORD: details.key_password || details.password,
    ANDROID_RELEASE_KEY_ALIAS: details.key_alias,
  });
}

async function downloadBinary(url, headers) {
  if (typeof globalThis.fetch === 'function') {
    const response = await globalThis.fetch(url, { headers });
    if (!response.ok) {
      throw new Error(`Failed to download Android keystore: HTTP ${response.status}`);
    }
    return Buffer.from(await response.arrayBuffer());
  }

  return new Promise((resolve, reject) => {
    https.get(url, { headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        if ((response.statusCode || 0) < 200 || (response.statusCode || 0) >= 300) {
          reject(new Error(`Failed to download Android keystore: HTTP ${response.statusCode || 0}`));
          return;
        }
        resolve(Buffer.concat(chunks));
      });
    }).on('error', reject);
  });
}

async function main() {
  const args = parseCliArgs();
  const domain = process.env.APPCENTER_DOMAIN;
  const secret = process.env.APPCENTER_SECRET;

  if (!domain || !secret) {
    console.error('[pull-secrets] Missing APPCENTER_DOMAIN or APPCENTER_SECRET in environment.');
    process.exit(1);
  }

  const params = loadParams();
  const projectId =
    args['project-id'] ||
    args.projectid ||
    params.projectid ||
    params.project_id;

  if (!projectId) {
    console.error('[pull-secrets] Missing project identifier.');
    process.exit(1);
  }

  const buildParamId =
    args['build-param-id'] ||
    args.buildParamId ||
    params.buildParamId ||
    params.id ||
    '';
  const uniqueId =
    args['unique-id'] ||
    args.uniqueId ||
    params.uniqueId ||
    '';

  const endpoint = buildSecretsEndpoint(domain, projectId, {
    buildParamId,
    uniqueId,
  });
  const res = await httpRequest(endpoint, {
    method: 'GET',
    headers: {
      'X-AppCenter-Secret': secret,
    },
  });

  if (!res.ok) {
    console.error(`[pull-secrets] Failed to pull build secrets: HTTP ${res.status} ${res.statusText}`);
    process.exit(1);
  }

  let payload;
  try {
    payload = JSON.parse(res.body);
  } catch {
    console.error('[pull-secrets] AppCenter returned non-JSON secrets response.');
    process.exit(1);
  }

  const secrets = payload && payload.secrets;
  const count = exportSecretsToGitHubEnv(secrets);
  const selectedAndroidKeystore =
    params.android_keystore || params.androidKeystore || '';
  const isAndroidBuild =
    params.ciPlatform === 'android' || params.platform === 'android';
  if (selectedAndroidKeystore && isAndroidBuild) {
    await prepareSelectedAndroidKeystore(
      domain,
      projectId,
      selectedAndroidKeystore,
      secret
    );
  } else if (isAndroidBuild && secrets && secrets.ANDROID_RELEASE_KEYSTORE_BASE64) {
    prepareAndroidSigning({ ...process.env, ...secrets });
  }

  const inputDir = path.join(process.cwd(), 'input');
  const explicitEnvFile = args['env-file'] || args.envFile;
  const dotEnvPath = explicitEnvFile
    ? path.resolve(process.cwd(), explicitEnvFile)
    : fs.existsSync(inputDir)
      ? path.join(inputDir, '.env')
      : null;

  const appEnvSecrets = Object.fromEntries(
    Object.entries(secrets || {}).filter(
      ([key]) => !key.startsWith('ANDROID_RELEASE_')
    )
  );
  const envFileCount = dotEnvPath ? writeSecretsToDotEnv(appEnvSecrets, dotEnvPath) : 0;
  console.log(
    `[pull-secrets] Loaded ${count} build secret(s) into runner environment${
      envFileCount > 0 ? ` and wrote ${path.relative(process.cwd(), dotEnvPath)}` : ''
    }.`
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[pull-secrets] Unexpected error: ${formatError(err)}`);
    process.exit(1);
  });
}

module.exports = {
  RESERVED_CI_KEYS,
  SECRET_KEY_PATTERN,
  buildSecretsEndpoint,
  exportSecretsToGitHubEnv,
  formatDotEnvValue,
  formatGitHubEnvEntry,
  maskSecretLines,
  downloadBinary,
  prepareSelectedAndroidKeystore,
  writeSecretsToDotEnv,
};
