import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import semver from 'semver';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const pkgLock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const satisfiesDsh = (version) => semver.satisfies(version, pkg.engines.dsh, { includePrerelease: true });

test('manifest, lockfile, and engines.dsh stay consistent across valid release versions', () => {
  assert.match(pkg.version, SEMVER_PATTERN);
  assert.equal(pkgLock.version, pkg.version, 'package-lock.json top-level version matches package.json');
  assert.equal(pkgLock.packages[''].version, pkg.version, 'package-lock.json root package version matches package.json');
  assert.equal(pkg.engines.dsh, '>=0.2.3-alpha.3 <0.5.0-0');
  for (const version of ['0.2.3-alpha.3', '0.3.0-rc.4', '0.4.0-alpha.1', '0.4.0-rc.2']) {
    assert.equal(satisfiesDsh(version), true, `engines.dsh must admit ${version}`);
  }
  assert.equal(satisfiesDsh('0.2.3-alpha.2'), false, 'engines.dsh keeps its verified lower bound');
  for (const version of ['0.5.0-0', '0.5.0-beta.0', '0.5.0', '1.0.0']) {
    assert.equal(satisfiesDsh(version), false, `engines.dsh must not claim unverified future ${version}`);
  }
  for (const version of ['0.5.6', '0.5.6-beta.0', '0.5.6-beta.1']) {
    assert.match(version, SEMVER_PATTERN);
  }
  for (const version of ['0.05.6', '0.5.6-beta.00', '1.2.3-01']) {
    assert.doesNotMatch(version, SEMVER_PATTERN);
  }
});

test('compatibility matrix records the verified 0.4.0-rc.2 release', () => {
  assert.equal(pkg.dsh.compatibility.dshReleases['0.4.0-rc.2'], 'compatible');
  for (const version of ['0.2.3-alpha.3', '0.3.0-rc.4', '0.4.0-alpha.1']) {
    assert.equal(pkg.dsh.compatibility.dshReleases[version], 'compatible');
  }
});

test('Cordis service keys avoid dotted legacy aliases while slot ids stay unchanged', () => {
  const host = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  const hostInject = host.match(/export const inject = (\[[^\]]+\]);/);
  assert.ok(hostInject, 'host inject declaration found');
  assert.deepEqual(JSON.parse(hostInject[1].replaceAll("'", '"')), ['skills', 'tools', 'agents', 'loader']);
  const clientInject = client.match(/const inject = (\[[^\]]+\]);/);
  assert.ok(clientInject, 'client inject declaration found');
  assert.deepEqual(JSON.parse(clientInject[1].replaceAll("'", '"')), ['slots', 'locale']);

  const hostGetKeys = [...host.matchAll(/ctx\.get\('([^']+)'\)/g)].map((match) => match[1]);
  assert.ok(hostGetKeys.length > 0, 'host optional service reads found');
  for (const key of hostGetKeys) {
    assert.equal(key.includes('.'), false, `service key must not rely on dotted normalization: ${key}`);
    assert.ok(['skills', 'tools', 'agentPresets', 'workspaceRegistry', 'connectors', 'configEditor', 'credentials'].includes(key), `unexpected service key ${key}`);
  }
  const webKeysMatch = host.match(/const WEB_SERVER_KEYS = \[([^\]]+)\];/);
  assert.ok(webKeysMatch, 'web server candidate key list found');
  const webKeys = JSON.parse(`[${webKeysMatch[1].replaceAll("'", '"')}]`);
  assert.deepEqual(webKeys, ['webServer', 'httpServer']);
  for (const key of webKeys) {
    assert.equal(key.includes('.'), false, `web server candidate key must not rely on dotted normalization: ${key}`);
  }
  const hostInjectKeys = JSON.parse(hostInject[1].replaceAll("'", '"'));
  for (const key of hostInjectKeys) {
    assert.equal(key.includes('.'), false, `inject key must not rely on dotted normalization: ${key}`);
  }
  for (const key of ['shell.overlay', 'conversation.session.header.actions', 'conversation.hero.options', 'settings.section', 'settings.section.icon']) {
    assert.ok(client.includes(`name: '${key}'`), `slot contract ${key} stays a slot id, not a Cordis service key`);
  }
});
