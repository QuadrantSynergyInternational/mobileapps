#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { parseCliArgs, loadParams } = require('./ci-helper');
const {
  readProvisioningPlistXml,
  parsePlistXml,
  extractMobileProvisionMetadata,
  isWildcardBundleId,
  bundleIdMatches,
  findXcodeprojPath,
  enforceXcodeSigning,
} = require('./sync-ios-signing');

function getCertCn(x509) {
  const match = String(x509.subject || '').match(/(?:^|\n)CN=([^\n]+)/);
  return match ? match[1].trim() : String(x509.subject || '').replace(/\n/g, ', ');
}

function pemCertsToX509(pemText) {
  const blocks = pemText.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || [];
  return blocks.map((block) => new crypto.X509Certificate(block));
}

function extractP12CertsDarwin(p12Path, p12Pass) {
  const keychainName = `validate-p12-${process.pid}.keychain`;
  try {
    try {
      execFileSync('security', ['delete-keychain', keychainName], { stdio: 'ignore' });
    } catch {
      // Ignore if doesn't exist
    }

    execFileSync('security', ['create-keychain', '-p', '', keychainName], { stdio: 'ignore' });
    execFileSync('security', ['unlock-keychain', '-p', '', keychainName], { stdio: 'ignore' });

    execFileSync(
      'security',
      [
        'import',
        p12Path,
        '-k',
        keychainName,
        '-P',
        p12Pass,
        '-T',
        '/usr/bin/codesign',
        '-T',
        '/usr/bin/security',
        '-T',
        '/usr/bin/productbuild',
        '-T',
        '/usr/bin/productsign',
      ],
      { stdio: 'pipe' }
    );

    const identitiesOut = execFileSync(
      'security',
      ['find-identity', '-p', 'codesigning', keychainName],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    if (/\b0 valid identities found\b/i.test(identitiesOut)) {
      throw new Error('P12 does not contain a valid code-signing identity (missing private key).');
    }

    const pemOut = execFileSync(
      'security',
      ['find-certificate', '-a', '-p', keychainName],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    return pemCertsToX509(pemOut);
  } finally {
    try {
      execFileSync('security', ['delete-keychain', keychainName], { stdio: 'ignore' });
    } catch {
      // Ignore cleanup error
    }
  }
}

function extractP12CertsOpenssl(p12Path, p12Pass) {
  const baseArgs = ['pkcs12', '-in', p12Path, '-nokeys', '-clcerts', '-passin', `pass:${p12Pass}`];
  try {
    const pemOut = execFileSync('openssl', baseArgs, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return pemCertsToX509(pemOut);
  } catch (err) {
    const stderr = err.stderr ? String(err.stderr) : '';
    if (/unsupported|legacy/i.test(stderr)) {
      const pemOut = execFileSync('openssl', [...baseArgs, '-legacy'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return pemCertsToX509(pemOut);
    }
    throw err;
  }
}

function extractP12Certs(p12Path, p12Pass) {
  if (process.platform === 'darwin') {
    return extractP12CertsDarwin(p12Path, p12Pass);
  }
  return extractP12CertsOpenssl(p12Path, p12Pass);
}

function validateProvisionAndP12({
  p12Path,
  mobileprovisionPath,
  p12Pass = '',
  expectedTeamId = '',
  expectedBundleId = '',
  now = new Date(),
}) {
  if (!fs.existsSync(p12Path)) {
    throw new Error(`P12 file not found at: ${p12Path}`);
  }
  if (!fs.existsSync(mobileprovisionPath)) {
    throw new Error(`Provisioning profile not found at: ${mobileprovisionPath}`);
  }

  const xml = readProvisioningPlistXml(mobileprovisionPath);
  const plist = parsePlistXml(xml);
  const meta = extractMobileProvisionMetadata(mobileprovisionPath);

  const profileName = meta.name || '(unnamed)';
  const profileUuid = meta.uuid;
  const profileTeamId = meta.teamId;

  if (plist.ExpirationDate) {
    const expMs = Date.parse(plist.ExpirationDate);
    if (!Number.isNaN(expMs) && expMs <= now.getTime()) {
      throw new Error(`Provisioning profile "${profileName}" (${profileUuid}) expired on ${plist.ExpirationDate}.`);
    }
  }

  if (
    expectedBundleId &&
    meta.bundleIdPattern &&
    !isWildcardBundleId(meta.bundleIdPattern) &&
    !bundleIdMatches(expectedBundleId, meta.bundleIdPattern)
  ) {
    throw new Error(
      `Configured bundle ID "${expectedBundleId}" does not match provisioning profile "${profileName}" (expected "${meta.bundleIdPattern}").`
    );
  }

  const rawProfileCerts = Array.isArray(plist.DeveloperCertificates) ? plist.DeveloperCertificates : [];
  if (rawProfileCerts.length === 0) {
    throw new Error(`Provisioning profile "${profileName}" contains no DeveloperCertificates.`);
  }

  const profileCerts = rawProfileCerts.map((b64) => new crypto.X509Certificate(Buffer.from(b64, 'base64')));
  const profileByFingerprint = new Map(profileCerts.map((cert) => [cert.fingerprint256, cert]));

  let p12Certs;
  try {
    p12Certs = extractP12Certs(p12Path, p12Pass);
  } catch (err) {
    throw new Error(`Failed to import/validate P12 certificate (${err.message || 'invalid file or password'}).`);
  }

  if (!p12Certs || p12Certs.length === 0) {
    throw new Error(`No certificates found inside P12 file: ${p12Path}`);
  }

  const matchedCert = p12Certs.find((cert) => profileByFingerprint.has(cert.fingerprint256));
  if (!matchedCert) {
    const p12Summary = p12Certs
      .map((c) => `  - CN="${getCertCn(c)}" serial=${c.serialNumber} sha256=${c.fingerprint256}`)
      .join('\n');
    const profileSummary = profileCerts
      .map((c) => `  - CN="${getCertCn(c)}" serial=${c.serialNumber} sha256=${c.fingerprint256}`)
      .join('\n');
    throw new Error(
      `P12 certificate does not match provisioning profile "${profileName}" (Team=${profileTeamId}, UUID=${profileUuid}).\n` +
        `P12 certificates:\n${p12Summary}\n` +
        `Profile DeveloperCertificates:\n${profileSummary}`
    );
  }

  const certExpMs = Date.parse(matchedCert.validTo);
  if (!Number.isNaN(certExpMs) && certExpMs <= now.getTime()) {
    throw new Error(`Matched signing certificate "${getCertCn(matchedCert)}" expired on ${matchedCert.validTo}.`);
  }

  const warnings = [];
  if (expectedTeamId && profileTeamId && expectedTeamId !== profileTeamId) {
    warnings.push(
      `Configured teamid ("${expectedTeamId}") differs from provisioning profile TeamIdentifier ("${profileTeamId}").`
    );
  }

  return {
    meta,
    profileName,
    profileUuid,
    profileTeamId,
    bundleIdPattern: meta.bundleIdPattern,
    certCn: getCertCn(matchedCert),
    certSerial: matchedCert.serialNumber,
    certFingerprint256: matchedCert.fingerprint256,
    certValidTo: matchedCert.validTo,
    profileExpirationDate: plist.ExpirationDate || '',
    warnings,
  };
}

function hasAfterInstallHook(params) {
  if (typeof params.custom_script_after_install === 'string' && params.custom_script_after_install.trim().length > 0) {
    return true;
  }
  let raw = params.custom_scripts;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return false;
    }
  }
  if (Array.isArray(raw)) {
    return raw.some((s) => s && s.hook === 'after_install' && typeof s.script === 'string' && s.script.trim().length > 0);
  }
  if (raw && typeof raw === 'object') {
    const val = raw.after_install;
    if (typeof val === 'string') return val.trim().length > 0;
    if (Array.isArray(val)) return val.length > 0;
  }
  return false;
}

function main() {
  const args = parseCliArgs();
  const params = loadParams();

  const projectId = args['project-id'] || params.projectid || params.project_id;
  const provisionFile =
    args['provision-file'] ||
    (params.provisionfile && params.provisionfile !== '' ? params.provisionfile : params.branch);
  const p12Pass =
    args['p12-pass'] ||
    params.p12pass ||
    (params._provision && params._provision.password) ||
    '';

  const p12Path =
    args['p12-path'] ||
    (projectId && provisionFile ? path.join(process.cwd(), 'provision', projectId, `${provisionFile}.p12`) : '');
  const mobileprovisionPath =
    args['mobileprovision-path'] ||
    (projectId && provisionFile
      ? path.join(process.cwd(), 'provision', projectId, `${provisionFile}.mobileprovision`)
      : '');

  if (!p12Path || !mobileprovisionPath) {
    console.error('[validate-p12] Missing project ID or provision file name.');
    process.exit(1);
  }

  console.log('[validate-p12] Validating P12 certificate and provisioning profile match...');
  const result = validateProvisionAndP12({
    p12Path,
    mobileprovisionPath,
    p12Pass,
    expectedTeamId: params.teamid || '',
    expectedBundleId: args['bundle-id'] || params.bundleid || params.bundle_id || '',
  });

  for (const warning of result.warnings) {
    console.warn(`[validate-p12] Warning: ${warning}`);
  }

  if (isWildcardBundleId(result.bundleIdPattern)) {
    console.log(
      `[validate-p12] Wildcard provisioning profile ("${result.bundleIdPattern}") detected; skipping bundle ID enforcement.`
    );
  } else {
    const xcodeprojPath = findXcodeprojPath(process.cwd(), params, args);
    if (xcodeprojPath) {
      try {
        const check = enforceXcodeSigning({
          xcodeprojPath,
          meta: result.meta,
          scheme: args.scheme || params.scheme || '',
          configuration: args.configuration || params.configuration || '',
          dryRun: true,
        });
        if (Array.isArray(check.matchedTargets) && check.matchedTargets.length > 0) {
          console.log(
            `[validate-p12] Bundle ID check passed for ${check.matchedTargets.join(', ')} against "${result.bundleIdPattern}".`
          );
        }
      } catch (err) {
        if (hasAfterInstallHook(params)) {
          console.warn(`[validate-p12] Warning (deferred until after_install): ${err.message}`);
        } else {
          throw err;
        }
      }
    }
  }

  console.log(
    `[validate-p12] Matched P12 cert "${result.certCn}" (serial=${result.certSerial}) with profile "${result.profileName}" (Team=${result.profileTeamId}, BundleID=${result.bundleIdPattern || '*'}, expires=${result.profileExpirationDate}).`
  );
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`[validate-p12] ${err.message}`);
    process.exit(1);
  }
}

module.exports = {
  getCertCn,
  pemCertsToX509,
  validateProvisionAndP12,
};
