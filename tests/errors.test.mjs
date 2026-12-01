/**
 * Structured error contract tests.
 *
 * The RPC route must keep the legacy `error` string (older browser bundles
 * read only that field) while adding a stable `code` and optional `fields`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { McpError, errorEnvelope } from '../lib/errors.js';

test('McpError carries a stable code, message, and optional fields', () => {
  const error = new McpError('invalid-args', 'bad input', { name: 'required' });
  assert.ok(error instanceof Error);
  assert.equal(error.code, 'invalid-args');
  assert.equal(error.message, 'bad input');
  assert.deepEqual(error.fields, { name: 'required' });
  assert.equal('fields' in new McpError('not-found', 'gone'), false, 'fields stay optional');
});

test('errorEnvelope keeps the legacy error string and defaults to internal', () => {
  assert.deepEqual(errorEnvelope(new Error('boom')), { ok: false, error: 'boom', code: 'internal' });
  assert.deepEqual(errorEnvelope('boom'), { ok: false, error: 'boom', code: 'internal' });
  assert.deepEqual(errorEnvelope(new McpError('forbidden-origin', 'nope')), {
    ok: false,
    error: 'nope',
    code: 'forbidden-origin',
  });
});

test('errorEnvelope passes fields through unchanged', () => {
  const fields = { command: 'required', url: 'not allowed' };
  const envelope = errorEnvelope(new McpError('invalid-config', 'invalid configuration', fields));
  assert.deepEqual(envelope, {
    ok: false,
    error: 'invalid configuration',
    code: 'invalid-config',
    fields,
  });
  assert.equal(envelope.fields, fields, 'the field map is forwarded by reference');
});

test('errorEnvelope never leaks a foreign error code or fields', () => {
  const foreign = Object.assign(new Error('ENOENT: no such file or directory'), {
    code: 'ENOENT',
    fields: { path: '/tmp/missing' },
  });
  assert.deepEqual(errorEnvelope(foreign), {
    ok: false,
    error: 'ENOENT: no such file or directory',
    code: 'internal',
  });
});

test('errorEnvelope never carries fields from a non-McpError', () => {
  const foreign = Object.assign(new Error('disk failure'), {
    code: 'EIO',
    fields: { path: '/tmp/missing' },
  });
  const envelope = errorEnvelope(foreign);
  assert.equal(envelope.code, 'internal');
  assert.equal('fields' in envelope, false, 'foreign field details stay out of the RPC envelope');
});
