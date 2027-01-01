import {showAccount, workspaceProfile, signOutWorkspace} from './workspace-actions';
import {Browser, BrowserContext, chromium, expect, Page, Response, test, type Request} from '@playwright/test';
import {Client} from 'pg';
import {fixtureDatabaseConfig} from './legacy-message-fixture';
import {registerFixtureAccount, reloadSession, restoreSession} from './session-helpers';

// This scenario carries passwords, OTP codes, bootstrap selectors, and session
// responses. Do not retain traces or automatic screenshots for any step.
test.use({trace: 'off', screenshot: 'off', serviceWorkers: 'block'});
const chat = process.env.BASE_URL ?? 'https://chat.localhost';
const admin = process.env.ADMIN_BASE_URL ?? 'https://kyc.localhost';
const auth = process.env.AUTH_BASE_URL ?? 'https://auth.localhost';
const logoutURL = `${auth}/api/auth/v3/logout`;
const logoutRetryURL = logoutURL + '/retry';
const logoutSettleURL = logoutURL + '/settle';
const adminEmail = process.env.E2E_ADMIN_EMAIL ?? 'e2e-admin@example.test';
const adminPassword = process.env.E2E_ADMIN_PASSWORD ?? 'Password123!';

async function invite(browser: Browser, email: string): Promise<string> {
  // The cutover intentionally rejects v2 admin logins. Obtain the fixture
  // authority through the real v3 password flow in a separate cookie jar.
  const context = await browser.newContext({ignoreHTTPSErrors: true, serviceWorkers: 'block'});
  try {
    const page = await context.newPage();
    // The isolated v3 harness binds the auth authority to the chat origin;
    // authenticate the admin there, then use that bearer for the KYC API.
    await page.goto(`${chat}/login`);
    await page.getByLabel('Email address').fill(adminEmail);
    await page.getByRole('button', {name: 'Use password'}).click();
    await page.getByLabel('Password', {exact: true}).fill(adminPassword);
    const login = page.waitForResponse(response =>
      new URL(response.url()).origin === auth &&
      new URL(response.url()).pathname === '/api/auth/v3/login' &&
      response.request().method() === 'POST');
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    const loginResponse = await login;
    expect(loginResponse.status()).toBe(200);
    const session = await loginResponse.json() as {access_token: string; token_type: string};
    const invitation = await context.request.post(`${admin}/api/admin/invitations`, {
      headers: {Authorization: `${session.token_type} ${session.access_token}`},
      data: {email},
    });
    expect(invitation.status()).toBe(201);
    return (await invitation.json() as {code: string}).code;
  } finally {
    await context.close();
  }
}

async function readMailpitCode(request: import('@playwright/test').APIRequestContext, email: string): Promise<string> {
  let code = '';
  await expect.poll(async () => {
    const response = await request.get('http://mailpit:8025/api/v1/messages?limit=50');
    if (!response.ok()) return false;
    const messages = await response.json() as {messages?: Array<{ID: string; Subject?: string; To?: Array<{Address?: string}>}>};
    const message = messages.messages?.find(item =>
      item.Subject === 'Your Zwei sign-in code' && item.To?.some(to => to.Address === email));
    if (!message) return false;
    const details = await request.get(`http://mailpit:8025/api/v1/message/${message.ID}`);
    if (!details.ok()) return false;
    const body = await details.json() as {Text?: string};
    code = /Sign-in code:\s*([0-9]{8})/.exec(body.Text ?? '')?.[1] ?? '';
    return code.length === 8;
  }, {timeout: 15_000, message: 'A real sign-in email must arrive'}).toBe(true);
  return code;
}

async function registerWithInvitation(page: Page, browser: Browser, email: string, password: string): Promise<void> {
  const invitation = await invite(browser, email);
  await page.goto(`${chat}/sign-up?invite=1&code=${encodeURIComponent(invitation)}`);
  for (const [field, value] of Object.entries({
    email, firstName: 'V3', lastName: 'Session', nickName: 'V3 Session',
    password, confirmPassword: password,
  })) {
    await page.locator(`[formControlName="${field}"]`).fill(value);
  }
  await page.getByRole('button', {name: 'Create account'}).click();
  await expect(page).toHaveURL(/\/home$/);
}

async function logout(page: Page): Promise<void> {
  await signOutWorkspace(page);
  await expect(page).toHaveURL(/\/login$/);
}

async function loginWithPassword(page: Page, email: string, password: string): Promise<void> {
  await page.getByRole('button', {name: 'Use password'}).click();
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Password', {exact: true}).fill(password);
  await page.getByRole('button', {name: 'Sign in', exact: true}).click();
  await expect(page).toHaveURL(/\/home$/);
}

async function standaloneWindow(context: BrowserContext): Promise<Page | undefined> {
  const page = await context.newPage();
  await page.goto(`${chat}/login`);
  const session = await context.newCDPSession(page);
  const manifestId = `${chat}/`;
  try {
    await session.send('PWA.install', {manifestId, installUrlOrBundleUrl: manifestId});
    await session.send('PWA.changeAppUserSettings', {manifestId, displayMode: 'standalone'});
    const {targetId} = await session.send('PWA.launch', {manifestId});
    // Installation itself may open another tab. Inspect the actual launch target.
    let launched: Page | undefined;
    await expect.poll(async () => {
      for (const candidate of context.pages()) {
        const probe = await context.newCDPSession(candidate);
        try {
          if ((await probe.send('Target.getTargetInfo')).targetInfo.targetId === targetId) {
            launched = candidate;
            return true;
          }
        } finally {
          await probe.detach();
        }
      }
      return false;
    }, {timeout: 5_000}).toBe(true);
    if (!launched) return undefined;
    await launched.waitForURL(/\/login$/, {timeout: 10_000});
    if (await launched.evaluate(() => matchMedia('(display-mode: standalone)').matches)) return launched;
    console.log('PWA launch returned a non-standalone display mode');
  } catch (error) {
    // Not all Chromium builds implement the experimental PWA domain.
    console.log(error instanceof Error && error.message.includes('PWA.install')
      ? 'Standalone unavailable: PWA.install rejected' : 'Standalone launch unavailable');
  } finally {
    await session.detach();
  }
  return undefined;
}

async function readShortSession(response: Response) {
  expect(response.status()).toBe(200);
  try {
    const body = await response.json() as {
      access_token: string; expires_in: number; browser_id: string; generation: string; cookie_name: string;
    };
    const claims = JSON.parse(Buffer.from(body.access_token.split('.')[1], 'base64url').toString()) as {
      sub: string; iat: number; exp: number;
    };
    if (!claims.sub || !body.browser_id || !body.generation || !body.cookie_name) throw new Error();
    return {body, subject: claims.sub, lifetime: claims.exp - claims.iat};
  } catch {
    throw new Error('Invalid short-session response');
  }
}

// ACCESS_TOKEN_LIFETIME=30s make e2e-one SPEC=tests/auth-v3-real-session.spec.ts TEST=short-token-renewal
test('short-token-renewal', async ({page, browser}, info) => {
  test.skip(process.env.ZWEI_SHORT_TOKEN_RENEWAL !== '1', 'Requires a 30-second access token');
  test.setTimeout(150_000);
  const email = `renewal-${crypto.randomUUID()}@example.test`;
  const password = 'V3-test-password-271!';
  await registerFixtureAccount(chat, email, password, 'Renewal fixture', await invite(browser, email));
  // Installation requires a non-incognito profile. Use a disposable Playwright
  // directory, never the developer's browser or an emulated display mode.
  const persistent = await chromium.launchPersistentContext('', {
    channel: 'chromium', ignoreHTTPSErrors: true, args: info.project.use.launchOptions?.args,
  }).catch(() => {
    console.log('Standalone unavailable: persistent Chromium could not start');
    return undefined;
  });
  try {
    const standalone = persistent && await standaloneWindow(persistent);
    const client = standalone ?? page;
    console.log(`Renewal mode: ${standalone ? 'installed standalone' : 'regular Chromium'}`);
    if (!standalone) await client.goto(`${chat}/login`);
    const login = client.waitForResponse(r => r.url() === `${auth}/api/auth/v3/login` && r.request().method() === 'POST');
    await loginWithPassword(client, email, password);
    let current = await readShortSession(await login);
    expect(current.body.expires_in).toBe(30);
    expect(current.lifetime).toBe(30);
    const documentStart = await client.evaluate(() => performance.timeOrigin);
    let redirected = false;
    let rotations = 0;
    let unauthorized = 0;
    const start = Date.now();
    client.on('framenavigated', frame => {
      if (frame === client.mainFrame() && new URL(frame.url()).pathname === '/login') {
        redirected = true;
        console.log('Unexpected login redirect', Date.now() - start);
      }
    });
    const isRotation = (r: Response) => r.url() === `${auth}/api/auth/v3/refresh` && r.request().method() === 'POST';
    client.on('response', r => {
      if (isRotation(r)) rotations++;
      if (r.status() === 401) unauthorized++;
      const path = new URL(r.url()).pathname;
      if (['/api/auth/me', '/api/auth/me/identity', '/api/auth/v3/refresh', '/api/auth/v3/cookies/reserve'].includes(path)) {
        console.log('Session check', Date.now() - start, path, r.request().method(), r.status());
      } else if (r.status() === 401) {
        console.log('Other protected request rejected', Date.now() - start, r.status());
      }
    });
    await showAccount(client);
    const refreshProfile = client.getByRole('button', {name: 'Refresh profile'});
    await expect(refreshProfile).toBeEnabled();
    for (let cycle = 1; cycle <= 2; cycle++) {
      // Real wall time: the interceptor renews on the first protected request
      // after expiry. No reload, clock substitution, or manual refresh POST.
      const rotation = await client.waitForResponse(response => isRotation(response) || response.status() === 401, {timeout: 49_000});
      expect(isRotation(rotation), `Automatic renewal ${cycle} must precede any unauthorized request`).toBe(true);
      const [profile] = await Promise.all([
        client.waitForResponse(r => r.url() === `${auth}/api/auth/me` && r.request().method() === 'GET', {timeout: 12_000}),
        refreshProfile.click(),
      ]);
      const next = await readShortSession(rotation);
      expect(next.body.expires_in).toBe(30);
      expect(next.lifetime).toBe(30);
      expect(next.subject === current.subject && next.body.browser_id === current.body.browser_id
        && next.body.generation === current.body.generation).toBe(true);
      expect(next.body.cookie_name !== current.body.cookie_name && next.body.access_token !== current.body.access_token).toBe(true);
      expect(profile.status()).toBe(200);
      expect(await profile.request().headerValue('authorization') === `Bearer ${next.body.access_token}`).toBe(true);
      expect(rotations).toBe(cycle);
      expect(unauthorized).toBe(0);
      expect(redirected).toBe(false);
      expect(await client.evaluate(() => performance.timeOrigin)).toBe(documentStart);
      await expect(client).toHaveURL(`${chat}/home`);
      await expect(workspaceProfile(client)).toHaveAttribute('aria-current', 'page');
      current = next;
      console.log(`Renewal ${cycle}: lifetime 30s, refresh POST 200, profile GET 200, same session and document`);
    }
  } finally {
    await persistent?.close();
  }
});

test('unavailable password sign-in requires an explicit restart and fresh credentials', async ({page}, info) => {
  let submissions = 0;
  let checks = 0;
  await page.route(`${auth}/api/auth/v3/login`, route => {
    submissions++;
    return route.abort();
  });
  await page.route(`${auth}/api/auth/v3/cookies/request/status`, route => {
    checks++;
    return route.fulfill({json: {state: 'unavailable'}});
  });
  await page.goto(`${chat}/login`);
  await page.getByRole('button', {name: 'Use password'}).click();
  await page.getByLabel('Email address').fill('interrupted@example.test');
  await page.getByLabel('Password', {exact: true}).fill(crypto.randomUUID());
  await page.getByRole('button', {name: 'Sign in', exact: true}).click();
  const check = page.getByRole('button', {name: 'Check sign-in'});
  await expect(check).toBeVisible();
  await expect(page.locator('app-notice')).toHaveCount(1);
  const restart = page.getByRole('button', {name: 'Restart password sign-in'});
  for (const theme of ['dark', 'light']) {
    await page.evaluate(value => localStorage.setItem('zwei_theme', value), theme);
    await page.reload();
    await check.click();
    await expect(restart).toBeVisible();
    await expect(page.locator('app-notice')).toHaveCount(1);
    await expect(page.getByRole('button', {name: /Use password|Use email code/})).toHaveCount(0);
    for (const width of [2560, 1440, 1024, 390]) {
      await page.setViewportSize({width, height: 844});
      await expect(restart).toBeInViewport({ratio: 1});
      expect(await restart.evaluate(button => {
        const card = button.closest('.auth-card')!.getBoundingClientRect();
        const rect = button.getBoundingClientRect();
        return document.documentElement.scrollWidth <= innerWidth && rect.left >= card.left &&
          rect.right <= card.right && rect.bottom <= card.bottom && getComputedStyle(button).visibility === 'visible';
      })).toBe(true);
      if (width === 390 || width === 1440) {
        await page.locator('.auth-card').screenshot({path: info.outputPath(`restart-${theme}-${width}.png`)});
      }
    }
  }
  await restart.click();
  await expect(page.getByLabel('Password', {exact: true})).toHaveValue('');
  await expect(page.getByRole('button', {name: 'Sign in', exact: true})).toBeDisabled();
  expect(checks).toBe(3);
  expect(submissions).toBe(1);
});

test('real HTTPS v3 password and OTP sessions rotate, restore, and revoke', async ({page, request, browser}) => {
  test.setTimeout(120_000);
  const email = `v3-session-${crypto.randomUUID()}@example.test`;
  const password = 'V3-test-password-271!';
  await registerWithInvitation(page, browser, email, password);
  await logout(page);

  const passwordLogin = page.waitForResponse(response =>
    new URL(response.url()).origin === auth &&
    new URL(response.url()).pathname === '/api/auth/v3/login' && response.request().method() === 'POST');
  await loginWithPassword(page, email, password);
  expect((await passwordLogin).status()).toBe(200);

  const secondTab = await page.context().newPage();
  const refresh = secondTab.waitForResponse(response =>
    new URL(response.url()).origin === auth &&
    new URL(response.url()).pathname === '/api/auth/v3/refresh' && response.request().method() === 'POST');
  await secondTab.goto(`${chat}/home`);
  expect((await refresh).status()).toBe(200);
  await expect(workspaceProfile(secondTab)).toBeVisible();
  await expect(workspaceProfile(page)).toBeVisible();
  expect((await page.context().cookies(auth)).some(cookie =>
    cookie.name.startsWith('__Host-zwei_v3_refresh_') && cookie.httpOnly && cookie.secure)).toBe(true);
  for (let renewal = 0; renewal < 8; renewal++) {
    const refreshed = secondTab.waitForResponse(response =>
      new URL(response.url()).origin === auth &&
      new URL(response.url()).pathname === '/api/auth/v3/refresh' && response.request().method() === 'POST');
    await secondTab.reload();
    expect((await refreshed).status()).toBe(200);
    await expect(workspaceProfile(secondTab)).toBeVisible();
  }
  await logout(page);
  await expect(workspaceProfile(secondTab)).toBeHidden();
  await secondTab.close();

  await page.getByLabel('Email address').fill(email);
  await expect(page.getByRole('button', {name: 'Send sign-in code'})).toBeVisible();
  const requested = page.waitForResponse(response =>
    new URL(response.url()).origin === auth &&
    new URL(response.url()).pathname === '/api/auth/v3/login/code/request' && response.request().method() === 'POST');
  await page.getByRole('button', {name: 'Send sign-in code'}).click();
  expect((await requested).status()).toBe(202);
  const code = await readMailpitCode(request, email);
  await page.getByLabel('Sign-in code', {exact: true}).fill(code);
  const verified = page.waitForResponse(response =>
    new URL(response.url()).origin === auth &&
    new URL(response.url()).pathname === '/api/auth/v3/login/code/verify' && response.request().method() === 'POST');
  await page.getByRole('button', {name: 'Sign in', exact: true}).click();
  expect((await verified).status()).toBe(200);
  await expect(page).toHaveURL(/\/home$/);
  const otpRefresh = page.waitForResponse(response =>
    new URL(response.url()).origin === auth &&
    new URL(response.url()).pathname === '/api/auth/v3/refresh' && response.request().method() === 'POST');
  await page.reload();
  expect((await otpRefresh).status()).toBe(200);
  await expect(workspaceProfile(page)).toBeVisible();
  await logout(page);
});

const cookieSlots = 16;
const ordinarySlots = cookieSlots - 1;
const retirementRoutes = `${auth}/api/auth/v3/cookies/retire**`;

// Model a client whose cleanup requests never reach Auth. Real issuance and
// observation still run, so the resulting charges also cover pre-upgrade jars.
async function interruptRetirement(page: Page): Promise<void> {
  await page.route(retirementRoutes, route => route.request().method() === 'POST'
    ? route.abort('failed') : route.continue());
}

async function checkExpandedCookieHeader(page: Page, scope: string): Promise<void> {
  const context = page.context();
  const fields = {url: auth, httpOnly: true, secure: true, sameSite: 'None' as const};
  const extras = Array.from({length: cookieSlots}, () => ({
    ...fields,
    name: `__Host-zwei_v3_delete_${scope}_${crypto.randomUUID().replaceAll('-', '')}`,
    value: 'A'.repeat(43),
  }));
  extras.push({...fields, name: 'fixture_ambient', value: 'x'.repeat(1024)});
  await context.addCookies(extras);
  const url = `${auth}/api/auth/v3/cookies/status`;
  const [response, status] = await Promise.all([
    waitForPost(page, url),
    page.evaluate(async ({url, scope}) => (await fetch(url, {
      method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({scope_id: scope}),
    })).status, {url, scope}),
  ]);
  expect(status).toBe(200);
  const bytes = Buffer.byteLength(await response.request().headerValue('cookie') ?? '');
  expect(bytes).toBeGreaterThan(4096);
  expect(bytes).toBeLessThan(16 * 1024);
  await context.clearCookies({name: /^(?:__Host-zwei_v3_delete_|fixture_ambient$)/});
}

for (const soak of [false, true]) {
  test(soak ? 'browser-session-soak' : 'verified retirement keeps one charge across reloads and none after logout',
    async ({page, browser}) => {
      test.skip(soak && process.env.ZWEI_BROWSER_SESSION_SOAK !== '1', 'Run separately with TEST=browser-session-soak');
      test.setTimeout(soak ? 900_000 : 120_000);
      await verifySettlement(page, browser, soak);
    });
}

async function verifySettlement(page: Page, browser: Browser, soak: boolean): Promise<void> {
  const email = `settle-${crypto.randomUUID()}@example.test`;
  const password = crypto.randomUUID() + 'Aa1!';
  await registerWithInvitation(page, browser, email, password);
  const writes = {refresh: 0, login: 0, logout: 0};
  let denials = 0;
  page.on('request', req => {
    if (req.method() !== 'POST') return;
    for (const writer of ['refresh', 'login', 'logout'] as const) {
      if (req.url() === `${auth}/api/auth/v3/${writer}`) writes[writer]++;
    }
  });
  page.on('response', res => {
    if (res.status() === 431 && res.url() === `${auth}/api/auth/v3/cookies/reserve`) denials++;
  });
  const proofs = async () => (await page.context().cookies(auth)).filter(c => c.name.startsWith('__Host-zwei_v3_refresh_'));
  const initial = await proofs();
  expect(initial.length).toBe(1);
  const db = new Client(fixtureDatabaseConfig(process.env));
  await db.connect();
  try {
    const settled = async () => {
      const result = await db.query(
        `SELECT count(*)::int AS charged, count(h.current_refresh_hash)::int AS heads
         FROM browser_cookie_reservations c
         LEFT JOIN browser_auth_heads h ON h.current_refresh_hash=c.proof_hash
         WHERE current_database()='messenger_test' AND NOT c.expired AND c.retired_at IS NULL
           AND c.scope_id=(SELECT scope_id FROM browser_cookie_reservations WHERE cookie_name=$1)`,
        [initial[0].name]);
      return {...result.rows[0], proofs: (await proofs()).length};
    };
    // Cross both the original and expanded boundaries in one persistent jar.
    const rotations = soak ? 200 : cookieSlots + 1;
    const cycles = soak ? 100 : 0;
    for (let i = 0; i < rotations; i++) {
      // Pace the extended run below the shared local HTTPS request budget.
      if (soak) await new Promise(resolve => setTimeout(resolve, 900));
      await reloadSession(page);
      await expect.poll(settled).toEqual({charged: 1, heads: 1, proofs: 1});
    }
    await logout(page);
    await expect.poll(settled).toEqual({charged: 0, heads: 0, proofs: 0});
    for (let i = 0; i < cycles; i++) {
      await new Promise(resolve => setTimeout(resolve, 1200));
      await loginWithPassword(page, email, password);
      await expect.poll(settled).toEqual({charged: 1, heads: 1, proofs: 1});
      await logout(page);
      await expect.poll(settled).toEqual({charged: 0, heads: 0, proofs: 0});
    }
    expect(writes).toEqual({refresh: rotations, login: cycles, logout: cycles + 1});
    expect(denials).toBe(0);
  } finally {
    await db.end();
  }
}

for (const state of ['live heads', 'missing superseded proofs'] as const) {
  test(`OTP capacity ${state === 'live heads' ? 'stops before verification' : 'recovers'} with ${state}`, async ({page, browser, request}) => {
    test.setTimeout(120_000);
    const email = `capacity-${crypto.randomUUID()}@example.test`;
    const password = crypto.randomUUID() + 'Aa1!';
    await registerWithInvitation(page, browser, email, password);
    const live = state === 'live heads';
    const loseSelection = async () => {
      await page.evaluate(() => localStorage.clear());
      await page.goto(`${chat}/login`);
      await expect(page).toHaveURL(/\/login$/);
    };
    if (live) {
      for (let i = 1; i < ordinarySlots; i++) {
        await loseSelection();
        await loginWithPassword(page, email, password);
      }
    } else {
      await interruptRetirement(page);
      for (let i = 0; i < ordinarySlots; i++) await reloadSession(page);
      await page.unroute(retirementRoutes);
      const current = await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).binding.cookieName,
        `zwei.auth.v3.session:${new URL(auth).origin}`);
      for (const cookie of await page.context().cookies(auth)) {
        if (cookie.name.startsWith('__Host-zwei_v3_refresh_') && cookie.name !== current) {
          await page.context().clearCookies({name: cookie.name});
        }
      }
    }

    const db = new Client(fixtureDatabaseConfig(process.env));
    await db.connect();
    try {
      const checkScope = async (recovered = false) => {
        const proofs = (await page.context().cookies(auth)).filter(c => c.name.startsWith('__Host-zwei_v3_refresh_'));
        const heads = live ? ordinarySlots : recovered ? 2 : 1;
        expect(proofs.length).toBe(heads);
        const result = await db.query(
          `SELECT count(*)::int AS charged, count(h.current_refresh_hash)::int AS heads,
                  count(c.observed_at)::int AS observed
           FROM browser_cookie_reservations c
           LEFT JOIN browser_auth_heads h ON h.current_refresh_hash=c.proof_hash
           WHERE current_database()='messenger_test' AND NOT c.expired AND c.retired_at IS NULL
             AND c.scope_id IN (SELECT scope_id FROM browser_cookie_reservations WHERE cookie_name=$1)`,
          [proofs[0].name]);
        const charged = live || recovered ? ordinarySlots : cookieSlots;
        expect(result.rows).toEqual([{charged, heads, observed: charged}]);
      };
      await checkScope();
      await loseSelection();
      const statuses: number[] = [];
      let verifications = 0;
      page.on('request', req => {
        if (req.method() === 'POST' && req.url() === `${auth}/api/auth/v3/login/code/verify`) verifications++;
      });
      page.on('response', res => {
        if (res.request().method() !== 'POST') return;
        if (res.url() === `${auth}/api/auth/v3/cookies/reserve` ||
            res.url() === `${auth}/api/auth/v3/cookies/retire/recover`) statuses.push(res.status());
      });
      await page.getByLabel('Email address').fill(email);
      await page.getByRole('button', {name: 'Send sign-in code'}).click();
      await page.getByLabel('Sign-in code', {exact: true}).fill(await readMailpitCode(request, email));
      await page.getByRole('button', {name: 'Sign in', exact: true}).click();
      if (live) {
        await expect(page.getByText(/sign-in cookie limit/).first()).toBeVisible();
        expect(statuses).toEqual([431, 409]);
        expect(verifications).toBe(0);
        await checkScope();
      } else {
        await expect(page).toHaveURL(/\/home$/);
        // Two separate deletion/echo pairs free one login and one rotation slot.
        expect(statuses).toEqual([431, 204, 431, 204, 431, 204, 431, 204, 201]);
        expect(verifications).toBe(1);
        await checkScope(true);
        await reloadSession(page);
        await checkScope(true);
      }
    } finally {
      await db.end();
    }
  });
}

for (const mode of ['password', 'otp'] as const) {
  test(`${mode} sign-in recovers a full copied cookie jar without local storage`, async ({page, browser, request}) => {
    test.setTimeout(120_000);
    const email = `copied-${crypto.randomUUID()}@example.test`;
    // All workers share the local edge's 1,000 requests/minute bucket.
    // Pace these bursts of rotations and preflights before the next spec.
    await new Promise(resolve => setTimeout(resolve, 6000));
    const password = crypto.randomUUID() + 'Aa1!';
    await registerWithInvitation(page, browser, email, password);
    await interruptRetirement(page);
    for (let i = 0; i < ordinarySlots; i++) await reloadSession(page);
    await page.unroute(retirementRoutes);
    const cookies = await page.context().cookies(auth);
    expect(cookies.filter(cookie => cookie.name.startsWith('__Host-zwei_v3_refresh_')).length).toBe(cookieSlots);
    const sessionKey = `zwei.auth.v3.session:${new URL(auth).origin}`;
    const original = await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).binding.cookieName, sessionKey);
    const copy = await browser.newContext({ignoreHTTPSErrors: true, serviceWorkers: 'block'});
    try {
      await copy.addCookies(cookies);
      const login = await copy.newPage();
      const reservations: number[] = [];
      let submissions = 0;
      login.on('response', response => {
        if (response.request().method() !== 'POST') return;
        if (response.url() === `${auth}/api/auth/v3/cookies/reserve`) reservations.push(response.status());
        if (response.url() === `${auth}/api/auth/v3/login` || response.url() === `${auth}/api/auth/v3/login/code/verify`) submissions++;
      });
      await login.goto(`${chat}/login`);
      expect(await login.evaluate(key => localStorage.getItem(key), sessionKey)).toBeNull();
      if (mode === 'password') {
        await checkExpandedCookieHeader(login, await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).scopeId, sessionKey));
      }
      if (mode === 'password') {
        await loginWithPassword(login, email, password);
      } else {
        await login.getByLabel('Email address').fill(email);
        await login.getByRole('button', {name: 'Send sign-in code'}).click();
        await login.getByLabel('Sign-in code', {exact: true}).fill(await readMailpitCode(request, email));
        await login.getByRole('button', {name: 'Sign in', exact: true}).click();
        await expect(login).toHaveURL(/\/home$/);
      }
      expect(reservations[0]).toBe(431);
      expect(reservations.at(-1)).toBe(201);
      expect(submissions).toBe(1);
      expect((await copy.cookies(auth)).some(cookie => cookie.name === original)).toBe(true);
      await reloadSession(page);
      await expect(workspaceProfile(page)).toBeVisible();
      await reloadSession(login);
      await expect(workspaceProfile(login)).toBeVisible();
    } finally {
      await copy.close();
    }
  });
}

test('recovers an interrupted rotation at the cookie limit without signing out a sibling tab', async ({page, browser}) => {
  test.setTimeout(120_000);
  const email = `v3-recovery-${crypto.randomUUID()}@example.test`;
  const password = 'V3-test-password-271!';
  await registerWithInvitation(page, browser, email, password);

  const sessionKey = `zwei.auth.v3.session:${new URL(auth).origin}`;
  const initialSelection = await page.evaluate(key => localStorage.getItem(key), sessionKey);
  const recoveringTab = await page.context().newPage();
  await interruptRetirement(recoveringTab);
  await restoreSession(recoveringTab, () => recoveringTab.goto(`${chat}/home`), 'home', initialSelection);
  for (let renewal = 1; renewal < cookieSlots - 2; renewal++) await reloadSession(recoveringTab);
  await recoveringTab.unroute(retirementRoutes);

  const observeURL = `${auth}/api/auth/v3/cookies/observe`;
  // Let the real refresh commit and store its cookie, then interrupt its observation.
  await recoveringTab.route(observeURL, route =>
    route.request().method() === 'POST' ? route.abort('failed') : route.continue());
  const committed = recoveringTab.waitForResponse(response =>
    response.url() === `${auth}/api/auth/v3/refresh` && response.request().method() === 'POST');
  await recoveringTab.reload();
  expect((await committed).status()).toBe(200);
  await expect(recoveringTab).toHaveURL(/\/login$/);
  const checkSignIn = recoveringTab.getByRole('button', {name: 'Check sign-in'});
  await expect(checkSignIn).toBeVisible();
  const proofCount = (await page.context().cookies(auth)).filter(cookie =>
    cookie.name.startsWith('__Host-zwei_v3_refresh_')).length;
  expect(proofCount).toBe(cookieSlots);
  await recoveringTab.unroute(observeURL);
  await recoveringTab.reload();
  await expect(checkSignIn).toBeVisible();

  // Hold observation so the sibling sees the intermediate storage update.
  await page.evaluate(key => {
    window.addEventListener('storage', event => {
      if (event.key === key) document.documentElement.dataset.sessionRecoveryChanged = 'true';
    });
  }, sessionKey);
  let releaseObservation = () => {};
  const pausedObservation = new Promise<void>(resolve => { releaseObservation = resolve; });
  await recoveringTab.route(observeURL, async route => {
    if (route.request().method() === 'POST') await pausedObservation;
    await route.continue();
  });
  const reservationStatuses: number[] = [];
  const captureReservation = (response: Response) => {
    if (response.url() === `${auth}/api/auth/v3/cookies/reserve` && response.request().method() === 'POST') {
      reservationStatuses.push(response.status());
    }
  };
  recoveringTab.on('response', captureReservation);
  const siblingMenu = workspaceProfile(page);
  try {
    await checkSignIn.click();
    await expect(page.locator('html')).toHaveAttribute('data-session-recovery-changed', 'true');
    await expect(siblingMenu).toBeVisible();
  } finally {
    releaseObservation();
  }
  await expect(recoveringTab).toHaveURL(/\/home$/);
  expect(reservationStatuses).toEqual([431, 201]);
  recoveringTab.off('response', captureReservation);
  await recoveringTab.unroute(observeURL);
  await expect(siblingMenu).toBeVisible();

  await reloadSession(recoveringTab);
  await logout(recoveringTab);
  await expect(page).toHaveURL(/\/login$/);
  await expect(siblingMenu).toBeHidden();
  await loginWithPassword(recoveringTab, email, password);
});

test('a late sign-out answer unlocks the sign-in forms already on screen', async ({page, browser}) => {
  const email = `v3-late-signout-${crypto.randomUUID()}@example.test`;
  const otherTab = await page.context().newPage();
  await otherTab.goto(`${chat}/login`);
  await otherTab.getByLabel('Email address').fill(email);
  await expect(otherTab.getByRole('button', {name: 'Send sign-in code'})).toBeEnabled();

  await registerWithInvitation(page, browser, email, 'V3-test-password-271!');
  let answer!: () => void;
  const late = new Promise<void>(resolve => { answer = resolve; });
  await page.route(logoutURL, async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    await late;
    await route.fulfill({response});
  });
  try {
    await Promise.all([
      page.waitForRequest(request => request.url() === logoutURL && request.method() === 'POST'),
      signOutWorkspace(page),
    ]);
    // The access token is gone, so the next refresh of the page gets a 401 that opens the login page early.
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(page).toHaveURL(/\/login$/);
    await page.getByLabel('Email address').fill(email);
    for (const tab of [page, otherTab]) {
      await expect(tab.getByRole('button', {name: 'Retry sign out'})).toBeVisible();
      await expect(tab.getByRole('button', {name: 'Send sign-in code'})).toBeDisabled();
      await expect(tab.getByLabel('Email address')).toHaveValue(email);
    }
    answer();
    for (const tab of [page, otherTab]) {
      await expect(tab.getByRole('button', {name: 'Send sign-in code'})).toBeEnabled();
      await expect(tab.getByRole('button', {name: 'Retry sign out'})).toBeHidden();
      await expect(tab.getByLabel('Email address')).toHaveValue(email);
    }
  } finally { answer(); }
});

for (const outcome of ['lost acknowledgement', 'server rejection'] as const) {
  test(`retries a sign-out after reload using only its receipt after ${outcome}`, async ({page, browser}) => {
    const email = `v3-retry-signout-${crypto.randomUUID()}@example.test`;
    await registerWithInvitation(page, browser, email, 'V3-test-password-271!');

    const requests: string[] = [];
    const watchLogout = (request: Request) => {
      if (request.method() !== 'POST') return;
      const path = new URL(request.url()).pathname;
      if ([logoutURL, logoutRetryURL, logoutSettleURL].includes(request.url()) ||
          path.startsWith('/api/auth/v3/cookies/retire')) requests.push(path);
    };
    page.on('request', watchLogout);
    if (outcome === 'lost acknowledgement') {
      // Let Chromium send the original credentialed request. Intercept only
      // its response so Playwright does not replay logout via route.fetch().
      const session = await page.context().newCDPSession(page);
      await session.send('Fetch.enable', {patterns: [{urlPattern: logoutURL, requestStage: 'Response'}]});
      const dropped = new Promise<number | undefined>((resolve, reject) => {
        session.on('Fetch.requestPaused', event => {
          if (event.request.method !== 'POST') {
            void session.send('Fetch.continueRequest', {requestId: event.requestId}).catch(reject);
            return;
          }
          void session.send('Fetch.failRequest', {requestId: event.requestId, errorReason: 'ConnectionReset'})
            .then(() => resolve(event.responseStatusCode), reject);
        });
      });
      try {
        const [status] = await Promise.all([dropped, logout(page)]);
        expect(status).toBe(204);
      } finally {
        await session.detach();
      }
    } else {
      await page.route(logoutURL, route => route.request().method() === 'POST'
        ? route.fulfill({status: 503, json: {error: 'unavailable'}}) : route.continue());
      await logout(page);
      await page.unroute(logoutURL);
    }
    await expect(page.getByRole('button', {name: 'Retry sign out'})).toBeVisible();
    await page.reload();
    await page.getByLabel('Email address').fill(email);
    const retry = page.getByRole('button', {name: 'Retry sign out'});
    const send = page.getByRole('button', {name: 'Send sign-in code'});
    await expect(send).toBeDisabled();
    const [confirmation] = await Promise.all([
      waitForPost(page, logoutRetryURL),
      retry.click(),
    ]);
    if (outcome === 'lost acknowledgement') {
      expect(confirmation.status()).toBe(204);
      await expect(retry).toBeHidden();
      await expect(page.getByRole('button', {name: 'Finish signing out here'})).toBeHidden();
      await expect(send).toBeEnabled();
    } else {
      expect(confirmation.status()).toBe(401);
      await expect(page.getByRole('button', {name: 'Finish signing out here'})).toBeEnabled();
      await expect(send).toBeDisabled();
      await expect(retry).toBeEnabled();
    }
    await expect(page.getByLabel('Email address')).toHaveValue(email);
    const expected = ['/api/auth/v3/logout', '/api/auth/v3/logout/retry'];
    if (outcome === 'lost acknowledgement') {
      expected.push('/api/auth/v3/cookies/retire', '/api/auth/v3/cookies/retire/confirm');
      await expect.poll(() => requests.length).toBe(expected.length);
    }
    expect(requests).toEqual(expected);
  });
}

function waitForPost(page: Page, url: string): Promise<Response> {
  return page.waitForResponse(response => response.url() === url && response.request().method() === 'POST');
}

async function offerLocalSignOut(page: Page, receiptStatus: number): Promise<void> {
  const finish = page.getByRole('button', {name: 'Finish signing out here'});
  await expect(finish).toBeHidden();
  const [receipt] = await Promise.all([
    waitForPost(page, logoutRetryURL),
    page.getByRole('button', {name: 'Retry sign out'}).click(),
  ]);
  expect(receipt.status()).toBe(receiptStatus);
  await expect(finish).toBeEnabled();
  await expect(page.getByText('Other sessions may remain active.', {exact: false})).toBeVisible();
}

for (const proof of ['live', 'expired'] as const) {
  const condition = proof === 'live' ? 'for a live session' : 'after the refresh cookie expired';
  test(`replays a lost local sign-out answer ${condition}`, async ({page, browser}) => {
    const email = `v3-settle-${crypto.randomUUID()}@example.test`;
    const password = 'V3-test-password-271!';
    await registerWithInvitation(page, browser, email, password);

    const siblings: Page[] = [];
    const contexts: BrowserContext[] = [];
    const addSibling = async () => {
      const context = await browser.newContext({ignoreHTTPSErrors: true, serviceWorkers: 'block'});
      contexts.push(context);
      const sibling = await context.newPage();
      await sibling.goto(`${chat}/login`);
      await loginWithPassword(sibling, email, password);
      siblings.push(sibling);
    };
    const database = new Client(fixtureDatabaseConfig(process.env));
    try {
      await database.connect();
      if (proof === 'live') await addSibling();

      const posts: string[] = [];
      page.on('request', request => {
        if (request.method() === 'POST' && [logoutURL, logoutRetryURL, logoutSettleURL].includes(request.url())) {
          posts.push(new URL(request.url()).pathname);
        }
      });
      const requestFailed = (url: string) => page.waitForEvent('requestfailed', {
        predicate: request => request.url() === url && request.method() === 'POST',
      });
      // Drop the upload entirely. Recovery starts with an unconfirmed operation.
      await page.route(logoutURL, route =>
        route.request().method() === 'POST' ? route.abort('internetdisconnected') : route.continue());
      await Promise.all([requestFailed(logoutURL), logout(page)]);
      await page.unroute(logoutURL);

      if (proof === 'expired') {
        const {rowCount} = await database.query(
          `UPDATE sessions SET created_at=now()-interval '2 minutes', expires_at=now()-interval '1 minute'
           WHERE current_database()='messenger_test' AND user_id=(SELECT id FROM users WHERE email=$1)
             AND revoked_at IS NULL AND expires_at>now()`,
          [email],
        );
        expect(rowCount).toBe(1);
        // Model the browser dropping the expired cookie. Retain the confirmed scope.
        await page.context().clearCookies({name: /^__Host-zwei_v3_refresh_/});
      }

      const fixtureState = async () => {
        const {rows} = await database.query<{active: number; attached: number}>(
          `SELECT (SELECT count(*)::int FROM sessions s
                   WHERE s.user_id=u.id AND s.revoked_at IS NULL AND s.expires_at>now()) AS active,
                  (SELECT count(*)::int FROM browser_auth_heads h
                   WHERE h.user_id=u.id AND h.current_refresh_hash IS NOT NULL) AS attached
           FROM users u WHERE u.email=$1`,
          [email],
        );
        return rows[0];
      };
      const send = page.getByRole('button', {name: 'Send sign-in code'});
      await page.getByLabel('Email address').fill(email);
      await expect(send).toBeDisabled();
      const receiptStatus = proof === 'live' ? 401 : 409;
      await offerLocalSignOut(page, receiptStatus);
      await expect(send).toBeDisabled();
      expect(await fixtureState()).toEqual(proof === 'live' ? {active: 2, attached: 2} : {active: 0, attached: 1});

      const finish = page.getByRole('button', {name: 'Finish signing out here'});
      let committedStatus: number | undefined;
      // Let the real endpoint commit, then lose the answer to the browser.
      await page.route(logoutSettleURL, async route => {
        if (route.request().method() !== 'POST') return route.continue();
        // A transport error can include request headers. Report only status.
        committedStatus = await route.fetch({maxRedirects: 0}).then(response => response.status(), () => undefined);
        await route.abort('connectionreset');
      });
      await Promise.all([requestFailed(logoutSettleURL), finish.click()]);
      await page.unroute(logoutSettleURL);
      expect(committedStatus, 'The first local completion must commit before its answer is lost').toBe(200);
      expect(await fixtureState()).toEqual({active: siblings.length, attached: siblings.length});
      await expect(page.getByRole('button', {name: 'Retry sign out'})).toBeEnabled();
      await expect(send).toBeDisabled();

      // The replay must preserve a fresh session created after the first commit.
      await addSibling();
      await page.reload();
      await page.getByLabel('Email address').fill(email);
      await expect(send).toBeDisabled();
      await offerLocalSignOut(page, receiptStatus);
      const [replay] = await Promise.all([waitForPost(page, logoutSettleURL), finish.click()]);
      expect(replay.status()).toBe(200);
      await expect(page.getByText('This session has ended. Other sessions may still be active.', {exact: false})).toBeVisible();
      await expect(page.getByRole('button', {name: 'Retry sign out'})).toBeHidden();
      await expect(send).toBeEnabled();
      await expect(page.getByLabel('Email address')).toHaveValue(email);

      await page.reload();
      await page.getByLabel('Email address').fill(email);
      await expect(send).toBeEnabled();
      await expect(page.getByRole('button', {name: 'Retry sign out'})).toBeHidden();

      for (const sibling of siblings) {
        const [refresh] = await Promise.all([waitForPost(sibling, `${auth}/api/auth/v3/refresh`), sibling.reload()]);
        expect(refresh.status()).toBe(200);
        await expect(workspaceProfile(sibling)).toBeVisible();
      }
      expect(await fixtureState()).toEqual({active: siblings.length, attached: siblings.length});
      expect(posts).toEqual([
        '/api/auth/v3/logout',
        '/api/auth/v3/logout/retry',
        '/api/auth/v3/logout/settle',
        '/api/auth/v3/logout/retry',
        '/api/auth/v3/logout/settle',
      ]);
    } finally {
      await Promise.all([database.end(), ...contexts.map(context => context.close())]);
    }
  });
}
