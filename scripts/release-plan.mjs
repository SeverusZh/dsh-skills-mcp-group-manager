/**
 * Release planning for `.github/workflows/release.yml`.
 *
 * Reads both npm and GitHub release state before any write step runs. A
 * missing version or release is reported only when the query failed with an
 * unambiguous, resource-specific not-found response; anything else fails
 * closed with a non-zero exit and no apply flags written.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const NETWORK_FAILURE = /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNABORTED|ESOCKETTIMEDOUT|FETCH_ERROR|timeout|timed out|socket hang up|network request|network unavailable|TLS handshake|TLS certificate|certificate verification|internal server error|service unavailable|bad gateway|gateway timeout|unauthorized|forbidden|proxy error|upstream failed|upstream error)\b/i;
const ERROR_CONFLICT = new RegExp(`${NETWORK_FAILURE.source}|\\bHTTP\\s+(?:401|403|429|5\\d\\d)\\b|\\bUpstream HTTP\\s+(?:401|403|429|5\\d\\d)\\b|\\bE(?:401|403|429|5\\d\\d|AUTH)\\b|\\b(?:401|403|429)\\s+(?:[A-Z][A-Za-z]+(?:\\s+[A-Za-z]+)*)\\b|\\b5\\d\\d\\s*[-:]?\\s*(?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout|Proxy Error|upstream failed)\\b|\\b(?:401|403|429|5\\d\\d)\\s*-\\s*[A-Za-z]|\\btoo many requests\\b|\\bauthentication (?:failed|required)\\b|\\bunable to authenticate\\b|\\bbad credentials\\b|\\b(?:access token|token) (?:expired|revoked)\\b|\\bstatus(?:Code)?\\b\\s*[:=]?\\s*(?:401|403|429|5\\d\\d)\\b`, 'i');
/** Remove credentials from a diagnostic snippet. */
function sanitize(text) {
  return String(text)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 <redacted>')
    .replace(/\b(token|password|secret|authorization|_authToken)\b\s*[:=]\s*\S+/gi, '$1=<redacted>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1200);
}
function parseStream(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed === '') return { kind: 'empty' };
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[') && !trimmed.startsWith('"')) return { kind: 'text' };
  try {
    return { kind: 'json', value: JSON.parse(trimmed) };
  } catch {
    return { kind: 'bad-json' };
  }
}
function hasBrokenJsonLine(text) {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) continue;
    try {
      JSON.parse(trimmed);
    } catch {
      return true;
    }
  }
  return false;
}
function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function statusFieldConflicts(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 400 && value <= 599 && value !== 404;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d{3}$/.test(trimmed)) return trimmed !== '404';
    if (ERROR_CONFLICT.test(trimmed)) return true;
  }
  return false;
}
function anyConflictValue(value, depth = 0) {
  if (depth > 6) return true;
  if (typeof value === 'string') return ERROR_CONFLICT.test(value);
  if (Array.isArray(value)) return value.some((item) => anyConflictValue(item, depth + 1));
  if (!isPlainRecord(value)) return false;
  for (const [key, inner] of Object.entries(value)) {
    if (key === 'status' || key === 'statusCode') {
      if (statusFieldConflicts(inner)) return true;
      continue;
    }
    if (key === 'code') {
      if (inner !== 'E404') return true;
      continue;
    }
    if (anyConflictValue(inner, depth + 1)) return true;
  }
  return false;
}
function recordConflicts(record) {
  if (!isPlainRecord(record)) return true;
  for (const [key, value] of Object.entries(record)) {
    if (key === 'code') continue;
    if (key === 'status' || key === 'statusCode') {
      if (statusFieldConflicts(value)) return true;
      continue;
    }
    if (anyConflictValue(value)) return true;
  }
  return false;
}
function errorObjectConflicts(error) {
  if (!isPlainRecord(error)) return true;
  if (error.code !== 'E404') return true;
  return recordConflicts(error);
}
function valueConflicts(value) {
  if (!isPlainRecord(value)) return true;
  if (value.code !== undefined && value.code !== 'E404') return true;
  return recordConflicts(value);
}
function noticeEscalates(line) {
  if (!/^npm notice\b/.test(line.trim())) return false;
  return /\b(?:401|403|429|5\d\d|expired|revoked|forbidden|unauthorized|too many requests|proxy error|upstream failed|authentication)\b/i.test(line);
}
function conflictTextLine(line) {
  const trimmed = line.trim();
  if (trimmed === '') return false;
  if (NPM_ERROR_LOG_LINE.test(trimmed)) return false;
  if (/^npm notice\b/.test(trimmed)) return noticeEscalates(trimmed);
  return ERROR_CONFLICT.test(trimmed);
}
function textHasConflict(text) {
  return String(text ?? '').split(/\r?\n/).some((line) => conflictTextLine(line));
}
function npmFailureMessage(status, label, detail) {
  return `could not determine whether ${label} already exists (npm view exit ${status})${detail === undefined ? '' : `: ${detail}`}`;
}
const NPM_ERROR_E404 = [
  /^npm error code E404$/,
  /^npm error 404$/,
  /^npm error 404 Not Found$/,
  /^npm error 404 Not Found - GET \S+ - Not found$/,
  /^npm error 404 No match found for version \S+$/,
];
const NPM_ERROR_LOG_LINE = /^npm error A complete log of this run can be found in: .*$/;
/**
 * Classify `npm view <label> version --json` output.
 * @returns `{ decision: 'exists' }` or `{ decision: 'missing' }`.
 * @throws when the result is inconclusive or contradictory.
 */
export function classifyNpmView({ status, stdout = '', stderr = '', expectedVersion, packageName = 'package' }) {
  if (typeof expectedVersion !== 'string' || expectedVersion === '') throw new Error('classifyNpmView requires expectedVersion');
  const label = `${packageName}@${expectedVersion}`;
  const outParsed = parseStream(stdout);
  const errParsed = parseStream(stderr);
  const combined = `${stdout}\n${stderr}`;
  const fail = (detail) => new Error(`${npmFailureMessage(status, label, detail)}: ${sanitize(combined)}`);
  if (status === 0) {
    if (textHasConflict(stderr) || textHasConflict(stdout)) throw fail('npm view reported a conflicting error');
    if (outParsed.kind !== 'json') throw new Error(`npm view returned an unexpected result for ${label}: ${sanitize(stdout || stderr)}`);
    let got = outParsed.value;
    if (Array.isArray(got)) got = got.length === 1 && typeof got[0] === 'string' ? got[0] : undefined;
    if (typeof got !== 'string') throw new Error(`npm view returned an unexpected result for ${label}: ${sanitize(stdout || stderr)}`);
    if (got !== expectedVersion) throw new Error(`npm view returned version ${got} for ${label}, expected ${expectedVersion}`);
    return { decision: 'exists' };
  }
  if (outParsed.kind === 'bad-json' || errParsed.kind === 'bad-json' || (outParsed.kind === 'text' && hasBrokenJsonLine(stdout)) || (errParsed.kind === 'text' && hasBrokenJsonLine(stderr))) throw fail(`invalid JSON from npm view`);
  const jsonStreams = [outParsed, errParsed].filter((parsed) => parsed.kind === 'json');
  let jsonNotFound = false;
  for (const parsed of jsonStreams) {
    const value = parsed.value;
    if (!isPlainRecord(value) || !isPlainRecord(value.error)) throw fail('unexpected JSON from npm view');
    if (valueConflicts(value) || errorObjectConflicts(value.error)) throw fail('npm view reported a different error');
    for (const field of ['summary', 'detail', 'message']) {
      const text = value.error[field];
      if (typeof text === 'string' && text.includes('version ') && /No match found for version\s+\S+/.test(text)) {
        const named = text.match(/No match found for version\s+(\S+)/)[1].replace(/[.,;:]$/, '');
        if (named !== expectedVersion) throw fail('npm view not-found response names another version');
      }
    }
    jsonNotFound = true;
  }
  let textNotFound = false;
  for (const [parsed, text] of [[outParsed, stdout], [errParsed, stderr]]) {
    if (parsed.kind === 'json' || parsed.kind === 'empty') continue;
    if (textHasConflict(text)) throw fail('npm view reported a different error');
    for (const rawLine of String(text ?? '').split(/\r?\n/)) {
      const line = rawLine.replace(/\s+$/, '');
      if (line.trim() === '') continue;
      if (/^npm notice\b/.test(line)) continue;
      if (NPM_ERROR_LOG_LINE.test(line)) continue;
      if (!/^npm error\b/.test(line)) throw fail('unrecognized npm view output');
      if (!NPM_ERROR_E404.some((pattern) => pattern.test(line))) throw fail('npm view reported another error');
      const versionMatch = line.match(/No match found for version\s+(\S+)$/);
      if (versionMatch !== null && versionMatch[1] !== expectedVersion) throw fail('npm view not-found response names another version');
      if (/^npm error 404 Not Found - GET /.test(line) && !/- Not found$/.test(line)) throw fail('npm view reported a different error');
      textNotFound = true;
    }
  }
  if (jsonNotFound || textNotFound) return { decision: 'missing' };
  throw fail('no unambiguous not-found response');
}
const GH_MISSING_LINE = [
  /^\s*release not found\s*\.?\s*$/i,
  /^\s*HTTP\s+404(?::\s*Not Found)?\s*$/i,
];
/**
 * Classify `gh release view <tag> --json isDraft,isPrerelease` output.
 * @returns `{ decision: 'exists' }` or `{ decision: 'missing' }`.
 * @throws when the release is a draft, mismatched, or the query is inconclusive.
 */
export function classifyGhView({ status, stdout = '', stderr = '', expectedPrerelease, tag = 'release' }) {
  if (typeof expectedPrerelease !== 'boolean') throw new Error('classifyGhView requires expectedPrerelease boolean');
  const outParsed = parseStream(stdout);
  const errParsed = parseStream(stderr);
  const combined = `${stdout}\n${stderr}`;
  const fail = (detail) => new Error(`could not determine whether release ${tag} already exists (gh release view exit ${status})${detail === undefined ? '' : `: ${detail}`}: ${sanitize(combined)}`);
  if (status === 0) {
    if (textHasConflict(stderr) || textHasConflict(stdout)) throw fail('gh release view reported a conflicting error');
    if (outParsed.kind === 'bad-json') throw new Error(`gh release view returned invalid JSON for ${tag}: ${sanitize(stdout || stderr)}`);
    if (outParsed.kind !== 'json' || !isPlainRecord(outParsed.value)) throw new Error(`gh release view returned unexpected metadata for ${tag}: ${sanitize(stdout || stderr)}`);
    const { isDraft, isPrerelease } = outParsed.value;
    if (typeof isDraft !== 'boolean' || typeof isPrerelease !== 'boolean') throw new Error(`gh release view returned unexpected metadata for ${tag}: ${sanitize(stdout || stderr)}`);
    if (('status' in outParsed.value && statusFieldConflicts(outParsed.value.status)) || ('statusCode' in outParsed.value && statusFieldConflicts(outParsed.value.statusCode))) throw new Error(`gh release view reported a conflicting status for ${tag}: ${sanitize(stdout || stderr)}`);
    if (isDraft) throw new Error(`existing release ${tag} is a draft; refusing to skip or overwrite`);
    if (isPrerelease !== expectedPrerelease) throw new Error(`existing release ${tag} has isPrerelease=${isPrerelease}, expected ${expectedPrerelease}`);
    return { decision: 'exists' };
  }
  if (outParsed.kind === 'bad-json' || errParsed.kind === 'bad-json'
    || (outParsed.kind === 'text' && hasBrokenJsonLine(stdout))
    || (errParsed.kind === 'text' && hasBrokenJsonLine(stderr))) {
    throw fail('invalid JSON');
  }
  if (outParsed.kind === 'json' || errParsed.kind === 'json') throw fail('structured error response');
  let missing = false;
  for (const text of [stdout, stderr]) {
    if (textHasConflict(text)) throw fail('gh release view reported another error');
    for (const rawLine of String(text ?? '').split(/\r?\n/)) {
      const line = rawLine.replace(/\s+$/, '');
      if (line.trim() === '') continue;
      if (!GH_MISSING_LINE.some((pattern) => pattern.test(line))) throw fail('gh release view reported another error');
      missing = true;
    }
  }
  if (missing) return { decision: 'missing' };
  throw fail('no unambiguous not-found response');
}
function runCommand(command, args) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env: process.env,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) {
    return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: `${result.stderr ?? ''}\n${result.error.message}` };
  }
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}
const PLAN_FLAGS = new Set(['name', 'version', 'tag', 'prerelease']);
function parseFlags(argv) {
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--write-github-output') {
      flags.writeGithubOutput = true;
    } else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (!PLAN_FLAGS.has(key)) throw new Error(`unknown option: ${arg}`);
      if (flags[key] !== undefined) throw new Error(`duplicate option: ${arg}`);
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${arg}`);
      flags[key] = value;
      index += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return flags;
}
function plan(argv) {
  const flags = parseFlags(argv);
  const name = flags.name;
  const version = flags.version;
  const tag = flags.tag;
  const prereleaseRaw = flags.prerelease;
  if (typeof name !== 'string' || name === '') throw new Error('plan requires --name');
  if (typeof version !== 'string' || version === '') throw new Error('plan requires --version');
  if (typeof tag !== 'string' || tag === '') throw new Error('plan requires --tag');
  if (prereleaseRaw !== 'true' && prereleaseRaw !== 'false') throw new Error('plan requires --prerelease true|false');
  const expectedPrerelease = prereleaseRaw === 'true';
  if (tag !== `v${version}`) throw new Error(`tag ${tag} does not match version ${version} (expected v${version})`);
  if (expectedPrerelease !== version.includes('-beta.')) throw new Error(`--prerelease ${prereleaseRaw} does not match version ${version}`);
  const npmView = runCommand('npm', ['view', `${name}@${version}`, 'version', '--json', '--loglevel=silent']);
  const npmResult = classifyNpmView({
    status: npmView.status,
    stdout: npmView.stdout,
    stderr: npmView.stderr,
    expectedVersion: version,
    packageName: name,
  });
  console.log(`npm view: ${npmResult.decision}`);
  const ghView = runCommand('gh', ['release', 'view', tag, '--json', 'isDraft,isPrerelease']);
  const ghResult = classifyGhView({
    status: ghView.status,
    stdout: ghView.stdout,
    stderr: ghView.stderr,
    expectedPrerelease,
    tag,
  });
  console.log(`gh release view: ${ghResult.decision}`);
  const needPublishNpm = npmResult.decision === 'missing' ? 'true' : 'false';
  const needCreateRelease = ghResult.decision === 'missing' ? 'true' : 'false';
  if (flags.writeGithubOutput) {
    const outputPath = process.env.GITHUB_OUTPUT;
    if (typeof outputPath !== 'string' || outputPath === '') throw new Error('--write-github-output requires GITHUB_OUTPUT');
    appendFileSync(outputPath, `need_publish_npm=${needPublishNpm}\nneed_create_release=${needCreateRelease}\n`, 'utf8');
  } else {
    console.log(`need_publish_npm=${needPublishNpm}`);
    console.log(`need_create_release=${needCreateRelease}`);
  }
}
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const [command, ...rest] = process.argv.slice(2);
    if (command !== 'plan') throw new Error('usage: release-plan.mjs plan --name <name> --version <version> --tag <tag> --prerelease true|false [--write-github-output]');
    plan(rest);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
