import {Browser, expect, test} from '@playwright/test';

// This scenario carries passwords, OTP codes, bootstrap selectors, and session
// responses. Do not retain traces or automatic screenshots for any step.
test.use({trace: 'off', screenshot: 'off', serviceWorkers: 'block'});
const chat = process.env.BASE_URL ?? 'https://chat.localhost';
const admin = process.env.ADMIN_BASE_URL ?? 'https://kyc.localhost';
const auth = process.env.AUTH_BASE_URL ?? 'https://auth.localhost';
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

test('real HTTPS v3 password and OTP sessions rotate, restore, and revoke', async ({page, request, browser}) => {
  test.setTimeout(120_000);
  const email = `v3-session-${crypto.randomUUID()}@example.test`;
  const password = 'V3-test-password-271!';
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

  const logout = async (): Promise<void> => {
    await page.getByRole('button', {name: 'Account menu'}).click();
    await page.getByRole('menuitem', {name: 'Sign out all sessions'}).click();
    await expect(page).toHaveURL(/\/login$/);
  };
  await logout();

  const passwordLogin = page.waitForResponse(response =>
    new URL(response.url()).origin === auth &&
    new URL(response.url()).pathname === '/api/auth/v3/login' && response.request().method() === 'POST');
  await page.getByRole('button', {name: 'Use password'}).click();
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Password', {exact: true}).fill(password);
  await page.getByRole('button', {name: 'Sign in', exact: true}).click();
  expect((await passwordLogin).status()).toBe(200);
  await expect(page).toHaveURL(/\/home$/);

  const secondTab = await page.context().newPage();
  const refresh = secondTab.waitForResponse(response =>
    new URL(response.url()).origin === auth &&
    new URL(response.url()).pathname === '/api/auth/v3/refresh' && response.request().method() === 'POST');
  await secondTab.goto(`${chat}/home`);
  expect((await refresh).status()).toBe(200);
  await expect(secondTab.getByRole('button', {name: 'Account menu'})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Account menu'})).toBeVisible();
  expect((await page.context().cookies(auth)).some(cookie =>
    cookie.name.startsWith('__Host-zwei_v3_refresh_') && cookie.httpOnly && cookie.secure)).toBe(true);
  for (let renewal = 0; renewal < 8; renewal++) {
    const refreshed = secondTab.waitForResponse(response =>
      new URL(response.url()).origin === auth &&
      new URL(response.url()).pathname === '/api/auth/v3/refresh' && response.request().method() === 'POST');
    await secondTab.reload();
    expect((await refreshed).status()).toBe(200);
    await expect(secondTab.getByRole('button', {name: 'Account menu'})).toBeVisible();
  }
  await logout();
  await expect(secondTab.getByRole('button', {name: 'Account menu'})).toBeHidden();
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
  await expect(page.getByRole('button', {name: 'Account menu'})).toBeVisible();
  await logout();
});
