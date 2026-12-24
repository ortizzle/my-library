// The page camera's focus check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadFunctions } from './extract.mjs';

const C = loadFunctions(['sharpness', 'focusSettled']);

test('blur lowers the sharpness score', () => {
  const w = 40, h = 40, crisp = new Float32Array(w * h), soft = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) crisp[i] = (i % w) % 8 < 4 ? 0 : 255;
  for (let i = 0; i < w * h; i++) soft[i] = (crisp[Math.max(0, i - 1)] + crisp[i] + crisp[Math.min(w * h - 1, i + 1)]) / 3;
  assert.ok(C.sharpness(soft, w, h) < C.sharpness(crisp, w, h) * 0.6);
  assert.equal(C.sharpness(new Float32Array(w * h).fill(9), w, h), 0);
});

test('focus counts as settled only when it stops changing', () => {
  assert.equal(C.focusSettled([100, 100]), false);
  assert.equal(C.focusSettled([20, 60, 100]), false);
  assert.equal(C.focusSettled([20, 95, 100, 98]), true);
  assert.equal(C.focusSettled([0, 0, 0]), false);
});
