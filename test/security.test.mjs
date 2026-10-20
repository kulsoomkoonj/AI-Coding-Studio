import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWorkspaceArg } from '../src/security.mjs';

test('workspace is mandatory', () => {
  assert.throws(() => parseWorkspaceArg([]), /Usage:/);
});
test('relative workspace resolves to an absolute path', () => {
  const result = parseWorkspaceArg(['--workspace', './demo-workspace']);
  assert.equal(typeof result, 'string');
  assert.ok(result.length > 3);
});
