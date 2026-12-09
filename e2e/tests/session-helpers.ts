import {createHash} from 'node:crypto';
import {expect, Page, request} from '@playwright/test';

// Fixture authentication must not alter the browser's cookie jar or its
// account chooser. Each API-only login owns an isolated cookie context.
export async function fixtureToken(base: string, email: string, password: string, deviceName: string): Promise<{access_token: string; token_type: string}> {
  const api = await request.newContext({ignoreHTTPSErrors: true});
  try {
    const endpoint = `${base}/api/auth/v3`;
    const headers = {Origin: base};
    const bootstrapId = crypto.randomUUID();
    const domain = Buffer.from('zwei/browser-cookie-bootstrap\0');
    const idBytes = Buffer.from(bootstrapId.replaceAll('-', ''), 'hex');
    const scopeBytes = createHash('sha256').update(Buffer.concat([domain, idBytes])).digest().subarray(0, 16);
    const scopeHex = scopeBytes.toString('hex');
    const scopeId = `${scopeHex.slice(0, 8)}-${scopeHex.slice(8, 12)}-${scopeHex.slice(12, 16)}-${scopeHex.slice(16, 20)}-${scopeHex.slice(20)}`;
    const bootstrap = await api.post(`${endpoint}/cookies/bootstrap`, {headers, data: {bootstrap_id: bootstrapId}});
    expect(bootstrap.status()).toBe(200);
    expect((await bootstrap.json() as {scope_id: string}).scope_id).toBe(scopeId);
    const confirmed = await api.post(`${endpoint}/cookies/confirm`, {headers, data: {scope_id: scopeId}});
    expect(confirmed.status()).toBe(204);

    const requestId = crypto.randomUUID();
    const browserId = crypto.randomUUID();
    const generation = crypto.randomUUID();
    const selectors = {scope_id: scopeId, request_id: requestId, browser_id: browserId, generation};
    const reserved = await api.post(`${endpoint}/cookies/reserve`, {
      headers, data: {...selectors, purpose: 'password'},
    });
    expect(reserved.status()).toBe(201);
    const response = await api.post(`${endpoint}/login`, {
      headers, data: {...selectors, email, password, device_id: `e2e-${crypto.randomUUID()}`, device_name: deviceName},
    });
    const responseBody = await response.text();
    expect(response.status(), responseBody).toBe(200);
    return JSON.parse(responseBody) as {access_token: string; token_type: string};
  } finally {
    await api.dispose();
  }
}

// Subscribe before navigation; restore can finish before goto/reload resolves.
export async function restoreSession(page: Page, navigate: () => Promise<unknown>, destination: 'home' | 'profile' | 'admin' = 'home', previousBinding?: string | null): Promise<void> {
  const sessionOrigin = page.url().startsWith('http') && new URL(page.url()).hostname === 'kyc.localhost'
    ? 'https://kyc.localhost'
    : 'https://auth.localhost';
  const previous = previousBinding ?? (page.url().startsWith('http')
    ? await page.evaluate(origin => localStorage.getItem(`zwei.auth.v3.session:${origin}`), sessionOrigin)
    : null);
  expect(previous, 'the v3 account binding must exist before restoration').toBeTruthy();
  const previousIntent = JSON.parse(previous!) as {binding: {subject: string; browserId: string; generation: string; cookieName: string}};
  const intended = previousIntent.binding;
  const pending = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/v3/refresh' && response.request().method() === 'POST');
  await navigate();
  const response = await pending;
  expect(response.status()).toBe(200);
  const body = await response.json() as {access_token: string; browser_id: string; generation: string; cookie_name: string};
  const request = response.request().postDataJSON() as {browser_id: string; generation: string};
  const claims = JSON.parse(Buffer.from(body.access_token.split('.')[1], 'base64url').toString()) as {sub: string};
  expect(claims.sub).toBe(intended.subject);
  expect(request).toMatchObject({browser_id: intended.browserId, generation: intended.generation});
  await expect.poll(async () => page.evaluate(origin => {
    const raw = localStorage.getItem(`zwei.auth.v3.session:${origin}`);
    if (!raw) return null;
    try { return (JSON.parse(raw) as {binding: unknown}).binding; } catch { return null; }
  }, sessionOrigin), {message: 'the restored account binding must be committed'}).toMatchObject({
    subject: intended.subject,
    browserId: body.browser_id,
    generation: body.generation,
    cookieName: body.cookie_name,
  });
  expect(body.cookie_name).not.toBe(intended.cookieName);
  await expect(page).toHaveURL(new RegExp(`/${destination}$`));
}

export async function reloadSession(page: Page): Promise<void> {
  const destination = new URL(page.url()).pathname === '/profile' ? 'profile' : 'home';
  await restoreSession(page, () => page.reload(), destination);
}
