import assert from 'node:assert/strict';
import test from 'node:test';
import { stripComments } from '../src/analyzer.ts';

test('quotes and slashes in JS regex literals do not mask subsequent callers', () => {
  for (const language of ['JavaScript', 'TypeScript']) {
    const raw = 'if (/`[^`]+`|[/]|\\//.test(text)) use(); const ratio = left / mid / right; // end';
    const {text, literals} = stripComments(raw, language);
    for (const name of ['use', 'mid', 'right']) assert.equal(literals[raw.indexOf(name)], 0);
    assert.equal(literals[raw.indexOf('[/]')], 1);
    assert.ok(!text.includes('end'));
  }
});
