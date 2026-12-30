import {workspaceProfile} from './workspace-actions';
import {APIRequestContext, BrowserContext, expect, Page, Request, Response, test} from '@playwright/test';
import {Client} from 'pg';
import {fixtureDatabaseConfig} from './legacy-message-fixture';
import {fixtureToken, restoreSession} from './session-helpers';

// The flow handles email codes and session responses. Never retain their values
// in Playwright traces, automatic screenshots, or assertion diagnostics.
test.use({trace: 'off', screenshot: 'off'});
const chat = process.env.BASE_URL ?? 'https://chat.localhost';
const admin = process.env.ADMIN_BASE_URL ?? 'https://kyc.localhost';
const auth = 'https://auth.localhost';
const adminEmail = process.env.E2E_ADMIN_EMAIL ?? 'e2e-admin@example.test';
const password = process.env.E2E_ADMIN_PASSWORD ?? 'Password123!';
const sessionIntentKey = 'zwei.auth.v3.session:https://auth.localhost';
const logoutPath = '/api/auth/v3/logout';
const logoutURL = `${auth}${logoutPath}`;
let lastOTPRequestAt = 0;
let otpRequestCooldownUntil = 0;
const otpSourceRequestTimes: number[] = [];
let testStartedAt = 0;

test.beforeEach(() => { testStartedAt = performance.now(); });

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
  if (signOut) await completeSignOut(page);
}

function isLogoutRequest(request: Request): boolean {
  return request.method() === 'POST' && request.url() === logoutURL;
}

// The login page can open while logout is still in flight or after it fails.
async function completeSignOut(page: Page): Promise<void> {
  const operation = `Sign-out: POST ${logoutPath}`;
  // Leave time for the diagnostic and context cleanup before Playwright times out.
  const deadline = testStartedAt + test.info().timeout - 1_000;
  const remaining = () => Math.max(1, Math.floor(deadline - performance.now()));
  const elapsed = (start: number, end = performance.now()) => `${Math.round(end - start)} ms`;
  let dispatch: {request: Request; at: number} | undefined;
  type Result = {status: number | 'network abort' | 'network timeout' | 'connection reset' | 'network failure'; at: number};
  let finish: (result: Result) => void = () => {};
  const finished = new Promise<Result>(resolve => { finish = resolve; });
  const onRequest = (request: Request): void => {
    if (!dispatch && isLogoutRequest(request)) dispatch = {request, at: performance.now()};
  };
  const onResponse = (response: Response): void => {
    if (response.request() === dispatch?.request) finish({status: response.status(), at: performance.now()});
  };
  const onFailure = (request: Request): void => {
    if (request !== dispatch?.request) return;
    const at = performance.now();
    switch (request.failure()?.errorText) {
      case 'net::ERR_ABORTED': finish({status: 'network abort', at}); break;
      case 'net::ERR_TIMED_OUT': finish({status: 'network timeout', at}); break;
      case 'net::ERR_CONNECTION_RESET': finish({status: 'connection reset', at}); break;
      default: finish({status: 'network failure', at});
    }
  };
  page.on('request', onRequest);
  page.on('response', onResponse);
  page.on('requestfailed', onFailure);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wireOutcome: string;
  try {
    const menuStartedAt = performance.now();
    const confirmation = page.getByRole('dialog', {name: 'Sign out all sessions?'});
    try {
      await workspaceProfile(page).click({timeout: remaining()});
      await page.getByRole('button', {name: 'Sign out all sessions', exact: true}).click({timeout: remaining()});
      await expect(confirmation.getByRole('button', {name: 'Cancel'})).toBeFocused({timeout: remaining()});
    } catch { throw new Error(`${operation} could not open sign-out confirmation after ${elapsed(menuStartedAt)}`); }
    const clickStartedAt = performance.now();
    try { await confirmation.getByRole('button', {name: 'Sign out all sessions'}).click({timeout: remaining()}); }
    catch { throw new Error(`${operation} could not click Sign out after ${elapsed(clickStartedAt)}`); }

    const result = await Promise.race([
      finished,
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), remaining()); }),
    ]);
    if (!result || !dispatch) {
      throw new Error(dispatch
        ? `${operation} was dispatched but did not finish within ${elapsed(dispatch.at)}`
        : `${operation} was not dispatched within ${elapsed(clickStartedAt)} of the Sign out click`);
    }
    const status = typeof result.status === 'number' ? `HTTP ${result.status}` : result.status;
    wireOutcome = `${operation} ended with ${status} after ${elapsed(dispatch.at, result.at)}`;
    if (result.status !== 204) throw new Error(wireOutcome);
  } finally {
    clearTimeout(timer);
    page.off('request', onRequest);
    page.off('response', onResponse);
    page.off('requestfailed', onFailure);
  }
  await expect.poll(() => hasPendingIssuance(page).catch(() => undefined), {
    message: `${wireOutcome}. A confirmed logout must leave no pending operation`,
    timeout: Math.min(5_000, remaining()),
  }).toBe(false);
  await expect.poll(async () => /\/login$/.test(page.url()) &&
    await page.getByRole('button', {name: 'Send sign-in code', exact: true}).isVisible(), {
    message: `${wireOutcome}. A confirmed logout must open the sign-in form`,
    timeout: Math.min(5_000, remaining()),
  }).toBe(true);
}

async function browserBinding(page: Page): Promise<{scopeId: string; subject: string; browserId: string; generation: string; cookieName: string}> {
  return page.evaluate(key => {
    const raw = localStorage.getItem(key);
    if (!raw) throw new Error('Missing v3 browser session intent');
    const binding = (JSON.parse(raw) as {binding: {scopeId: string; subject: string; browserId: string; generation: string; cookieName: string} | null}).binding;
    if (!binding) throw new Error('Missing v3 browser binding');
    return binding;
  }, sessionIntentKey);
}

async function refreshHead(
  context: BrowserContext,
  binding: {scopeId: string; browserId: string; generation: string; cookieName: string},
): Promise<number> {
  const selectors = {
    scope_id: binding.scopeId, request_id: crypto.randomUUID(),
    browser_id: binding.browserId, generation: binding.generation,
  };
  const headers = {Origin: chat};
  const reserved = await context.request.post(`${auth}/api/auth/v3/cookies/reserve`, {
    headers, data: {...selectors, purpose: 'rotation', cookie_name: binding.cookieName}, timeout: 15_000,
  });
  if (reserved.status() !== 201) return reserved.status();
  const response = await context.request.post(`${auth}/api/auth/v3/refresh`, {
    headers, data: {...selectors, cookie_name: binding.cookieName}, timeout: 15_000,
  });
  return response.status();
}

async function hasPendingIssuance(page: Page): Promise<boolean> {
  return page.evaluate(key => {
    const raw = localStorage.getItem(key);
    return raw !== null && (JSON.parse(raw) as {pending: unknown}).pending !== null;
  }, sessionIntentKey);
}

async function pendingOTPRequest(page: Page): Promise<{
  scope_id: string; request_id: string; browser_id: string; generation: string;
  challenge_id: string; device_id: string;
}> {
  return page.evaluate(key => {
    const raw = localStorage.getItem(key);
    if (!raw) throw new Error('Missing v3 OTP intent');
    const pending = (JSON.parse(raw) as {
      pending: {purpose?: string; scopeId?: string; requestId?: string; browserId?: string; generation?: string; challengeId?: string; deviceId?: string} | null;
    }).pending;
    if (!pending || pending.purpose !== 'otp' || !pending.scopeId || !pending.requestId ||
      !pending.browserId || !pending.generation || !pending.challengeId || !pending.deviceId) {
      throw new Error('Missing pending v3 OTP request');
    }
    return {
      scope_id: pending.scopeId, request_id: pending.requestId, browser_id: pending.browserId,
      generation: pending.generation, challenge_id: pending.challengeId, device_id: pending.deviceId,
    };
  }, sessionIntentKey);
}

async function clearSessionBinding(page: Page): Promise<void> {
  await page.evaluate(key => {
    const raw = localStorage.getItem(key);
    if (!raw) throw new Error('Missing v3 browser session intent');
    const intent = JSON.parse(raw) as {binding: unknown; pending: unknown};
    localStorage.setItem(key, JSON.stringify({...intent, binding: null, pending: null}));
  }, sessionIntentKey);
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
  const sourceWindowUntil = otpSourceRequestTimes.length >= 22 ? otpSourceRequestTimes[0] + 60_100 : 0;
  const waitUntil = Math.max(minimumGapUntil, sourceWindowUntil, otpRequestCooldownUntil);
  const wait = waitUntil - Date.now();
  if (lastOTPRequestAt && wait > 0) await page.waitForTimeout(wait);
  lastOTPRequestAt = Date.now();
}

async function sendOTPRequest(page: Page): Promise<Response> {
  const send = page.getByRole('button', {name: 'Send sign-in code'});
  // A blocked form must fail here, not later as a missing response.
  await expect(send, 'The sign-in form must accept a code request').toBeEnabled();
  await paceOTPRequest(page);
  const watch = new AbortController();
  try {
    // A failed click rejects at once, and abort() then removes the response listener.
    const [response] = await Promise.all([
      page.waitForResponse(result =>
        result.url().endsWith('/api/auth/v3/login/code/request') && result.request().method() === 'POST', {signal: watch.signal}),
      send.click({timeout: 5_000}),
    ]);
    lastOTPRequestAt = Date.now();
    otpSourceRequestTimes.push(lastOTPRequestAt);
    return response;
  } finally { watch.abort(); }
}

async function requestCode(page: Page, email: string, request: APIRequestContext, seen?: Set<string>): Promise<{challenge: string; code: string}> {
  // The production source budget allows 24 requests per rolling minute. The
  // shared local HTTPS edge gives every browser the same source IP, so pace
  // requests to leave two slots for setup paths that use the same source.
  await page.getByLabel('Email address').fill(email);
  const response = await sendOTPRequest(page);
  expect(response.status()).toBe(202);
  const {challenge_id: challenge} = await response.json() as {challenge_id: string};
  const code = await emailCode(request, email, seen);
  return {challenge, code};
}

async function confirmedScope(page: Page): Promise<string> {
  const scopeId = await page.evaluate(async bootstrapId => {
    const response = await fetch('https://auth.localhost/api/auth/v3/cookies/bootstrap', {
      method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({bootstrap_id: bootstrapId}),
    });
    if (!response.ok) throw new Error(`Cookie bootstrap failed: ${response.status}`);
    return (await response.json() as {scope_id: string}).scope_id;
  }, crypto.randomUUID());
  const confirmed = await page.evaluate(async id => {
    const response = await fetch('https://auth.localhost/api/auth/v3/cookies/confirm', {
      method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({scope_id: id}),
    });
    return response.status;
  }, scopeId);
  if (confirmed !== 204) throw new Error(`Cookie scope confirmation failed: ${confirmed}`);
  return scopeId;
}

async function waitForCleanOTPRequestWindow(database: Client): Promise<void> {
  // A Docker VM clock correction must not skip the next database check.
  // Only PostgreSQL determines whether the rolling window has cleared.
  const deadline = performance.now() + 120_000;
  while (performance.now() < deadline) {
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

test('same-origin browser POST reports OTP availability with the chat Origin', async ({browser}) => {
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  try {
    const page = await context.newPage();
    const pending = page.waitForResponse(response => response.url().endsWith('/api/auth/v3/login/code/availability') && response.request().method() === 'POST');
    await page.goto(`${chat}/login`);
    const response = await pending;
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({enabled: true});
    expect((await response.request().allHeaders()).origin).toBe(chat);
    await page.getByLabel('Email address').fill('availability@example.test');
    await expect(page.getByRole('button', {name: 'Send sign-in code'})).toBeEnabled();
  } finally { await context.close(); }
});

test('isolated HTTPS edge limits cookie bootstrap by source and does not invent Retry-After', async ({request}) => {
  test.skip(process.env.E2E_BOOTSTRAP_LIMIT_TEST !== 'true' || process.env.E2E_BOOTSTRAP_RATE_LIMIT_RELAXED === 'true',
    'Run this edge-capacity probe separately against the canonical limiter configuration');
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
    const rejected = page.waitForResponse(response => response.url().endsWith('/api/auth/v3/login/code/verify'));
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    expect((await rejected).status()).toBe(422);
    await expect(page.getByRole('button', {name: 'Sign in', exact: true})).toBeEnabled();
    expect(await page.evaluate(() => {
      const intent = localStorage.getItem('zwei.auth.v3.session:https://auth.localhost');
      return !!intent && JSON.parse(intent).pending !== null;
    })).toBe(false);
    await page.getByLabel('Sign-in code').fill(code);
    const verified = page.waitForResponse(response => response.url().endsWith('/api/auth/v3/login/code/verify'));
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    const response = await verified;
    expect(response.status()).toBe(200);
    const verifyBody = response.request().postDataJSON();
    expect(verifyBody).toEqual(expect.objectContaining({
      scope_id: expect.any(String), request_id: expect.any(String), browser_id: expect.any(String),
      generation: expect.any(String), challenge_id: challenge, device_id: device, code,
    }));
    await expect(page).toHaveURL(/\/home$/);
    expect((await context.cookies(`${auth}/api/auth/v3/refresh`)).some(cookie => cookie.name.startsWith('__Host-zwei_v3_refresh_') && cookie.httpOnly && cookie.secure)).toBe(true);
    await restoreSession(page, () => page.reload());
    await completeSignOut(page);
    const replay = await page.evaluate(async body => {
      const response = await fetch('https://auth.localhost/api/auth/v3/login/code/verify', {method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
      return response.status;
    }, verifyBody);
    expect(replay).toBe(409);
  } finally { await context.close(); }
});

test('password sign-in recovers a confirmed cookie scope copied without local storage', async ({browser}) => {
  const sourceContext = await browser.newContext({ignoreHTTPSErrors: true});
  const pwaContext = await browser.newContext({ignoreHTTPSErrors: true});
  try {
    const sourcePage = await sourceContext.newPage();
    const pwaPage = await pwaContext.newPage();
    const email = `otp-pwa-scope-${crypto.randomUUID()}@example.test`;
    await register(sourcePage, email, false);
    const sourceBinding = await browserBinding(sourcePage);
    const copiedCookies = await sourceContext.cookies();
    expect(copiedCookies.some(cookie => cookie.name === `__Host-zwei_v3_scope_c_${sourceBinding.scopeId}`)).toBe(true);

    await pwaContext.addCookies(copiedCookies);
    await pwaPage.goto(`${chat}/login`);
    expect(await pwaPage.evaluate(() => localStorage.getItem('zwei.auth.v3.session:https://auth.localhost'))).toBeNull();
    expect(await pwaPage.evaluate(() => localStorage.getItem('zwei.auth.v3.bootstrap:https://auth.localhost'))).toBeNull();
    await pwaPage.getByLabel('Email address').fill(email);
    await pwaPage.getByRole('button', {name: 'Use password', exact: true}).click();
    await pwaPage.getByLabel('Password').fill(password);
    await pwaPage.getByRole('button', {name: 'Sign in', exact: true}).click();

    await expect(pwaPage).toHaveURL(/\/home$/);
    const pwaBinding = await browserBinding(pwaPage);
    expect(pwaBinding.scopeId).toBe(sourceBinding.scopeId);
    expect(await pwaPage.evaluate(() =>
      localStorage.getItem('zwei.auth.v3.bootstrap:https://auth.localhost:recovered'),
    )).toBe(sourceBinding.scopeId);
  } finally {
    await Promise.allSettled([sourceContext.close(), pwaContext.close()]);
  }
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
    const eligibleResponse = await sendOTPRequest(page);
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
    const decoyResponse = await sendOTPRequest(decoyPage);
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
    const oldBinding = await browserBinding(oldPage);
    const seen = new Set<string>();
    const attempts: Array<{page: Page; code: string}> = [];
    for (let index = 0; index < 12; index++) {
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
    const response = await sendOTPRequest(extra);
    expect(response.status()).toBe(429);
    expect(Number(response.headers()['retry-after'])).toBeGreaterThan(0);
    expect(await response.json()).not.toHaveProperty('challenge_id');
    await expect(extra.getByRole('button', {name: 'Use password'})).toBeEnabled();

    for (const attempt of attempts.slice(0, 2)) {
      const wrong = `${attempt.code.slice(0, 7)}${attempt.code.endsWith('0') ? '1' : '0'}`;
      for (let count = 0; count < 5; count++) {
        await attempt.page.getByLabel('Sign-in code').fill(wrong);
        const rejected = attempt.page.waitForResponse(item => item.url().endsWith('/api/auth/v3/login/code/verify'));
        await attempt.page.getByRole('button', {name: 'Sign in', exact: true}).click();
        expect((await rejected).status()).toBe(422);
        await expect(attempt.page.getByRole('button', {name: 'Sign in', exact: true})).toBeEnabled();
      }
    }
    const last = attempts[2];
    // The remaining challenges have consumed the delivery budget. Release
    // their idle renderers before exercising navigation in the third tab.
    await Promise.all(attempts.slice(3).map(attempt => attempt.page.close()));
    await last.page.bringToFront();
    await last.page.getByLabel('Sign-in code').fill(last.code);
    const saturated = last.page.waitForResponse(item => item.url().endsWith('/api/auth/v3/login/code/verify'));
    await last.page.getByRole('button', {name: 'Sign in', exact: true}).click();
    const throttled = await saturated;
    expect(throttled.status()).toBe(429);
    expect(Number(throttled.headers()['retry-after'])).toBeGreaterThan(0);
    expect(await throttled.json()).not.toHaveProperty('challenge_id');
    expect(await hasPendingIssuance(last.page)).toBe(true);
    await expect(last.page.getByRole('button', {name: 'Restart sign-in'})).toBeEnabled();
    const fenced = last.page.waitForResponse(item => item.url().endsWith('/api/auth/v3/login/code/fence'));
    await last.page.getByRole('button', {name: 'Restart sign-in'}).click();
    expect((await fenced).status()).toBe(204);
    await expect(last.page.getByRole('button', {name: 'Use password'})).toBeEnabled();
    await last.page.getByRole('button', {name: 'Use password'}).click();
    await last.page.getByLabel('Password').fill(password);
    const signedIn = last.page.waitForResponse(item => item.url().endsWith('/api/auth/v3/login') && item.status() === 200);
    await last.page.getByRole('button', {name: 'Sign in', exact: true}).click();
    expect((await signedIn).request().postDataJSON().mode).toBeUndefined();
    await expect(last.page).toHaveURL(/\/home$/);
    const oldStatus = await refreshHead(oldPage.context(), oldBinding);
    expect(oldStatus).toBe(200);
  } finally { await Promise.allSettled(contexts.map(context => context.close())); }
});

test('email sign-in recovers after cookie loss without clearing local preferences', async ({browser, request}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const page = await context.newPage();
  try {
    const email = `otp-stale-${crypto.randomUUID()}@example.test`;
    await register(page, email, false);
    await browserBinding(page);
    await page.evaluate(() => localStorage.setItem('test-preference', 'preserved'));
    await context.clearCookies({name: /^__Host-zwei_v3_/});
    const rejected = page.waitForResponse(response => response.request().method() === 'POST' &&
      response.url().endsWith('/api/auth/v3/cookies/reserve') && response.status() === 401);
    await page.goto(`${chat}/login`);
    await rejected;
    await expect(page.getByLabel('Email address')).toBeVisible();
    const {code} = await requestCode(page, email, request);
    await page.getByLabel('Sign-in code').fill(code);
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    await expect(page).toHaveURL(/\/home$/);
    expect(await page.evaluate(() => localStorage.getItem('test-preference'))).toBe('preserved');
  } finally { await context.close(); }
});

test('real HTTPS verification creates an independent head and preserves the prior head', async ({browser, request}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const page = await context.newPage();
  try {
    const email = `otp-replace-${crypto.randomUUID()}@example.test`;
    await register(page, email, false);
    const oldBinding = await browserBinding(page);
    const old = {browser_id: oldBinding.browserId, generation: oldBinding.generation};
    await clearSessionBinding(page);
    await page.goto(`${chat}/login`);
    const {code} = await requestCode(page, email, request);
    await page.getByLabel('Sign-in code').fill(code);
    const verified = page.waitForResponse(response => response.url().endsWith('/api/auth/v3/login/code/verify'));
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    const response = await verified;
    expect(response.status()).toBe(200);
    const payload = response.request().postDataJSON() as {scope_id?: string; request_id?: string; browser_id?: string; generation?: string};
    expect(payload).toEqual(expect.objectContaining({
      scope_id: expect.any(String), request_id: expect.any(String),
      browser_id: expect.any(String), generation: expect.any(String),
    }));
    const session = await response.json() as {browser_id: string};
    expect(session.browser_id).not.toBe(old.browser_id);
    await expect(page).toHaveURL(/\/home$/);
    await restoreSession(page, () => page.reload());
    const oldStatus = await refreshHead(context, oldBinding);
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
    const prior = await browserBinding(page);
    const fingerprint = Buffer.concat([Buffer.from(crypto.randomUUID().replace(/-/g, ''), 'hex'), Buffer.from(crypto.randomUUID().replace(/-/g, ''), 'hex')]);
    const inserted = await database.query<{id: string}>(`INSERT INTO push_subscriptions(user_id, device_id, endpoint_fingerprint, encryption_version, encrypted_subscription)
      SELECT s.user_id, s.device_id, $3, 'v1', decode('01','hex') FROM browser_auth_heads h JOIN sessions s ON s.refresh_token_hash=h.current_refresh_hash
      WHERE current_database()='messenger_test' AND h.browser_id=$1 AND h.generation=$2 RETURNING id`, [prior.browserId, prior.generation, fingerprint]);
    if (inserted.rowCount !== 1) throw new Error('Could not establish prior push fixture');
    subscriptionId = inserted.rows[0].id;
    await clearSessionBinding(page);
    await page.goto(`${chat}/login`);
    const {code} = await requestCode(page, email, request);
    const wrong = `${code.slice(0, 7)}${code.endsWith('0') ? '1' : '0'}`;
    await page.getByLabel('Sign-in code').fill(wrong);
    const verified = page.waitForResponse(item => item.url().endsWith('/api/auth/v3/login/code/verify'));
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    expect((await verified).status()).toBe(422);
    // A definitive wrong-code rejection did not issue a session, so no recovery
    // fence is needed; the unrelated binding and its push state stay untouched.
    await expect.poll(() => hasPendingIssuance(page)).toBe(false);
    const push = await database.query(`SELECT 1 FROM push_subscriptions WHERE current_database()='messenger_test' AND id=$1`, [subscriptionId]);
    expect(push.rowCount).toBe(1);
    const oldStatus = await refreshHead(context, prior);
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
    const previousBinding = await browserBinding(page);
    await clearSessionBinding(page);
    const ambientNames = (await context.cookies(`${auth}/api/auth/v3/refresh`)).filter(cookie => cookie.name.startsWith('__Host-zwei_v3_refresh_')).map(cookie => cookie.name);
    expect(ambientNames.length).toBeGreaterThan(0);
    await page.goto(`${chat}/login`);
    await page.getByRole('button', {name: 'Use password'}).click();
    await page.getByLabel('Email address').fill(secondEmail);
    await page.getByLabel('Password').fill(password);
    const responsePromise = page.waitForResponse(response => response.url().endsWith('/api/auth/v3/login') && response.request().method() === 'POST');
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    const response = await responsePromise;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON().mode).toBeUndefined();
    await expect(page).toHaveURL(/\/home$/);
    const afterNames = (await context.cookies(`${auth}/api/auth/v3/refresh`)).filter(cookie => cookie.name.startsWith('__Host-zwei_v3_refresh_')).map(cookie => cookie.name);
    expect(ambientNames.every(name => afterNames.includes(name))).toBe(true);
    const status = await refreshHead(context, previousBinding);
    expect(status).toBe(200);
    await restoreSession(page, () => page.reload());
  } finally { await Promise.allSettled([context.close(), otherContext.close()]); }
});

test('recovery password sign-in retains the lock after navigation and does not replace another account', async ({browser}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const first = await context.newPage();
  let release = (): void => {};
  const gate = new Promise<void>(resolve => release = resolve);
  let committed = (): void => {};
  const serverCommitted = new Promise<void>(resolve => committed = resolve);
  let issued: {scopeId: string; browserId: string; generation: string; cookieName: string} | undefined;
  try {
    const firstEmail = `password-late-${crypto.randomUUID()}@example.test`;
    await register(first, firstEmail);
    await clearSessionBinding(first);
    await first.route('**/api/auth/v3/login', async route => {
      const request = route.request().postDataJSON() as {scope_id?: string; request_id?: string; browser_id?: string; generation?: string};
      if (!request.scope_id || !request.request_id || !request.browser_id || !request.generation) throw new Error('Expected v3 browser selectors');
      const response = await route.fetch();
      if (response.status() !== 200) throw new Error('The server did not commit password sign-in');
      const session = await response.json() as {browser_id: string; generation: string; cookie_name: string};
      const selectors = route.request().postDataJSON() as {scope_id: string};
      issued = {scopeId: selectors.scope_id, browserId: session.browser_id, generation: session.generation, cookieName: session.cookie_name};
      committed();
      await gate;
      await route.fulfill({response});
    });
    await first.getByRole('button', {name: 'Use password'}).click();
    await first.getByLabel('Email address').fill(firstEmail);
    await first.getByLabel('Password').fill(password);
    await first.getByRole('button', {name: 'Sign in', exact: true}).click();
    await serverCommitted;
    await first.getByRole('link', {name: 'Create one'}).click();
    await expect(first).toHaveURL(/\/sign-up$/);
    const second = await context.newPage();
    await second.goto(`${chat}/login`);
    await expect(second.getByRole('button', {name: 'Check sign-in'})).toBeVisible();
    await expect(second.getByLabel('Email address')).toHaveCount(0);
    let requests = 0;
    second.on('request', outgoing => { if (outgoing.url().endsWith('/api/auth/v3/login')) requests++; });
    expect(requests).toBe(0);
    release();
    await expect(second.getByRole('button', {name: 'Check sign-in'})).toBeVisible();
    expect(requests).toBe(0);
    if (!issued) throw new Error('Missing first browser selector');
    const firstStillLive = await refreshHead(context, issued);
    expect(firstStillLive).toBe(200);
  } finally { release(); await context.close(); }
});

for (const recoveryPolicy of [false, true]) test(`invitation registration with recovery policy ${recoveryPolicy} leaves an unrelated ambient head live`, async ({browser}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const page = await context.newPage();
  try {
    const oldEmail = `invite-ambient-${crypto.randomUUID()}@example.test`;
    const newEmail = `invite-selected-${crypto.randomUUID()}@example.test`;
    await register(page, oldEmail, false);
    const oldBinding = await browserBinding(page);
    const old = {browser_id: oldBinding.browserId, generation: oldBinding.generation};
    await clearSessionBinding(page);
    const oldCookies = (await context.cookies(`${auth}/api/auth/v3/refresh`)).filter(cookie => cookie.name.startsWith('__Host-zwei_v3_refresh_')).map(cookie => cookie.name);
    expect(oldCookies.length).toBeGreaterThan(0);
    const token = await fixtureToken(admin, adminEmail, password, 'Independent invitation fixture');
    const invited = await context.request.post(`${admin}/api/admin/invitations`, {headers: {Authorization: `${token.token_type} ${token.access_token}`}, data: {email: newEmail}});
    expect(invited.status()).toBe(201);
    const {code} = await invited.json() as {code: string};
    await page.goto(`${chat}/sign-up?invite=1&code=${encodeURIComponent(code)}`);
    for (const [field, value] of Object.entries({email: newEmail, firstName: 'New', lastName: 'User', nickName: 'New User', password, confirmPassword: password})) {
      await page.locator(`[formControlName="${field}"]`).fill(value);
    }
    const registered = page.waitForResponse(response => response.url().endsWith('/api/auth/v3/register/invitation') && response.request().method() === 'POST');
    await page.getByRole('button', {name: 'Create account'}).click();
    const response = await registered;
    expect(response.status()).toBe(200);
    const payload = response.request().postDataJSON() as Record<string, unknown>;
    expect(payload).toEqual(expect.objectContaining({
      scope_id: expect.any(String), request_id: expect.any(String), browser_id: expect.any(String),
      generation: expect.any(String), device_id: expect.any(String), email: newEmail,
      invitation_code: code, password,
    }));
    await expect(page).toHaveURL(/\/home$/);
    const afterCookies = (await context.cookies(`${auth}/api/auth/v3/refresh`)).filter(cookie => cookie.name.startsWith('__Host-zwei_v3_refresh_')).map(cookie => cookie.name);
    expect(oldCookies.every(name => afterCookies.includes(name))).toBe(true);
    const oldStatus = await refreshHead(context, oldBinding);
    expect(oldStatus).toBe(200);
    if (recoveryPolicy) await restoreSession(page, () => page.reload());
  } finally { void context.close(); }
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
    await page.goto(`${chat}/sign-up?invite=1&code=${encodeURIComponent(code)}`);
    await page.route('**/api/auth/v3/register/invitation', async route => {
      const body = route.request().postDataJSON() as {scope_id?: string; request_id?: string; browser_id?: string; generation?: string};
      if (!body.scope_id || !body.request_id || !body.browser_id || !body.generation) throw new Error('Expected v3 browser selectors');
      const response = await route.fetch();
      if (response.status() !== 200) throw new Error('The server did not commit invitation registration');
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
    await expect.poll(() => hasPendingIssuance(page)).toBe(true);
    await expect(page.getByRole('button', {name: 'Check sign-in'})).toBeVisible();
    await expect(page.getByLabel('Email address')).toHaveCount(0);
    await expect(page).toHaveURL(/\/login$/);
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
  let issued: {scopeId: string; browserId: string; generation: string; cookieName: string} | undefined;
  let verificationRequest: Record<string, string> | undefined;
  try {
    const email = `otp-recovery-${crypto.randomUUID()}@example.test`;
    await register(page, email);
    const {challenge, code} = await requestCode(page, email, request);
    const device = await page.evaluate(() => localStorage.getItem('zwei_device_id'));
    if (!device) throw new Error('Missing device identity');
    await page.route('**/api/auth/v3/login/code/verify', async route => {
      verificationRequest = route.request().postDataJSON() as Record<string, string>;
      const response = await route.fetch();
      if (response.status() !== 200) throw new Error('The server did not commit verification');
      const session = await response.json() as {browser_id: string; generation: string; cookie_name: string};
      const selectors = route.request().postDataJSON() as {scope_id: string};
      issued = {scopeId: selectors.scope_id, browserId: session.browser_id, generation: session.generation, cookieName: session.cookie_name};
      committed();
      await gate;
      await route.fulfill({response});
    });
    await page.getByLabel('Sign-in code').fill(code);
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    await serverCommitted;
    await expect.poll(() => hasPendingIssuance(page)).toBe(true);
    await page.getByRole('link', {name: 'Create one'}).click();
    await expect(page).toHaveURL(/\/sign-up$/);
    const other = await context.newPage();
    await other.goto(`${chat}/login`);
    await expect(other.getByRole('button', {name: 'Restart sign-in'})).toBeVisible();
    let fenceRequests = 0;
    other.on('request', outgoing => { if (outgoing.url().endsWith('/api/auth/v3/login/code/fence')) fenceRequests++; });
    await other.getByRole('button', {name: 'Restart sign-in'}).click();
    await expect(other.getByRole('button', {name: 'Restart sign-in'})).toBeDisabled();
    expect(fenceRequests).toBe(0);
    const fenced = other.waitForResponse(response => response.url().endsWith('/api/auth/v3/login/code/fence'));
    release();
    expect((await fenced).status()).toBe(204);
    await expect.poll(() => hasPendingIssuance(other)).toBe(false);
    await expect(other.getByRole('button', {name: 'Send sign-in code'})).toBeVisible();
    expect((await context.cookies(`${auth}/api/auth/v3/refresh`)).some(cookie => cookie.name.startsWith('__Host-zwei_v3_refresh_') && cookie.httpOnly && cookie.secure)).toBe(true);
    if (!issued) throw new Error('Missing issued browser selector');
    const refreshStatus = await refreshHead(context, issued);
    expect(refreshStatus).toBe(401);
    if (!verificationRequest) throw new Error('Missing original v3 verification request');
    const replay = await other.evaluate(async body => {
      const response = await fetch('https://auth.localhost/api/auth/v3/login/code/verify', {method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
      return response.status;
    }, verificationRequest);
    expect(replay).toBe(409);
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
  let otpRequest: Record<string, string> | undefined;
  try {
    const email = `otp-concurrent-${crypto.randomUUID()}@example.test`;
    await register(page, email);
    const {challenge, code} = await requestCode(page, email, request);
    let first = true;
    await page.route('**/api/auth/v3/login/code/verify', async route => {
      otpRequest = route.request().postDataJSON() as Record<string, string>;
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
    if (!otpRequest) throw new Error('Missing original v3 OTP selectors');
    const selectors = otpRequest as typeof otpRequest & {scope_id: string; request_id: string; browser_id: string; generation: string; challenge_id: string; device_id: string};
    const concurrent = await context.request.post(`${auth}/api/auth/v3/login/code/verify`, {
      headers: {Origin: chat}, data: {...selectors, code, device_name: 'Browser'},
    });
    expect(concurrent.status()).toBe(200);
    const session = await concurrent.json() as {browser_id: string; generation: string; cookie_name: string};
    const selector = {
      scopeId: selectors.scope_id, browserId: session.browser_id,
      generation: session.generation, cookieName: session.cookie_name,
    };
    release();
    await expect(page.getByRole('button', {name: 'Sign in', exact: true})).toBeEnabled();
    expect(await hasPendingIssuance(page)).toBe(false);
    await page.getByLabel('Sign-in code').fill(code);
    const replay = page.waitForResponse(response => response.url().endsWith('/api/auth/v3/login/code/verify') && response.status() === 401);
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    await replay;
    expect(await hasPendingIssuance(page)).toBe(true);
    const fenced = page.waitForResponse(response => response.url().endsWith('/api/auth/v3/login/code/fence'));
    await page.getByRole('button', {name: 'Restart sign-in'}).click();
    expect((await fenced).status()).toBe(204);
    const status = await refreshHead(context, selector);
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
  let issued: {scopeId: string; browserId: string; generation: string; cookieName: string} | undefined;
  let lateCookieName = '';
  let otpRequest: Record<string, string> | undefined;
  try {
    const otpEmail = `otp-late-cookie-${crypto.randomUUID()}@example.test`;
    const passwordEmail = `otp-password-choice-${crypto.randomUUID()}@example.test`;
    await register(page, otpEmail);
    await register(fixture, passwordEmail);
    const {challenge, code} = await requestCode(page, otpEmail, request);
    const wrong = `${code.slice(0, 7)}${code.endsWith('0') ? '1' : '0'}`;
    await page.getByLabel('Sign-in code').fill(wrong);
    const wrongResponse = page.waitForResponse(response => response.url().endsWith('/api/auth/v3/login/code/verify'));
    page.on('request', outgoing => {
      if (outgoing.url().endsWith('/api/auth/v3/login/code/verify')) otpRequest = outgoing.postDataJSON() as Record<string, string>;
    });
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    expect((await wrongResponse).status()).toBe(422);
    await expect(page.getByRole('button', {name: 'Use password'})).toBeEnabled();

    const latePage = await context.newPage();
    await latePage.goto(`${chat}/login`);
    await latePage.route('**/api/auth/v3/login/code/verify', async route => {
      const response = await route.fetch();
      if (response.status() !== 200) throw new Error('The server did not commit the late OTP request');
      const session = await response.json() as {browser_id: string; generation: string; cookie_name: string};
      const selectors = route.request().postDataJSON() as {scope_id: string};
      issued = {scopeId: selectors.scope_id, browserId: session.browser_id, generation: session.generation, cookieName: session.cookie_name};
      const cookies = await response.headersArray();
      lateCookieName = cookies.filter(header => header.name.toLowerCase() === 'set-cookie').map(header => header.value.split('=', 1)[0]).find(name => name.startsWith('__Host-zwei_v3_refresh_')) ?? '';
      if (!lateCookieName) throw new Error('Missing late refresh cookie');
      committed();
      await gate;
      await route.fulfill({response});
    });
    if (!otpRequest) throw new Error('Missing original v3 OTP selectors');
    const pending = otpRequest as typeof otpRequest & {scope_id: string; request_id: string; browser_id: string; generation: string; challenge_id: string; device_id: string};
    const lateResponse = latePage.evaluate(async data => {
      const response = await fetch('https://auth.localhost/api/auth/v3/login/code/verify', {
        method: 'POST', credentials: 'include', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({...data.pending, code: data.code, device_name: 'Browser'}),
      });
      return response.status;
    }, {pending, code});
    await serverCommitted;
    // route.fetch() may update Playwright's browser-context cookie jar before
    // the intercepted response is released. The behavior under test is that
    // the application never selects this independently issued session.
    await page.getByRole('button', {name: 'Use password'}).click();
    await page.getByLabel('Email address').fill(passwordEmail);
    await page.getByLabel('Password').fill(password);
    const signedIn = page.waitForResponse(response => response.url().endsWith('/api/auth/v3/login') && response.status() === 200);
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    const response = await signedIn;
    expect(response.request().postDataJSON().mode).toBeUndefined();
    const selected = await response.json() as {access_token: string; browser_id: string; generation: string};
    const selectedSubject = (JSON.parse(Buffer.from(selected.access_token.split('.')[1], 'base64url').toString()) as {sub: string}).sub;
    const selectedBinding = {subject: selectedSubject, browserId: selected.browser_id, generation: selected.generation};
    await expect(page).toHaveURL(/\/home$/);
    release();
    expect(await lateResponse).toBe(200);
    expect((await context.cookies(`${auth}/api/auth/v3/refresh`)).some(cookie => cookie.name === lateCookieName)).toBe(true);
    const refreshRequests: Array<{browser_id: string; generation: string}> = [];
    context.on('request', request => {
      if (request.url().endsWith('/api/auth/v3/refresh') && request.method() === 'POST') refreshRequests.push(request.postDataJSON() as {browser_id: string; generation: string});
    });
    await restoreSession(page, () => page.reload());
    expect(await browserBinding(page)).toMatchObject(selectedBinding);
    const other = await context.newPage();
    const restored = other.waitForResponse(item => item.url().endsWith('/api/auth/v3/refresh') && item.status() === 200);
    await other.goto(`${chat}/home`);
    await restored;
    await expect(other).toHaveURL(/\/home$/);
    expect(await browserBinding(other)).toMatchObject(selectedBinding);
    expect(refreshRequests.length).toBeGreaterThanOrEqual(2);
    expect(refreshRequests.every(selector => selector.browser_id === selected.browser_id && selector.generation === selected.generation)).toBe(true);
    if (!issued) throw new Error('Missing late browser selector');
    const lateStillActive = await refreshHead(context, issued);
    expect(lateStillActive).toBe(200);
  } finally { release(); await Promise.allSettled([context.close(), otherContext.close()]); }
});

test('a rejected logout is not a completed sign-out even though the login page opens', async ({browser}) => {
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const page = await context.newPage();
  try {
    await register(page, `setup-logout-${crypto.randomUUID()}@example.test`, false);
    await page.route(logoutURL, route => route.request().method() !== 'POST' ? route.fallback() : route.fulfill({
      status: 503, headers: {'access-control-allow-origin': chat, 'access-control-allow-credentials': 'true'},
      json: {error: 'browser cookie ledger unavailable'},
    }));
    await expect(completeSignOut(page)).rejects.toThrow('POST /api/auth/v3/logout ended with HTTP 503');
    await expect(page).toHaveURL(/\/login$/);
    expect(await hasPendingIssuance(page)).toBe(true);
  } finally { await context.close(); }
});

test('a successful logout with a failed durable write leaves sign-out pending', async ({browser}) => {
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const page = await context.newPage();
  try {
    await register(page, `setup-logout-storage-${crypto.randomUUID()}@example.test`, false);
    await page.route(logoutURL, async route => {
      if (!isLogoutRequest(route.request())) { await route.fallback(); return; }
      const response = await route.fetch();
      if (response.status() === 204) {
        // Arm the storage fault after the server replies and before the browser applies the response.
        await page.evaluate(key => {
          const write = Storage.prototype.setItem;
          Storage.prototype.setItem = function(storageKey: string, value: string) {
            if (this === localStorage && storageKey === key && (JSON.parse(value) as {pending: unknown}).pending === null) {
              Storage.prototype.setItem = write;
              sessionStorage.setItem('e2e-logout-write-failed', '1');
              throw new DOMException('Unavailable', 'SecurityError');
            }
            write.call(this, storageKey, value);
          };
        }, sessionIntentKey);
      }
      await route.fulfill({response});
    });
    await expect(completeSignOut(page)).rejects.toThrow(/ended with HTTP 204 .*must leave no pending operation/);
    await expect(page).toHaveURL(/\/login$/);
    expect(await page.evaluate(() => sessionStorage.getItem('e2e-logout-write-failed') === '1')).toBe(true);
    expect(await hasPendingIssuance(page)).toBe(true);
  } finally { await context.close(); }
});

test('missing browser proof remains visibly unconfirmed and cannot restart sign-in', async ({browser, request}) => {
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  const page = await context.newPage();
  try {
    const email = `otp-no-proof-${crypto.randomUUID()}@example.test`;
    await register(page, email);
    const {code} = await requestCode(page, email, request);
    const scopeCookie = (await context.cookies(auth)).find(cookie => cookie.name.startsWith('__Host-zwei_v3_scope_c_'));
    if (!scopeCookie) throw new Error('Missing confirmed v3 browser scope proof');
    await context.clearCookies({name: scopeCookie.name});
    await page.getByLabel('Sign-in code').fill(code);
    let verificationDispatched = false;
    page.on('request', outgoing => {
      if (outgoing.url().endsWith('/api/auth/v3/login/code/verify')) verificationDispatched = true;
    });
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    await expect(page.getByText('The code is invalid or expired', {exact: false})).toBeVisible();
    expect(verificationDispatched).toBe(false);
    await expect(page.getByRole('button', {name: 'Restart sign-in'})).toHaveCount(0);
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
  let issued: {scopeId: string; browserId: string; generation: string; cookieName: string} | undefined;
  try {
    const email = `otp-timeout-${crypto.randomUUID()}@example.test`;
    await register(page, email);
    const {code} = await requestCode(page, email, request);
    await page.route('**/api/auth/v3/login/code/verify', async route => {
      const response = await route.fetch();
      if (response.status() !== 200) throw new Error('The server did not commit verification');
      const session = await response.json() as {browser_id: string; generation: string; cookie_name: string};
      const selectors = route.request().postDataJSON() as {scope_id: string};
      issued = {scopeId: selectors.scope_id, browserId: session.browser_id, generation: session.generation, cookieName: session.cookie_name};
      committed();
      await gate;
      try { await route.fulfill({response}); } catch { /* The browser may have aborted the timed-out request. */ }
    });
    await page.getByLabel('Sign-in code').fill(code);
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    await serverCommitted;
    await expect(page.getByRole('button', {name: 'Restart sign-in'})).toBeEnabled({timeout: 40_000});
    expect(await hasPendingIssuance(page)).toBe(true);
    const fenced = page.waitForResponse(response => response.url().endsWith('/api/auth/v3/login/code/fence'));
    await page.getByRole('button', {name: 'Restart sign-in'}).click();
    expect((await fenced).status()).toBe(204);
    release();
    await expect.poll(() => hasPendingIssuance(page)).toBe(false);
    if (!issued) throw new Error('Missing issued browser selector');
    const status = await refreshHead(context, issued);
    expect(status).toBe(401);
  } finally { release(); await context.close(); }
});

for (const priorHead of [false, true]) {
  test(`staged independent session with prior head ${priorHead} survives failed intent removal and fences after reload`, async ({browser, request}) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({ignoreHTTPSErrors: true});
    const page = await context.newPage();
    try {
      await page.addInitScript(intentKey => {
        const write = Storage.prototype.setItem;
        Storage.prototype.setItem = function(storageKey: string, value: string) {
          if (this === localStorage && storageKey === intentKey &&
            sessionStorage.getItem('e2e-intent-removal-started') === '1' &&
            !sessionStorage.getItem('e2e-intent-removal-failed') &&
            (JSON.parse(value) as {pending: unknown}).pending === null) {
            sessionStorage.setItem('e2e-intent-removal-failed', '1');
            throw new DOMException('Unavailable', 'SecurityError');
          }
          return write.call(this, storageKey, value);
        };
      }, sessionIntentKey);
      const email = `otp-staged-${priorHead}-${crypto.randomUUID()}@example.test`;
      await register(page, email, !priorHead);
      if (priorHead) {
        await clearSessionBinding(page);
        await page.goto(`${chat}/login`);
      }
      const {code} = await requestCode(page, email, request);
      await page.route('**/api/auth/v3/login/code/verify', async route => {
        const response = await route.fetch();
        await page.evaluate(() => sessionStorage.setItem('e2e-intent-removal-started', '1'));
        await route.fulfill({response});
      });
      await page.getByLabel('Sign-in code').fill(code);
      const verified = page.waitForResponse(response => response.url().endsWith('/api/auth/v3/login/code/verify'));
      await page.getByRole('button', {name: 'Sign in', exact: true}).click();
      const response = await verified;
      expect(response.status()).toBe(200);
      expect(response.request().postDataJSON().mode).toBeUndefined();
      const issuedSession = await response.json() as {cookie_name: string};
      await expect(page.getByRole('button', {name: 'Restart sign-in'})).toBeEnabled();
      const staged = await page.evaluate(() => {
        const raw = localStorage.getItem('zwei.auth.v3.session:https://auth.localhost');
        const value = raw ? JSON.parse(raw) as {scopeId?: string; pending?: {browserId?: string; generation?: string}} : null;
        return value?.scopeId && value.pending?.browserId && value.pending.generation
          ? {scope_id: value.scopeId, browser_id: value.pending.browserId, generation: value.pending.generation}
          : null;
      });
      if (!staged) throw new Error('Missing staged browser binding');
      await page.reload();
      await expect(page.getByRole('button', {name: 'Restart sign-in'})).toBeVisible();
      const fenced = page.waitForResponse(result => result.url().endsWith('/api/auth/v3/login/code/fence'));
      await page.getByRole('button', {name: 'Restart sign-in'}).click();
      expect((await fenced).status()).toBe(204);
      await expect.poll(() => hasPendingIssuance(page)).toBe(false);
      const status = await refreshHead(context, {
        scopeId: staged.scope_id, browserId: staged.browser_id,
        generation: staged.generation, cookieName: issuedSession.cookie_name,
      });
      expect(status).toBe(401);
    } finally { await context.close(); }
  });
}

test('KYC host requires authentication and its origin cannot request a login code', async ({browser}) => {
  const context = await browser.newContext({ignoreHTTPSErrors: true});
  try {
    const page = await context.newPage();
    await page.goto(`${admin}/login`);
    await expect(page.getByText('401 Unauthorized')).toBeVisible();
    const response = await context.request.post(`${auth}/api/auth/v3/login/code/request`, {
      headers: {Origin: admin},
      data: {scope_id: crypto.randomUUID(), email: 'admin@example.test', device_id: 'device-e2e'},
    });
    expect(response.status()).toBe(403);
  } finally { await context.close(); }
});

test('real HTTPS OTP source flood is rejected without recording secrets in artifacts', async ({browser}) => {
  test.setTimeout(240_000);
  // Every E2E browser shares one source IP. Wait for the database's actual
  // rolling window rather than relying on this spec's incomplete request timer.
  const database = new Client(fixtureDatabaseConfig(process.env));
  try {
    await database.connect();
    await waitForCleanOTPRequestWindow(database);
    const statuses: number[] = [];
    for (let index = 0; index < 25; index++) {
      // The browser limiter permits only one OTP request per browser binding
      // per minute. Use fresh isolated browser jars so this verifies the
      // shared source-IP limiter rather than the per-browser guard.
      const context = await browser.newContext({ignoreHTTPSErrors: true});
      try {
        const page = await context.newPage();
        await page.goto(`${chat}/login`);
        const scopeId = await confirmedScope(page);
        const status = await page.evaluate(async ({index, scopeId}) => {
          const result = await fetch('https://auth.localhost/api/auth/v3/login/code/request', {
            method: 'POST',
            credentials: 'include',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({scope_id: scopeId, email: `otp-source-flood-${index}-${crypto.randomUUID()}@example.test`, device_id: crypto.randomUUID()}),
          });
          return result.status;
        }, {index, scopeId});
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
    expect(statuses.slice(0, 24)).toEqual(Array(24).fill(202));
    expect(statuses[24]).toBe(429);
  } finally {
    await database.end();
  }
});
