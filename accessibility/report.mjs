const IMPACT_ORDER = ['critical', 'serious', 'moderate', 'minor'];

/** WCAG success criteria from axe tags: "wcag143" is 1.4.3 and "wcag1410" is 1.4.10. */
export function criteriaFromTags(tags) {
  return tags.filter((t) => /^wcag\d{3,}$/.test(t)).map((t) => `${t[4]}.${t[5]}.${t.slice(6)}`);
}

/**
 * Merges axe violations from every story, viewport and color scheme into one finding per rule.
 * `runs` is [{ story, viewport, scheme, violations: [{ id, help, helpUrl, impact, tags, nodes }] }].
 */
export function groupViolations(runs, triage = {}) {
  const byRule = new Map();
  for (const run of runs) {
    for (const v of run.violations) {
      const finding = byRule.get(v.id) ?? {
        id: v.id,
        title: v.help,
        helpUrl: v.helpUrl,
        impact: v.impact,
        criteria: criteriaFromTags(v.tags),
        stories: [],
        schemes: [],
        viewports: [],
        example: v.nodes[0],
        ...triageFor(v.id, triage),
      };
      addOnce(finding.stories, run.story);
      addOnce(finding.schemes, run.scheme);
      addOnce(finding.viewports, run.viewport);
      byRule.set(v.id, finding);
    }
  }
  return [...byRule.values()].sort(
    (a, b) =>
      Number(b.criteria.length > 0) - Number(a.criteria.length > 0) ||
      IMPACT_ORDER.indexOf(a.impact) - IMPACT_ORDER.indexOf(b.impact) ||
      b.stories.length - a.stories.length,
  );
}

export const KEYBOARD_CHECKS = {
  'focus-enters': { title: 'Focus moves into the dialog when it opens', criteria: ['2.4.3'] },
  'focus-stays': { title: 'Tab stays inside while a modal dialog is open', criteria: ['2.4.3'] },
  escape: { title: 'Escape closes it', criteria: [] },
  'focus-returns': { title: 'Focus returns to the button that opened it', criteria: ['2.4.3'] },
  'keyboard-scroll': { title: 'Long content can be scrolled with the keyboard', criteria: ['2.1.1'] },
  'arrow-keys-stay-open': { title: 'Reading with the arrow keys does not close it', criteria: [] },
};

/** `results` is [{ story, checks: { [id]: "pass" | "fail" | "na" } }]. */
export function groupKeyboard(results, triage = {}) {
  return Object.entries(KEYBOARD_CHECKS).map(([id, check]) => {
    const withResult = (value) => results.filter((r) => r.checks[id] === value).map((r) => r.story);
    const failed = withResult('fail');
    return { id, ...check, passed: withResult('pass').length, failed, ...(failed.length ? triageFor(id, triage) : {}) };
  });
}

function triageFor(id, triage) {
  return { owner: triage[id]?.owner ?? 'unreviewed', note: triage[id]?.note ?? '' };
}

function addOnce(list, value) {
  if (!list.includes(value)) list.push(value);
}
