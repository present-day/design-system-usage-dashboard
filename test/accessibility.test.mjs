import assert from 'node:assert/strict';
import { test } from 'node:test';
import { criteriaFromTags, groupKeyboard, groupViolations } from '../accessibility/report.mjs';

const violation = (id, impact, tags) => ({ id, help: id, helpUrl: '', impact, tags, nodes: [{ html: `<${id}>`, message: '' }] });

test('reads success criteria from axe tags and ignores level tags', () => {
  assert.deepEqual(criteriaFromTags(['wcag2aa', 'wcag143', 'wcag1410', 'best-practice']), ['1.4.3', '1.4.10']);
});

test('merges a rule across runs, WCAG failures first, and applies triage', () => {
  const runs = [
    { story: 'a', viewport: 'phone', scheme: 'light', violations: [violation('region', 'critical', ['best-practice'])] },
    { story: 'a', viewport: 'phone', scheme: 'dark', violations: [violation('color-contrast', 'serious', ['wcag143'])] },
    { story: 'b', viewport: 'phone', scheme: 'dark', violations: [violation('color-contrast', 'serious', ['wcag143'])] },
  ];
  const [contrast, region] = groupViolations(runs, { 'color-contrast': { owner: 'demo', note: 'why' } });
  assert.equal(contrast.id, 'color-contrast');
  assert.deepEqual(contrast.stories, ['a', 'b']);
  assert.deepEqual(contrast.schemes, ['dark']);
  assert.equal(contrast.owner, 'demo');
  assert.equal(region.owner, 'unreviewed');
});

test('counts keyboard passes and failures, leaving out checks that did not apply', () => {
  const checks = groupKeyboard([
    { story: 'a', checks: { escape: 'pass', 'keyboard-scroll': 'fail' } },
    { story: 'b', checks: { escape: 'pass', 'focus-stays': 'inconclusive' } },
  ]);
  const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
  assert.equal(byId.escape.passed, 2);
  assert.deepEqual(byId['keyboard-scroll'].failed, ['a']);
  assert.equal(byId['keyboard-scroll'].passed, 0);
  assert.deepEqual(byId['focus-stays'].inconclusive, ['b']);
  assert.deepEqual(byId['focus-stays'].failed, []);
});
