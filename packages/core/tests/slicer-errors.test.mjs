import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sliceFile } from '../dist/slicer.js';

async function failure(t, code, result) {
  const dir = mkdtempSync(join(tmpdir(), 'slicer-errors-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = join(dir, 'cli');
  const calls = join(dir, 'calls');
  const input = join(dir, 'model.stl');
  const settings = join(dir, 'process.json');
  writeFileSync(input, 'solid model\nendsolid model');
  writeFileSync(settings, JSON.stringify({ type: 'process', name: 'Test' }));
  writeFileSync(cli, `#!/usr/bin/env node\nconst fs=require('node:fs');fs.appendFileSync(${JSON.stringify(calls)},'x');${result ? `fs.writeFileSync('result.json',${JSON.stringify(JSON.stringify(result))});` : ''}process.exit(${code});`, { mode: 0o755 });
  let error;
  try { await sliceFile({ cli, input, settings }); } catch (e) { error = e; }
  assert.ok(error, 'slice must fail');
  return { message: error.message, calls: readFileSync(calls, 'utf8').length };
}

test('negative application exit is reported with plate diagnostics and units hint, without retry', async (t) => {
  const r = await failure(t, 156, { return_code: -100, error_string: 'Failed slicing the model.', sliced_plates: [{ id: 1, warning_message: "Object can't be printed for empty layer between 0.56 and 1.4." }] });
  assert.equal(r.calls, 1);
  assert.match(r.message, /exit 156/);
  assert.match(r.message, /Plate 1:.*empty layer/);
  assert.match(r.message, /import unit/);
  assert.doesNotMatch(r.message, /crashed|signal 28/);
});

test('unstructured exit 156 is not assumed to be a signal', async (t) => {
  const r = await failure(t, 156);
  assert.equal(r.calls, 1);
  assert.match(r.message, /exit 156/);
});

test('wrapped SIGSEGV without a structured result is retried once', async (t) => {
  const r = await failure(t, 139);
  assert.equal(r.calls, 2);
  assert.match(r.message, /signal 11/);
});

test('structured application errors take precedence over signal-like exit codes', async (t) => {
  const r = await failure(t, 139, { return_code: -117, error_string: 'Invalid model configuration' });
  assert.equal(r.calls, 1);
  assert.match(r.message, /Invalid model configuration/);
});
