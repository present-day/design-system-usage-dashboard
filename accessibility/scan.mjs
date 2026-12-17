import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import * as playwright from 'playwright';
import { checkKeyboard } from './keyboard.mjs';
import { mapLimit } from './pool.mjs';
import { groupKeyboard, groupViolations } from './report.mjs';

const require = createRequire(import.meta.url);
const AXE = await readFile(require.resolve('axe-core/axe.min.js'), 'utf8');
const AXE_VERSION = require('axe-core/package.json').version;
const RULES = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];
const VIEWPORTS = { phone: { width: 390, height: 844 }, desktop: { width: 1280, height: 800 } };
const SCHEMES = ['light', 'dark'];
const PAGES_AT_ONCE = 5;
const OUT = new URL('../site/accessibility/data/', import.meta.url);

const { values } = parseArgs({
  options: {
    config: { type: 'string', default: 'accessibility.config.json' },
    browser: { type: 'string', default: 'chromium' },
    only: { type: 'string' },
  },
});

const config = JSON.parse(await readFile(values.config, 'utf8'));
const systems = config.systems.filter((s) => !values.only || s.id === values.only);
if (!systems.length) throw new Error(`No system "${values.only}" in ${values.config}`);
const catalog = values.only ? await readFile(new URL('index.json', OUT), 'utf8').then(JSON.parse, () => []) : [];
const listed = new Set([...catalog, ...systems].map((s) => s.id));
const browser = await playwright[values.browser].launch();
await mkdir(OUT, { recursive: true });
try {
  for (const system of systems) {
    const report = await scan(system);
    await writeFile(new URL(`${system.id}.json`, OUT), `${JSON.stringify(report, null, 1)}\n`);
    const failed = report.keyboard.filter((k) => k.failed.length).length;
    console.log(`${system.name}: ${report.stories.length} stories, ${report.violations.length} rules failed, ${failed} keyboard checks failed`);
  }
} finally {
  await browser.close();
}
await writeFile(new URL('index.json', OUT), `${JSON.stringify(config.systems.filter((s) => listed.has(s.id)).map(({ id, name }) => ({ id, name })), null, 1)}\n`);

async function scan(system) {
  const entries = system.pages ?? Object.values((await getJson(new URL('index.json', system.storybook))).entries).filter((e) => e.type === 'story');
  const options = (id) => system.stories?.[id] ?? {};
  const stories = entries.filter((e) => !options(e.id).skip).map(({ id, name, url }) => ({ id, name, ...(system.pages ? { url } : {}) }));

  const openers = [];
  for (const [viewport, size] of Object.entries(VIEWPORTS)) {
    for (const scheme of SCHEMES) openers.push({ viewport, scheme, open: await opener(system, size, scheme) });
  }
  const phone = openers.find((o) => o.viewport === 'phone' && o.scheme === 'light');

  const axeJobs = openers.flatMap(({ viewport, scheme, open }) =>
    stories.map((story) => async () => {
      const page = await open(story);
      const result = await runAxe(page);
      await page.close();
      return { story: story.id, viewport, scheme, ...result };
    }),
  );
  const keyboardJobs = stories.map((story) => async () => ({
    story: story.id,
    ...(await checkKeyboard(() => phone.open(story), { ...system, ...options(story.id) })),
  }));
  const results = await mapLimit([...axeJobs, ...keyboardJobs], PAGES_AT_ONCE, (job) => job());
  const runs = results.slice(0, axeJobs.length);
  const keyboard = results.slice(axeJobs.length);
  for (const { open } of openers) await open.close();

  return {
    name: system.name,
    version: system.packageJson ? (await getJson(system.packageJson)).version : null,
    storybook: system.storybook ?? null,
    source: system.source ?? null,
    scannedAt: new Date().toISOString().slice(0, 10),
    tools: { axe: AXE_VERSION, browser: `${values.browser} ${browser.version()}` },
    viewports: Object.keys(VIEWPORTS),
    schemes: SCHEMES,
    stories,
    skipped: entries.filter((e) => options(e.id).skip).map((e) => ({ id: e.id, name: e.name, reason: options(e.id).skip })),
    violations: groupViolations(runs, system.triage),
    keyboard: groupKeyboard(keyboard, system.triage),
    needsReview: [...new Set(runs.flatMap((r) => r.incomplete))].sort(),
  };
}

/** Returns a function that opens a story on a fresh page and waits for it to render. */
async function opener(system, viewport, colorScheme) {
  const context = await browser.newContext({ viewport, colorScheme, reducedMotion: 'reduce' });
  const open = async (story) => {
    const page = await context.newPage();
    await page.goto(story.url ?? storyUrl(system, story.id));
    if (system.component) await page.waitForSelector(system.component, { timeout: 10_000 });
    else if (system.storybook) await page.waitForSelector('#storybook-root > *', { state: 'attached', timeout: 10_000 });
    // Some stories swap in longer content 1.5 seconds after they open.
    await page.waitForTimeout(2000);
    return page;
  };
  open.close = () => context.close();
  return open;
}

function storyUrl(system, id) {
  const url = new URL('iframe.html', system.storybook);
  url.searchParams.set('viewMode', 'story');
  url.searchParams.set('id', id);
  return url.href;
}

async function runAxe(page) {
  await page.evaluate(AXE);
  return page.evaluate(async (rules) => {
    const results = await window.axe.run(document, { runOnly: rules, resultTypes: ['violations', 'incomplete'] });
    return {
      violations: results.violations.map(({ id, help, helpUrl, impact, tags, nodes }) => ({
        id,
        help,
        helpUrl,
        impact,
        tags,
        nodes: nodes.map((n) => ({
          html: n.html.slice(0, 200),
          message: [...n.any, ...n.all, ...n.none][0]?.message ?? '',
        })),
      })),
      incomplete: results.incomplete.map((r) => r.id),
    };
  }, RULES);
}

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  return res.json();
}
