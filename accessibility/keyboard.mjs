const SETTLE_MS = 900;
/** Past this many Tab stops a check reports "inconclusive" instead of guessing. */
const MAX_TAB_STOPS = 60;
const TAB_WAIT_MS = 600;

const state = (page, component) =>
  page.evaluate((selector) => {
    const dialog = document.querySelector(selector);
    const scrollers = dialog
      ? [...dialog.querySelectorAll('*')].filter((el) => /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1)
      : [];
    return {
      open: !!dialog,
      modal: dialog?.getAttribute('aria-modal') === 'true',
      inside: !!dialog?.contains(document.activeElement),
      overflows: scrollers.length > 0,
      scrolled: scrollers.some((el) => el.scrollTop > 0),
      activeText: document.activeElement?.textContent?.trim().slice(0, 80) ?? '',
    };
  }, component);

/** Presses Tab and reports whether focus landed somewhere new, came back around or left the component. */
async function tab(page, component) {
  await page.keyboard.press('Tab');
  return page.evaluate((selector) => {
    const active = document.activeElement;
    if (!document.querySelector(selector)?.contains(active)) return 'left';
    window.__tabStops ??= new Set();
    if (window.__tabStops.has(active)) return 'cycled';
    window.__tabStops.add(active);
    return 'new';
  }, component);
}

async function press(page, key) {
  await page.keyboard.press(key);
  await page.waitForTimeout(SETTLE_MS);
}

/**
 * Keyboard checks for one story. `openStory` must return a fresh page, because most checks leave the page in a
 * different state. A check with nothing to test is left out of `checks`. `examples` holds the HTML of what failed.
 */
export async function checkKeyboard(openStory, { kind, component, opener, escape = true }) {
  const dialog = kind === 'dialog' ? await checkDialog(openStory, { component, opener, escape }) : {};
  const { checks, examples, unreached } = await checkFocus(openStory);
  if (kind !== 'dialog' && unreached) {
    const { stuck, finished } = unreached.indices.length ? await unmovedByKeys(openStory, unreached.indices) : { stuck: [], finished: true };
    checks['keyboard-scroll'] = !stuck.length ? 'pass' : finished ? 'fail' : 'inconclusive';
    if (stuck.length) examples['keyboard-scroll'] = unreached.html[stuck[0]];
  }
  return { checks: { ...dialog, ...checks }, examples };
}

async function checkDialog(openStory, { component, opener, escape }) {
  const checks = {};
  const read = (page) => state(page, component);

  let page = await openStory();
  const start = await read(page);
  if (start.modal) {
    checks['focus-enters'] = start.inside ? 'pass' : 'fail';
    let move = 'new';
    for (let i = 0; i < MAX_TAB_STOPS && move === 'new'; i++) move = await tab(page, component);
    checks['focus-stays'] = { cycled: 'pass', left: 'fail', new: 'inconclusive' }[move];
  }
  await page.close();

  if (start.modal && escape) {
    page = await openStory();
    await press(page, 'Escape');
    checks.escape = (await read(page)).open ? 'fail' : 'pass';
    const button = page.getByRole('button', { name: opener, exact: true });
    if (checks.escape === 'pass' && opener && (await button.count())) {
      await button.focus();
      await press(page, 'Enter');
      if ((await read(page)).open) {
        await press(page, 'Escape');
        const end = await read(page);
        checks['focus-returns'] = !end.open && end.activeText === opener ? 'pass' : 'fail';
      }
    }
    await page.close();
  }

  if (start.modal && start.overflows) {
    checks['keyboard-scroll'] = await checkScroll(openStory, read, component);
    page = await openStory();
    await press(page, 'ArrowDown');
    await press(page, 'ArrowUp');
    checks['arrow-keys-stay-open'] = (await read(page)).open ? 'pass' : 'fail';
    await page.close();
  }
  return checks;
}

/** Tries Down and Page Down from the starting focus, then again from every Tab stop. */
async function checkScroll(openStory, read, component) {
  const page = await openStory();
  try {
    for (let stop = 0; stop < MAX_TAB_STOPS; stop++) {
      for (const key of ['ArrowDown', 'PageDown', 'PageDown']) {
        await press(page, key);
        if ((await read(page)).scrolled) return 'pass';
      }
      if ((await tab(page, component)) !== 'new') return 'fail';
    }
    return 'inconclusive';
  } finally {
    await page.close();
  }
}

/** Tabs through the story once, noting which focus stops show focus, are on screen, and sit in a scroll region. */
async function checkFocus(openStory) {
  const page = await openStory();
  try {
    const regions = await page.evaluate(findScrollRegions);
    const reached = new Set();
    const focused = [];
    const offScreen = [];
    await page.evaluate(installStyleReader);
    for (let i = 0; i < MAX_TAB_STOPS; i++) {
      await page.keyboard.press('Tab');
      await page.waitForTimeout(TAB_WAIT_MS);
      const stop = await page.evaluate(readStop);
      if (stop.end) break;
      for (const region of stop.regions) reached.add(region);
      if (stop.iframe || stop.parked) continue;
      focused.push({ styles: stop.styles, html: stop.html });
      if (!stop.onScreen) offScreen.push(stop.html);
    }

    await page.evaluate(() => document.activeElement?.blur());
    await page.waitForTimeout(TAB_WAIT_MS);
    const blurred = await page.evaluate(readBlurredStyles);
    // An element that left the page on blur has nothing to compare with.
    const compared = focused.flatMap((stop, i) => (blurred[i] ? [{ ...stop, visible: focusIsVisible(stop.styles, blurred[i]) }] : []));

    const checks = {};
    const examples = {};
    const record = (id, failures) => {
      checks[id] = failures.length ? 'fail' : 'pass';
      if (failures.length) examples[id] = failures[0];
    };
    if (compared.length) record('focus-visible', compared.filter((s) => !s.visible).map((s) => s.html));
    if (focused.length) record('focus-on-screen', offScreen);

    const indices = regions.map((_, i) => i).filter((i) => !reached.has(i));
    return { checks, examples, unreached: regions.length ? { indices, html: regions } : null };
  } finally {
    await page.close();
  }
}

/** Presses the scrolling keys at each Tab stop and returns the regions that never moved, and whether every stop was tried. */
async function unmovedByKeys(openStory, indices) {
  const page = await openStory();
  try {
    await page.evaluate(findScrollRegions);
    await page.evaluate(installStyleReader);
    const left = new Set(indices);
    let finished = false;
    const positions = () => page.evaluate(() => window.__regions.map((el) => `${el.scrollLeft},${el.scrollTop}`));
    for (let i = 0; i <= MAX_TAB_STOPS && left.size; i++) {
      for (const key of ['ArrowDown', 'PageDown', 'ArrowRight', 'ArrowLeft', 'ArrowUp', 'PageUp']) {
        const before = await positions();
        await page.keyboard.press(key);
        await page.waitForTimeout(TAB_WAIT_MS);
        const after = await positions();
        for (const region of left) if (after[region] !== before[region]) left.delete(region);
        if (!left.size) break;
      }
      await page.keyboard.press('Tab');
      await page.waitForTimeout(TAB_WAIT_MS);
      if ((await page.evaluate(readStop)).end) {
        finished = true;
        break;
      }
    }
    return { stuck: [...left], finished: finished || !left.size };
  } finally {
    await page.close();
  }
}

/** Compares the styles of an element, its ::before and its ::after with and without focus. */
export function focusIsVisible(focused, blurred) {
  // "auto" is the browser's own focus ring.
  if (focused[0].outlineStyle === 'auto') return true;
  return JSON.stringify(focused.map(painted)) !== JSON.stringify(blurred.map(painted));
}

/** Drops the colors and widths of lines that aren't drawn, which change on focus without showing anything. */
function painted(style) {
  const line = (s, width, color) => (s === 'none' || width === '0px' ? 'none' : `${s} ${width} ${color}`);
  return [
    line(style.outlineStyle, style.outlineWidth, `${style.outlineColor} ${style.outlineOffset}`),
    ...['Top', 'Right', 'Bottom', 'Left'].map((side) => line(style[`border${side}Style`], style[`border${side}Width`], style[`border${side}Color`])),
    style.boxShadow,
    style.backgroundColor,
    style.backgroundImage,
    style.textDecorationLine === 'none' ? 'none' : `${style.textDecorationLine} ${style.textDecorationStyle} ${style.textDecorationColor} ${style.textDecorationThickness}`,
  ];
}

// The functions below run in the page.

function findScrollRegions() {
  const scrolls = (overflow) => overflow === 'auto' || overflow === 'scroll';
  window.__regions = [...document.body.querySelectorAll('*')].filter((el) => {
    const style = getComputedStyle(el);
    const overflows =
      (scrolls(style.overflowY) && el.scrollHeight > el.clientHeight + 1) || (scrolls(style.overflowX) && el.scrollWidth > el.clientWidth + 1);
    return overflows && el.clientWidth > 0 && el.clientHeight > 0 && el.checkVisibility({ visibilityProperty: true });
  });
  return window.__regions.map((el) => el.outerHTML.slice(0, 200));
}

function readStop() {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  if (!el || el === document.body || el === document.documentElement) return { end: true };
  const regions = (window.__regions ?? []).flatMap((region, i) => (region.contains(el) ? [i] : []));
  // Tab presses inside a frame all report the frame, so it can't count as having come around again.
  if (el.tagName === 'IFRAME') return { iframe: true, regions };
  // A focus trap with nothing to focus parks focus on its container, which is not a control.
  const parked = el.getAttribute('tabindex') === '-1';
  if (window.__stops.includes(el) || window.__parked.includes(el)) return { end: true };
  if (parked) {
    window.__parked.push(el);
    return { parked, regions };
  }
  window.__stops.push(el);

  // WCAG 2.4.11 only asks that some of it shows, so test the middle of the part inside the viewport.
  const rect = el.getClientRects()[0] ?? el.getBoundingClientRect();
  const left = Math.max(rect.left, 0);
  const right = Math.min(rect.right, innerWidth);
  const top = Math.max(rect.top, 0);
  const bottom = Math.min(rect.bottom, innerHeight);
  // Hit testing passes through pointer-events: none, even where the element is in plain view.
  const pointerEvents = el.style.pointerEvents;
  el.style.pointerEvents = 'auto';
  let hit = right > left && bottom > top ? el.getRootNode().elementFromPoint((left + right) / 2, (top + bottom) / 2) : null;
  el.style.pointerEvents = pointerEvents;
  let onScreen = false;
  for (; hit && !onScreen; hit = hit.parentNode ?? hit.host) onScreen = hit === el || [...(el.labels ?? [])].includes(hit);

  const styles = window.__readStyles(el);
  return { regions, onScreen, styles, html: el.outerHTML.slice(0, 200) };
}

function readBlurredStyles() {
  return window.__stops.map((el) => el.isConnected && window.__readStyles(el));
}

function installStyleReader() {
  const keys = ['outlineStyle', 'outlineWidth', 'outlineColor', 'outlineOffset', 'boxShadow', 'backgroundColor', 'backgroundImage'];
  keys.push('textDecorationLine', 'textDecorationStyle', 'textDecorationColor', 'textDecorationThickness');
  for (const side of ['Top', 'Right', 'Bottom', 'Left']) keys.push(`border${side}Style`, `border${side}Width`, `border${side}Color`);
  window.__stops = [];
  window.__parked = [];
  window.__readStyles = (el) =>
    [null, '::before', '::after'].map((pseudo) => {
      const style = getComputedStyle(el, pseudo);
      return Object.fromEntries(keys.map((key) => [key, style[key]]));
    });
}
