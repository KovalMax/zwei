import {showAccount, workspaceProfile, signOutWorkspace} from './workspace-actions';
import {Browser, BrowserContext, chromium, expect, Page, Response, test, type Request} from '@playwright/test';
import {registerFixtureAccount, reloadSession, restoreSession} from './session-helpers';

// This scenario carries passwords, OTP codes, bootstrap selectors, and session
// responses. Do not retain traces or automatic screenshots for any step.
test.use({trace: 'off', screenshot: 'off', serviceWorkers: 'block'});
const chat = process.env.BASE_URL ?? 'https://chat.localhost';
const admin = process.env.ADMIN_BASE_URL ?? 'https://kyc.localhost';
const auth = process.env.AUTH_BASE_URL ?? 'https://auth.localhost';
const logoutURL = `${auth}/api/auth/v3/logout`;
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

test('recovers an interrupted rotation at the cookie limit without signing out a sibling tab', async ({page, browser}) => {
  test.setTimeout(120_000);
  const email = `v3-recovery-${crypto.randomUUID()}@example.test`;
  const password = 'V3-test-password-271!';
  await registerWithInvitation(page, browser, email, password);

  const sessionKey = `zwei.auth.v3.session:${new URL(auth).origin}`;
  const initialSelection = await page.evaluate(key => localStorage.getItem(key), sessionKey);
  const recoveringTab = await page.context().newPage();
  await restoreSession(recoveringTab, () => recoveringTab.goto(`${chat}/home`), 'home', initialSelection);
  for (let renewal = 1; renewal < 6; renewal++) await reloadSession(recoveringTab);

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
  expect(proofCount).toBe(8);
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
      if (request.url() === logoutURL || request.url() === logoutURL + '/retry' ||
          path.startsWith('/api/auth/v3/cookies/retire')) requests.push(path);
    };
    page.on('request', watchLogout);
    await page.route(logoutURL, async route => {
      if (route.request().method() !== 'POST') return route.continue();
      if (outcome === 'server rejection') return route.fulfill({status: 503, json: {error: 'unavailable'}});
      const response = await route.fetch();
      expect(response.status()).toBe(204);
      await route.abort('connectionreset');
    });

    await logout(page);
    await expect(page.getByRole('button', {name: 'Retry sign out'})).toBeVisible();
    await page.unroute(logoutURL);
    await page.reload();
    await page.getByLabel('Email address').fill(email);
    const retry = page.getByRole('button', {name: 'Retry sign out'});
    const send = page.getByRole('button', {name: 'Send sign-in code'});
    await expect(send).toBeDisabled();
    const [confirmation] = await Promise.all([
      page.waitForResponse(response => response.url() === logoutURL + '/retry' && response.request().method() === 'POST'),
      retry.click(),
    ]);
    if (outcome === 'lost acknowledgement') {
      expect(confirmation.status()).toBe(204);
      await expect(retry).toBeHidden();
      await expect(send).toBeEnabled();
    } else {
      expect(confirmation.ok()).toBe(false);
      await expect(page.getByText('Could not confirm sign out. Try again.')).toBeVisible();
      await expect(send).toBeDisabled();
      await expect(retry).toBeEnabled();
    }
    await expect(page.getByLabel('Email address')).toHaveValue(email);
    expect(requests).toEqual(['/api/auth/v3/logout', '/api/auth/v3/logout/retry']);
  });
}
