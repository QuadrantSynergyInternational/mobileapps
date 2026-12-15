#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const MARKER = '// APPCENTER_ANDROID_SIGNING_ENFORCEMENT';

function findApplicationGradleFile(androidRoot) {
  const preferred = [
    path.join(androidRoot, 'app', 'build.gradle'),
    path.join(androidRoot, 'app', 'build.gradle.kts'),
  ];
  for (const candidate of preferred) {
    if (fs.existsSync(candidate)) return candidate;
  }

  const candidates = [];
  function walk(directory, depth = 0) {
    if (depth > 5) return;
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || ['build', 'node_modules', 'gradle'].includes(entry.name)) continue;
      const child = path.join(directory, entry.name);
      for (const name of ['build.gradle', 'build.gradle.kts']) {
        const candidate = path.join(child, name);
        if (!fs.existsSync(candidate)) continue;
        const contents = fs.readFileSync(candidate, 'utf8');
        if (/com\.android\.application|com\.android\.tools\.build:gradle/.test(contents)) {
          candidates.push(candidate);
        }
      }
      walk(child, depth + 1);
    }
  }
  walk(androidRoot);
  return candidates[0] || '';
}

function groovySigningScript() {
  return `${MARKER}\n` + [
    "def requiredSigningEnv = { String name ->",
    "    def value = System.getenv(name)",
    "    if (value == null || value.trim().isEmpty()) throw new GradleException('Selected AppCenter Android signing requires ' + name)",
    "    value",
    "}",
    "def signingStoreFile = requiredSigningEnv('ANDROID_RELEASE_STORE_FILE')",
    "def signingStorePassword = requiredSigningEnv('ANDROID_RELEASE_STORE_PASSWORD')",
    "def signingKeyAlias = requiredSigningEnv('ANDROID_RELEASE_KEY_ALIAS')",
    "def signingKeyPassword = requiredSigningEnv('ANDROID_RELEASE_KEY_PASSWORD')",
    "def signingStoreType = requiredSigningEnv('ANDROID_RELEASE_STORE_TYPE')",
    "if (!project.file(signingStoreFile).isFile()) throw new GradleException('Selected AppCenter Android keystore file is missing')",
    "def appCenterAndroid = project.extensions.findByName('android')",
    "if (appCenterAndroid == null) throw new GradleException('Android application plugin must be applied before AppCenter signing enforcement')",
    "def appCenterReleaseSigning = appCenterAndroid.signingConfigs.findByName('release') ?: appCenterAndroid.signingConfigs.create('release')",
    'appCenterReleaseSigning.storeFile = project.file(signingStoreFile)',
    'appCenterReleaseSigning.storePassword = signingStorePassword',
    'appCenterReleaseSigning.keyAlias = signingKeyAlias',
    'appCenterReleaseSigning.keyPassword = signingKeyPassword',
    'appCenterReleaseSigning.storeType = signingStoreType',
    "def appCenterReleaseBuildType = appCenterAndroid.buildTypes.findByName('release') ?: appCenterAndroid.buildTypes.create('release')",
    'appCenterReleaseBuildType.signingConfig = appCenterReleaseSigning',
    '',
  ].join('\n');
}

function syncAndroidSigning({ env = process.env, workspace = env.GITHUB_WORKSPACE || process.cwd() } = {}) {
  if (!env.ANDROID_RELEASE_STORE_FILE) {
    console.log('[android-signing] No Android keystore selected; leaving Gradle signing unchanged.');
    return { signed: false };
  }

  const androidRoot = path.join(workspace, 'input', 'android');
  if (!fs.existsSync(androidRoot)) {
    throw new Error(`Android project not found: ${androidRoot}`);
  }
  const gradleFile = findApplicationGradleFile(androidRoot);
  if (!gradleFile) {
    throw new Error(`Could not find the Android application module Gradle file under ${androidRoot}.`);
  }

  const generatedScript = path.join(workspace, '.appcenter-android-signing.gradle');
  fs.writeFileSync(generatedScript, groovySigningScript(), { encoding: 'utf8', mode: 0o600 });
  const contents = fs.readFileSync(gradleFile, 'utf8');
  if (!contents.includes(MARKER)) {
    const scriptPath = generatedScript.replace(/\\/g, '/').replace(/'/g, "\\'");
    const applyLine = gradleFile.endsWith('.kts')
      ? `\n// APPCENTER_ANDROID_SIGNING_ENFORCEMENT\napply(from = "${scriptPath}")\n`
      : `\n${MARKER}\napply from: '${scriptPath}'\n`;
    fs.appendFileSync(gradleFile, applyLine, 'utf8');
  }
  console.log(`[android-signing] Enforcing selected release signing in ${path.relative(workspace, gradleFile)}.`);
  return { signed: true, gradleFile, generatedScript };
}

if (require.main === module) {
  try {
    syncAndroidSigning();
  } catch (error) {
    console.error('[android-signing] Could not enforce Gradle signing:', error.message);
    process.exit(1);
  }
}

module.exports = { findApplicationGradleFile, groovySigningScript, syncAndroidSigning };
