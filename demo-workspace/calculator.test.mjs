import test from 'node:test';
import assert from 'node:assert/strict';
import { percentageOf, add } from './calculator.mjs';

test('addition', () => assert.equal(add(2, 3), 5));
test('10 percent of 200 should be 20', () => assert.equal(percentageOf(200, 10), 20));
