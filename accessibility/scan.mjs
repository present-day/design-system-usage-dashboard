import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import * as playwright from 'playwright';
import { checkKeyboard } from './keyboard.mjs';
import { groupKeyboard, groupViolations } from './report.mjs';

const require = createRequire(import.meta.url);
const AXE = await readFile(require.resolve('axe-core/axe.min.js'), 'utf8');
const AXE_VERSION = require('axe-core/package.json').version;
const RULES = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];
const VIEWPORTS = { phone: { width: 390, height: 844 }, desktop: { width: 1280, height: 800 } };
const SCHEMES = ['light', 'dark'];
const OUT = new URL('../site/accessibility/data/', import.meta.url);

const { values } = parseArgs({
  options: {
    config: { type: 'string', default: 'accessibility.config.json' },
    browser: { type: 'string', default: 'chromium' },
  },
});

const config = JSON.parse(await readFile(values.config, 'utf8'));
const browser = await playwright[values.browser].launch();
await mkdir(OUT, { recursive: true });
try {
  for (const system of config.systems) {
    const report = await scan(system);
    await writeFile(new URL(`${system.id}.json`, OUT), `${JSON.stringify(report, null, 1)}\n`);
    const failed = report.keyboard.filter((k) => k.failed.length).length;
    console.log(`${system.name}: ${report.stories.length} stories, ${report.violations.length} rules failed, ${failed} keyboard checks failed`);
  }
} finally {
  await browser.close();
}
await writeFile(new URL('index.json', OUT), `${JSON.stringify(config.systems.map(({ id, name }) => ({ id, name })), null, 1)}\n`);

async function scan(system) {
  const index = await getJson(new URL('index.json', system.storybook));
  const entries = Object.values(index.entries).filter((e) => e.type === 'story');
  const options = (id) => system.stories?.[id] ?? {};
  const stories = entries.filter((e) => !options(e.id).skip).map(({ id, name }) => ({ id, name }));

  const runs = [];
  for (const [viewport, size] of Object.entries(VIEWPORTS)) {
    for (const scheme of SCHEMES) {
      const open = await opener(system, size, scheme);
      for (const story of stories) {
        const page = await open(story.id);
        runs.push({ story: story.id, viewport, scheme, ...(await runAxe(page)) });
        await page.close();
      }
      await open.close();
    }
  }

  const open = await opener(system, VIEWPORTS.phone, 'light');
  const keyboard = [];
  for (const story of stories) {
    const checks = await checkKeyboard(() => open(story.id), { ...system, ...options(story.id) });
    keyboard.push({ story: story.id, checks });
  }
  await open.close();

  return {
    name: system.name,
    version: system.packageJson ? (await getJson(system.packageJson)).version : null,
    storybook: system.storybook,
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

/** Returns a function that opens a story on a fresh page and waits for its component. */
async function opener(system, viewport, colorScheme) {
  const context = await browser.newContext({ viewport, colorScheme, reducedMotion: 'reduce' });
  const open = async (id) => {
    const page = await context.newPage();
    const url = new URL('iframe.html', system.storybook);
    url.searchParams.set('viewMode', 'story');
    url.searchParams.set('id', id);
    await page.goto(url.href);
    await page.waitForSelector(system.component, { timeout: 10_000 });
    // Some stories swap in longer content 1.5 seconds after they open.
    await page.waitForTimeout(2000);
    return page;
  };
  open.close = () => context.close();
  return open;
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
