import {APIRequestContext, expect, Page, TestInfo} from '@playwright/test';

const mailpit = 'http://mailpit:8025/api/v1';

const messages = {
  setup: {subject: 'Set your Zwei account password', link: /https:\/\/chat\.localhost\/activate#setup=[A-Za-z0-9_-]{43}/, expiry: '72 hours', heading: 'Set your account password', action: 'Set password'},
  invitation: {subject: 'Your Zwei invitation', link: /https:\/\/chat\.localhost\/sign-up\?invite=1&code=[A-Za-z0-9_-]+/, expiry: '7 days', heading: 'You’re invited to Zwei', action: 'Create account'},
  activation: {subject: 'Activate your Zwei account', link: /https:\/\/chat\.localhost\/activate\?token=[A-Za-z0-9_-]{43}/, expiry: '72 hours', heading: 'Activate your account', action: 'Activate account'},
};

// Render what arrived at SMTP, not a copy of the template. Never put a live
// email credential in the preview DOM or in assertion output.
export async function previewBrandedEmail(request: APIRequestContext, page: Page, testInfo: TestInfo, recipient: string, kind: keyof typeof messages): Promise<string> {
  const expected = messages[kind];
  let id = '';
  await expect.poll(async () => {
    const response = await request.get(`${mailpit}/messages?limit=50`);
    if (!response.ok()) return false;
    const payload = await response.json() as {messages: {ID: string; Subject: string; To: {Address: string}[]}[]};
    id = payload.messages.find(message => message.Subject === expected.subject && message.To.some(to => to.Address === recipient))?.ID ?? '';
    return id !== '';
  }, {timeout: 10_000}).toBe(true);
  const response = await request.get(`${mailpit}/message/${id}`);
  expect(response.ok()).toBe(true);
  const {HTML, Text, Inline} = await response.json() as {
    HTML: string; Text: string; Inline: {ContentID: string; ContentType: string; PartID: string}[];
  };
  const link = Text.match(expected.link)?.[0];
  if (!link) throw new Error(`No ${kind} action URL in the plain-text email`);
  expect(Text.includes(expected.expiry), 'plain-text expiry').toBe(true);
  const escapedLink = link.replaceAll('&', '&amp;');
  expect(HTML.includes(`href="${escapedLink}"`), 'HTML action matches plain text').toBe(true);

  const logo = Inline.find(part => part.ContentType === 'image/png');
  if (!logo) throw new Error('No inline PNG in the email');
  const cid = `cid:${logo.ContentID.replace(/^<|>$/g, '')}`;
  expect(HTML.includes(`src="${cid}"`), 'HTML references its inline icon').toBe(true);
  const part = await request.get(`${mailpit}/message/${id}/part/${logo.PartID}`);
  expect(part.ok()).toBe(true);
  const image = `data:image/png;base64,${(await part.body()).toString('base64')}`;
  const inert = HTML.replaceAll(escapedLink, '#').replaceAll(link, '#');
  const secret = link.match(/[A-Za-z0-9_-]+$/)![0];
  expect(!inert.includes(secret), 'email preview contains no action credential').toBe(true);
  await page.route('**/*', route => route.abort());
  await page.setContent(inert.replace(`src="${cid}"`, `src="${image}"`));
  const action = page.getByRole('link');
  await expect(action).toHaveCount(1);
  await expect(action).toHaveAttribute('href', '#');
  await expect(action).toHaveAccessibleName(expected.action);
  const heading = page.getByRole('heading', {level: 1, name: expected.heading, exact: true});
  await expect(heading).toBeVisible();
  await expect(page.getByText('Zwei', {exact: true})).toBeVisible();
  await expect(page.getByText(expected.expiry, {exact: false})).toBeVisible();
  if (kind === 'setup') {
    const setupDetail = 'Completing password setup activates your account and signs you in automatically.';
    expect(Text.includes(setupDetail), 'plain-text setup instructions').toBe(true);
    await expect(page.getByText(setupDetail)).toBeVisible();
  }
  const logoImage = page.locator('img');
  await expect.poll(() => logoImage.evaluate(img => {
    const bounds = img.getBoundingClientRect();
    return img.complete && img.naturalWidth > 0 && bounds.width === 36 && bounds.height === 36;
  }), {message: 'the delivered logo renders at 36 × 36'}).toBe(true);

  const surfaces = new Set<string>();
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({colorScheme});
    surfaces.add(await page.locator('body').evaluate(body => getComputedStyle(body).backgroundColor));
    for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}, {width: 320, height: 640}]) {
      await page.setViewportSize(viewport);
      const layout = await action.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, height: rect.height, width: document.documentElement.scrollWidth};
      });
      expect(layout.width).toBeLessThanOrEqual(viewport.width);
      expect(layout.left).toBeGreaterThanOrEqual(0);
      expect(layout.right).toBeLessThanOrEqual(viewport.width);
      expect(layout.height).toBeGreaterThanOrEqual(44);
      const headingBox = await heading.boundingBox();
      if (!headingBox) throw new Error('Email heading not rendered');
      expect(layout.top).toBeGreaterThan(headingBox.y + headingBox.height);
      expect(layout.bottom).toBeLessThanOrEqual(viewport.height);
      for (const text of [heading, action, page.getByText(expected.expiry, {exact: false})]) {
        const contrast = await text.evaluate(element => {
          const luminance = (rgb: string) => {
            const linear = (rgb.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number).map(value => {
              const channel = value / 255;
              return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
          };
          let background = 'rgb(255, 255, 255)';
          for (let node: Element | null = element; node; node = node.parentElement) {
            const color = getComputedStyle(node).backgroundColor;
            if (color !== 'rgba(0, 0, 0, 0)') {
              background = color;
              break;
            }
          }
          const foreground = luminance(getComputedStyle(element).color);
          const surface = luminance(background);
          return (Math.max(foreground, surface) + 0.05) / (Math.min(foreground, surface) + 0.05);
        });
        expect(contrast).toBeGreaterThanOrEqual(4.5);
      }
      if (viewport.width === 1440 || viewport.width === 390) {
        await page.screenshot({path: testInfo.outputPath(`email-${kind}-${colorScheme}-${viewport.width}.png`)});
      }
    }
  }
  expect(surfaces.size, 'dark and light canvases differ').toBe(2);
  await page.setViewportSize({width: 390, height: 844});
  await logoImage.evaluate(img => { img.src = 'data:image/png,blocked'; });
  await expect.poll(() => logoImage.evaluate(img => {
    const bounds = img.getBoundingClientRect();
    return img.complete && img.naturalWidth === 0 && bounds.width === 0 && bounds.height === 0;
  }), {message: 'an unavailable logo leaves no broken-image placeholder'}).toBe(true);
  await expect(page.getByText('Zwei', {exact: true})).toBeVisible();
  await expect(action).toBeInViewport();
  await page.screenshot({path: testInfo.outputPath(`email-${kind}-image-blocked.png`)});
  await page.keyboard.press('Tab');
  await expect(action).toBeFocused();
  return link;
}
