const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');

const {
  buildSecretsEndpoint,
  exportSecretsToGitHubEnv,
  formatDotEnvValue,
  formatGitHubEnvEntry,
  writeSecretsToDotEnv,
} = require('./pull-secrets');

describe('pull-secrets', () => {
  it('formats multiline values safely with randomized heredoc delimiters', () => {
    const entry = formatGitHubEnvEntry('PRIVATE_CERT', 'line1\nline2');
    const lines = entry.split('\n');
    const firstDelim = lines[0].split('<<')[1];
    assert.ok(firstDelim.startsWith('__APPCENTER_SECRET_'));
    assert.equal(lines[1], 'line1');
    assert.equal(lines[2], 'line2');
    assert.equal(lines[3], firstDelim);
  });

  it('masks values, skips reserved CI keys, and writes valid entries to GITHUB_ENV', () => {
    const tmpEnv = path.join(os.tmpdir(), `gh-env-${Date.now()}.txt`);
    const logged = [];
    const origLog = console.log;
    console.log = (...args) => logged.push(args.join(' '));

    try {
      const count = exportSecretsToGitHubEnv(
        {
          API_KEY: 'super-secret-value',
          MULTILINE_TOKEN: 'part-one\npart-two',
          GITHUB_ENV: 'should-be-ignored',
          APPCENTER_SECRET: 'should-be-ignored',
          'INVALID-KEY': 'should-be-ignored',
        },
        tmpEnv
      );

      assert.equal(count, 2);
      const envContent = fs.readFileSync(tmpEnv, 'utf8');
      assert.ok(envContent.includes('API_KEY<<'));
      assert.ok(envContent.includes('super-secret-value'));
      assert.ok(envContent.includes('MULTILINE_TOKEN<<'));
      assert.ok(envContent.includes('part-one\npart-two'));
      assert.ok(!envContent.includes('GITHUB_ENV<<'));
      assert.ok(!envContent.includes('APPCENTER_SECRET<<'));
      assert.ok(!envContent.includes('INVALID-KEY<<'));

      assert.ok(logged.includes('::add-mask::super-secret-value'));
      assert.ok(logged.includes('::add-mask::part-one%0Apart-two'));
      assert.ok(logged.includes('::add-mask::part-one'));
      assert.ok(logged.includes('::add-mask::part-two'));
    } finally {
      console.log = origLog;
      fs.rmSync(tmpEnv, { force: true });
    }
  });

  it('merges secrets into .env while preserving unrelated existing keys and escaping special values', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pull-secrets-dotenv-'));
    const dotEnvPath = path.join(tmpDir, '.env');
    fs.writeFileSync(
      dotEnvPath,
      '# committed defaults\nAPP_NAME=SampleApp\nAPI_KEY=placeholder\n',
      'utf8'
    );

    try {
      assert.equal(formatDotEnvValue('simple_123'), 'simple_123');
      assert.equal(formatDotEnvValue('has space'), '"has space"');
      assert.equal(formatDotEnvValue('a\nb'), '"a\\nb"');

      const count = writeSecretsToDotEnv(
        {
          API_KEY: 'real-secret',
          QUOTED_SECRET: 'hello "world"\nline2',
          GITHUB_ENV: 'blocked',
        },
        dotEnvPath
      );

      assert.equal(count, 2);
      const content = fs.readFileSync(dotEnvPath, 'utf8');
      assert.equal(
        content,
        '# committed defaults\nAPP_NAME=SampleApp\nAPI_KEY=real-secret\nQUOTED_SECRET="hello \\"world\\"\\nline2"\n'
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('includes buildParamId and uniqueId query parameters when provided', () => {
    assert.equal(
      buildSecretsEndpoint('appcenter.example.com', 'my-app', {
        buildParamId: 42,
        uniqueId: '1700-abc',
      }),
      'https://appcenter.example.com/projects/my-app/secrets?buildParamId=42&uniqueId=1700-abc'
    );
    assert.equal(
      buildSecretsEndpoint('appcenter.example.com', 'my-app', {}),
      'https://appcenter.example.com/projects/my-app/secrets'
    );
  });
});
