#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseCliArgs } = require('./ci-helper');

function required(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is required.`);
  return value.trim();
}

const EC_CURVES = new Set(['secp256r1', 'secp384r1', 'secp521r1']);
const RSA_SIZES = new Set([2048, 3072, 4096]);

function resolveKeyOptions({ algorithm = 'RSA', curve, keySize = 2048, signatureAlgorithm }) {
  const normalizedAlgorithm = algorithm.toUpperCase() === 'ECDSA'
    ? 'EC'
    : algorithm.toUpperCase();

  if (normalizedAlgorithm === 'RSA') {
    if (curve) throw new Error('--curve is only valid with --algorithm EC.');
    const size = Number(keySize);
    if (!RSA_SIZES.has(size)) {
      throw new Error('RSA --key-size must be 2048, 3072, or 4096.');
    }
    const sigalg = signatureAlgorithm || (size >= 3072 ? 'SHA384withRSA' : 'SHA256withRSA');
    if (!/^SHA(256|384|512)withRSA$/i.test(sigalg)) {
      throw new Error('RSA --sigalg must be SHA256withRSA, SHA384withRSA, or SHA512withRSA.');
    }
    return { algorithm: 'RSA', keyArgs: ['-keysize', String(size)], signatureAlgorithm: sigalg };
  }

  if (normalizedAlgorithm === 'EC') {
    const selectedCurve = (curve || 'secp256r1').toLowerCase();
    if (!EC_CURVES.has(selectedCurve)) {
      throw new Error('EC --curve must be secp256r1, secp384r1, or secp521r1.');
    }
    const curveDigest = {
      secp256r1: 'SHA256',
      secp384r1: 'SHA384',
      secp521r1: 'SHA512',
    }[selectedCurve];
    const sigalg = signatureAlgorithm || `${curveDigest}withECDSA`;
    if (!/^SHA(256|384|512)withECDSA$/i.test(sigalg)) {
      throw new Error('EC --sigalg must be SHA256withECDSA, SHA384withECDSA, or SHA512withECDSA.');
    }
    return {
      algorithm: 'EC',
      keyArgs: ['-groupname', selectedCurve],
      signatureAlgorithm: sigalg,
    };
  }

  throw new Error('Unsupported --algorithm. Choose RSA or EC (ECDSA).');
}

function generateAndroidKeystore({
  outputPath,
  alias,
  password,
  dname,
  algorithm = 'RSA',
  curve,
  keySize = 2048,
  signatureAlgorithm,
  storeType = 'JKS',
  keytool = 'keytool',
}) {
  const target = path.resolve(outputPath);
  const keyOptions = resolveKeyOptions({ algorithm, curve, keySize, signatureAlgorithm });
  const normalizedStoreType = String(storeType).toUpperCase();
  if (!['JKS', 'PKCS12'].includes(normalizedStoreType)) {
    throw new Error('--store-type must be JKS or PKCS12.');
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const result = spawnSync(keytool, [
    '-genkeypair', '-v', '-keystore', target, '-storetype', normalizedStoreType,
    '-alias', alias, '-keyalg', keyOptions.algorithm, ...keyOptions.keyArgs,
    '-sigalg', keyOptions.signatureAlgorithm, '-validity', '10000',
    '-dname', dname, '-storepass', password, '-keypass', password,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error) throw new Error(`Could not run keytool: ${result.error.message}`);
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || 'keytool failed').trim());
  fs.chmodSync(target, 0o600);
  return target;
}

function writeSecretEnvFile(target, keystorePath, alias, password, storeType = 'JKS') {
  const base64 = fs.readFileSync(keystorePath).toString('base64');
  const escaped = (value) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const lines = [
    `ANDROID_RELEASE_KEYSTORE_BASE64=${escaped(base64)}`,
    `ANDROID_RELEASE_STORE_PASSWORD=${escaped(password)}`,
    `ANDROID_RELEASE_KEY_ALIAS=${escaped(alias)}`,
    `ANDROID_RELEASE_KEY_PASSWORD=${escaped(password)}`,
    `ANDROID_RELEASE_STORE_TYPE=${escaped(String(storeType).toUpperCase())}`,
  ];
  fs.writeFileSync(target, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
  return target;
}

function main() {
  const args = parseCliArgs();
  const alias = required(args.alias || process.env.ANDROID_RELEASE_KEY_ALIAS, '--alias / ANDROID_RELEASE_KEY_ALIAS');
  const password = required(process.env.ANDROID_RELEASE_STORE_PASSWORD, 'ANDROID_RELEASE_STORE_PASSWORD');
  const dname = args.dname || process.env.ANDROID_RELEASE_DNAME || 'CN=Android Release,O=AppCenter,C=US';
  const outputPath = path.resolve(args.output || `android-release-${Date.now()}.keystore`);
  const envPath = path.resolve(args['env-file'] || `${outputPath}.env`);
  const algorithm = args.algorithm || args.alg || 'RSA';
  const curve = args.curve;
  const keySize = args['key-size'] || 2048;
  const signatureAlgorithm = args.sigalg || args['signature-algorithm'];
  const extension = path.extname(outputPath).toLowerCase();
  const storeType = args['store-type'] || (['.p12', '.pfx'].includes(extension) ? 'PKCS12' : 'JKS');
  const keyOptions = resolveKeyOptions({ algorithm, curve, keySize, signatureAlgorithm });
  const keystorePath = generateAndroidKeystore({
    outputPath,
    alias,
    password,
    dname,
    algorithm: keyOptions.algorithm,
    curve,
    keySize,
    signatureAlgorithm: keyOptions.signatureAlgorithm,
    storeType,
  });
  writeSecretEnvFile(envPath, keystorePath, alias, password, storeType);
  console.log(`[android-signing] Generated ${keyOptions.algorithm} ${String(storeType).toUpperCase()} keystore: ${keystorePath}`);
  console.log(`[android-signing] Secret values saved with mode 0600: ${envPath}`);
  console.log('[android-signing] Add the env file values to this AppCenter build configuration\'s Build Secrets. Keep the keystore and env file in a secure location.');
}

if (require.main === module) {
  try { main(); } catch (error) {
    console.error('[android-signing] Generation failed:', error.message);
    process.exit(1);
  }
}

module.exports = { generateAndroidKeystore, resolveKeyOptions, writeSecretEnvFile };
