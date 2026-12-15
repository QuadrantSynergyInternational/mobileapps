#!/usr/bin/env node
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { maskValue, setOutput } = require('./ci-helper');

function decodeKeystore(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('ANDROID_RELEASE_KEYSTORE_BASE64 is required for signed Android builds.');
  }
  const encoded = value.replace(/\s+/g, '');
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new Error('ANDROID_RELEASE_KEYSTORE_BASE64 must be valid base64.');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.toString('base64') !== encoded) {
    throw new Error('ANDROID_RELEASE_KEYSTORE_BASE64 does not contain a valid keystore payload.');
  }
  return bytes;
}

function detectStoreType(bytes) {
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from([0xfe, 0xed, 0xfe, 0xed]))) {
    return 'JKS';
  }
  if (bytes[0] === 0x30) return 'PKCS12';
  throw new Error('The selected Android signing file is not a recognized JKS or PKCS12 keystore.');
}

function writeGithubEnv(values, envPath = process.env.GITHUB_ENV) {
  if (!envPath) return;
  let output = '';
  for (const [key, value] of Object.entries(values)) {
    const delimiter = `__APPCENTER_${crypto.randomBytes(12).toString('hex')}__`;
    output += `${key}<<${delimiter}\n${value}\n${delimiter}\n`;
  }
  fs.appendFileSync(envPath, output, 'utf8');
}

function prepareAndroidSigning(env = process.env) {
  const base64 = env.ANDROID_RELEASE_KEYSTORE_BASE64;
  if (!base64) {
    console.log('[android-signing] No keystore selected for this build configuration.');
    return { signed: false };
  }

  const storePassword = env.ANDROID_RELEASE_STORE_PASSWORD;
  const keyAlias = env.ANDROID_RELEASE_KEY_ALIAS;
  const keyPassword = env.ANDROID_RELEASE_KEY_PASSWORD || storePassword;
  if (!storePassword || !keyAlias || !keyPassword) {
    throw new Error('Signed builds require ANDROID_RELEASE_STORE_PASSWORD, ANDROID_RELEASE_KEY_ALIAS, and ANDROID_RELEASE_KEY_PASSWORD (or the store password).');
  }

  const requestedFileName = env.ANDROID_RELEASE_STORE_FILE_NAME || 'release.keystore';
  const fileName = path.basename(requestedFileName);
  if (fileName !== requestedFileName || !/\.(p12|pfx|jks|keystore)$/i.test(fileName)) {
    throw new Error('ANDROID_RELEASE_STORE_FILE_NAME must be a keystore file name.');
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appcenter-android-signing-'));
  const storeFile = path.join(directory, fileName);
  const bytes = decodeKeystore(base64);
  const storeType = detectStoreType(bytes);
  fs.writeFileSync(storeFile, bytes, { mode: 0o600 });
  maskValue(storePassword);
  maskValue(keyPassword);
  maskValue(keyAlias);

  writeGithubEnv({
    ANDROID_RELEASE_STORE_FILE: storeFile,
    ANDROID_RELEASE_STORE_PASSWORD: storePassword,
    ANDROID_RELEASE_KEY_ALIAS: keyAlias,
    ANDROID_RELEASE_KEY_PASSWORD: keyPassword,
    ANDROID_RELEASE_STORE_TYPE: storeType,
  });
  setOutput('android_signing_enabled', 'true');
  console.log('[android-signing] Selected Android keystore is ready for Gradle signing.');
  return { signed: true, storeFile };
}

if (require.main === module) {
  try {
    prepareAndroidSigning();
  } catch (error) {
    console.error('[android-signing] Failed to prepare signing:', error.message);
    process.exit(1);
  }
}

module.exports = { decodeKeystore, detectStoreType, prepareAndroidSigning, writeGithubEnv };
