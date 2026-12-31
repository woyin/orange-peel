import assert from 'node:assert/strict';
import test from 'node:test';
import { grade, mutate, compare } from '../docs/benchmarks/run-oss.mjs';
import { scoreFailureFiles } from '../docs/benchmarks/native-recall.mjs';

test('native replay counts unique candidates and requires observed failures', () => {
  assert.deepEqual(scoreFailureFiles(['a', 'b'], [{path:'a'}, {path:'a'}, {path:'c'}]),
    { candidates: 2, hits: 1, missing: ['b'] });
  assert.throws(() => scoreFailureFiles([], []));
  assert.throws(() => scoreFailureFiles(['a','a'], []));
});

test('static scoring requires the exact unique set, including an explicit empty set', () => {
  const expect = ['a', 'b'];
  assert.ok(grade('impact', expect, '{"paths":["./b","a"]}'));
  for (const text of ['{}', '{"paths":["a"]}', '{"paths":["a","b","b"]}', '{"paths":["a","c"]}']) {
    assert.equal(grade('impact', expect, text), false);
  }
  assert.ok(grade('impact', [], '{"paths":[]}'));
  assert.equal(grade('impact', [], ''), false);
});

test('location requires file and exact declaration line', () => {
  assert.ok(grade('locate', ['a.ts', 3], '{"path":"a.ts","line":3}'));
  assert.equal(grade('locate', ['a.ts', 3], '{"path":"a.ts","line":4}'), false);
});

test('only mutate one known source occurrence and accept only original tree', () => {
  assert.equal(mutate('a b', 'b', 'c'), 'a c');
  for (const text of ['a', 'bb']) assert.throws(() => mutate(text, 'b', 'c'));
  assert.ok(grade('repair', 'clean', '', 'clean'));
  assert.equal(grade('repair', 'clean', 'fixed', 'dirty'), false);
});

test('paired summary rejects missing, duplicate, mismatched and unmetered runs, retains wrong answers', () => {
  const versions = ['1234567', 'abcdef0'];
  const run = { id: 'demo/repair', complete: true, pass: true, ms: 20, tokens: 10, calls: 1 };
  const runs = versions.map((version) => ({ ...run, version }));
  const a = { model: 'demo', versions, plan: [{ tasks: [{ id: run.id }] }], runs };
  const b = { ...a, reverse: true, runs: [{ ...runs[1], pass: false }, runs[0]] };
  assert.equal(compare(a, b).all[1].passed, 1);
  for (const change of [
    { model: 'other' },
    { plan: [] },
    { reverse: false },
    { runs: runs.slice(1) },
    { runs: [runs[0], runs[0]] },
    { runs: [{ ...runs[0], tokens: 0 }, runs[1]] },
  ]) {
    assert.throws(() => compare(a, { ...b, ...change }));
  }
});
