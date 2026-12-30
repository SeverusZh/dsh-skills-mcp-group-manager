import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { classifyGhView, classifyNpmView } from '../scripts/release-plan.mjs';
const workflowPath = new URL('../.github/workflows/release.yml', import.meta.url);
const workflow = await readFile(workflowPath, 'utf8');
const planSource = await readFile(new URL('../scripts/release-plan.mjs', import.meta.url), 'utf8');
function extractRunStep(name, source = workflow) {
  const lines = source.split('\n');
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
function extractStepBlock(name, source = workflow) {
  const lines = source.split('\n');
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.notEqual(start, -1, `step ${name} exists`);
  const block = [];
  for (let index = start; index < lines.length; index += 1) {
    if (index > start && /^\s*- name:/.test(lines[index])) break;
    block.push(lines[index]);
  }
  return block;
}
function extractStepEnv(name, source = workflow) {
  const env = {};
  let envIndent;
  for (const line of extractStepBlock(name, source).slice(1)) {
    if (/^\s*run:\s*/.test(line)) break;
    const header = line.match(/^(\s*)env:\s*$/);
    if (header !== null) { envIndent = header[1].length; continue; }
    if (envIndent === undefined || line.trim() === '' || line.trim().startsWith('#')) continue;
    if (line.match(/^\s*/)[0].length <= envIndent) { envIndent = undefined; continue; }
    const pair = line.trim().match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (pair !== null) env[pair[1]] = pair[2].trim();
  }
  return env;
}
function evaluateEnv(envMap, outputs) {
  const evaluated = {};
  for (const [key, raw] of Object.entries(envMap)) {
    evaluated[key] = raw
      .replace(/\$\{\{\s*steps\.release\.outputs\.([A-Za-z0-9_]+)\s*\}\}/g, (_, name) => outputs[name] ?? '')
      .replace(/\$\{\{\s*github\.token\s*\}\}/g, 'probe-token')
      .replace(/\$\{\{\s*secrets\.NPM_TOKEN\s*\}\}/g, 'probe-npm-token');
  }
  return evaluated;
}
function extractIf(name, source = workflow) {
  const block = extractStepBlock(name, source);
  const line = block.find((entry) => /^\s*if:/.test(entry));
  return line === undefined ? undefined : line.replace(/^\s*if:\s*/, '').trim();
}
function stepRuns(condition, outputs) {
  if (condition === undefined) return true;
  const match = condition.match(/^steps\.plan\.outputs\.([A-Za-z0-9_]+)\s*==\s*'([^']*)'$/);
  assert.ok(match, `supported step condition: ${condition}`);
  return outputs[match[1]] === match[2];
}
function removeEnvLine(source, stepName, key) {
  const block = extractStepBlock(stepName, source);
  const filtered = block.filter((line) => !new RegExp(`^\\s*${key}:`).test(line));
  assert.notEqual(filtered.length, block.length, `${stepName} has env ${key}`);
  return source.replace(block.join('\n'), filtered.join('\n'));
}
function replaceEnvLine(source, stepName, key, value) {
  const block = extractStepBlock(stepName, source);
  const replaced = block.map((line) => {
    const match = line.match(new RegExp(`^(\\s*)${key}:\\s*.*$`));
    return match === null ? line : `${match[1]}${key}: ${value}`;
  });
  assert.notDeepEqual(replaced, block, `${stepName} has env ${key}`);
  return source.replace(block.join('\n'), replaced.join('\n'));
}
function assertWorkflowStructure(source = workflow) {
  const planEnv = extractStepEnv('Plan release', source);
  const publishEnv = extractStepEnv('Publish to npm', source);
  const createEnv = extractStepEnv('Create GitHub Release', source);
  assert.equal(planEnv.GH_TOKEN, '${{ github.token }}', 'Plan release env requires GH_TOKEN: ${{ github.token }}');
  assert.equal(planEnv.PRERELEASE, '${{ steps.release.outputs.prerelease }}', 'Plan release env requires PRERELEASE');
  assert.equal(publishEnv.NODE_AUTH_TOKEN, '${{ secrets.NPM_TOKEN }}', 'Publish to npm env requires NODE_AUTH_TOKEN');
  assert.equal(publishEnv.NPM_TAG, '${{ steps.release.outputs.npm_tag }}', 'Publish to npm env requires NPM_TAG');
  assert.equal('GH_TOKEN' in publishEnv, false, 'Publish must not receive GH_TOKEN');
  assert.equal(createEnv.GH_TOKEN, '${{ github.token }}', 'Create GitHub Release env requires GH_TOKEN');
  assert.equal(createEnv.PRERELEASE, '${{ steps.release.outputs.prerelease }}', 'Create GitHub Release env requires PRERELEASE');
  const secrets = new Set([...source.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]));
  assert.deepEqual([...secrets], ['NPM_TOKEN']);
  assert.equal(/secrets\.GITHUB_TOKEN/.test(source), false);
  assert.ok(source.includes('@deepseek-ai/dsh@0.4.0-rc.2'));
  assert.match(source, /id:\s*release/);
  assert.match(source, /id:\s*plan/);
  assert.equal(extractIf('Publish to npm', source), "steps.plan.outputs.need_publish_npm == 'true'");
  assert.equal(extractIf('Create GitHub Release', source), "steps.plan.outputs.need_create_release == 'true'");
  assert.ok(extractRunStep('Plan release', source).includes('node scripts/release-plan.mjs plan'));
  assert.ok(extractRunStep('Plan release', source).includes('--write-github-output'));
  const markers = [
    'Verify tag matches package version and resolve release channel', 'Plan release', 'Publish to npm', 'Create GitHub Release',
  ].map((name) => source.indexOf(`- name: ${name}`));
  assert.ok(markers.every((index) => index >= 0));
  assert.deepEqual([...markers].sort((a, b) => a - b), markers);
  assert.equal(source.includes('continue-on-error'), false);
  assert.equal(/tags:\s*\['v\*'\]/.test(source), true);
}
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
    exists-array)
      printf '["%s"]\\n' "$NPM_EXISTS_VERSION"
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
    log-path-only)
      printf 'npm error A complete log of this run can be found in: /tmp/ci/.npm/_logs/2026-12-30T07_48_45_404Z-debug-0.log\\n' >&2
      exit 1
      ;;
    eauth-e404)
      printf '%s\\n' '{"error":{"code":"E404","summary":"Not Found - GET http://127.0.0.1:1/pkg - npm error code EAUTH: Unable to authenticate"}}'
      exit 1
      ;;
    auth-required-e404)
      printf '%s\\n' '{"error":{"code":"E404","summary":"Not Found - GET http://127.0.0.1:1/pkg - 401 - Authentication required"}}'
      exit 1
      ;;
    rate429-e404)
      printf '%s\\n' '{"error":{"code":"E404","summary":"Not Found - GET http://127.0.0.1:1/pkg - HTTP 429 Too Many Requests"}}'
      exit 1
      ;;
    upstream500-e404)
      printf '%s\\n' '{"error":{"code":"E404","summary":"Not Found - GET http://127.0.0.1:1/pkg - 500 - upstream failed"}}'
      exit 1
      ;;
    proxy502-e404)
      printf '%s\\n' '{"error":{"code":"E404","summary":"Not Found - GET http://127.0.0.1:1/pkg - 502 Proxy Error"}}'
      exit 1
      ;;
    wrongversion-e404)
      printf '%s\\n' '{"error":{"code":"E404","summary":"Not Found - GET http://127.0.0.1:1/pkg - No match found for version 0.5.500"}}'
      exit 1
      ;;
    timeout-404)
      printf 'npm error code E404\\nnpm error 404 request timed out\\n' >&2
      exit 1
      ;;
    mixed-500-404)
      printf 'npm error code E404\\nnpm error 404 Not Found - GET https://registry.npmjs.org/pkg - Not found\\nnpm error Upstream HTTP 500\\n' >&2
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
  if [ -z "\${GH_TOKEN:-}" ]; then
    printf 'MISSING\\n' >> "$GH_TOKEN_FILE"
    printf 'HTTP 401: Bad credentials\\n' >&2
    exit 1
  fi
  printf '%s\\n' "$GH_TOKEN" >> "$GH_TOKEN_FILE"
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
  workflowSource = workflow,
}) {
  const source = workflowSource;
  const currentVerifyScript = extractRunStep('Verify tag matches package version and resolve release channel', source);
  const currentPlanScript = extractRunStep('Plan release', source);
  const currentPublishScript = extractRunStep('Publish to npm', source);
  const currentReleaseScript = extractRunStep('Create GitHub Release', source);
  const currentPublishIf = extractIf('Publish to npm', source);
  const currentReleaseIf = extractIf('Create GitHub Release', source);
  const planEnvMap = extractStepEnv('Plan release', source);
  const publishEnvMap = extractStepEnv('Publish to npm', source);
  const createEnvMap = extractStepEnv('Create GitHub Release', source);
  const root = await mkdtemp(join(tmpdir(), 'msm-release-workflow-'));
  const bin = join(root, 'bin');
  const callsFile = join(root, 'calls.log');
  const tokenFile = join(root, 'gh-tokens.log');
  const outputFile = join(root, 'github-output');
  const tgzName = `dsh-skills-mcp-group-manager-${version}.tgz`;
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'dsh-skills-mcp-group-manager', version }), 'utf8');
  await writeFile(join(root, tgzName), 'tgz', 'utf8');
  await mkdir(join(root, 'scripts'), { recursive: true });
  await writeFile(join(root, 'scripts', 'release-plan.mjs'), planSource, 'utf8');
  await writeFile(outputFile, '', 'utf8');
  await writeFile(callsFile, '', 'utf8');
  await writeFile(tokenFile, '', 'utf8');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'npm'), npmStub, 'utf8');
  await writeFile(join(bin, 'gh'), ghStub, 'utf8');
  await chmod(join(bin, 'npm'), 0o755);
  await chmod(join(bin, 'gh'), 0o755);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    CALLS_FILE: callsFile,
    GH_TOKEN_FILE: tokenFile,
    GITHUB_REF_NAME: tag,
    GITHUB_OUTPUT: outputFile,
    NPM_VIEW_MODE: npm,
    NPM_EXISTS_VERSION: npmVersion,
    GH_VIEW_MODE: gh,
    GH_IS_DRAFT: String(ghDraft),
    GH_IS_PRERELEASE: String(ghPrerelease),
  };
  delete env.GH_TOKEN;
  const run = (script, extra = {}) => spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
    cwd: root,
    env: { ...env, ...extra },
    encoding: 'utf8',
  });
  const verify = run(currentVerifyScript);
  const outputs = parseOutputs(await readFile(outputFile, 'utf8'));
  let plan;
  let publish;
  let release;
  if (verify.status === 0) {
    plan = run(currentPlanScript, evaluateEnv(planEnvMap, outputs));
    Object.assign(outputs, parseOutputs(await readFile(outputFile, 'utf8')));
    if (plan.status === 0) {
      if (stepRuns(currentPublishIf, outputs)) publish = run(currentPublishScript, evaluateEnv(publishEnvMap, outputs));
      if (stepRuns(currentReleaseIf, outputs)) release = run(currentReleaseScript, evaluateEnv(createEnvMap, outputs));
    }
  }
  const calls = (await readFile(callsFile, 'utf8')).split('\n').filter(Boolean);
  const ghTokens = (await readFile(tokenFile, 'utf8')).split('\n').filter(Boolean);
  await rm(root, { recursive: true, force: true });
  return { verify, plan, publish, release, outputs, calls, ghTokens };
}
const BASE_VERSION = '0.5.6-beta.0';
const PACKAGE_NAME = 'dsh-skills-mcp-group-manager';
test('npm view classifier accepts exact string and single-element array results from npm 11 and npm 12', () => {
  assert.deepEqual(
    classifyNpmView({ status: 0, stdout: `"${BASE_VERSION}"\n`, stderr: '', expectedVersion: BASE_VERSION, packageName: PACKAGE_NAME }),
    { decision: 'exists' },
  );
  assert.deepEqual(
    classifyNpmView({ status: 0, stdout: `[\n  "${BASE_VERSION}"\n]\n`, stderr: '', expectedVersion: BASE_VERSION, packageName: PACKAGE_NAME }),
    { decision: 'exists' },
  );
  assert.throws(
    () => classifyNpmView({ status: 0, stdout: '"9.9.9"', stderr: '', expectedVersion: BASE_VERSION, packageName: PACKAGE_NAME }),
    /npm view returned version 9\.9\.9 for dsh-skills-mcp-group-manager@0\.5\.6-beta\.0, expected 0\.5\.6-beta\.0/,
  );
  for (const stdout of ['["0.5.6-beta.0","0.5.6-beta.1"]', '[]', '{"version":"0.5.6-beta.0"}', '']) {
    assert.throws(
      () => classifyNpmView({ status: 0, stdout, stderr: '', expectedVersion: BASE_VERSION, packageName: PACKAGE_NAME }),
      /unexpected result/,
    );
  }
});
test('npm view classifier accepts only unambiguous E404 and ignores log-path milliseconds', () => {
  const expected = { expectedVersion: BASE_VERSION, packageName: PACKAGE_NAME };
  assert.deepEqual(classifyNpmView({
    status: 1,
    stdout: '{"error":{"code":"E404","summary":"Not Found"}}\n',
    stderr: 'npm notice using cache\n',
    ...expected,
  }), { decision: 'missing' });
  assert.deepEqual(classifyNpmView({
    status: 1,
    stdout: '',
    stderr: '{"error":{"code":"E404","summary":"Not Found"}}\n',
    ...expected,
  }), { decision: 'missing' });
  assert.deepEqual(classifyNpmView({
    status: 1,
    stdout: '',
    stderr: 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/pkg - Not found\n',
    ...expected,
  }), { decision: 'missing' });
  assert.deepEqual(classifyNpmView({
    status: 1,
    stdout: '',
    stderr: 'npm error 404 Not Found - GET https://registry.npmjs.org/pkg - Not found\n',
    ...expected,
  }), { decision: 'missing' });
  const stdout = '{\n  "error": {\n    "code": "E404",\n    "summary": "No match found for version 0.5.6-beta.0"\n  }\n}\n';
  for (const millis of ['080', '400', '404', '500', '580', '600']) {
    const stderr = [
      'npm error code E404',
      'npm error 404 No match found for version 0.5.6-beta.0',
      'npm error 404',
      `npm error A complete log of this run can be found in: /tmp/ci/.npm/_logs/2026-12-30T07_48_45_${millis}Z-debug-0.log`,
    ].join('\n');
    assert.deepEqual(classifyNpmView({ status: 1, stdout, stderr, ...expected }), { decision: 'missing' }, `millis ${millis}`);
  }
});
test('npm view classifier fails closed on real npm 12 E404 bodies carrying authentication, rate-limit, proxy, and version mismatches', () => {
  const expected = { expectedVersion: BASE_VERSION, packageName: PACKAGE_NAME };
  const detail = "The requested resource 'dsh-skills-mcp-group-manager@0.5.6-beta.0' could not be found or you do not have permission to access it.\n\nNote that you can also install from a\ntarball, folder, http url, or git url.";
  const conflictSummaries = [
    'Not Found - GET http://127.0.0.1:1/dsh-skills-mcp-group-manager - Upstream HTTP 403 Forbidden',
    'Not Found - GET http://127.0.0.1:1/dsh-skills-mcp-group-manager - HTTP 429 Too Many Requests',
    'Not Found - GET http://127.0.0.1:1/dsh-skills-mcp-group-manager - 500 - upstream failed',
    'Not Found - GET http://127.0.0.1:1/dsh-skills-mcp-group-manager - npm error code EAUTH: Unable to authenticate',
    'Not Found - GET http://127.0.0.1:1/dsh-skills-mcp-group-manager - No match found for version 0.5.500',
    'Not Found - GET http://127.0.0.1:1/dsh-skills-mcp-group-manager - HTTP 401 Bad credentials',
    'Not Found - GET http://127.0.0.1:1/dsh-skills-mcp-group-manager - 401 - Authentication required',
    'Not Found - GET http://127.0.0.1:1/dsh-skills-mcp-group-manager - 502 Proxy Error',
    'Not Found - GET http://127.0.0.1:1/dsh-skills-mcp-group-manager - ECONNRESET',
  ];
  for (const summary of conflictSummaries) {
    const body = JSON.stringify({ error: { code: 'E404', summary, detail } });
    assert.throws(
      () => classifyNpmView({ status: 1, stdout: body, stderr: '', ...expected }),
      (error) => /could not determine whether dsh-skills-mcp-group-manager@0\.5\.6-beta\.0 already exists/.test(error.message),
      summary,
    );
  }
  const exact = JSON.stringify({ error: { code: 'E404', summary: 'No match found for version 0.5.6-beta.0', detail } });
  assert.deepEqual(classifyNpmView({ status: 1, stdout: exact, stderr: '', ...expected }), { decision: 'missing' });
  assert.deepEqual(classifyNpmView({ status: 1, stdout: '', stderr: 'npm error code E404\nnpm error 404 No match found for version 0.5.6-beta.0\n', ...expected }), { decision: 'missing' });
  for (const [label, stdout, stderr] of [
    ['wrong version json', JSON.stringify({ error: { code: 'E404', summary: 'No match found for version 0.5.500' } }), ''],
    ['wrong version text', '', 'npm error 404 No match found for version 0.5.500\n'],
    ['notice 403', exact, 'npm notice HTTP 403 Forbidden\n'],
    ['notice token expired', exact, 'npm notice Access token expired or revoked. Please try logging in again.\n'],
    ['nested cause reset', JSON.stringify({ error: { code: 'E404', cause: { code: 'ECONNRESET' } } }), ''],
    ['nested status 403', JSON.stringify({ error: { code: 'E404', detail: { statusCode: 403 } } }), ''],
    ['nested status 500 summary', JSON.stringify({ error: { code: 'E404', summary: '500 - upstream failed' } }), ''],
    ['429 json', JSON.stringify({ error: { code: 'E404', summary: 'HTTP 429 Too Many Requests' } }), ''],
    ['e404 with conflicting success', `["${BASE_VERSION}"]`, 'npm error code ECONNRESET\n'],
    ['exists with conflicting stderr', `["${BASE_VERSION}"]`, 'npm error code ECONNRESET\n'],
    ['not found suffix with 500', '', 'npm error 404 Not Found - GET https://registry.npmjs.org/pkg - Upstream HTTP 500\n'],
  ]) {
    assert.throws(
      () => classifyNpmView({ status: 1, stdout, stderr, ...expected }),
      (error) => /could not determine whether dsh-skills-mcp-group-manager@0\.5\.6-beta\.0 already exists/.test(error.message),
      label,
    );
  }
});
test('npm view classifier fails closed on every other error or mixed response', () => {
  const expected = { expectedVersion: BASE_VERSION, packageName: PACKAGE_NAME };
  const e404Json = '{"error":{"code":"E404","summary":"Not Found"}}';
  const cases = [
    ['e401 JSON', '{"error":{"code":"E401","summary":"Unauthorized"}}', ''],
    ['e403 JSON', e404Json.replace('E404', 'E403'), ''],
    ['e500 JSON', e404Json.replace('E404', 'E500'), ''],
    ['FETCH_ERROR JSON', '{"error":{"code":"FETCH_ERROR","summary":"version not found"}}', ''],
    ['ETIMEDOUT text', '', 'npm error code ETIMEDOUT\nnpm error network request failed\n'],
    ['ECONNRESET JSON', '{"error":{"code":"ECONNRESET","summary":"socket hang up"}}', ''],
    ['mixed text 404+500', '', 'npm error code E404\nnpm error 500 Internal Server Error\n'],
    ['mixed JSON + E500 text', e404Json, 'npm error code E500\n'],
    ['mixed plain timeout', e404Json, 'npm error network request timed out\n'],
    ['mixed upstream HTTP 500.', e404Json, 'npm error upstream returned HTTP 500.\n'],
    ['mixed timeout detail', '{"error":{"code":"E404","detail":"proxy timeout"}}', ''],
    ['no-code JSON', '{"error":{"message":"version not found"}}', ''],
    ['no-code text', '', 'version not found\n'],
    ['nested historical E404', '{"status":"failed","historical":{"code":"E404"}}', 'request failed: network unavailable\n'],
    ['primitive JSON', '"version not found"', ''],
    ['wrong rc1 result + E404 text', `"${BASE_VERSION}"`, 'npm error code E404\n'],
    ['broken JSON', '{"error":', ''],
    ['empty error', '', ''],
    ['E404 inside sentence', '', 'request failed: TLS handshake timeout while retrying E404\n'],
    ['trailing broken JSON', 'npm ERR! code E404\n{"error":', ''],
    ['E404 JSON + network text', e404Json, 'npm error network socket hang up\n'],
    ['E404 JSON + ETIMEDOUT line', e404Json, 'npm error code ETIMEDOUT\n'],
    ['E404 JSON + malformed stderr JSON', e404Json, '{"error":'],
    ['log path only', '', 'npm error A complete log of this run can be found in: /tmp/ci/.npm/_logs/2026-12-30T07_48_45_404Z-debug-0.log\n'],
    ['404 request timed out', '', 'npm error code E404\nnpm error 404 request timed out\n'],
    ['404 upstream HTTP 500', '', 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/pkg - Not found\nnpm error Upstream HTTP 500\n'],
    ['top-level status 500', '{"status":500,"error":{"code":"E404","summary":"Not Found"}}', ''],
    ['top-level statusCode 401', '{"statusCode":401,"error":{"code":"E404","summary":"Not Found"}}', ''],
    ['error status 503', '{"error":{"code":"E404","status":503,"summary":"Not Found"}}', ''],
  ];
  for (const [label, stdout, stderr] of cases) {
    assert.throws(
      () => classifyNpmView({ status: 1, stdout, stderr, ...expected }),
      (error) => /could not determine whether dsh-skills-mcp-group-manager@0\.5\.6-beta\.0 already exists/.test(error.message),
      label,
    );
  }
  assert.throws(
    () => classifyNpmView({ status: 1, stdout: '', stderr: '{"error":', ...expected }),
    /invalid JSON from npm view/,
  );
  assert.throws(
    () => classifyNpmView({ status: 1, stdout: '{"error":', stderr: '', ...expected }),
    /invalid JSON from npm view/,
  );
});
test('GitHub release classifier accepts exact metadata and unambiguous missing responses', () => {
  assert.deepEqual(classifyGhView({
    status: 0,
    stdout: '{"isDraft":false,"isPrerelease":true}\n',
    stderr: '',
    expectedPrerelease: true,
    tag: `v${BASE_VERSION}`,
  }), { decision: 'exists' });
  assert.deepEqual(classifyGhView({
    status: 0,
    stdout: '{"isDraft":false,"isPrerelease":false}\n',
    stderr: '',
    expectedPrerelease: false,
    tag: 'v1.2.3',
  }), { decision: 'exists' });
  for (const stderr of ['release not found\n', 'HTTP 404: Not Found\n', 'release not found\nHTTP 404: Not Found\n']) {
    assert.deepEqual(classifyGhView({
      status: 1,
      stdout: '',
      stderr,
      expectedPrerelease: true,
      tag: `v${BASE_VERSION}`,
    }), { decision: 'missing' }, stderr.trim());
  }
});
test('GitHub release classifier fails closed on API errors, drafts, and wrong prerelease flags', () => {
  const tag = `v${BASE_VERSION}`;
  const failureModes = [
    'HTTP 401: Bad credentials',
    'HTTP 403: Forbidden',
    'HTTP 500: Internal Server Error',
    'dial tcp 127.0.0.1:443: i/o timeout',
    'release not found\nHTTP 500: Internal Server Error',
    'release not found\nHTTP 500.',
    'release not found\nnetwork timeout',
    'HTTP 404: Not Found\ntimeout',
    'release not found\nconnection reset by peer',
    'HTTP 404: Not Found\nTLS certificate verification failed',
    'release not found\nunexpected EOF',
    '{"message":"release not found","status":500}',
    'HTTP 404 request timed out\n',
    'HTTP 404: Not Found request timed out\n',
    'HTTP 404: Not Found Upstream HTTP 500\n',
    'release not found HTTP 500\n',
    'HTTP 404: Not Found\nHTTP 500: Internal Server Error\n',
    '',
  ];
  for (const stderr of failureModes) {
    assert.throws(
      () => classifyGhView({ status: 1, stdout: '', stderr, expectedPrerelease: true, tag }),
      /could not determine whether release .* already exists/,
      stderr,
    );
  }
  assert.throws(
    () => classifyGhView({ status: 0, stdout: '{"isDraft":', stderr: '', expectedPrerelease: true, tag }),
    /invalid JSON for v0\.5\.6-beta\.0/,
  );
  assert.throws(
    () => classifyGhView({ status: 0, stdout: '{"status":500,"message":"service error"}', stderr: '', expectedPrerelease: true, tag }),
    /unexpected metadata/,
  );
  assert.throws(
    () => classifyGhView({ status: 0, stdout: '{"isDraft":true,"isPrerelease":true}', stderr: '', expectedPrerelease: true, tag }),
    /is a draft/,
  );
  assert.throws(
    () => classifyGhView({ status: 0, stdout: '{"isDraft":false,"isPrerelease":false}', stderr: '', expectedPrerelease: true, tag }),
    /has isPrerelease=false, expected true/,
  );
  assert.throws(
    () => classifyGhView({ status: 0, stdout: '{"isDraft":false,"isPrerelease":true}', stderr: '', expectedPrerelease: false, tag: 'v1.2.3' }),
    /existing release v1\.2\.3 has isPrerelease=true, expected false/,
  );
});
test('npm view classifier rejects a success value accompanied by a conflicting stderr line', () => {
  assert.throws(
    () => classifyNpmView({
      status: 0,
      stdout: `["${BASE_VERSION}"]\n`,
      stderr: 'npm error code ECONNRESET\n',
      expectedVersion: BASE_VERSION,
      packageName: PACKAGE_NAME,
    }),
    /could not determine whether dsh-skills-mcp-group-manager@0\.5\.6-beta\.0 already exists/,
  );
});
test('GitHub release classifier rejects contradiction in an otherwise successful response', () => {
  assert.throws(
    () => classifyGhView({
      status: 0,
      stdout: '{"isDraft":false,"isPrerelease":true}\n',
      stderr: 'HTTP 500: Internal Server Error\n',
      expectedPrerelease: true,
      tag: `v${BASE_VERSION}`,
    }),
    /could not determine whether release v0\.5\.6-beta\.0 already exists|could not determine/,
  );
});
test('release workflow verify supports stable X.Y.Z and beta X.Y.Z-beta.N with strict channel routing', async () => {
  const cases = [
    ['0.5.6', 'latest', '', 'false'],
    ['1.2.3', 'latest', '', 'false'],
    ['0.5.6-beta.0', 'beta', 'beta', 'true'],
    ['0.5.6-beta.1', 'beta', 'beta', 'true'],
  ];
  for (const [version, channel, npmTag, prerelease] of cases) {
    const result = await runRelease({ version });
    assert.equal(result.verify.status, 0, `${version} verify: ${result.verify.stderr}`);
    assert.equal(result.outputs.channel, channel);
    assert.equal(result.outputs.npm_tag, npmTag);
    assert.equal(result.outputs.prerelease, prerelease);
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
    assert.notEqual(result.verify.status, 0, `${version} must be rejected`);
    assert.ok(
      result.verify.stderr.includes(`unsupported release version format: ${version} (expected X.Y.Z or X.Y.Z-beta.N)`),
      `${version} rejection message: ${result.verify.stderr}`,
    );
    assert.deepEqual(result.calls, [], `${version} must not call npm or gh`);
    assert.equal(result.plan, undefined);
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
    assert.notEqual(result.verify.status, 0, `${tag} must be rejected`);
    assert.match(result.verify.stderr, /does not match package version/, `${tag} mismatch message: ${result.verify.stderr}`);
    assert.deepEqual(result.calls, [], `${tag} must not call npm or gh`);
  }
});
test('plan step queries with --loglevel=silent and apply steps publish and create the exact channel', async () => {
  for (const [version, npmTag, prerelease] of [
    ['0.5.6', '', 'false'],
    ['0.5.6-beta.1', 'beta', 'true'],
  ]) {
    for (const npmMode of ['e404-json-stdout', 'e404-json-stderr', 'e404-text']) {
      const result = await runRelease({ version, npm: npmMode, gh: 'missing-404-release' });
      assert.equal(result.verify.status, 0, result.verify.stderr);
      assert.equal(result.plan.status, 0, `${version} ${npmMode} plan: ${result.plan.stderr}`);
      assert.equal(result.outputs.need_publish_npm, 'true');
      assert.equal(result.outputs.need_create_release, 'true');
      assert.ok(result.calls.includes(`npm view ${PACKAGE_NAME}@${version} version --json --loglevel=silent`), 'npm view is silent');
      assert.ok(result.calls.includes(`gh release view v${version} --json isDraft,isPrerelease`));
      const tgz = `./${PACKAGE_NAME}-${version}.tgz`;
      const publishCall = result.calls.find((call) => call.startsWith('npm publish'));
      if (npmTag === 'beta') {
        assert.equal(publishCall, `npm publish ${tgz} --access public --tag beta`, `${version} beta publish`);
        assert.equal(result.calls.some((call) => /\bpublish\b.*\blatest\b/.test(call)), false);
      } else {
        assert.equal(publishCall, `npm publish ${tgz} --access public`, `${version} stable publish`);
        assert.equal(result.calls.some((call) => call.includes('--tag beta')), false);
      }
      const releaseCall = result.calls.find((call) => call.startsWith('gh release create'));
      assert.ok(releaseCall.startsWith(`gh release create v${version} ${tgz} --generate-notes --title v${version}`));
      assert.equal(releaseCall.includes('--prerelease'), prerelease === 'true');
      assert.equal(result.publish.status, 0);
      assert.equal(result.release.status, 0);
    }
  }
});
test('plan step is idempotent for existing npm versions from both npm 11 and npm 12 and existing releases', async () => {
  const npmExists = await runRelease({ version: BASE_VERSION, npm: 'exists', gh: 'missing-404-release' });
  assert.equal(npmExists.plan.status, 0, npmExists.plan.stderr);
  assert.equal(npmExists.outputs.need_publish_npm, 'false');
  assert.equal(npmExists.outputs.need_create_release, 'true');
  assert.equal(npmExists.publish, undefined, 'publish step is skipped by its if condition');
  assert.equal(npmExists.release.status, 0);
  assert.ok(npmExists.calls.some((call) => call.startsWith('gh release create')));
  const npmExistsArray = await runRelease({ version: BASE_VERSION, npm: 'exists-array', gh: 'exists', ghPrerelease: true });
  assert.equal(npmExistsArray.plan.status, 0, npmExistsArray.plan.stderr);
  assert.equal(npmExistsArray.outputs.need_publish_npm, 'false');
  assert.equal(npmExistsArray.outputs.need_create_release, 'false');
  assert.equal(npmExistsArray.calls.some((call) => call.startsWith('npm publish')), false);
  assert.equal(npmExistsArray.calls.some((call) => call.startsWith('gh release create')), false);
  const releaseExists = await runRelease({ version: BASE_VERSION, npm: 'e404-text', gh: 'exists', ghPrerelease: true });
  assert.equal(releaseExists.plan.status, 0, releaseExists.plan.stderr);
  assert.equal(releaseExists.outputs.need_publish_npm, 'true');
  assert.equal(releaseExists.outputs.need_create_release, 'false');
  assert.ok(releaseExists.calls.some((call) => call.startsWith('npm publish')));
  assert.equal(releaseExists.calls.some((call) => call.startsWith('gh release create')), false);
});
test('npm query failures fail the plan step with zero publish and create calls', async () => {
  const failures = [
    'e401-json-stderr',
    'e403-json-stdout',
    'e500-json-stdout',
    'etimedout-text',
    'econnreset-json',
    'mixed-text',
    'mixed-json-text',
    'invalid-json',
    'empty-error',
    'log-path-only',
    'timeout-404',
    'mixed-500-404',
    'eauth-e404',
    'auth-required-e404',
    'rate429-e404',
    'upstream500-e404',
    'proxy502-e404',
    'wrongversion-e404',
  ];
  for (const npmMode of failures) {
    const result = await runRelease({ version: BASE_VERSION, npm: npmMode, gh: 'missing-404-release' });
    assert.equal(result.verify.status, 0, `${npmMode} verify`);
    assert.notEqual(result.plan.status, 0, `${npmMode} plan must fail`);
    assert.match(result.plan.stderr, /could not determine whether dsh-skills-mcp-group-manager@0\.5\.6-beta\.0 already exists/, `${npmMode}: ${result.plan.stderr}`);
    assert.equal(result.publish, undefined);
    assert.equal(result.release, undefined);
    assert.equal(result.calls.some((call) => call.startsWith('npm publish')), false, `${npmMode} must not publish`);
    assert.equal(result.calls.some((call) => call.startsWith('gh release create')), false, `${npmMode} must not create`);
    assert.equal('need_publish_npm' in result.outputs, false, `${npmMode} writes no apply flag`);
    assert.equal('need_create_release' in result.outputs, false);
  }
  const wrongVersion = await runRelease({ version: BASE_VERSION, npm: 'exists', npmVersion: '9.9.9', gh: 'missing-404-release' });
  assert.notEqual(wrongVersion.plan.status, 0);
  assert.match(wrongVersion.plan.stderr, /npm view returned version 9\.9\.9 for dsh-skills-mcp-group-manager@0\.5\.6-beta\.0, expected 0\.5\.6-beta\.0/);
  assert.equal(wrongVersion.calls.some((call) => call.startsWith('npm publish')), false);
});
test('GitHub query failures fail the plan before any npm publish or release create call', async () => {
  const failures = ['auth-401', 'forbidden-403', 'server-500', 'timeout', 'mixed', 'invalid-json'];
  for (const ghMode of failures) {
    for (const npmMode of ['e404-json-stdout', 'exists']) {
      const result = await runRelease({ version: BASE_VERSION, npm: npmMode, gh: ghMode });
      assert.equal(result.verify.status, 0);
      assert.notEqual(result.plan.status, 0, `${npmMode}+${ghMode} plan must fail`);
      assert.match(result.plan.stderr, /could not determine whether release v0\.5\.6-beta\.0 already exists|invalid JSON for v0\.5\.6-beta\.0/, `${ghMode}: ${result.plan.stderr}`);
      assert.equal(result.publish, undefined);
      assert.equal(result.release, undefined);
      assert.equal(result.calls.some((call) => call.startsWith('npm publish')), false, `${npmMode}+${ghMode} npm publish count is 0`);
      assert.equal(result.calls.some((call) => call.startsWith('gh release create')), false, `${ghMode} must not create`);
      assert.equal('need_publish_npm' in result.outputs, false);
      assert.equal('need_create_release' in result.outputs, false);
    }
  }
  const draft = await runRelease({ version: '1.2.3', npm: 'e404-json-stdout', gh: 'exists', ghDraft: true, ghPrerelease: false });
  assert.notEqual(draft.plan.status, 0);
  assert.match(draft.plan.stderr, /existing release v1\.2\.3 is a draft/);
  assert.equal(draft.calls.some((call) => call.startsWith('npm publish')), false, 'draft failure never publishes npm');
  assert.equal(draft.calls.some((call) => call.startsWith('gh release create')), false);
  const betaWrong = await runRelease({ version: BASE_VERSION, npm: 'e404-json-stdout', gh: 'exists', ghPrerelease: false });
  assert.notEqual(betaWrong.plan.status, 0);
  assert.match(betaWrong.plan.stderr, /existing release v0\.5\.6-beta\.0 has isPrerelease=false, expected true/);
  assert.equal(betaWrong.calls.some((call) => call.startsWith('npm publish')), false);
  const stableWrong = await runRelease({ version: '1.2.3', npm: 'e404-json-stdout', gh: 'exists', ghPrerelease: true });
  assert.notEqual(stableWrong.plan.status, 0);
  assert.match(stableWrong.plan.stderr, /existing release v1\.2\.3 has isPrerelease=true, expected false/);
  assert.equal(stableWrong.calls.some((call) => call.startsWith('npm publish')), false);
});
test('release workflow structure pins verify, plan, and conditional apply steps and uses only existing credentials', async () => {
  const workflowDir = new URL('../.github/workflows/', import.meta.url);
  assert.deepEqual((await readdir(workflowDir)).sort(), ['ci.yml', 'release.yml']);
  const scripts = await readdir(new URL('../scripts/', import.meta.url));
  assert.deepEqual(scripts.sort(), ['cleanup.mjs', 'release-plan.mjs']);
  assertWorkflowStructure(workflow);
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(Object.keys(packageJson.scripts).some((name) => name.includes('beta')), false);
});
test('release workflow structure mutations fail closed for plan and create GH_TOKEN and PRERELEASE bindings', () => {
  assert.throws(() => assertWorkflowStructure(removeEnvLine(workflow, 'Plan release', 'GH_TOKEN')), /Plan release/);
  const wrong = replaceEnvLine(workflow, 'Plan release', 'PRERELEASE', '${{ steps.release.outputs.npm_tag }}');
  assert.throws(() => assertWorkflowStructure(wrong), /Plan release/);
  assert.throws(() => assertWorkflowStructure(removeEnvLine(workflow, 'Create GitHub Release', 'GH_TOKEN')), /Create GitHub Release/);
});
test('plan step receives a non-empty GH_TOKEN from its own env and fails when GH_TOKEN is removed', async () => {
  const ok = await runRelease({ version: BASE_VERSION });
  assert.equal(ok.plan.status, 0, ok.plan.stderr);
  assert.ok(ok.ghTokens.length >= 1 && ok.ghTokens.every((token) => token === 'probe-token'));
  const failed = await runRelease({ version: BASE_VERSION, workflowSource: removeEnvLine(workflow, 'Plan release', 'GH_TOKEN') });
  assert.notEqual(failed.plan.status, 0);
  assert.ok(failed.ghTokens.includes('MISSING'));
  assert.equal(failed.calls.some((call) => /^(npm publish|gh release create)/.test(call)), false);
});
test('release plan CLI rejects unknown options, mismatched tags, and inconsistent prerelease flags before queries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'msm-release-plan-cli-'));
  const bin = join(root, 'bin');
  const callsFile = join(root, 'calls.log');
  await mkdir(join(root, 'scripts'), { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(join(root, 'scripts', 'release-plan.mjs'), planSource, 'utf8');
  await writeFile(join(bin, 'npm'), npmStub, 'utf8');
  await writeFile(join(bin, 'gh'), ghStub, 'utf8');
  await chmod(join(bin, 'npm'), 0o755); await chmod(join(bin, 'gh'), 0o755);
  await writeFile(callsFile, '', 'utf8');
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS_FILE: callsFile, GH_TOKEN_FILE: join(root, 'gh-tokens.log'),
    NPM_VIEW_MODE: 'e404-json-stdout', NPM_EXISTS_VERSION: BASE_VERSION, GH_VIEW_MODE: 'missing-404-release', GH_TOKEN: 'probe-token',
  };
  const runPlan = (args) => spawnSync(process.execPath, [join(root, 'scripts', 'release-plan.mjs'), 'plan', ...args], { cwd: root, env, encoding: 'utf8' });
  try {
    const base = ['--name', PACKAGE_NAME, '--version', BASE_VERSION, '--tag', `v${BASE_VERSION}`, '--prerelease', 'true'];
    const cases = [
      ['unknown option', [...base, '--extra', 'value'], /unknown option: --extra/],
      ['tag mismatch', ['--name', PACKAGE_NAME, '--version', BASE_VERSION, '--tag', 'v0.5.6-beta.1', '--prerelease', 'true'], /tag v0\.5\.6-beta\.1 does not match version/],
      ['prerelease mismatch on beta', ['--name', PACKAGE_NAME, '--version', BASE_VERSION, '--tag', `v${BASE_VERSION}`, '--prerelease', 'false'], /--prerelease false does not match version/],
      ['prerelease mismatch on stable', ['--name', PACKAGE_NAME, '--version', '0.5.6', '--tag', 'v0.5.6', '--prerelease', 'true'], /--prerelease true does not match version/],
    ];
    for (const [label, args, pattern] of cases) {
      const result = runPlan(args);
      assert.notEqual(result.status, 0, `${label} must fail`);
      assert.match(result.stderr, pattern, label);
      assert.deepEqual((await readFile(callsFile, 'utf8')).split('\n').filter(Boolean), [], label);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
