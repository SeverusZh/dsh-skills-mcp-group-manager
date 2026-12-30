import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import semver from 'semver';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const satisfiesDsh = (version) => semver.satisfies(version, pkg.engines.dsh, { includePrerelease: true });

test('engines.dsh admits DSH 0.4.0-rc.2 and the declared older baselines under includePrerelease', () => {
  assert.equal(pkg.version, '0.5.6-beta.0');
  assert.equal(pkg.engines.dsh, '>=0.2.3-alpha.3 <0.5.0-0');
  for (const version of ['0.2.3-alpha.3', '0.3.0-rc.4', '0.4.0-alpha.1', '0.4.0-rc.2']) {
    assert.equal(satisfiesDsh(version), true, `engines.dsh must admit ${version}`);
  }
  assert.equal(satisfiesDsh('0.2.3-alpha.2'), false, 'engines.dsh keeps its verified lower bound');
  for (const version of ['0.5.0-0', '0.5.0-beta.0', '0.5.0', '1.0.0']) {
    assert.equal(satisfiesDsh(version), false, `engines.dsh must not claim unverified future ${version}`);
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
    assert.ok(['skills', 'tools', 'agentPresets', 'workspaceRegistry', 'connectors'].includes(key), `unexpected service key ${key}`);
  }
  const hostInjectKeys = JSON.parse(hostInject[1].replaceAll("'", '"'));
  for (const key of hostInjectKeys) {
    assert.equal(key.includes('.'), false, `inject key must not rely on dotted normalization: ${key}`);
  }
  for (const key of ['shell.overlay', 'conversation.session.header.actions', 'conversation.hero.options', 'settings.section', 'settings.section.icon']) {
    assert.ok(client.includes(`name: '${key}'`), `slot contract ${key} stays a slot id, not a Cordis service key`);
  }
});
