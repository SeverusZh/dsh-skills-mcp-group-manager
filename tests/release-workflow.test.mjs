import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const workflowPath = new URL('../.github/workflows/release.yml', import.meta.url);
const workflow = await readFile(workflowPath, 'utf8');

function extractRunStep(name) {
  const lines = workflow.split('\n');
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.notEqual(start, -1, `step ${name} exists`);
  for (let index = start + 1; index < lines.length; index += 1) {
    const match = lines[index].match(/^(\s*)run:\s*\|\s*$/);
    if (match === null) {
      if (/^\s*- name:/.test(lines[index])) break;
      continue;
    }
    const baseIndent = match[1].length;
    const body = [];
    let cursor = index + 1;
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (line.trim() !== '' && line.match(/^\s*/)[0].length <= baseIndent) break;
      body.push(line);
      cursor += 1;
    }
    const indents = body.filter((line) => line.trim() !== '').map((line) => line.match(/^\s*/)[0].length);
    const contentIndent = Math.min(...indents);
    return body.map((line) => (line.trim() === '' ? '' : line.slice(contentIndent))).join('\n');
  }
  throw new Error(`run block not found for step ${name}`);
}

const verifyScript = extractRunStep('Verify tag matches package version and resolve release channel');
const publishScript = extractRunStep('Publish to npm');
const releaseScript = extractRunStep('Create GitHub Release');

function parseOutputs(text) {
  const outputs = {};
  for (const line of text.split('\n')) {
    const index = line.indexOf('=');
    if (index >= 0) outputs[line.slice(0, index)] = line.slice(index + 1);
  }
  return outputs;
}

const npmStub = `#!/usr/bin/env bash
{ printf "npm"; for arg in "$@"; do printf " %s" "$arg"; done; printf "\\n"; } >> "$CALLS_FILE"
if [ "$1" = "view" ]; then
  case "$NPM_VIEW_MODE" in
    exists)
      printf '"%s"\\n' "$NPM_EXISTS_VERSION"
      exit 0
      ;;
    e404-json-stdout)
      printf '%s\\n' '{"error":{"code":"E404","summary":"Not Found","detail":"Not found - GET https://registry.npmjs.org/pkg - Not found"}}'
      printf '%s\\n' 'npm notice using cache' >&2
      exit 1
      ;;
    e404-json-stderr)
      printf '%s\\n' '{"error":{"code":"E404","summary":"Not Found"}}' >&2
      exit 1
      ;;
    e404-text)
      printf 'npm error code E404\\nnpm error 404 Not Found - GET https://registry.npmjs.org/pkg - Not found\\n' >&2
      exit 1
      ;;
    e401-json-stderr)
      printf '%s\\n' '{"error":{"code":"E401","summary":"Unauthorized"}}' >&2
      exit 1
      ;;
    e403-json-stdout)
      printf '%s\\n' '{"error":{"code":"E403","summary":"Forbidden"}}'
      exit 1
      ;;
    e500-json-stdout)
      printf '%s\\n' '{"error":{"code":"E500","summary":"Internal Server Error"}}'
      printf '%s\\n' 'npm notice using cache' >&2
      exit 1
      ;;
    etimedout-text)
      printf 'npm error code ETIMEDOUT\\nnpm error network request failed\\n' >&2
      exit 1
      ;;
    econnreset-json)
      printf '%s\\n' '{"error":{"code":"ECONNRESET","summary":"socket hang up"}}'
      exit 1
      ;;
    mixed-text)
      printf 'npm error code E404\\nnpm error 500 Internal Server Error\\n' >&2
      exit 1
      ;;
    mixed-json-text)
      printf '%s\\n' '{"error":{"code":"E404","summary":"Not Found"}}'
      printf 'npm error code E500\\n' >&2
      exit 1
      ;;
    invalid-json)
      printf '{"error":'
      exit 1
      ;;
    empty-error)
      exit 1
      ;;
    *)
      exit 2
      ;;
  esac
fi
if [ "$1" = "publish" ]; then exit 0; fi
exit 2
`;

const ghStub = `#!/usr/bin/env bash
{ printf "gh"; for arg in "$@"; do printf " %s" "$arg"; done; printf "\\n"; } >> "$CALLS_FILE"
if [ "$1" = "release" ] && [ "$2" = "view" ]; then
  case "$GH_VIEW_MODE" in
    exists)
      printf '{"isDraft":%s,"isPrerelease":%s}\\n' "$GH_IS_DRAFT" "$GH_IS_PRERELEASE"
      exit 0
      ;;
    missing-404-release)
      printf 'release not found\\n' >&2
      exit 1
      ;;
    missing-404-http)
      printf 'HTTP 404: Not Found\\n' >&2
      exit 1
      ;;
    auth-401)
      printf 'HTTP 401: Bad credentials\\n' >&2
      exit 1
      ;;
    forbidden-403)
      printf 'HTTP 403: Forbidden\\n' >&2
      exit 1
      ;;
    server-500)
      printf 'HTTP 500: Internal Server Error\\n' >&2
      exit 1
      ;;
    timeout)
      printf 'Post "https://api.github.com/graphql": dial tcp 127.0.0.1:443: i/o timeout\\n' >&2
      exit 1
      ;;
    mixed)
      printf 'release not found\\nHTTP 500: Internal Server Error\\n' >&2
      exit 1
      ;;
    invalid-json)
      printf '{"isDraft":'
      exit 0
      ;;
    *)
      exit 2
      ;;
  esac
fi
if [ "$1" = "release" ] && [ "$2" = "create" ]; then exit 0; fi
exit 2
`;

async function runRelease({
  version,
  tag = `v${version}`,
  npm = 'e404-json-stdout',
  gh = 'missing-404-release',
  npmVersion = version,
  ghDraft = false,
  ghPrerelease = false,
}) {
  const root = await mkdtemp(join(tmpdir(), 'msm-release-workflow-'));
  const bin = join(root, 'bin');
  const callsFile = join(root, 'calls.log');
  const outputFile = join(root, 'github-output');
  const tgzName = `dsh-skills-mcp-group-manager-${version}.tgz`;
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'dsh-skills-mcp-group-manager', version }), 'utf8');
  await writeFile(join(root, tgzName), 'tgz', 'utf8');
  await writeFile(outputFile, '', 'utf8');
  await writeFile(callsFile, '', 'utf8');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'npm'), npmStub, 'utf8');
  await writeFile(join(bin, 'gh'), ghStub, 'utf8');
  await chmod(join(bin, 'npm'), 0o755);
  await chmod(join(bin, 'gh'), 0o755);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    CALLS_FILE: callsFile,
    GITHUB_REF_NAME: tag,
    GITHUB_OUTPUT: outputFile,
    NPM_VIEW_MODE: npm,
    NPM_EXISTS_VERSION: npmVersion,
    GH_VIEW_MODE: gh,
    GH_IS_DRAFT: String(ghDraft),
    GH_IS_PRERELEASE: String(ghPrerelease),
  };
  const run = (script, extra = {}) => spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
    cwd: root,
    env: { ...env, ...extra },
    encoding: 'utf8',
  });
  const verify = run(verifyScript);
  const outputs = parseOutputs(await readFile(outputFile, 'utf8'));
  let publish;
  let release;
  if (verify.status === 0) {
    publish = run(publishScript, { NPM_TAG: outputs.npm_tag ?? '' });
    if (publish.status === 0) release = run(releaseScript, { PRERELEASE: outputs.prerelease ?? '' });
  }
  const calls = (await readFile(callsFile, 'utf8')).split('\n').filter(Boolean);
  await rm(root, { recursive: true, force: true });
  return { status: verify.status, stdout: verify.stdout, stderr: verify.stderr, outputs, calls, publish, release };
}

test('release workflow supports stable X.Y.Z and beta X.Y.Z-beta.N with strict channel routing', async () => {
  const cases = [
    ['0.5.6', 'latest', '', 'false'],
    ['1.2.3', 'latest', '', 'false'],
    ['0.5.6-beta.0', 'beta', 'beta', 'true'],
    ['0.5.6-beta.1', 'beta', 'beta', 'true'],
  ];
  for (const [version, channel, npmTag, prerelease] of cases) {
    for (const npmMode of ['e404-json-stdout', 'e404-json-stderr', 'e404-text']) {
      const result = await runRelease({ version, npm: npmMode, gh: 'missing-404-release' });
      assert.equal(result.status, 0, `${version} verify: ${result.stderr}`);
      assert.deepEqual(result.outputs, { channel, npm_tag: npmTag, prerelease }, `${version} outputs`);
      assert.equal(result.publish.status, 0, `${version} publish: ${result.publish.stderr}`);
      assert.equal(result.release.status, 0, `${version} release: ${result.release.stderr}`);
      const tgz = `./dsh-skills-mcp-group-manager-${version}.tgz`;
      const publishCall = result.calls.find((call) => call.startsWith('npm publish'));
      if (npmTag === 'beta') {
        assert.equal(publishCall, `npm publish ${tgz} --access public --tag beta`, `${version} beta publish`);
        assert.equal(result.calls.some((call) => /\bpublish\b.*\blatest\b/.test(call)), false, `${version} never publishes latest`);
      } else {
        assert.equal(publishCall, `npm publish ${tgz} --access public`, `${version} stable publish`);
        assert.equal(result.calls.some((call) => call.includes('--tag beta')), false, `${version} stable has no beta tag`);
      }
      const releaseCall = result.calls.find((call) => call.startsWith('gh release create'));
      assert.ok(releaseCall.startsWith(`gh release create v${version} ${tgz} --generate-notes --title v${version}`), `${version} release create`);
      assert.equal(releaseCall.includes('--prerelease'), prerelease === 'true', `${version} prerelease flag`);
    }
  }
});

test('release workflow rejects leading-zero and non-beta prerelease versions before any external command', async () => {
  const invalidVersions = [
    '01.2.3', '0.05.6', '1.02.3', '1.2.03',
    '1.2.3-beta.00', '0.5.6-beta.01', '1.2.3-beta.0.1',
    '1.2.3-rc.0', '1.2.3-alpha.1', '1.2.3-beta', '1.2.3+build.5',
  ];
  for (const version of invalidVersions) {
    const result = await runRelease({ version, tag: `v${version}` });
    assert.notEqual(result.status, 0, `${version} must be rejected`);
    assert.ok(
      result.stderr.includes(`unsupported release version format: ${version} (expected X.Y.Z or X.Y.Z-beta.N)`),
      `${version} rejection message: ${result.stderr}`,
    );
    assert.deepEqual(result.calls, [], `${version} must not call npm or gh`);
  }
});

test('release workflow rejects tag mismatches by exact raw string equality before any external command', async () => {
  const cases = [
    ['0.5.6-beta.0', 'v0.5.6-beta.1'],
    ['0.5.6-beta.0', '0.5.6-beta.0'],
    ['0.5.6-beta.0', 'vv0.5.6-beta.0'],
    ['0.5.6-beta.0', 'v0.5.6-beta.00'],
    ['1.2.3', 'v1.2.4'],
  ];
  for (const [version, tag] of cases) {
    const result = await runRelease({ version, tag });
    assert.notEqual(result.status, 0, `${tag} must be rejected`);
    assert.match(result.stderr, /does not match package version/, `${tag} mismatch message: ${result.stderr}`);
    assert.deepEqual(result.calls, [], `${tag} must not call npm or gh`);
  }
});

test('npm publish fails closed unless the version is exact or the query is unambiguously E404', async () => {
  const failures = [
    ['e401-json-stderr', /could not determine whether dsh-skills-mcp-group-manager@0\.5\.6-beta\.0 already exists/],
    ['e403-json-stdout', /could not determine whether/],
    ['e500-json-stdout', /could not determine whether/],
    ['etimedout-text', /could not determine whether/],
    ['econnreset-json', /could not determine whether/],
    ['mixed-text', /could not determine whether/],
    ['mixed-json-text', /could not determine whether/],
    ['invalid-json', /invalid JSON from npm view/],
    ['empty-error', /could not determine whether/],
  ];
  for (const [npmMode, expected] of failures) {
    const result = await runRelease({ version: '0.5.6-beta.0', npm: npmMode, gh: 'missing-404-release' });
    assert.equal(result.status, 0, `${npmMode} verify should succeed`);
    assert.notEqual(result.publish.status, 0, `${npmMode} publish step must fail`);
    assert.match(result.publish.stderr, expected, `${npmMode} diagnostic: ${result.publish.stderr}`);
    assert.equal(result.calls.some((call) => call.startsWith('npm publish')), false, `${npmMode} must not publish`);
    assert.equal(result.release, undefined, `${npmMode} stops before GitHub Release step`);
    assert.equal(result.calls.some((call) => call.startsWith('gh release')), false, `${npmMode} must not call gh`);
  }
  const wrongVersion = await runRelease({ version: '0.5.6-beta.0', npm: 'exists', npmVersion: '9.9.9' });
  assert.notEqual(wrongVersion.publish.status, 0);
  assert.match(wrongVersion.publish.stderr, /npm view returned version 9\.9\.9 for dsh-skills-mcp-group-manager@0\.5\.6-beta\.0, expected 0\.5\.6-beta\.0/);
  assert.equal(wrongVersion.calls.some((call) => call.startsWith('npm publish')), false);
});

test('GitHub Release query fails closed on API errors, drafts, and wrong prerelease flags', async () => {
  const failures = [
    ['auth-401', /could not determine whether release v0\.5\.6-beta\.0 already exists/],
    ['forbidden-403', /could not determine whether release/],
    ['server-500', /could not determine whether release/],
    ['timeout', /could not determine whether release/],
    ['mixed', /could not determine whether release/],
    ['invalid-json', /invalid JSON for v0\.5\.6-beta\.0/],
  ];
  for (const [ghMode, expected] of failures) {
    const result = await runRelease({ version: '0.5.6-beta.0', npm: 'exists', gh: ghMode });
    assert.equal(result.publish.status, 0, `${ghMode} publish skip should succeed`);
    assert.notEqual(result.release.status, 0, `${ghMode} release step must fail`);
    assert.match(result.release.stderr, expected, `${ghMode} diagnostic: ${result.release.stderr}`);
    assert.equal(result.calls.some((call) => call.startsWith('gh release create')), false, `${ghMode} must not create`);
  }
  const draft = await runRelease({ version: '1.2.3', npm: 'exists', gh: 'exists', ghDraft: true, ghPrerelease: false });
  assert.notEqual(draft.release.status, 0);
  assert.match(draft.release.stderr, /existing release v1\.2\.3 is a draft/);
  assert.equal(draft.calls.some((call) => call.startsWith('gh release create')), false);

  const betaWrong = await runRelease({ version: '0.5.6-beta.0', npm: 'exists', gh: 'exists', ghDraft: false, ghPrerelease: false });
  assert.notEqual(betaWrong.release.status, 0);
  assert.match(betaWrong.release.stderr, /existing release v0\.5\.6-beta\.0 has isPrerelease=false, expected true/);
  assert.equal(betaWrong.calls.some((call) => call.startsWith('gh release create')), false);

  const stableWrong = await runRelease({ version: '1.2.3', npm: 'exists', gh: 'exists', ghDraft: false, ghPrerelease: true });
  assert.notEqual(stableWrong.release.status, 0);
  assert.match(stableWrong.release.stderr, /existing release v1\.2\.3 has isPrerelease=true, expected false/);
  assert.equal(stableWrong.calls.some((call) => call.startsWith('gh release create')), false);
});

test('release workflow is idempotent for existing npm versions and GitHub releases', async () => {
  const npmExists = await runRelease({ version: '0.5.6-beta.0', npm: 'exists', gh: 'missing-404-release' });
  assert.equal(npmExists.status, 0, npmExists.stderr);
  assert.equal(npmExists.publish.status, 0, npmExists.publish.stderr);
  assert.equal(npmExists.release.status, 0, npmExists.release.stderr);
  assert.equal(npmExists.calls.some((call) => call.startsWith('npm publish')), false);
  assert.ok(npmExists.calls.some((call) => call.startsWith('npm view')));
  assert.ok(npmExists.calls.some((call) => call.startsWith('gh release create')), 'GitHub Release is still ensured when npm exists');

  const releaseExists = await runRelease({ version: '0.5.6-beta.0', npm: 'e404-text', gh: 'exists', ghDraft: false, ghPrerelease: true });
  assert.equal(releaseExists.publish.status, 0, releaseExists.publish.stderr);
  assert.equal(releaseExists.release.status, 0, releaseExists.release.stderr);
  assert.ok(releaseExists.calls.some((call) => call.startsWith('npm publish')));
  assert.equal(releaseExists.calls.some((call) => call.startsWith('gh release create')), false);

  const bothExist = await runRelease({ version: '1.2.3', npm: 'exists', gh: 'exists', ghDraft: false, ghPrerelease: false });
  assert.equal(bothExist.publish.status, 0, bothExist.publish.stderr);
  assert.equal(bothExist.release.status, 0, bothExist.release.stderr);
  assert.equal(bothExist.calls.some((call) => call.startsWith('npm publish')), false);
  assert.equal(bothExist.calls.some((call) => call.startsWith('gh release create')), false);
});

test('release workflow uses only the existing workflow, existing credentials, exact step outputs, and the rc.2 host', async () => {
  const workflowDir = new URL('../.github/workflows/', import.meta.url);
  assert.deepEqual((await readdir(workflowDir)).sort(), ['ci.yml', 'release.yml']);
  const scripts = await readdir(new URL('../scripts/', import.meta.url));
  assert.deepEqual(scripts, ['cleanup.mjs']);
  const secrets = new Set([...workflow.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((match) => match[1]));
  assert.deepEqual([...secrets], ['NPM_TOKEN']);
  assert.ok(workflow.includes('github.token'));
  assert.equal(/secrets\.GITHUB_TOKEN/.test(workflow), false);
  assert.equal(workflow.includes('@deepseek-ai/dsh@0.4.0-rc.2'), true);
  assert.match(workflow, /id:\s*release/);
  assert.ok(workflow.includes('NPM_TAG: ${{ steps.release.outputs.npm_tag }}'));
  assert.ok(workflow.includes('PRERELEASE: ${{ steps.release.outputs.prerelease }}'));
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(Object.keys(packageJson.scripts).some((name) => name.includes('beta')), false);
});
