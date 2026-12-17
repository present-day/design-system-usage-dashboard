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
  const { checks, examples, regions } = await checkFocus(openStory);
  if (kind !== 'dialog' && regions.length) {
    const { stuck, uncertain } = await unmovedByKeys(openStory, regions.length);
    checks['keyboard-scroll'] = stuck.length ? 'fail' : uncertain ? 'inconclusive' : 'pass';
    if (stuck.length) examples['keyboard-scroll'] = regions[stuck[0]];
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

/** Tabs through the story once, noting which focus stops show focus and are on screen. */
async function checkFocus(openStory) {
  const page = await openStory();
  try {
    const regions = await page.evaluate(findScrollRegions);
    const focused = [];
    const offScreen = [];
    let partlyTested = false;
    let finished = false;
    await page.evaluate(installStyleReader);
    for (let i = 0; i < MAX_TAB_STOPS; i++) {
      await page.keyboard.press('Tab');
      await page.waitForTimeout(TAB_WAIT_MS);
      const stop = await page.evaluate(readStop);
      if (stop.end) {
        finished = true;
        break;
      }
      if (stop.iframe || stop.parked || stop.wrapped) continue;
      focused.push({ styles: stop.styles, html: stop.html });
      if (stop.seen === 'no') offScreen.push(stop.html);
      if (stop.seen === 'unsure') partlyTested = true;
    }

    await page.evaluate(() => document.activeElement?.blur());
    await page.waitForTimeout(TAB_WAIT_MS);
    const blurred = await page.evaluate(readBlurredStyles);
    // An element that left the page on blur has nothing to compare with.
    const compared = focused.flatMap((stop, i) => (blurred[i] ? [{ ...stop, visible: focusIsVisible(stop.styles, blurred[i]) }] : []));

    const checks = {};
    const examples = {};
    const record = (id, failures, certain) => {
      checks[id] = failures.length ? 'fail' : certain ? 'pass' : 'inconclusive';
      if (failures.length) examples[id] = failures[0];
    };
    if (focused.length) record('focus-visible', compared.filter((s) => !s.visible).map((s) => s.html), finished && compared.length === focused.length);
    if (focused.length) record('focus-on-screen', offScreen, finished && !partlyTested);

    return { checks, examples, regions };
  } finally {
    await page.close();
  }
}

/**
 * Presses the scrolling keys at each Tab stop and returns the regions that never moved. A region that only Tab moved
 * is uncertain: its controls can be reached, but the rest of its content may not be.
 */
async function unmovedByKeys(openStory, count) {
  const page = await openStory();
  try {
    await page.evaluate(findScrollRegions);
    await page.evaluate(installStyleReader);
    const left = new Set(Array.from({ length: count }, (_, i) => i));
    const movedByTab = new Set();
    let finished = false;
    const movedBy = async (key) => {
      const positions = () => page.evaluate(() => window.__regions.map((el) => `${el.scrollLeft},${el.scrollTop}`));
      const before = await positions();
      await page.keyboard.press(key);
      await page.waitForTimeout(TAB_WAIT_MS);
      const after = await positions();
      return [...left].filter((region) => after[region] !== before[region]);
    };
    for (let i = 0; i <= MAX_TAB_STOPS && left.size; i++) {
      for (const key of ['ArrowDown', 'PageDown', 'ArrowRight', 'ArrowLeft', 'ArrowUp', 'PageUp']) {
        for (const region of await movedBy(key)) left.delete(region);
        if (!left.size) break;
      }
      for (const region of await movedBy('Tab')) movedByTab.add(region);
      if ((await page.evaluate(readStop)).end) {
        finished = true;
        break;
      }
    }
    const stuck = finished ? [...left].filter((region) => !movedByTab.has(region)) : [];
    return { stuck, uncertain: left.size > stuck.length };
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
  if (!style) return null;
  const line = (s, width, color) => (s === 'none' || width === '0px' ? 'none' : `${s} ${width} ${color}`);
  return [
    line(style.outlineStyle, style.outlineWidth, `${style.outlineColor} ${style.outlineOffset}`),
    ...['Top', 'Right', 'Bottom', 'Left'].map((side) => line(style[`border${side}Style`], style[`border${side}Width`], style[`border${side}Color`])),
    style.color,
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
  if (!el || el === document.body || el === document.documentElement) {
    // Focus may have started partway down the page, so go around once before stopping.
    if (window.__wrapped) return { end: true };
    window.__wrapped = true;
    return { wrapped: true };
  }
  // Tab presses inside a frame all report the frame, so it can't count as having come around again.
  if (el.tagName === 'IFRAME') {
    if (window.__wrapped && window.__frames.includes(el)) return { end: true };
    window.__frames.push(el);
    return { iframe: true };
  }
  // A focus trap with nothing to focus parks focus on its container, which is not a control.
  const parked = el.getAttribute('tabindex') === '-1';
  if (window.__stops.includes(el) || window.__parked.includes(el)) return { end: true };
  if (parked) {
    window.__parked.push(el);
    return { parked };
  }
  window.__stops.push(el);

  const rects = [...el.getClientRects()].filter((r) => r.width && r.height);
  // Hit testing passes through pointer-events: none, even where the element is in plain view.
  const pointerEvents = el.style.pointerEvents;
  el.style.pointerEvents = 'auto';
  const parts = (rects.length ? rects : [el.getBoundingClientRect()]).map((rect) => window.__partSeen(el, rect));
  el.style.pointerEvents = pointerEvents;
  // WCAG 2.4.11 only fails a control that is entirely hidden.
  const seen = ['yes', 'unsure'].find((value) => parts.includes(value)) ?? 'no';

  const styles = window.__readStyles(el);
  return { seen, styles, html: el.outerHTML.slice(0, 200) };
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
  window.__frames = [];
  window.__wrapped = false;
  const ancestors = (node) => (node ? [node, ...ancestors(node.parentNode ?? node.host)] : []);

  /** Samples the part of one box that is inside the viewport: "yes", "no", or "unsure" when nothing proves it is covered. */
  window.__partSeen = (el, rect) => {
    const left = Math.max(rect.left, 0);
    const right = Math.min(rect.right, innerWidth);
    const top = Math.max(rect.top, 0);
    const bottom = Math.min(rect.bottom, innerHeight);
    if (right <= left || bottom <= top) return 'no';
    const spots = (from, to) => [from + Math.min(0.5, (to - from) / 2), ...[0.25, 0.5, 0.75].map((x) => from + (to - from) * x), to - Math.min(0.5, (to - from) / 2)];
    const chains = spots(left, right).flatMap((x) => spots(top, bottom).map((y) => ancestors(el.getRootNode().elementFromPoint(x, y))));
    const targets = [el, ...(el.labels ?? [])];
    if (chains.some((chain) => chain.some((node) => targets.includes(node)))) return 'yes';

    // An unclipped box is convex, so one opaque box under every sample, corners included, hides everything between them.
    const around = ancestors(el);
    const hides = (node) => {
      if (around.includes(node) || !(node instanceof Element) || !chains.every((chain) => chain.includes(node))) return false;
      const box = node.getBoundingClientRect();
      if (box.left > left || box.right < right || box.top > top || box.bottom < bottom || node.getClientRects().length !== 1) return false;
      const { backgroundColor, backgroundClip, visibility } = getComputedStyle(node);
      const opaque = backgroundClip === 'border-box' && visibility === 'visible' && /^rgb\(/.test(backgroundColor);
      return opaque && ancestors(node).every((n) => {
        if (!(n instanceof Element)) return true;
        const style = getComputedStyle(n);
        return style.clipPath === 'none' && style.maskImage === 'none' && style.opacity === '1';
      });
    };
    return chains[0].some(hides) ? 'no' : 'unsure';
  };
  window.__readStyles = (el) =>
    [null, '::before', '::after'].map((pseudo) => {
      const style = getComputedStyle(el, pseudo);
      if (pseudo && (['none', 'normal'].includes(style.content) || style.display === 'none')) return null;
      const colored = pseudo ? style.content !== '""' : el.textContent.trim() || el.value || el.querySelector('svg');
      return { ...Object.fromEntries(keys.map((key) => [key, style[key]])), color: colored ? style.color : '' };
    });
}
