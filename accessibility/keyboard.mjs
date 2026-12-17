const SETTLE_MS = 900;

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

async function press(page, key) {
  await page.keyboard.press(key);
  await page.waitForTimeout(SETTLE_MS);
}

/**
 * Keyboard checks for one dialog story. `openStory` must return a fresh page with the dialog open,
 * because most checks leave the page in a different state.
 */
export async function checkKeyboard(openStory, { component, opener, escape = true }) {
  const checks = {};
  const read = (page) => state(page, component);

  let page = await openStory();
  const start = await read(page);
  if (start.modal) {
    checks['focus-enters'] = start.inside ? 'pass' : 'fail';
    let stayed = true;
    for (let i = 0; i < 12 && stayed; i++) {
      await page.keyboard.press('Tab');
      stayed = (await read(page)).inside;
    }
    checks['focus-stays'] = stayed ? 'pass' : 'fail';
  }
  await page.close();

  if (start.modal && escape) {
    page = await openStory();
    await press(page, 'Escape');
    checks.escape = (await read(page)).open ? 'fail' : 'pass';
    const button = page.getByRole('button', { name: opener, exact: true });
    if (checks.escape === 'pass' && (await button.count())) {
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
    checks['keyboard-scroll'] = (await canScroll(openStory, read)) ? 'pass' : 'fail';
    page = await openStory();
    await press(page, 'ArrowDown');
    await press(page, 'ArrowUp');
    checks['arrow-keys-stay-open'] = (await read(page)).open ? 'pass' : 'fail';
    await page.close();
  }
  return checks;
}

/** Tries Down and Page Down from the starting focus, then again from each Tab stop. */
async function canScroll(openStory, read) {
  const page = await openStory();
  try {
    for (let stop = 0; stop < 6; stop++) {
      for (const key of ['ArrowDown', 'PageDown', 'PageDown']) {
        await press(page, key);
        if ((await read(page)).scrolled) return true;
      }
      await page.keyboard.press('Tab');
    }
    return false;
  } finally {
    await page.close();
  }
}
