#!/usr/bin/env node
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function runKeytool(keytool, args) {
  const result = spawnSync(keytool, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  if (result.error) {
    throw new Error(`Could not run keytool: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error('keytool rejected the selected keystore, alias, or password. Check the signing details in App Code Signing.');
  }
}

function verifyAndroidSigning(env = process.env, keytool = env.KEYTOOL || 'keytool') {
  const storeFile = env.ANDROID_RELEASE_STORE_FILE;
  if (!storeFile) {
    console.log('[android-signing] No Android keystore selected; verification skipped.');
    return { signed: false };
  }

  const storePassword = env.ANDROID_RELEASE_STORE_PASSWORD;
  const keyAlias = env.ANDROID_RELEASE_KEY_ALIAS;
  const keyPassword = env.ANDROID_RELEASE_KEY_PASSWORD || storePassword;
  const storeType = env.ANDROID_RELEASE_STORE_TYPE;
  if (!storePassword || !keyAlias || !keyPassword || !storeType) {
    throw new Error('Selected Android signing requires the keystore file, store password, key alias, key password, and store type.');
  }
  if (!fs.existsSync(storeFile) || !fs.statSync(storeFile).isFile()) {
    throw new Error('Selected Android keystore file is missing.');
  }

  runKeytool(keytool, [
    '-list',
    '-keystore', storeFile,
    '-storetype', storeType,
    '-storepass', storePassword,
    '-alias', keyAlias,
  ]);

  const requestDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'appcenter-android-signing-check-'));
  const requestPath = path.join(requestDirectory, 'verification.csr');
  try {
    runKeytool(keytool, [
      '-certreq',
      '-keystore', storeFile,
      '-storetype', storeType,
      '-storepass', storePassword,
      '-keypass', keyPassword,
      '-alias', keyAlias,
      '-file', requestPath,
    ]);
  } finally {
    fs.rmSync(requestDirectory, { recursive: true, force: true });
  }

  console.log(`[android-signing] Verified ${storeType} keystore, alias, and private-key credentials.`);
  return { signed: true, storeFile, keyAlias, storeType };
}

if (require.main === module) {
  try {
    verifyAndroidSigning();
  } catch (error) {
    console.error('[android-signing] Signing verification failed:', error.message);
    process.exit(1);
  }
}

module.exports = { runKeytool, verifyAndroidSigning };
