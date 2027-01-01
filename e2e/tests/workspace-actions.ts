import {expect, Page, TestInfo} from '@playwright/test';
import {restoreSession} from './session-helpers';

export function workspaceProfile(page: Page) {
  return page.getByRole('navigation', {name: 'Workspace'}).getByRole('button', {name: 'Profile', exact: true});
}

export async function showAccount(page: Page) {
  await expect(page.locator('app-header .topbar')).toHaveCount(0);
  const profile = workspaceProfile(page);
  if (await profile.getAttribute('aria-current') !== 'page') await profile.click();
  await expect(profile).toHaveAttribute('aria-current', 'page');
  await page.locator('.profile-tabs').getByRole('button', {name: 'Account', exact: true}).click();
  await expect(page.locator('.profile-sign-out')).toBeVisible();
}

// Only scenarios that need a separate document (including disconnecting the
// chat socket) should leave the live workspace.
export async function visitProfileRoute(page: Page) {
  await restoreSession(page, () => page.goto('/profile'), 'profile');
  await expect(workspaceProfile(page)).toHaveAttribute('aria-current', 'page');
}

export async function signOutWorkspace(page: Page) {
  await showAccount(page);
  await page.getByRole('button', {name: 'Sign out all sessions', exact: true}).click();
  const confirmation = page.getByRole('dialog', {name: 'Sign out all sessions?'});
  await expect(confirmation.getByRole('button', {name: 'Cancel'})).toBeFocused();
  await confirmation.getByRole('button', {name: 'Sign out all sessions'}).click();
}

export async function workspaceTheme(page: Page, theme: 'light' | 'dark') {
  const html = page.locator('html');
  if (!await html.evaluate((el, name) => el.classList.contains(`${name}-theme`), theme)) {
    // Keep live camera, draft, search and scroll state intact on narrow screens.
    const toggle = page.getByRole('button', {name: 'Toggle theme', exact: true});
    if (await toggle.isVisible()) await toggle.click();
    else await page.keyboard.press('Alt+Shift+t');
  }
  await expect(html).toHaveClass(new RegExp(`\\b${theme}-theme\\b`));
  await expect(page.locator('body')).toHaveClass(new RegExp(`\\b${theme}-theme\\b`));
}

export async function checkAccountLayout(page: Page, info: TestInfo, label: string) {
  await expect(page.locator('app-header .topbar, .account-button')).toHaveCount(0);
  const profile = workspaceProfile(page);
  await expect(profile).toBeInViewport({ratio: 1});
  const nav = await profile.evaluate(button => {
    const rect = button.getBoundingClientRect();
    const theme = button.previousElementSibling!.getBoundingClientRect();
    const pill = button.closest('nav')!.getBoundingClientRect();
    return {gap: rect.top - theme.bottom, right: rect.right, bottom: rect.bottom, width: innerWidth, height: innerHeight,
      pillWidth: pill.width, pillLeft: pill.left, pillRight: pill.right};
  });
  if (nav.width > 760) expect(nav.gap).toBe(8);
  else {
    expect(nav.pillWidth).toBe(Math.min(384, nav.width - 32));
    expect(nav.pillLeft).toBeCloseTo(nav.width - nav.pillRight, 0);
    expect(nav.pillRight - nav.right).toBeCloseTo(9, 0); // 8px inset and 1px rim
  }
  expect(nav.height - nav.bottom).toBeLessThanOrEqual(20);
  const rows = page.locator('.identity strong, .identity small, .theme-choice, .profile-app-actions button, .profile-sign-out');
  await expect(rows).toHaveCount(6);
  for (const row of await rows.all()) {
    await row.scrollIntoViewIfNeeded();
    await expect(row).toBeInViewport({ratio: 1});
    const metrics = await row.evaluate(element => {
      const rect = element.getBoundingClientRect();
      const rgb = (color: string) => color.match(/[\d.]+/g)!.map(Number);
      const luminance = (channels: number[]) => channels.slice(0, 3).reduce((sum, channel, index) => {
        const c = channel / 255;
        return sum + [0.2126, 0.7152, 0.0722][index] * (c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
      }, 0);
      let bg = [0, 0, 0, 0];
      let opacity = 1;
      for (let node: Element | null = element; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        opacity *= Number(style.opacity);
        if (bg[3] === 0) bg = rgb(style.backgroundColor);
      }
      const text = rgb(getComputedStyle(element).color);
      const a = luminance(text), b = luminance(bg);
      return {opacity: opacity * (text[3] ?? 1), alpha: bg[3] ?? 1, ratio: (Math.max(a,b)+.05)/(Math.min(a,b)+.05),
        hit: element.contains(document.elementFromPoint(rect.x + rect.width/2, rect.y + rect.height/2)),
        fits: element.scrollWidth <= element.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth};
    });
    expect(metrics, label).toMatchObject({opacity: 1, alpha: 1, hit: true, fits: true});
    expect(metrics.ratio, label).toBeGreaterThanOrEqual(4.5);
  }
  await page.screenshot({path: info.outputPath(`${label}.png`)});
}
