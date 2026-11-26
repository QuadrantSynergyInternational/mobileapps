#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { parseCliArgs, loadParams, setOutput } = require('./ci-helper');

const VALID_SIGNING_IDENTITIES = new Set([
  'Apple Distribution',
  'iPhone Distribution',
  'Apple Development',
  'iPhone Developer',
]);

function decodeXmlEntities(str) {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Parse a standard Apple XML plist string into JS values (dict, array, string, bool, int, real, data, date).
 */
function parsePlistXml(xml) {
  const plistMatch = xml.match(/<plist\b[^>]*>([\s\S]*?)<\/plist>/i);
  const body = plistMatch ? plistMatch[1] : xml;

  const tokenRegex = /<(\/?)([A-Za-z0-9_:-]+)(?:\s+[^>]*)?\s*(\/?)>/g;
  const root = { type: 'root', children: [] };
  const stack = [root];
  let lastIndex = 0;
  let match;

  while ((match = tokenRegex.exec(body)) !== null) {
    const [fullMatch, isClose, rawTag, selfClose] = match;
    const tag = rawTag.toLowerCase();
    const textBetween = body.slice(lastIndex, match.index);
    lastIndex = match.index + fullMatch.length;

    const top = stack[stack.length - 1];
    if (textBetween && top && top.type !== 'root') {
      top.text = (top.text || '') + textBetween;
    }

    if (isClose) {
      if (stack.length > 1) {
        stack.pop();
      }
      continue;
    }

    const node = { tag, text: '', children: [] };
    top.children.push(node);
    if (!selfClose) {
      stack.push(node);
    }
  }

  function convertNode(node) {
    if (!node) return null;
    switch (node.tag) {
      case 'dict': {
        const obj = {};
        let currentKey = null;
        for (const child of node.children) {
          if (child.tag === 'key') {
            currentKey = decodeXmlEntities(child.text.trim());
          } else if (currentKey !== null) {
            obj[currentKey] = convertNode(child);
            currentKey = null;
          }
        }
        return obj;
      }
      case 'array':
        return node.children.map(convertNode);
      case 'string':
      case 'date':
        return decodeXmlEntities(node.text);
      case 'data':
        return node.text.replace(/\s+/g, '');
      case 'integer':
        return parseInt(node.text.trim(), 10);
      case 'real':
        return parseFloat(node.text.trim());
      case 'true':
        return true;
      case 'false':
        return false;
      default:
        return decodeXmlEntities(node.text.trim());
    }
  }

  return root.children.length > 0 ? convertNode(root.children[0]) : {};
}

function readProvisioningPlistXml(mobileprovisionPath) {
  if (process.platform === 'darwin') {
    try {
      return execFileSync('security', ['cms', '-D', '-i', mobileprovisionPath], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      // Fall through to raw XML extraction when security CLI fails
    }
  }

  const raw = fs.readFileSync(mobileprovisionPath);
  const start = raw.indexOf('<?xml');
  const plistStart = start !== -1 ? start : raw.indexOf('<plist');
  const end = raw.indexOf('</plist>');
  if (plistStart === -1 || end === -1) {
    throw new Error(`Unable to extract XML plist from ${mobileprovisionPath}`);
  }
  return raw.slice(plistStart, end + '</plist>'.length).toString('utf8');
}

function extractCertCommonName(certBase64) {
  if (!certBase64) return '';
  try {
    const der = Buffer.from(certBase64, 'base64');
    const subjectOut = execFileSync(
      'openssl',
      ['x509', '-inform', 'DER', '-noout', '-subject', '-nameopt', 'RFC2253'],
      {
        input: der,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    const cnMatch = subjectOut.match(/(?:^|,)\s*CN=([^,\n]+)/);
    if (!cnMatch) return '';
    return cnMatch[1].replace(/\\([,+"\\<>;])/g, '$1').trim();
  } catch {
    return '';
  }
}

function inferSigningIdentity(certCn, entitlements = {}) {
  if (certCn) {
    const prefix = certCn.split(':')[0].trim();
    if (VALID_SIGNING_IDENTITIES.has(prefix)) {
      return prefix;
    }
  }
  if (entitlements && entitlements['get-task-allow'] === true) {
    return 'Apple Development';
  }
  return 'iPhone Distribution';
}

function extractMobileProvisionMetadata(mobileprovisionPath) {
  const xml = readProvisioningPlistXml(mobileprovisionPath);
  const plist = parsePlistXml(xml);

  const entitlements = plist.Entitlements && typeof plist.Entitlements === 'object' ? plist.Entitlements : {};
  const teamIdentifiers = Array.isArray(plist.TeamIdentifier) ? plist.TeamIdentifier : [];
  const appIdPrefixes = Array.isArray(plist.ApplicationIdentifierPrefix) ? plist.ApplicationIdentifierPrefix : [];

  const teamId = String(teamIdentifiers[0] || entitlements['com.apple.developer.team-identifier'] || '').trim();
  const appIdPrefix = String(appIdPrefixes[0] || teamId || '').trim();
  const fullAppId = String(entitlements['application-identifier'] || '').trim();

  let bundleIdPattern = '';
  if (fullAppId && appIdPrefix && fullAppId.startsWith(`${appIdPrefix}.`)) {
    bundleIdPattern = fullAppId.slice(appIdPrefix.length + 1);
  } else if (fullAppId) {
    const dotIdx = fullAppId.indexOf('.');
    bundleIdPattern = dotIdx !== -1 ? fullAppId.slice(dotIdx + 1) : fullAppId;
  }

  const certs = Array.isArray(plist.DeveloperCertificates) ? plist.DeveloperCertificates : [];
  const certCn = certs.length > 0 ? extractCertCommonName(certs[0]) : '';
  const signingIdentity = inferSigningIdentity(certCn, entitlements);

  return {
    name: String(plist.Name || '').trim(),
    uuid: String(plist.UUID || '').trim(),
    teamId,
    bundleIdPattern,
    certCn,
    signingIdentity,
  };
}

function isWildcardBundleId(pattern) {
  return Boolean(pattern && String(pattern).includes('*'));
}

function bundleIdMatches(bundleId, pattern) {
  if (!bundleId || !pattern) return true;
  if (pattern === '*') return true;
  if (pattern.endsWith('.*')) {
    const prefix = pattern.slice(0, -1);
    return bundleId.startsWith(prefix);
  }
  if (pattern.includes('*')) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`).test(bundleId);
  }
  return bundleId === pattern;
}

function resolveInputSubpath(baseDir, rawPath) {
  if (!rawPath) return '';
  if (path.isAbsolute(rawPath)) return rawPath;
  const normalized = rawPath.replace(/^\.?\//, '');
  if (normalized.startsWith('input/')) {
    return path.join(baseDir, normalized);
  }
  return path.join(baseDir, 'input', normalized);
}

function findXcodeprojPath(baseDir, params, args) {
  const explicit = args['project-path'] || params.projectpath;
  if (explicit) {
    const resolved = resolveInputSubpath(baseDir, explicit);
    if (fs.existsSync(resolved)) return resolved;
  }

  const workspace = args['workspace-path'] || params.projectworkspace;
  if (workspace) {
    const resolvedWs = resolveInputSubpath(baseDir, workspace);
    const candidate = resolvedWs.replace(/\.xcworkspace$/i, '.xcodeproj');
    if (fs.existsSync(candidate)) return candidate;
  }

  const iosDir = path.join(baseDir, 'input', 'ios');
  if (fs.existsSync(iosDir)) {
    const entries = fs.readdirSync(iosDir);
    const proj = entries.find((e) => e.endsWith('.xcodeproj') && e !== 'Pods.xcodeproj');
    if (proj) return path.join(iosDir, proj);
  }

  return '';
}

const RUBY_PATCH_SCRIPT = `
require 'json'
require 'rexml/document'
require 'xcodeproj'

payload = JSON.parse(STDIN.read)
xcodeproj_path = payload.fetch('xcodeprojPath')
profile_name = payload.fetch('profileName')
profile_uuid = payload.fetch('profileUuid')
team_id = payload.fetch('teamId')
signing_identity = payload.fetch('signingIdentity')
bundle_id_pattern = payload.fetch('bundleIdPattern').to_s
scheme = payload.fetch('scheme').to_s
configuration = payload.fetch('configuration').to_s
dry_run = payload.fetch('dryRun', false)

def bundle_id_matches?(bundle_id, pattern)
  return true if bundle_id.empty? || pattern.empty? || pattern == '*'
  if pattern.end_with?('.*')
    return bundle_id.start_with?(pattern[0...-1])
  end
  if pattern.include?('*')
    regex = Regexp.new('^' + Regexp.escape(pattern).gsub('\\\\*', '.*') + '$')
    return regex.match?(bundle_id)
  end
  bundle_id == pattern
end

def parse_xcconfig(file_path, visited = {})
  vars = {}
  return vars if file_path.nil? || !File.file?(file_path)
  real = File.realpath(file_path)
  return vars if visited[real]
  visited[real] = true

  File.readlines(real, chomp: true).each do |raw_line|
    line = raw_line.sub(%r{//.*$}, '').strip
    next if line.empty?
    if line =~ /^#include\\??\\s+"([^"]+)"/
      inc_path = File.expand_path($1, File.dirname(real))
      vars.merge!(parse_xcconfig(inc_path, visited))
      next
    end
    if line =~ /^([A-Za-z0-9_]+)(?:\\[[^\\]]*\\])?\\s*=\\s*(.*)$/
      vars[$1] = $2.strip
    end
  end
  vars
end

def resolve_config_ref(proj_dir, ref)
  return nil if ref.nil?
  begin
    p = ref.real_path.to_s
    return p if File.file?(p)
  rescue StandardError
    nil
  end
  rel = ref.path.to_s
  return nil if rel.empty?
  candidate = File.expand_path(rel, proj_dir)
  File.file?(candidate) ? candidate : nil
end

def resolve_bundle_id(proj, proj_dir, target, cfg)
  proj_cfg = proj.build_configurations.find { |c| c.name == cfg.name }
  vars = {}
  if proj_cfg && proj_cfg.base_configuration_reference
    vars.merge!(parse_xcconfig(resolve_config_ref(proj_dir, proj_cfg.base_configuration_reference)))
  end
  if cfg.base_configuration_reference
    vars.merge!(parse_xcconfig(resolve_config_ref(proj_dir, cfg.base_configuration_reference)))
  end

  raw = cfg.build_settings['PRODUCT_BUNDLE_IDENTIFIER'] ||
        (proj_cfg && proj_cfg.build_settings['PRODUCT_BUNDLE_IDENTIFIER']) ||
        vars['PRODUCT_BUNDLE_IDENTIFIER']
  return '' if raw.nil?

  val = raw.to_s.strip
  vars['TARGET_NAME'] = target.name.to_s
  vars['PRODUCT_NAME'] = (cfg.build_settings['PRODUCT_NAME'] || target.name).to_s

  5.times do
    replaced = val.gsub(/\\$(?:\\(([A-Za-z0-9_]+)\\)|\\{([A-Za-z0-9_]+)\\})/) do |m|
      key = $1 || $2
      vars.key?(key) ? vars[key] : m
    end
    break if replaced == val
    val = replaced
  end
  val
end

def scheme_target_identifiers(xcodeproj_path, scheme)
  return [[], []] if scheme.empty?
  patterns = [
    File.join(xcodeproj_path, 'xcshareddata', 'xcschemes', "#{scheme}.xcscheme"),
    File.join(xcodeproj_path, 'xcuserdata', '*', 'xcschemes', "#{scheme}.xcscheme"),
  ]
  scheme_file = patterns.flat_map { |p| Dir.glob(p) }.first
  return [[], []] if scheme_file.nil? || !File.file?(scheme_file)

  doc = REXML::Document.new(File.read(scheme_file))
  uuids = []
  names = []
  doc.elements.each('//BuildActionEntry/BuildableReference') do |el|
    uuids << el.attributes['BlueprintIdentifier'].to_s unless el.attributes['BlueprintIdentifier'].to_s.empty?
    names << el.attributes['BlueprintName'].to_s unless el.attributes['BlueprintName'].to_s.empty?
  end
  [uuids.uniq, names.uniq]
rescue StandardError
  [[], []]
end

proj = Xcodeproj::Project.open(xcodeproj_path)
proj_dir = File.dirname(xcodeproj_path)

app_targets = proj.targets.select do |t|
  t.respond_to?(:product_type) && t.product_type == 'com.apple.product-type.application'
end

scheme_uuids, scheme_names = scheme_target_identifiers(xcodeproj_path, scheme)
if !scheme_uuids.empty? || !scheme_names.empty?
  matched = app_targets.select { |t| scheme_uuids.include?(t.uuid) || scheme_names.include?(t.name) }
  app_targets = matched unless matched.empty?
end

if app_targets.empty?
  puts JSON.generate({ changed: false, matchedTargets: [], updatedTargets: [], skipped: [], reason: 'no_application_targets' })
  exit 0
end

changed = false
matched_targets = []
updated_targets = []
skipped = []

app_targets.each do |target|
  configs = target.build_configurations
  if !configuration.empty? && configs.any? { |c| c.name == configuration }
    configs = configs.select { |c| c.name == configuration }
  end

  configs.each do |cfg|
    resolved_bundle_id = resolve_bundle_id(proj, proj_dir, target, cfg)
    if !resolved_bundle_id.empty? && !resolved_bundle_id.include?('$') && !bundle_id_pattern.empty? && !bundle_id_pattern.include?('*')
      unless bundle_id_matches?(resolved_bundle_id, bundle_id_pattern)
        skipped << "#{target.name}:#{cfg.name} (bundleId=#{resolved_bundle_id} != #{bundle_id_pattern})"
        next
      end
    end

    matched_targets << "#{target.name}:#{cfg.name}"
    next if dry_run

    bs = cfg.build_settings
    cfg_changed = false

    desired = {
      'CODE_SIGN_STYLE' => 'Manual',
      'CODE_SIGN_IDENTITY' => signing_identity,
      'CODE_SIGN_IDENTITY[sdk=iphoneos*]' => signing_identity,
      'DEVELOPMENT_TEAM[sdk=iphoneos*]' => team_id,
      'PROVISIONING_PROFILE_SPECIFIER[sdk=iphoneos*]' => profile_name,
    }

    if !bs['DEVELOPMENT_TEAM'].to_s.empty?
      desired['DEVELOPMENT_TEAM'] = team_id
    end
    if !bs['PROVISIONING_PROFILE_SPECIFIER'].to_s.empty?
      desired['PROVISIONING_PROFILE_SPECIFIER'] = profile_name
    end
    if !profile_uuid.empty?
      desired['PROVISIONING_PROFILE'] = profile_uuid if !bs['PROVISIONING_PROFILE'].to_s.empty?
      desired['PROVISIONING_PROFILE[sdk=iphoneos*]'] = profile_uuid if !bs['PROVISIONING_PROFILE[sdk=iphoneos*]'].to_s.empty?
    end

    desired.each do |k, v|
      next if v.to_s.empty?
      if bs[k] != v
        bs[k] = v
        cfg_changed = true
      end
    end

    target_attrs = proj.root_object.attributes['TargetAttributes']
    if target_attrs && target_attrs[target.uuid].is_a?(Hash) && target_attrs[target.uuid]['ProvisioningStyle'] != 'Manual'
      target_attrs[target.uuid]['ProvisioningStyle'] = 'Manual'
      cfg_changed = true
    end

    if cfg_changed
      changed = true
      updated_targets << "#{target.name}:#{cfg.name}"
    end
  end
end

proj.save if changed && !dry_run
puts JSON.generate({ changed: changed, matchedTargets: matched_targets, updatedTargets: updated_targets, skipped: skipped })
`;

function syncXcodeSigning(payload) {
  const out = execFileSync('ruby', ['-e', RUBY_PATCH_SCRIPT], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return JSON.parse(out.trim() || '{}');
}

function enforceXcodeSigning({ xcodeprojPath, meta, scheme = '', configuration = '', dryRun = false }) {
  const result = syncXcodeSigning({
    xcodeprojPath,
    profileName: meta.name,
    profileUuid: meta.uuid,
    teamId: meta.teamId,
    signingIdentity: meta.signingIdentity,
    bundleIdPattern: meta.bundleIdPattern,
    scheme,
    configuration,
    dryRun,
  });

  const matched = Array.isArray(result.matchedTargets) ? result.matchedTargets : [];
  const skipped = Array.isArray(result.skipped) ? result.skipped : [];

  if (!isWildcardBundleId(meta.bundleIdPattern) && skipped.length > 0 && matched.length === 0) {
    throw new Error(
      `Bundle ID mismatch with provisioning profile "${meta.name}" (expected "${meta.bundleIdPattern}"): ${skipped.join(', ')}`
    );
  }

  return result;
}

function main() {
  const args = parseCliArgs();
  const params = loadParams();
  const baseDir = process.cwd();

  const projectId = args['project-id'] || params.projectid || params.project_id || '';
  const provisionFile =
    args['provision-file'] ||
    (params.provisionfile && params.provisionfile !== '' ? params.provisionfile : params.branch) ||
    '';

  const mobileprovisionPath =
    args['mobileprovision-path'] ||
    (projectId && provisionFile
      ? path.join(baseDir, 'provision', projectId, `${provisionFile}.mobileprovision`)
      : '');

  if (!mobileprovisionPath || !fs.existsSync(mobileprovisionPath)) {
    console.warn(
      `[sync-ios-signing] Provisioning profile not found (${mobileprovisionPath || 'missing path'}). Skipping Xcode signing sync.`
    );
    return;
  }

  const meta = extractMobileProvisionMetadata(mobileprovisionPath);
  if (!meta.name || !meta.teamId) {
    console.warn('[sync-ios-signing] Provisioning profile missing Name or TeamIdentifier. Skipping Xcode signing sync.');
    return;
  }

  console.log(
    `[sync-ios-signing] Profile="${meta.name}" UUID="${meta.uuid}" Team="${meta.teamId}" BundleID="${meta.bundleIdPattern}" Identity="${meta.signingIdentity}"`
  );

  if (params.teamid && params.teamid !== meta.teamId) {
    console.warn(
      `[sync-ios-signing] Warning: params.teamid ("${params.teamid}") differs from provisioning profile TeamIdentifier ("${meta.teamId}"). Using "${meta.teamId}".`
    );
  }

  setOutput('profile_name', meta.name);
  setOutput('profile_uuid', meta.uuid);
  setOutput('team_id', meta.teamId);
  setOutput('code_signing_identity', meta.signingIdentity);

  const xcodeprojPath = findXcodeprojPath(baseDir, params, args);
  if (!xcodeprojPath) {
    console.warn('[sync-ios-signing] No .xcodeproj found to patch. Outputs exported only.');
    return;
  }

  const result = enforceXcodeSigning({
    xcodeprojPath,
    meta,
    scheme: args.scheme || params.scheme || '',
    configuration: args.configuration || params.configuration || '',
    dryRun: false,
  });

  if (Array.isArray(result.skipped) && result.skipped.length > 0) {
    console.log(`[sync-ios-signing] Skipped non-matching targets: ${result.skipped.join(', ')}`);
  }

  if (result.changed) {
    console.log(`[sync-ios-signing] Updated signing settings for: ${result.updatedTargets.join(', ')}`);
  } else {
    console.log('[sync-ios-signing] Xcode project signing settings already match provisioning profile.');
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error('[sync-ios-signing] Error:', err.message);
    process.exit(1);
  }
}

module.exports = {
  parsePlistXml,
  readProvisioningPlistXml,
  extractCertCommonName,
  inferSigningIdentity,
  extractMobileProvisionMetadata,
  isWildcardBundleId,
  bundleIdMatches,
  findXcodeprojPath,
  syncXcodeSigning,
  enforceXcodeSigning,
};
