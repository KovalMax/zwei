import {resolve, sep} from 'node:path';
import {expect, test} from '@playwright/test';

const artifactPath = process.env.E2E_V3_PRODUCTION_APP;
const shellOrigin = 'https://chat.false.tel';
const authOrigin = 'https://auth.chat.false.tel';

// Failure artifacts must not retain credentials typed into the production
// bundle, even though all Auth requests are intercepted.
test.use({serviceWorkers: 'block', trace: 'off', screenshot: 'off'});
test.skip(!artifactPath, 'Requires the selected production browser artifact');

test('selected production artifact waits for readiness and only then dispatches v3 auth', async ({page}) => {
  const root = resolve(artifactPath ?? '');
  const authWrites: string[] = [];
  const diagnostics: unknown[] = [];
  let ready = false;
  // Every request is intercepted; this exercises compiled production assets
  // and real browser CORS, without reaching any production endpoint.
  await page.route('**/*', route => route.abort());
  await page.route(`${shellOrigin}/**`, async route => {
    const url = new URL(route.request().url());
    const path = url.pathname === '/login' ? resolve(root, 'index.html') : resolve(root, `.${url.pathname}`);
    if (!path.startsWith(`${root}${sep}`)) return route.abort();
    return route.fulfill({path});
  });
  await page.route(`${authOrigin}/api/auth/**`, route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const headers = {
      'access-control-allow-origin': shellOrigin,
      'access-control-allow-credentials': 'true',
      'access-control-allow-methods': 'POST',
      'access-control-allow-headers': 'Content-Type',
      'cache-control': 'no-store',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({status: 204, headers});
    expect(request.method()).toBe('POST');
    expect(request.headers().authorization).toBeUndefined();
    switch (path) {
      case '/api/auth/v3/readiness': return route.fulfill({headers, json: {ready}});
      case '/api/auth/v3/login/code/availability': return route.fulfill({headers, json: {enabled: false}});
      case '/api/auth/v3/cookies/bootstrap':
        authWrites.push(path);
        expect(request.postDataJSON()).toEqual({bootstrap_id: expect.any(String)});
        return route.fulfill({status: 503, headers, json: {}});
      default: throw new Error(`Unexpected production-bundle auth route: ${path}`);
    }
  });
  await page.route(`${shellOrigin}/api/auth/client-diagnostics`, route => {
    const request = route.request();
    expect(request.method()).toBe('POST');
    expect(request.headers().authorization).toBeUndefined();
    expect(request.headers().cookie).toBeUndefined();
    expect(request.headers().referer).toBeUndefined();
    diagnostics.push(request.postDataJSON());
    return route.fulfill({status: 204});
  });
  const legacy: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (/^\/api\/auth\/(?:v2\/|login$|refresh$|logout$)/.test(path)) legacy.push(path);
  });
  await page.goto(`${shellOrigin}/login`);
  await expect(page.getByText('Sign-in is temporarily unavailable during maintenance. Try again shortly.')).toBeVisible();
  await expect(page.getByLabel('Password', {exact: true})).toHaveCount(0);
  expect(authWrites).toEqual([]);
  ready = true;
  await page.getByRole('button', {name: 'Check again'}).click();
  await page.getByLabel('Email address').fill('artifact@example.test');
  await page.getByLabel('Password', {exact: true}).fill('Test-only-password');
  await page.getByRole('button', {name: 'Sign in', exact: true}).click();
  await expect.poll(() => authWrites).toEqual(['/api/auth/v3/cookies/bootstrap']);
  await expect.poll(() => diagnostics).toContainEqual({
    version: 1,
    attempt: expect.stringMatching(/^[0-9a-f-]{36}$/),
    page_ref: expect.stringMatching(/^[0-9a-f-]{36}$/),
    trail: [],
    flow: 'password_sign_in',
    outcome: 'submit_failed',
    browser: 'chromium',
    build: expect.stringMatching(/^[A-Z0-9]{8}$/),
    mode: 'tab',
    elapsed_ms: expect.any(Number),
    http_status: 503,
    offline: false,
  });
  expect(legacy).toEqual([]);
});
