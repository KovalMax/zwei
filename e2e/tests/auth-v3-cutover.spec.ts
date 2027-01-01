import {workspaceProfile, signOutWorkspace} from './workspace-actions';
import {createHash} from 'node:crypto';
import {expect, test} from '@playwright/test';

// These scenarios type credentials and challenge material. Keep them out of
// Playwright's automatic failure artifacts; explicit screenshots below are
// captured only in credential-free UI states.
test.use({serviceWorkers: 'block', trace: 'off', screenshot: 'off'});
function scopeFromBootstrap(bootstrap: string): string {
  const hash = createHash('sha256').update('zwei/browser-cookie-bootstrap\0').update(Buffer.from(bootstrap.replaceAll('-', ''), 'hex')).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

test('selected v3 client stays in maintenance until ready and never falls back to v2', async ({page}, testInfo) => {
  let ready = false;
  const legacy: string[] = [];
  page.on('request', request => {
    if (/\/api\/auth\/(?:v2\/|login$|refresh$|logout$)/.test(new URL(request.url()).pathname)) legacy.push(request.method());
  });
  await page.route('**/api/auth/v3/readiness', route => route.fulfill(ready ? {json: {ready: true}} : {status: 404}));
  await page.route('**/api/auth/v3/login/code/availability', route => route.fulfill({json: {enabled: false}}));
  await page.goto('/login');
  await expect(page.getByText('Sign-in is temporarily unavailable during maintenance. Try again shortly.')).toBeVisible();
  await expect(page.getByRole('textbox', {name: 'Email address'})).toHaveCount(0);
  await page.screenshot({path: testInfo.outputPath('maintenance.png')});
  await page.setViewportSize({width: 390, height: 844});
  await expect(page.getByRole('button', {name: 'Check again'})).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.screenshot({path: testInfo.outputPath('maintenance-mobile.png')});
  ready = true;
  await page.getByRole('button', {name: 'Check again'}).click();
  await expect(page.getByLabel('Password', {exact: true})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Use email code'})).toHaveCount(0);
  expect(legacy).toEqual([]);
});

test('selected v3 client requests an OTP under its scope and keeps code out of browser storage', async ({page}, testInfo) => {
  const challenge = Buffer.alloc(32, 0x11).toString('base64url');
  const email = 'cutover@example.test';
  const code = '12348765';
  let scope: string;
  let device: string;
  let reservation: Record<string, string>;
  const paths: string[] = [];
  await page.route('**/api/auth/v3/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace('/api/auth/v3/', '');
    paths.push(path);
    expect(request.method()).toBe('POST');
    expect(request.headers().authorization).toBeUndefined();
    const body = request.postDataJSON();
    switch (path) {
      case 'readiness': return route.fulfill({json: {ready: true}});
      case 'login/code/availability': return route.fulfill({json: {enabled: true}});
      case 'cookies/bootstrap': {
        scope = scopeFromBootstrap(body.bootstrap_id);
        return route.fulfill({json: {scope_id: scope}});
      }
      case 'cookies/confirm':
        expect(body).toEqual({scope_id: scope});
        return route.fulfill({status: 204});
      case 'login/code/request':
        device = body.device_id;
        expect(body).toEqual({scope_id: scope, email, device_id: expect.any(String)});
        return route.fulfill({status: 202, json: {challenge_id: challenge}});
      case 'cookies/reserve':
        expect(body).toEqual({scope_id: scope, purpose: 'otp', request_id: expect.any(String), browser_id: expect.any(String), generation: expect.any(String)});
        reservation = body;
        return route.fulfill({status: 201, json: {deadline: '2030-01-01T00:00:00Z'}});
      case 'login/code/verify':
        expect(body).toEqual({scope_id: scope, request_id: reservation.request_id, browser_id: reservation.browser_id,
          generation: reservation.generation, challenge_id: challenge, code, device_id: device});
        return route.fulfill({status: 422, json: {error: 'invalid login code', reason: 'wrong_code'}});
      default: throw new Error(`Unexpected v3 route: ${path}`);
    }
  });
  await page.goto('/login');
  await page.getByLabel('Email address').fill(email);
  await page.getByRole('button', {name: 'Send sign-in code'}).click();
  await page.getByLabel('Sign-in code', {exact: true}).fill(code);
  await page.getByRole('button', {name: 'Sign in', exact: true}).click();
  await expect(page.getByText('The code is incorrect. Try again.')).toBeVisible();
  await expect(page.getByLabel('Sign-in code', {exact: true})).toBeVisible();
  await page.getByLabel('Sign-in code', {exact: true}).fill('');
  await page.screenshot({path: testInfo.outputPath('otp-retry.png')});
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(code);
  expect(paths).toEqual([
    'readiness', 'login/code/availability', 'cookies/bootstrap', 'cookies/confirm', 'login/code/request',
    'cookies/reserve', 'login/code/verify',
  ]);
});

test('selected v3 client restores an explicit session after reload and signs out all sessions', async ({page}) => {
  const subject = 'f0b48395-ca89-453d-9f4f-2cbc7e7b5118';
  const firstProof = '__Host-zwei_v3_refresh_0123456789abcdef0123456789abcdef';
  const secondProof = '__Host-zwei_v3_refresh_abcdef0123456789abcdef0123456789';
  const email = 'session@example.test';
  const password = 'Test-only-password';
  const writes: string[] = [];
  let scope: string;
  let browser: string;
  let generation: string;
  let rotation: string;
  const response = (cookie_name: string) => ({
    browser_id: browser, generation, cookie_name, token_type: 'Bearer', expires_in: 300,
    access_token: `header.${Buffer.from(JSON.stringify({
      sub: subject, browser_id: browser, browser_generation: generation, browser_epoch: 3,
    })).toString('base64url')}.fixture`,
  });
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') {
      return route.fulfill({json: {id: subject, display_name: 'Example session', email, retention_period: '7d', auto_load_approved_media: false}});
    }
    if (/\/api\/auth\/(?:v2\/|login$|refresh$|logout$)/.test(path)) {
      throw new Error('Legacy auth was used by the selected v3 build');
    }
    return route.fulfill({status: 503, json: {}});
  });
  await page.route('**/api/auth/v3/**', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace('/api/auth/v3/', '');
    const body = request.postDataJSON();
    expect(request.headers().authorization).toBeUndefined();
    switch (path) {
      case 'readiness': return route.fulfill({json: {ready: true}});
      case 'login/code/availability': return route.fulfill({json: {enabled: false}});
      case 'cookies/bootstrap':
        scope = scopeFromBootstrap(body.bootstrap_id);
        return route.fulfill({json: {scope_id: scope}});
      case 'cookies/confirm':
        expect(body).toEqual({scope_id: scope});
        return route.fulfill({status: 204});
      case 'cookies/reserve':
        expect(body.scope_id).toBe(scope);
        writes.push(`reserve:${body.purpose}`);
        if (body.purpose === 'password') {
          browser = body.browser_id;
          generation = body.generation;
        } else {
          expect(body).toMatchObject({purpose: 'rotation', cookie_name: firstProof, browser_id: browser, generation});
          rotation = body.request_id;
        }
        return route.fulfill({status: 201, json: {deadline: '2030-01-01T00:00:00Z'}});
      case 'login':
        expect(body).toMatchObject({scope_id: scope, browser_id: browser, generation, email, password});
        writes.push('login');
        return route.fulfill({json: response(firstProof)});
      case 'refresh':
        expect(body).toEqual({scope_id: scope, request_id: rotation, browser_id: browser, generation, cookie_name: firstProof});
        writes.push('refresh');
        return route.fulfill({json: response(secondProof)});
      case 'cookies/observe':
        expect(body).toEqual({scope_id: scope, cookie_name: writes.includes('refresh') ? secondProof : firstProof});
        return route.fulfill({json: {newly_observed: true}});
      case 'cookies/retire':
      case 'cookies/retire/confirm':
        expect(body).toEqual({scope_id: scope, cookie_name: writes.includes('logout') ? secondProof : firstProof});
        writes.push(path);
        return path === 'cookies/retire'
          ? route.fulfill({json: {deadline: '2030-01-01T00:00:00Z'}})
          : route.fulfill({status: 204});
      case 'logout':
        expect(body).toEqual({scope_id: scope, request_id: expect.any(String), browser_id: browser, generation, subject, cookie_name: secondProof, mode: 'account_wide'});
        writes.push('logout');
        return route.fulfill({status: 204});
      default: throw new Error(`Unexpected v3 route: ${path}`);
    }
  });
  await page.goto('/login');
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Password', {exact: true}).fill(password);
  await page.getByRole('button', {name: 'Sign in', exact: true}).click();
  await expect(page).toHaveURL(/\/home$/);
  await page.reload();
  await expect(workspaceProfile(page)).toBeVisible();
  await signOutWorkspace(page);
  await expect(page).toHaveURL(/\/login$/);
  await expect(workspaceProfile(page)).toHaveCount(0);
  await expect.poll(() => writes).toEqual([
    'reserve:password', 'login', 'reserve:rotation', 'refresh', 'cookies/retire', 'cookies/retire/confirm',
    'logout', 'cookies/retire', 'cookies/retire/confirm',
  ]);
  const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  expect(storage).not.toContain(password);
  expect(storage).not.toContain('.fixture');
});
