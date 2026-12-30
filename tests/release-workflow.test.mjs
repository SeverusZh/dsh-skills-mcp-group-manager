import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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

async function runRelease({ version, tag, npmExists = false, ghReleaseExists = false }) {
  const root = await mkdtemp(join(tmpdir(), 'msm-release-workflow-'));
  const bin = join(root, 'bin');
  const callsFile = join(root, 'calls.log');
  const outputFile = join(root, 'github-output');
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'dsh-skills-mcp-group-manager', version }), 'utf8');
  await writeFile(join(root, `dsh-skills-mcp-group-manager-${version}.tgz`), 'tgz', 'utf8');
  await writeFile(outputFile, '', 'utf8');
  await writeFile(callsFile, '', 'utf8');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(bin, { recursive: true }));
  await writeFile(join(bin, 'npm'), [
    '#!/usr/bin/env bash',
    '{ printf "npm"; for arg in "$@"; do printf " %s" "$arg"; done; printf "\\n"; } >> "$CALLS_FILE"',
    'if [ "$1" = "view" ]; then [ "${NPM_VIEW_EXISTS:-0}" = "1" ] && exit 0 || exit 1; fi',
    'exit 0',
  ].join('\n'), 'utf8');
  await writeFile(join(bin, 'gh'), [
    '#!/usr/bin/env bash',
    '{ printf "gh"; for arg in "$@"; do printf " %s" "$arg"; done; printf "\\n"; } >> "$CALLS_FILE"',
    'if [ "$1" = "release" ] && [ "$2" = "view" ]; then [ "${GH_RELEASE_EXISTS:-0}" = "1" ] && exit 0 || exit 1; fi',
    'exit 0',
  ].join('\n'), 'utf8');
  await chmod(join(bin, 'npm'), 0o755);
  await chmod(join(bin, 'gh'), 0o755);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    CALLS_FILE: callsFile,
    GITHUB_REF_NAME: tag,
    GITHUB_OUTPUT: outputFile,
    NPM_VIEW_EXISTS: npmExists ? '1' : '0',
    GH_RELEASE_EXISTS: ghReleaseExists ? '1' : '0',
  };
  const run = (script, extra = {}) => spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
    cwd: root,
    env: { ...env, ...extra },
    encoding: 'utf8',
  });
  const verify = run(verifyScript);
  const outputs = parseOutputs(await readFile(outputFile, 'utf8'));
  if (verify.status === 0) {
    const publish = run(publishScript, { NPM_TAG: outputs.npm_tag ?? '' });
    assert.equal(publish.status, 0, publish.stderr);
    const release = run(releaseScript, { PRERELEASE: outputs.prerelease ?? '' });
    assert.equal(release.status, 0, release.stderr);
  }
  const calls = (await readFile(callsFile, 'utf8')).split('\n').filter(Boolean);
  await rm(root, { recursive: true, force: true });
  return { status: verify.status, stderr: verify.stderr, outputs, calls };
}

test('release workflow publishes stable X.Y.Z to latest without beta or prerelease', async () => {
  const result = await runRelease({ version: '1.2.3', tag: 'v1.2.3' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.outputs, { channel: 'latest', npm_tag: '', prerelease: 'false' });
  const publish = result.calls.find((call) => call.startsWith('npm publish'));
  assert.equal(publish, 'npm publish ./dsh-skills-mcp-group-manager-1.2.3.tgz --access public');
  assert.equal(result.calls.some((call) => call.includes('--tag beta')), false);
  const release = result.calls.find((call) => call.startsWith('gh release create'));
  assert.ok(release.startsWith('gh release create v1.2.3 ./dsh-skills-mcp-group-manager-1.2.3.tgz --generate-notes --title v1.2.3'));
  assert.equal(release.includes('--prerelease'), false);
});

test('release workflow publishes beta X.Y.Z-beta.N with npm --tag beta and GitHub --prerelease', async () => {
  const result = await runRelease({ version: '0.5.6-beta.0', tag: 'v0.5.6-beta.0' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.outputs, { channel: 'beta', npm_tag: 'beta', prerelease: 'true' });
  const publish = result.calls.find((call) => call.startsWith('npm publish'));
  assert.equal(publish, 'npm publish ./dsh-skills-mcp-group-manager-0.5.6-beta.0.tgz --access public --tag beta');
  assert.equal(result.calls.some((call) => /\bpublish\b.*latest/.test(call)), false);
  const release = result.calls.find((call) => call.startsWith('gh release create'));
  assert.ok(release.startsWith('gh release create v0.5.6-beta.0 ./dsh-skills-mcp-group-manager-0.5.6-beta.0.tgz --generate-notes --title v0.5.6-beta.0'));
  assert.ok(release.includes('--prerelease'));
});

test('release workflow rejects tag mismatch and unsupported version formats before publish', async () => {
  const mismatch = await runRelease({ version: '0.5.6-beta.0', tag: 'v0.5.6-beta.1' });
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /does not match package version/);
  assert.deepEqual(mismatch.calls, []);
  for (const [version, tag] of [['0.1.0-rc.0', 'v0.1.0-rc.0'], ['2.0.0-alpha.1', 'v2.0.0-alpha.1'], ['1.2.3-beta', 'v1.2.3-beta']]) {
    const rejected = await runRelease({ version, tag });
    assert.notEqual(rejected.status, 0, `${version} must be rejected`);
    assert.match(rejected.stderr, /unsupported release version format/);
    assert.deepEqual(rejected.calls, []);
  }
});

test('release workflow is idempotent for existing npm versions and GitHub releases', async () => {
  const npmExists = await runRelease({ version: '0.5.6-beta.0', tag: 'v0.5.6-beta.0', npmExists: true, ghReleaseExists: false });
  assert.equal(npmExists.status, 0, npmExists.stderr);
  assert.equal(npmExists.calls.some((call) => call.startsWith('npm publish')), false);
  assert.ok(npmExists.calls.some((call) => call.startsWith('npm view')));
  assert.ok(npmExists.calls.some((call) => call.startsWith('gh release create')), 'GitHub Release is still ensured when npm exists');

  const releaseExists = await runRelease({ version: '0.5.6-beta.0', tag: 'v0.5.6-beta.0', npmExists: false, ghReleaseExists: true });
  assert.equal(releaseExists.status, 0, releaseExists.stderr);
  assert.ok(releaseExists.calls.some((call) => call.startsWith('npm publish')));
  assert.equal(releaseExists.calls.some((call) => call.startsWith('gh release create')), false);

  const bothExist = await runRelease({ version: '1.2.3', tag: 'v1.2.3', npmExists: true, ghReleaseExists: true });
  assert.equal(bothExist.status, 0, bothExist.stderr);
  assert.equal(bothExist.calls.some((call) => call.startsWith('npm publish')), false);
  assert.equal(bothExist.calls.some((call) => call.startsWith('gh release create')), false);
});

test('release workflow uses only the existing workflow, existing credentials, and the rc.2 host', async () => {
  const workflowDir = new URL('../.github/workflows/', import.meta.url);
  assert.deepEqual((await readdir(workflowDir)).sort(), ['ci.yml', 'release.yml']);
  const scripts = await readdir(new URL('../scripts/', import.meta.url));
  assert.deepEqual(scripts, ['cleanup.mjs']);
  const secrets = new Set([...workflow.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((match) => match[1]));
  assert.deepEqual([...secrets], ['NPM_TOKEN']);
  assert.ok(workflow.includes('github.token'));
  assert.equal(/secrets\.GITHUB_TOKEN/.test(workflow), false);
  assert.equal(workflow.includes('@deepseek-ai/dsh@0.4.0-rc.2'), true);
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(Object.keys(packageJson.scripts).some((name) => name.includes('beta')), false);
});
