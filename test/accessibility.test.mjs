import assert from 'node:assert/strict';
import { test } from 'node:test';
import { focusIsVisible } from '../accessibility/keyboard.mjs';
import { mapLimit } from '../accessibility/pool.mjs';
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

test('takes the HTML of the first failing story as a keyboard example', () => {
  const checks = groupKeyboard([
    { story: 'a', checks: { 'focus-visible': 'pass' } },
    { story: 'b', checks: { 'focus-visible': 'fail' }, examples: { 'focus-visible': '<a>' } },
  ]);
  assert.deepEqual(checks.find((c) => c.id === 'focus-visible').example, { html: '<a>' });
});

const style = (changes) => ({ outlineStyle: 'none', outlineWidth: '0px', outlineColor: 'black', boxShadow: 'none', textDecorationLine: 'none', ...changes });
const element = (changes, after) => [style(changes), style(), style(after)];

test('sees a focus style on the element or its pseudo-elements, and the browser ring', () => {
  assert.equal(focusIsVisible(element({ boxShadow: '0 0 0 2px blue' }), element()), true);
  assert.equal(focusIsVisible(element({}, { backgroundColor: 'blue' }), element()), true);
  assert.equal(focusIsVisible(element({ outlineStyle: 'auto' }), element({ outlineStyle: 'auto' })), true);
});

test('ignores color changes on lines that are not drawn', () => {
  assert.equal(focusIsVisible(element({ outlineColor: 'blue', textDecorationColor: 'blue' }), element()), false);
  assert.equal(focusIsVisible(element({ outlineStyle: 'solid', outlineColor: 'blue' }), element()), false);
});

test('maps with a limit and keeps the input order', async () => {
  let running = 0;
  let most = 0;
  const results = await mapLimit([30, 10, 20, 0], 2, async (ms) => {
    most = Math.max(most, ++running);
    await new Promise((resolve) => setTimeout(resolve, ms));
    running--;
    return ms;
  });
  assert.deepEqual(results, [30, 10, 20, 0]);
  assert.equal(most, 2);
});
