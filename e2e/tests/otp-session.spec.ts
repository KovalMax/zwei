import {APIRequestContext, BrowserContext, expect, Page, Response, test} from '@playwright/test';
import {Client} from 'pg';
import {fixtureDatabaseConfig} from './legacy-message-fixture';
import {fixtureToken, restoreSession} from './session-helpers';

// The flow handles email codes and session responses. Never retain their values
// in Playwright traces, automatic screenshots, or assertion diagnostics.
test.use({trace: 'off', screenshot: 'off'});
const chat = process.env.BASE_URL ?? 'https://chat.localhost';
const admin = process.env.ADMIN_BASE_URL ?? 'https://kyc.localhost';
const adminEmail = process.env.E2E_ADMIN_EMAIL ?? 'e2e-admin@example.test';
const password = process.env.E2E_ADMIN_PASSWORD ?? 'Password123!';
let lastOTPRequestAt = 0;
let otpRequestCooldownUntil = 0;
const otpSourceRequestTimes: number[] = [];

async function register(page: Page, email: string, signOut = true): Promise<void> {
  const token = await fixtureToken(admin, adminEmail, password, 'OTP fixture');
  const invitation = await page.context().request.post(`${admin}/api/admin/invitations`, {
    headers: {Authorization: `${token.token_type} ${token.access_token}`}, data: {email},
  });
  expect(invitation.status()).toBe(201);
  const {code} = await invitation.json() as {code: string};
  await page.goto(`${chat}/sign-up?invite=1&code=${encodeURIComponent(code)}`);
  for (const [field, value] of Object.entries({email, firstName: 'OTP', lastName: 'Test', nickName: 'OTP Test', password, confirmPassword: password})) {
    await page.locator(`[formControlName="${field}"]`).fill(value);
  }
  await page.getByRole('button', {name: 'Create account'}).click();
  await expect(page).toHaveURL(/\/home$/);
  if (!signOut) return;
  await page.getByRole('button', {name: 'Account menu'}).click();
  await page.getByRole('menuitem', {name: 'Sign out'}).click();
  await expect(page).toHaveURL(/\/login$/);
}

async function emailCode(request: APIRequestContext, email: string, seen = new Set<string>()): Promise<string> {
  let code = '';
  await expect.poll(async () => {
    const list = await request.get('http://mailpit:8025/api/v1/messages?limit=50');
    if (!list.ok()) return false;
    const data = await list.json() as {messages?: Array<{ID: string; Subject?: string; To?: Array<{Address?: string}>}>};
    const message = data.messages?.find(item => !seen.has(item.ID) && item.Subject === 'Your Zwei sign-in code' && item.To?.some(to => to.Address === email));
    if (!message) return false;
    const details = await request.get(`http://mailpit:8025/api/v1/message/${message.ID}`);
    if (!details.ok()) return false;
    const content = await details.json() as {Text?: string};
    code = /Sign-in code:\s*([0-9]{8})/.exec(content.Text ?? '')?.[1] ?? '';
    if (code.length === 8) seen.add(message.ID);
    return code.length === 8;
  }, {timeout: 15_000, message: 'A sign-in email must arrive without exposing its contents'}).toBe(true);
  return code;
}

async function paceOTPRequest(page: Page): Promise<void> {
  const now = Date.now();
  while (otpSourceRequestTimes.length && otpSourceRequestTimes[0] <= now - 60_100) otpSourceRequestTimes.shift();
  const minimumGapUntil = lastOTPRequestAt + 10_100;
  // Leave two slots for other authenticated/browser setup paths that may hit
  // the same HTTPS source budget without going through this spec's helper.
  const sourceWindowUntil = otpSourceRequestTimes.length >= 4 ? otpSourceRequestTimes[0] + 60_100 : 0;
  const waitUntil = Math.max(minimumGapUntil, sourceWindowUntil, otpRequestCooldownUntil);
  const wait = waitUntil - Date.now();
  if (lastOTPRequestAt && wait > 0) await page.waitForTimeout(wait);
  lastOTPRequestAt = Date.now();
}

async function sendOTPRequest(page: Page, trigger: () => Promise<void>): Promise<Response> {
  const response = page.waitForResponse(result =>
    result.url().endsWith('/api/auth/v2/login/code/request') && result.request().method() === 'POST');
  await paceOTPRequest(page);
  await trigger();
  const result = await response;
  lastOTPRequestAt = Date.now();
  otpSourceRequestTimes.push(lastOTPRequestAt);
  return result;
}

async function requestCode(page: Page, email: string, request: APIRequestContext, seen?: Set<string>): Promise<{challenge: string; code: string}> {
  // The production source budget allows six requests per rolling minute. The
  // shared local HTTPS edge gives every browser the same source IP, so pace
  // every request, including expected 429s, rather than weakening that control.
  await page.getByLabel('Email address').fill(email);
  const response = await sendOTPRequest(page, () => page.getByRole('button', {name: 'Send sign-in code'}).click());
  expect(response.status()).toBe(202);
  const {challenge_id: challenge} = await response.json() as {challenge_id: string};
  const code = await emailCode(request, email, seen);
  return {challenge, code};
}

async function waitForCleanOTPRequestWindow(database: Client): Promise<void> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const result = await database.query<{remaining_ms: number}>(
      `SELECT COALESCE(GREATEST(0, CEIL(EXTRACT(EPOCH FROM (MAX(occurred_at) + interval '1 minute' - clock_timestamp())) * 1000)::integer), 0) AS remaining_ms
       FROM login_otp_budget_events
       WHERE operation = 1 AND occurred_at > clock_timestamp() - interval '1 minute'`,
    );
    const remaining = result.rows[0]?.remaining_ms ?? 0;
    if (remaining <= 0) return;
    await new Promise(resolve => setTimeout(resolve, Math.min(remaining + 25, 1000)));
  }
  throw new Error('OTP source budget did not clear before the isolated flood scenario');
}

test('same-origin browser GET reports OTP availability without an Origin header', async ({browser}) => {
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  try {
    const page = await context.newPage();
    const pending = page.waitForResponse(response => response.url().endsWith('/api/auth/v2/login/code/availability') && response.request().method() === 'GET');
    await page.goto(`${chat}/login`);
    const response = await pending;
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({enabled: true});
    expect((await response.request().allHeaders()).origin).toBeUndefined();
    await expect(page.getByRole('button', {name: 'Send sign-in code'})).toBeDisabled();
  } finally { await context.close(); }
});

test('isolated HTTPS edge limits cookie bootstrap by source and does not invent Retry-After', async ({request}) => {
  test.skip(!process.env.PLAYWRIGHT_RUN_ID?.startsWith('parallel-'), 'The parallel isolated edge uses the tracked bootstrap limiter configuration');
  const statuses: number[] = [];
  for (let attempt = 0; attempt < 10; attempt++) {
    const response = await request.post('https://auth.localhost/api/auth/v3/cookies/bootstrap', {data: {}});
    statuses.push(response.status());
    await response.body();
  }
  expect(statuses.every(status => status !== 429)).toBe(true);

  const limited = await request.post('https://auth.localhost/api/auth/v3/cookies/bootstrap', {data: {}});
  expect(limited.status()).toBe(429);
  expect(limited.headers()['retry-after']).toBeUndefined();
});

test('real HTTPS email code signs in, restores, signs out and cannot be replayed', async ({browser, request}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const page = await context.newPage();
  try {
    const email = `otp-success-${crypto.randomUUID()}@example.test`;
    await register(page, email);
    const {challenge, code} = await requestCode(page, email, request);
    const device = await page.evaluate(() => localStorage.getItem('zwei_device_id'));
    if (!device) throw new Error('Missing device identity');
    const wrong = `${code.slice(0, 7)}${code.endsWith('0') ? '1' : '0'}`;
    await page.getByLabel('Sign-in code').fill(wrong);
    const limited = await sendOTPRequest(page, () => page.getByRole('button', {name: 'Resend code'}).click());
    expect(limited.status()).toBe(429);
    expect(Number(limited.headers()['retry-after'])).toBeGreaterThan(0);
    await expect(page.getByLabel('Sign-in code')).toHaveValue(wrong);
    const rejected = page.waitForResponse(response => response.url().endsWith('/api/auth/v2/login/code/verify'));
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    expect((await rejected).status()).toBe(422);
    await expect(page.getByRole('button', {name: 'Sign in', exact: true})).toBeEnabled();
    expect(await page.evaluate(() => localStorage.getItem('zwei.pending-verification') !== null)).toBe(true);
    await page.getByLabel('Sign-in code').fill(code);
    const verified = page.waitForResponse(response => response.url().endsWith('/api/auth/v2/login/code/verify'));
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    const response = await verified;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON().mode).toBe('independent');
    await expect(page).toHaveURL(/\/home$/);
    expect((await context.cookies(`${chat}/api/auth/v2/refresh`)).some(cookie => cookie.name.startsWith('zwei_refresh_') && cookie.httpOnly && cookie.secure)).toBe(true);
    await restoreSession(page, () => page.reload());
    await page.getByRole('button', {name: 'Account menu'}).click();
    await page.getByRole('menuitem', {name: 'Sign out'}).click();
    await expect(page).toHaveURL(/\/login$/);
    const replay = await page.evaluate(async data => {
      const response = await fetch('/api/auth/v2/login/code/verify', {method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({challenge_id: data.challenge, code: data.code, device_id: data.device, device_name: 'Browser', mode: 'independent'})});
      return response.status;
    }, {challenge, code, device});
    expect(replay).toBe(401);
  } finally { await context.close(); }
});

test('real HTTPS OTP request response is uniform for eligible and unknown accounts', async ({browser, request}, testInfo) => {
  const viewport = {width: 1440, height: 900};
  const context = await browser.newContext({ignoreHTTPSErrors: true, viewport});
  const decoyContext = await browser.newContext({ignoreHTTPSErrors: true, viewport});
  const page = await context.newPage();
  const decoyPage = await decoyContext.newPage();
  try {
    const eligibleEmail = `otp-privacy-eligible-${crypto.randomUUID()}@example.test`;
    const unknownEmail = `otp-privacy-unknown-${crypto.randomUUID()}@example.test`;
    await register(page, eligibleEmail);

    await page.getByLabel('Email address').fill(eligibleEmail);
    const eligibleResponse = await sendOTPRequest(page, () =>
      page.getByRole('button', {name: 'Send sign-in code'}).click());
    expect(eligibleResponse.status()).toBe(202);
    const eligiblePayload = await eligibleResponse.json() as {challenge_id: string};
    expect(Object.keys(eligiblePayload).sort()).toEqual(['challenge_id']);
    await emailCode(request, eligibleEmail);
    const eligibleNotice = await page.getByRole('status').innerText();
    expect(eligibleNotice).toContain(`If an eligible account exists for ${eligibleEmail}`);
    await page.screenshot({path: testInfo.outputPath('otp-privacy-eligible.png')});

    // Use a separate browser binding so the test measures eligibility privacy,
    // not the intentionally shared per-browser OTP cooldown.
    await decoyPage.goto(`${chat}/login`);
    await decoyPage.getByLabel('Email address').fill(unknownEmail);
    const decoyResponse = await sendOTPRequest(decoyPage, () => decoyPage.getByRole('button', {name: 'Send sign-in code'}).click());
    expect(decoyResponse.status()).toBe(202);
    const decoyPayload = await decoyResponse.json() as {challenge_id: string};
    expect(Object.keys(decoyPayload).sort()).toEqual(Object.keys(eligiblePayload).sort());
    expect(decoyResponse.status()).toBe(eligibleResponse.status());
    await expect(decoyPage.getByRole('status')).toContainText(`If an eligible account exists for ${unknownEmail}`);
    await expect(decoyPage.locator('.auth-request-error')).toBeHidden();
    await decoyPage.screenshot({path: testInfo.outputPath('otp-privacy-unknown.png')});

    const messages = await request.get('http://mailpit:8025/api/v1/messages?limit=50');
    expect(messages.ok()).toBe(true);
    const inbox = await messages.json() as {messages?: Array<{To?: Array<{Address?: string}>}>};
    expect(inbox.messages?.some(message => message.To?.some(to => to.Address === unknownEmail))).toBe(false);
  } finally {
    await context.close();
    await decoyContext.close();
  }
});

test('recipient-wide OTP delivery and proof-valid attempt cooldown preserves password and other sessions', async ({browser, request}) => {
  test.setTimeout(180_000);
  const contexts: BrowserContext[] = [];
  try {
    const oldContext = await browser.newContext({ignoreHTTPSErrors: true});
    const fixtureContext = await browser.newContext({ignoreHTTPSErrors: true});
    contexts.push(oldContext, fixtureContext);
    const oldPage = await oldContext.newPage();
    const fixture = await fixtureContext.newPage();
    const oldEmail = `otp-budget-other-${crypto.randomUUID()}@example.test`;
    const targetEmail = `otp-budget-target-${crypto.randomUUID()}@example.test`;
    await register(oldPage, oldEmail, false);
    await register(fixture, targetEmail);
    const old = await oldPage.evaluate(() => {
      const raw = localStorage.getItem('zwei.intended-session');
      if (!raw) throw new Error('Missing prior browser binding');
      const binding = JSON.parse(raw) as {browser_id: string; generation: string};
      return {browser_id: binding.browser_id, generation: binding.generation};
    });
    const seen = new Set<string>();
    const attempts: Array<{page: Page; code: string}> = [];
    for (let index = 0; index < 3; index++) {
      const context = await browser.newContext({ignoreHTTPSErrors: true});
      contexts.push(context);
      const page = await context.newPage();
      await page.goto(`${chat}/login`);
      const {code} = await requestCode(page, targetEmail, request, seen);
      attempts.push({page, code});
    }
    const extraContext = await browser.newContext({ignoreHTTPSErrors: true});
    contexts.push(extraContext);
    const extra = await extraContext.newPage();
    await extra.goto(`${chat}/login`);
    await extra.getByLabel('Email address').fill(targetEmail);
    const response = await sendOTPRequest(extra, () => extra.getByRole('button', {name: 'Send sign-in code'}).click());
    expect(response.status()).toBe(429);
    expect(Number(response.headers()['retry-after'])).toBeGreaterThan(0);
    expect(await response.json()).not.toHaveProperty('challenge_id');
    await expect(extra.getByRole('button', {name: 'Use password'})).toBeEnabled();

    for (const attempt of attempts.slice(0, 2)) {
      const wrong = `${attempt.code.slice(0, 7)}${attempt.code.endsWith('0') ? '1' : '0'}`;
      for (let count = 0; count < 5; count++) {
        await attempt.page.getByLabel('Sign-in code').fill(wrong);
        const rejected = attempt.page.waitForResponse(item => item.url().endsWith('/api/auth/v2/login/code/verify'));
        await attempt.page.getByRole('button', {name: 'Sign in', exact: true}).click();
        expect((await rejected).status()).toBe(422);
        await expect(attempt.page.getByRole('button', {name: 'Sign in', exact: true})).toBeEnabled();
      }
    }
    const last = attempts[2];
    await last.page.getByLabel('Sign-in code').fill(last.code);
    const saturated = last.page.waitForResponse(item => item.url().endsWith('/api/auth/v2/login/code/verify'));
    await last.page.getByRole('button', {name: 'Sign in', exact: true}).click();
    const throttled = await saturated;
    expect(throttled.status()).toBe(429);
    expect(Number(throttled.headers()['retry-after'])).toBeGreaterThan(0);
    expect(await throttled.json()).not.toHaveProperty('challenge_id');
    expect(await last.page.evaluate(() => localStorage.getItem('zwei.pending-verification') !== null)).toBe(true);
    await expect(last.page.getByRole('button', {name: 'Use password', exact: true})).toBeDisabled();
    await last.page.getByRole('button', {name: 'Use password instead'}).click();
    await expect(last.page.getByText('The earlier code sign-in may still have created a session', {exact: false})).toBeVisible();
    await last.page.getByLabel('Password').fill(password);
    const signedIn = last.page.waitForResponse(item => item.url().endsWith('/api/auth/v2/login') && item.status() === 200);
    await last.page.getByRole('button', {name: 'Start new password session'}).click();
    expect((await signedIn).request().postDataJSON().mode).toBe('independent');
    await expect(last.page).toHaveURL(/\/home$/);
    const oldStatus = await oldPage.evaluate(async selector => {
      const response = await fetch('/api/auth/v2/refresh', {method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(selector)});
      return response.status;
    }, old);
    expect(oldStatus).toBe(200);
  } finally { await Promise.allSettled(contexts.map(context => context.close())); }
});

test('real HTTPS verification creates an independent head and preserves the prior head', async ({browser, request}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const page = await context.newPage();
  try {
    const email = `otp-replace-${crypto.randomUUID()}@example.test`;
    await register(page, email, false);
    const old = await page.evaluate(() => {
      const raw = localStorage.getItem('zwei.intended-session');
      if (!raw) throw new Error('Missing previous browser binding');
      const value = JSON.parse(raw) as {browser_id: string; generation: string};
      return {browser_id: value.browser_id, generation: value.generation};
    });
    await page.route('**/api/auth/v2/refresh', route => route.fulfill({status: 503, json: {error: 'unavailable'}}));
    await page.goto(`${chat}/login`);
    await expect(page.getByText('We couldn\'t restore your session', {exact: false})).toBeVisible();
    await page.unroute('**/api/auth/v2/refresh');
    const {code} = await requestCode(page, email, request);
    await page.getByLabel('Sign-in code').fill(code);
    const verified = page.waitForResponse(response => response.url().endsWith('/api/auth/v2/login/code/verify'));
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    const response = await verified;
    expect(response.status()).toBe(200);
    const payload = response.request().postDataJSON() as {mode?: string; browser_id?: string; generation?: string};
    expect(payload.mode).toBe('independent');
    expect(payload.browser_id).toBeUndefined();
    expect(payload.generation).toBeUndefined();
    const session = await response.json() as {browser_id: string};
    expect(session.browser_id).not.toBe(old.browser_id);
    await expect(page).toHaveURL(/\/home$/);
    await restoreSession(page, () => page.reload());
    const oldStatus = await page.evaluate(async selector => {
      const result = await fetch('/api/auth/v2/refresh', {method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(selector)});
      return result.status;
    }, old);
    expect(oldStatus).toBe(200);
  } finally { await context.close(); }
});

test('confirmed OTP recovery preserves the prior binding, head and push registration', async ({browser, request}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const page = await context.newPage();
  const database = new Client(fixtureDatabaseConfig(process.env));
  let subscriptionId: string | undefined;
  try {
    await database.connect();
    const email = `otp-recovery-prior-${crypto.randomUUID()}@example.test`;
    await register(page, email, false);
    const prior = await page.evaluate(() => {
      const raw = localStorage.getItem('zwei.intended-session');
      if (!raw) throw new Error('Missing previous browser binding');
      return JSON.parse(raw) as {subject: string; browser_id: string; generation: string};
    });
    const fingerprint = Buffer.concat([Buffer.from(crypto.randomUUID().replace(/-/g, ''), 'hex'), Buffer.from(crypto.randomUUID().replace(/-/g, ''), 'hex')]);
    const inserted = await database.query<{id: string}>(`INSERT INTO push_subscriptions(user_id, device_id, endpoint_fingerprint, encryption_version, encrypted_subscription)
      SELECT s.user_id, s.device_id, $3, 'v1', decode('01','hex') FROM browser_auth_heads h JOIN sessions s ON s.refresh_token_hash=h.current_refresh_hash
      WHERE current_database()='messenger_test' AND h.browser_id=$1 AND h.generation=$2 RETURNING id`, [prior.browser_id, prior.generation, fingerprint]);
    if (inserted.rowCount !== 1) throw new Error('Could not establish prior push fixture');
    subscriptionId = inserted.rows[0].id;
    await page.route('**/api/auth/v2/refresh', route => route.fulfill({status: 503, json: {error: 'unavailable'}}));
    await page.goto(`${chat}/login`);
    await expect(page.getByText('We couldn\'t restore your session', {exact: false})).toBeVisible();
    await page.unroute('**/api/auth/v2/refresh');
    const {code} = await requestCode(page, email, request);
    const wrong = `${code.slice(0, 7)}${code.endsWith('0') ? '1' : '0'}`;
    await page.getByLabel('Sign-in code').fill(wrong);
    const verified = page.waitForResponse(item => item.url().endsWith('/api/auth/v2/login/code/verify'));
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    expect((await verified).status()).toBe(422);
    const fenced = page.waitForResponse(item => item.url().endsWith('/api/auth/v2/login/code/fence'));
    await page.getByRole('button', {name: 'Restart sign-in'}).click();
    expect((await fenced).status()).toBe(204);
    await expect.poll(() => page.evaluate(() => localStorage.getItem('zwei.pending-verification'))).toBeNull();
    expect(await page.evaluate(binding => localStorage.getItem('zwei.intended-session') === JSON.stringify(binding), prior)).toBe(true);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('zwei.explicit-otp-policy') ?? '{}').allowed_binding === null)).toBe(true);
    const push = await database.query(`SELECT 1 FROM push_subscriptions WHERE current_database()='messenger_test' AND id=$1`, [subscriptionId]);
    expect(push.rowCount).toBe(1);
    const oldStatus = await page.evaluate(async selector => {
      const result = await fetch('/api/auth/v2/refresh', {method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({browser_id: selector.browser_id, generation: selector.generation})});
      return result.status;
    }, prior);
    expect(oldStatus).toBe(200);
  } finally {
    if (subscriptionId) await database.query(`DELETE FROM push_subscriptions WHERE current_database()='messenger_test' AND id=$1`, [subscriptionId]);
    await Promise.allSettled([database.end(), context.close()]);
  }
});

test('independent password sign-in after recovery leaves an unrelated ambient head live', async ({browser}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const otherContext = await browser.newContext({ignoreHTTPSErrors: true});
  try {
    const page = await context.newPage();
    const other = await otherContext.newPage();
    const firstEmail = `otp-ambient-${crypto.randomUUID()}@example.test`;
    const secondEmail = `otp-password-${crypto.randomUUID()}@example.test`;
    await register(page, firstEmail, false);
    await register(other, secondEmail);
    const previous = await page.evaluate(() => {
      const raw = localStorage.getItem('zwei.intended-session');
      if (!raw) throw new Error('Missing previous browser binding');
      const value = JSON.parse(raw) as {browser_id: string; generation: string};
      localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
      localStorage.removeItem('zwei.intended-session');
      return {browser_id: value.browser_id, generation: value.generation};
    });
    const ambientNames = (await context.cookies(`${chat}/api/auth/v2/refresh`)).filter(cookie => cookie.name.startsWith('zwei_refresh_')).map(cookie => cookie.name);
    expect(ambientNames.length).toBeGreaterThan(0);
    await page.goto(`${chat}/login`);
    await page.getByRole('button', {name: 'Use password'}).click();
    await page.getByLabel('Email address').fill(secondEmail);
    await page.getByLabel('Password').fill(password);
    const responsePromise = page.waitForResponse(response => response.url().endsWith('/api/auth/v2/login') && response.request().method() === 'POST');
    await page.getByRole('button', {name: 'Start new password session'}).click();
    const response = await responsePromise;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON().mode).toBe('independent');
    await expect(page).toHaveURL(/\/home$/);
    const afterNames = (await context.cookies(`${chat}/api/auth/v2/refresh`)).filter(cookie => cookie.name.startsWith('zwei_refresh_')).map(cookie => cookie.name);
    expect(ambientNames.every(name => afterNames.includes(name))).toBe(true);
    const status = await page.evaluate(async selector => {
      const response = await fetch('/api/auth/v2/refresh', {method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(selector)});
      return response.status;
    }, previous);
    expect(status).toBe(200);
    await restoreSession(page, () => page.reload());
  } finally { await Promise.allSettled([context.close(), otherContext.close()]); }
});

test('recovery password sign-in retains the lock after navigation and does not replace another account', async ({browser}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const otherContext = await browser.newContext({ignoreHTTPSErrors: true});
  const first = await context.newPage();
  const fixture = await otherContext.newPage();
  let release = (): void => {};
  const gate = new Promise<void>(resolve => release = resolve);
  let committed = (): void => {};
  const serverCommitted = new Promise<void>(resolve => committed = resolve);
  let issued: {browser_id: string; generation: string} | undefined;
  try {
    const firstEmail = `password-late-${crypto.randomUUID()}@example.test`;
    const secondEmail = `password-other-${crypto.randomUUID()}@example.test`;
    await register(first, firstEmail);
    await register(fixture, secondEmail);
    await first.evaluate(() => localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null})));
    await first.route('**/api/auth/v2/login', async route => {
      const request = route.request().postDataJSON() as {mode?: string};
      if (request.mode !== 'independent') throw new Error('Expected independent password mode');
      const response = await route.fetch();
      if (response.status() !== 200) throw new Error('The server did not commit password sign-in');
      const session = await response.json() as {browser_id: string; generation: string};
      issued = {browser_id: session.browser_id, generation: session.generation};
      committed();
      await gate;
      await route.fulfill({response});
    });
    await first.getByRole('button', {name: 'Use password'}).click();
    await first.getByLabel('Email address').fill(firstEmail);
    await first.getByLabel('Password').fill(password);
    await first.getByRole('button', {name: 'Start new password session'}).click();
    await serverCommitted;
    await first.getByRole('link', {name: 'Create one'}).click();
    await expect(first).toHaveURL(/\/sign-up$/);
    const second = await context.newPage();
    await second.goto(`${chat}/login`);
    await second.getByRole('button', {name: 'Use password'}).click();
    await second.getByLabel('Email address').fill(secondEmail);
    await second.getByLabel('Password').fill(password);
    let requests = 0;
    second.on('request', outgoing => { if (outgoing.url().endsWith('/api/auth/v2/login')) requests++; });
    await second.getByRole('button', {name: 'Start new password session'}).click();
    await expect(second.getByRole('button', {name: 'Start new password session'})).toBeDisabled();
    expect(requests).toBe(0);
    const signedIn = second.waitForResponse(response => response.url().endsWith('/api/auth/v2/login') && response.status() === 200);
    release();
    const response = await signedIn;
    expect(response.request().postDataJSON().mode).toBe('independent');
    await expect(second).toHaveURL(/\/home$/);
    if (!issued) throw new Error('Missing first browser selector');
    const firstStillLive = await second.evaluate(async selector => {
      const response = await fetch('/api/auth/v2/refresh', {method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(selector)});
      return response.status;
    }, issued);
    expect(firstStillLive).toBe(200);
    await restoreSession(second, () => second.reload());
  } finally { release(); await Promise.allSettled([context.close(), otherContext.close()]); }
});

for (const recoveryPolicy of [false, true]) test(`invitation registration with recovery policy ${recoveryPolicy} leaves an unrelated ambient head live`, async ({browser}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const page = await context.newPage();
  try {
    const oldEmail = `invite-ambient-${crypto.randomUUID()}@example.test`;
    const newEmail = `invite-selected-${crypto.randomUUID()}@example.test`;
    await register(page, oldEmail, false);
    const old = await page.evaluate(recovery => {
      const raw = localStorage.getItem('zwei.intended-session');
      if (!raw) throw new Error('Missing previous browser binding');
      const value = JSON.parse(raw) as {browser_id: string; generation: string};
      if (recovery) localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
      else localStorage.removeItem('zwei.explicit-otp-policy');
      localStorage.removeItem('zwei.intended-session');
      return {browser_id: value.browser_id, generation: value.generation};
    }, recoveryPolicy);
    const oldCookies = (await context.cookies(`${chat}/api/auth/v2/refresh`)).filter(cookie => cookie.name.startsWith('zwei_refresh_')).map(cookie => cookie.name);
    expect(oldCookies.length).toBeGreaterThan(0);
    const token = await fixtureToken(admin, adminEmail, password, 'Independent invitation fixture');
    const invited = await context.request.post(`${admin}/api/admin/invitations`, {headers: {Authorization: `${token.token_type} ${token.access_token}`}, data: {email: newEmail}});
    expect(invited.status()).toBe(201);
    const {code} = await invited.json() as {code: string};
    await page.goto(`${chat}/sign-up?invite=1&code=${encodeURIComponent(code)}`);
    for (const [field, value] of Object.entries({email: newEmail, firstName: 'New', lastName: 'User', nickName: 'New User', password, confirmPassword: password})) {
      await page.locator(`[formControlName="${field}"]`).fill(value);
    }
    const registered = page.waitForResponse(response => response.url().endsWith('/api/auth/v2/register') && response.request().method() === 'POST');
    await page.getByRole('button', {name: 'Create account'}).click();
    const response = await registered;
    expect(response.status()).toBe(201);
    const payload = response.request().postDataJSON() as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['device_id', 'display_name', 'email', 'invitation_code', 'mode', 'password']);
    expect(payload.mode).toBe('independent');
    await expect(page).toHaveURL(/\/home$/);
    const afterCookies = (await context.cookies(`${chat}/api/auth/v2/refresh`)).filter(cookie => cookie.name.startsWith('zwei_refresh_')).map(cookie => cookie.name);
    expect(oldCookies.every(name => afterCookies.includes(name))).toBe(true);
    const oldStatus = await page.evaluate(async selector => {
      const response = await fetch('/api/auth/v2/refresh', {method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(selector)});
      return response.status;
    }, old);
    expect(oldStatus).toBe(200);
    await restoreSession(page, () => page.reload());
  } finally { await context.close(); }
});

test('a late independent invitation response is not adopted after navigation', async ({browser}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const page = await context.newPage();
  let release = (): void => {};
  const gate = new Promise<void>(resolve => release = resolve);
  let committed = (): void => {};
  const serverCommitted = new Promise<void>(resolve => committed = resolve);
  try {
    const email = `invite-late-${crypto.randomUUID()}@example.test`;
    const token = await fixtureToken(admin, adminEmail, password, 'Late invitation fixture');
    const invited = await context.request.post(`${admin}/api/admin/invitations`, {headers: {Authorization: `${token.token_type} ${token.access_token}`}, data: {email}});
    expect(invited.status()).toBe(201);
    const {code} = await invited.json() as {code: string};
    await page.addInitScript(() => localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null})));
    await page.goto(`${chat}/sign-up?invite=1&code=${encodeURIComponent(code)}`);
    await page.route('**/api/auth/v2/register', async route => {
      if (route.request().postDataJSON().mode !== 'independent') throw new Error('Expected independent invitation mode');
      const response = await route.fetch();
      if (response.status() !== 201) throw new Error('The server did not commit invitation registration');
      committed();
      await gate;
      await route.fulfill({response});
    });
    for (const [field, value] of Object.entries({email, firstName: 'Late', lastName: 'User', nickName: 'Late User', password, confirmPassword: password})) {
      await page.locator(`[formControlName="${field}"]`).fill(value);
    }
    await page.getByRole('button', {name: 'Create account'}).click();
    await serverCommitted;
    await page.getByRole('link', {name: 'Sign in'}).click();
    await expect(page).toHaveURL(/\/login$/);
    release();
    await expect.poll(() => page.evaluate(() => localStorage.getItem('zwei.intended-session'))).toBeNull();
    await page.getByRole('button', {name: 'Use password'}).click();
    await page.getByLabel('Email address').fill(email);
    await page.getByLabel('Password').fill(password);
    const signedIn = page.waitForResponse(response => response.url().endsWith('/api/auth/v2/login') && response.status() === 200);
    await page.getByRole('button', {name: 'Start new password session'}).click();
    expect((await signedIn).request().postDataJSON().mode).toBe('independent');
    await expect(page).toHaveURL(/\/home$/);
  } finally { release(); await context.close(); }
});

test('real cookie verification outlives route destruction and another tab fences it before restart', async ({browser, request}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const page = await context.newPage();
  let release = (): void => {};
  const gate = new Promise<void>(resolve => release = resolve);
  let committed = (): void => {};
  const serverCommitted = new Promise<void>(resolve => committed = resolve);
  let issued: {browser_id: string; generation: string} | undefined;
  try {
    const email = `otp-recovery-${crypto.randomUUID()}@example.test`;
    await register(page, email);
    const {challenge, code} = await requestCode(page, email, request);
    const device = await page.evaluate(() => localStorage.getItem('zwei_device_id'));
    if (!device) throw new Error('Missing device identity');
    await page.route('**/api/auth/v2/login/code/verify', async route => {
      const response = await route.fetch();
      if (response.status() !== 200) throw new Error('The server did not commit verification');
      const session = await response.json() as {browser_id: string; generation: string};
      issued = {browser_id: session.browser_id, generation: session.generation};
      committed();
      await gate;
      await route.fulfill({response});
    });
    await page.getByLabel('Sign-in code').fill(code);
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    await serverCommitted;
    await expect.poll(() => page.evaluate(() => localStorage.getItem('zwei.pending-verification') !== null)).toBe(true);
    await page.getByRole('link', {name: 'Create one'}).click();
    await expect(page).toHaveURL(/\/sign-up$/);
    const other = await context.newPage();
    await other.goto(`${chat}/login`);
    await expect(other.getByRole('button', {name: 'Restart sign-in'})).toBeVisible();
    let fenceRequests = 0;
    other.on('request', outgoing => { if (outgoing.url().endsWith('/api/auth/v2/login/code/fence')) fenceRequests++; });
    await other.getByRole('button', {name: 'Restart sign-in'}).click();
    await expect(other.getByRole('button', {name: 'Restart sign-in'})).toBeDisabled();
    expect(fenceRequests).toBe(0);
    const fenced = other.waitForResponse(response => response.url().endsWith('/api/auth/v2/login/code/fence'));
    release();
    expect((await fenced).status()).toBe(204);
    await expect.poll(() => other.evaluate(() => localStorage.getItem('zwei.pending-verification'))).toBeNull();
    await expect(other.getByRole('button', {name: 'Send sign-in code'})).toBeVisible();
    expect(await other.evaluate(() => localStorage.getItem('zwei.intended-session'))).toBeNull();
    expect((await context.cookies(`${chat}/api/auth/v2/refresh`)).some(cookie => cookie.name.startsWith('zwei_refresh_') && cookie.httpOnly && cookie.secure)).toBe(true);
    if (!issued) throw new Error('Missing issued browser selector');
    const refreshStatus = await other.evaluate(async selector => {
      const response = await fetch('/api/auth/v2/refresh', {method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(selector)});
      return response.status;
    }, issued);
    expect(refreshStatus).toBe(401);
    const replay = await other.evaluate(async data => {
      const response = await fetch('/api/auth/v2/login/code/verify', {method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({challenge_id: data.challenge, code: data.code, device_id: data.device, device_name: 'Browser', mode: 'independent'})});
      return response.status;
    }, {challenge, code, device});
    expect(replay).toBe(401);
  } finally { release(); await context.close(); }
});

test('a concurrent valid verification cannot be adopted after a request-local wrong-code response', async ({browser, request}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const page = await context.newPage();
  let release = (): void => {};
  const gate = new Promise<void>(resolve => release = resolve);
  let rejected = (): void => {};
  const wrongFinished = new Promise<void>(resolve => rejected = resolve);
  try {
    const email = `otp-concurrent-${crypto.randomUUID()}@example.test`;
    await register(page, email);
    const {challenge, code} = await requestCode(page, email, request);
    const device = await page.evaluate(() => localStorage.getItem('zwei_device_id'));
    if (!device) throw new Error('Missing device identity');
    let first = true;
    await page.route('**/api/auth/v2/login/code/verify', async route => {
      if (!first) { await route.continue(); return; }
      first = false;
      const response = await route.fetch();
      if (response.status() !== 422) throw new Error('Expected request-local wrong-code outcome');
      rejected();
      await gate;
      await route.fulfill({response});
    });
    const wrong = `${code.slice(0, 7)}${code.endsWith('0') ? '1' : '0'}`;
    await page.getByLabel('Sign-in code').fill(wrong);
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    await wrongFinished;
    const concurrent = await context.request.post(`${chat}/api/auth/v2/login/code/verify`, {
      headers: {Origin: chat}, data: {challenge_id: challenge, code, device_id: device, device_name: 'Browser', mode: 'independent'},
    });
    expect(concurrent.status()).toBe(200);
    const session = await concurrent.json() as {browser_id: string; generation: string};
    const selector = {browser_id: session.browser_id, generation: session.generation};
    release();
    await expect(page.getByRole('button', {name: 'Sign in', exact: true})).toBeEnabled();
    expect(await page.evaluate(() => localStorage.getItem('zwei.pending-verification') !== null)).toBe(true);
    await page.getByLabel('Sign-in code').fill(code);
    const replay = page.waitForResponse(response => response.url().endsWith('/api/auth/v2/login/code/verify') && response.status() === 401);
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    await replay;
    expect(await page.evaluate(() => localStorage.getItem('zwei.intended-session'))).toBeNull();
    expect(await page.evaluate(() => localStorage.getItem('zwei.pending-verification') !== null)).toBe(true);
    const fenced = page.waitForResponse(response => response.url().endsWith('/api/auth/v2/login/code/fence'));
    await page.getByRole('button', {name: 'Restart sign-in'}).click();
    expect((await fenced).status()).toBe(204);
    const status = await page.evaluate(async selected => {
      const response = await fetch('/api/auth/v2/refresh', {method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(selected)});
      return response.status;
    }, selector);
    expect(status).toBe(401);
  } finally { release(); await context.close(); }
});

test('a late OTP Set-Cookie after independent password success is never selected on reload or another tab', async ({browser, request}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const otherContext = await browser.newContext({ignoreHTTPSErrors: true});
  const page = await context.newPage();
  const fixture = await otherContext.newPage();
  let release = (): void => {};
  const gate = new Promise<void>(resolve => release = resolve);
  let committed = (): void => {};
  const serverCommitted = new Promise<void>(resolve => committed = resolve);
  let issued: {browser_id: string; generation: string} | undefined;
  let lateCookieName = '';
  try {
    const otpEmail = `otp-late-cookie-${crypto.randomUUID()}@example.test`;
    const passwordEmail = `otp-password-choice-${crypto.randomUUID()}@example.test`;
    await register(page, otpEmail);
    await register(fixture, passwordEmail);
    const {challenge, code} = await requestCode(page, otpEmail, request);
    const device = await page.evaluate(() => localStorage.getItem('zwei_device_id'));
    if (!device) throw new Error('Missing device identity');
    const wrong = `${code.slice(0, 7)}${code.endsWith('0') ? '1' : '0'}`;
    await page.getByLabel('Sign-in code').fill(wrong);
    const wrongResponse = page.waitForResponse(response => response.url().endsWith('/api/auth/v2/login/code/verify'));
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    expect((await wrongResponse).status()).toBe(422);
    await expect(page.getByRole('button', {name: 'Use password instead'})).toBeEnabled();

    const latePage = await context.newPage();
    await latePage.goto(`${chat}/login`);
    await latePage.route('**/api/auth/v2/login/code/verify', async route => {
      const response = await route.fetch();
      if (response.status() !== 200) throw new Error('The server did not commit the late OTP request');
      const session = await response.json() as {browser_id: string; generation: string};
      issued = {browser_id: session.browser_id, generation: session.generation};
      const cookies = await response.headersArray();
      lateCookieName = cookies.filter(header => header.name.toLowerCase() === 'set-cookie').map(header => header.value.split('=', 1)[0]).find(name => name.startsWith('zwei_refresh_')) ?? '';
      if (!lateCookieName) throw new Error('Missing late refresh cookie');
      committed();
      await gate;
      await route.fulfill({response});
    });
    const lateResponse = latePage.evaluate(async data => {
      const response = await fetch('/api/auth/v2/login/code/verify', {method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({challenge_id: data.challenge, code: data.code, device_id: data.device, device_name: 'Browser', mode: 'independent'})});
      return response.status;
    }, {challenge, code, device});
    await serverCommitted;
    // route.fetch() may update Playwright's browser-context cookie jar before
    // the intercepted response is released. The behavior under test is that
    // the application never selects this independently issued session.
    await page.getByRole('button', {name: 'Use password instead'}).click();
    await expect(page.getByText('The earlier code sign-in may still have created a session', {exact: false})).toBeVisible();
    await page.getByLabel('Email address').fill(passwordEmail);
    await page.getByLabel('Password').fill(password);
    const signedIn = page.waitForResponse(response => response.url().endsWith('/api/auth/v2/login') && response.status() === 200);
    await page.getByRole('button', {name: 'Start new password session'}).click();
    const response = await signedIn;
    expect(response.request().postDataJSON().mode).toBe('independent');
    const selected = await response.json() as {access_token: string; browser_id: string; generation: string};
    const selectedSubject = (JSON.parse(Buffer.from(selected.access_token.split('.')[1], 'base64url').toString()) as {sub: string}).sub;
    const selectedBinding = {subject: selectedSubject, browser_id: selected.browser_id, generation: selected.generation};
    await expect(page).toHaveURL(/\/home$/);
    release();
    expect(await lateResponse).toBe(200);
    expect((await context.cookies(`${chat}/api/auth/v2/refresh`)).some(cookie => cookie.name === lateCookieName)).toBe(true);
    const refreshRequests: Array<{browser_id: string; generation: string}> = [];
    context.on('request', request => {
      if (request.url().endsWith('/api/auth/v2/refresh') && request.method() === 'POST') refreshRequests.push(request.postDataJSON() as {browser_id: string; generation: string});
    });
    await restoreSession(page, () => page.reload());
    expect(await page.evaluate(binding => {
      const raw = localStorage.getItem('zwei.intended-session');
      if (!raw) return false;
      const current = JSON.parse(raw) as typeof binding;
      return current.subject === binding.subject && current.browser_id === binding.browser_id && current.generation === binding.generation;
    }, selectedBinding)).toBe(true);
    const other = await context.newPage();
    const restored = other.waitForResponse(item => item.url().endsWith('/api/auth/v2/refresh') && item.status() === 200);
    await other.goto(`${chat}/home`);
    await restored;
    await expect(other).toHaveURL(/\/home$/);
    expect(await other.evaluate(binding => {
      const raw = localStorage.getItem('zwei.intended-session');
      if (!raw) return false;
      const current = JSON.parse(raw) as typeof binding;
      return current.subject === binding.subject && current.browser_id === binding.browser_id && current.generation === binding.generation;
    }, selectedBinding)).toBe(true);
    expect(refreshRequests.length).toBeGreaterThanOrEqual(2);
    expect(refreshRequests.every(selector => selector.browser_id === selected.browser_id && selector.generation === selected.generation)).toBe(true);
    if (!issued) throw new Error('Missing late browser selector');
    const lateStillActive = await other.evaluate(async selector => {
      const response = await fetch('/api/auth/v2/refresh', {method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(selector)});
      return response.status;
    }, issued);
    expect(lateStillActive).toBe(200);
  } finally { release(); await Promise.allSettled([context.close(), otherContext.close()]); }
});

test('missing browser proof remains visibly unconfirmed and cannot restart sign-in', async ({browser, request}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const page = await context.newPage();
  try {
    const email = `otp-no-proof-${crypto.randomUUID()}@example.test`;
    await register(page, email);
    const {challenge, code} = await requestCode(page, email, request);
    await context.clearCookies({name: `zwei_otp_ch_${challenge}`});
    await page.getByLabel('Sign-in code').fill(code);
    const verified = page.waitForResponse(response => response.url().endsWith('/api/auth/v2/login/code/verify'));
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    expect((await verified).status()).toBe(401);
    const fenced = page.waitForResponse(response => response.url().endsWith('/api/auth/v2/login/code/fence'));
    const restarted = page.waitForResponse(response => response.url().endsWith('/api/auth/v2/login/code/restart'));
    await page.getByRole('button', {name: 'Restart sign-in'}).click();
    expect((await fenced).status()).toBe(401);
    expect((await restarted).status()).toBe(409);
    await expect(page.getByText('The server is still checking', {exact: false})).toBeVisible();
    await expect(page.getByRole('button', {name: 'Resend code'})).toBeDisabled();
    expect(await page.evaluate(() => localStorage.getItem('zwei.pending-verification') !== null)).toBe(true);
    // The test runner guard permits only the disposable messenger_test DB.
    const database = new Client(fixtureDatabaseConfig(process.env));
    try {
      await database.connect();
      const expired = await database.query(`UPDATE login_otp_fence_records SET expires_at=clock_timestamp()-interval '1 second' WHERE current_database()='messenger_test' AND challenge_id=$1`, [Buffer.from(challenge, 'base64url')]);
      expect(expired.rowCount).toBe(1);
    } finally { await database.end(); }
    const restartConfirmed = page.waitForResponse(response => response.url().endsWith('/api/auth/v2/login/code/restart'));
    await page.getByRole('button', {name: 'Restart sign-in'}).click();
    expect((await restartConfirmed).status()).toBe(204);
    await expect.poll(() => page.evaluate(() => localStorage.getItem('zwei.pending-verification'))).toBeNull();
    await expect(page.getByText('The interrupted sign-in may still have created a session', {exact: false})).toBeVisible();
    await page.getByRole('button', {name: 'Use password'}).click();
    await page.getByLabel('Email address').fill(email);
    await page.getByLabel('Password').fill(password);
    const independent = page.waitForResponse(response => response.url().endsWith('/api/auth/v2/login') && response.request().method() === 'POST');
    await page.getByRole('button', {name: 'Start new password session'}).click();
    const signedIn = await independent;
    expect(signedIn.status()).toBe(200);
    expect(signedIn.request().postDataJSON().mode).toBe('independent');
    await expect(page).toHaveURL(/\/home$/);
    await restoreSession(page, () => page.reload());
  } finally { await context.close(); }
});

test('a timed-out committed verification remains pending until a real fence', async ({browser, request}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const page = await context.newPage();
  let release = (): void => {};
  const gate = new Promise<void>(resolve => release = resolve);
  let committed = (): void => {};
  const serverCommitted = new Promise<void>(resolve => committed = resolve);
  let issued: {browser_id: string; generation: string} | undefined;
  try {
    const email = `otp-timeout-${crypto.randomUUID()}@example.test`;
    await register(page, email);
    const {code} = await requestCode(page, email, request);
    await page.route('**/api/auth/v2/login/code/verify', async route => {
      const response = await route.fetch();
      if (response.status() !== 200) throw new Error('The server did not commit verification');
      const session = await response.json() as {browser_id: string; generation: string};
      issued = {browser_id: session.browser_id, generation: session.generation};
      committed();
      await gate;
      try { await route.fulfill({response}); } catch { /* The browser may have aborted the timed-out request. */ }
    });
    await page.getByLabel('Sign-in code').fill(code);
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    await serverCommitted;
    await expect(page.getByRole('button', {name: 'Restart sign-in'})).toBeEnabled({timeout: 40_000});
    expect(await page.evaluate(() => localStorage.getItem('zwei.pending-verification') !== null)).toBe(true);
    const fenced = page.waitForResponse(response => response.url().endsWith('/api/auth/v2/login/code/fence'));
    await page.getByRole('button', {name: 'Restart sign-in'}).click();
    expect((await fenced).status()).toBe(204);
    release();
    await expect.poll(() => page.evaluate(() => localStorage.getItem('zwei.pending-verification'))).toBeNull();
    expect(await page.evaluate(() => localStorage.getItem('zwei.intended-session'))).toBeNull();
    if (!issued) throw new Error('Missing issued browser selector');
    const status = await page.evaluate(async selector => {
      const response = await fetch('/api/auth/v2/refresh', {method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(selector)});
      return response.status;
    }, issued);
    expect(status).toBe(401);
  } finally { release(); await context.close(); }
});

for (const priorHead of [false, true]) {
  test(`staged independent session with prior head ${priorHead} survives failed intent removal and fences after reload`, async ({browser, request}) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({ignoreHTTPSErrors: true});
    const page = await context.newPage();
    try {
      await page.addInitScript(() => {
        const remove = Storage.prototype.removeItem;
        Storage.prototype.removeItem = function(key: string) {
          if (this === localStorage && key === 'zwei.pending-verification' && !sessionStorage.getItem('e2e-intent-removal-failed')) {
            sessionStorage.setItem('e2e-intent-removal-failed', '1');
            throw new DOMException('Unavailable', 'SecurityError');
          }
          return remove.call(this, key);
        };
      });
      const email = `otp-staged-${priorHead}-${crypto.randomUUID()}@example.test`;
      await register(page, email, !priorHead);
      if (priorHead) {
        await page.route('**/api/auth/v2/refresh', route => route.fulfill({status: 503, json: {error: 'unavailable'}}));
        await page.goto(`${chat}/login`);
        await expect(page.getByText('We couldn\'t restore your session', {exact: false})).toBeVisible();
        await page.unroute('**/api/auth/v2/refresh');
      }
      const {code} = await requestCode(page, email, request);
      await page.getByLabel('Sign-in code').fill(code);
      const verified = page.waitForResponse(response => response.url().endsWith('/api/auth/v2/login/code/verify'));
      await page.getByRole('button', {name: 'Sign in', exact: true}).click();
      const response = await verified;
      expect(response.status()).toBe(200);
      expect(response.request().postDataJSON().mode).toBe('independent');
      await expect(page.getByRole('button', {name: 'Restart sign-in'})).toBeEnabled();
      const staged = await page.evaluate(() => {
        const raw = localStorage.getItem('zwei.pending-verification');
        const value = raw ? JSON.parse(raw) as {result_binding?: {browser_id: string; generation: string}} : null;
        return value?.result_binding ?? null;
      });
      if (!staged) throw new Error('Missing staged browser binding');
      await page.reload();
      await expect(page.getByRole('button', {name: 'Restart sign-in'})).toBeVisible();
      const fenced = page.waitForResponse(result => result.url().endsWith('/api/auth/v2/login/code/fence'));
      await page.getByRole('button', {name: 'Restart sign-in'}).click();
      expect((await fenced).status()).toBe(204);
      await expect.poll(() => page.evaluate(() => localStorage.getItem('zwei.pending-verification'))).toBeNull();
      expect(await page.evaluate(() => localStorage.getItem('zwei.intended-session'))).toBeNull();
      const status = await page.evaluate(async selector => {
        const response = await fetch('/api/auth/v2/refresh', {method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(selector)});
        return response.status;
      }, {browser_id: staged.browser_id, generation: staged.generation});
      expect(status).toBe(401);
    } finally { await context.close(); }
  });
}

test('KYC host stays password-only and rejects the code request endpoint', async ({browser}) => {
  const context = await browser.newContext({ignoreHTTPSErrors: true, httpCredentials: {
    username: process.env.KYC_BASIC_AUTH_USER ?? 'kyc-admin', password: process.env.KYC_BASIC_AUTH_PASSWORD ?? 'local-basic-auth-change-me',
  }});
  try {
    const page = await context.newPage();
    await page.goto(`${admin}/login`);
    await expect(page.getByLabel('Password')).toBeVisible();
    await expect(page.getByRole('button', {name: 'Use email code'})).toHaveCount(0);
    const status = await page.evaluate(async () => {
      const response = await fetch('/api/auth/v2/login/code/request', {method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({email: 'admin@example.test', device_id: 'device-e2e'})});
      return response.status;
    });
    expect(status).toBe(403);
  } finally { await context.close(); }
});

test('real HTTPS OTP source flood is rejected without recording secrets in artifacts', async ({browser}) => {
  test.setTimeout(120_000);
  // Every E2E browser shares one source IP. Wait for the database's actual
  // rolling window rather than relying on this spec's incomplete request timer.
  const database = new Client(fixtureDatabaseConfig(process.env));
  try {
    await database.connect();
    await waitForCleanOTPRequestWindow(database);
    const statuses: number[] = [];
    for (let index = 0; index < 7; index++) {
      // The browser limiter permits only one OTP request per browser binding
      // per minute. Use fresh isolated browser jars so this verifies the
      // shared source-IP limiter rather than the per-browser guard.
      const context = await browser.newContext({ignoreHTTPSErrors: true});
      try {
        const page = await context.newPage();
        await page.goto(`${chat}/login`);
        const status = await page.evaluate(async ({index}) => {
          const result = await fetch('/api/auth/v2/login/code/request', {
            method: 'POST',
            credentials: 'include',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({email: `otp-source-flood-${index}-${crypto.randomUUID()}@example.test`, device_id: crypto.randomUUID()}),
          });
          return result.status;
        }, {index});
        statuses.push(status);
      } finally {
        await context.close();
      }
    }
    // A denied source attempt is budgeted too. Keep this intentional burst
    // from consuming the next scenario's source window.
    lastOTPRequestAt = Date.now();
    otpSourceRequestTimes.push(lastOTPRequestAt);
    otpRequestCooldownUntil = lastOTPRequestAt + 60_100;
    expect(statuses.slice(0, 6)).toEqual(Array(6).fill(202));
    expect(statuses[6]).toBe(429);
  } finally {
    await database.end();
  }
});
