import {workspaceProfile, workspaceTheme} from './workspace-actions';
import {expect, test} from '@playwright/test';
import {fixtureToken} from './session-helpers';

// Stable-reference matrix: anonymous empty login plus authenticated Home-empty,
// search-open, and group-create states × {light, dark} × {1440×900, 390×844}.
// Broader viewport and dynamic-state contracts live in the feature flow specs.
// Snapshots are approved separately; normal test runs must only compare them.
const viewports = [{width: 1440, height: 900}, {width: 390, height: 844}] as const;
const themes = ['light', 'dark'] as const;
const visualBaselinePassword = 'Password123!';
const adminBase = process.env.ADMIN_BASE_URL ?? 'https://kyc.localhost';
const adminEmail = process.env.E2E_ADMIN_EMAIL ?? 'e2e-admin@example.test';

async function registerBaselineUser(page: import('@playwright/test').Page, email: string, nickName: string): Promise<void> {
  const loginPayload = await fixtureToken(adminBase, adminEmail, visualBaselinePassword, 'E2E');
  const invitationResponse = await page.context().request.post(`${adminBase}/api/admin/invitations`, {
    headers: {Authorization: `${loginPayload.token_type} ${loginPayload.access_token}`},
    data: {email},
  });
  expect(invitationResponse.status()).toBe(201);
  const invitation = await invitationResponse.json() as {code: string};

  await page.goto(`/sign-up?invite=1&code=${encodeURIComponent(invitation.code)}`);
  await page.locator('[formControlName="email"]').fill(email);
  await page.locator('[formControlName="firstName"]').fill('Visual');
  await page.locator('[formControlName="lastName"]').fill('Baseline');
  await page.locator('[formControlName="nickName"]').fill(nickName);
  await page.locator('[formControlName="password"]').fill(visualBaselinePassword);
  await page.locator('[formControlName="confirmPassword"]').fill(visualBaselinePassword);
  const registration = page.waitForResponse(response => response.url().endsWith('/api/auth/v3/register/invitation') && response.request().method() === 'POST');
  await page.getByRole('button', {name: 'Create account'}).click();
  const response = await registration;
  expect(response.status()).toBe(200);
  await expect(page).toHaveURL(/\/home$/);
}

async function selectBaselineTheme(page: import('@playwright/test').Page, theme: typeof themes[number]): Promise<void> {
  const isDark = await page.locator('html').evaluate(element => element.classList.contains('dark-theme'));
  if (isDark !== (theme === 'dark')) {
    await workspaceTheme(page, theme);
  }
  await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}-theme\\b`));
  await expect(page.locator('body')).toHaveClass(new RegExp(`\\b${theme}-theme\\b`));
}

for (const theme of themes) {
  for (const viewport of viewports) {
    test(`anonymous empty login visual baseline: ${theme} ${viewport.width}x${viewport.height}`, async ({browser}, testInfo) => {
      const context = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
        locale: 'en-US',
        timezoneId: 'UTC',
        reducedMotion: 'reduce',
      });
      try {
        const page = await context.newPage();
        await page.addInitScript(selectedTheme => localStorage.setItem('zwei_theme', selectedTheme), theme);
        // The baseline is the explicitly enabled OTP surface; availability
        // itself is verified against the real backend in otp-session.spec.ts.
        await page.route('**/api/auth/v3/login/code/availability', route => route.fulfill({status: 200, json: {enabled: true}}));
        await page.goto('/login');
        await expect(page).toHaveURL(/\/login$/);
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}-theme\\b`));
        await expect(page.locator('body')).toHaveClass(new RegExp(`\\b${theme}-theme\\b`));

        const card = page.locator('.auth-card');
        const form = card.locator('form.auth-form');
        const email = form.locator('input[formControlName="email"]');
        const password = form.locator('input[formControlName="password"]');
        const submit = form.getByRole('button', {name: 'Send sign-in code'});
        await expect(card.getByText('Welcome back')).toBeVisible();
        await expect(card.getByRole('heading', {name: 'Sign in to zwei'})).toBeVisible();
        await expect(card.getByText('Your private conversations are waiting for you.')).toBeVisible();
        await expect(card.getByText("Don't have an account?")).toBeVisible();
        await expect(card.getByRole('link', {name: 'Create one'})).toBeVisible();
        await expect(form).toBeVisible();
        await expect(form.locator('mat-form-field')).toHaveCount(1);
        await expect(form.getByText('Email address')).toBeVisible();
        await expect(email).toBeVisible();
        await expect(password).toHaveCount(0);
        await expect(card.getByRole('button', {name: 'Use password'})).toBeVisible();
        await expect(email).toHaveValue('');
        await expect(submit).toBeVisible();
        await expect(submit).toBeDisabled();
        await expect(form).toHaveAttribute('aria-busy', 'false');
        await expect(page.locator('.auth-loading')).toHaveCount(0);
        await expect(workspaceProfile(page)).toHaveCount(0);
        await page.evaluate(() => document.fonts.ready);
        const loadedFonts = await page.evaluate(() => Array.from(document.fonts)
          .filter(face => face.status === 'loaded').map(face => face.family));
        expect(loadedFonts).toContain('Manrope');

        const metrics = await page.evaluate(() => {
          const element = (selector: string): HTMLElement => {
            const found = document.querySelector<HTMLElement>(selector);
            if (!found) throw new Error(`Missing login element: ${selector}`);
            return found;
          };
          const box = (node: Element) => {
            const {left, top, right, bottom, width, height} = node.getBoundingClientRect();
            return {left, top, right, bottom, width, height};
          };
          const color = (value: string): [number, number, number, number] => {
            const channels = value.match(/[\d.]+/g)?.map(Number);
            if (!channels || channels.length < 3) throw new Error(`Unexpected color: ${value}`);
            return [channels[0], channels[1], channels[2], channels[3] ?? 1];
          };
          const luminance = (rgb: number[]) => rgb.slice(0, 3)
            .map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
            .reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
          const pageBackdrop = color(getComputedStyle(element('.auth-page')).backgroundColor);
          const surface = color(getComputedStyle(element('.auth-card')).backgroundColor);
          const foreground = color(getComputedStyle(element('.auth-intro h1')).color);
          const fg = luminance(foreground);
          const gradientColors = getComputedStyle(element('.auth-page')).backgroundImage.match(/rgba?\([\d., ]+\)/g)?.map(color) ?? [];
          const pageBackdrops = [pageBackdrop, ...gradientColors.map(gradient => {
            const alpha = gradient[3] + pageBackdrop[3] * (1 - gradient[3]);
            return [0, 1, 2].map(index => alpha === 0 ? 0 : (gradient[index] * gradient[3] + pageBackdrop[index] * pageBackdrop[3] * (1 - gradient[3])) / alpha).concat(alpha);
          })];
          const titleContrasts = pageBackdrops.map(backdrop => {
            const background = surface.slice(0, 3).map((channel, index) => channel * surface[3] + backdrop[index] * (1 - surface[3]));
            const backgroundLuminance = luminance(background);
            return (Math.max(fg, backgroundLuminance) + .05) / (Math.min(fg, backgroundLuminance) + .05);
          });
          const buttonElement = element('.submit-button');
          const buttonLabel = buttonElement.querySelector<HTMLElement>('.mdc-button__label');
          if (!buttonLabel) throw new Error('Missing sign-in button label');
          const buttonBackground = getComputedStyle(buttonElement).backgroundColor;
          const buttonBackgroundLuminance = luminance(color(buttonBackground));
          const buttonForeground = getComputedStyle(buttonLabel).color;
          const buttonForegroundLuminance = luminance(color(buttonForeground));
          const fieldNodes = Array.from(document.querySelectorAll<HTMLElement>('.auth-form mat-form-field'));
          return {
            viewport: {width: innerWidth, height: innerHeight},
            overflow: [document.documentElement.scrollWidth - document.documentElement.clientWidth, document.body.scrollWidth - document.body.clientWidth],
            page: box(element('.auth-page')),
            card: box(element('.auth-card')),
            form: box(element('.auth-form')),
            button: box(element('.submit-button')),
            fields: fieldNodes.map(field => ({
              field: box(field),
              wrapper: box(field.querySelector('.mat-mdc-text-field-wrapper') ?? field),
              input: box(field.querySelector('input') ?? field),
              border: getComputedStyle(field.querySelector('.mdc-notched-outline__leading') ?? field).borderColor,
              surface: getComputedStyle(field.querySelector('.mat-mdc-text-field-wrapper') ?? field).backgroundColor,
            })),
            cardStyle: {
              background: getComputedStyle(element('.auth-card')).backgroundColor,
              borderStyle: getComputedStyle(element('.auth-card')).borderTopStyle,
              borderWidth: getComputedStyle(element('.auth-card')).borderTopWidth,
              borderColor: getComputedStyle(element('.auth-card')).borderTopColor,
            },
            titleColor: getComputedStyle(element('.auth-intro h1')).color,
            titleContrast: Math.min(...titleContrasts),
            buttonBackground,
            buttonForeground,
            buttonOpacity: getComputedStyle(buttonElement).opacity,
            buttonLabelOpacity: getComputedStyle(buttonLabel).opacity,
            buttonLabel: box(buttonLabel),
            buttonContrast: (Math.max(buttonBackgroundLuminance, buttonForegroundLuminance) + .05) / (Math.min(buttonBackgroundLuminance, buttonForegroundLuminance) + .05),
          };
        });
        const label = `${theme} ${viewport.width}x${viewport.height}: ${JSON.stringify(metrics)}`;
        expect(metrics.viewport, label).toEqual(viewport);
        await expect(page.locator('.brand-mark')).toHaveCount(1);
        await expect(page.locator('#login-title img')).toHaveCount(0);
        for (const overflow of metrics.overflow) expect(overflow, label).toBeLessThanOrEqual(1);
        expect(metrics.page.left, label).toBeGreaterThanOrEqual(0);
        expect(metrics.page.right, label).toBeLessThanOrEqual(viewport.width + 1);
        expect(metrics.card.width, label).toBeGreaterThan(300);
        expect(metrics.card.width, label).toBeLessThanOrEqual(440);
        expect(metrics.card.left, label).toBeGreaterThanOrEqual(0);
        expect(metrics.card.right, label).toBeLessThanOrEqual(viewport.width + 1);
        expect(metrics.card.top, label).toBeGreaterThanOrEqual(64);
        expect(metrics.card.bottom, label).toBeLessThanOrEqual(viewport.height + 1);
        expect(Math.abs((metrics.card.left + metrics.card.right) / 2 - viewport.width / 2), label).toBeLessThanOrEqual(2);
        if (viewport.width > 600) {
          expect(Math.abs((metrics.card.top + metrics.card.bottom) / 2 - (metrics.page.top + metrics.page.bottom) / 2), label).toBeLessThanOrEqual(2);
        } else {
          expect(metrics.card.top, label).toBeGreaterThanOrEqual(metrics.page.top + 24);
        }
        expect(metrics.cardStyle.borderStyle, label).toBe('solid');
        expect(metrics.cardStyle.borderWidth, label).toBe('1px');
        expect(metrics.cardStyle.borderColor, label).toBe(theme === 'dark' ? 'rgb(48, 70, 94)' : 'rgb(207, 217, 232)');
        expect(metrics.cardStyle.background, label).toBe(theme === 'dark' ? 'rgb(34, 41, 47)' : 'rgb(255, 255, 255)');
        expect(metrics.titleColor, label).toBe(theme === 'dark' ? 'rgb(241, 245, 249)' : 'rgb(23, 28, 43)');
        expect(metrics.titleContrast, label).toBeGreaterThanOrEqual(4.5);
        expect(metrics.buttonBackground, label).toBe('rgb(102, 112, 133)');
        expect(metrics.buttonForeground, label).toBe('rgb(255, 255, 255)');
        expect(metrics.buttonOpacity, label).toBe('1');
        expect(metrics.buttonLabelOpacity, label).toBe('1');
        expect(metrics.buttonContrast, label).toBeGreaterThanOrEqual(4.5);
        expect(metrics.buttonLabel.width, label).toBeGreaterThan(0);
        expect(metrics.buttonLabel.height, label).toBeGreaterThan(0);
        expect(metrics.buttonLabel.left, label).toBeGreaterThanOrEqual(metrics.button.left);
        expect(metrics.buttonLabel.right, label).toBeLessThanOrEqual(metrics.button.right);
        expect(metrics.buttonLabel.top, label).toBeGreaterThanOrEqual(metrics.button.top);
        expect(metrics.buttonLabel.bottom, label).toBeLessThanOrEqual(metrics.button.bottom);
        expect(metrics.fields, label).toHaveLength(1);
        for (const field of metrics.fields) {
          expect(field.field.width, label).toBeGreaterThan(250);
          expect(Math.abs(field.field.width - metrics.form.width), label).toBeLessThanOrEqual(1);
          expect(field.field.left, label).toBeGreaterThanOrEqual(metrics.card.left + 1);
          expect(field.field.right, label).toBeLessThanOrEqual(metrics.card.right - 1);
          expect(field.wrapper.left, label).toBeGreaterThanOrEqual(field.field.left - 1);
          expect(field.wrapper.right, label).toBeLessThanOrEqual(field.field.right + 1);
          expect(field.input.left, label).toBeGreaterThanOrEqual(field.wrapper.left);
          expect(field.input.right, label).toBeLessThanOrEqual(field.wrapper.right + 1);
          expect(field.border, label).toBe(theme === 'dark' ? 'rgb(131, 151, 173)' : 'rgb(111, 107, 102)');
          expect(field.surface, label).toBe(theme === 'dark' ? 'rgb(25, 31, 36)' : 'rgb(250, 249, 246)');
        }
        expect(metrics.button.left, label).toBeGreaterThanOrEqual(metrics.form.left - 1);
        expect(metrics.button.right, label).toBeLessThanOrEqual(metrics.form.right + 1);
        expect(metrics.button.top, label).toBeGreaterThanOrEqual(metrics.fields[0].field.bottom - 1);
        expect(metrics.button.bottom, label).toBeLessThanOrEqual(metrics.card.bottom - 1);

        const name = `login-empty-${theme}-${viewport.width}x${viewport.height}.png`;
        const capture = {animations: 'disabled', caret: 'hide', fullPage: false} as const;
        await page.screenshot({...capture, path: testInfo.outputPath(`diagnostic-${name}`)});
        await expect(page).toHaveScreenshot(name, capture);

        // Keyboard focus remains independently visible; don't include it in the empty-state pixels.
        await page.keyboard.press('Tab');
        await expect(page.getByRole('link', {name: 'zwei home'})).toBeFocused();
        const outline = await page.getByRole('link', {name: 'zwei home'}).evaluate(link => ({
          style: getComputedStyle(link).outlineStyle,
          width: getComputedStyle(link).outlineWidth,
        }));
        expect(outline).toEqual({style: 'solid', width: '3px'});
      } finally {
        await context.close();
      }
    });
  }
}

test('stable authenticated Home, search, and group-create visual baselines', async ({browser}, testInfo) => {
  test.setTimeout(120_000);
  const contextOptions = {
    viewport: viewports[0],
    deviceScaleFactor: 1,
    locale: 'en-US',
    timezoneId: 'UTC',
    reducedMotion: 'reduce',
  } as const;
  const context = await browser.newContext(contextOptions);
  try {
    const page = await context.newPage();
    await registerBaselineUser(page, `visual-baseline-owner-${crypto.randomUUID()}@example.test`, 'Baseline Owner');
    await expect(page.getByRole('heading', {name: 'Your messages, your space'})).toBeVisible();
    const capture = {animations: 'disabled', caret: 'hide', fullPage: false} as const;
    const saveAndCompare = async (state: string, theme: typeof themes[number], viewport: typeof viewports[number]) => {
      const name = `${state}-${theme}-${viewport.width}x${viewport.height}.png`;
      if (state === 'home-empty') {
        const outline = await page.locator('.search-field .mdc-notched-outline').evaluate(element => {
          const notch = element.querySelector('.mdc-notched-outline__notch');
          const edge = element.querySelector('.mdc-notched-outline__trailing');
          if (!notch || !edge) throw new Error('Home search outline is missing a segment');
          const notchStyle = getComputedStyle(notch);
          const edgeStyle = getComputedStyle(edge);
          return {
            notchTop: notchStyle.borderTopColor,
            notchBottom: notchStyle.borderBottomColor,
            notchLeft: notchStyle.borderLeftColor,
            edgeTop: edgeStyle.borderTopColor,
            edgeBottom: edgeStyle.borderBottomColor,
          };
        });
        expect(outline.notchTop, `${theme}/${viewport.width}px search notch top must match its outline`).toBe(outline.edgeTop);
        expect(outline.notchBottom, `${theme}/${viewport.width}px search notch bottom must match its outline`).toBe(outline.edgeBottom);
        expect(outline.notchLeft, `${theme}/${viewport.width}px search notch must not show a vertical seam`).toBe('rgba(0, 0, 0, 0)');
      }
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({path: testInfo.outputPath(`diagnostic-${name}`), ...capture});
      // Hosted Chromium rasterizes one antialiased pixel differently on the light desktop moon icon.
      const maxDiffPixels = name === 'search-open-light-1440x900.png' ? 1 : 0;
      await expect(page).toHaveScreenshot(name, {...capture, maxDiffPixels});
    };

    for (const theme of themes) {
      for (const viewport of viewports) {
        await page.setViewportSize(viewport);
        await selectBaselineTheme(page, theme);
        if (viewport.width <= 760) {
          const rail = page.locator('.conversation-rail');
          const archive = rail.getByRole('button', {name: 'Archived', exact: true});
          await expect(archive).toBeVisible();
          await expect(archive).toBeInViewport({ratio: 1});
          expect(await archive.evaluate(button => button.getBoundingClientRect().top >=
            document.querySelector('.people-list')!.getBoundingClientRect().bottom - 1)).toBe(true);
          await expect(rail.locator('.people-list')).toBeVisible();
          await expect(rail.locator('.people-list .person-option')).toHaveCount(0);
        } else {
          await expect(page.getByRole('heading', {name: 'Your messages, your space'})).toBeVisible();
        }
        await expect(page.locator('.conversation-rail .people-list .empty-rail > span')).toHaveText('No conversations yet.');
        await saveAndCompare('home-empty', theme, viewport);
        const nav = page.getByRole('navigation', {name: 'Workspace'});
        await expect(nav).toBeInViewport({ratio: 1});
        const shell = await nav.evaluate(element => {
          const bounds = element.getBoundingClientRect();
          const list = document.querySelector('.conversation-rail')!.getBoundingClientRect();
          const thread = document.querySelector('.chat-panel')!.getBoundingClientRect();
          const targets = Array.from(element.querySelectorAll('button')).filter(button => button.checkVisibility())
            .map(button => button.getBoundingClientRect());
          return {
            separate: innerWidth <= 760 ? bounds.top >= list.bottom - 1 :
              bounds.right <= list.left + 1 && list.right <= thread.left + 1 && Math.abs(list.top - thread.top) <= 1,
            usable: targets.length === (innerWidth <= 760 ? 4 : 6) && targets.every(rect => rect.width >= 44 && rect.height >= 44),
          };
        });
        expect(shell).toEqual({separate: true, usable: true});
        if (viewport.width === 390) {
          await page.locator('app-home').evaluate(el => el.style.setProperty('--workspace-safe-bottom', '34px'));
          await expect(page.locator('app-workspace-navigation')).toHaveCSS('padding-bottom', '42px');
          await expect.poll(() => nav.evaluate(element => {
            const last = element.querySelector('button:last-child')!.getBoundingClientRect();
            return innerHeight - last.bottom;
          })).toBeGreaterThanOrEqual(42);
          await page.screenshot({path: testInfo.outputPath(`safe-area-${theme}.png`)});
          await page.locator('app-home').evaluate(el => el.style.removeProperty('--workspace-safe-bottom'));
          await expect(page.locator('app-workspace-navigation')).toHaveCSS('padding-bottom', '8px');
        }
        let resume!: () => void;
        const hold = new Promise<void>(resolve => { resume = resolve; });
        await page.route(/\/api\/chat\/calls\?(?!badge)/, async route => {
          await hold;
          await route.continue();
        }, {times: 1});
        await nav.getByRole('button', {name: /^Calls/}).click();
        const loading = page.locator('.past-calls .compact-loading');
        try {
          await expect(loading).toBeVisible();
          expect(await loading.evaluate(row => {
            const spinner = row.querySelector('app-loading-spinner')!.getBoundingClientRect();
            const box = row.getBoundingClientRect();
            return spinner.width <= 28 && spinner.height <= 28 && spinner.top >= box.top + 16 &&
              Math.abs(spinner.top + spinner.height / 2 - box.top - box.height / 2) <= 1;
          })).toBe(true);
          await page.screenshot({path: testInfo.outputPath(`calls-loading-${theme}-${viewport.width}.png`)});
        } finally { resume(); }
        await expect(loading).toBeHidden();
        if (viewport.width > 760) {
          await nav.getByRole('button', {name: 'Zwei home'}).click();
          await expect(nav.getByRole('button', {name: 'Chats'})).toHaveAttribute('aria-current', 'page');
          await expect(page.getByRole('menu')).toHaveCount(0);
        }
        await nav.getByRole('button', {name: 'People'}).click();
        await page.getByPlaceholder('Name or email').fill('E2E Admin');
        await expect(page.getByRole('button', {name: 'Message E2E Admin', exact: true})).toBeVisible();
        await nav.getByRole('button', {name: 'Profile', exact: true}).click();
        const profile = page.locator('.conversation-rail .profile-page');
        await expect(profile.locator('.identity strong')).not.toBeEmpty();
        await expect(profile.locator('.profile-details')).toBeVisible();
        await expect(nav.locator('app-avatar')).toHaveCount(0);
        await expect(profile.locator('.identity app-avatar')).toHaveCount(1);
        const profileIcon = nav.getByRole('button', {name: 'Profile', exact: true}).locator('zwei-icon path');
        await expect(profileIcon).toHaveAttribute('fill', 'none');
        await expect(profileIcon).toHaveAttribute('stroke', 'currentColor');
        await expect(nav.getByRole('button', {name: 'Chats', exact: true}).locator('zwei-icon path')).toHaveAttribute('fill', 'none');
        const selected = nav.getByRole('button', {name: 'Profile', exact: true});
        if (viewport.width === 390) {
          await expect(selected.locator('.destination')).toHaveCSS('opacity', '1');
          await expect(nav.getByRole('button', {name: 'Chats', exact: true}).locator('.destination')).toHaveCSS('opacity', '0');
          await expect.poll(() => selected.evaluate(button => button.clientWidth >
            (button.parentElement?.querySelector('button:not([aria-current]):has(.destination)')?.clientWidth ?? Infinity)
            && button.scrollWidth <= button.clientWidth)).toBe(true);
        } else {
          expect(await selected.evaluate(button => getComputedStyle(button, '::after').height)).toBe('3px');
        }
        expect(await nav.evaluate(element => Array.from(element.querySelectorAll('button:has(svg)')).filter(button => button.checkVisibility()).every(button =>
          getComputedStyle(button.querySelector('svg')!).fill === getComputedStyle(button).color
        ))).toBe(true);
        expect(await profile.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        await page.screenshot({path: testInfo.outputPath(`me-${theme}-${viewport.width}.png`)});
        await profile.getByRole('button', {name: 'Alerts'}).click();
        await expect(profile.getByRole('heading', {name: 'Alerts'})).toBeVisible();
        await expect(profile.locator('.profile-details')).toBeHidden();
        await profile.getByRole('button', {name: 'Calls'}).click();
        await expect(profile.getByText('Defaults for your next call', {exact: false})).toBeVisible();
        await profile.getByRole('button', {name: 'Account', exact: true}).click();
        await profile.getByRole('button', {name: 'Back to chats'}).click();
        await expect(nav.getByRole('button', {name: 'Chats'})).toHaveAttribute('aria-current', 'page');

        const search = page.getByPlaceholder('Name or email');
        await expect(search).toHaveValue('');
        await search.fill('E2E Admin');
        const result = page.getByRole('button', {name: 'Start a conversation with E2E Admin'});
        await expect(result).toBeVisible();
        await expect(result.locator('small')).toHaveText('e2e-admin@example.test');
        await expect(page.locator('.search-field .mat-mdc-text-field-wrapper')).toHaveCSS('background-color',
          theme === 'dark' ? 'rgb(23, 31, 30)' : 'rgb(244, 246, 239)');
        await expect(page.locator('.search-results')).toHaveCSS('background-color',
          theme === 'dark' ? 'rgb(32, 44, 42)' : 'rgb(255, 255, 255)');
        await expect(search).toBeFocused();
        await expect(search.locator('xpath=ancestor::mat-form-field')).toHaveClass(/mat-focused/);
        const focusedSearchOutline = await search.evaluate(input => {
          const field = input.closest('mat-form-field');
          const outline = field?.querySelector<HTMLElement>('.mdc-notched-outline');
          const bounds = outline?.getBoundingClientRect();
          const style = outline && getComputedStyle(outline);
          const paintedSegments = Array.from(outline?.querySelectorAll<HTMLElement>('.mdc-notched-outline__leading, .mdc-notched-outline__trailing') ?? []).map(segment => {
            const segmentStyle = getComputedStyle(segment);
            return {widths: [segmentStyle.borderTopWidth, segmentStyle.borderRightWidth, segmentStyle.borderBottomWidth, segmentStyle.borderLeftWidth], colors: [segmentStyle.borderTopColor, segmentStyle.borderRightColor, segmentStyle.borderBottomColor, segmentStyle.borderLeftColor]};
          });
          return {focused: field?.classList.contains('mat-focused'), visible: !!bounds && bounds.width > 0 && bounds.height > 0 && style?.visibility === 'visible', paintedSegments};
        });
        expect(focusedSearchOutline.focused, `${theme}/${viewport.width}px search field focus class`).toBeTruthy();
        expect(focusedSearchOutline.visible, `${theme}/${viewport.width}px search outline visibility`).toBeTruthy();
        expect(focusedSearchOutline.paintedSegments.length).toBeGreaterThan(0);
        expect(focusedSearchOutline.paintedSegments.some(segment => segment.widths.some((width, index) => Number.parseFloat(width) > 0 && segment.colors[index] !== 'rgba(0, 0, 0, 0)')), `${theme}/${viewport.width}px search focus outline has a visible border`).toBeTruthy();
        await saveAndCompare('search-open', theme, viewport);

        await search.clear();
        await page.getByRole('button', {name: 'Start a conversation', exact: true}).click();
        const sheet = page.getByRole('dialog', {name: 'Start a conversation'});
        await expect(sheet).toBeInViewport({ratio: 1});
        await page.screenshot({path: testInfo.outputPath(`start-${theme}-${viewport.width}.png`)});
        await sheet.getByRole('button', {name: 'New group'}).click();
        await page.getByRole('button', {name: 'Back to start a conversation'}).click();
        await expect(sheet).toBeVisible();
        await sheet.getByRole('button', {name: 'New group'}).click();
        const card = page.locator('.group-create-card');
        await expect(card.getByLabel('Group name')).toBeVisible();
        await saveAndCompare('group-create-empty', theme, viewport);

        await card.getByLabel('Group name').fill('   ');
        await card.getByRole('button', {name: 'Create group'}).click();
        await expect(card.getByRole('alert')).toHaveText('Enter a group name.');
        await saveAndCompare('group-create-validation', theme, viewport);

        await card.getByLabel('Group name').fill('Baseline planning');
        await expect(card.getByRole('alert')).toHaveCount(0);
        await saveAndCompare('group-create-filled', theme, viewport);
        await page.getByRole('button', {name: 'Cancel'}).click();
        await expect(card).toHaveCount(0);
      }
    }

  } finally {
    await context.close();
  }
});
