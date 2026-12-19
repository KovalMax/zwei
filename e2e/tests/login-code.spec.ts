import {createHash} from 'node:crypto';
import {Browser, BrowserContext, expect, Page, test, TestInfo} from '@playwright/test';

// Request, code entry, invalid-code, password fallback and KYC password states
// are checked in both themes at wide, desktop, medium and mobile sizes.
// Transport is deterministic here; real delivery and session issuance require
// the separate integrated OTP acceptance flow.
test.use({trace: 'off'});
const chat = process.env.BASE_URL ?? 'https://chat.localhost';
const admin = process.env.ADMIN_BASE_URL ?? 'https://kyc.localhost';
const viewports = [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}];
const testChallengeId = Buffer.alloc(32, 1).toString('base64url');
const testBootstrapId = '00000000-0000-4000-8000-000000000005';
const testScopeHex = createHash('sha256').update(Buffer.concat([
  Buffer.from('zwei/browser-cookie-bootstrap\0'),
  Buffer.from(testBootstrapId.replaceAll('-', ''), 'hex'),
])).digest().subarray(0, 16).toString('hex');
const testScopeId = `${testScopeHex.slice(0, 8)}-${testScopeHex.slice(8, 12)}-${testScopeHex.slice(12, 16)}-${testScopeHex.slice(16, 20)}-${testScopeHex.slice(20)}`;
const testPendingOtp = {
  scopeId: testScopeId,
  binding: null,
  pending: {
    requestId: '00000000-0000-4000-8000-000000000002',
    browserId: '00000000-0000-4000-8000-000000000003',
    generation: '00000000-0000-4000-8000-000000000004',
    purpose: 'otp',
    phase: 'dispatched',
    challengeId: testChallengeId,
    deviceId: 'device-123',
  },
  retiring: [],
};
const testIntentKey = 'zwei.auth.v3.session:https://auth.localhost';

async function seedPendingOtp(page: Page, theme: string, failWrites = false): Promise<void> {
  await page.addInitScript(({theme, intentKey, intent, bootstrapId, failWrites}) => {
    localStorage.setItem('zwei_theme', theme);
    localStorage.setItem(intentKey, JSON.stringify(intent));
    localStorage.setItem('zwei.auth.v3.bootstrap:https://auth.localhost', bootstrapId);
    if (failWrites) {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key: string, value: string) {
        if (this === localStorage && key === intentKey) throw new DOMException('Unavailable', 'SecurityError');
        return write.call(this, key, value);
      };
    }
  }, {theme, intentKey: testIntentKey, intent: testPendingOtp, bootstrapId: testBootstrapId, failWrites});
}

async function newBrowserContext(browser: Browser, options: Parameters<Browser['newContext']>[0]): Promise<BrowserContext> {
  const context = await browser.newContext(options);
  await context.route('**/api/auth/v3/readiness', route => route.fulfill({status: 200, json: {ready: true}}));
  await context.route('**/api/auth/v3/cookies/**', async route => {
    const corsHeaders = {
      'access-control-allow-origin': chat,
      'access-control-allow-credentials': 'true',
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': route.request().headers()['access-control-request-headers'] ?? 'content-type',
    };
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({status: 204, headers: corsHeaders});
      return;
    }
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/cookies/bootstrap')) {
      const {bootstrap_id: bootstrapId} = route.request().postDataJSON() as {bootstrap_id: string};
      const domain = Buffer.from('zwei/browser-cookie-bootstrap\0');
      const idBytes = Buffer.from(bootstrapId.replaceAll('-', ''), 'hex');
      const scopeBytes = createHash('sha256').update(Buffer.concat([domain, idBytes])).digest().subarray(0, 16);
      const hex = scopeBytes.toString('hex');
      const scopeId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      await route.fulfill({status: 200, headers: corsHeaders, json: {scope_id: scopeId}});
    } else if (path.endsWith('/cookies/confirm') || path.endsWith('/cookies/retire/confirm') ||
      path.endsWith('/cookies/retire/expired') || path.endsWith('/cookies/scope/conflict')) {
      await route.fulfill({status: 204, headers: corsHeaders});
    } else if (path.endsWith('/cookies/reserve') || path.endsWith('/cookies/retire')) {
      await route.fulfill({status: path.endsWith('/cookies/reserve') ? 201 : 200, headers: corsHeaders, json: {deadline: new Date(Date.now() + 60_000).toISOString()}});
    } else if (path.endsWith('/cookies/observe')) {
      await route.fulfill({status: 200, headers: corsHeaders, json: {newly_observed: true}});
    } else if (path.endsWith('/cookies/status')) {
      await route.fulfill({status: 200, headers: corsHeaders, json: {pending: 0, unseen: 0, observed: 0, deleting: 0}});
    } else if (path.endsWith('/cookies/request/status')) {
      await route.fulfill({status: 200, headers: corsHeaders, json: {state: 'unavailable'}});
    } else {
      await route.fulfill({status: 204, headers: corsHeaders});
    }
  });
  return context;
}

async function capture(page: Page, info: TestInfo, name: string): Promise<void> {
  const card = page.locator('.auth-card');
  await expect(card).toBeVisible();
  await page.locator('.auth-page').evaluate(element => { element.scrollTop = 0; });
  const metrics = await page.evaluate(() => {
    const card = document.querySelector<HTMLElement>('.auth-card');
    if (!card) throw new Error('Missing card');
    const cardRect = card.getBoundingClientRect();
    const page = document.querySelector<HTMLElement>('.auth-page');
    if (!page) throw new Error('Missing auth scroll region');
    const pageRect = page.getBoundingClientRect();
    const disabledSubmit = card.querySelector<HTMLButtonElement>('.submit-button:disabled');
    const disabledStyle = disabledSubmit ? getComputedStyle(disabledSubmit) : null;
    const controls = Array.from(card.querySelectorAll<HTMLElement>('input, button, a')).filter(element => {
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }).map(element => {
      const rect = element.getBoundingClientRect();
      return {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom};
    });
    const flowItems = Array.from(card.children).filter(element => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none';
    }).map(element => {
      const rect = element.getBoundingClientRect();
      return {tag: element.tagName, className: element.className, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom};
    });
    const title = card.querySelector<HTMLElement>('h1');
    if (!title) throw new Error('Missing heading');
    const color = (value: string): number[] => (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
    const luminance = (rgb: number[]) => rgb.map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
    const fg = luminance(color(getComputedStyle(title).color));
    const bg = luminance(color(getComputedStyle(card).backgroundColor));
    const actionContrasts = Array.from(card.querySelectorAll<HTMLButtonElement>('.auth-text-action:not(:disabled)')).map(button => {
      const foreground = luminance(color(getComputedStyle(button).color));
      return {label: button.textContent?.trim(), ratio: (Math.max(foreground, bg) + .05) / (Math.min(foreground, bg) + .05)};
    });
    const disabledForeground = disabledStyle ? luminance(color(disabledStyle.color)) : 0;
    const disabledBackground = disabledStyle ? luminance(color(disabledStyle.backgroundColor)) : 0;
    return {width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth,
      loading: !!card.querySelector('.auth-loading'), card: {left: cardRect.left, right: cardRect.right, top: cardRect.top, bottom: cardRect.bottom},
      scrollRegion: {top: pageRect.top, bottom: pageRect.bottom,
        scrollTop: page.scrollTop, scrollHeight: page.scrollHeight, clientHeight: page.clientHeight,
        scrollWidth: page.scrollWidth, clientWidth: page.clientWidth},
      controls, flowItems, actionContrasts, contrast: (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05),
      disabledSubmitContrast: disabledStyle ? (Math.max(disabledForeground, disabledBackground) + .05) /
        (Math.min(disabledForeground, disabledBackground) + .05) : null};
  });
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.width + 1);
  expect(metrics.card.left).toBeGreaterThanOrEqual(-1);
  expect(metrics.card.right).toBeLessThanOrEqual(metrics.width + 1);
  if (metrics.loading && metrics.width >= 1024) {
    const spinner = await page.locator('.auth-loading app-loading-spinner').boundingBox();
    const intro = await page.locator('.auth-intro').boundingBox();
    expect(spinner!.y).toBeGreaterThanOrEqual(metrics.card.top);
    expect(spinner!.y + spinner!.height).toBeLessThanOrEqual(intro!.y);
    expect(metrics.card.top).toBeGreaterThanOrEqual(metrics.scrollRegion.top - 1);
    expect(metrics.card.bottom).toBeLessThanOrEqual(metrics.scrollRegion.bottom + 1);
  }
  expect(metrics.scrollRegion.scrollWidth).toBeLessThanOrEqual(metrics.scrollRegion.clientWidth + 1);
  if (metrics.disabledSubmitContrast !== null) expect(metrics.disabledSubmitContrast).toBeGreaterThanOrEqual(4.5);
  expect(metrics.contrast).toBeGreaterThanOrEqual(4.5);
  for (const action of metrics.actionContrasts) expect(action.ratio, action.label).toBeGreaterThanOrEqual(4.5);
  for (const control of metrics.controls) {
    expect(control.left).toBeGreaterThanOrEqual(metrics.card.left - 1);
    expect(control.right).toBeLessThanOrEqual(metrics.card.right + 1);
  }
  for (let i = 0; i < metrics.controls.length; i++) for (let j = i + 1; j < metrics.controls.length; j++) {
    const a = metrics.controls[i], b = metrics.controls[j];
    expect(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top).toBe(true);
  }
  for (let i = 0; i < metrics.flowItems.length; i++) for (let j = i + 1; j < metrics.flowItems.length; j++) {
    const a = metrics.flowItems[i], b = metrics.flowItems[j];
    expect(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top,
      `${a.tag}.${a.className} overlaps ${b.tag}.${b.className}`).toBe(true);
  }
  for (const notice of metrics.flowItems.filter(item => item.tag === 'APP-NOTICE')) {
    const form = metrics.flowItems.find(item => item.tag === 'FORM' && item.className.toString().includes('auth-form'));
    if (form && notice.bottom <= form.top) expect(form.top - notice.bottom, 'notice-to-form gap').toBeGreaterThanOrEqual(8);
  }
  await page.screenshot({path: info.outputPath(`${name}.png`)});
  const last = card.getByRole('link', {name: 'Create one'});
  if (await last.count()) {
    await page.locator('.auth-page').evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(last).toBeInViewport();
    const end = await page.evaluate(() => {
      const card = document.querySelector<HTMLElement>('.auth-card')!;
      const region = document.querySelector<HTMLElement>('.auth-page')!;
      return {cardBottom: card.getBoundingClientRect().bottom, regionBottom: region.getBoundingClientRect().bottom,
        scrollTop: region.scrollTop, scrollHeight: region.scrollHeight, clientHeight: region.clientHeight};
    });
    expect(end.scrollTop + end.clientHeight).toBeGreaterThanOrEqual(end.scrollHeight - 1);
    expect(end.cardBottom).toBeLessThanOrEqual(end.regionBottom + 1);
    await page.screenshot({path: info.outputPath(`${name}-end.png`)});
    await page.locator('.auth-page').evaluate(element => { element.scrollTop = 0; });
  }
}

test('one sign-in action recovers multiple revoked cookies when the browser is full', async ({browser}, info) => {
  const context = await newBrowserContext(browser, {viewport: {width: 390, height: 844}});
  try {
    const page = await context.newPage();
    const retiring = ['1', '2'].map(value => `__Host-zwei_v3_refresh_${value.repeat(32)}`);
    await page.addInitScript(({key, scopeId, bootstrapId, retiring}) => {
      localStorage.setItem('zwei.auth.v3.bootstrap:https://auth.localhost', bootstrapId);
      localStorage.setItem(key, JSON.stringify({scopeId, binding: null, pending: null, retiring}));
    }, {key: testIntentKey, scopeId: testScopeId, bootstrapId: testBootstrapId, retiring});
    const attempts: string[] = [];
    const headers = {'access-control-allow-origin': chat, 'access-control-allow-credentials': 'true'};
    await page.route('**/api/auth/v3/login/code/availability', route => route.fulfill({json: {enabled: false}}));
    await page.route('**/api/auth/v3/cookies/reserve', route => {
      if (route.request().method() === 'OPTIONS') return route.fallback();
      attempts.push('reserve');
      if (attempts.length < 5) return route.fulfill({status: 431, headers, json: {reason: 'browser_cookie_capacity'}});
      return route.fallback();
    });
    await page.route('**/api/auth/v3/cookies/retire/confirm', route => {
      if (route.request().method() === 'OPTIONS') return route.fallback();
      attempts.push(route.request().postDataJSON().cookie_name);
      return route.fallback();
    });
    await page.route('**/api/auth/v3/login', route => {
      attempts.push('login');
      return route.fulfill({status: 401, headers, json: {error: 'invalid credentials'}});
    });

    await page.goto(`${chat}/login`);
    await expect(page.getByRole('button', {name: /recover sign-in capacity|retry session/i})).toHaveCount(0);
    await page.getByLabel('Email address').fill('person@example.test');
    await page.getByLabel('Password').fill('Password123!');
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    await expect(page.locator('.auth-request-error [role="alert"]')).toContainText('Email or password is incorrect.');
    expect(attempts).toEqual(['reserve', retiring[0], 'reserve', retiring[1], 'reserve', 'login']);
    await capture(page, info, 'sign-in-after-capacity-recovery');
  } finally {
    await context.close();
  }
});

for (const theme of ['light', 'dark']) for (const viewport of viewports) {
  for (const failure of [
    {status: 409, reason: 'client_upgrade_required', text: 'app needs an update', verificationText: 'app needs an update'},
    {status: 409, reason: 'browser_cookie_ledger_capacity', text: 'clearing cookies or using another browser will not resolve it', verificationText: 'configured browser-session capacity'},
    {status: 431, reason: 'browser_cookie_capacity', text: 'sign you in on this device', verificationText: 'temporarily unavailable'},
  ]) {
    test(`independent session ${failure.reason} warnings ${theme} ${viewport.width}`, async ({browser}, info) => {
      const routes = async (page: Page) => {
        await page.route('**/api/auth/v3/login/code/availability', route => route.fulfill({status: 200, json: {enabled: true}}));
        await page.route('**/api/auth/v3/login/code/request', route => route.fulfill({status: 202, json: {challenge_id: testChallengeId}}));
        await page.route('**/api/auth/v3/login/code/verify', route => route.fulfill({status: failure.status, json: {reason: failure.reason}}));
        await page.route('**/api/auth/v3/login', route => {
          expect(route.request().postDataJSON()).toEqual(expect.objectContaining({
            scope_id: expect.any(String), request_id: expect.any(String), browser_id: expect.any(String),
            generation: expect.any(String), email: 'person@example.test', password: 'Password123!',
            device_id: expect.any(String),
          }));
          return route.fulfill({status: failure.status, json: {reason: failure.reason}});
        });
      };
      const open = async () => {
        const context = await newBrowserContext(browser, {viewport, ignoreHTTPSErrors: true});
        const page = await context.newPage();
        await page.addInitScript(value => localStorage.setItem('zwei_theme', value), theme);
        await routes(page);
        return {context, page};
      };

      const passwordFlow = await open();
      try {
        const {page} = passwordFlow;
        await page.goto(`${chat}/login`);
        const modeAction = page.getByRole('button', {name: 'Use password', exact: true});
        const modeActionStyle = await modeAction.evaluate(element => {
          const style = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return {fontFamily: style.fontFamily, fontSize: style.fontSize, fontWeight: style.fontWeight,
            letterSpacing: style.letterSpacing, color: style.color, height: rect.height};
        });
        expect(modeActionStyle.fontFamily).toContain('Manrope');
        expect(modeActionStyle.fontSize).toBe('14px');
        expect(modeActionStyle.letterSpacing).toBe('normal');
        expect(modeActionStyle.height).toBeGreaterThanOrEqual(44);
        await modeAction.click();
        await page.getByLabel('Email address').fill('person@example.test');
        await page.getByLabel('Password').fill('Password123!');
        await page.getByRole('button', {name: 'Sign in', exact: true}).click();
        await expect(page.locator('.auth-request-error [role="alert"]')).toContainText(failure.text, {ignoreCase: true});
        await expect(page.getByRole('button', {name: /recover sign-in capacity|retry session/i})).toHaveCount(0);
        await capture(page, info, `password-${failure.status}`);
      } finally { await passwordFlow.context.close(); }

      const verificationFlow = await open();
      try {
        const {page} = verificationFlow;
        await page.goto(`${chat}/login`);
        await page.getByLabel('Email address').fill('person@example.test');
        await page.getByRole('button', {name: 'Send sign-in code'}).click();
        await page.getByLabel('Sign-in code').fill('01234567');
        await page.getByRole('button', {name: 'Sign in', exact: true}).click();
        await expect(page.locator('.auth-request-error [role="alert"]')).toContainText(failure.verificationText ?? failure.text, {ignoreCase: true});
        expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).pending !== null, testIntentKey)).toBe(true);
        await capture(page, info, `verify-${failure.status}`);
      } finally { await verificationFlow.context.close(); }

    });
  }

  test(`admin host directs password setup to original chat link ${theme} ${viewport.width}`, async ({browser}, info) => {
    const context = await newBrowserContext(browser, {viewport, ignoreHTTPSErrors: true, httpCredentials: {
      username: process.env.KYC_BASIC_AUTH_USER ?? 'kyc-admin', password: process.env.KYC_BASIC_AUTH_PASSWORD ?? 'local-basic-auth-change-me',
    }});
    const page = await context.newPage();
    let setupRequests = 0;
    try {
      await page.addInitScript(value => localStorage.setItem('zwei_theme', value), theme);
      // Serve the identical development shell without depending on the local
      // KYC Basic Auth fixture; the document origin remains the admin host.
      await page.route(`${admin}/**`, async route => {
        const url = new URL(route.request().url());
        if (url.pathname.startsWith('/api/')) return route.continue();
        const response = await route.fetch({url: `${chat}${url.pathname}${url.search}`});
        return route.fulfill({response});
      });
      page.on('request', request => { if (request.url().endsWith('/api/auth/v3/activate/setup')) setupRequests++; });
      await page.goto(`${admin}/activate#setup=${'A'.repeat(43)}`);
      await page.getByLabel('Password', {exact: true}).fill('Password123!');
      await page.getByLabel('Confirm password').fill('Password123!');
      await page.getByRole('button', {name: 'Set password'}).click();
      await expect(page.getByRole('alert')).toContainText('Open the original password setup link from your email on the chat site');
      expect(setupRequests).toBe(0);
      expect(await page.evaluate(() => {
        const raw = localStorage.getItem('zwei.auth.v3.session:https://auth.localhost');
        return raw === null ? null : (JSON.parse(raw) as {binding: unknown}).binding;
      })).toBeNull();
      expect(new URL(page.url()).hash).toBe('');
      await capture(page, info, 'admin-setup-rejected');
    } finally { await context.close(); }
  });

  test(`login code states ${theme} ${viewport.width}`, async ({browser}, info) => {
    const context = await newBrowserContext(browser, {viewport, ignoreHTTPSErrors: true});
    const page = await context.newPage();
    await page.clock.install();
    let releaseRequest: () => void = () => {};
    let releaseVerification: () => void = () => {};
    try {
      await page.addInitScript(value => localStorage.setItem('zwei_theme', value), theme);
      await page.route('**/api/auth/v3/login/code/availability', route => route.fulfill({status: 200, json: {enabled: true}}));
      let requests = 0;
      let fences = 0;
      let verifications = 0;
      let requestStarted: () => void = () => {};
      let verificationStarted: () => void = () => {};
      const requestGate = new Promise<void>(resolve => releaseRequest = resolve);
      const verificationGate = new Promise<void>(resolve => releaseVerification = resolve);
      const firstRequestStarted = new Promise<void>(resolve => requestStarted = resolve);
      const firstVerificationStarted = new Promise<void>(resolve => verificationStarted = resolve);
      await page.route('**/api/auth/v3/login/code/request', async route => {
        requests++;
        expect(route.request().postDataJSON()).toEqual({email: 'person@example.test', device_id: expect.any(String), scope_id: expect.any(String)});
        if (requests === 3) { await route.fulfill({status: 429, headers: {'Retry-After': '45', 'Access-Control-Expose-Headers': 'Retry-After'}, json: {error: 'login code temporarily limited'}}); return; }
        if (requests === 1) {
          requestStarted();
          await requestGate;
        }
        await route.fulfill({status: 202, json: {challenge_id: testChallengeId}});
      });
      await page.route('**/api/auth/v3/login/code/verify', async route => {
        verifications++;
        expect(route.request().postDataJSON()).toEqual({
          challenge_id: testChallengeId, code: verifications === 1 ? '01234567' : '87654321',
          device_id: expect.any(String), scope_id: expect.any(String), request_id: expect.any(String),
          browser_id: expect.any(String), generation: expect.any(String),
        });
        if (verifications === 1) {
          verificationStarted();
          await verificationGate;
        }
        if (verifications === 1) await route.fulfill({status: 422, json: {error: 'invalid login code', reason: 'wrong_code'}});
        else await route.fulfill({status: 401, json: {error: 'invalid'}});
      });
      await page.route('**/api/auth/v3/login/code/fence', async route => {
        expect(route.request().postDataJSON()).toEqual({challenge_id: testChallengeId, device_id: expect.any(String), scope_id: expect.any(String)});
        fences++;
        if (fences === 1) await route.fulfill({status: 401, json: {error: 'invalid'}});
        else await route.fulfill({status: 204});
      });
      await page.route('**/api/auth/v3/login/code/restart', route => route.fulfill({status: 409, headers: {'Retry-After': '1'}, json: {error: 'pending'}}));
      await page.goto(`${chat}/login`);
      await expect(page.locator('html')).toHaveClass(new RegExp(`${theme}-theme`));
      await expect(page.getByRole('button', {name: 'Send sign-in code'})).toBeDisabled();
      await expect(page.locator('.auth-mode-action')).toHaveCount(1);
      await page.getByRole('button', {name: 'Use password'}).click();
      await expect(page.getByLabel('Password')).toBeVisible();
      await capture(page, info, 'password');
      await page.getByRole('button', {name: 'Use email code'}).click();
      await page.getByLabel('Email address').fill('person@example.test');
      await capture(page, info, 'request');
      const fallback = page.getByRole('button', {name: 'Use password'});
      await page.getByRole('button', {name: 'Send sign-in code'}).focus();
      await page.keyboard.press('Tab');
      await expect(fallback).toBeFocused();
      const focus = await fallback.evaluate(element => ({style: getComputedStyle(element).outlineStyle, width: parseFloat(getComputedStyle(element).outlineWidth)}));
      expect(focus.style).not.toBe('none');
      expect(focus.width).toBeGreaterThanOrEqual(2);
      await capture(page, info, 'keyboard-focus-password');
      const send = page.getByRole('button', {name: 'Send sign-in code'});
      const sending = send.click();
      await firstRequestStarted;
      await expect(send).toBeDisabled();
      await capture(page, info, 'request-loading');
      releaseRequest();
      await sending;
      const code = page.getByLabel('Sign-in code');
      await expect(code).toHaveAttribute('inputmode', 'numeric');
      await expect(code).toHaveAttribute('autocomplete', 'one-time-code');
      await expect(page.getByRole('status')).toHaveText('If an eligible account exists for person@example.test, we’ll try to email a code. If it doesn’t arrive, use your password or request another after the cooldown.');
      await expect(page.locator('.auth-text-action')).toHaveCount(2);
      const resend = page.getByRole('button', {name: /Resend code/});
      await expect(resend).toBeDisabled();
      await expect(resend).toHaveText(/Resend code \(\d+s\)/);
      await capture(page, info, 'code');
      await code.fill('01234567');
      const signIn = page.getByRole('button', {name: 'Sign in', exact: true});
      const verifying = signIn.click();
      await firstVerificationStarted;
      await expect(signIn).toBeDisabled();
      await capture(page, info, 'verification-loading');
      releaseVerification();
      await verifying;
      await expect(page.getByText('The code is incorrect. Try again.', {exact: false})).toBeVisible();
      await page.clock.runFor(30_000);
      await expect(page.getByRole('button', {name: 'Sign in', exact: true})).toBeEnabled();
      await expect(page.getByRole('button', {name: 'Resend code'})).toBeEnabled();
      await capture(page, info, 'wrong-code');
      await code.fill('87654321');
      await page.getByRole('button', {name: 'Sign in', exact: true}).click();
      await expect(page.locator('.auth-request-error')).toContainText('invalid or expired');
      await capture(page, info, 'error');
      await expect(page.getByRole('button', {name: 'Resend code'})).toBeDisabled();
      await page.getByRole('button', {name: 'Restart sign-in'}).click();
      await expect(page.getByText('Recovery could not be confirmed. Check your connection and retry', {exact: false})).toBeVisible();
      await capture(page, info, 'recovery-error');
      await page.getByRole('button', {name: 'Restart sign-in'}).click();
      await expect(page.getByRole('button', {name: 'Send sign-in code'})).toBeEnabled();
      const fresh = page.waitForResponse(response => response.url().endsWith('/api/auth/v3/login/code/request') && response.request().method() === 'POST');
      await page.getByRole('button', {name: 'Send sign-in code'}).click();
      expect((await fresh).status()).toBe(202);
      await code.fill('12345678');
      await page.clock.runFor(30_000);
      const resent = page.waitForResponse(response => response.url().endsWith('/api/auth/v3/login/code/request') && response.request().method() === 'POST');
      await page.getByRole('button', {name: 'Resend code'}).click();
      expect((await resent).status()).toBe(429);
      await expect(code).toHaveValue('12345678');
      await expect(page.getByText('Try again after 45 seconds.', {exact: false})).toBeVisible();
      await expect(page.locator('.auth-request-error [role="alert"]')).toContainText('45 seconds');
      await expect(page.getByRole('button', {name: 'Use password'})).toBeEnabled();
      await capture(page, info, 'resend-limited');
      expect(requests).toBe(3);
      await page.getByRole('button', {name: 'Change email'}).click();
      await expect(page.getByLabel('Email address')).toHaveValue('person@example.test');
      await page.getByRole('button', {name: 'Use password'}).click();
      await expect(page.getByRole('button', {name: 'Sign in', exact: true})).toBeVisible();
      await page.getByRole('button', {name: 'Use email code'}).click();
      await expect(page.getByRole('button', {name: 'Send sign-in code'})).toBeVisible();
    } finally {
      releaseRequest();
      releaseVerification();
      await context.close();
    }
  });

  test(`OTP unavailable defaults to password ${theme} ${viewport.width}`, async ({browser}, info) => {
    const context = await newBrowserContext(browser, {viewport, ignoreHTTPSErrors: true});
    const page = await context.newPage();
    try {
      await page.addInitScript(value => localStorage.setItem('zwei_theme', value), theme);
      await page.route('**/api/auth/v3/login/code/availability', route => route.fulfill({status: 200, json: {enabled: false}}));
      await page.goto(`${chat}/login`);
      await expect(page.getByLabel('Password')).toBeVisible();
      await expect(page.getByText('Email code sign-in is unavailable.', {exact: false})).toBeVisible();
      await expect(page.getByRole('button', {name: 'Use email code'})).toHaveCount(0);
      await capture(page, info, 'unavailable-password');
    } finally { await context.close(); }
  });

  for (const status of [429, 503]) {
    test(`verification ${status} offers independent password ${theme} ${viewport.width}`, async ({browser}, info) => {
      const context = await newBrowserContext(browser, {viewport, ignoreHTTPSErrors: true});
      const page = await context.newPage();
      try {
        await page.addInitScript(value => localStorage.setItem('zwei_theme', value), theme);
        await page.route('**/api/auth/v3/login/code/availability', route => route.fulfill({status: 200, json: {enabled: true}}));
        await page.route('**/api/auth/v3/login/code/request', route => route.fulfill({status: 202, json: {challenge_id: testChallengeId}}));
        await page.route('**/api/auth/v3/login/code/verify', route => route.fulfill({status, headers: status === 429 ? {'Retry-After': '3600', 'Access-Control-Expose-Headers': 'Retry-After'} : {}, json: {error: 'temporarily unavailable'}}));
        let fences = 0;
        await page.route('**/api/auth/v3/login/code/fence', route => { fences++; return route.fulfill({status: 204}); });
        await page.goto(`${chat}/login`);
        await page.getByLabel('Email address').fill('person@example.test');
        await page.getByRole('button', {name: 'Send sign-in code'}).click();
        await page.getByLabel('Sign-in code').fill('01234567');
        await page.getByRole('button', {name: 'Sign in', exact: true}).click();
        await expect(page.locator('.auth-request-error')).toContainText('use your password');
        if (status === 429) await expect(page.getByText('3600 seconds', {exact: false})).toBeVisible();
        await expect(page.getByRole('button', {name: 'Restart sign-in'})).toBeEnabled();
        expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).pending !== null, testIntentKey)).toBe(true);
        await capture(page, info, `verification-${status}`);
        await page.getByRole('button', {name: 'Restart sign-in'}).click();
        await expect.poll(() => page.evaluate(key => JSON.parse(localStorage.getItem(key)!).pending, testIntentKey)).toBeNull();
        expect(fences).toBe(1);
        await page.getByRole('button', {name: 'Use password', exact: true}).click();
        await expect(page.getByRole('button', {name: 'Sign in', exact: true})).toBeVisible();
        await expect(page.getByText('The interrupted verification was fenced. Prior sessions may still be active', {exact: false})).toBeVisible();
        await capture(page, info, `verification-${status}-password`);
      } finally { await context.close(); }
    });

    test(`request ${status} leaves password available ${theme} ${viewport.width}`, async ({browser}, info) => {
      const context = await newBrowserContext(browser, {viewport, ignoreHTTPSErrors: true});
      const page = await context.newPage();
      try {
        await page.addInitScript(value => localStorage.setItem('zwei_theme', value), theme);
        await page.route('**/api/auth/v3/login/code/availability', route => route.fulfill({status: 200, json: {enabled: true}}));
        await page.route('**/api/auth/v3/login/code/request', route => route.fulfill({status, headers: status === 429 ? {'Retry-After': '3600', 'Access-Control-Expose-Headers': 'Retry-After'} : {}, json: {error: 'temporarily unavailable'}}));
        await page.goto(`${chat}/login`);
        await page.getByLabel('Email address').fill('person@example.test');
        await page.getByRole('button', {name: 'Send sign-in code'}).click();
        await expect(page.getByText('use your password', {exact: false})).toBeVisible();
        expect(await page.evaluate(key => {
          const raw = localStorage.getItem(key);
          return raw ? JSON.parse(raw).pending : null;
        }, testIntentKey)).toBeNull();
        await capture(page, info, `request-${status}`);
        await page.getByRole('button', {name: 'Use password'}).click();
        await expect(page.getByLabel('Password')).toBeVisible();
        await capture(page, info, `request-${status}-password`);
      } finally { await context.close(); }
    });
  }

  test(`KYC password only ${theme} ${viewport.width}`, async ({browser}, info) => {
    const context = await newBrowserContext(browser, {viewport, ignoreHTTPSErrors: true, httpCredentials: {
      username: process.env.KYC_BASIC_AUTH_USER ?? 'kyc-admin', password: process.env.KYC_BASIC_AUTH_PASSWORD ?? 'local-basic-auth-change-me',
    }});
      const page = await context.newPage();
      try {
        await page.addInitScript(value => localStorage.setItem('zwei_theme', value), theme);
        await page.route(`${admin}/**`, async route => {
          const url = new URL(route.request().url());
          if (url.pathname.startsWith('/api/')) return route.continue();
          return route.fulfill({response: await route.fetch({url: `${chat}${url.pathname}${url.search}`})});
        });
        await page.goto(`${admin}/login`);
      await expect(page.getByLabel('Password')).toBeVisible();
      await expect(page.getByRole('button', {name: 'Use email code'})).toHaveCount(0);
      await expect(page.getByRole('button', {name: 'Use password'})).toHaveCount(0);
      await capture(page, info, 'kyc-password');
    } finally { await context.close(); }
  });
}

for (const theme of ['light', 'dark']) for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
  test(`unsupported independent password never falls back ${theme} ${viewport.width}`, async ({browser}, info) => {
    const context = await newBrowserContext(browser, {viewport, ignoreHTTPSErrors: true});
    const page = await context.newPage();
    try {
      await page.addInitScript(value => {
        localStorage.setItem('zwei_theme', value);
      }, theme);
      await page.route('**/api/auth/v3/login/code/availability', route => route.fulfill({status: 200, json: {enabled: false}}));
      let requests = 0;
      await page.route('**/api/auth/v3/login', route => {
        requests++;
        expect(route.request().postDataJSON()).toEqual(expect.objectContaining({
          scope_id: expect.any(String), request_id: expect.any(String), browser_id: expect.any(String),
          generation: expect.any(String), device_id: expect.any(String), email: 'person@example.test',
          password: 'Password123!',
        }));
        return route.fulfill({status: 400, json: {error: 'invalid request'}});
      });
      await page.goto(`${chat}/login`);
      await page.getByLabel('Email address').fill('person@example.test');
      await page.getByLabel('Password').fill('Password123!');
      await page.getByRole('button', {name: 'Sign in', exact: true}).click();
      await expect(page.getByText('This server cannot start a safe independent password session', {exact: false})).toBeVisible();
      expect(requests).toBe(1);
      expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).pending, testIntentKey)).toBeNull();
      await capture(page, info, 'independent-unsupported');
    } finally { await context.close(); }
  });

  test(`storage failure cannot abandon pending OTP ${theme} ${viewport.width}`, async ({browser}, info) => {
    const context = await newBrowserContext(browser, {viewport, ignoreHTTPSErrors: true});
    const page = await context.newPage();
    try {
      await seedPendingOtp(page, theme, true);
      await page.route('**/api/auth/v3/login/code/availability', route => route.fulfill({status: 200, json: {enabled: true}}));
      await page.goto(`${chat}/login`);
      await page.getByRole('button', {name: 'Restart sign-in'}).click();
      await expect(page.getByRole('alert')).toContainText('Recovery could not be confirmed');
      expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).pending !== null, testIntentKey)).toBe(true);
      await capture(page, info, 'password-storage-failure');
    } finally { await context.close(); }
  });

  test(`restart blocks duplicate recovery until its fence completes ${theme} ${viewport.width}`, async ({browser}, info) => {
    const context = await newBrowserContext(browser, {viewport, ignoreHTTPSErrors: true});
    const page = await context.newPage();
    let release = (): void => {};
      const gate = new Promise<void>(resolve => release = resolve);
      let started = (): void => {};
      const requestStarted = new Promise<void>(resolve => started = resolve);
      const corsHeaders = {
        'access-control-allow-origin': chat,
        'access-control-allow-credentials': 'true',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
      };
    try {
      await seedPendingOtp(page, theme);
      await page.route('**/api/auth/v3/login/code/availability', route => route.fulfill({status: 200, json: {enabled: true}}));
      await page.route('**/api/auth/v3/login/code/fence', async route => {
        if (route.request().method() === 'OPTIONS') {
          const requestedHeaders = route.request().headers()['access-control-request-headers'] ?? 'content-type';
          await route.fulfill({status: 204, headers: {...corsHeaders, 'access-control-allow-headers': requestedHeaders}});
          return;
        }
        started();
        await gate;
        try { await route.fulfill({status: 204, headers: corsHeaders}); } catch { /* The cancelled recovery may have closed its request. */ }
      });
      await page.goto(`${chat}/login`);
      await page.getByRole('button', {name: 'Restart sign-in'}).click();
      await requestStarted;
      await expect(page.getByRole('button', {name: 'Restart sign-in'})).toBeDisabled();
      release();
      await expect.poll(() => page.evaluate(key => JSON.parse(localStorage.getItem(key)!).pending, testIntentKey)).toBeNull();
      await page.getByRole('button', {name: 'Use password', exact: true}).click();
      await expect(page.getByRole('button', {name: 'Sign in', exact: true})).toBeVisible();
      await expect(page.getByRole('status')).toContainText('interrupted verification was fenced');
      await capture(page, info, 'password-after-stalled-recovery');
    } finally { release(); await context.close(); }
  });
}
