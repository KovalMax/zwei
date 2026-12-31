import {showAccount, checkAccountLayout, workspaceProfile, workspaceTheme, signOutWorkspace, visitProfileRoute} from './workspace-actions';
import { errors, expect, Locator, Page, test } from '@playwright/test';
import {restoreSession, fixtureToken, reloadSession} from './session-helpers';
import {markPersistedMessageAsLegacySticker} from './legacy-message-fixture';
import {profileDirectCalls, installTrackCleanup} from './direct-call-lifecycle';

const password = 'Password123!';
const adminBase = process.env.ADMIN_BASE_URL ?? 'https://kyc.localhost';
const chatBase = process.env.CHAT_BASE_URL ?? 'https://chat.localhost';
const adminEmail = process.env.E2E_ADMIN_EMAIL ?? 'e2e-admin@example.test';

function uniqueEmail(name: string): string {
  return `e2e-${name}-${Date.now()}-${Math.random().toString(16).slice(2)}@example.test`;
}

async function expectCameraFrame(page: Page, name: string): Promise<void> {
  const video = page.locator('app-call-camera-tiles').getByLabel(`${name} camera`);
  await expect(video).toBeVisible({timeout: 10_000});
  await expect.poll(() => video.evaluate(element => {
    const camera = element as HTMLVideoElement;
    return camera.muted && camera.videoWidth > 0 && camera.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
  }), {timeout: 10_000}).toBe(true);
}

type BrowserNotificationRecord = {title: string; body?: string; tag?: string};
type RenderedContrast = {foreground: string; background: string; ratio: number};
type RenderedTextContrast = {foreground: string; background: string; ratio: number; opacity: number; disabled: boolean; visible: boolean};
type Deferred = {promise: Promise<void>; resolve: () => void};

// Material keeps tooltip overlays in the DOM during transitions, and its
// aria-hidden attribute is also present on shown tooltips. Select its show
// state so Playwright does not mistake a fading hide-state overlay for active.
const visibleTooltipSurfaceSelector = '.mat-mdc-tooltip-panel .mat-mdc-tooltip-surface:visible';
const activeTooltipSelector = '.mat-mdc-tooltip-panel .mat-mdc-tooltip-show .mat-mdc-tooltip-surface:visible';

function createDeferred(): Deferred {
  let resolve: () => void = () => {};
  const promise = new Promise<void>(complete => { resolve = complete; });
  return {promise, resolve};
}

async function waitForReadableTooltip(tooltip: Locator): Promise<RenderedTextContrast> {
  const deadline = Date.now() + 5_000;
  let contrast: RenderedTextContrast | undefined;
  let lastTimeout: errors.TimeoutError | undefined;
  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now());
    try {
      await tooltip.waitFor({state: 'visible', timeout: remaining});
      contrast = await measureRenderedTextContrastAtSurface(tooltip, undefined, Math.max(1, deadline - Date.now()));
      // Visibility is measured against the exact node whose styles produced this
      // contrast sample; resolving the locator again could target a replacement overlay.
      if (contrast.visible && contrast.opacity >= .95 && contrast.ratio >= 4.5) return contrast;
      await tooltip.page().waitForTimeout(Math.min(50, Math.max(1, deadline - Date.now())));
    } catch (error) {
      if (!(error instanceof errors.TimeoutError)) throw error;
      lastTimeout = error;
    }
  }
  throw new Error(`Tooltip did not reach 4.5:1 rendered contrast within 5 seconds: ${JSON.stringify({contrast, lastTimeout: lastTimeout?.message})}`);
}

async function measureRenderedTextContrast(element: Locator): Promise<RenderedContrast> {
  return element.evaluate(node => {
    type RGBA = readonly [number, number, number, number];
    const parse = (color: string): RGBA => {
      const number = '([-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[-+]?\\d+)?)';
      const srgb = color.match(new RegExp(`^color\\(\\s*srgb\\s+${number}(%)?\\s+${number}(%)?\\s+${number}(%)?(?:\\s*\\/\\s*${number}(%)?)?\\s*\\)$`, 'i'));
      if (srgb) {
        const channel = (value: string, percentage: string | undefined): number => Number(value) * (percentage ? 2.55 : 255);
        const alpha = srgb[7] === undefined ? 1 : Number(srgb[7]) * (srgb[8] ? .01 : 1);
        return [channel(srgb[1], srgb[2]), channel(srgb[3], srgb[4]), channel(srgb[5], srgb[6]), alpha];
      }
      const rgb = color.match(/^rgba?\((.*)\)$/i);
      const channels = rgb?.[1].trim().split(/[\s,/]+/);
      if (!channels || channels.length < 3 || channels.length > 4) throw new Error(`Unexpected computed color: ${color}`);
      const channel = (value: string): number => Number.parseFloat(value) * (value.endsWith('%') ? 2.55 : 1);
      const alpha = channels[3] === undefined ? 1 : Number.parseFloat(channels[3]) * (channels[3].endsWith('%') ? .01 : 1);
      return [channel(channels[0]), channel(channels[1]), channel(channels[2]), alpha];
    };
    const composite = (top: RGBA, bottom: RGBA): RGBA => {
      const alpha = top[3] + bottom[3] * (1 - top[3]);
      if (alpha === 0) return [0, 0, 0, 0];
      return [
        (top[0] * top[3] + bottom[0] * bottom[3] * (1 - top[3])) / alpha,
        (top[1] * top[3] + bottom[1] * bottom[3] * (1 - top[3])) / alpha,
        (top[2] * top[3] + bottom[2] * bottom[3] * (1 - top[3])) / alpha,
        alpha,
      ];
    };
    const luminance = (color: RGBA): number => color.slice(0, 3).map(channel => channel / 255)
      .map(channel => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4)
      .reduce((sum, channel, index) => sum + channel * [.2126, .7152, .0722][index], 0);
    const style = getComputedStyle(node);
    let background = parse(style.backgroundColor);
    let ancestor = node.parentElement;
    while (background[3] < .999 && ancestor) {
      background = composite(background, parse(getComputedStyle(ancestor).backgroundColor));
      ancestor = ancestor.parentElement;
    }
    const foregroundColor = style.color;
    const foreground = parse(foregroundColor);
    const opacity = Number.parseFloat(style.opacity);
    const effectiveOpacity = foreground[3] * (Number.isFinite(opacity) ? opacity : 1);
    const renderedForeground = composite([foreground[0], foreground[1], foreground[2], effectiveOpacity], background);
    const foregroundLuminance = luminance(renderedForeground);
    const backgroundLuminance = luminance(background);
    return {
      foreground: foregroundColor,
      background: `rgba(${background[0]}, ${background[1]}, ${background[2]}, ${background[3]})`,
      ratio: (Math.max(foregroundLuminance, backgroundLuminance) + .05) / (Math.min(foregroundLuminance, backgroundLuminance) + .05),
    };
  });
}

async function measureRenderedTextContrastAtSurface(element: Locator, pseudoElement?: '::placeholder', timeout = 0): Promise<RenderedTextContrast> {
  return element.evaluate((node, pseudo) => {
    type RGBA = readonly [number, number, number, number];
    const parse = (color: string): RGBA => {
      const number = '([-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[-+]?\\d+)?)';
      const srgb = color.match(new RegExp(`^color\\(\\s*srgb\\s+${number}(%)?\\s+${number}(%)?\\s+${number}(%)?(?:\\s*\\/\\s*${number}(%)?)?\\s*\\)$`, 'i'));
      if (srgb) {
        const channel = (value: string, percentage: string | undefined): number => Number(value) * (percentage ? 2.55 : 255);
        const alpha = srgb[7] === undefined ? 1 : Number(srgb[7]) * (srgb[8] ? .01 : 1);
        return [channel(srgb[1], srgb[2]), channel(srgb[3], srgb[4]), channel(srgb[5], srgb[6]), alpha];
      }
      const rgb = color.match(/^rgba?\((.*)\)$/i);
      const channels = rgb?.[1].trim().split(/[\s,/]+/);
      if (!channels || channels.length < 3 || channels.length > 4) throw new Error(`Unexpected computed color: ${color}`);
      const channel = (value: string): number => Number.parseFloat(value) * (value.endsWith('%') ? 2.55 : 1);
      const alpha = channels[3] === undefined ? 1 : Number.parseFloat(channels[3]) * (channels[3].endsWith('%') ? .01 : 1);
      return [channel(channels[0]), channel(channels[1]), channel(channels[2]), alpha];
    };
    const composite = (top: RGBA, bottom: RGBA): RGBA => {
      const alpha = top[3] + bottom[3] * (1 - top[3]);
      if (alpha === 0) return [0, 0, 0, 0];
      return [
        (top[0] * top[3] + bottom[0] * bottom[3] * (1 - top[3])) / alpha,
        (top[1] * top[3] + bottom[1] * bottom[3] * (1 - top[3])) / alpha,
        (top[2] * top[3] + bottom[2] * bottom[3] * (1 - top[3])) / alpha,
        alpha,
      ];
    };
    const luminance = (color: RGBA): number => color.slice(0, 3).map(channel => channel / 255)
      .map(channel => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4)
      .reduce((sum, channel, index) => sum + channel * [.2126, .7152, .0722][index], 0);
    const ancestry: Element[] = [];
    for (let current: Element | null = node; current; current = current.parentElement) ancestry.push(current);
    const backgroundAnchorIndex = ancestry.findIndex(ancestor => parse(getComputedStyle(ancestor).backgroundColor)[3] > 0);
    const safeAnchorIndex = backgroundAnchorIndex >= 0 ? backgroundAnchorIndex : ancestry.length - 1;
    const anchor = ancestry[safeAnchorIndex];
    const anchorStyle = getComputedStyle(anchor);
    const anchorColor = parse(anchorStyle.backgroundColor);
    const backdropLayers = ancestry.slice(safeAnchorIndex + 1).reverse();
    let backdrop: RGBA = [255, 255, 255, 1];
    for (const layer of backdropLayers) {
      const style = getComputedStyle(layer);
      const color = parse(style.backgroundColor);
      const opacity = Number.parseFloat(style.opacity);
      backdrop = composite([color[0], color[1], color[2], color[3] * (Number.isFinite(opacity) ? opacity : 1)], backdrop);
    }
    let backgroundOpacity = 1;
    for (const layer of ancestry.slice(0, safeAnchorIndex + 1)) {
      const opacity = Number.parseFloat(getComputedStyle(layer).opacity);
      backgroundOpacity *= Number.isFinite(opacity) ? opacity : 1;
    }
    const background = composite([anchorColor[0], anchorColor[1], anchorColor[2], anchorColor[3] * backgroundOpacity], backdrop);
    const textStyle = getComputedStyle(node, pseudo || null);
    const foregroundColor = textStyle.color;
    const foreground = parse(foregroundColor);
    const pseudoOpacity = Number.parseFloat(textStyle.opacity);
    let foregroundOpacity = foreground[3] * (Number.isFinite(pseudoOpacity) ? pseudoOpacity : 1);
    for (const layer of ancestry) {
      const opacity = Number.parseFloat(getComputedStyle(layer).opacity);
      foregroundOpacity *= Number.isFinite(opacity) ? opacity : 1;
    }
    const effectiveOpacity = foregroundOpacity;
    const renderedForeground = composite([foreground[0], foreground[1], foreground[2], foregroundOpacity], background);
    const foregroundLuminance = luminance(renderedForeground);
    const backgroundLuminance = luminance(background);
    let visible = node.isConnected && node.getClientRects().length > 0;
    for (const layer of ancestry) {
      const style = getComputedStyle(layer);
      const opacity = Number.parseFloat(style.opacity);
      if (style.display === 'none' || style.visibility !== 'visible' || (Number.isFinite(opacity) && opacity <= 0)) visible = false;
    }
    return {
      foreground: foregroundColor,
      background: `rgba(${background[0]}, ${background[1]}, ${background[2]}, ${background[3]})`,
      ratio: (Math.max(foregroundLuminance, backgroundLuminance) + .05) / (Math.min(foregroundLuminance, backgroundLuminance) + .05),
      opacity: effectiveOpacity,
      disabled: 'disabled' in node && Boolean((node as HTMLInputElement).disabled),
      visible,
    };
  }, pseudoElement, {timeout});
}

async function measureCallNotificationSurface(page: Page, cardSelector: string) {
  return page.evaluate(selector => {
    const panel = document.querySelector<HTMLElement>('.call-panel:not(.call-panel-full)');
    const card = panel?.querySelector<HTMLElement>(selector);
    const actions = card?.querySelector<HTMLElement>('.call-actions');
    const profile = card?.querySelector<HTMLElement>('app-call-profile');
    const panelStyle = panel ? getComputedStyle(panel) : undefined;
    const panelBounds = panel?.getBoundingClientRect();
    const header = panel?.closest('.chat-panel')?.querySelector<HTMLElement>('.chat-header');
    const headerStyle = header ? getComputedStyle(header) : undefined;
    const cardStyle = card ? getComputedStyle(card) : undefined;
    const actionsStyle = actions ? getComputedStyle(actions) : undefined;
    const rect = (element?: HTMLElement) => {
      const bounds = element?.getBoundingClientRect();
      return bounds ? {left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom, width: bounds.width, height: bounds.height} : undefined;
    };
    return {
      panel: rect(panel), header: rect(header), card: rect(card), actions: rect(actions), profile: rect(profile),
      panelPadding: panelStyle ? {top: panelStyle.paddingTop, right: panelStyle.paddingRight, bottom: panelStyle.paddingBottom, left: panelStyle.paddingLeft} : undefined,
      headerPadding: headerStyle ? {top: headerStyle.paddingTop, right: headerStyle.paddingRight, bottom: headerStyle.paddingBottom, left: headerStyle.paddingLeft} : undefined,
      contentLeft: panelBounds && panelStyle ? panelBounds.left + Number.parseFloat(panelStyle.paddingLeft) : undefined,
      contentRight: panelBounds && panelStyle ? panelBounds.right - Number.parseFloat(panelStyle.paddingRight) : undefined,
      buttons: Array.from(actions?.querySelectorAll<HTMLElement>('button') ?? []).flatMap(button => {
        const bounds = rect(button);
        return bounds ? [bounds] : [];
      }),
      profileCopy: Array.from(profile?.querySelectorAll<HTMLElement>('.call-presentation-copy strong, .call-presentation-copy span') ?? []).map(element => {
        const style = getComputedStyle(element);
        return {scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, overflow: style.overflow, textOverflow: style.textOverflow, whiteSpace: style.whiteSpace};
      }),
      profileActionsOverlap: Boolean(profile && actions && profile.getBoundingClientRect().left < actions.getBoundingClientRect().right && profile.getBoundingClientRect().right > actions.getBoundingClientRect().left && profile.getBoundingClientRect().top < actions.getBoundingClientRect().bottom && profile.getBoundingClientRect().bottom > actions.getBoundingClientRect().top),
      panelSurface: panel ? getComputedStyle(panel).backgroundColor : '',
      cardSurface: card ? getComputedStyle(card).backgroundColor : '',
      actionSurface: actions ? getComputedStyle(actions).backgroundColor : '',
      panelBottomBorderColor: panelStyle?.borderBottomColor ?? '',
      panelBottomBorderStyle: panelStyle?.borderBottomStyle ?? '',
      headerBottomBorderColor: headerStyle?.borderBottomColor ?? '',
      headerBottomBorderStyle: headerStyle?.borderBottomStyle ?? '',
      cardBorderWidth: cardStyle?.borderWidth ?? '',
      cardBorderRadius: cardStyle?.borderRadius ?? '',
      cardBoxShadow: cardStyle?.boxShadow ?? '',
      cardMargin: cardStyle?.margin ?? '',
      actionBorderWidth: actionsStyle?.borderWidth ?? '',
      actionBoxShadow: actionsStyle?.boxShadow ?? '',
      panelText: panel ? getComputedStyle(panel).color : '',
      actionText: actions ? getComputedStyle(actions).color : '',
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: document.documentElement.clientWidth,
      panelScrollWidth: panel?.scrollWidth,
      panelClientWidth: panel?.clientWidth,
      cardScrollWidth: card?.scrollWidth,
      cardClientWidth: card?.clientWidth,
    };
  }, cardSelector);
}

type CallNotificationSurface = Awaited<ReturnType<typeof measureCallNotificationSurface>>;

function expectCallNotificationLayout(surface: CallNotificationSurface, context: string, viewport: {width: number; height: number}, compactOutgoing = false): void {
  if (viewport.width === 390 || viewport.width === 1440) {
    console.info(`DIRECT_CALL_HEADER_PARITY ${JSON.stringify({context, header: surface.header, panel: surface.panel, card: surface.card, panelPadding: surface.panelPadding, headerPadding: surface.headerPadding})}`);
  }
  expect(surface.panel?.height, context).toBe(compactOutgoing ? 53 : surface.header?.height);
  expect(surface.panelPadding?.top, context).toBe('0px');
  expect(surface.panelPadding?.bottom, context).toBe('0px');
  expect(surface.panelPadding?.left, context).toBe(surface.headerPadding?.left);
  expect(surface.panelPadding?.right, context).toBe(surface.headerPadding?.right);
  expect(surface.panelSurface, context).toBe(surface.cardSurface);
  expect(surface.actionSurface, context).toBe(surface.cardSurface);
  expect(surface.panelBottomBorderColor, context).toBe(surface.headerBottomBorderColor);
  expect(surface.panelBottomBorderStyle, context).toBe(surface.headerBottomBorderStyle);
  expect(surface.cardBorderWidth, context).toBe('0px');
  expect(surface.cardBorderRadius, context).toBe('0px');
  expect(surface.cardBoxShadow, context).toBe('none');
  expect(surface.cardMargin, context).toBe('0px');
  expect(surface.actionBorderWidth, context).toBe('0px');
  expect(surface.actionBoxShadow, context).toBe('none');
  expect(surface.card?.left, context).toBeCloseTo(surface.contentLeft ?? 0, 0);
  expect(surface.card?.right, context).toBeCloseTo(surface.contentRight ?? viewport.width, 0);
  expect(Math.abs((surface.card?.height ?? 0) - (compactOutgoing ? 52 : surface.header?.height ?? 0)), context).toBeLessThanOrEqual(1);
  expect(surface.profile?.left, context).toBeCloseTo(surface.card?.left ?? 0, 0);
  expect(surface.actions?.left, context).toBeGreaterThanOrEqual((surface.card?.left ?? 0) - 1);
  expect(surface.actions?.right, context).toBeCloseTo(surface.card?.right ?? viewport.width, 0);
  expect(surface.profileActionsOverlap, context).toBe(false);
  expect(surface.profile?.right, context).toBeLessThanOrEqual((surface.buttons[0]?.left ?? viewport.width) + 1);
  expect(surface.documentWidth, context).toBeLessThanOrEqual(surface.viewportWidth + 1);
  expect(surface.panelScrollWidth, context).toBeLessThanOrEqual((surface.panelClientWidth ?? 0) + 1);
  expect(surface.cardScrollWidth, context).toBeLessThanOrEqual((surface.cardClientWidth ?? 0) + 1);
  expect(surface.panel?.left, context).toBeGreaterThanOrEqual(0);
  expect(surface.panel?.right, context).toBeLessThanOrEqual(viewport.width + 1);
  expect(surface.actions?.top, context).toBeGreaterThanOrEqual((surface.panel?.top ?? 0) - 1);
  expect(surface.actions?.bottom, context).toBeLessThanOrEqual((surface.panel?.bottom ?? viewport.height) + 1);
  for (const [index, button] of surface.buttons.entries()) {
    expect(button.left, context).toBeGreaterThanOrEqual((surface.actions?.left ?? 0) - 1);
    expect(button.right, context).toBeLessThanOrEqual((surface.actions?.right ?? viewport.width) + 1);
    expect(button.left, context).toBeGreaterThanOrEqual(0);
    expect(button.right, context).toBeLessThanOrEqual(viewport.width + 1);
    expect(button.top, context).toBeGreaterThanOrEqual(0);
    expect(button.bottom, context).toBeLessThanOrEqual(viewport.height + 1);
    expect(button.top, context).toBeGreaterThanOrEqual((surface.profile?.top ?? 0) - 1);
    expect(button.bottom, context).toBeLessThanOrEqual((surface.profile?.bottom ?? viewport.height) + 1);
    if (index === surface.buttons.length - 1) expect(button.right, context).toBeCloseTo(surface.actions?.right ?? viewport.width, 0);
  }
}

function expectLongCallProfileNameTruncated(surface: CallNotificationSurface, context: string): void {
  expect(surface.profileCopy, context).toHaveLength(2);
  for (const copy of surface.profileCopy) {
    expect(copy.overflow, context).toBe('hidden');
    expect(copy.textOverflow, context).toBe('ellipsis');
    expect(copy.whiteSpace, context).toBe('nowrap');
  }
  expect(surface.profileCopy[0].scrollWidth, context).toBeGreaterThan(surface.profileCopy[0].clientWidth);
}

async function measureCallDeviceRowAlignment(controls: Locator) {
  return controls.evaluate(element => {
    const bounds = (target: Element | null | undefined) => {
      if (!(target instanceof HTMLElement)) return undefined;
      const rect = target.getBoundingClientRect();
      return {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height};
    };
    const controlFor = (label: string) => Array.from(element.querySelectorAll<HTMLElement>(':scope > .call-control'))
      .find(control => control.querySelector(':scope > span')?.textContent?.trim() === label);
    const microphone = controlFor('Microphone input');
    const speaker = controlFor('Speaker output');
    const quality = Array.from(element.querySelectorAll<HTMLElement>(':scope > .call-control'))
      .find(control => control.classList.contains('call-quality-control'));
    const qualityTrigger = quality?.querySelector<HTMLElement>('.call-quality-trigger');
    const shareAudio = quality?.querySelector<HTMLElement>('.share-audio-toggle');
    const qualityAudioRow = quality?.querySelector<HTMLElement>('.call-quality-audio-row-feature');
    const microphoneSelect = microphone?.querySelector<HTMLElement>('.call-select');
    const speakerSelect = speaker?.querySelector<HTMLElement>('.call-select');
    const host = element.getBoundingClientRect();
    const qualityBounds = qualityTrigger?.getBoundingClientRect();
    const audioBounds = shareAudio?.getBoundingClientRect();
    return {
      host: {left: host.left, right: host.right, width: host.width},
      microphone: {row: bounds(microphone), control: bounds(microphoneSelect)},
      speaker: {row: bounds(speaker), control: bounds(speakerSelect)},
      deviceRowSpan: microphoneSelect && speakerSelect
        ? {left: Math.min(microphoneSelect.getBoundingClientRect().left, speakerSelect.getBoundingClientRect().left), right: Math.max(microphoneSelect.getBoundingClientRect().right, speakerSelect.getBoundingClientRect().right), width: Math.max(microphoneSelect.getBoundingClientRect().right, speakerSelect.getBoundingClientRect().right) - Math.min(microphoneSelect.getBoundingClientRect().left, speakerSelect.getBoundingClientRect().left)}
        : undefined,
      qualityAudioRow: bounds(qualityAudioRow),
      qualityAudioControls: qualityBounds && audioBounds
        ? {left: Math.min(qualityBounds.left, audioBounds.left), right: Math.max(qualityBounds.right, audioBounds.right), width: Math.max(qualityBounds.right, audioBounds.right) - Math.min(qualityBounds.left, audioBounds.left)}
        : undefined,
    };
  });
}

async function measureShareAudioFocusClip(toggle: Locator) {
  return toggle.evaluate(element => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const inset = Number.parseFloat(style.outlineWidth) + Number.parseFloat(style.outlineOffset);
    let clip = {left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight};
    const clippingAncestors: Array<{className: string; overflowX: string; overflowY: string; left: number; right: number; top: number; bottom: number}> = [];
    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
      const ancestorStyle = getComputedStyle(ancestor);
      const ancestorRect = ancestor.getBoundingClientRect();
      const overflowX = ancestorStyle.overflowX;
      const overflowY = ancestorStyle.overflowY;
      if (overflowX !== 'visible' || overflowY !== 'visible') {
        clippingAncestors.push({className: ancestor.className.toString(), overflowX, overflowY, left: ancestorRect.left, right: ancestorRect.right, top: ancestorRect.top, bottom: ancestorRect.bottom});
        if (overflowX !== 'visible') {
          clip.left = Math.max(clip.left, ancestorRect.left);
          clip.right = Math.min(clip.right, ancestorRect.right);
        }
        if (overflowY !== 'visible') {
          clip.top = Math.max(clip.top, ancestorRect.top);
          clip.bottom = Math.min(clip.bottom, ancestorRect.bottom);
        }
      }
    }
    return {
      outline: {style: style.outlineStyle, width: style.outlineWidth, offset: style.outlineOffset},
      toggle: {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom},
      ring: {left: rect.left - inset, right: rect.right + inset, top: rect.top - inset, bottom: rect.bottom + inset},
      clip,
      clippingAncestors,
    };
  });
}

function observePresenceSnapshots(page: Page): string[][] {
  const snapshots: string[][] = [];
  page.on('websocket', socket => {
    socket.on('framereceived', frame => {
      if (typeof frame.payload !== 'string') return;
      try {
        const event: unknown = JSON.parse(frame.payload);
        if (typeof event !== 'object' || event === null || !('type' in event) || !('payload' in event)) return;
        const payload = event.payload;
        if (event.type !== 'presence.snapshot' || typeof payload !== 'object' || payload === null || !('user_ids' in payload)) return;
        const userIDs: unknown = payload.user_ids;
        if (Array.isArray(userIDs) && userIDs.every((userID: unknown): userID is string => typeof userID === 'string')) snapshots.push(userIDs);
      } catch {
        // Ignore unrelated or malformed WebSocket frames; the transport owns their validation.
      }
    });
  });
  return snapshots;
}

async function installNotificationStubs(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const notificationRecords: Array<{title: string; body?: string; tag?: string}> = [];
    const audioState = {tones: 0, unlocks: 0};
    Object.defineProperty(window, '__zweiNotificationRecords', {configurable: true, value: notificationRecords});
    Object.defineProperty(window, '__zweiAudioState', {configurable: true, value: audioState});

    class TestNotification {
      public static permission = 'granted';
      public static requestPermission = async (): Promise<string> => 'granted';
      public onclick: (() => void) | null = null;

      public constructor(public readonly title: string, public readonly options: {body?: string; tag?: string}) {
        notificationRecords.push({title, body: options.body, tag: options.tag});
      }

      public close(): void {}
    }

    class TestAudioContext {
      public state = 'suspended';
      public currentTime = 0;
      public destination = {};

      public async resume(): Promise<void> {
        this.state = 'running';
        audioState.unlocks += 1;
      }

      public createOscillator() {
        audioState.tones += 1;
            return {
          type: 'sine',
          frequency: {setValueAtTime: (): void => {}},
          connect: (): void => {},
          start: (): void => {},
          stop: (): void => {},
        };
      }

      public createGain() {
        return {
          gain: {setValueAtTime: (): void => {}, exponentialRampToValueAtTime: (): void => {}},
          connect: (): void => {},
        };
      }
    }

    Object.defineProperty(window, 'Notification', {configurable: true, value: TestNotification});
    Object.defineProperty(window, 'AudioContext', {configurable: true, value: TestAudioContext});
  });
}

async function register(page: import('@playwright/test').Page, email: string, nickname: string): Promise<void> {
  const loginPayload = await fixtureToken(adminBase, adminEmail, password, 'E2E');
  const invitationResponse = await page.context().request.post(`${adminBase}/api/admin/invitations`, {
    headers: {Authorization: `${loginPayload.token_type} ${loginPayload.access_token}`},
    data: {email},
  });
  expect(invitationResponse.status()).toBe(201);
  const invitationPayload = await invitationResponse.json() as {code: string};
  expect(typeof invitationPayload.code === 'string' && invitationPayload.code.length > 0).toBe(true);
  await page.goto(`/sign-up?invite=1&code=${encodeURIComponent(invitationPayload.code)}`);
  await page.locator('form').waitFor();
  await page.locator('[formControlName="email"]').fill(email);
  await page.locator('[formControlName="firstName"]').fill(nickname);
  await page.locator('[formControlName="lastName"]').fill('Test');
  await page.locator('[formControlName="nickName"]').fill(nickname);
  await page.locator('[formControlName="password"]').fill('Password123!');
  await page.locator('[formControlName="confirmPassword"]').fill('Password123!');
  const submit = page.getByRole('button', { name: 'Create account' });
  await expect(submit).toBeEnabled();
  const registrationRequestPromise = page.waitForRequest(request => request.url().includes('/api/auth/v3/register/invitation'));
  const responsePromise = page.waitForResponse(response => response.url().includes('/api/auth/v3/register/invitation'));
  await submit.click();
  const registrationRequest = await registrationRequestPromise;
  const registrationPayload = registrationRequest.postDataJSON() as {email?: unknown; invitation_code?: unknown};
  expect(registrationPayload.email === email).toBe(true);
  expect(registrationPayload.invitation_code === invitationPayload.code).toBe(true);
  const response = await responsePromise;
  if (response.status() !== 200) {
    throw new Error(`registration failed: ${response.status()} ${await response.text()}`);
  }
  await expect(page).toHaveURL(/\/home$/);
}

async function login(page: import('@playwright/test').Page, email: string): Promise<void> {
  await page.getByRole('button', {name: 'Use password'}).click();
  await page.locator('[formControlName="email"]').fill(email);
  await page.locator('[formControlName="password"]').fill('Password123!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/home$/);
}

async function waitForLiveConnection(page: Page): Promise<void> {
  await expect.poll(async () => page.locator('.chat-presence').textContent(), {timeout: 10_000}).toBe('Live connection');
}

async function waitForPresenceReady(page: Page): Promise<void> {
  await expect(page.locator('.chat-presence')).not.toHaveClass(/connecting/);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

async function authenticatedToken(context: import('@playwright/test').BrowserContext, email: string, deviceName: string): Promise<{access_token: string; token_type: string}> {
  return fixtureToken(adminBase, email, password, deviceName);
}

async function userID(context: import('@playwright/test').BrowserContext, token: {access_token: string; token_type: string}, email: string): Promise<string> {
  const response = await context.request.get(`${chatBase}/api/chat/users/search?q=${encodeURIComponent(email)}`, {
    headers: {Authorization: `${token.token_type} ${token.access_token}`},
  });
  expect(response.status()).toBe(200);
  const user = (await response.json() as Array<{id: string; email: string}>).find(item => item.email === email);
  if (!user) throw new Error(`search did not return ${email}`);
  return user.id;
}

async function currentUserID(context: import('@playwright/test').BrowserContext, token: {access_token: string; token_type: string}): Promise<string> {
  const response = await context.request.get(`${adminBase}/api/auth/me`, {
    headers: {Authorization: `${token.token_type} ${token.access_token}`},
  });
  expect(response.status()).toBe(200);
  return (await response.json() as {id: string}).id;
}

async function dispatchServiceWorkerNotificationClick(page: Page, notificationData: unknown): Promise<{clients: number; message: unknown}> {
  return page.evaluate(async data => {
    const deadline = Date.now() + 10_000;
    let registration: ServiceWorkerRegistration | undefined;
    while (Date.now() < deadline) {
      registration = await navigator.serviceWorker.getRegistration('/');
      if (registration?.active?.state === 'activated') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    // ng serve does not emit Angular's generated worker registration bootstrap.
    // Register the standalone fixture through the browser API when the app has
    // not registered a worker itself, then exercise the real worker client path.
    if (!registration) {
      const fixture = await fetch('/ngsw-worker-e2e.js', {cache: 'no-store'});
      if (!fixture.ok) throw new Error(`E2E worker fixture was not served at /ngsw-worker-e2e.js: HTTP ${fixture.status}`);
      registration = await navigator.serviceWorker.register('/ngsw-worker-e2e.js', {scope: '/'});
    }
    const activationDeadline = Date.now() + 10_000;
    while (registration.active?.state !== 'activated' && Date.now() < activationDeadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const worker = registration?.active;
    if (!worker || worker.state !== 'activated') {
      const registrations = await navigator.serviceWorker.getRegistrations();
      const diagnostics = registrations.map(item => ({scope: item.scope, active: item.active?.state, activeScript: item.active?.scriptURL, installing: item.installing?.state, waiting: item.waiting?.state}));
      throw new Error(`E2E service worker did not activate within 10 seconds: ${JSON.stringify({requestedRegistration: registration && {scope: registration.scope, active: registration.active?.state, activeScript: registration.active?.scriptURL, installing: registration.installing?.state, waiting: registration.waiting?.state}, registrations: diagnostics, controller: navigator.serviceWorker.controller?.scriptURL})}`);
    }
    const channel = new MessageChannel();
    const notificationMessage = new Promise<unknown>((resolve, reject) => {
      const timeout = window.setTimeout(() => reject(new Error('E2E NOTIFICATION_CLICK client message timed out')), 3_000);
      const listener = (event: MessageEvent): void => {
        if (!event.data || event.data.type !== 'NOTIFICATION_CLICK') return;
        navigator.serviceWorker.removeEventListener('message', listener);
        window.clearTimeout(timeout);
        resolve(event.data);
      };
      navigator.serviceWorker.addEventListener('message', listener);
    });
    const acknowledged = new Promise<number>((resolve, reject) => {
      const timeout = window.setTimeout(() => reject(new Error('E2E service worker click acknowledgement timed out')), 3_000);
      channel.port1.onmessage = event => {
        window.clearTimeout(timeout);
        const result = event.data as {type?: string; clients?: number};
        if (result.type !== 'ZWEI_E2E_NOTIFICATION_CLICK_ACK' || typeof result.clients !== 'number') {
          reject(new Error('E2E service worker returned an invalid acknowledgement'));
          return;
        }
        resolve(result.clients);
      };
    });
    worker.postMessage({type: 'ZWEI_E2E_NOTIFICATION_CLICK', notificationData: data}, [channel.port2]);
    const [clients, message] = await Promise.all([acknowledged, notificationMessage]);
    return {clients, message};
  }, notificationData);
}

async function setTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  const isLight = await page.locator('html').evaluate(element => element.classList.contains('light-theme'));
  if (isLight === (theme === 'light')) return;
  await workspaceTheme(page, theme);
  await expect(page.locator('html')).toHaveClass(theme === 'light' ? /light-theme/ : /dark-theme/);
  await expect(page.locator('.cdk-overlay-backdrop-showing')).toHaveCount(0);
}

async function assertTerminalCapture(page: Page, theme: 'light' | 'dark', viewport: {width: number; height: number}): Promise<void> {
  expect(await page.evaluate(() => ({width: window.innerWidth, height: window.innerHeight}))).toEqual(viewport);
  await expect(page.locator('.group-call-terminal')).toHaveCSS('background-color', theme === 'light' ? 'rgb(232, 241, 251)' : 'rgb(32, 44, 59)');
}

async function assertGroupSettingsOverlay(page: Page, testInfo: import('@playwright/test').TestInfo, theme: 'light' | 'dark', viewport: {width: number; height: number}): Promise<void> {
  const manager = page.locator('.chat-panel > .group-manager');
  const panel = manager.locator('.group-settings-panel');
  await expect(manager).toBeVisible();
  await expect(panel).toBeVisible();
  await expect(manager.getByRole('textbox', {name: 'Name', exact: true})).toBeEnabled();
  await expect(manager.getByRole('button', {name: 'Add person', exact: true})).toBeEnabled();
  await expect(manager.getByRole('button', {name: 'Save name'})).toBeVisible();
  // Acceptance matrix: top/end scroll positions in both themes at 1440x900 and 390x844.
  // The matrix is also exercised at the existing wider and tablet widths below.
  const assertSettingsBodyClearOfHeading = async (position: 'top' | 'end'): Promise<void> => {
    const geometry = await panel.evaluate((element, requestedPosition) => {
      const settings = element as HTMLElement;
      const card = settings.closest<HTMLElement>('.group-manager');
      const fixedHeading = card?.querySelector<HTMLElement>('.group-manager-heading');
      const description = settings.querySelector<HTMLElement>('#group-members-settings');
      if (!card || !fixedHeading || !description) throw new Error('Group settings or Members heading was not rendered');
      settings.scrollTop = requestedPosition === 'top' ? 0 : settings.scrollHeight;
      const headingRect = fixedHeading.getBoundingClientRect();
      const panelRect = settings.getBoundingClientRect();
      const descriptionRect = description.getBoundingClientRect();
      const visibleDescriptionTop = Math.max(descriptionRect.top, panelRect.top);
      const visibleDescriptionBottom = Math.min(descriptionRect.bottom, panelRect.bottom);
      const descriptionVisible = visibleDescriptionBottom > visibleDescriptionTop;
      const overlapsHeading = descriptionVisible
        && visibleDescriptionTop < headingRect.bottom
        && visibleDescriptionBottom > headingRect.top;
      const style = getComputedStyle(settings);
      const headingStyle = getComputedStyle(fixedHeading);
      const descriptionStyle = getComputedStyle(description);
      const managerRect = card.getBoundingClientRect();
      const textWalker = document.createTreeWalker(settings, NodeFilter.SHOW_TEXT);
      const overlappingText: Array<{text: string; top: number; bottom: number}> = [];
      let textNode = textWalker.nextNode();
      while (textNode) {
        if (textNode.textContent?.trim()) {
          const range = document.createRange();
          range.selectNodeContents(textNode);
          for (const textRect of Array.from(range.getClientRects())) {
            const visibleTop = Math.max(textRect.top, panelRect.top);
            const visibleBottom = Math.min(textRect.bottom, panelRect.bottom);
            if (visibleBottom > visibleTop && visibleTop < headingRect.bottom && visibleBottom > headingRect.top) {
              overlappingText.push({text: textNode.textContent.trim(), top: visibleTop, bottom: visibleBottom});
            }
          }
        }
        textNode = textWalker.nextNode();
      }
      return {
        position: requestedPosition,
        scrollTop: settings.scrollTop,
        scrollHeight: settings.scrollHeight,
        clientHeight: settings.clientHeight,
        heading: {top: headingRect.top, bottom: headingRect.bottom},
        panel: {top: panelRect.top, bottom: panelRect.bottom},
        manager: {top: managerRect.top, bottom: managerRect.bottom, scrollHeight: card.scrollHeight, clientHeight: card.clientHeight},
        description: {top: descriptionRect.top, bottom: descriptionRect.bottom},
        styles: {panelOverflowY: style.overflowY, panelMarginTop: style.marginTop, panelClipPath: style.clipPath, headingPosition: headingStyle.position, descriptionLineHeight: descriptionStyle.lineHeight},
        overlapsHeading,
        overlappingText,
        headingGap: panelRect.top - headingRect.bottom,
      };
    }, position);
    if (position === 'top') expect(geometry.scrollTop, JSON.stringify({theme, viewport, geometry})).toBe(0);
    expect(geometry.panel.top, JSON.stringify({theme, viewport, geometry})).toBeGreaterThanOrEqual(geometry.heading.bottom + 7);
    expect(geometry.headingGap, JSON.stringify({theme, viewport, geometry})).toBeGreaterThanOrEqual(7);
    expect(geometry.styles.panelMarginTop, JSON.stringify({theme, viewport, geometry})).toBe('8px');
    expect(geometry.styles.panelClipPath, JSON.stringify({theme, viewport, geometry})).toBe('none');
    expect(geometry.manager.scrollHeight, JSON.stringify({theme, viewport, geometry})).toBeLessThanOrEqual(geometry.manager.clientHeight + 1);
    expect(geometry.overlapsHeading, JSON.stringify({theme, viewport, geometry})).toBeFalsy();
    expect(geometry.overlappingText, JSON.stringify({theme, viewport, geometry})).toEqual([]);
    if (position === 'end' && geometry.scrollHeight > geometry.clientHeight) {
      expect(geometry.scrollTop + geometry.clientHeight, JSON.stringify({theme, viewport, geometry})).toBeGreaterThanOrEqual(geometry.scrollHeight - 1);
    }
  };
  await page.mouse.move(0, 0);
  const top = await page.evaluate(expectedTheme => {
    const managerElement = document.querySelector<HTMLElement>('.chat-panel > .group-manager');
    const trigger = document.querySelector<HTMLElement>('.group-manage-trigger');
    const panelElement = managerElement?.querySelector<HTMLElement>('.group-settings-panel');
    const composer = document.querySelector<HTMLElement>('.composer');
    const heading = managerElement?.querySelector<HTMLElement>('.group-settings-section h3');
    const label = managerElement?.querySelector<HTMLElement>('.group-settings-section label');
    const member = managerElement?.querySelector<HTMLElement>('.group-members li');
    const firstActionMember = managerElement?.querySelector<HTMLElement>('.group-members li .member-actions')?.closest<HTMLElement>('li');
    const adminActionMember = Array.from(managerElement?.querySelectorAll<HTMLElement>('.group-members > li') ?? []).find(row => row.querySelector('.member-identity small')?.textContent?.trim() === 'admin' && row.querySelectorAll('.member-actions button').length === 3);
    const ownerMember = Array.from(managerElement?.querySelectorAll<HTMLElement>('.group-members > li') ?? []).find(row => row.querySelector('.member-identity small')?.textContent?.trim() === 'owner');
    const memberList = managerElement?.querySelector<HTMLElement>('.group-members');
    const memberName = member?.querySelector<HTMLElement>('strong');
    if (!managerElement || !trigger || !panelElement || !composer || !heading || !label || !member || !firstActionMember || !adminActionMember || !ownerMember || !memberList || !memberName) throw new Error('Group settings overlay, owner row, or three-action admin row was not fully rendered');
    panelElement.scrollTop = 0;
    memberList.scrollTop = 0;
    const managerRect = managerElement.getBoundingClientRect();
    const panelRect = panelElement.getBoundingClientRect();
    const memberListRect = memberList.getBoundingClientRect();
    const firstMemberRect = member.getBoundingClientRect();
    const firstActionMemberRect = firstActionMember.getBoundingClientRect();
    const firstActionRects = Array.from(firstActionMember.querySelectorAll<HTMLElement>('.member-actions button')).map(button => button.getBoundingClientRect());
    const adminActionMemberRect = adminActionMember.getBoundingClientRect();
    const adminActionRects = Array.from(adminActionMember.querySelectorAll<HTMLElement>('.member-actions button')).map(button => button.getBoundingClientRect());
    const ownerMemberRect = ownerMember.getBoundingClientRect();
    const ownerIdentityRect = ownerMember.querySelector<HTMLElement>('.member-identity')?.getBoundingClientRect();
    const listItems = Array.from(memberList.querySelectorAll<HTMLElement>(':scope > li'));
    const adjacentActionPair = listItems.slice(0, -1).map((row, index) => [row, listItems[index + 1]] as const)
      .find(([row, next]) => row.querySelector('.member-action-button') !== null && next.querySelector('.member-action-button') !== null);
    const actionRowPitch = adjacentActionPair
      ? adjacentActionPair[1].getBoundingClientRect().top - adjacentActionPair[0].getBoundingClientRect().top
      : undefined;
    const composerRect = composer.getBoundingClientRect();
    const luminance = (value: string) => {
      const channels = value.match(/[\d.]+/g)?.slice(0, 3).map(Number);
      if (!channels || channels.length !== 3) throw new Error(`Unexpected computed color: ${value}`);
      return channels.map(channel => channel / 255).map(channel => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4).reduce((sum, channel, index) => sum + channel * [.2126, .7152, .0722][index], 0);
    };
    const memberSecondary = Array.from(managerElement.querySelectorAll<HTMLElement>('.group-members li small')).map(text => {
      const foreground = getComputedStyle(text).color;
      const background = getComputedStyle(panelElement).backgroundColor;
      const foregroundLuminance = luminance(foreground);
      const backgroundLuminance = luminance(background);
      return {text: text.textContent?.trim(), foreground, background, contrast: (Math.max(foregroundLuminance, backgroundLuminance) + .05) / (Math.min(foregroundLuminance, backgroundLuminance) + .05)};
    });
    return {
      theme: expectedTheme,
      viewportHeight: window.innerHeight,
      document: {scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth},
      manager: {top: managerRect.top, bottom: managerRect.bottom, scrollHeight: managerElement.scrollHeight, clientHeight: managerElement.clientHeight, background: getComputedStyle(managerElement).backgroundColor, color: getComputedStyle(managerElement).color},
      panel: {top: panelRect.top, bottom: panelRect.bottom, scrollTop: panelElement.scrollTop, scrollHeight: panelElement.scrollHeight, clientHeight: panelElement.clientHeight},
      firstMember: {top: firstMemberRect.top, bottom: firstMemberRect.bottom, listTop: memberListRect.top, listBottom: memberListRect.bottom, scrollTop: memberList.scrollTop},
      firstActionMember: {top: firstActionMemberRect.top, bottom: firstActionMemberRect.bottom, actions: firstActionRects.map(rect => ({top: rect.top, bottom: rect.bottom}))},
      adminActionMember: {name: adminActionMember.querySelector('.member-identity strong')?.textContent?.trim(), role: adminActionMember.querySelector('.member-identity small')?.textContent?.trim(), top: adminActionMemberRect.top, bottom: adminActionMemberRect.bottom, height: adminActionMemberRect.height, actionRowPitch, actions: adminActionRects.map(rect => ({width: rect.width, height: rect.height}))},
      memberRowGaps: listItems.slice(0, -1).map((row, index) => listItems[index + 1].getBoundingClientRect().top - row.getBoundingClientRect().bottom),
      ownerMember: {name: ownerMember.querySelector('.member-identity strong')?.textContent?.trim(), role: ownerMember.querySelector('.member-identity small')?.textContent?.trim(), height: ownerMemberRect.height, identityHeight: ownerIdentityRect?.height, actionCount: ownerMember.querySelectorAll('.member-actions button').length},
      memberSecondary,
      composerHidden: getComputedStyle(composer).visibility === 'hidden' && !!composer.closest('[inert]'),
      composerWidth: composerRect.width,
      heading: getComputedStyle(heading).color,
      label: getComputedStyle(label).color,
       member: {background: getComputedStyle(member).backgroundColor, color: getComputedStyle(memberName).color},
       trigger: {background: getComputedStyle(trigger).backgroundColor, color: getComputedStyle(trigger).color},
    };
  }, theme);
  expect(top.document.scrollWidth).toBeLessThanOrEqual(top.document.clientWidth + 1);
  expect(top.manager.bottom).toBeLessThanOrEqual(top.viewportHeight + 1);
  expect(top.composerHidden).toBe(true);
  expect(top.composerWidth).toBeGreaterThan(0);
  expect(top.panel.top).toBeGreaterThanOrEqual(top.manager.top - 1);
  expect(top.panel.bottom).toBeLessThanOrEqual(top.manager.bottom + 1);
  expect(top.manager.scrollHeight).toBeLessThanOrEqual(top.manager.clientHeight + 1);
  expect(top.firstMember.scrollTop).toBe(0);
  expect(top.firstMember.top).toBeGreaterThanOrEqual(top.firstMember.listTop - 1);
  expect(top.firstMember.bottom).toBeLessThanOrEqual(top.firstMember.listBottom + 1);
  expect(top.firstMember.bottom).toBeLessThanOrEqual(top.panel.bottom + 1);
  expect(top.firstActionMember.bottom, JSON.stringify({theme, viewport, firstActionMember: top.firstActionMember, panel: top.panel})).toBeLessThanOrEqual(top.panel.bottom + 1);
  expect(top.firstActionMember.actions.every(action => action.top >= top.panel.top && action.bottom <= top.panel.bottom + 1), JSON.stringify({theme, viewport, top})).toBeTruthy();
  expect(top.ownerMember.role).toBe('owner');
  expect(top.memberRowGaps.length).toBeGreaterThan(0);
  expect(Math.max(...top.memberRowGaps) - Math.min(...top.memberRowGaps), `${theme}/${viewport.width}px member-card gaps must be uniform: ${JSON.stringify(top.memberRowGaps)}`).toBeLessThanOrEqual(1);
  const expectedMemberGap = viewport.width <= 760 ? 18 : 14.5;
  for (const gap of top.memberRowGaps) expect(Math.abs(gap - expectedMemberGap), `${theme}/${viewport.width}px rendered member-card gap: ${JSON.stringify(top.memberRowGaps)}`).toBeLessThanOrEqual(1);
  expect(top.ownerMember.actionCount).toBe(0);
  expect(top.ownerMember.height).toBeLessThanOrEqual(70);
  expect(top.ownerMember.identityHeight).toBeLessThanOrEqual(top.ownerMember.height);
  expect(top.memberSecondary.length).toBeGreaterThan(0);
  for (const secondary of top.memberSecondary) expect(secondary.contrast, `${theme} member role contrast ${JSON.stringify(secondary)}`).toBeGreaterThanOrEqual(4.5);
  if (theme === 'light') {
    expect(top.manager.background).toBe('rgb(255, 255, 255)');
    expect(top.manager.color).toBe('rgb(23, 32, 51)');
    expect(top.heading).toBe('rgb(23, 32, 51)');
    expect(top.label).toBe('rgb(23, 32, 51)');
    expect(top.member.background).toBe('rgba(0, 0, 0, 0)');
    expect(top.member.color).toBe('rgb(23, 32, 51)');
    expect(top.trigger.background).toBe('rgb(255, 255, 255)');
    expect(top.trigger.color).toBe('rgb(22, 58, 44)');
  } else {
    expect(top.manager.background).toBe('rgb(32, 44, 42)');
    expect(top.heading).toBe('rgb(241, 245, 249)');
    expect(top.label).toBe('rgb(237, 242, 250)');
    expect(top.member.background).toBe('rgba(0, 0, 0, 0)');
  }
  await assertSettingsBodyClearOfHeading('top');
  await page.mouse.move(0, 0);
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
  await expect(page.locator(visibleTooltipSurfaceSelector), `${theme} ${viewport.width}px settings top has no detached action tooltip`).toHaveCount(0);
  await page.screenshot({path: testInfo.outputPath(`group-settings-${theme}-${viewport.width}-top.png`), fullPage: false, timeout: 15_000});

  const inspectMemberEdge = async (edge: 'top' | 'end') => panel.evaluate(async (element, requestedEdge) => {
    const settings = element as HTMLElement;
    const members = settings.querySelector<HTMLElement>('.group-members');
    const listItems = Array.from(members?.querySelectorAll<HTMLElement>(':scope > li') ?? []);
    const target = requestedEdge === 'top' ? listItems[0] : listItems[listItems.length - 1];
    const actionRow = requestedEdge === 'top'
      ? listItems.find(row => row.querySelector('.member-actions button'))
      : [...listItems].reverse().find(row => row.querySelector('.member-actions button'));
    const manager = settings.closest<HTMLElement>('.group-manager');
    const heading = manager?.querySelector<HTMLElement>('.group-manager-heading');
    const access = settings.querySelector<HTMLElement>('.group-danger-zone');
    if (!members || !target || !manager || !heading || !access) throw new Error('Member scroller, edge row, heading, or Group access was not rendered');
    settings.scrollTop = 0;
    if (requestedEdge === 'top') {
      members.scrollTop = 0;
    } else {
      const lastRow = listItems[listItems.length - 1];
      if (!lastRow) throw new Error('Last member row was not rendered');
      const listRect = members.getBoundingClientRect();
      const lastRowRect = lastRow.getBoundingClientRect();
      members.scrollTop += lastRowRect.bottom - listRect.bottom;
    }
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const listRect = members.getBoundingClientRect();
    const rowRect = target.getBoundingClientRect();
    const managerRect = manager.getBoundingClientRect();
    const settingsRect = settings.getBoundingClientRect();
    const headingRect = heading.getBoundingClientRect();
    const accessRect = access.getBoundingClientRect();
    const actionRowRect = actionRow?.getBoundingClientRect();
    const actionStyle = actionRow?.querySelector<HTMLElement>('.member-actions');
    const fullyInsideList = (rect: {top: number; bottom: number; left: number; right: number}) => rect.top >= listRect.top - 1 && rect.bottom <= listRect.bottom + 1 && rect.left >= listRect.left - 1 && rect.right <= listRect.right + 1;
    const targetActions = Array.from(target.querySelectorAll<HTMLElement>('.member-actions button')).map(button => {
      const rect = button.getBoundingClientRect();
      return {label: button.getAttribute('aria-label'), top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, fullyVisible: fullyInsideList(rect) && rect.top >= 0 && rect.bottom <= window.innerHeight};
    });
    const actions = Array.from(actionRow?.querySelectorAll<HTMLElement>('.member-actions button') ?? []).map(button => {
      const rect = button.getBoundingClientRect();
      const style = getComputedStyle(button);
      return {label: button.getAttribute('aria-label'), width: rect.width, height: rect.height, top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, visible: rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden', inViewport: rect.top >= 0 && rect.bottom <= window.innerHeight, containedInRow: !!actionRowRect && rect.top >= actionRowRect.top - 1 && rect.bottom <= actionRowRect.bottom + 1 && rect.left >= actionRowRect.left - 1 && rect.right <= actionRowRect.right + 1, clearOfHeading: rect.top >= headingRect.bottom + 7, clearOfAccess: rect.bottom <= accessRect.top + 1};
    });
    const visibleRows = listItems.filter(row => {
      const rect = row.getBoundingClientRect();
      return rect.bottom > listRect.top && rect.top < listRect.bottom;
    }).map(row => {
      const rect = row.getBoundingClientRect();
      const text = Array.from(row.querySelectorAll<HTMLElement>('.member-identity strong, .member-identity small')).map(element => {
        const textRect = element.getBoundingClientRect();
        return {value: element.textContent?.trim(), top: textRect.top, bottom: textRect.bottom, left: textRect.left, right: textRect.right, fullyVisible: fullyInsideList(textRect) && textRect.top >= 0 && textRect.bottom <= window.innerHeight};
      });
      const rowActions = Array.from(row.querySelectorAll<HTMLElement>('.member-actions button')).map(button => {
        const actionRect = button.getBoundingClientRect();
        return {name: button.getAttribute('aria-label'), width: actionRect.width, height: actionRect.height, top: actionRect.top, bottom: actionRect.bottom, left: actionRect.left, right: actionRect.right, fullyVisible: fullyInsideList(actionRect) && actionRect.top >= 0 && actionRect.bottom <= window.innerHeight};
      });
      const style = getComputedStyle(row);
      return {name: row.querySelector('.member-identity')?.textContent?.trim(), role: row.querySelector('.member-identity small')?.textContent?.trim(), top: rect.top, bottom: rect.bottom, fullyVisible: fullyInsideList(rect) && rect.top >= 0 && rect.bottom <= window.innerHeight, surface: style.backgroundColor, color: style.color, border: style.borderColor, borderTopColor: style.borderTopColor, borderStyle: style.borderStyle, radius: style.borderRadius, text, actions: rowActions};
    });
    return {
      edge: requestedEdge,
      memberScroller: {scrollTop: members.scrollTop, scrollHeight: members.scrollHeight, clientHeight: members.clientHeight, scrollWidth: members.scrollWidth, clientWidth: members.clientWidth, paddingBottom: Number.parseFloat(getComputedStyle(members).paddingBottom), overflowY: getComputedStyle(members).overflowY, top: listRect.top, bottom: listRect.bottom, left: listRect.left, right: listRect.right},
      panel: {scrollTop: settings.scrollTop, scrollHeight: settings.scrollHeight, clientHeight: settings.clientHeight, scrollWidth: settings.scrollWidth, clientWidth: settings.clientWidth, top: settingsRect.top, bottom: settingsRect.bottom, left: settingsRect.left, right: settingsRect.right, surface: getComputedStyle(settings).backgroundColor},
      manager: {top: managerRect.top, bottom: managerRect.bottom, left: managerRect.left, right: managerRect.right, scrollWidth: manager.scrollWidth, clientWidth: manager.clientWidth, scrollHeight: manager.scrollHeight, clientHeight: manager.clientHeight},
      list: {top: listRect.top, bottom: listRect.bottom, left: listRect.left, right: listRect.right},
      row: {name: target.textContent?.trim(), top: rowRect.top, bottom: rowRect.bottom, left: rowRect.left, right: rowRect.right, inViewport: rowRect.top >= 0 && rowRect.bottom <= window.innerHeight, contained: fullyInsideList(rowRect), actions: targetActions},
      actionRow: actionRowRect ? {name: actionRow?.textContent?.trim(), top: actionRowRect.top, bottom: actionRowRect.bottom, height: actionRowRect.height, display: actionRow ? getComputedStyle(actionRow).display : undefined, direction: actionRow ? getComputedStyle(actionRow).flexDirection : undefined, cssHeight: actionRow ? getComputedStyle(actionRow).height : undefined, overflow: actionRow ? getComputedStyle(actionRow).overflow : undefined, actionsTop: actionStyle?.getBoundingClientRect().top, actionsBottom: actionStyle?.getBoundingClientRect().bottom, actionsHeight: actionStyle?.getBoundingClientRect().height, actionsPosition: actionStyle ? getComputedStyle(actionStyle).position : undefined, inViewport: actionRowRect.top >= 0 && actionRowRect.bottom <= window.innerHeight, contained: fullyInsideList(actionRowRect)} : undefined,
      heading: {top: headingRect.top, bottom: headingRect.bottom, left: headingRect.left, right: headingRect.right},
      access: {top: accessRect.top, bottom: accessRect.bottom},
      actions,
      visibleRows,
      actionsContained: actions.length > 0 && actions.every(action => action.visible && action.containedInRow && action.clearOfHeading && action.clearOfAccess && fullyInsideList(action)),
    };
  }, edge);
  const memberTop = await inspectMemberEdge('top');
   expect(memberTop.memberScroller.overflowY).toBe('auto');
  expect(memberTop.memberScroller.scrollHeight, JSON.stringify({theme, viewport, memberScroller: memberTop.memberScroller})).toBeGreaterThan(memberTop.memberScroller.clientHeight);
  expect(memberTop.memberScroller.scrollTop).toBe(0);
  expect(memberTop.panel.scrollTop).toBe(0);
  expect(memberTop.panel.scrollHeight, 'Only the roster should scroll').toBeLessThanOrEqual(memberTop.panel.clientHeight + 1);
  expect(await panel.evaluate(settings => {
    const roster = settings.querySelector('.group-members')!.getBoundingClientRect();
    return Array.from(settings.children).filter(el => !el.contains(settings.querySelector('.group-members')))
      .every(el => el.getBoundingClientRect().top >= roster.bottom - 1);
  }), 'Roster does not overlap picture, name or access controls').toBe(true);
  expect(memberTop.heading.top, JSON.stringify({theme, viewport, memberTop})).toBeGreaterThanOrEqual(memberTop.manager.top - 1);
  expect(memberTop.heading.bottom, JSON.stringify({theme, viewport, memberTop})).toBeLessThanOrEqual(memberTop.manager.bottom + 1);
  expect(memberTop.list.top, JSON.stringify({theme, viewport, memberTop})).toBeGreaterThanOrEqual(memberTop.panel.top - 1);
  expect(memberTop.list.bottom, JSON.stringify({theme, viewport, memberTop})).toBeLessThanOrEqual(memberTop.panel.bottom + 1);
  expect(memberTop.manager.top).toBeGreaterThanOrEqual(0);
  expect(memberTop.manager.bottom).toBeLessThanOrEqual(viewport.height + 1);
  expect(memberTop.memberScroller.scrollWidth).toBeLessThanOrEqual(memberTop.memberScroller.clientWidth + 1);
  expect(memberTop.panel.scrollWidth).toBeLessThanOrEqual(memberTop.panel.clientWidth + 1);
  expect(memberTop.manager.scrollWidth).toBeLessThanOrEqual(memberTop.manager.clientWidth + 1);
  expect(memberTop.row.contained, JSON.stringify({theme, viewport, memberTop})).toBeTruthy();
  expect(memberTop.row.inViewport, JSON.stringify({theme, viewport, memberTop})).toBeTruthy();
  expect(memberTop.row.name).toBeTruthy();
  expect(memberTop.row.top, JSON.stringify({theme, viewport, memberTop})).toBeGreaterThanOrEqual(memberTop.heading.bottom + 7);
  expect(memberTop.row.bottom, JSON.stringify({theme, viewport, memberTop})).toBeLessThanOrEqual(memberTop.access.top + 1);
  expect(memberTop.actionRow?.contained, JSON.stringify({theme, viewport, memberTop})).toBeTruthy();
  expect(memberTop.actionRow?.inViewport, JSON.stringify({theme, viewport, memberTop})).toBeTruthy();
  expect(memberTop.actionRow?.top, JSON.stringify({theme, viewport, memberTop})).toBeGreaterThanOrEqual(memberTop.heading.bottom + 7);
  expect(memberTop.actionRow?.bottom, JSON.stringify({theme, viewport, memberTop})).toBeLessThanOrEqual(memberTop.access.top + 1);
  expect(memberTop.actions.every(action => action.inViewport), JSON.stringify({theme, viewport, memberTop})).toBeTruthy();
  expect(memberTop.actions.every(action => action.width >= 44 && action.height >= 44 && !!action.label?.trim()), JSON.stringify({theme, viewport, memberTop})).toBeTruthy();
  expect(memberTop.actionsContained, JSON.stringify({theme, viewport, memberTop})).toBeTruthy();
  expect(memberTop.visibleRows.length).toBeGreaterThan(0);
  expect(memberTop.visibleRows[0]?.name, JSON.stringify({theme, viewport, memberTop})).toBe(memberTop.row.name);
  expect(memberTop.visibleRows[0]?.fullyVisible && memberTop.visibleRows[0]?.actions.every(action => action.fullyVisible), JSON.stringify({theme, viewport, memberTop})).toBeTruthy();
  expect(memberTop.memberScroller.scrollWidth).toBeLessThanOrEqual(memberTop.memberScroller.clientWidth + 1);
  if (theme === 'light' && viewport.width === 1440) {
    const measured = top.adminActionMember;
    expect(measured.role).toBe('admin');
    expect(measured.actions).toHaveLength(3);
    expect(measured.height).toBeLessThanOrEqual(91.2);
    expect(measured.height).toBeLessThanOrEqual(114 * 0.8);
    expect(measured.actionRowPitch).toBeLessThanOrEqual(91.2);
    const buttonWidths = measured.actions.map(action => action.width);
    const combinedButtonWidth = buttonWidths.reduce((sum, width) => sum + width, 0);
    expect(buttonWidths.every(width => width >= 44)).toBeTruthy();
    expect(combinedButtonWidth).toBeLessThanOrEqual(187.2);
    expect(combinedButtonWidth).toBeLessThanOrEqual(267.42 * 0.7);
    console.log(`GROUP_MEMBER_ACTION_COMPACTNESS ${JSON.stringify({theme, viewport, rowHeight: measured.height, baselineRowHeight: 114, rowHeightReduction: 1 - measured.height / 114, buttonWidths, combinedButtonWidth, baselineCombinedButtonWidth: 267.42, combinedWidthReduction: 1 - combinedButtonWidth / 267.42})}`);

  }
  const adminActionRow = page.locator('.group-members > li').filter({has: page.locator('.member-identity small').getByText('admin', {exact: true})});
  const actionButtons = [
    {id: 'make-member', label: 'Make member', ariaLabel: 'Make Member 1 a member', button: adminActionRow.getByRole('button', {name: 'Make Member 1 a member', exact: true})},
    {id: 'transfer-owner', label: 'Transfer owner', ariaLabel: 'Transfer ownership to Member 1', button: adminActionRow.getByRole('button', {name: 'Transfer ownership to Member 1', exact: true})},
    {id: 'remove-member', label: 'Remove', ariaLabel: 'Remove Member 1', button: adminActionRow.getByRole('button', {name: 'Remove Member 1', exact: true})},
  ];
  const assertTooltipGeometry = async (action: typeof actionButtons[number]): Promise<void> => {
    const tooltip = page.locator(activeTooltipSelector).filter({hasText: action.label}).last();
    await expect(tooltip, `${theme} ${viewport.width}px tooltip: ${action.label}`).toBeVisible();
    await expect(page.locator(activeTooltipSelector), `${theme} ${viewport.width}px must render only the active action tooltip`).toHaveCount(1);
    await page.evaluate(() => new Promise<void>(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    const contrast = await waitForReadableTooltip(tooltip);
    expect(contrast.ratio, `${theme} ${viewport.width}px ${action.label} rendered contrast: ${JSON.stringify(contrast)}`).toBeGreaterThanOrEqual(4.5);
    expect(contrast.opacity, `${theme} ${viewport.width}px ${action.label} tooltip should finish its show transition: ${JSON.stringify(contrast)}`).toBeGreaterThanOrEqual(.95);
    await expect(page.locator(activeTooltipSelector), `${theme} ${viewport.width}px should show only the focused or hovered action tooltip`).toHaveCount(1);
    const {tooltipRect, managerRect, tooltipClasses, panelClasses, tooltipStyle} = await page.evaluate(label => {
      const toRect = (element: Element | null) => {
        const rect = element?.getBoundingClientRect();
        return rect ? {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height} : undefined;
      };
      const tooltipElements = Array.from(document.querySelectorAll<HTMLElement>('.mat-mdc-tooltip-panel .mat-mdc-tooltip-show .mat-mdc-tooltip-surface'))
        .filter(element => element.textContent?.trim() === label);
      const surface = tooltipElements[tooltipElements.length - 1];
      const panel = surface?.closest<HTMLElement>('.mat-mdc-tooltip-panel');
      const tooltip = surface?.closest<HTMLElement>('.mat-mdc-tooltip');
      return {
        tooltipRect: toRect(surface ?? null),
        tooltipClasses: tooltip?.className,
        panelClasses: panel?.className,
        tooltipStyle: surface ? {minHeight: getComputedStyle(surface).minHeight, padding: getComputedStyle(surface).padding, fontSize: getComputedStyle(surface).fontSize, lineHeight: getComputedStyle(surface).lineHeight} : undefined,
        managerRect: toRect(document.querySelector('.chat-panel > .group-manager')),
      };
    }, action.label);
    if (!tooltipRect || !managerRect) throw new Error(`Tooltip or group settings geometry was unavailable for ${action.label}: ${JSON.stringify({tooltipRect, managerRect})}`);
    expect(tooltipRect.width, JSON.stringify({theme, viewport, action: action.id, tooltipRect})).toBeGreaterThan(0);
    expect(tooltipRect.height, JSON.stringify({theme, viewport, action: action.id, tooltipRect})).toBeGreaterThan(0);
    expect(`${tooltipClasses} ${panelClasses}`).toContain('group-member-action-tooltip');
    const interceptsPointer = await tooltip.evaluate(surface => {
      const rect = surface.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return !!hit?.closest('.mat-mdc-tooltip-panel');
    });
    expect(interceptsPointer, `${theme}/${viewport.width} ${action.label} tooltip must not intercept pointer movement`).toBe(false);
    expect(tooltipStyle?.fontSize, `${theme} ${viewport.width}px member action tooltip font`).toBe('10px');
    expect(tooltipRect.height, `${theme} ${viewport.width}px compact member action tooltip height: ${JSON.stringify({tooltipClasses, panelClasses, tooltipStyle})}`).toBeLessThanOrEqual(18);
    const tip = {left: tooltipRect.left, right: tooltipRect.right, top: tooltipRect.top, bottom: tooltipRect.bottom};
    expect(tip.left, JSON.stringify({theme, viewport, action: action.id, tip, managerRect})).toBeGreaterThanOrEqual(managerRect.left - 1);
    expect(tip.right, JSON.stringify({theme, viewport, action: action.id, tip, managerRect})).toBeLessThanOrEqual(managerRect.right + 1);
    expect(tip.top, JSON.stringify({theme, viewport, action: action.id, tip})).toBeGreaterThanOrEqual(0);
    expect(tip.bottom, JSON.stringify({theme, viewport, action: action.id, tip})).toBeLessThanOrEqual(viewport.height);
    const collisions = await manager.evaluate((element, tooltipRect) => {
      const intersects = (rect: DOMRect) => rect.left < tooltipRect.right && rect.right > tooltipRect.left && rect.top < tooltipRect.bottom && rect.bottom > tooltipRect.top;
      const controls = Array.from(element.querySelectorAll<HTMLElement>('button, input, select, textarea, [role="button"], [role="option"]'))
        .map(control => {
          const rect = control.getBoundingClientRect();
          return {label: control.getAttribute('aria-label') || control.getAttribute('name') || control.innerText.trim(), rect: {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom}};
        }).filter(control => intersects(new DOMRect(control.rect.left, control.rect.top, control.rect.right - control.rect.left, control.rect.bottom - control.rect.top)));
      const rows = Array.from(element.querySelectorAll<HTMLElement>('.group-members > li'))
        .map(row => {
          const rect = row.getBoundingClientRect();
          const visibleText = Array.from(row.querySelectorAll<HTMLElement>('.member-identity strong, .member-identity small'))
            .map(text => {
              const textRect = text.getBoundingClientRect();
              return {text: text.textContent?.trim(), rect: {left: textRect.left, right: textRect.right, top: textRect.top, bottom: textRect.bottom}};
            }).filter(text => intersects(new DOMRect(text.rect.left, text.rect.top, text.rect.right - text.rect.left, text.rect.bottom - text.rect.top)));
          return {label: row.querySelector('.member-identity')?.textContent?.trim(), surfaceRect: {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom}, visibleText};
        });
      return {controls, rows, textCollisions: rows.flatMap(row => row.visibleText.map(text => ({row: row.label, text: text.text, rect: text.rect})))};
    }, tip);
    expect(collisions.controls, `${theme} ${viewport.width}px ${action.label} overlaps a group control: ${JSON.stringify({tooltip: tip, collisions})}`).toEqual([]);
    expect(collisions.textCollisions, `${theme} ${viewport.width}px ${action.label} obscures member text: ${JSON.stringify({tooltip: tip, collisions})}`).toEqual([]);
  };
  const memberScroller = manager.locator('.group-members');
  // Focus may scroll both nested surfaces over multiple frames. Two frames are
  // not enough for smooth scrolling or its final tooltip-dismiss event.
  const waitForFocusScroll = async (before?: number[]): Promise<boolean> => panel.evaluate((settings, initial) => new Promise<boolean>((resolve, reject) => {
    const members = settings.querySelector<HTMLElement>('.group-members');
    if (!members) { reject(new Error('Missing member scroller')); return; }
    let previous = initial ?? [settings.scrollTop, members.scrollTop];
    let moved = false;
    let stableFrames = 0;
    const deadline = performance.now() + 3_000;
    const sample = (): void => {
      const current = [settings.scrollTop, members.scrollTop];
      if (current.some((value, index) => Math.abs(value - previous[index]) > 0.1)) {
        moved = true;
        stableFrames = 0;
      } else stableFrames++;
      previous = current;
      if (stableFrames >= 6) resolve(moved);
      else if (performance.now() >= deadline) reject(new Error(`Nested focus scrolling did not settle: ${current}`));
      else requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }), before);
  const cycleKeyboardFocus = async (button: typeof actionButtons[number]['button']): Promise<void> => {
    // The control before the first action is outside the nested member list.
    // Cycling through it scrolls the settings panel on narrow screens, which
    // correctly dismisses the tooltip even on the return Tab. Keep the
    // keyboard transition within the fully visible action row instead.
    const first = button === actionButtons[0].button;
    const away = first ? 'Tab' : 'Shift+Tab';
    const back = first ? 'Shift+Tab' : 'Tab';
    await page.keyboard.press(away);
    if (first) await expect(actionButtons[1].button).toBeFocused();
    await waitForFocusScroll();
    // Chromium can finish scrolling synchronously inside the Tab press.
    const before = await panel.evaluate(settings => [settings.scrollTop, settings.querySelector('.group-members')!.scrollTop]);
    await page.keyboard.press(back);
    const targetScrolled = await waitForFocusScroll(before);
    await expect(button).toBeFocused();
    // Scrolling dismisses the tooltip even though focus remains. Once the
    // target is settled, a fresh keyboard focus transition reopens it.
    if (targetScrolled) {
      await page.keyboard.press(away);
      await waitForFocusScroll();
      await page.keyboard.press(back);
      await waitForFocusScroll();
      await expect(button).toBeFocused();
    }
  };
  const focusUsingKeyboard = async (button: typeof actionButtons[number]['button']): Promise<void> => {
    await button.scrollIntoViewIfNeeded();
    await waitForFocusScroll();
    await page.mouse.move(0, 0);
    await button.focus();
    await waitForFocusScroll();
    await cycleKeyboardFocus(button);
  };
  const visibleTooltips = page.locator(visibleTooltipSurfaceSelector);
  const scrollMemberListAwayFromCurrentEdge = async (): Promise<{before: number; targetScrollTop: number; scrollTop: number; scrollHeight: number; clientHeight: number; maxScroll: number; scrollEvents: number}> => memberScroller.evaluate(element => new Promise(resolve => {
    const list = element as HTMLElement;
    const before = list.scrollTop;
    const maxScroll = list.scrollHeight - list.clientHeight;
    const targetScrollTop = before < maxScroll - 1 ? maxScroll : 0;
    let scrollEvents = 0;
    let completed = false;
    const finish = (): void => {
      if (completed) return;
      completed = true;
      list.removeEventListener('scroll', onScroll);
      window.clearTimeout(timeout);
      resolve({before, targetScrollTop, scrollTop: list.scrollTop, scrollHeight: list.scrollHeight, clientHeight: list.clientHeight, maxScroll, scrollEvents});
    };
    const onScroll = (): void => {
      scrollEvents++;
      requestAnimationFrame(() => requestAnimationFrame(finish));
    };
    const timeout = window.setTimeout(finish, 1_000);
    list.addEventListener('scroll', onScroll);
    list.scrollTop = targetScrollTop;
  }));
  for (const action of actionButtons) {
    await expect(action.button).toHaveAttribute('aria-label', action.ariaLabel);
    await action.button.scrollIntoViewIfNeeded();
    await page.mouse.move(1, viewport.height / 2);
    await action.button.hover();
    await assertTooltipGeometry(action);
    await page.screenshot({path: testInfo.outputPath(`group-member-action-tooltip-hover-${action.id}-${theme}-${viewport.width}.png`), fullPage: false});
    await focusUsingKeyboard(action.button);
    await assertTooltipGeometry(action);
    await page.screenshot({path: testInfo.outputPath(`group-member-action-${action.id}-keyboard-focus-${theme}-${viewport.width}.png`), fullPage: false});
    if (action.id === 'transfer-owner' && viewport.width === 1440) {
      const focusStyle = await action.button.evaluate(button => ({outlineStyle: getComputedStyle(button).outlineStyle, outlineWidth: getComputedStyle(button).outlineWidth}));
      expect(focusStyle.outlineStyle).not.toBe('none');
      expect(Number.parseFloat(focusStyle.outlineWidth)).toBeGreaterThanOrEqual(3);
    }
  }
  if (viewport.width === 1440 && theme === 'dark') {
    const resizeTooltip = page.locator(activeTooltipSelector).filter({hasText: 'Remove'}).last();
    await page.mouse.move(1, viewport.height / 2);
    await actionButtons[2].button.hover();
    await expect(resizeTooltip).toBeVisible();
    await page.setViewportSize({width: 390, height: 844});
    await expect(resizeTooltip, 'resizing while a member tooltip is open must dismiss it').not.toBeVisible();
    await expect(page.locator(visibleTooltipSurfaceSelector)).toHaveCount(0);
    await page.setViewportSize(viewport);
    await expect(actionButtons[2].button, 'resizing should retain keyboard focus on the action').toBeFocused();
    await waitForFocusScroll();
    await cycleKeyboardFocus(actionButtons[2].button);
    await expect(actionButtons[2].button, 'keyboard navigation should recover the focused action tooltip without moving the pointer').toBeFocused();
    await assertTooltipGeometry(actionButtons[2]);
    await page.screenshot({path: testInfo.outputPath('group-member-action-remove-keyboard-recovered-after-resize-dark-1440.png'), fullPage: false});
    const focusRecoveryScroll = await scrollMemberListAwayFromCurrentEdge();
    expect(focusRecoveryScroll.targetScrollTop, JSON.stringify(focusRecoveryScroll)).not.toBe(focusRecoveryScroll.before);
    expect(focusRecoveryScroll.scrollEvents, JSON.stringify(focusRecoveryScroll)).toBeGreaterThan(0);
    if (focusRecoveryScroll.targetScrollTop === 0) expect(focusRecoveryScroll.scrollTop).toBe(0);
    else expect(focusRecoveryScroll.scrollTop + focusRecoveryScroll.clientHeight).toBeGreaterThanOrEqual(focusRecoveryScroll.scrollHeight - 1);
    await expect(resizeTooltip, 'keyboard-recovered tooltip must dismiss on a subsequent list scroll').not.toBeVisible();
    await expect(visibleTooltips, 'all tooltip surfaces must finish dismissing after a subsequent list scroll').toHaveCount(0);
    await page.mouse.move(1, viewport.height / 2);
    await expect(resizeTooltip, 'pointer movement outside after scroll must not resurrect the tooltip').not.toBeVisible();
    await actionButtons[2].button.evaluate(button => (button as HTMLButtonElement).blur());
    await expect(visibleTooltips).toHaveCount(0);
    await memberScroller.evaluate(element => { element.scrollTop = 0; });
    await panel.evaluate(element => { element.scrollTop = 0; });
    await page.mouse.move(0, 0);
  }
  const removeTooltip = page.locator(activeTooltipSelector).filter({hasText: 'Remove'}).last();
  await focusUsingKeyboard(actionButtons[2].button);
  await assertTooltipGeometry(actionButtons[2]);
  await page.mouse.move(0, 0);
  await actionButtons[2].button.hover();
  await assertTooltipGeometry(actionButtons[2]);
  for (let recoveryAttempt = 0; recoveryAttempt < 10; recoveryAttempt++) {
    const listScroll = await scrollMemberListAwayFromCurrentEdge();
    const context = `${theme} ${viewport.width}px recovery ${recoveryAttempt + 1}/10`;
    expect(listScroll.targetScrollTop, JSON.stringify({context, listScroll})).not.toBe(listScroll.before);
    expect(listScroll.scrollEvents, JSON.stringify({context, listScroll})).toBeGreaterThan(0);
    if (listScroll.targetScrollTop === 0) expect(listScroll.scrollTop, context).toBe(0);
    else expect(listScroll.scrollTop + listScroll.clientHeight, context).toBeGreaterThanOrEqual(listScroll.scrollHeight - 1);
    await expect(removeTooltip, `${context} tooltip must clear when the member list scrolls`).not.toBeVisible();
    await expect(visibleTooltips, context).toHaveCount(0);
    await page.mouse.move(1, viewport.height / 2);
    await actionButtons[2].button.scrollIntoViewIfNeeded();
    // Let programmatic repositioning finish before keyboard focus. Its captured
    // scroll event must dismiss tooltips, not race the subsequent focus event.
    await waitForFocusScroll();
    await expect(removeTooltip, `${context} repositioning alone must not resurrect the tooltip`).not.toBeVisible();
    await expect(visibleTooltips, `${context} all tooltip surfaces must remain dismissed after repositioning`).toHaveCount(0);
    await expect(actionButtons[2].button, `${context} list scroll should retain keyboard focus`).toBeFocused();
    await cycleKeyboardFocus(actionButtons[2].button);
    await expect(actionButtons[2].button, `${context} keyboard focus should recover without pointer movement`).toBeFocused();
    await assertTooltipGeometry(actionButtons[2]);
    await expect(removeTooltip, `${context} keyboard focus should reopen after list scrolling`).toBeVisible();
    if (recoveryAttempt === 0) {
      await page.screenshot({path: testInfo.outputPath(`group-member-action-remove-keyboard-recovered-after-list-scroll-${theme}-${viewport.width}.png`), fullPage: false});
    }
  }
  const dismissalScroll = await scrollMemberListAwayFromCurrentEdge();
  expect(dismissalScroll.targetScrollTop, JSON.stringify({theme, viewport, dismissalScroll})).not.toBe(dismissalScroll.before);
  expect(dismissalScroll.scrollEvents, JSON.stringify({theme, viewport, dismissalScroll})).toBeGreaterThan(0);
  await expect(removeTooltip, `${theme} ${viewport.width}px a following scroll must dismiss the recovered tooltip`).not.toBeVisible();
  await expect(visibleTooltips, `${theme} ${viewport.width}px all tooltip surfaces must clear after the following scroll`).toHaveCount(0);
  await page.screenshot({path: testInfo.outputPath(`group-settings-${theme}-${viewport.width}-list-end-scrolled-away-no-tooltip.png`), fullPage: false});
  await page.mouse.move(1, viewport.height / 2);
  await expect(removeTooltip, `${theme} ${viewport.width}px pointer movement must not resurrect a dismissed tooltip`).not.toBeVisible();
  await expect(visibleTooltips, `${theme} ${viewport.width}px pointer movement must not leave a residual tooltip surface`).toHaveCount(0);
  await actionButtons[2].button.scrollIntoViewIfNeeded();
  await waitForFocusScroll();
  await expect(removeTooltip, `${theme} ${viewport.width}px repositioning alone must not resurrect the tooltip`).not.toBeVisible();
  await expect(visibleTooltips, `${theme} ${viewport.width}px repositioning alone must not leave a residual tooltip surface`).toHaveCount(0);
  // Let the component's bounded 250 ms post-scroll hide transition settle;
  // recovery still requires an explicit fresh pointer movement below.
  await page.waitForTimeout(275);
  // Re-arm hover with a real, distinct pointer movement after the scroll.
  // Repeating the previous neutral coordinate may be a no-op when scrolling
  // has already moved the pointer away from its original hit target.
  await page.mouse.move(viewport.width / 2, 8);
  await expect(removeTooltip, `${theme} ${viewport.width}px cooldown and neutral pointer movement must not resurrect the tooltip`).not.toBeVisible();
  await actionButtons[2].button.hover();
  await assertTooltipGeometry(actionButtons[2]);
  await expect(removeTooltip).toBeVisible();
  const settingsScroll = await panel.evaluate(element => {
    const settings = element as HTMLElement;
    settings.scrollTop = settings.scrollHeight;
    return {scrollTop: settings.scrollTop, scrollHeight: settings.scrollHeight, clientHeight: settings.clientHeight};
  });
  if (settingsScroll.scrollHeight > settingsScroll.clientHeight + 1) {
    expect(settingsScroll.scrollTop, JSON.stringify({theme, viewport, settingsScroll})).toBeGreaterThan(0);
    await expect(removeTooltip, `${theme} ${viewport.width}px tooltip must clear when settings scroll away from its target`).not.toBeVisible();
    await expect(visibleTooltips).toHaveCount(0);
    await expect(manager.getByRole('heading', {name: 'Group name'})).toBeVisible();
    await expect(manager.getByRole('button', {name: 'Save name'})).toBeVisible();
    await manager.getByRole('button', {name: 'Save name'}).focus();
    await page.screenshot({path: testInfo.outputPath(`group-settings-${theme}-${viewport.width}-name-controls-no-stale-tooltip.png`), fullPage: false});
  } else {
    await expect(removeTooltip).toBeVisible();
  }
  await panel.evaluate(element => { element.scrollTop = 0; });
  await memberScroller.evaluate(element => { element.scrollTop = 0; });

  await page.emulateMedia({reducedMotion: 'reduce'});
  await manager.getByRole('button', {name: 'Add person', exact: true}).focus();
  const reducedMotionStyle = await actionButtons[0].button.evaluate(button => ({animationName: getComputedStyle(button).animationName, transitionDuration: getComputedStyle(button).transitionDuration}));
  expect(reducedMotionStyle.animationName).toBe('none');
  expect(Number.parseFloat(reducedMotionStyle.transitionDuration)).toBeLessThanOrEqual(0.001);
  await page.screenshot({path: testInfo.outputPath(`group-member-actions-reduced-motion-${theme}-${viewport.width}.png`), fullPage: false});
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.screenshot({path: testInfo.outputPath(`group-settings-${theme}-${viewport.width}-members-top.png`), fullPage: false, timeout: 15_000});

  const memberEnd = await inspectMemberEdge('end');
  expect(memberEnd.memberScroller.scrollTop + memberEnd.memberScroller.clientHeight).toBeGreaterThanOrEqual(memberEnd.memberScroller.scrollHeight - memberEnd.memberScroller.paddingBottom - 1);
  expect(memberEnd.panel.scrollTop).toBe(0);
  expect(memberEnd.heading.top, JSON.stringify({theme, viewport, memberEnd})).toBeGreaterThanOrEqual(memberEnd.manager.top - 1);
  expect(memberEnd.heading.bottom, JSON.stringify({theme, viewport, memberEnd})).toBeLessThanOrEqual(memberEnd.manager.bottom + 1);
  expect(memberEnd.list.top, JSON.stringify({theme, viewport, memberEnd})).toBeGreaterThanOrEqual(memberEnd.panel.top - 1);
  expect(memberEnd.list.bottom, JSON.stringify({theme, viewport, memberEnd})).toBeLessThanOrEqual(memberEnd.panel.bottom + 1);
  expect(memberEnd.manager.top).toBeGreaterThanOrEqual(0);
  expect(memberEnd.manager.bottom).toBeLessThanOrEqual(viewport.height + 1);
  expect(memberEnd.memberScroller.scrollWidth).toBeLessThanOrEqual(memberEnd.memberScroller.clientWidth + 1);
  expect(memberEnd.panel.scrollWidth).toBeLessThanOrEqual(memberEnd.panel.clientWidth + 1);
  expect(memberEnd.manager.scrollWidth).toBeLessThanOrEqual(memberEnd.manager.clientWidth + 1);
  expect(memberEnd.row.contained, JSON.stringify({theme, viewport, memberEnd})).toBeTruthy();
  expect(memberEnd.row.inViewport, JSON.stringify({theme, viewport, memberEnd})).toBeTruthy();
  // The final data row can be the owner, which intentionally has no member
  // actions. `memberEnd.actionRow`/`memberEnd.actionsContained` verify the last
  // actionable member row independently while this checks the actual list end.
  expect(memberEnd.row.name).toBeTruthy();
  expect(memberEnd.row.top, JSON.stringify({theme, viewport, memberEnd})).toBeGreaterThanOrEqual(memberEnd.heading.bottom + 7);
  expect(memberEnd.row.bottom, JSON.stringify({theme, viewport, memberEnd})).toBeLessThanOrEqual(memberEnd.access.top + 1);
  expect(memberEnd.actionRow?.contained, JSON.stringify({theme, viewport, memberEnd})).toBeTruthy();
  expect(memberEnd.actionRow?.inViewport, JSON.stringify({theme, viewport, memberEnd})).toBeTruthy();
  expect(memberEnd.actionRow?.top, JSON.stringify({theme, viewport, memberEnd})).toBeGreaterThanOrEqual(memberEnd.heading.bottom + 7);
  expect(memberEnd.actionRow?.bottom, JSON.stringify({theme, viewport, memberEnd})).toBeLessThanOrEqual(memberEnd.access.top + 1);
  expect(memberEnd.actions.length, `${theme} ${viewport.width}px last actionable member row must expose actions`).toBeGreaterThan(0);
  expect(memberEnd.actions.every(action => action.inViewport), JSON.stringify({theme, viewport, memberEnd})).toBeTruthy();
  expect(memberEnd.actionsContained, JSON.stringify({theme, viewport, memberEnd})).toBeTruthy();
  expect(memberEnd.visibleRows.length).toBeGreaterThan(0);
  expect(memberEnd.visibleRows.at(-1)?.name, JSON.stringify({theme, viewport, memberEnd})).toBe(memberEnd.row.name);
  for (const row of memberEnd.visibleRows) {
    expect(row.surface, `${theme} ${viewport.width}px flat member row`).toBe('rgba(0, 0, 0, 0)');
  }
  const lastVisibleMemberRow = memberEnd.visibleRows.at(-1);
  expect(lastVisibleMemberRow?.fullyVisible, `${theme} ${viewport.width}px last member row must be fully visible at the list end: ${JSON.stringify(memberEnd.visibleRows)}`).toBeTruthy();
  if (lastVisibleMemberRow?.role?.toLowerCase() !== 'owner') {
    expect(lastVisibleMemberRow?.actions.length, `${theme} ${viewport.width}px last non-owner member row must expose actions: ${JSON.stringify(lastVisibleMemberRow)}`).toBeGreaterThan(0);
  }
  expect(lastVisibleMemberRow?.actions.every(action => action.fullyVisible), JSON.stringify({theme, viewport, lastVisibleMemberRow})).toBeTruthy();
   expect(memberEnd.memberScroller.scrollWidth).toBeLessThanOrEqual(memberEnd.memberScroller.clientWidth + 1);
  console.log(`GROUP_MEMBER_END_GEOMETRY ${JSON.stringify({theme, viewport, memberScroller: memberEnd.memberScroller, list: memberEnd.list, visibleRows: memberEnd.visibleRows})}`);
  await expect(visibleTooltips).toHaveCount(0);
  await page.screenshot({path: testInfo.outputPath(`group-settings-${theme}-${viewport.width}-members-end-no-tooltip.png`), fullPage: false, timeout: 15_000});
  const lastRemoveButton = manager.locator('.group-members .member-action-button[aria-label^="Remove "]').last();
  await lastRemoveButton.scrollIntoViewIfNeeded();
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
   await page.mouse.move(1, viewport.height / 2);
   await lastRemoveButton.hover();
   await assertTooltipGeometry(actionButtons[2]);
  await page.screenshot({path: testInfo.outputPath(`group-member-action-remove-hover-list-end-${theme}-${viewport.width}.png`), fullPage: false});
  const endSettingsScroll = await panel.evaluate(element => {
    const settings = element as HTMLElement;
    settings.scrollTop = settings.scrollHeight;
    return {scrollTop: settings.scrollTop, scrollHeight: settings.scrollHeight, clientHeight: settings.clientHeight};
  });
  if (endSettingsScroll.scrollHeight > endSettingsScroll.clientHeight + 1) {
    expect(endSettingsScroll.scrollTop, JSON.stringify({theme, viewport, endSettingsScroll})).toBeGreaterThan(0);
    await expect(visibleTooltips).toHaveCount(0);
    await expect(manager.getByRole('heading', {name: 'Group name'})).toBeVisible();
    await expect(manager.getByRole('button', {name: 'Save name'})).toBeVisible();
    await manager.getByRole('button', {name: 'Save name'}).focus();
    await page.screenshot({path: testInfo.outputPath(`group-settings-${theme}-${viewport.width}-list-end-scrolled-away-no-tooltip.png`), fullPage: false});
  }

  const end = await panel.evaluate(element => {
    element.scrollTop = element.scrollHeight;
    const panelRect = element.getBoundingClientRect();
    const danger = element.querySelector<HTMLElement>('.group-danger-zone');
    const dangerRect = danger?.getBoundingClientRect();
    return {scrollTop: element.scrollTop, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight, dangerTop: dangerRect?.top, dangerBottom: dangerRect?.bottom, panelTop: panelRect.top, panelBottom: panelRect.bottom, viewportHeight: window.innerHeight};
  });
  expect(end.scrollHeight, 'Group access stays visible without a second scroll surface').toBeLessThanOrEqual(end.clientHeight + 1);
  expect(end.dangerTop, JSON.stringify(end)).toBeGreaterThanOrEqual(end.panelTop - 1);
  expect(end.dangerBottom).toBeLessThanOrEqual(end.panelBottom + 1);
  expect(end.dangerBottom).toBeLessThanOrEqual(end.viewportHeight + 1);
  if (end.scrollHeight > end.clientHeight) expect(end.scrollTop + end.clientHeight).toBeGreaterThanOrEqual(end.scrollHeight - 1);
  await assertSettingsBodyClearOfHeading('end');
  await page.screenshot({path: testInfo.outputPath(`group-settings-${theme}-${viewport.width}-end.png`), fullPage: false, timeout: 15_000});
}

async function openGroupSettings(page: Page): Promise<void> {
  const settings = page.getByRole('region', {name: 'Group settings'});
  if (!(await settings.isVisible())) await page.getByRole('button', {name: 'Manage group'}).click();
  await expect(settings).toBeVisible();
}

async function assertGroupLayout(page: Page, testInfo: import('@playwright/test').TestInfo, theme: 'light' | 'dark', viewport: {width: number; height: number}): Promise<void> {
  await page.setViewportSize(viewport);
  await setTheme(page, theme);
  if (await page.locator('.group-manager').isVisible()) await page.locator('.group-manager-heading button').click();
  await expect(page.locator('.message-history')).toBeVisible();
  const composer = page.locator('.composer textarea');
  await expect(composer).toBeEnabled({timeout: 10_000});
  await expect(composer).toHaveAttribute('placeholder', 'Write a message…');
  const headerControlGeometry = await page.evaluate(() => {
    const describe = (selector: string) => {
      const button = document.querySelector<HTMLElement>(selector);
      if (!button) return undefined;
      const rect = button.getBoundingClientRect();
      const style = getComputedStyle(button);
      const icon = button.querySelector<HTMLElement>('zwei-icon');
      return {rect: {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height}, background: style.backgroundColor, color: style.color, borderColor: style.borderTopColor, borderStyle: style.borderTopStyle, radius: style.borderRadius, iconColor: icon ? getComputedStyle(icon).color : undefined};
    };
    return {groupCall: describe('.chat-header > .call-button'), manage: describe('.group-manage-trigger'), back: describe('.back-button')};
  });
  console.log(`GROUP_HEADER_CONTROLS ${JSON.stringify({theme, viewport, headerControlGeometry})}`);
  const groupCallButton = page.getByRole('button', {name: 'Join or start group audio call'});
  await expect(groupCallButton).toBeVisible();
  const groupCallContrast = await measureRenderedTextContrast(groupCallButton);
  expect(groupCallContrast.ratio, `${theme}/${viewport.width}px group call icon contrast: ${JSON.stringify(groupCallContrast)}`).toBeGreaterThanOrEqual(3);
  expect(headerControlGeometry.groupCall?.rect.width).toBe(48);
  expect(headerControlGeometry.groupCall?.rect.height).toBe(48);
  expect(headerControlGeometry.groupCall?.borderStyle).toBe('solid');
  expect(headerControlGeometry.groupCall?.background).not.toBe('rgba(0, 0, 0, 0)');
  const manageButton = page.getByRole('button', {name: 'Manage group'});
  if (await manageButton.isVisible()) {
    const manageContrast = await measureRenderedTextContrast(manageButton);
    expect(manageContrast.ratio, `${theme}/${viewport.width}px group-manage icon contrast: ${JSON.stringify(manageContrast)}`).toBeGreaterThanOrEqual(3);
    expect(headerControlGeometry.manage?.borderStyle).toBe('solid');
  }
  if (viewport.width === 390) {
    const backButton = page.getByRole('button', {name: 'Back to chats'});
    await expect(backButton).toBeVisible();
    const backContrast = await measureRenderedTextContrast(backButton);
    expect(backContrast.ratio, `${theme} mobile back icon contrast: ${JSON.stringify(backContrast)}`).toBeGreaterThanOrEqual(3);
    expect(headerControlGeometry.back?.borderStyle).toBe('solid');
    expect(headerControlGeometry.back?.background).not.toBe('rgba(0, 0, 0, 0)');
    await backButton.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(backButton).toBeFocused();
    expect(await backButton.evaluate(element => getComputedStyle(element).outlineStyle)).not.toBe('none');
    await page.screenshot({path: testInfo.outputPath(`group-header-back-focus-${theme}-390.png`), fullPage: false});
    await backButton.blur();
  } else {
    await expect(page.getByRole('button', {name: 'Back to chats'})).toBeHidden();
  }
  if (viewport.width === 390 || viewport.width === 1440) {
    await groupCallButton.hover();
    const hoverBackground = await groupCallButton.evaluate(element => getComputedStyle(element).backgroundColor);
    expect(hoverBackground, `${theme}/${viewport.width}px group-call hover must visibly change its surface`).not.toBe(headerControlGeometry.groupCall?.background);
    await page.screenshot({path: testInfo.outputPath(`group-header-call-action-hover-${theme}-${viewport.width}.png`), fullPage: false});
    await groupCallButton.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(groupCallButton).toBeFocused();
    const focusGeometry = await groupCallButton.evaluate(element => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {rect: {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom}, outlineStyle: style.outlineStyle, outlineWidth: Number.parseFloat(style.outlineWidth), outlineOffset: Number.parseFloat(style.outlineOffset), viewportWidth: window.innerWidth, viewportHeight: window.innerHeight};
    });
    expect(focusGeometry.outlineStyle).not.toBe('none');
    const focusInset = focusGeometry.outlineWidth + focusGeometry.outlineOffset;
    expect(focusGeometry.rect.left - focusInset, JSON.stringify(focusGeometry)).toBeGreaterThanOrEqual(0);
    expect(focusGeometry.rect.top - focusInset, JSON.stringify(focusGeometry)).toBeGreaterThanOrEqual(0);
    expect(focusGeometry.rect.right + focusInset, JSON.stringify(focusGeometry)).toBeLessThanOrEqual(focusGeometry.viewportWidth);
    expect(focusGeometry.rect.bottom + focusInset, JSON.stringify(focusGeometry)).toBeLessThanOrEqual(focusGeometry.viewportHeight);
    await page.screenshot({path: testInfo.outputPath(`group-header-call-action-focus-${theme}-${viewport.width}.png`), fullPage: false});
    await groupCallButton.blur();
  }
  const composerPlaceholder = await measureRenderedTextContrastAtSurface(composer, '::placeholder');
  expect(composerPlaceholder.opacity, `${theme}/${viewport.width} active composer placeholder opacity`).toBeGreaterThan(0);
  expect(composerPlaceholder.ratio, `${theme}/${viewport.width} active composer placeholder contrast: ${JSON.stringify(composerPlaceholder)}`).toBeGreaterThanOrEqual(4.5);
  await openGroupSettings(page);
  await expect(page.locator('.group-members')).toBeVisible();
  await assertGroupSettingsOverlay(page, testInfo, theme, viewport);
  await page.locator('.group-manager-heading button').click();
  await expect(composer).toBeVisible();
  await page.evaluate(() => {
    for (const selector of ['.message-history', '.people-list']) {
      const element = document.querySelector<HTMLElement>(selector);
      if (element) element.scrollTop = 0;
    }
  });
  const topMetrics = await page.evaluate(() => {
    const contained = (element: HTMLElement, child: HTMLElement | null) => {
      const rect = element.getBoundingClientRect();
      const childRect = child?.getBoundingClientRect();
      return !childRect || (childRect.top >= rect.top - 1 && childRect.bottom <= rect.bottom + 1 && childRect.left >= rect.left - 1 && childRect.right <= rect.right + 1);
    };
    const history = document.querySelector<HTMLElement>('.message-history');
    const rail = document.querySelector<HTMLElement>('.people-list');
    if (!history || !rail) throw new Error('Group scroll regions were not rendered');
    return {
      document: {scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth},
      messages: {scrollTop: history.scrollTop, scrollHeight: history.scrollHeight, clientHeight: history.clientHeight, scrollWidth: history.scrollWidth, clientWidth: history.clientWidth, firstContained: contained(history, history.querySelector('.message-bubble'))},
      rail: {visible: rail.getBoundingClientRect().height > 0, scrollWidth: rail.scrollWidth, clientWidth: rail.clientWidth},
    };
  });
  expect(topMetrics.document.scrollWidth).toBeLessThanOrEqual(topMetrics.document.clientWidth + 1);
  expect(topMetrics.messages.scrollWidth).toBeLessThanOrEqual(topMetrics.messages.clientWidth + 1);
  if (topMetrics.rail.visible) expect(topMetrics.rail.scrollWidth).toBeLessThanOrEqual(topMetrics.rail.clientWidth + 1);
  expect(topMetrics.messages.firstContained).toBeTruthy();
  await page.screenshot({path: testInfo.outputPath(`group-${theme}-${viewport.width}-top.png`), fullPage: false, timeout: 15_000});

  const endMetrics = await page.evaluate(() => {
    const contained = (element: HTMLElement, child: HTMLElement | null) => {
      const rect = element.getBoundingClientRect();
      const childRect = child?.getBoundingClientRect();
      return !childRect || (childRect.top >= rect.top - 1 && childRect.bottom <= rect.bottom + 1 && childRect.left >= rect.left - 1 && childRect.right <= rect.right + 1);
    };
    const history = document.querySelector<HTMLElement>('.message-history');
    const rail = document.querySelector<HTMLElement>('.people-list');
    if (!history || !rail) throw new Error('Group scroll regions were not rendered');
    history.scrollTop = history.scrollHeight;
    rail.scrollTop = rail.scrollHeight;
    return {
      messages: {scrollTop: history.scrollTop, scrollHeight: history.scrollHeight, clientHeight: history.clientHeight, lastContained: contained(history, history.querySelector('.message-bubble:last-child'))},
      rail: {visible: rail.getBoundingClientRect().height > 0, scrollTop: rail.scrollTop, scrollHeight: rail.scrollHeight, clientHeight: rail.clientHeight, lastContained: contained(rail, rail.lastElementChild as HTMLElement | null)},
    };
  });
  expect(endMetrics.messages.lastContained).toBeTruthy();
  if (endMetrics.rail.visible) expect(endMetrics.rail.lastContained).toBeTruthy();
  expect(endMetrics.messages.scrollTop + endMetrics.messages.clientHeight).toBeGreaterThanOrEqual(endMetrics.messages.scrollHeight - 1);
  if (endMetrics.rail.visible) expect(endMetrics.rail.scrollTop + endMetrics.rail.clientHeight).toBeGreaterThanOrEqual(endMetrics.rail.scrollHeight - 1);
  await page.screenshot({path: testInfo.outputPath(`group-${theme}-${viewport.width}-end.png`), fullPage: false, timeout: 15_000});

  // Acceptance matrix: representative rendered list titles versus timestamps at 2560, 1440,
  // 1024, and 390px, in both themes. At mobile the rail must be opened to inspect its actual DOM.
  if (viewport.width === 390) await page.getByRole('button', {name: 'Back to chats'}).click();
  await assertConversationTitleAvoidsTimestamp(page, theme, viewport);
  if (viewport.width === 390) {
    await page.locator('.person-option').filter({hasText: 'Browser acceptance group renamed'}).click();
    await openGroupSettings(page);
    await expect(page.locator('.group-members')).toBeVisible();
  }
}

async function assertMobileGroupRail(page: Page, testInfo: import('@playwright/test').TestInfo, theme: 'light' | 'dark'): Promise<void> {
  await page.setViewportSize({width: 390, height: 844});
  await setTheme(page, theme);
  await page.getByRole('button', {name: 'Back to chats'}).click();
  const rail = page.locator('.people-list');
  await expect(rail).toBeVisible();
  const searchSpacing = await page.locator('.search-field').evaluate(field => {
    const icon = field.querySelector('zwei-icon')?.getBoundingClientRect();
    const labelElement = field.querySelector('.mdc-floating-label');
    const label = labelElement?.getBoundingClientRect();
    return {iconRight: icon?.right, labelLeft: label?.left, transition: labelElement ? getComputedStyle(labelElement).transitionDuration : undefined};
  });
  expect(searchSpacing.labelLeft, `${theme} mobile search label/icon overlap: ${JSON.stringify(searchSpacing)}`).toBeGreaterThanOrEqual((searchSpacing.iconRight ?? Number.POSITIVE_INFINITY) - 1);
  expect(searchSpacing.transition, `${theme} mobile search label must not animate through the icon`).toBe('0s');
  await rail.evaluate(element => { element.scrollTop = 0; });
  const top = await rail.evaluate(element => ({scrollTop: element.scrollTop, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, first: element.firstElementChild?.getBoundingClientRect(), rail: element.getBoundingClientRect()}));
  expect(top.scrollWidth).toBeLessThanOrEqual(top.clientWidth + 1);
  expect(top.first?.top).toBeGreaterThanOrEqual(top.rail.top - 1);
  await page.screenshot({path: testInfo.outputPath(`group-rail-${theme}-390-top.png`), fullPage: false, timeout: 15_000});
  const end = await rail.evaluate(element => {
    element.scrollTop = element.scrollHeight;
    const rows = element.querySelectorAll<HTMLElement>('.person-option');
    const last = rows.item(rows.length - 1);
    const lastRect = last?.getBoundingClientRect();
    const lastText = last?.querySelector<HTMLElement>('.conversation-copy small')?.getBoundingClientRect();
    const exhaustedStatus = element.querySelector<HTMLElement>('.groups-exhausted')?.getBoundingClientRect();
    const railRect = element.getBoundingClientRect();
    return {
      rowCount: rows.length,
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      lastBottom: lastRect?.bottom,
      lastTextBottom: lastText?.bottom,
      exhaustedStatusBottom: exhaustedStatus?.bottom,
      railBottom: railRect.bottom,
    };
  });
  expect(end.rowCount).toBeGreaterThan(0);
  expect(end.scrollTop).toBeGreaterThan(0);
  expect(end.scrollTop + end.clientHeight).toBeGreaterThanOrEqual(end.scrollHeight - 1);
  expect(end.lastBottom).toBeLessThanOrEqual(end.railBottom + 1);
  expect(end.lastTextBottom).toBeLessThanOrEqual(end.railBottom - 8);
  if (end.exhaustedStatusBottom !== undefined) expect(end.exhaustedStatusBottom).toBeLessThanOrEqual(end.railBottom + 1);
  await page.screenshot({path: testInfo.outputPath(`group-rail-${theme}-390-end.png`), fullPage: false, timeout: 15_000});
  await page.locator('.person-option').filter({hasText: 'Browser acceptance group renamed'}).click();
  await openGroupSettings(page);
  await expect(page.locator('.group-members')).toBeVisible();
}

async function callThemeColors(page: Page): Promise<{panel: string; text: string; card: string; cardText: string; action: string; actionText: string; device: string; control: string; controlBorder: string; icon: string; scrollTrack: string; scrollThumb: string}> {
  return page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>('.call-panel-full app-call-surface-frame');
    const card = document.querySelector<HTMLElement>('.call-card');
    const action = document.querySelector<HTMLElement>('.call-actions');
    const actionButton = document.querySelector<HTMLElement>('.call-presentation-icon-actions button');
    const device = document.querySelector<HTMLElement>('.call-devices .call-select');
    const control = document.querySelector<HTMLElement>('.call-presentation-icon-actions button');
    const icon = document.querySelector<HTMLElement>('.call-button');
    const scrollSurface = document.querySelector<HTMLElement>('.message-history');
    const panelStyle = panel ? getComputedStyle(panel) : undefined;
    const canvasColor = getComputedStyle(document.documentElement).getPropertyValue('--chat-canvas').trim();
    const cardStyle = card ? getComputedStyle(card) : undefined;
    const actionStyle = action ? getComputedStyle(action) : undefined;
    const actionButtonStyle = actionButton ? getComputedStyle(actionButton) : undefined;
    const deviceStyle = device ? getComputedStyle(device) : undefined;
    const scrollStyle = scrollSurface ? getComputedStyle(scrollSurface) : undefined;
    return {
      panel: canvasColor || panelStyle?.backgroundColor || '',
      text: panelStyle?.color || '',
      card: cardStyle?.backgroundColor || '',
      cardText: cardStyle?.color || '',
      action: actionStyle?.backgroundColor || '',
      actionText: actionButtonStyle?.color || '',
      device: deviceStyle?.backgroundColor || '',
      control: control ? getComputedStyle(control).color : '',
      controlBorder: control ? getComputedStyle(control).borderTopColor : '',
      icon: icon ? getComputedStyle(icon).color : '',
      scrollTrack: scrollStyle?.getPropertyValue('--chat-scroll-track').trim() || '',
      scrollThumb: scrollStyle?.getPropertyValue('--chat-scroll-thumb').trim() || '',
    };
  });
}

async function installDeterministicGroupMedia(page: Page, color: string, useCanvasCamera = false): Promise<void> {
  await page.addInitScript(installTrackCleanup);
  await page.addInitScript(({fill, useCanvasCamera}) => {
    Object.defineProperty(window, '__groupSyncRequests', {configurable: true, value: [] as string[]});
    Object.defineProperty(window, '__groupLocalTracks', {configurable: true, value: [] as MediaStreamTrack[]});
    Object.defineProperty(window, '__groupPeerConnections', {configurable: true, value: [] as RTCPeerConnection[]});
    Object.defineProperty(window, '__denyGroupMicrophone', {configurable: true, writable: true, value: false});
    const NativePeerConnection = window.RTCPeerConnection;
    window.RTCPeerConnection = new Proxy(NativePeerConnection, {
      construct(target, argumentsList, newTarget) {
        const connection = Reflect.construct(target, argumentsList, newTarget) as RTCPeerConnection;
        (window as Window & {__groupPeerConnections: RTCPeerConnection[]}).__groupPeerConnections.push(connection);
        return connection;
      },
    });
    const originalSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function(data: Parameters<WebSocket['send']>[0]): void {
      if (typeof data === 'string') {
        try {
          const event = JSON.parse(data) as {type?: string; request_id?: string};
          if (event.type === 'group.call.sync') (window as Window & {__groupSyncRequests: string[]}).__groupSyncRequests.push(event.request_id ?? '');
        } catch { /* Preserve non-JSON application frames. */ }
      }
      originalSend.call(this, data);
    };
    const mediaDevices = navigator.mediaDevices;
    const createAudioStream = (): MediaStream => {
      const context = new AudioContext();
      const destination = context.createMediaStreamDestination();
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      gain.gain.value = 0.001;
      oscillator.connect(gain);
      gain.connect(destination);
      oscillator.start();
      const stream = destination.stream;
      window.registerFixtureTrackCleanup(stream.getAudioTracks()[0], () => {
        oscillator.stop();
        void context.close();
      });
      (window as Window & {__groupLocalTracks: MediaStreamTrack[]}).__groupLocalTracks.push(...stream.getTracks());
      return stream;
    };
    const createPresentation = (): MediaStream => {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 360;
      const context = canvas.getContext('2d');
      let frame = 0;
      if (context) {
        context.fillStyle = fill;
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
      const stream = canvas.captureStream(0);
      const videoTrack = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack | undefined;
      if (!context || !videoTrack) throw new Error('Canvas capture unavailable');
      const timer = window.setInterval(() => {
        context.fillStyle = fill;
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.fillStyle = frame % 2 === 0 ? '#ffffff' : '#000000';
        context.fillRect(24, 24, 24, 24);
        frame += 1;
        videoTrack.requestFrame();
      }, 100);
      window.registerFixtureTrackCleanup(videoTrack, () => window.clearInterval(timer));
      return stream;
    };
    const nativeCapture = mediaDevices.getUserMedia.bind(mediaDevices);
    Object.defineProperty(mediaDevices, 'getUserMedia', {configurable: true, value: async (constraints: MediaStreamConstraints) => {
      if (constraints.video) return useCanvasCamera ? createPresentation() : nativeCapture(constraints);
      if ((window as Window & {__denyGroupMicrophone: boolean}).__denyGroupMicrophone) throw new DOMException('denied', 'NotAllowedError');
      return createAudioStream();
    }});
    Object.defineProperty(mediaDevices, 'getDisplayMedia', {configurable: true, value: async () => createPresentation()});
    Object.defineProperty(mediaDevices, 'enumerateDevices', {configurable: true, value: async () => [
      {deviceId: 'group-mic', groupId: 'group-audio', kind: 'audioinput', label: 'Group test microphone', toJSON: () => ({})},
      {deviceId: 'group-speaker', groupId: 'group-audio', kind: 'audiooutput', label: 'Group test speaker', toJSON: () => ({})},
    ]});
    const audio = HTMLMediaElement.prototype as HTMLMediaElement & {setSinkId?: (deviceID: string) => Promise<void>};
    if (!audio.setSinkId) Object.defineProperty(HTMLMediaElement.prototype, 'setSinkId', {configurable: true, value: async () => undefined});
    Object.defineProperty(HTMLAudioElement.prototype, 'play', {configurable: true, value: function(this: HTMLAudioElement): Promise<void> {
      Object.defineProperty(this, 'paused', {configurable: true, get: () => false});
      return Promise.resolve();
    }});
  }, {fill: color, useCanvasCamera});
}

async function assertGroupCallAudioConnected(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    const connections = (window as Window & {__groupPeerConnections?: RTCPeerConnection[]}).__groupPeerConnections ?? [];
    const connectedPeers = connections.filter(connection => connection.connectionState === 'connected' && connection.remoteDescription !== null
      && connection.getReceivers().some(receiver => receiver.track.kind === 'audio' && receiver.track.readyState === 'live'));
    const audios = Array.from(document.querySelectorAll<HTMLAudioElement>('audio[groupRemoteAudio]'));
    const playingRemoteAudio = audios.length > 0 && audios.every(audio => !audio.autoplay && !audio.muted && !audio.paused && audio.srcObject instanceof MediaStream
      && audio.srcObject.active && audio.srcObject.getAudioTracks().some(track => track.readyState === 'live'));
    return connectedPeers.length > 0 && audios.length > 0 && playingRemoteAudio;
  }), {timeout: 20_000}).toBeTruthy();
  const mediaState = await page.evaluate(() => {
    const connections = (window as Window & {__groupPeerConnections?: RTCPeerConnection[]}).__groupPeerConnections ?? [];
    return {
      connectedPeerCount: connections.filter(connection => connection.connectionState === 'connected' && connection.remoteDescription !== null
        && connection.getReceivers().some(receiver => receiver.track.kind === 'audio' && receiver.track.readyState === 'live')).length,
      remoteAudioCount: Array.from(document.querySelectorAll<HTMLAudioElement>('audio[groupRemoteAudio]')).filter(audio => !audio.paused
        && audio.srcObject instanceof MediaStream && audio.srcObject.active && audio.srcObject.getAudioTracks().some(track => track.readyState === 'live')).length,
    };
  });
  expect(mediaState.connectedPeerCount, JSON.stringify(mediaState)).toBeGreaterThan(0);
  expect(mediaState.remoteAudioCount, JSON.stringify(mediaState)).toBeGreaterThan(0);
}

async function assertChatPresenceContrast(page: Page, theme: 'light' | 'dark', expectedText: string): Promise<void> {
  const presence = page.locator('.chat-header .chat-presence');
  await expect(presence).toHaveText(expectedText, {timeout: 10_000});
  const metrics = await presence.evaluate(element => {
    const channels = (value: string): number[] => {
      const result = value.match(/[\d.]+/g)?.slice(0, 3).map(Number);
      if (!result || result.length !== 3) throw new Error(`Unexpected computed color: ${value}`);
      return result;
    };
    const luminance = (value: string): number => channels(value).map(channel => channel / 255)
      .map(channel => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4)
      .reduce((sum, channel, index) => sum + channel * [.2126, .7152, .0722][index], 0);
    const foreground = getComputedStyle(element).color;
    const header = element.closest<HTMLElement>('.chat-header');
    if (!header) throw new Error('Selected conversation header was not rendered');
    const background = getComputedStyle(header).backgroundColor;
    const foregroundLuminance = luminance(foreground);
    const backgroundLuminance = luminance(background);
    return {label: element.textContent?.trim(), foreground, background, inlineStyle: element.getAttribute('style'), htmlTheme: document.documentElement.className, bodyTheme: document.body.className, contrast: (Math.max(foregroundLuminance, backgroundLuminance) + .05) / (Math.min(foregroundLuminance, backgroundLuminance) + .05)};
  });
  expect(metrics.contrast, `${theme} ${expectedText} header presence ${JSON.stringify(metrics)}`).toBeGreaterThanOrEqual(4.5);
}

async function assertGroupPresenceContrast(page: Page, testInfo: import('@playwright/test').TestInfo, theme: 'light' | 'dark'): Promise<void> {
  await setTheme(page, theme);
  const presenceText = await page.locator('.chat-header .chat-presence').textContent();
  if (!presenceText || !/^(?:1 member|[1-9]\d* members) online$/.test(presenceText)) throw new Error(`Expected online group presence, received ${presenceText}`);
  await assertChatPresenceContrast(page, theme, presenceText);
  await page.screenshot({path: testInfo.outputPath(`group-presence-${theme}-selected.png`), fullPage: false, timeout: 15_000});
}

async function assertConversationTitleAvoidsTimestamp(page: Page, theme: 'light' | 'dark', viewport: {width: number; height: number}): Promise<void> {
  await expect(page.locator('.people-list')).toBeVisible();
  await expect(page.locator('.person-option').filter({hasText: 'Browser acceptance group renamed'})).toBeVisible();
  await expect(page.locator('.person-option .conversation-time').first()).toBeVisible();
  const rows = await page.locator('.person-option').evaluateAll(elements => elements
    .map(element => {
      const title = element.querySelector<HTMLElement>('.conversation-copy strong');
      const subtitle = element.querySelector<HTMLElement>('.conversation-copy small');
      const timestamp = element.querySelector<HTMLElement>('.conversation-time');
      const rail = element.closest<HTMLElement>('.conversation-rail');
      if (!title || !subtitle || !timestamp || !rail) return null;
      const titleRect = title.getBoundingClientRect();
      const subtitleRect = subtitle.getBoundingClientRect();
      const timestampRect = timestamp.getBoundingClientRect();
      const parseColor = (value: string): [number, number, number, number] => {
        const channels = value.match(/[\d.]+/g)?.map(Number);
        if (!channels || channels.length < 3) throw new Error(`Unexpected computed color: ${value}`);
        return [channels[0], channels[1], channels[2], channels[3] ?? 1];
      };
      const composite = (foreground: [number, number, number, number], background: [number, number, number, number]): [number, number, number, number] => {
        const alpha = foreground[3] + background[3] * (1 - foreground[3]);
        return [0, 1, 2].map(index => alpha === 0 ? 0 : (foreground[index] * foreground[3] + background[index] * background[3] * (1 - foreground[3])) / alpha).concat(alpha) as [number, number, number, number];
      };
      const luminance = (color: [number, number, number, number]): number => color.slice(0, 3).map(channel => {
        const normalized = channel / 255;
        return normalized <= .04045 ? normalized / 12.92 : ((normalized + .055) / 1.055) ** 2.4;
      }).reduce((sum, channel, index) => sum + channel * [.2126, .7152, .0722][index], 0);
      const colorContrast = (foreground: string, background: string): number => {
        const backgroundColor = parseColor(background);
        const surface = backgroundColor[3] < 1 ? composite(backgroundColor, parseColor(getComputedStyle(rail).backgroundColor)) : backgroundColor;
        const text = composite(parseColor(foreground), surface);
        const foregroundLuminance = luminance(text);
        const backgroundLuminance = luminance(surface);
        return (Math.max(foregroundLuminance, backgroundLuminance) + .05) / (Math.min(foregroundLuminance, backgroundLuminance) + .05);
      };
      const rowBackground = getComputedStyle(element).backgroundColor;
      return {
        row: element.textContent?.trim(),
        title: {left: titleRect.left, right: titleRect.right, top: titleRect.top, bottom: titleRect.bottom},
        subtitle: {visible: subtitleRect.width > 0 && subtitleRect.height > 0, foreground: getComputedStyle(subtitle).color, background: rowBackground, contrast: colorContrast(getComputedStyle(subtitle).color, rowBackground)},
        timestamp: {left: timestampRect.left, right: timestampRect.right, top: timestampRect.top, bottom: timestampRect.bottom},
        timestampContrast: {foreground: getComputedStyle(timestamp).color, background: rowBackground, contrast: colorContrast(getComputedStyle(timestamp).color, rowBackground)},
        visible: titleRect.width > 0 && titleRect.height > 0 && timestampRect.width > 0 && timestampRect.height > 0,
      };
    }).filter((row): row is NonNullable<typeof row> => row !== null && row.visible));
  expect(rows.length, `Expected rendered conversation rows at ${theme}/${viewport.width}`).toBeGreaterThan(0);
  for (const row of rows) {
    const overlaps = row.title.left < row.timestamp.right && row.title.right > row.timestamp.left
      && row.title.top < row.timestamp.bottom && row.title.bottom > row.timestamp.top;
    expect(overlaps, `${theme}/${viewport.width} conversation title overlaps its timestamp: ${JSON.stringify(row)}`).toBeFalsy();
    expect(row.timestampContrast.contrast, `${theme}/${viewport.width} timestamp contrast: ${JSON.stringify(row.timestampContrast)}`).toBeGreaterThanOrEqual(4.5);
    if (row.subtitle.visible) expect(row.subtitle.contrast, `${theme}/${viewport.width} conversation subtitle contrast: ${JSON.stringify(row.subtitle)}`).toBeGreaterThanOrEqual(4.5);
  }
}

async function assertEmptyMessageContrast(page: Page, theme: 'light' | 'dark', viewport: {width: number; height: number}): Promise<void> {
  const emptyMessage = page.locator('.empty-messages p');
  await expect(emptyMessage).toHaveText('No messages yet.');
  const metrics = await emptyMessage.evaluate(element => {
    const channels = (value: string): number[] => {
      const result = value.match(/[\d.]+/g)?.slice(0, 3).map(Number);
      if (!result || result.length !== 3) throw new Error(`Unexpected computed color: ${value}`);
      return result;
    };
    const luminance = (value: string): number => channels(value).map(channel => {
      const normalized = channel / 255;
      return normalized <= .04045 ? normalized / 12.92 : ((normalized + .055) / 1.055) ** 2.4;
    }).reduce((sum, channel, index) => sum + channel * [.2126, .7152, .0722][index], 0);
    const history = element.closest<HTMLElement>('.chat-panel');
    if (!history) throw new Error('Empty message history surface was not rendered');
    const foreground = getComputedStyle(element).color;
    const background = getComputedStyle(history).backgroundColor;
    const foregroundLuminance = luminance(foreground);
    const backgroundLuminance = luminance(background);
    return {text: element.textContent?.trim(), foreground, background, backgroundImage: getComputedStyle(history).backgroundImage, contrast: (Math.max(foregroundLuminance, backgroundLuminance) + .05) / (Math.min(foregroundLuminance, backgroundLuminance) + .05)};
  });
  expect(metrics.contrast, `${theme}/${viewport.width} empty-state contrast ${JSON.stringify(metrics)}`).toBeGreaterThanOrEqual(4.5);
}

async function assertGroupCallLayout(page: Page, testInfo: import('@playwright/test').TestInfo, theme: 'light' | 'dark', viewport: {width: number; height: number}): Promise<{surface: string; text: string}> {
  await page.setViewportSize(viewport);
  await setTheme(page, theme);
  await page.waitForTimeout(300);
  await expect(page.locator('.topbar .brand')).toBeHidden();
  await expect(page.locator('.chat-header')).toBeHidden();
  const header = page.locator('.group-call-panel .zwei-call-frame-header');
  const options = page.getByRole('button', {name: 'More call options'});
  if (await options.getAttribute('aria-expanded') === 'true') await options.click();
  await expect(page.locator('.group-call-devices')).toBeHidden();
  await expect(page.locator('.group-call-participants app-avatar')).toHaveCount(2);
  await page.screenshot({path: testInfo.outputPath(`audio-stage-${theme}-${viewport.width}.png`)});
  await options.click();
  const headerSurface = await header.evaluate(element => getComputedStyle(element).backgroundColor);
  expect(headerSurface, `${theme}/${viewport.width} header surface`).toBe(theme === 'dark' ? 'rgb(32, 44, 42)' : 'rgb(255, 255, 255)');
  const titleContrast = await measureRenderedTextContrast(header.locator('.call-presentation-copy strong'));
  expect(titleContrast.ratio, `${theme}/${viewport.width} chat title contrast: ${JSON.stringify(titleContrast)}`).toBeGreaterThanOrEqual(4.5);
    const panel = page.locator('.group-call-panel');
  await expect(panel).toBeVisible();
    const metrics = await panel.evaluate(element => {
      const panelRect = element.getBoundingClientRect();
      const controls = Array.from(element.querySelectorAll<HTMLElement>('button, [role="combobox"]')).map(control => {
      const rect = control.getBoundingClientRect();
      return {label: control.getAttribute('aria-label') || control.innerText.trim(), left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom};
    });
      const video = element.querySelector<HTMLVideoElement>('.group-presentation')?.getBoundingClientRect();
    const card = element.matches('.group-call-card') ? element as HTMLElement : element.querySelector<HTMLElement>('.group-call-card');
    const cardRect = card?.getBoundingClientRect();
      const groupTitle = element.querySelector<HTMLElement>('.group-call-card .zwei-call-frame-header app-call-profile .call-presentation-copy strong');
      const groupTitleRect = groupTitle?.getBoundingClientRect();
       const select = element.querySelector<HTMLElement>('.group-call-devices .call-select');
       const selectors = Array.from(element.querySelectorAll<HTMLElement>('.group-call-devices .call-select')).map(control => control.getBoundingClientRect());
       const actionRow = element.querySelector<HTMLElement>('.group-call-actions')?.getBoundingClientRect();
       const content = element.querySelector<HTMLElement>('.group-call-content');
       const contentRect = content?.getBoundingClientRect();
    const headerTitle = document.querySelector<HTMLElement>('.chat-header .group-title-row h2')?.getBoundingClientRect();
    const headerAction = document.querySelector<HTMLElement>('.chat-header > .call-button')?.getBoundingClientRect();
       const selectText = select?.querySelector<HTMLElement>('.mat-mdc-select-value-text, .mat-mdc-select-value');
       const action = element.querySelector<HTMLElement>('.group-call-actions .devices-toggle');
        const leaveAction = element.querySelector<HTMLElement>('.group-call-actions .stage-messages-toggle');
        const callActions = element.querySelector<HTMLElement>('.group-call-actions');
        const supportCopy = element.querySelector<HTMLElement>('.group-call-support app-copy-support-reference button');
        const footer = element.querySelector<HTMLElement>('.zwei-call-frame-footer');
        const endAction = element.querySelector<HTMLElement>('.group-call-end-button');
        const activeControlRow = element.querySelector<HTMLElement>('.group-call-active-controls')?.getBoundingClientRect();
        const collapse = element.querySelector<HTMLElement>('.zwei-call-frame-collapse');
       const avatar = element.querySelector<HTMLElement>('.call-presentation-avatar');
      const luminance = (color: string): number => (color.match(/\d+(?:\.\d+)?/g)?.slice(0, 3).map(channel => Number(channel) / 255).map(channel => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4).reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0)) || 0;
       const iconActions = Array.from(element.querySelectorAll<HTMLElement>('app-call-icon-actions .call-presentation-icon-actions button')).map(button => button.getBoundingClientRect());
    const contains = (rect: DOMRect) => rect.left >= panelRect.left - 1 && rect.right <= panelRect.right + 1 && rect.top >= panelRect.top - 1 && rect.bottom <= panelRect.bottom + 1;
    const style = getComputedStyle(element);
    const panelStyle = getComputedStyle(element);
       const sharedHost = element.closest<HTMLElement>('app-call-surface-frame');
       const sharedHostStyle = sharedHost ? getComputedStyle(sharedHost) : null;
       const panelAvailableWidth = (sharedHost ? sharedHost.clientWidth - (Number.parseFloat(sharedHostStyle?.paddingLeft || '0') || 0) - (Number.parseFloat(sharedHostStyle?.paddingRight || '0') || 0) : element.clientWidth - (Number.parseFloat(panelStyle.paddingLeft) || 0) - (Number.parseFloat(panelStyle.paddingRight) || 0));
    return {
      documentScrollWidth: document.documentElement.scrollWidth,
      documentClientWidth: document.documentElement.clientWidth,
      panelScrollWidth: element.scrollWidth,
       panelClientWidth: element.clientWidth,
       contentScrollWidth: content?.scrollWidth,
        contentClientWidth: content?.clientWidth,
        contentScrollHeight: content?.scrollHeight,
        contentClientHeight: content?.clientHeight,
       contentRect: contentRect ? {left: contentRect.left, right: contentRect.right, top: contentRect.top, bottom: contentRect.bottom} : undefined,
      controlsContained: controls.every(control => contains(new DOMRect(control.left, control.top, control.right - control.left, control.bottom - control.top))),
      controlsInViewport: controls.every(control => control.top >= 0 && control.bottom <= window.innerHeight),
      cardContained: !!cardRect && contains(cardRect),
      controlBounds: controls,
      headerTitleContained: !headerTitle || !headerAction || headerTitle.right <= headerAction.left + 1,
      videoContained: !video || contains(video),
      surface: style.backgroundColor,
       text: style.color,
        card: card && cardRect ? {background: getComputedStyle(card).backgroundColor, color: getComputedStyle(card).color, availableWidth: panelAvailableWidth, rect: {left: cardRect.left, right: cardRect.right, top: cardRect.top, bottom: cardRect.bottom}} : undefined,
       groupTitle: groupTitle && groupTitleRect ? {text: groupTitle.textContent?.trim(), left: groupTitleRect.left, right: groupTitleRect.right, top: groupTitleRect.top, bottom: groupTitleRect.bottom, clientHeight: groupTitle.clientHeight, scrollHeight: groupTitle.scrollHeight, whiteSpace: getComputedStyle(groupTitle).whiteSpace, overflow: getComputedStyle(groupTitle).overflow, textOverflow: getComputedStyle(groupTitle).textOverflow} : undefined,
       select: select ? {background: getComputedStyle(select).backgroundColor, color: getComputedStyle(select).color, text: selectText ? getComputedStyle(selectText).color : '', value: selectText?.textContent?.trim() || select.textContent?.trim() || '', width: select.getBoundingClientRect().width} : undefined,
       action: action ? {background: getComputedStyle(action).backgroundColor, color: getComputedStyle(action).color, border: getComputedStyle(action).borderTopColor} : undefined,
        leaveAction: leaveAction ? {label: leaveAction.innerText.trim(), background: getComputedStyle(leaveAction).backgroundColor, color: getComputedStyle(leaveAction).color, border: getComputedStyle(leaveAction).borderTopColor, rect: leaveAction.getBoundingClientRect()} : undefined,
        callActions: callActions ? {display: getComputedStyle(callActions).display, flexDirection: getComputedStyle(callActions).flexDirection} : undefined,
          supportCopy: supportCopy ? {rect: supportCopy.getBoundingClientRect(), radius: getComputedStyle(supportCopy).borderRadius, label: supportCopy.getAttribute('aria-label'), footer: footer?.getBoundingClientRect()} : undefined,
        endAction: endAction ? {background: getComputedStyle(endAction).backgroundColor, color: getComputedStyle(endAction).color, rect: endAction.getBoundingClientRect(), contrast: (() => { const background = luminance(getComputedStyle(endAction).backgroundColor); const foreground = luminance(getComputedStyle(endAction).color); return (Math.max(background, foreground) + .05) / (Math.min(background, foreground) + .05); })()} : undefined,
        activeControlRow: activeControlRow ? {left: activeControlRow.left, right: activeControlRow.right, top: activeControlRow.top, bottom: activeControlRow.bottom} : undefined,
       collapse: collapse ? {rect: collapse.getBoundingClientRect(), width: collapse.getBoundingClientRect().width, height: collapse.getBoundingClientRect().height} : undefined,
       avatar: avatar ? avatar.getBoundingClientRect() : undefined,
      iconActions: iconActions.map(rect => ({left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height})),
    };
  });
  expect(metrics.documentScrollWidth).toBeLessThanOrEqual(metrics.documentClientWidth + 1);
  expect(metrics.panelScrollWidth).toBeLessThanOrEqual(metrics.panelClientWidth + 1);
   expect(metrics.controlsContained, JSON.stringify({viewport, controls: metrics.controlBounds})).toBeTruthy();
     expect(metrics.controlsInViewport).toBeTruthy();
     expect(metrics.cardContained).toBeTruthy();
     if (!metrics.card) throw new Error('Group call card geometry was not rendered');
     expect(Math.abs((metrics.card.rect.right - metrics.card.rect.left) - metrics.card.availableWidth)).toBeLessThanOrEqual(8);
      if (!metrics.groupTitle) throw new Error('Group call title was not rendered');
    expect(metrics.groupTitle.text).toBe('Deterministic media group');
    expect(metrics.groupTitle.whiteSpace).toBe('normal');
    expect(metrics.groupTitle.overflow).toBe('visible');
    expect(metrics.groupTitle.textOverflow).toBe('clip');
    expect(metrics.groupTitle.scrollHeight).toBeLessThanOrEqual(metrics.groupTitle.clientHeight + 1);
   expect(metrics.headerTitleContained).toBeTruthy();
    expect(metrics.videoContained).toBeTruthy();
   expect(metrics.surface).not.toBe(metrics.text);
    if (!metrics.card || !metrics.select || !metrics.action) throw new Error('Group call controls were not fully rendered');
     expect(metrics.select.value.length).toBeGreaterThan(0);
      const deviceLabels = await page.locator('.group-call-devices .call-control').all();
     expect(deviceLabels.length).toBe(3);
     for (const label of deviceLabels) {
       const labelContrast = await measureRenderedTextContrast(label);
       expect(labelContrast.ratio, `${theme}/${viewport.width} device label contrast: ${JSON.stringify(labelContrast)}`).toBeGreaterThanOrEqual(4.5);
     }
     if (!metrics.endAction) throw new Error('Group call end action was not rendered');
      expect(metrics.endAction.color).toBe('rgb(255, 255, 255)');
      expect(metrics.endAction.contrast).toBeGreaterThanOrEqual(4.5);
      expect(metrics.endAction.rect.width).toBe(44);
      expect(metrics.endAction.rect.height).toBe(44);
      expect(metrics.activeControlRow).toBeDefined();
       if (!metrics.leaveAction || !metrics.collapse || !metrics.avatar) throw new Error('Active group call leave/collapse controls were not rendered');
        if (!metrics.supportCopy || !metrics.callActions) throw new Error('Active group call header copy/footer controls were not rendered');
        expect(metrics.supportCopy.label).toBe('Copy support reference');
         expect(metrics.supportCopy.rect.width).toBe(44);
         expect(metrics.supportCopy.rect.height).toBe(44);
         expect(metrics.supportCopy.radius).toBe('50%');
        expect(metrics.supportCopy.rect.left).toBeGreaterThanOrEqual((metrics.supportCopy.footer?.left ?? 0) - 1);
        expect(metrics.supportCopy.rect.right).toBeLessThanOrEqual((metrics.supportCopy.footer?.right ?? 0) + 1);
        expect(metrics.supportCopy.rect.top).toBeGreaterThanOrEqual((metrics.supportCopy.footer?.top ?? 0) - 1);
        expect(metrics.supportCopy.rect.bottom).toBeLessThanOrEqual((metrics.supportCopy.footer?.bottom ?? 0) + 1);
        const supportOverlapsCollapse = metrics.supportCopy.rect.left < metrics.collapse.rect.right && metrics.supportCopy.rect.right > metrics.collapse.rect.left && metrics.supportCopy.rect.top < metrics.collapse.rect.bottom && metrics.supportCopy.rect.bottom > metrics.collapse.rect.top;
        expect(supportOverlapsCollapse, `${theme}/${viewport.width}px support reference must remain in the footer, clear of the header collapse control`).toBeFalsy();
          const groupCopyButton = page.locator('.group-call-support app-copy-support-reference button');
         await groupCopyButton.focus();
         await page.keyboard.press('Tab');
         await page.keyboard.press('Shift+Tab');
        const defaultCopyBackground = await groupCopyButton.evaluate(button => getComputedStyle(button).backgroundColor);
        await groupCopyButton.hover();
        const hoverCopyBackground = await groupCopyButton.evaluate(button => getComputedStyle(button).backgroundColor);
        expect(hoverCopyBackground, `${theme}/${viewport.width}px copy control hover feedback`).not.toBe(defaultCopyBackground);
        const supportCopyFocus = await groupCopyButton.evaluate(button => ({focused: document.activeElement === button, focusVisible: button.matches(':focus-visible'), outlineStyle: getComputedStyle(button).outlineStyle, outlineWidth: getComputedStyle(button).outlineWidth}));
        expect(supportCopyFocus.focused, JSON.stringify(supportCopyFocus)).toBe(true);
        expect(supportCopyFocus.focusVisible, JSON.stringify(supportCopyFocus)).toBe(true);
        expect(supportCopyFocus.outlineStyle, JSON.stringify(supportCopyFocus)).not.toBe('none');
        expect(supportCopyFocus.outlineWidth, JSON.stringify(supportCopyFocus)).not.toBe('0px');
        await page.keyboard.press('Tab');
        expect(metrics.callActions.display).toBe('flex');
        expect(metrics.callActions.flexDirection).toBe('row');
       const leaveContrast = await measureRenderedTextContrast(page.getByRole('button', {name: 'Leave or end group call', exact: true}));
       expect(leaveContrast.ratio, `${theme}/${viewport.width} Hangup contrast: ${JSON.stringify(leaveContrast)}`).toBeGreaterThanOrEqual(4.5);
       console.info(`GROUP_CALL_VIEWPORT ${JSON.stringify({theme, viewport, leaveContrast, selectorWidth: metrics.select.width, contentScrollWidth: metrics.contentScrollWidth, contentClientWidth: metrics.contentClientWidth, contentScrollHeight: metrics.contentScrollHeight, contentClientHeight: metrics.contentClientHeight})}`);
      expect(metrics.contentScrollWidth).toBeLessThanOrEqual(metrics.contentClientWidth! + 1);
      expect(metrics.contentRect).toBeDefined();
      for (const control of metrics.controlBounds.filter(control => control.label.includes('Microphone') || control.label.includes('Speaker') || control.label.includes('Presentation'))) {
        expect(control.left, `${theme}/${viewport.width} ${control.label} exceeds call content`).toBeGreaterThanOrEqual(metrics.contentRect!.left - 1);
        expect(control.right, `${theme}/${viewport.width} ${control.label} exceeds call content`).toBeLessThanOrEqual(metrics.contentRect!.right + 1);
      }
      const deviceGeometry = await panel.locator('.group-call-devices').evaluate(element => {
        const host = element as HTMLElement;
        const grid = host.querySelector<HTMLElement>('.call-presentation-devices');
        const selectors = Array.from(host.querySelectorAll<HTMLElement>('.call-select')).map(select => {
          const rect = select.getBoundingClientRect();
          const label = select.closest('.call-control')?.getBoundingClientRect();
          return {left: rect.left, right: rect.right, labelLeft: label?.left, labelRight: label?.right};
        });
        return {hostScrollWidth: host.scrollWidth, hostClientWidth: host.clientWidth, gridScrollWidth: grid?.scrollWidth, gridClientWidth: grid?.clientWidth, selectors};
      });
      expect(deviceGeometry.hostScrollWidth, `${theme}/${viewport.width} device host overflow ${JSON.stringify(deviceGeometry)}`).toBeLessThanOrEqual(deviceGeometry.hostClientWidth + 1);
      expect(deviceGeometry.gridScrollWidth, `${theme}/${viewport.width} device grid overflow ${JSON.stringify(deviceGeometry)}`).toBeLessThanOrEqual((deviceGeometry.gridClientWidth ?? 0) + 1);
      for (const selector of deviceGeometry.selectors) {
        expect(selector.left).toBeGreaterThanOrEqual((selector.labelLeft ?? 0) - 1);
        expect(selector.right).toBeLessThanOrEqual((selector.labelRight ?? 0) + 1);
      }
     expect(metrics.collapse.width).toBeGreaterThanOrEqual(44);
     expect(metrics.collapse.height).toBeGreaterThanOrEqual(44);
     const collapseIntersectsAvatar = metrics.collapse.rect.left < metrics.avatar.right && metrics.collapse.rect.right > metrics.avatar.left && metrics.collapse.rect.top < metrics.avatar.bottom && metrics.collapse.rect.bottom > metrics.avatar.top;
     expect(collapseIntersectsAvatar, `${theme}/${viewport.width} collapse/avatar overlap ${JSON.stringify({collapse: metrics.collapse.rect, avatar: metrics.avatar})}`).toBeFalsy();
     expect(metrics.leaveAction.rect.left).toBeGreaterThanOrEqual(metrics.card.rect.left - 1);
      expect(metrics.leaveAction.rect.right).toBeLessThanOrEqual(metrics.card.rect.right + 1);
        expect(metrics.leaveAction.rect.bottom).toBeLessThanOrEqual(metrics.card.rect.bottom + 1);
        expect(Math.abs(metrics.leaveAction.rect.top - (metrics.activeControlRow?.top ?? 0))).toBeLessThanOrEqual(2);
        expect(metrics.leaveAction.rect.left).toBeGreaterThanOrEqual(metrics.activeControlRow?.right ?? 0);
        await expect(page.locator('.stage-messages-toggle')).toHaveAccessibleName('Show messages');
        expect(metrics.leaveAction.background).not.toBe(metrics.endAction.background);
       const roomEnd = page.getByRole('button', {name: 'Leave or end group call'});
       await roomEnd.hover();
       const roomEndTooltip = page.locator('.mat-mdc-tooltip-panel .mat-mdc-tooltip-surface').filter({hasText: 'Leave or end group call'}).last();
       await expect(roomEndTooltip).toBeVisible();
        const roomEndTooltipContrast = await waitForReadableTooltip(roomEndTooltip);
        expect(roomEndTooltipContrast.ratio, `${theme}/${viewport.width} End group call tooltip contrast: ${JSON.stringify(roomEndTooltipContrast)}`).toBeGreaterThanOrEqual(4.5);
        await expect(roomEndTooltip).toHaveCSS('background-color', 'rgb(166, 229, 196)');
        await expect(roomEndTooltip).toHaveCSS('color', 'rgb(22, 58, 44)');
       const roomEndTooltipBounds = await roomEndTooltip.boundingBox();
       expect(roomEndTooltipBounds?.x).toBeGreaterThanOrEqual(0);
       expect(roomEndTooltipBounds?.y).toBeGreaterThanOrEqual(0);
       expect((roomEndTooltipBounds?.x ?? viewport.width) + (roomEndTooltipBounds?.width ?? viewport.width)).toBeLessThanOrEqual(viewport.width);
       expect((roomEndTooltipBounds?.y ?? viewport.height) + (roomEndTooltipBounds?.height ?? viewport.height)).toBeLessThanOrEqual(viewport.height);
       await page.screenshot({path: testInfo.outputPath(`group-call-end-everyone-tooltip-${theme}-${viewport.width}.png`), fullPage: false});
       await page.mouse.move(0, 0);
       expect(metrics.collapse.rect.left).toBeGreaterThanOrEqual(metrics.card.rect.left - 1);
      expect(metrics.collapse.rect.right).toBeLessThanOrEqual(metrics.card.rect.right + 1);
        const collapseButton = page.getByRole('button', {name: 'Minimize group call'});
        await collapseButton.hover();
        if (viewport.width <= 760) {
          await expect(collapseButton).toHaveAttribute('aria-label', 'Minimize group call');
           await expect(collapseButton).not.toHaveAttribute('title');
          const mobileCollapseTooltip = page.locator('.mat-mdc-tooltip-panel .mat-mdc-tooltip-surface:visible').filter({hasText: 'Minimize group call'});
          await expect(mobileCollapseTooltip).toHaveCount(0);
          const mobileTooltipGeometry = await page.evaluate(() => {
            const header = document.querySelector<HTMLElement>('.chat-header')?.getBoundingClientRect();
            const frame = document.querySelector<HTMLElement>('.zwei-call-frame')?.getBoundingClientRect();
            const intersects = (a: DOMRect, b: DOMRect): boolean => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
            const visibleCollapseTooltips = Array.from(document.querySelectorAll<HTMLElement>('.mat-mdc-tooltip-surface')).filter(tooltip => {
              const style = getComputedStyle(tooltip);
              const rect = tooltip.getBoundingClientRect();
              return tooltip.textContent?.includes('Minimize group call') === true && style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0 && rect.width > 0 && rect.height > 0;
            });
            return {
              header: header && {left: header.left, right: header.right, top: header.top, bottom: header.bottom},
              frame: frame && {left: frame.left, right: frame.right, top: frame.top, bottom: frame.bottom},
              visibleCollapseTooltips: visibleCollapseTooltips.map(tooltip => {
                const rect = tooltip.getBoundingClientRect();
                return {
                  text: tooltip.textContent?.trim() ?? '',
                  left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
                  intersectsHeader: !!header && intersects(rect, header),
                  intersectsFrame: !!frame && intersects(rect, frame),
                };
              }),
            };
          });
          expect(mobileTooltipGeometry.header, `${theme}/${viewport.width}px conversation header geometry`).toBeDefined();
          expect(mobileTooltipGeometry.frame, `${theme}/${viewport.width}px call frame geometry`).toBeDefined();
          expect(mobileTooltipGeometry.visibleCollapseTooltips, `${theme}/${viewport.width}px minimize tooltip overlaps header/frame: ${JSON.stringify(mobileTooltipGeometry)}`).toEqual([]);
          await collapseButton.focus();
          await expect(collapseButton).toBeFocused();
          await expect(collapseButton).toHaveCSS('outline-style', 'solid');
          await page.screenshot({path: testInfo.outputPath(`group-call-collapse-no-tooltip-${theme}-390.png`), fullPage: false});
        } else {
          const collapseTooltip = page.locator('.mat-mdc-tooltip-panel .mat-mdc-tooltip-surface:visible').filter({hasText: 'Minimize group call'});
          await expect(collapseTooltip).toBeVisible();
          const collapseTooltipGeometry = await collapseTooltip.evaluate(tooltip => {
          const tip = tooltip.getBoundingClientRect();
          const button = document.querySelector<HTMLElement>('.zwei-call-frame-collapse')?.getBoundingClientRect();
          const header = document.querySelector<HTMLElement>('.chat-header')?.getBoundingClientRect();
          const frame = document.querySelector<HTMLElement>('.zwei-call-frame')?.getBoundingClientRect();
          const profileCopy = document.querySelector<HTMLElement>('.zwei-call-frame-header app-call-profile .call-presentation-copy');
          const name = profileCopy?.querySelector<HTMLElement>('strong')?.getBoundingClientRect();
          const status = profileCopy?.querySelector<HTMLElement>('span')?.getBoundingClientRect();
         const intersects = (a: DOMRect, b: DOMRect): boolean => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
         return {
            tooltip: {left: tip.left, right: tip.right, top: tip.top, bottom: tip.bottom},
            button: button && {left: button.left, right: button.right, top: button.top, bottom: button.bottom},
            header: header && {left: header.left, right: header.right, top: header.top, bottom: header.bottom},
            frame: frame && {left: frame.left, right: frame.right, top: frame.top, bottom: frame.bottom},
           name: name && {left: name.left, right: name.right, top: name.top, bottom: name.bottom},
           status: status && {left: status.left, right: status.right, top: status.top, bottom: status.bottom},
            intersectsName: !!name && intersects(tip, name),
            intersectsStatus: !!status && intersects(tip, status),
            intersectsHeader: !!header && intersects(tip, header),
            viewport: {width: document.documentElement.clientWidth, height: window.innerHeight},
          };
          });
          expect(collapseTooltipGeometry.button).toBeDefined();
          expect(collapseTooltipGeometry.header).toBeDefined();
          expect(collapseTooltipGeometry.frame).toBeDefined();
          expect(collapseTooltipGeometry.tooltip.bottom <= (collapseTooltipGeometry.button?.top ?? 0) + 1 ||
            collapseTooltipGeometry.tooltip.top >= (collapseTooltipGeometry.button?.bottom ?? 0) - 1).toBe(true);
          expect(collapseTooltipGeometry.intersectsName, `${theme}/${viewport.width}px collapse tooltip overlaps group name: ${JSON.stringify(collapseTooltipGeometry)}`).toBe(false);
          expect(collapseTooltipGeometry.intersectsStatus, `${theme}/${viewport.width}px collapse tooltip overlaps group status: ${JSON.stringify(collapseTooltipGeometry)}`).toBe(false);
          expect(collapseTooltipGeometry.intersectsHeader, `${theme}/${viewport.width}px collapse tooltip overlaps conversation header: ${JSON.stringify(collapseTooltipGeometry)}`).toBe(false);
          expect(collapseTooltipGeometry.tooltip.left).toBeGreaterThanOrEqual(0);
          expect(collapseTooltipGeometry.tooltip.right).toBeLessThanOrEqual(collapseTooltipGeometry.viewport.width + 1);
          expect(collapseTooltipGeometry.tooltip.top).toBeGreaterThanOrEqual(0);
          expect(collapseTooltipGeometry.tooltip.bottom).toBeLessThanOrEqual(collapseTooltipGeometry.viewport.height);
          console.info(`GROUP_COLLAPSE_TOOLTIP_GEOMETRY ${JSON.stringify({theme, viewport, collapseTooltipGeometry})}`);
        }
       const collapseAlignment = await collapseButton.evaluate(button => {
        const control = button.getBoundingClientRect();
        const icon = button.querySelector('zwei-icon')?.getBoundingClientRect();
        const svg = button.querySelector('svg')?.getBoundingClientRect();
        const ripple = button.querySelector('.mat-mdc-button-persistent-ripple')?.getBoundingClientRect();
        return {control: {x: control.x, y: control.y, width: control.width, height: control.height}, icon: icon && {x: icon.x, y: icon.y, width: icon.width, height: icon.height}, svg: svg && {x: svg.x, y: svg.y, width: svg.width, height: svg.height}, ripple: ripple && {x: ripple.x, y: ripple.y, width: ripple.width, height: ripple.height}};
      });
      if (!collapseAlignment.icon || !collapseAlignment.svg) throw new Error(`Missing minimize icon: ${JSON.stringify(collapseAlignment)}`);
      for (const graphic of [collapseAlignment.icon, collapseAlignment.svg]) {
        expect(Math.abs(graphic.x + graphic.width / 2 - (collapseAlignment.control.x + collapseAlignment.control.width / 2)), `${theme}/${viewport.width} horizontal minimize alignment: ${JSON.stringify(collapseAlignment)}`).toBeLessThanOrEqual(1);
        expect(Math.abs(graphic.y + graphic.height / 2 - (collapseAlignment.control.y + collapseAlignment.control.height / 2)), `${theme}/${viewport.width} vertical minimize alignment: ${JSON.stringify(collapseAlignment)}`).toBeLessThanOrEqual(1);
      }
       if (collapseAlignment.ripple) {
         expect(Math.abs(collapseAlignment.ripple.x + collapseAlignment.ripple.width / 2 - (collapseAlignment.control.x + collapseAlignment.control.width / 2))).toBeLessThanOrEqual(1);
         expect(Math.abs(collapseAlignment.ripple.y + collapseAlignment.ripple.height / 2 - (collapseAlignment.control.y + collapseAlignment.control.height / 2))).toBeLessThanOrEqual(1);
       }
       await page.screenshot({path: testInfo.outputPath(`group-call-minimize-hover-${theme}-${viewport.width}.png`), fullPage: false});
    const controlsTop = await page.locator('.group-call-content').evaluate(element => {
      const content = element as HTMLElement;
      content.scrollTop = 0;
      const bounds = content.getBoundingClientRect();
      const selectors = Array.from(element.querySelectorAll<HTMLElement>('.group-call-devices [role="combobox"]')).map(select => select.getBoundingClientRect());
      const actions = document.querySelector<HTMLElement>('.group-call-actions')?.getBoundingClientRect();
      return {scrollTop: content.scrollTop, scrollHeight: content.scrollHeight, clientHeight: content.clientHeight, bounds, selectors, actions};
    });
    expect(controlsTop.scrollTop).toBe(0);
    expect(controlsTop.selectors).toHaveLength(3);
    expect(controlsTop.selectors[0].top).toBeGreaterThanOrEqual(controlsTop.bounds.top - 1);
    await page.screenshot({path: testInfo.outputPath(`group-call-${theme}-${viewport.width}-controls-top.png`), fullPage: false, timeout: 15_000});
       for (const [label, target] of [['Hangup', page.getByRole('button', {name: 'Leave or end group call', exact: true})], ['Minimize group call', page.getByRole('button', {name: 'Minimize group call'})]] as const) {
        await page.mouse.move(0, 0);
        await page.keyboard.press('Tab');
        await target.focus();
       const focusStyle = await target.evaluate(button => ({visible: button.matches(':focus-visible'), outline: getComputedStyle(button).outlineStyle, width: getComputedStyle(button).outlineWidth}));
       expect(focusStyle.visible && focusStyle.outline !== 'none' && Number.parseFloat(focusStyle.width) >= 2, `${theme}/${viewport.width} focus ${JSON.stringify(focusStyle)}`).toBeTruthy();
        if (label === 'Hangup') {
          await page.screenshot({path: testInfo.outputPath(`group-call-leave-focus-${theme}-${viewport.width}.png`), fullPage: false});
        }
        if (label === 'Minimize group call') {
          await page.screenshot({path: testInfo.outputPath(`group-call-collapse-focus-${theme}-${viewport.width}.png`), fullPage: false});
       }
     }
    expect(metrics.iconActions).toHaveLength(3);
    expect(metrics.iconActions[0].right).toBeLessThanOrEqual(metrics.iconActions[1].left + 1);
    expect(metrics.iconActions[0].width).toBeGreaterThanOrEqual(44);
    expect(metrics.iconActions[1].height).toBeGreaterThanOrEqual(44);
   const controlsEnd = await page.locator('.group-call-content').evaluate(element => {
     const content = element as HTMLElement;
     content.scrollTop = content.scrollHeight;
     const contentRect = content.getBoundingClientRect();
     const selectors = Array.from(content.querySelectorAll<HTMLElement>('[role="combobox"]')).map(select => select.getBoundingClientRect());
     const actionRow = document.querySelector<HTMLElement>('.group-call-actions');
     const actionRect = actionRow?.getBoundingClientRect();
     const iconActions = Array.from(actionRow?.querySelectorAll<HTMLElement>('.call-presentation-icon-actions button') || []).map(button => button.getBoundingClientRect());
     return {scrollTop: content.scrollTop, scrollHeight: content.scrollHeight, clientHeight: content.clientHeight, contentRect, selectors, actionRect, iconActions};
   });
   expect(controlsEnd.scrollTop + controlsEnd.clientHeight).toBeGreaterThanOrEqual(controlsEnd.scrollHeight - 1);
     expect(controlsEnd.selectors).toHaveLength(3);
     const lastSelector = controlsEnd.selectors[controlsEnd.selectors.length - 1];
     expect(lastSelector.top).toBeGreaterThanOrEqual(controlsEnd.contentRect.top - 1);
    expect(lastSelector.bottom).toBeLessThanOrEqual(controlsEnd.contentRect.bottom + 1);
    expect(lastSelector.bottom).toBeLessThanOrEqual(controlsEnd.actionRect?.top ?? 0);
   expect(controlsEnd.actionRect).toBeDefined();
   expect(controlsEnd.actionRect?.top).toBeGreaterThanOrEqual(controlsEnd.contentRect.bottom - 1);
       expect(controlsEnd.iconActions).toHaveLength(3);
       expect(metrics.activeControlRow?.left).toBeGreaterThanOrEqual(metrics.card.rect.left - 1);
       expect(metrics.activeControlRow?.right).toBeLessThanOrEqual(metrics.card.rect.right + 1);
       const activeButtons = await panel.locator('.group-call-active-controls > button, .group-call-active-controls app-call-icon-actions button').evaluateAll(buttons => buttons.map(button => {
         const rect = button.getBoundingClientRect();
         return {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height};
       }));
       expect(activeButtons).toHaveLength(3);
       for (const [index, button] of activeButtons.entries()) {
         if (index > 0) expect(activeButtons[index - 1].right).toBeLessThanOrEqual(button.left + 1);
         expect(button.width).toBeGreaterThanOrEqual(44);
         expect(button.height).toBeGreaterThanOrEqual(44);
         expect(button.top).toBeGreaterThanOrEqual(metrics.activeControlRow?.top ?? 0);
         expect(button.bottom).toBeLessThanOrEqual(metrics.activeControlRow?.bottom ?? 0);
       }
   for (const button of controlsEnd.iconActions) {
     expect(button.top).toBeGreaterThanOrEqual(controlsEnd.actionRect?.top || 0);
     expect(button.bottom).toBeLessThanOrEqual((controlsEnd.actionRect?.bottom || 0) + 1);
     expect(button.bottom).toBeLessThanOrEqual(viewport.height + 1);
   }
   await page.screenshot({path: testInfo.outputPath(`group-call-${theme}-${viewport.width}-controls-end.png`), fullPage: false, timeout: 15_000});
   if (theme === 'light') {
     expect(metrics.card.background).toBe('rgb(255, 255, 255)');
     expect(metrics.card.color).toBe('rgb(23, 32, 51)');
     expect(metrics.select.background).toBe('rgb(255, 255, 255)');
     expect(metrics.select.color).toBe('rgb(23, 32, 51)');
      expect(metrics.select.text).toBe('rgb(23, 32, 51)');
      expect(metrics.action.background).toBe('rgb(244, 246, 239)');
      expect(metrics.action.color).not.toBe(metrics.action.background);
      await expect(page.locator('.stage-messages-toggle')).toHaveCSS('border-top-width', '0px');
   }
  await page.screenshot({path: testInfo.outputPath(`group-call-${theme}-${viewport.width}.png`), fullPage: false, timeout: 15_000});
  await expect(page.locator('app-header .topbar')).toHaveCount(0);
  if (viewport.width === 1440) {
    await showAccount(page);
    await checkAccountLayout(page, testInfo, `group-call-profile-${theme}-${viewport.width}`);
    const restore = page.getByRole('button', {name: /Return to group call/});
    await expect(restore).toHaveCount(1);
    await expect(page.locator('.group-call-panel')).toBeHidden();
    await restore.click();
    await expect(page.locator('.group-call-panel')).toBeVisible();
  }
  return {surface: metrics.surface, text: metrics.text};
}

async function assertGroupPresentationLayout(page: Page, testInfo: import('@playwright/test').TestInfo, theme: 'light' | 'dark', viewport: {width: number; height: number}): Promise<void> {
  await page.setViewportSize(viewport);
  await setTheme(page, theme);
  const metrics = await page.locator('.group-call-panel').evaluate(panel => {
    const card = panel.matches('.group-call-card') ? panel : panel.querySelector<HTMLElement>('.group-call-card');
    const sharedHost = panel.closest<HTMLElement>('app-call-surface-frame');
    const content = panel.querySelector<HTMLElement>('.group-call-content');
    const stage = panel.querySelector<HTMLElement>('.group-call-presentation');
    const stageContent = stage?.parentElement;
    const video = panel.querySelector<HTMLVideoElement>('.group-presentation');
    const firstSelector = panel.querySelector<HTMLElement>('.group-call-devices [role="combobox"]');
    const audioToggle = panel.querySelector<HTMLElement>('.share-audio-toggle');
    const rect = (element: HTMLElement | null) => {
      const bounds = element?.getBoundingClientRect();
      return bounds ? {left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom, width: bounds.width, height: bounds.height} : undefined;
    };
    const deviceLabels = Array.from(panel.querySelectorAll<HTMLElement>('.group-call-devices .call-control > span')).map(rect);
    const inside = (parent: HTMLElement | null, child: HTMLElement | null) => {
      if (!parent || !child) return false;
      const parentRect = parent.getBoundingClientRect();
      const childRect = child.getBoundingClientRect();
      return childRect.left >= parentRect.left - 1 && childRect.right <= parentRect.right + 1 && childRect.top >= parentRect.top - 1 && childRect.bottom <= parentRect.bottom + 1;
    };
    if (content) content.scrollTop = 0;
    const selectors = Array.from(panel.querySelectorAll<HTMLElement>('.group-call-devices [role="combobox"]')).map(rect);
    return {
      document: {scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth},
      sharedSurface: sharedHost ? (() => { const hostStyle = getComputedStyle(sharedHost); const cardStyle = getComputedStyle(panel); const hostRect = sharedHost.getBoundingClientRect(); const cardRect = panel.getBoundingClientRect(); const probe = document.createElement('div'); probe.style.backgroundColor = 'var(--chat-canvas)'; document.body.append(probe); const canvas = getComputedStyle(probe).backgroundColor; probe.remove(); const cardProbe = document.createElement('div'); cardProbe.style.backgroundColor = 'var(--chat-surface)'; panel.append(cardProbe); const surface = getComputedStyle(cardProbe).backgroundColor; cardProbe.remove(); return {backgroundColor: hostStyle.backgroundColor, backgroundImage: hostStyle.backgroundImage, cardBackground: cardStyle.backgroundColor, canvas, surface, contained: cardRect.left >= hostRect.left - 1 && cardRect.right <= hostRect.right + 1 && cardRect.top >= hostRect.top - 1 && cardRect.bottom <= hostRect.bottom + 1, scrollWidth: sharedHost.scrollWidth, clientWidth: sharedHost.clientWidth}; })() : undefined,
      card: rect(card), cardStyle: card ? {width: getComputedStyle(card).width, radius: getComputedStyle(card).borderTopLeftRadius, padding: getComputedStyle(card).padding, sharedWidth: getComputedStyle(card).getPropertyValue('--zwei-call-card-max-width').trim(), sharedHeight: getComputedStyle(card).getPropertyValue('--zwei-call-card-height').trim(), sharedPadding: getComputedStyle(card).getPropertyValue('--zwei-call-card-padding').trim(), sharedRadius: getComputedStyle(card).getPropertyValue('--zwei-call-card-radius').trim()} : undefined, content: rect(content), actions: rect(panel.querySelector<HTMLElement>('.group-call-actions')), stage: rect(stage), stageVideoMaxHeight: video ? getComputedStyle(video).maxHeight : '', video: rect(video), firstSelector: rect(firstSelector), selectors, audioToggle: rect(audioToggle), deviceLabels,
      scroll: content ? {scrollTop: content.scrollTop, scrollHeight: content.scrollHeight, clientHeight: content.clientHeight, scrollWidth: content.scrollWidth, clientWidth: content.clientWidth} : undefined,
       stageInContent: !!content && stageContent?.classList.contains('group-call-content-inner') === true && stageContent?.parentElement === content,
      stageWithinScrollContent: !!content && !!stage && stage.getBoundingClientRect().top - content.getBoundingClientRect().top + content.scrollTop + stage.getBoundingClientRect().height <= content.scrollHeight + 1,
      stageHorizontalContainment: !!content && !!stage && stage.getBoundingClientRect().left >= content.getBoundingClientRect().left - 1 && stage.getBoundingClientRect().right <= content.getBoundingClientRect().right + 1,
      videoInStage: inside(stage, video),
      stageBackground: stage ? getComputedStyle(stage).backgroundColor : '',
      videoObjectFit: video ? getComputedStyle(video).objectFit : '',
    };
  });
  expect(metrics.document.scrollWidth, JSON.stringify({theme, viewport, metrics})).toBeLessThanOrEqual(metrics.document.clientWidth + 1);
  expect(metrics.scroll).toBeDefined();
  expect(metrics.scroll?.scrollWidth).toBeLessThanOrEqual((metrics.scroll?.clientWidth ?? 0) + 1);
  expect(metrics.stage, `${theme}/${viewport.width}px presentation stage missing`).toBeDefined();
  expect(metrics.video, `${theme}/${viewport.width}px presentation video missing`).toBeDefined();
  expect(metrics.stageInContent, JSON.stringify({theme, viewport, metrics})).toBeTruthy();
  expect(metrics.stageWithinScrollContent, JSON.stringify({theme, viewport, metrics})).toBeTruthy();
  expect(metrics.stageHorizontalContainment, JSON.stringify({theme, viewport, metrics})).toBeTruthy();
  expect(metrics.videoInStage, JSON.stringify({theme, viewport, metrics})).toBeTruthy();
  expect(metrics.stage?.width).toBeGreaterThan(0);
  expect(metrics.stage?.height).toBeGreaterThan(0);
  expect(metrics.content?.bottom).toBeLessThanOrEqual((metrics.actions?.top ?? 0) + 1);
  expect(metrics.selectors).toHaveLength(3);
  expect(metrics.scroll?.scrollHeight ?? 0).toBeGreaterThanOrEqual(metrics.scroll?.clientHeight ?? 0);
  expect(metrics.audioToggle, `${theme}/${viewport.width}px share-audio toggle must remain in the scrollable call content`).toBeDefined();
  if (viewport.width === 390) {
    expect(metrics.firstSelector?.top).toBeGreaterThanOrEqual((metrics.stage?.bottom ?? 0) - 1);
  }
  for (const selector of metrics.selectors) {
    expect(selector.left).toBeGreaterThanOrEqual((metrics.content?.left ?? 0) - 1);
    expect(selector.right).toBeLessThanOrEqual((metrics.content?.right ?? 0) + 1);
  }
  expect(metrics.actions?.bottom).toBeLessThanOrEqual(viewport.height + 1);
  expect(metrics.videoObjectFit).toBe('contain');
  expect(metrics.cardStyle?.sharedWidth).toBe('100%');
  expect(metrics.cardStyle?.sharedHeight).toBe('100%');
  expect(metrics.cardStyle?.radius).toBe('0px');
  expect(Number.parseFloat(metrics.cardStyle?.width ?? '0')).toBeLessThanOrEqual(viewport.width);
  expect(metrics.sharedSurface?.backgroundImage).toBe('none');
  expect(metrics.sharedSurface?.backgroundColor).toBe(metrics.sharedSurface?.cardBackground);
  expect(metrics.sharedSurface?.cardBackground).toBe(metrics.sharedSurface?.surface);
  expect(metrics.sharedSurface?.contained).toBe(true);
  expect(metrics.sharedSurface?.scrollWidth).toBeLessThanOrEqual((metrics.sharedSurface?.clientWidth ?? 0) + 1);
  expect(metrics.stage?.height).toBeGreaterThanOrEqual(viewport.width <= 760 ? 140 : 180);
  expect(metrics.stage?.height).toBeLessThanOrEqual(viewport.width <= 760 ? 190 : 280);
  expect(metrics.stageVideoMaxHeight).toBe('none');
  expect(metrics.stageBackground).not.toBe('rgba(0, 0, 0, 0)');
  await expect(page.locator('.group-call-presentation-heading')).toContainText('Shared presentation');
  await page.screenshot({path: testInfo.outputPath(`group-call-presentation-${theme}-${viewport.width}-top.png`), fullPage: false, timeout: 15_000});
  const endMetrics = await page.locator('.group-call-content').evaluate(async element => {
    const content = element as HTMLElement;
    content.scrollTop = content.scrollHeight;
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const contentRect = content.getBoundingClientRect();
    const selectors = Array.from(content.querySelectorAll<HTMLElement>('.group-call-devices [role="combobox"]')).map(selector => {
      const bounds = selector.getBoundingClientRect();
      return {top: bounds.top, bottom: bounds.bottom, left: bounds.left, right: bounds.right};
    });
    const audioToggle = content.querySelector<HTMLElement>('.share-audio-toggle')?.getBoundingClientRect();
    const actions = document.querySelector<HTMLElement>('.group-call-actions')?.getBoundingClientRect();
    return {scrollTop: content.scrollTop, scrollHeight: content.scrollHeight, clientHeight: content.clientHeight, scrollWidth: content.scrollWidth, clientWidth: content.clientWidth, contentTop: contentRect.top, contentBottom: contentRect.bottom, selectors, audioToggle: audioToggle ? {top: audioToggle.top, bottom: audioToggle.bottom, left: audioToggle.left, right: audioToggle.right} : undefined, actions: actions ? {top: actions.top, bottom: actions.bottom} : undefined};
  });
  expect(endMetrics.scrollTop + endMetrics.clientHeight).toBeGreaterThanOrEqual(endMetrics.scrollHeight - 1);
  expect(endMetrics.scrollWidth).toBeLessThanOrEqual(endMetrics.clientWidth + 1);
  expect(endMetrics.selectors).toHaveLength(3);
  for (const [index, selector] of endMetrics.selectors.entries()) {
    expect(selector.top, `${theme}/${viewport.width}px selector ${index} clipped at content top: ${JSON.stringify({endMetrics, metrics})}`).toBeGreaterThanOrEqual(endMetrics.contentTop - 1);
    expect(selector.bottom, `${theme}/${viewport.width}px selector ${index} clipped at content end: ${JSON.stringify({endMetrics, metrics})}`).toBeLessThanOrEqual(endMetrics.contentBottom + 1);
    expect(selector.bottom, `${theme}/${viewport.width}px selector ${index} overlaps actions: ${JSON.stringify({endMetrics, metrics})}`).toBeLessThanOrEqual(endMetrics.actions?.top ?? 0);
  }
  expect(endMetrics.selectors.at(-1)).toBeDefined();
  expect(endMetrics.audioToggle, `${theme}/${viewport.width}px end-state share-audio toggle missing`).toBeDefined();
  expect(endMetrics.audioToggle?.top).toBeGreaterThanOrEqual(metrics.content?.top ?? 0);
  expect(endMetrics.audioToggle?.bottom, `${theme}/${viewport.width}px end-state share-audio clipping: ${JSON.stringify({endMetrics, metrics})}`).toBeLessThanOrEqual(endMetrics.contentBottom + 1);
  expect(endMetrics.audioToggle?.bottom, `${theme}/${viewport.width}px end-state share-audio overlaps actions: ${JSON.stringify({endMetrics, metrics})}`).toBeLessThanOrEqual(endMetrics.actions?.top ?? 0);
  await page.screenshot({path: testInfo.outputPath(`group-call-presentation-${theme}-${viewport.width}-end.png`), fullPage: false, timeout: 15_000});
}

async function setKeyboardViewport(page: Page, height: number | null): Promise<void> {
  await page.evaluate(value => {
    const viewport = window.visualViewport!;
    if (value === null) Reflect.deleteProperty(viewport, 'height');
    else Object.defineProperty(viewport, 'height', {configurable: true, value});
    viewport.dispatchEvent(new Event('resize'));
  }, height);
}

test('four group call participants can turn their cameras on independently', async ({browser}, testInfo) => {
  // Leave room for the final call-history checks after four browsers and the screenshot matrix run in CI.
  test.setTimeout(180_000);
  const people = ['a', 'b', 'c', 'd'].map(letter => ({name: `Camera ${letter.toUpperCase()}`, email: uniqueEmail(`camera-${letter}`)}));
  const contexts = await Promise.all(people.map((_, index) =>
    browser.newContext({viewport: index === 3 ? {width: 390, height: 844} : {width: 1440, height: 900}})));
  const pages = await Promise.all(contexts.map(context => context.newPage()));
  const [owner, , departing, lateJoiner] = pages;
  try {
    // Keep four simultaneous camera sources independent of Chromium's fake
    // capture device; the call still sends and receives real WebRTC tracks.
    await Promise.all(pages.map((page, index) =>
      installDeterministicGroupMedia(page, ['#15803d', '#2563eb', '#8b5cf6', '#b84a3a'][index], true)));
    for (const [index, person] of people.entries()) await register(pages[index], person.email, person.name);
    const token = await authenticatedToken(contexts[0], people[0].email, 'group-camera');
    const members = await Promise.all(people.slice(1).map(person => userID(contexts[0], token, person.email)));
    const created = await contexts[0].request.post(`${chatBase}/api/chat/groups`, {
      headers: {Authorization: `${token.token_type} ${token.access_token}`},
      data: {name: 'Group camera room', member_ids: members},
    });
    expect(created.status()).toBe(201);
    for (const page of pages) {
      await reloadSession(page);
      await page.locator('.person-option').filter({hasText: 'Group camera room'}).click();
    }
    await setTheme(owner, 'dark');
    await setTheme(lateJoiner, 'light');
    await owner.getByRole('button', {name: 'Start group video call'}).click();
    await expectCameraFrame(owner, 'You');
    const previewFits = await owner.locator('app-call-camera-tiles figure').first().evaluate(tile => {
      const scroller = tile.closest('.group-call-content');
      if (!scroller) return false;
      const preview = tile.getBoundingClientRect();
      const body = scroller.getBoundingClientRect();
      return preview.top >= body.top && preview.bottom <= body.bottom;
    });
    expect(previewFits, 'The entire camera tile should fit above the group call controls').toBe(true);
    for (const theme of ['light', 'dark'] as const) {
      await owner.setViewportSize({width: 699, height: 828});
      await setTheme(owner, theme);
      await expect.poll(() => owner.locator('.group-call-content').evaluate(body => {
        const video = body.querySelector('video');
        const frame = video?.getBoundingClientRect();
        const bar = document.querySelector('.group-call-actions')?.getBoundingClientRect();
        const box = body.getBoundingClientRect();
        return !!video && !!frame && !!bar && getComputedStyle(video).objectFit === 'contain' &&
          frame.height > box.height * .8 && frame.top >= box.top && frame.bottom <= bar.top &&
          bar.bottom <= innerHeight && body.scrollWidth <= body.clientWidth;
      })).toBe(true);
      await owner.screenshot({path: testInfo.outputPath(`single-camera-${theme}-699.png`)});
    }
    await owner.setViewportSize({width: 1440, height: 900});
    // The owner's first remote frame only proves one direction of one peer
    // connection. Require the current mesh to stream both ways before adding
    // the next set of negotiations.
    for (const [index, page] of pages.slice(1).entries()) {
      await page.getByRole('button', {name: 'Join with video'}).click();
      const joined = pages.slice(0, index + 2);
      await Promise.all(joined.map(async (viewer, viewerIndex) => {
        for (const [peerIndex, person] of people.slice(0, joined.length).entries()) {
          await expectCameraFrame(viewer, peerIndex === viewerIndex ? 'You' : person.name);
        }
        await expect(viewer.locator('.group-presentation')).toHaveCount(0);
      }));
    }
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(owner, theme);
      for (const [width, height, gridWidth, gridHeight] of [[1090, 826, 396, 674], [1440, 826, 614, 660],
        [699, 826, 682, 679], [390, 844, 373, 698]]) {
        await owner.setViewportSize({width, height});
        const grid = owner.locator('.group-call-camera-focused .camera-tiles');
        await expect(owner.locator('.stage-messages-toggle')).toHaveAttribute('aria-expanded', String(width > 760));
        if (width > 760) {
          await expect(owner.getByRole('textbox', {name: 'Message', exact: true})).toHaveAttribute('placeholder', 'Message…');
          const more = owner.getByRole('button', {name: 'More group call actions'});
          await more.click();
          const menu = owner.getByRole('dialog', {name: 'Group call actions'});
          await expect(menu.getByRole('button', {name: 'Hide chats'})).toBeVisible();
          await expect(menu.getByRole('button', {name: 'Focus call'})).toBeVisible();
          if (width === 1090) {
            await menu.getByRole('button', {name: 'Calls', exact: true}).click();
            await expect(owner.getByRole('region', {name: 'Recent calls'})).toBeVisible();
            await expect(owner.getByRole('button', {name: /Return to group call/})).toHaveCount(1);
            await owner.getByRole('button', {name: /Return to group call/}).click();
            await expect(grid.locator('figure')).toHaveCount(4);
            await owner.getByRole('button', {name: 'Minimize group call'}).click();
            await owner.getByRole('button', {name: 'More chat actions'}).click();
            await owner.getByRole('dialog', {name: 'Chat actions'}).getByRole('button', {name: 'Profile & settings'}).click();
            await expect(owner.locator('app-profile')).toBeVisible();
            await expect(owner.getByRole('button', {name: /Return to group call/})).toHaveCount(1);
            await owner.getByRole('button', {name: 'Edit profile', exact: true}).click();
            const editProfile = owner.getByRole('dialog', {name: 'Edit profile'});
            const picker = editProfile.locator('.picture-picker');
            await expect(picker.getByText('Choose picture')).toBeVisible();
            expect(await picker.evaluate(el => el.getBoundingClientRect().height >= 44 && el.scrollWidth <= el.clientWidth)).toBe(true);
            await owner.screenshot({path: testInfo.outputPath(`profile-edit-during-call-${theme}-${width}.png`)});
            await owner.keyboard.press('Escape');
            await owner.getByRole('button', {name: /Return to group call/}).click();
            await expect(grid.locator('figure')).toHaveCount(4);
            await more.click();
          }
          await owner.keyboard.press('Escape');
          await expect(more).toBeFocused();
          await owner.mouse.move(0, 0);
        }
        await expect(grid.locator('figure')).toHaveCount(4);
        await expect.poll(() => grid.evaluate((el, size) => {
          const box = el.getBoundingClientRect();
          const bar = document.querySelector('.group-call-actions')!.getBoundingClientRect();
          const rail = document.querySelector('.conversation-rail')!.getBoundingClientRect();
          const thread = document.querySelector('.call-thread')!.getBoundingClientRect();
          const toolbar = document.querySelector('.video-toolbar')!.getBoundingClientRect();
          const fits = Math.abs(box.width - size.gridWidth) < 12 && Math.abs(box.height - size.gridHeight) < 18 &&
            Math.abs(toolbar.height - (innerWidth > 760 ? 74 : 67)) <= 2 &&
            (innerWidth <= 760 || (rail.width >= 280 && rail.right <= box.left && thread.left >= box.right)) &&
            document.documentElement.scrollWidth <= innerWidth && box.bottom <= bar.top && bar.bottom <= innerHeight &&
            [...el.querySelectorAll('figure')].every(tile => {
              const rect = tile.getBoundingClientRect();
              const name = tile.querySelector('figcaption')!.getBoundingClientRect();
              return name.bottom <= rect.bottom && name.top >= rect.top && rect.bottom <= box.bottom + 1;
            });
          return fits ? 'fits' : JSON.stringify({box, bar, rail, thread, toolbar, width: document.documentElement.scrollWidth});
        }, {gridWidth, gridHeight}), `${theme} ${width}×${height}`).toBe('fits');
        await owner.screenshot({path: testInfo.outputPath(`grove-group-${theme}-${width}x${height}.png`)});
        if (width <= 760) {
          await owner.getByRole('button', {name: 'Show messages', exact: true}).click();
          await expect.poll(() => grid.evaluate(el => el.getBoundingClientRect().height)).toBeCloseTo(width === 699 ? 226 : 234, -1);
          await expect(owner.locator('.call-thread')).toBeInViewport({ratio: 1});
          await owner.screenshot({path: testInfo.outputPath(`grove-split-${theme}-${width}x${height}.png`)});
          await owner.getByRole('button', {name: 'Focus call', exact: true}).click();
        }
      }
    }
    await owner.setViewportSize({width: 1440, height: 900});
    await expect(owner.locator('.stage-messages-toggle')).toHaveAttribute('aria-expanded', 'true');
    for (const [page, artifact] of [[owner, 'desktop-dark'], [lateJoiner, 'mobile-light']] as const) {
      const bounds = await page.locator('app-call-camera-tiles').evaluate(element => {
        const column = element.getBoundingClientRect();
        const tiles = Array.from(element.querySelectorAll('figure'), tile => tile.getBoundingClientRect());
        return {column: {left: column.left, right: column.right}, tiles: tiles.map(tile => ({left: tile.left, right: tile.right})),
          scrollWidth: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth};
      });
      expect(bounds.scrollWidth).toBeLessThanOrEqual(bounds.viewport);
      for (const tile of bounds.tiles) {
        expect(tile.left).toBeGreaterThanOrEqual(bounds.column.left - 1);
        expect(tile.right).toBeLessThanOrEqual(bounds.column.right + 1);
      }
      await page.screenshot({path: testInfo.outputPath(`group-cameras-${artifact}.png`)});
      const settings = page.getByRole('button', {name: 'More call options', exact: true});
      await expect(page.locator('.group-call-roster')).toBeHidden();
      await expect(page.locator('.group-call-support')).toBeHidden();
      if (page === lateJoiner) {
        await expect(page.locator('.group-call-card .zwei-call-frame-header')).toBeHidden();
        await expect(page.getByRole('button', {name: 'Minimize group call'})).toBeInViewport();
        const row = await page.locator('.group-call-actions button:visible').evaluateAll(nodes =>
          nodes.map(node => node.getBoundingClientRect().toJSON()).sort((a, b) => a.left - b.left));
        expect(row).toHaveLength(6);
        for (const [index, control] of row.entries()) {
          expect(control.width).toBeGreaterThanOrEqual(44);
          expect(control.height).toBeGreaterThanOrEqual(44);
          expect(control.left).toBeGreaterThanOrEqual(index ? row[index - 1].right : 0);
          expect(control.right).toBeLessThanOrEqual(390);
          expect(Math.abs(control.top - row[0].top)).toBeLessThanOrEqual(2);
        }
      }
      await settings.click();
      await expect(settings).toHaveAttribute('aria-expanded', 'true');
      await expect(page.getByRole('button', {name: 'Copy support reference'}).first()).toBeVisible();
      await expect(page.locator('.group-call-devices [role=combobox]').first()).toBeInViewport();
      await page.screenshot({path: testInfo.outputPath(`group-devices-${artifact}.png`)});
      await page.keyboard.press('Escape');
      await expect(settings).toHaveAttribute('aria-expanded', 'false');
      await expect(settings).toBeFocused();
      const focus = page.getByRole('button', {name: 'Focus You', exact: true});
      await focus.click();
      await expect(page.locator('.camera-tiles figure:visible')).toHaveCount(1);
      await focus.click();
      await expect(page.locator('.camera-tiles figure:visible')).toHaveCount(4);
      const toolbar = page.locator('.video-toolbar');
      if (page === lateJoiner) await page.getByRole('button', {name: 'Show messages', exact: true}).click();
      const draft = page.locator('.composer textarea');
      await draft.fill('During the call');
      const camera = page.locator('.camera-tiles video').first();
      const stream = await camera.evaluateHandle((node: HTMLVideoElement) => node.srcObject);
      const stage = await page.locator('.stage-column').boundingBox();
      const thread = await page.locator('.call-thread').boundingBox();
      expect(stage && thread && (page === lateJoiner ? stage.y + stage.height <= thread.y + 1 :
        stage.x + stage.width <= thread.x + 1)).toBe(true);
      await page.screenshot({path: testInfo.outputPath(`split-${artifact}.png`)});
      expect(await page.locator('.group-call-content').evaluate(body => {
        const bounds = body.getBoundingClientRect();
        return Array.from(body.querySelectorAll('figure')).every(tile => {
          const rect = tile.getBoundingClientRect();
          return rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1;
        });
      })).toBe(true);
      await page.getByRole('button', {name: 'Focus call', exact: true}).click();
      await expect(draft).toBeHidden();
      await page.getByRole('button', {name: 'Show messages', exact: true}).click();
      await expect(draft).toHaveValue('During the call');
      expect(await camera.evaluate((node: HTMLVideoElement, original) => node.srcObject === original, stream)).toBe(true);
      await stream.dispose();
      if (page === lateJoiner) {
        await draft.click();
        await expect(draft).toBeFocused();
        await setKeyboardViewport(page, 448);
        const restore = toolbar.getByRole('button', {name: 'Restore video'});
        await expect(restore).toBeVisible();
        await expect(page.locator('.stage-column')).toBeHidden();
        await toolbar.getByRole('button', {name: 'Mute', exact: true}).click();
        await toolbar.getByRole('button', {name: 'Unmute', exact: true}).click();
        await expect(toolbar.getByRole('button', {name: 'Leave', exact: true})).toBeVisible();
        const controls = await toolbar.locator('button:visible').evaluateAll(nodes =>
          nodes.map(node => node.getBoundingClientRect().toJSON()));
        expect(controls).toHaveLength(3);
        for (const [index, control] of controls.entries()) {
          expect(control.height).toBeGreaterThanOrEqual(44);
          expect(control.left).toBeGreaterThanOrEqual(index ? controls[index - 1].right : 0);
          expect(control.right).toBeLessThanOrEqual(390);
        }
        expect(await draft.evaluate(node => node.getBoundingClientRect().bottom)).toBeLessThanOrEqual(448);
        await page.screenshot({path: testInfo.outputPath('group-typing.png'), clip: {x: 0, y: 0, width: 390, height: 448}});
        await restore.click();
        await setKeyboardViewport(page, null);
        await expectCameraFrame(page, 'You');
        await page.getByRole('button', {name: 'Show messages', exact: true}).click();
        await expect(draft).toHaveValue('During the call');
        await page.getByRole('button', {name: 'Focus call', exact: true}).click();
      }
    }
    const focused = owner.getByRole('button', {name: 'Focus Camera D', exact: true});
    for (const page of pages) {
      await expect(page.locator('.group-call-panel')).not.toContainText('A participant connection failed');
      await expect(page.locator('.camera-tiles video')).toHaveCount(4);
    }
    await focused.click();
    for (const page of pages) await page.getByRole('button', {name: 'Turn camera off'}).click();
    for (const page of [owner, lateJoiner]) await expect(page.locator('.camera-tiles video')).toHaveCount(0);
    await expect(focused).toHaveAttribute('aria-pressed', 'true');
    await owner.getByRole('button', {name: 'Minimize group call'}).click();
    await owner.getByRole('button', {name: 'Return to group call'}).click();
    await expect(focused).toHaveAttribute('aria-pressed', 'true');
    await expect(owner.locator('.camera-tiles .camera-off:visible')).toHaveCount(1);
    await focused.click();
    for (const [page, artifact] of [[owner, 'desktop-dark'], [lateJoiner, 'mobile-light'],
      [owner, 'desktop-light'], [lateJoiner, 'mobile-dark']] as const) {
      await setTheme(page, artifact.endsWith('light') ? 'light' : 'dark');
      const body = page.locator('.group-call-content');
      await body.evaluate(element => { element.scrollTop = 0; });
      await expect(page.locator('.video-toolbar')).toBeVisible();
      await expect(page.locator('.camera-tiles .camera-off:visible')).toHaveCount(4);
      for (const avatar of await page.locator('.camera-off:visible app-avatar').all()) {
        expect(await avatar.evaluate(el => {
          const box = el.getBoundingClientRect();
          const tile = el.parentElement!.getBoundingClientRect();
          return box.width >= 24 && box.height >= 24 && box.top >= tile.top - 1 && box.bottom <= tile.bottom + 1;
        })).toBe(true);
      }
      const fits = await page.locator('.group-call-content').evaluate(body => {
        const viewport = body.getBoundingClientRect();
        const footer = body.closest('.group-call-card')?.querySelector('.zwei-call-frame-footer')?.getBoundingClientRect();
        const grid = body.querySelector('.camera-tiles');
        return grid && getComputedStyle(grid).display === 'grid' && body.scrollWidth <= body.clientWidth &&
          document.documentElement.scrollWidth <= innerWidth && footer && footer.bottom <= innerHeight &&
          Array.from(grid.querySelectorAll('figure')).every(tile => {
            const rect = tile.getBoundingClientRect();
            const button = tile.querySelector('button')?.getBoundingClientRect();
            return button && button.height >= 44 && button.bottom <= rect.bottom + 1 &&
              rect.top >= viewport.top - 1 && rect.bottom <= Math.min(footer.top, viewport.bottom) + 1 &&
              rect.left >= viewport.left - 1 && rect.right <= viewport.right + 1;
          });
      });
      expect(fits, artifact).toBe(true);
      await page.screenshot({path: testInfo.outputPath(`group-cameras-off-${artifact}.png`)});
      const more = page.getByRole('button', {name: 'More call options'});
      await more.click();
      const chips = body.locator('.group-call-participants span');
      await expect(chips).toHaveCount(4);
      for (const label of [body.locator('.camera-off').first(), chips.first()]) {
        expect((await measureRenderedTextContrastAtSurface(label)).ratio, artifact).toBeGreaterThanOrEqual(4.5);
      }
      const layout = await body.evaluate(element => {
        const viewport = element.getBoundingClientRect();
        const footer = element.closest('.group-call-card')?.querySelector('.zwei-call-frame-footer')?.getBoundingClientRect();
        const contained = (item: Element) => {
          const box = item.getBoundingClientRect();
          return !!footer && box.height > 0 && box.top >= viewport.top - 1 &&
            box.bottom <= Math.min(footer.top, viewport.bottom) + 1 &&
            box.left >= viewport.left - 1 && box.right <= viewport.right + 1 &&
            item.scrollWidth <= item.clientWidth + 1;
        };
        const participants = Array.from(element.querySelectorAll('.group-call-participants span'));
        const startFits = participants.every(contained);
        element.scrollTop = element.scrollHeight;
        const controls = Array.from(element.querySelectorAll('.group-call-devices [role="combobox"], .share-audio-toggle'));
        return {startFits, endFits: participants.every(contained), controlsFit: controls.length === 4 && controls.every(contained),
          scrollTop: element.scrollTop, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight,
          scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, footerTop: footer?.top,
          chips: participants.map(item => item.getBoundingClientRect().toJSON())};
      });
      await page.screenshot({path: testInfo.outputPath(`group-cameras-off-${artifact}-end.png`)});
      const context = `${artifact} ${JSON.stringify(layout)}`;
      expect(layout.scrollTop + layout.clientHeight, context).toBeGreaterThanOrEqual(layout.scrollHeight - 1);
      expect(layout.scrollWidth, context).toBeLessThanOrEqual(layout.clientWidth + 1);
      expect(layout.endFits, context).toBe(true);
      expect(layout.controlsFit, context).toBe(true);
      expect(layout.startFits, context).toBe(true);
      await body.evaluate(element => { element.scrollTop = 0; });
      await more.click();
    }
    await setTheme(owner, 'dark');
    await setTheme(lateJoiner, 'light');
    for (const [index, page] of pages.entries()) {
      await page.getByRole('button', {name: 'Turn camera on'}).click();
      await expectCameraFrame(page, 'You');
      if (page !== owner) await expectCameraFrame(owner, people[index].name);
    }
    await departing.setViewportSize({width: 390, height: 844});
    await departing.getByRole('button', {name: 'Show messages', exact: true}).click();
    await departing.locator('.composer textarea').click();
    await expect(departing.locator('.composer textarea')).toBeFocused();
    await setKeyboardViewport(departing, 448);
    await departing.locator('.video-toolbar').getByRole('button', {name: 'Leave', exact: true}).click();
    await setKeyboardViewport(departing, null);
    await expect(owner.locator('app-call-camera-tiles video')).toHaveCount(3);
    await focused.click();
    await owner.getByRole('button', {name: 'Present screen'}).click();
    const presentation = lateJoiner.locator('.group-presentation');
    await expect(presentation).toBeVisible({timeout: 10_000});
    await expect.poll(() => presentation.evaluate(element => (element as HTMLVideoElement).videoWidth), {timeout: 10_000}).toBeGreaterThan(0);
    await expectCameraFrame(lateJoiner, 'Camera A');
    for (const [page, artifact] of [[owner, 'desktop-dark'], [lateJoiner, 'mobile-light']] as const) {
      await expect(page.locator('app-call-camera-tiles video')).toHaveCount(3);
      const content = page.locator('.group-call-content');
      await content.evaluate(element => { element.scrollTop = 0; });
      const measurePresentation = () => content.evaluate(element => {
        const viewport = element.getBoundingClientRect();
        const footer = element.closest('.group-call-card')?.querySelector('.zwei-call-frame-footer')?.getBoundingClientRect();
        const media = Array.from(element.querySelectorAll('.group-call-presentation, app-call-camera-tiles figure'));
        const screen = element.querySelector('video.group-presentation')!;
        const video = screen.getBoundingClientRect();
        const strip = element.querySelector('.camera-tiles')!.getBoundingClientRect();
        const actions = document.querySelector('.group-call-actions')!.getBoundingClientRect();
        return {
          filled: video.height > 44 && getComputedStyle(screen).objectFit === 'contain' &&
            media[0].getBoundingClientRect().top <= viewport.top + 1 &&
            strip.top >= video.bottom && strip.top - video.bottom <= 12 &&
            strip.bottom <= actions.top && actions.top - strip.bottom <= 12,
          mediaFits: media.length === 4 && media.every(tile => {
            const rect = tile.getBoundingClientRect();
            return rect.top >= viewport.top - 1 && rect.bottom <= viewport.bottom + 1 &&
              rect.left >= viewport.left - 1 && rect.right <= viewport.right + 1;
          }),
          footerFits: !!footer && footer.top >= viewport.bottom - 1 && footer.bottom <= window.innerHeight &&
            actions.bottom <= footer.bottom + 1 && actions.top >= footer.top - 1 &&
            [...document.querySelectorAll('.group-call-actions button')].filter(button => button.checkVisibility()).every(button => {
              const rect = button.getBoundingClientRect();
              return rect.width >= 44 && rect.height >= 44 && rect.left >= 0 && rect.right <= innerWidth &&
                rect.top >= actions.top - 1 && rect.bottom <= actions.bottom + 1;
            }),
        };
      });
      const capturePresentation = async (label: string) => {
        await expect.poll(measurePresentation, {message: label}).toEqual({filled: true, mediaFits: true, footerFits: true});
        await page.screenshot({path: testInfo.outputPath(`three-group-cameras-and-presentation-${label}.png`)});
      };
      await capturePresentation(artifact);
      if (page === lateJoiner) {
        const original = page.viewportSize()!;
        await page.getByRole('button', {name: 'Show messages', exact: true}).click();
        await capturePresentation('mobile-split');
        await page.getByRole('button', {name: 'Focus call', exact: true}).click();
        await page.setViewportSize({width: 699, height: 390});
        await capturePresentation('short');
        await page.getByRole('button', {name: 'Show messages', exact: true}).click();
        await capturePresentation('short-split');
        await page.getByRole('button', {name: 'Focus call', exact: true}).click();
        await page.setViewportSize(original);
      }
      const more = page.getByRole('button', {name: 'More call options'});
      await more.click();
      const quality = page.locator('.group-call-devices .call-quality-trigger');
      await quality.scrollIntoViewIfNeeded();
      const controlsFit = await quality.evaluate(control => {
        const bounds = control.getBoundingClientRect();
        const scroller = control.closest('.group-call-content')?.getBoundingClientRect();
        return !!scroller && bounds.top >= scroller.top - 1 && bounds.bottom <= scroller.bottom + 1;
      });
      expect(controlsFit, `${artifact}: presentation quality remains reachable above the call actions`).toBe(true);
      await page.screenshot({path: testInfo.outputPath(`three-group-cameras-and-presentation-${artifact}-settings.png`)});
      await more.click();
    }
    await owner.getByRole('button', {name: 'Turn camera off'}).click();
    await expect(lateJoiner.locator('app-call-camera-tiles').getByLabel('Camera A camera')).toHaveCount(0);
    await expect(presentation).toBeVisible();
    await expectCameraFrame(lateJoiner, 'Camera B');
    await assertGroupCallAudioConnected(lateJoiner);
    await owner.getByRole('button', {name: 'Stop presenting'}).click();
    await expect(focused).toHaveAttribute('aria-pressed', 'true');
    await owner.getByRole('button', {name: 'Leave or end group call'}).click();
    await owner.getByRole('dialog', {name: 'Leave or end group call?'}).getByRole('button', {name: 'End for everyone'}).click();
    await expect(owner.locator('dialog.grove-confirm').getByRole('button', {name: 'Cancel'})).toBeFocused();
    await owner.locator('dialog.grove-confirm').locator('.confirm-action').click();
    await expect(lateJoiner.locator('app-call-camera-tiles video')).toHaveCount(0);
    const terminalNotice = owner.locator('.chat-terminal-notice');
    await expect(terminalNotice).toContainText('Group call ended.');
    const aligned = await terminalNotice.evaluate(notice => {
      const composer = document.querySelector('.composer');
      if (!composer) return false;
      const banner = notice.getBoundingClientRect();
      const input = composer.getBoundingClientRect();
      return Math.abs(banner.left - input.left) <= 1 && Math.abs(banner.right - input.right) <= 1;
    });
    expect(aligned, 'The ended banner should align with the message composer').toBe(true);
    for (const page of pages) {
      await expect(page.locator('.past-event')).toContainText(/Group call · \d+:\d\d/, {timeout: 12_000});
      await expect(page.locator('.missed-count')).toHaveCount(0);
    }
  } finally {
    await Promise.allSettled(contexts.map(context => context.close()));
  }
});

test('direct video waits for disclosed acceptance before recipient capture', async ({browser}, testInfo) => {
  const alice = await browser.newPage();
  const bob = await browser.newPage({viewport: {width: 390, height: 844}});
  try {
    const email = uniqueEmail('video-bob');
    await register(alice, uniqueEmail('video-alice'), 'Alice');
    await register(bob, email, 'Bob');
    await Promise.all([waitForLiveConnection(alice), waitForLiveConnection(bob)]);
    await bob.evaluate(() => {
      const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = constraints => {
        document.body.dataset.capture = 'requested';
        return capture(constraints);
      };
    });
    await alice.getByPlaceholder('Name or email').fill(email);
    await alice.locator('.search-result').filter({hasText: email}).click();
    await alice.getByRole('button', {name: 'Start video call'}).click();
    await expect(bob.getByText('Accept turns on your camera and microphone.')).toBeInViewport();
    await expect(bob.locator('body')).not.toHaveAttribute('data-capture', 'requested');
    await bob.screenshot({path: testInfo.outputPath('incoming-video.png')});
    await bob.getByRole('button', {name: 'Accept', exact: true}).click();
    await expectCameraFrame(alice, 'Bob');
    await expectCameraFrame(bob, 'Alice');
    await bob.getByRole('button', {name: 'Turn camera off'}).click();
    await expect(alice.locator('video[aria-label="Bob camera"]')).toHaveCount(0);
    await alice.getByRole('button', {name: 'End call', exact: true}).click();
    await expect(bob.locator('.camera-tiles')).toHaveCount(0);
  } finally {
    await Promise.allSettled([alice.close(), bob.close()]);
  }
});

const lifecycleTest = test.extend({trace: 'off', screenshot: 'off'});
// make e2e-one SPEC=tests/chat-flow.spec.ts TEST=extended-lifecycle
const extendedProfile = process.env.ZWEI_EXTENDED_LIFECYCLE === '1';
for (const extended of [false, true]) {
  lifecycleTest(extended ? 'extended-lifecycle' : 'ten connected calls release media in the same document', async ({browser}, testInfo) => {
    lifecycleTest.skip(extended && !extendedProfile, 'Explicit profiling run only');
    test.setTimeout(extended ? 720_000 : 240_000);
    const emails = [uniqueEmail('cycle-a'), uniqueEmail('cycle-b')];
    const pages = await Promise.all(emails.map(() => browser.newPage({viewport: {width: 1440, height: 900}})));
    try {
      for (const [i, page] of pages.entries()) {
        await register(page, emails[i], i ? 'Bob' : 'Alice');
        await waitForLiveConnection(page);
      }
      for (const [i, page] of pages.entries()) {
        const peer = emails[1 - i];
        await page.getByPlaceholder('Name or email').fill(peer);
        await page.locator('.search-result').filter({hasText: peer}).click();
        await expect(page.getByPlaceholder('Write a message…')).toBeEnabled();
      }
      await profileDirectCalls(pages, testInfo, extended ? {
        expectCameraFrame,
        async switchAccount(index) {
          const page = pages[0];
          await signOutWorkspace(page);
          await expect(page).toHaveURL(/\/login$/);
          await login(page, emails[index % 2]);
          await waitForPresenceReady(page);
          await showAccount(page);
          await expect(page.getByText(emails[index % 2], {exact: true}).first()).toBeVisible();
          await page.getByRole('navigation', {name: 'Workspace'}).getByRole('button', {name: 'Chats'}).click();
          await waitForPresenceReady(page);
        },
      } : undefined);
    } finally {
      await Promise.all(pages.map(page => page.close()));
    }
  });
}

test('direct call offers and answers connect in the browser UI', async ({browser}, testInfo) => {
  test.setTimeout(180_000);
  const aliceEmail = uniqueEmail('direct-call-alice');
  const bobEmail = uniqueEmail('direct-call-bob');
  const aliceContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const bobContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  await aliceContext.grantPermissions(['microphone', 'clipboard-read', 'clipboard-write'], {origin: chatBase});
  const alice = await aliceContext.newPage();
  const bob = await bobContext.newPage();
  const aliceSignals: string[] = [];
  const bobSignals: string[] = [];
  const captureSignals = (page: Page, signals: string[]): void => {
    page.on('websocket', socket => socket.on('framesent', frame => {
      if (typeof frame.payload !== 'string') return;
      let decoded: unknown;
      try { decoded = JSON.parse(frame.payload); } catch { return; }
      if (!isRecord(decoded) || decoded.type !== 'call.signal' || !isRecord(decoded.payload) || !isRecord(decoded.payload.signal)) return;
      const signalType = decoded.payload.signal.type;
      if (typeof signalType === 'string') signals.push(signalType);
    }));
  };
  captureSignals(alice, aliceSignals);
  captureSignals(bob, bobSignals);

  try {
    await register(alice, aliceEmail, 'Alice');
    await register(bob, bobEmail, 'Bob');
    await Promise.all([waitForLiveConnection(alice), waitForLiveConnection(bob)]);
    await alice.getByPlaceholder('Name or email').fill(bobEmail);
    const aliceResult = alice.locator('.search-result').filter({hasText: bobEmail});
    await expect(aliceResult).toBeVisible();
    await aliceResult.click();
    await expect(alice.getByRole('button', {name: 'Start audio call'})).toBeEnabled();
    await bob.getByPlaceholder('Name or email').fill(aliceEmail);
    const bobResult = bob.locator('.search-result').filter({hasText: aliceEmail});
    await expect(bobResult).toBeVisible();
    await bobResult.click();
    await expect(bob.getByPlaceholder('Write a message…')).toBeEnabled();

    await alice.getByRole('button', {name: 'Start audio call'}).click();
    await expect(alice.getByText('Ringing...')).toBeVisible();
    await expect(bob.getByText('Incoming audio call.')).toBeVisible();
    // Outgoing strips reuse the chat identity; incoming notifications still identify the caller.
    for (const theme of ['dark', 'light'] as const) {
      await Promise.all([setTheme(alice, theme), setTheme(bob, theme)]);
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}, {width: 320, height: 844}]) {
        await Promise.all([alice.setViewportSize(viewport), bob.setViewportSize(viewport)]);
        for (const page of [alice, bob]) {
          const avatarGeometry = await page.evaluate(() => {
            const notification = document.querySelector<HTMLElement>('.call-panel:not(.call-panel-full) .call-presentation-avatar');
            const conversation = document.querySelector<HTMLElement>('.chat-header .hero-avatar');
            const notificationRect = notification?.getBoundingClientRect();
            const conversationRect = conversation?.getBoundingClientRect();
            return {notification: notificationRect && {width: notificationRect.width, height: notificationRect.height}, conversation: conversationRect && {width: conversationRect.width, height: conversationRect.height}};
          });
          expect(avatarGeometry.notification, `${theme}/${viewport.width}px notification avatar missing`).toBeDefined();
          expect(avatarGeometry.conversation, `${theme}/${viewport.width}px conversation avatar missing`).toBeDefined();
          const size = page === alice ? 0 : 42;
          expect(avatarGeometry.notification).toEqual({width: size, height: size});
          await page.screenshot({path: testInfo.outputPath(`direct-call-notification-avatar-${page === alice ? 'outgoing' : 'incoming'}-${theme}-${viewport.width}.png`), fullPage: false, timeout: 15_000});
        }
      }
    }
    await Promise.all([alice.setViewportSize({width: 1440, height: 900}), bob.setViewportSize({width: 1440, height: 900}), setTheme(alice, 'dark'), setTheme(bob, 'dark')]);
    await bob.getByRole('button', {name: 'Accept'}).click();
    await expect(alice.getByText('Audio call connected.')).toBeVisible({timeout: 10_000});
    await expect(bob.getByText('Audio call connected.')).toBeVisible({timeout: 10_000});
    await expect(alice.locator('.direct-audio-stage .call-card')).toHaveCSS('box-shadow', 'none');
    await expect(alice.locator('.chat-header')).toBeHidden();
    await expect(alice.locator('.direct-audio-participants')).toBeVisible();
    const camera = alice.getByRole('button', {name: 'Turn camera on'});
    await expect(camera).toBeEnabled();
    await expect(bob.locator('app-call-camera-tiles video')).toHaveCount(0);
    await alice.evaluate(() => {
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
        configurable: true, value: () => Promise.reject(new DOMException('denied', 'NotAllowedError')),
      });
    });
    await camera.click();
    await expect(alice.getByRole('status').filter({hasText: 'Camera permission was denied'})).toBeVisible();
    await expect(alice.getByText('Audio call connected.')).toBeVisible();
    await alice.evaluate(() => { Reflect.deleteProperty(navigator.mediaDevices, 'getUserMedia'); });
    await camera.click();
    await expectCameraFrame(alice, 'You');
    await expectCameraFrame(bob, 'Alice');
    await expect(bob.locator('.call-screen-stage')).toHaveCount(0);
    const toolbar = alice.locator('.video-toolbar');
    await expect(toolbar).toBeVisible();
    await expect(alice.locator('.direct-camera-stage .zwei-call-frame-header')).toBeHidden();
    const devices = alice.getByRole('button', {name: 'Call devices', exact: true});
    await expect(alice.locator('.call-devices')).toBeHidden();
    await devices.click();
    await expect(alice.locator('.call-devices')).toBeVisible();
    await devices.click();
    await expect(alice.locator('.call-devices')).toBeHidden();
    if (await toolbar.getByText('Messages').isVisible()) await toolbar.getByText('Messages').click();
    await alice.locator('.composer textarea').fill('Live video message');
    await alice.locator('.composer textarea').press('Enter');
    await expect(bob.locator('.message-bubble').filter({hasText: 'Live video message'})).toHaveCount(1);
    await toolbar.getByText('Hide chats').click();
    await expect(alice.locator('.conversation-rail')).toBeHidden();
    await toolbar.getByText('Show chats').click();
    await expect(alice.locator('.conversation-rail')).toBeVisible();
    await bob.getByRole('button', {name: 'Turn camera on'}).click();
    await expectCameraFrame(bob, 'You');
    await bob.setViewportSize({width: 390, height: 844});
    const focusRemote = bob.getByRole('button', {name: 'Focus Alice', exact: true});
    await focusRemote.click();
    await expect(focusRemote).toHaveAttribute('aria-pressed', 'true');
    await expect(focusRemote).toHaveCSS('color', 'rgb(255, 255, 255)');
    await expect(bob.getByLabel('Alice camera', {exact: true})).toBeInViewport({ratio: 0.99});
    await expect(bob.getByLabel('You camera', {exact: true})).toBeHidden();
    await focusRemote.click();
    for (const width of [2560, 1440, 1024, 390, 320]) {
      await bob.setViewportSize({width, height: width <= 390 ? 844 : 900});
      const peerVideo = bob.locator('.camera-tiles video').first();
      await expect(peerVideo).toBeInViewport({ratio: 0.99});
      const tiles = await bob.locator('.direct-camera-stage .camera-tiles figure').evaluateAll(nodes =>
        nodes.map(node => node.getBoundingClientRect().toJSON()));
      expect(tiles).toHaveLength(2);
      expect(tiles[1].width).toBeGreaterThanOrEqual(80);
      expect(tiles[1].height / tiles[1].width).toBeLessThan(1.4);
      expect(tiles[1].width).toBeLessThan(tiles[0].width / 2);
      expect(tiles[1].left).toBeGreaterThan(tiles[0].left);
      expect(tiles[1].top).toBeGreaterThan(tiles[0].top);
      expect(tiles[1].right).toBeLessThan(tiles[0].right);
      expect(tiles[1].bottom).toBeLessThan(tiles[0].bottom);
      const controls = bob.locator('.direct-camera-stage .direct-call-control-row button');
      const bounds = await controls.evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().toJSON()));
      expect(bounds, `direct call controls at ${width}px`).toHaveLength(5);
      expect(bounds.every(box => Math.abs(box.width - 44) < 1 &&
        Math.abs(box.height - 44) < 1 && Math.abs(box.top - bounds[0].top) < 1), JSON.stringify(bounds)).toBe(true);
      expect(await bob.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await bob.screenshot({path: testInfo.outputPath(`direct-video-${width}.png`)});
    }
    await bob.getByRole('button', {name: 'Turn camera off'}).click();
    await bob.locator('.video-toolbar').getByText('Messages').click();
    await bob.locator('.composer textarea').click();
    await expect(bob.locator('.composer textarea')).toBeFocused();
    await setKeyboardViewport(bob, 440);
    await expect(bob.locator('.video-toolbar').getByText('Mute', {exact: true})).toBeVisible();
    await bob.locator('.video-toolbar').getByText('Mute', {exact: true}).click();
    await bob.locator('.video-toolbar').getByText('Unmute', {exact: true}).click();
    await setKeyboardViewport(bob, null);
    await expectCameraFrame(bob, 'Alice');
    await bob.setViewportSize({width: 1440, height: 900});
    await toolbar.getByText('Focus video').click();
    await expectCameraFrame(alice, 'You');
    await alice.getByRole('button', {name: 'Minimize call', exact: true}).click();
    const returnToCamera = alice.getByRole('button', {name: /Return to call with Bob, your camera is on/});
    await expect(returnToCamera).toBeVisible();
    await expectCameraFrame(bob, 'Alice');
    await alice.getByRole('button', {name: 'Call controls', exact: true}).click();
    const minimized = alice.getByRole('dialog', {name: 'Call controls'});
    const cameraChoice = minimized.getByLabel('Camera for next start');
    await expect(cameraChoice.locator('option').nth(1)).toBeAttached();
    await cameraChoice.selectOption({index: 1});
    await expectCameraFrame(bob, 'Alice');
    await minimized.getByRole('button', {name: 'Turn camera off'}).click();
    await expect(bob.getByLabel('Alice camera', {exact: true})).toBeHidden();
    await minimized.getByRole('button', {name: 'Turn camera on'}).click();
    await expectCameraFrame(bob, 'Alice');
    await alice.screenshot({path: testInfo.outputPath('minimized-camera-choice.png')});
    await minimized.getByRole('button', {name: 'Close'}).click();
    await returnToCamera.click();
    await bob.screenshot({path: testInfo.outputPath('direct-camera-desktop-dark.png')});
    await bob.setViewportSize({width: 390, height: 844});
    await setTheme(bob, 'light');
    await expectCameraFrame(bob, 'Alice');
    await bob.screenshot({path: testInfo.outputPath('direct-camera-mobile-light.png')});
    await Promise.all([bob.setViewportSize({width: 1440, height: 900}), setTheme(bob, 'dark')]);
    await alice.getByRole('button', {name: 'Turn camera off'}).click();
    await expect(bob.locator('app-call-camera-tiles video')).toHaveCount(0);
    const supportReferenceButton = alice.getByRole('button', {name: 'Copy support reference'});
    await expect(supportReferenceButton).toBeHidden();
    await devices.click();
    await expect(supportReferenceButton).toBeVisible();
    const supportReferenceLayout = await supportReferenceButton.evaluate(button => {
      const bounds = button.getBoundingClientRect();
      const card = button.closest('.call-card')?.getBoundingClientRect();
      return {left: bounds.left, right: bounds.right, width: bounds.width, height: bounds.height, radius: getComputedStyle(button).borderRadius, background: getComputedStyle(button).backgroundColor, cardLeft: card?.left, cardRight: card?.right, scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth};
    });
    expect(supportReferenceLayout.width).toBe(44);
    expect(supportReferenceLayout.height).toBe(44);
    expect(supportReferenceLayout.radius).toBe('50%');
    expect(supportReferenceLayout.left).toBeGreaterThanOrEqual((supportReferenceLayout.cardLeft ?? 0) - 1);
    expect(supportReferenceLayout.right).toBeLessThanOrEqual((supportReferenceLayout.cardRight ?? 0) + 1);
    expect(supportReferenceLayout.scrollWidth).toBeLessThanOrEqual(supportReferenceLayout.clientWidth + 1);
    await supportReferenceButton.hover();
    const hoveredSupportBackground = await supportReferenceButton.evaluate(button => getComputedStyle(button).backgroundColor);
    expect(hoveredSupportBackground).not.toBe(supportReferenceLayout.background);
    await alice.screenshot({path: testInfo.outputPath('direct-call-support-copy-hover-dark.png'), fullPage: false});
    await alice.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {writeText: async (text: string) => { document.documentElement.dataset.clipboardWrittenText = text; }},
    }));
    await supportReferenceButton.click();
    await expect(alice.getByRole('status').filter({hasText: 'Support reference copied.'})).toBeVisible();
    const copiedSupportReference = await alice.evaluate(() => document.documentElement.dataset.clipboardWrittenText);
    expect(copiedSupportReference).toMatch(/^[0-9a-f-]{36}$/i);
    await alice.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {writeText: async () => { throw new Error('clipboard denied'); }},
    }));
    await supportReferenceButton.click();
    await expect(alice.getByRole('status').filter({hasText: 'Could not copy support reference'})).toBeVisible();
    const manualSupportReference = alice.getByLabel('Support reference, select and copy manually', {exact: true});
    await expect(manualSupportReference).toBeVisible();
    await expect(manualSupportReference).toHaveText(copiedSupportReference);
    await expect(manualSupportReference).toHaveAttribute('tabindex', '0');
    expect(await manualSupportReference.evaluate(element => getComputedStyle(element).userSelect)).toBe('text');
    await alice.setViewportSize({width: 390, height: 844});
    await supportReferenceButton.focus();
    await alice.keyboard.press('Tab');
    await expect(manualSupportReference).toBeFocused();
    expect(await manualSupportReference.evaluate(element => getComputedStyle(element).outlineStyle)).not.toBe('none');
    // Acceptance matrix: active selected conversation in both themes at 2560/1440/1024/390x844.
    await expect(alice.getByLabel('Microphone input', {exact: true})).toBeVisible();
      await expect(alice.getByLabel('Speaker output', {exact: true})).toBeVisible();
         await expect(alice.getByRole('combobox', {name: 'Screen share quality', exact: true})).toBeVisible();
      for (const deviceLabel of ['Microphone input', 'Speaker output', 'Screen share quality']) {
        expect((await alice.getByLabel(deviceLabel, {exact: true}).innerText()).trim()).not.toBe('');
      }
    await expect.poll(() => aliceSignals.includes('offer')).toBeTruthy();
    await expect.poll(() => bobSignals.includes('answer')).toBeTruthy();
    // Support-reference acceptance matrix: active selected conversation in both themes at 2560/1440/1024/390x844.
    for (const theme of ['dark', 'light'] as const) {
      await setTheme(alice, theme);
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
      await alice.setViewportSize(viewport);
      await expect(alice.locator('.call-panel-full')).toBeVisible();
        await alice.mouse.move(1, 1);
        const copyBounds = await alice.getByRole('button', {name: 'Copy support reference'}).evaluate(button => {
          const rect = button.getBoundingClientRect();
          const card = button.closest('.call-card')?.getBoundingClientRect();
          const actions = button.closest('.zwei-call-frame-footer') as HTMLElement | null;
          return {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height, radius: getComputedStyle(button).borderRadius, background: getComputedStyle(button).backgroundColor, cardLeft: card?.left, cardRight: card?.right, actionsScrollWidth: actions?.scrollWidth, actionsClientWidth: actions?.clientWidth};
        });
        expect(copyBounds.width).toBe(44);
        expect(copyBounds.height).toBe(44);
        expect(copyBounds.radius).toBe('50%');
        expect(copyBounds.left, `${theme}/${viewport.width}px copy control clips left: ${JSON.stringify(copyBounds)}`).toBeGreaterThanOrEqual((copyBounds.cardLeft ?? 0) - 1);
        expect(copyBounds.right, `${theme}/${viewport.width}px copy control clips right: ${JSON.stringify(copyBounds)}`).toBeLessThanOrEqual((copyBounds.cardRight ?? 0) + 1);
        expect(copyBounds.actionsScrollWidth).toBeLessThanOrEqual((copyBounds.actionsClientWidth ?? 0) + 1);
        const activeCopy = alice.getByRole('button', {name: 'Copy support reference'});
        await activeCopy.hover();
        const hoverBackground = await activeCopy.evaluate(button => getComputedStyle(button).backgroundColor);
        expect(hoverBackground, `${theme}/${viewport.width}px direct active copy hover`).not.toBe(copyBounds.background);
        await alice.screenshot({path: testInfo.outputPath(`direct-call-support-copy-hover-${theme}-${viewport.width}.png`), fullPage: false});
         const supportFailureGeometry = await alice.locator('.zwei-call-frame-footer').evaluate(actions => {
          const rect = (selector: string): DOMRect | undefined => actions.querySelector<HTMLElement>(selector)?.getBoundingClientRect();
          const copy = rect('app-copy-support-reference');
          const status = rect('.support-reference-feedback');
          const manual = rect('.support-reference-manual');
          const controls = rect('.direct-call-control-row');
          const copyButton = rect('app-copy-support-reference button');
           const card = actions.closest('.call-card')?.getBoundingClientRect();
           const frame = actions.closest('.zwei-call-frame')?.getBoundingClientRect();
           const footerStyle = getComputedStyle(actions);
           const frameStyle = actions.closest('.zwei-call-frame') ? getComputedStyle(actions.closest('.zwei-call-frame') as HTMLElement) : undefined;
          const documentElement = document.documentElement;
          const describe = (bounds: DOMRect | undefined) => bounds ? {left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom, width: bounds.width, height: bounds.height} : undefined;
          return {
            copy: describe(copy), status: describe(status), manual: describe(manual), controls: describe(controls), copyButton: describe(copyButton),
             card: describe(card), frame: describe(frame), actions: describe(actions.getBoundingClientRect()),
             footerSurface: footerStyle.backgroundColor, frameSurface: frameStyle?.backgroundColor,
            actionDisplay: getComputedStyle(actions).display,
            actionColumns: getComputedStyle(actions).gridTemplateColumns,
            scrollWidth: documentElement.scrollWidth, clientWidth: documentElement.clientWidth,
          };
        });
        console.info(`DIRECT_CALL_SUPPORT_FAILURE_GEOMETRY ${JSON.stringify({theme, viewport, supportFailureGeometry})}`);
        expect(supportFailureGeometry.status, `${theme}/${viewport.width}px clipboard failure feedback missing`).toBeDefined();
        expect(supportFailureGeometry.manual, `${theme}/${viewport.width}px manual support reference missing`).toBeDefined();
        expect(supportFailureGeometry.controls).toBeDefined();
        expect(supportFailureGeometry.copyButton).toBeDefined();
         expect(supportFailureGeometry.card).toBeDefined();
         expect(supportFailureGeometry.footerSurface).toBe(supportFailureGeometry.frameSurface);
        expect(supportFailureGeometry.status?.left).toBeGreaterThanOrEqual((supportFailureGeometry.copy?.left ?? 0) - 1);
        expect(supportFailureGeometry.status?.right).toBeLessThanOrEqual((supportFailureGeometry.copy?.right ?? 0) + 1);
        expect(supportFailureGeometry.manual?.left).toBeGreaterThanOrEqual((supportFailureGeometry.copy?.left ?? 0) - 1);
        expect(supportFailureGeometry.manual?.right).toBeLessThanOrEqual((supportFailureGeometry.copy?.right ?? 0) + 1);
        expect(supportFailureGeometry.copyButton?.bottom).toBeLessThanOrEqual((supportFailureGeometry.status?.top ?? 0) + 1);
        expect(supportFailureGeometry.status?.bottom).toBeLessThanOrEqual((supportFailureGeometry.manual?.top ?? 0) + 1);
        expect(supportFailureGeometry.status?.bottom).toBeLessThanOrEqual((supportFailureGeometry.controls?.top ?? 0) - 1);
         expect(supportFailureGeometry.manual?.bottom).toBeLessThanOrEqual((supportFailureGeometry.controls?.top ?? 0) - 1);
        for (const element of [supportFailureGeometry.copyButton, supportFailureGeometry.copy, supportFailureGeometry.status, supportFailureGeometry.manual, supportFailureGeometry.controls]) {
          expect(element?.left).toBeGreaterThanOrEqual((supportFailureGeometry.card?.left ?? 0) - 1);
          expect(element?.right).toBeLessThanOrEqual((supportFailureGeometry.card?.right ?? 0) + 1);
          expect(element?.top).toBeGreaterThanOrEqual((supportFailureGeometry.actions?.top ?? 0) - 1);
          expect(element?.bottom).toBeLessThanOrEqual((supportFailureGeometry.actions?.bottom ?? 0) + 1);
        }
        expect(supportFailureGeometry.scrollWidth).toBeLessThanOrEqual(supportFailureGeometry.clientWidth + 1);
        const deviceRowWidths = await measureCallDeviceRowAlignment(alice.locator('.call-panel-full .call-presentation-devices'));
        console.info(`DIRECT_CALL_DEVICE_ROW_WIDTHS ${JSON.stringify({theme, viewport, deviceRowWidths})}`);
        expect(Math.abs((deviceRowWidths.deviceRowSpan?.width ?? 0) - (deviceRowWidths.qualityAudioControls?.width ?? 0)), `${theme}/${viewport.width}px direct device rows must have matching spans: ${JSON.stringify(deviceRowWidths)}`).toBeLessThanOrEqual(1);
        const metrics = await alice.evaluate(() => {
          const panel = document.querySelector<HTMLElement>('.call-panel-full');
          const card = panel?.querySelector<HTMLElement>('.call-card');
          const callActions = panel?.querySelector<HTMLElement>('.call-actions');
           const profile = panel?.querySelector<HTMLElement>('.call-card .zwei-call-frame-header app-call-profile');
          const profileAvatar = profile?.querySelector<HTMLElement>('.call-presentation-avatar');
          const profileName = profile?.querySelector<HTMLElement>('.call-presentation-copy strong');
          const controls = Array.from(panel?.querySelectorAll<HTMLElement>('.call-devices [role="combobox"], .call-presentation-icon-actions button, .call-actions button') || []);
            const end = panel?.querySelector<HTMLElement>('.direct-call-end-button');
             const actionRow = panel?.querySelector<HTMLElement>('.direct-call-control-row');
              const collapse = panel?.querySelector<HTMLElement>('.zwei-call-frame-collapse');
             const collapseIcon = collapse?.querySelector<HTMLElement>('zwei-icon');
            const iconActions = Array.from(panel?.querySelectorAll<HTMLElement>('.direct-call-control-row .call-presentation-icon-actions button') || []);
          const cardRect = card?.getBoundingClientRect();
          return {
            theme: document.documentElement.classList.contains('light-theme') ? 'light' : 'dark',
            viewportWidth: document.documentElement.clientWidth,
            scrollWidth: document.documentElement.scrollWidth,
            panelPadding: panel?.querySelector<HTMLElement>('app-call-surface-frame') ? {
              top: Number.parseFloat(getComputedStyle(panel.querySelector<HTMLElement>('app-call-surface-frame') as HTMLElement).paddingTop),
              right: Number.parseFloat(getComputedStyle(panel.querySelector<HTMLElement>('app-call-surface-frame') as HTMLElement).paddingRight),
              bottom: Number.parseFloat(getComputedStyle(panel.querySelector<HTMLElement>('app-call-surface-frame') as HTMLElement).paddingBottom),
              left: Number.parseFloat(getComputedStyle(panel.querySelector<HTMLElement>('app-call-surface-frame') as HTMLElement).paddingLeft),
            } : undefined,
            card: cardRect ? {left: cardRect.left, right: cardRect.right} : undefined,
            profileAvatar: profileAvatar ? {width: profileAvatar.getBoundingClientRect().width, height: profileAvatar.getBoundingClientRect().height} : undefined,
            profileSurface: profile?.closest('.zwei-call-frame') ? getComputedStyle(profile.closest('.zwei-call-frame') as HTMLElement).backgroundColor : '',
            profileText: profileName ? getComputedStyle(profileName).color : '',
            callActionsJustifyContent: callActions ? getComputedStyle(callActions).justifyContent : undefined,
            controls: controls.map(control => { const rect = control.getBoundingClientRect(); return {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom}; }),
            endBottom: end?.getBoundingClientRect().bottom,
            end: end ? {left: end.getBoundingClientRect().left, right: end.getBoundingClientRect().right, top: end.getBoundingClientRect().top, bottom: end.getBoundingClientRect().bottom, width: end.getBoundingClientRect().width, height: end.getBoundingClientRect().height} : undefined,
            actionRow: actionRow ? {left: actionRow.getBoundingClientRect().left, right: actionRow.getBoundingClientRect().right, center: actionRow.getBoundingClientRect().left + actionRow.getBoundingClientRect().width / 2} : undefined,
            iconActions: iconActions.map(button => { const bounds = button.getBoundingClientRect(); return {right: bounds.right, width: bounds.width, height: bounds.height, radius: getComputedStyle(button).borderRadius}; }),
             collapse: collapse ? {left: collapse.getBoundingClientRect().left, right: collapse.getBoundingClientRect().right, top: collapse.getBoundingClientRect().top, bottom: collapse.getBoundingClientRect().bottom} : undefined,
             collapseIcon: collapseIcon ? {left: collapseIcon.getBoundingClientRect().left, right: collapseIcon.getBoundingClientRect().right, top: collapseIcon.getBoundingClientRect().top, bottom: collapseIcon.getBoundingClientRect().bottom} : undefined,
            collapseStyle: collapse ? {color: getComputedStyle(collapse).color, background: getComputedStyle(collapse).backgroundColor, borderColor: getComputedStyle(collapse).borderTopColor, borderStyle: getComputedStyle(collapse).borderTopStyle, radius: getComputedStyle(collapse).borderRadius} : undefined,
            viewportHeight: window.innerHeight,
          };
        });
        expect(metrics.panelPadding).toMatchObject({top: 0, bottom: 0, left: 0, right: 0});
        expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.viewportWidth + 1);
        expect(metrics.card).toBeDefined();
        expect(metrics.profileAvatar?.width).toBe(64);
        expect(metrics.profileAvatar?.height).toBe(64);
        expect(metrics.controls).not.toHaveLength(0);
        // Chromium may serialize flex-end as its flow-relative alias. Keep
        // this declaration check tolerant of that CSSOM representation while
        // the assertions below verify the rendered controls' actual geometry.
        expect(['flex-end', 'flow-end']).toContain(metrics.callActionsJustifyContent);
        if (theme === 'light') {
          expect(metrics.profileSurface).toBe('rgb(255, 255, 255)');
          expect(metrics.profileText).toBe('rgb(23, 32, 51)');
        }
        for (const control of metrics.controls) {
          expect(control.left).toBeGreaterThanOrEqual((metrics.card?.left || 0) - 1);
          expect(control.right).toBeLessThanOrEqual((metrics.card?.right || 0) + 1);
          expect(control.bottom).toBeGreaterThan(control.top);
        }
        expect(metrics.endBottom).toBeDefined();
        expect(metrics.endBottom).toBeLessThanOrEqual(metrics.viewportHeight + 1);
        expect(metrics.end?.width).toBe(44);
        expect(metrics.end?.height).toBe(44);
        expect(metrics.iconActions).toHaveLength(3);
        for (const button of metrics.iconActions) {
          expect(button.width).toBe(44);
          expect(button.height).toBe(44);
          expect(button.radius).toBe('50%');
        }
        expect(metrics.actionRow).toBeDefined();
        expect(Math.abs((metrics.end?.right ?? 0) - (metrics.actionRow?.right ?? 0))).toBeLessThanOrEqual(2);
        expect(metrics.collapse).toBeDefined();
        expect((metrics.collapse?.right || 0) - (metrics.collapse?.left || 0)).toBeGreaterThanOrEqual(44);
        expect(metrics.collapseIcon).toBeDefined();
        const collapseCenterX = ((metrics.collapse?.left || 0) + (metrics.collapse?.right || 0)) / 2;
        const collapseCenterY = ((metrics.collapse?.top || 0) + (metrics.collapse?.bottom || 0)) / 2;
        const iconCenterX = ((metrics.collapseIcon?.left || 0) + (metrics.collapseIcon?.right || 0)) / 2;
        const iconCenterY = ((metrics.collapseIcon?.top || 0) + (metrics.collapseIcon?.bottom || 0)) / 2;
        expect(Math.abs(iconCenterX - collapseCenterX), `${theme}/${viewport.width}px direct minimize icon horizontal center`).toBeLessThanOrEqual(2);
        expect(Math.abs(iconCenterY - collapseCenterY), `${theme}/${viewport.width}px direct minimize icon vertical center`).toBeLessThanOrEqual(2);
        expect(metrics.collapseStyle?.borderStyle).toBe('none');
        expect(metrics.collapseStyle?.background).not.toBe('rgba(0, 0, 0, 0)');
        console.log(`DIRECT_MINIMIZE_RENDERED ${JSON.stringify({theme, viewport, style: metrics.collapseStyle, bounds: metrics.collapse})}`);
        await alice.screenshot({path: testInfo.outputPath(`direct-call-active-${theme}-${viewport.width}.png`), fullPage: false});
      }
    }

    for (const theme of ['light', 'dark'] as const) {
      await setTheme(alice, theme);
      await alice.setViewportSize({width: 1440, height: 900});
      const minimize = alice.getByRole('button', {name: 'Minimize call'});
      await minimize.hover();
      const tooltip = alice.locator('.mat-mdc-tooltip-panel .mat-mdc-tooltip-surface').filter({hasText: 'Minimize call'}).last();
      await expect(tooltip).toBeVisible();
       const tooltipContrast = await waitForReadableTooltip(tooltip);
      expect(tooltipContrast.ratio, `${theme} desktop minimize tooltip contrast: ${JSON.stringify(tooltipContrast)}`).toBeGreaterThanOrEqual(4.5);
      const tooltipRect = await tooltip.boundingBox();
      expect(tooltipRect?.x).toBeGreaterThanOrEqual(0);
      expect((tooltipRect?.x ?? 1440) + (tooltipRect?.width ?? 1440)).toBeLessThanOrEqual(1440);
      await alice.screenshot({path: testInfo.outputPath(`direct-call-minimize-tooltip-${theme}-1440.png`), fullPage: false});
      await alice.locator('.call-quality-trigger').focus();
      for (let step = 0; step < 3; step++) await alice.keyboard.press('Shift+Tab');
      await expect(minimize).toBeFocused();
      const focus = await minimize.evaluate(element => getComputedStyle(element).outlineStyle);
      expect(focus).not.toBe('none');
      await alice.screenshot({path: testInfo.outputPath(`direct-call-minimize-focus-${theme}-1440.png`), fullPage: false});

       await alice.setViewportSize({width: 390, height: 844});
       await minimize.hover();
       const mobileTooltip = alice.locator('.mat-mdc-tooltip-panel .mat-mdc-tooltip-surface:visible').filter({hasText: 'Minimize call'});
       await expect(mobileTooltip).toHaveCount(0);
       await expect(minimize).toHaveAttribute('aria-label', 'Minimize call');
        await expect(minimize).not.toHaveAttribute('title');
       const mobileTooltipGeometry = await alice.evaluate(() => {
         const header = document.querySelector<HTMLElement>('.chat-header')?.getBoundingClientRect();
         const frame = document.querySelector<HTMLElement>('.zwei-call-frame')?.getBoundingClientRect();
         const intersects = (a: DOMRect, b: DOMRect): boolean => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
         const visibleCollapseTooltips = Array.from(document.querySelectorAll<HTMLElement>('.mat-mdc-tooltip-surface')).filter(tooltip => {
           const style = getComputedStyle(tooltip);
           const rect = tooltip.getBoundingClientRect();
           return tooltip.textContent?.includes('Minimize call') === true && style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0 && rect.width > 0 && rect.height > 0;
         });
         return {
           header: header && {left: header.left, right: header.right, top: header.top, bottom: header.bottom},
           frame: frame && {left: frame.left, right: frame.right, top: frame.top, bottom: frame.bottom},
           visibleCollapseTooltips: visibleCollapseTooltips.map(tooltip => {
             const rect = tooltip.getBoundingClientRect();
             return {text: tooltip.textContent?.trim() ?? '', intersectsHeader: !!header && intersects(rect, header), intersectsFrame: !!frame && intersects(rect, frame)};
           }),
         };
       });
       expect(mobileTooltipGeometry.header, `${theme}/390px direct conversation header geometry`).toBeDefined();
       expect(mobileTooltipGeometry.frame, `${theme}/390px direct call frame geometry`).toBeDefined();
       expect(mobileTooltipGeometry.visibleCollapseTooltips, `${theme}/390px direct minimize tooltip overlaps header/frame: ${JSON.stringify(mobileTooltipGeometry)}`).toEqual([]);
       await alice.screenshot({path: testInfo.outputPath(`direct-call-minimize-no-tooltip-${theme}-390.png`), fullPage: false});
      await minimize.focus();
      await alice.keyboard.press('Tab');
      await alice.keyboard.press('Shift+Tab');
      await expect(minimize).toBeFocused();
      expect(await minimize.evaluate(element => getComputedStyle(element).outlineStyle)).not.toBe('none');
      await alice.screenshot({path: testInfo.outputPath(`direct-call-minimize-focus-${theme}-390.png`), fullPage: false});
    }

    const shareAudioOption = alice.getByRole('checkbox', {name: 'Share audio'});
    const endCall = alice.getByRole('button', {name: 'End call'});
    await expect(shareAudioOption).toBeVisible();
    await expect(shareAudioOption).toBeEnabled();
      await setTheme(alice, 'light');
    await setTheme(alice, 'light');
    await alice.setViewportSize({width: 390, height: 844});
    await expect(shareAudioOption).toBeVisible();
    const audioQualityGeometry = await alice.locator('.call-quality-trigger, .share-audio-toggle').evaluateAll(elements => {
      const bounds = elements.map(element => element.getBoundingClientRect());
      return bounds.map(rect => ({left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom}));
    });
    expect(audioQualityGeometry).toHaveLength(2);
    expect(Math.abs(audioQualityGeometry[0].top - audioQualityGeometry[1].top)).toBeLessThanOrEqual(6);
    await alice.locator('.call-quality-trigger').focus();
    await alice.keyboard.press('Tab');
    await shareAudioOption.focus();
    await expect(shareAudioOption).toBeFocused();
    expect(await shareAudioOption.getAttribute('aria-label')).toBe('Share audio');
    const audioOffColor = await alice.locator('.share-audio-toggle').evaluate(element => getComputedStyle(element).color);
    await shareAudioOption.check();
    const audioOnColor = await alice.locator('.share-audio-toggle').evaluate(element => getComputedStyle(element).color);
    expect(audioOnColor).not.toBe(audioOffColor);
    await expect(alice.locator('.share-audio-label')).toHaveText('Share audio');
    expect(await shareAudioOption.getAttribute('aria-label')).toBe('Share audio');
    await alice.screenshot({path: testInfo.outputPath('direct-call-audio-option-checked.png'), fullPage: false});
    await setTheme(alice, 'dark');
    await alice.setViewportSize({width: 1440, height: 900});
    await expect(shareAudioOption).toBeChecked();
    await expect(alice.locator('.share-audio-label')).toHaveText('Share audio');
    await alice.screenshot({path: testInfo.outputPath('direct-call-audio-option-checked-dark-desktop.png'), fullPage: false});
    await setTheme(alice, 'light');
    await alice.setViewportSize({width: 390, height: 844});
    await shareAudioOption.focus();
    await expect(shareAudioOption).toBeFocused();
    const audioFocusOutline = await alice.locator('.share-audio-toggle').evaluate(element => getComputedStyle(element).outlineStyle);
    expect(audioFocusOutline).not.toBe('none');
    const audioFocusGeometry = await alice.locator('.share-audio-toggle').evaluate(element => {
      const rect = element.getBoundingClientRect();
      const row = element.closest<HTMLElement>('.call-quality-audio-row');
      const content = element.closest<HTMLElement>('.call-card-content');
      const rowRect = row?.getBoundingClientRect();
      const contentRect = content?.getBoundingClientRect();
      return {
        toggle: {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom},
        row: rowRect && {left: rowRect.left, right: rowRect.right, top: rowRect.top, bottom: rowRect.bottom, scrollWidth: row?.scrollWidth, clientWidth: row?.clientWidth},
        content: contentRect && {left: contentRect.left, right: contentRect.right, scrollWidth: content?.scrollWidth, clientWidth: content?.clientWidth, overflowX: getComputedStyle(content!).overflowX},
        outline: {style: getComputedStyle(element).outlineStyle, width: getComputedStyle(element).outlineWidth, offset: getComputedStyle(element).outlineOffset},
      };
    });
    console.log(`DIRECT_AUDIO_FOCUS_GEOMETRY ${JSON.stringify(audioFocusGeometry)}`);
    expect(audioFocusGeometry.row).toBeDefined();
    expect(audioFocusGeometry.content).toBeDefined();
    const initialAudioFocusClip = await measureShareAudioFocusClip(alice.locator('.share-audio-toggle'));
    expect(initialAudioFocusClip.ring.left).toBeGreaterThanOrEqual(initialAudioFocusClip.clip.left - 1);
    expect(initialAudioFocusClip.ring.right).toBeLessThanOrEqual(initialAudioFocusClip.clip.right + 1);
    expect(initialAudioFocusClip.ring.top).toBeGreaterThanOrEqual(initialAudioFocusClip.clip.top - 1);
    expect(initialAudioFocusClip.ring.bottom).toBeLessThanOrEqual(initialAudioFocusClip.clip.bottom + 1);
    await expect(alice.locator('.share-audio-description')).toContainText(/system audio will be included/i);
    await expect(alice.locator('.share-audio-toggle')).toHaveAttribute('title', /system audio/i);
    await expect(shareAudioOption).toHaveAttribute('aria-description', /system audio will be included/i);
    await expect(alice.locator('.share-audio-toggle')).toHaveAttribute('title', /system audio/i);
    await alice.screenshot({path: testInfo.outputPath('direct-call-audio-option-keyboard-focus.png'), fullPage: false});
    for (const theme of ['light', 'dark'] as const) {
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
        await setTheme(alice, theme);
        await alice.setViewportSize(viewport);
        await shareAudioOption.focus();
        const focusBounds = await alice.locator('.share-audio-toggle').evaluate(element => {
          const rect = element.getBoundingClientRect();
          const content = element.closest<HTMLElement>('.call-card-content');
          const contentRect = content?.getBoundingClientRect();
          const style = getComputedStyle(element);
          const ringInset = Number.parseFloat(style.outlineWidth) + Number.parseFloat(style.outlineOffset);
          return {ringLeft: rect.left - ringInset, ringRight: rect.right + ringInset, ringTop: rect.top - ringInset, ringBottom: rect.bottom + ringInset, content: contentRect && {left: contentRect.left, right: contentRect.right, top: contentRect.top, bottom: contentRect.bottom, scrollWidth: content?.scrollWidth, clientWidth: content?.clientWidth}, outlineStyle: style.outlineStyle};
        });
        expect(focusBounds.outlineStyle).not.toBe('none');
        expect(focusBounds.content).toBeDefined();
        expect(focusBounds.ringLeft, `${theme}/${viewport.width}px audio focus ring clips left: ${JSON.stringify(focusBounds)}`).toBeGreaterThanOrEqual((focusBounds.content?.left ?? 0) - 1);
        expect(focusBounds.ringRight, `${theme}/${viewport.width}px audio focus ring clips right: ${JSON.stringify(focusBounds)}`).toBeLessThanOrEqual((focusBounds.content?.right ?? 0) + 1);
        const checkedClip = await measureShareAudioFocusClip(alice.locator('.share-audio-toggle'));
        expect(checkedClip.ring.left, `${theme}/${viewport.width}px checked focus ring clips left: ${JSON.stringify(checkedClip)}`).toBeGreaterThanOrEqual(checkedClip.clip.left - 1);
        expect(checkedClip.ring.right, `${theme}/${viewport.width}px checked focus ring clips right: ${JSON.stringify(checkedClip)}`).toBeLessThanOrEqual(checkedClip.clip.right + 1);
        expect(checkedClip.ring.top, `${theme}/${viewport.width}px checked focus ring clips top: ${JSON.stringify(checkedClip)}`).toBeGreaterThanOrEqual(checkedClip.clip.top - 1);
        expect(checkedClip.ring.bottom, `${theme}/${viewport.width}px checked focus ring clips bottom: ${JSON.stringify(checkedClip)}`).toBeLessThanOrEqual(checkedClip.clip.bottom + 1);
        await shareAudioOption.uncheck();
        await expect(shareAudioOption).not.toBeChecked();
        await shareAudioOption.focus();
        const uncheckedClip = await measureShareAudioFocusClip(alice.locator('.share-audio-toggle'));
        expect(uncheckedClip.ring.left, `${theme}/${viewport.width}px unchecked focus ring clips left: ${JSON.stringify(uncheckedClip)}`).toBeGreaterThanOrEqual(uncheckedClip.clip.left - 1);
        expect(uncheckedClip.ring.right, `${theme}/${viewport.width}px unchecked focus ring clips right: ${JSON.stringify(uncheckedClip)}`).toBeLessThanOrEqual(uncheckedClip.clip.right + 1);
        expect(uncheckedClip.ring.top, `${theme}/${viewport.width}px unchecked focus ring clips top: ${JSON.stringify(uncheckedClip)}`).toBeGreaterThanOrEqual(uncheckedClip.clip.top - 1);
        expect(uncheckedClip.ring.bottom, `${theme}/${viewport.width}px unchecked focus ring clips bottom: ${JSON.stringify(uncheckedClip)}`).toBeLessThanOrEqual(uncheckedClip.clip.bottom + 1);
        if (viewport.width === 390) await alice.screenshot({path: testInfo.outputPath(`direct-call-audio-unchecked-focus-${theme}-390.png`), fullPage: false});
        await shareAudioOption.check();
        if (viewport.width === 390) await alice.screenshot({path: testInfo.outputPath(`direct-call-audio-focus-${theme}-390.png`), fullPage: false});
      }
    }
    await setTheme(alice, 'light');
    await alice.setViewportSize({width: 390, height: 844});

    const unsupportedContext = await browser.newContext({viewport: {width: 390, height: 844}});
    await unsupportedContext.grantPermissions(['microphone'], {origin: 'https://chat.localhost'});
    const unsupportedPage = await unsupportedContext.newPage();
    await register(unsupportedPage, uniqueEmail('no-screen-capture'), 'No Screen Capture');
    await unsupportedPage.evaluate(() => Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {configurable: true, value: undefined}));
    await bob.setViewportSize({width: 1440, height: 900});
    await bob.locator('app-workspace-navigation').getByRole('button', {name: 'Profile'}).click();
    await endCall.click();
    await expect(alice.locator('app-call-terminal-notice')).toBeVisible();
    await expect(alice.locator('app-direct-call-surface')).toHaveCount(0);
    await expect(alice.getByText('Call ended.', {exact: true})).toHaveCount(1);
    await expect(bob.getByRole('status', {name: 'Call status', exact: true})).toContainText('Call ended.');
    await expect(bob.locator('app-direct-call-surface')).toHaveCount(0);
    await expect(bob.getByText('Call ended.', {exact: true})).toHaveCount(1);
    await expect(bob.locator('.identity')).toBeVisible();
    await expect(bob.locator('.conversation-rail .call-terminal-notice').getByRole('button', {name: 'Copy support reference'})).toBeVisible();
    await bob.screenshot({path: testInfo.outputPath('profile-remote-ended.png')});
    await bob.locator('app-workspace-navigation').getByRole('button', {name: 'Chats'}).click();
    const terminalSupportReference = alice.locator('.call-terminal-notice').getByRole('button', {name: 'Copy support reference'});
    await expect(terminalSupportReference).toBeVisible();
    await terminalSupportReference.click();
    const terminalManualReference = alice.locator('.call-terminal-notice').getByLabel('Support reference, select and copy manually', {exact: true});
    await expect(terminalManualReference).toBeVisible();
    await expect(terminalManualReference).toHaveText(copiedSupportReference);
    await expect(terminalManualReference).toHaveAttribute('tabindex', '0');
    await alice.screenshot({path: testInfo.outputPath('direct-call-terminal-support-reference-light-390.png'), fullPage: false});
    await expect(terminalSupportReference).toBeHidden({timeout: 6_000});
    await unsupportedPage.getByPlaceholder('Name or email').fill(aliceEmail);
    await unsupportedPage.locator('.search-result').filter({hasText: aliceEmail}).click();
    await unsupportedPage.getByRole('button', {name: 'Start audio call'}).click();
    await expect(alice.getByText('Incoming audio call.')).toBeVisible();
    await alice.getByRole('button', {name: 'Accept'}).click();
    const unsupportedCheckbox = unsupportedPage.getByRole('checkbox', {name: 'Share audio'});
    await expect(unsupportedCheckbox).toBeVisible();
    await expect(unsupportedCheckbox).toBeDisabled();
    await expect(unsupportedPage.locator('#call-share-audio-unavailable-status')).toContainText(/screen sharing is not supported/i);
    await expect(unsupportedCheckbox).toHaveAttribute('aria-description', /screen sharing is not supported/i);
    const unavailableReason = unsupportedPage.locator('.share-audio-unavailable-reason');
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(unsupportedPage, theme);
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 768}, {width: 390, height: 844}]) {
        await unsupportedPage.setViewportSize(viewport);
        await expect(unsupportedCheckbox).toBeDisabled();
        await expect(unavailableReason).toBeVisible();
        await expect(unavailableReason).toContainText(/screen sharing is not supported/i);
        const geometry = await unavailableReason.evaluate(element => {
          const rect = element.getBoundingClientRect();
          const qualityRow = element.closest('.call-quality-audio-row')?.getBoundingClientRect();
          const controls = element.closest('.call-quality-audio-row')?.querySelector<HTMLElement>('.share-audio-toggle')?.getBoundingClientRect();
          const style = getComputedStyle(element);
          return {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, row: qualityRow && {left: qualityRow.left, right: qualityRow.right, bottom: qualityRow.bottom}, control: controls && {bottom: controls.bottom}, color: style.color, background: getComputedStyle(element.closest('.call-card') ?? element).backgroundColor, scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth};
        });
        expect(geometry.width, JSON.stringify(geometry)).toBeGreaterThan(0);
        expect(geometry.left).toBeGreaterThanOrEqual((geometry.row?.left ?? 0) - 1);
        expect(geometry.right).toBeLessThanOrEqual((geometry.row?.right ?? viewport.width) + 1);
        expect(geometry.top).toBeGreaterThanOrEqual((geometry.control?.bottom ?? 0) - 1);
        expect(geometry.bottom).toBeLessThanOrEqual((geometry.row?.bottom ?? viewport.height) + 1);
        expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
        const contrast = await measureRenderedTextContrast(unavailableReason);
        expect(contrast.ratio, `${theme}/${viewport.width}px unavailable reason contrast ${JSON.stringify(contrast)}`).toBeGreaterThanOrEqual(4.5);
        await unsupportedPage.screenshot({path: testInfo.outputPath(`direct-call-audio-unsupported-${theme}-${viewport.width}.png`), fullPage: false});
      }
    }
    await unsupportedPage.getByRole('button', {name: 'End call'}).click();
    await expect(alice.getByRole('status', {name: 'Call status', exact: true})).toContainText('Call ended.');
    await unsupportedContext.close();

    await expect(alice.getByRole('button', {name: 'Start audio call'})).toBeVisible();
  } finally {
    await Promise.allSettled([aliceContext.close(), bobContext.close()]);
  }
});

test('message changes sync replies and deletion without losing a later draft', async ({browser}, testInfo) => {
  test.setTimeout(150_000);
  const author = await browser.newPage();
  const peer = await browser.newPage();
  const email = uniqueEmail('edit-author');
  const contact = uniqueEmail('edit-contact');
  const hints: string[] = [];
  peer.on('websocket', socket => socket.on('framereceived', ({payload}) => {
    if (typeof payload !== 'string' || !payload.includes('message.changed')) return;
    const event = JSON.parse(payload);
    if (event.type === 'message.changed') hints.push(Object.keys(event.payload).join(','));
  }));
  try {
    await register(author, email, 'Edit Author');
    await register(peer, contact, 'Edit Contact');
    await Promise.all([waitForLiveConnection(author),waitForLiveConnection(peer)]);
    for (const [page, other] of [[author,contact],[peer,email]] as const) {
      await page.getByPlaceholder('Name or email').fill(other);
      await page.locator('.search-result').filter({hasText:other}).click();
    }
    const compose = (page:Page) => page.getByPlaceholder('Write a message…');
    const original = 'Original message before editing';
    const edited = 'Updated content after editing';
    await compose(author).fill(original);
    await compose(author).press('Enter');
    const incoming = peer.locator('.message-bubble').filter({hasText:original});
    await incoming.getByRole('button',{name:'Reply to message'}).click();
    await expect(incoming.getByRole('button',{name:'Edit or delete message'})).toHaveCount(0);
    await compose(peer).fill('My reply');
    await compose(peer).press('Enter');
    await expect(author.locator('.reply-quote')).toContainText(original);
    await compose(author).fill('A different unsent draft');
    const manage = author.getByRole('button',{name:'Edit or delete message'});
    const editor = author.getByRole('dialog',{name:'Edit message'});
    for (const width of [390,1024,1440,2560]) {
      await author.setViewportSize({width,height:width===390 ? 844 : 960});
      for (const theme of ['light','dark'] as const) {
        await setTheme(author,theme);
        await manage.click();
        await expect(editor.getByRole('textbox')).toBeFocused();
        await expect(editor.getByRole('textbox')).toHaveValue(original);
        expect(await editor.evaluate(el => {
          const buttons = Array.from(el.querySelectorAll('button'), b => b.getBoundingClientRect());
          return el.scrollWidth <= el.clientWidth + 1 && buttons.every((rect,i) => rect.height >= 44 &&
            rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight &&
            buttons.slice(0,i).every(other => other.bottom <= rect.top || other.right <= rect.left));
        })).toBe(true);
        await author.screenshot({path:testInfo.outputPath(`editor-${theme}-${width}.png`)});
        await author.keyboard.press('Escape');
        await expect(manage).toBeFocused();
      }
    }
    await manage.click();
    await editor.getByRole('textbox').fill(edited);
    await editor.getByRole('textbox').press('Enter');
    await expect(editor).toBeHidden();
    await expect(author.locator('.message-own')).toContainText('Edited');
    await expect(peer.locator('.reply-quote')).toContainText(edited,{timeout:10000});
    await expect.poll(() => hints).toEqual(['conversation_id']);
    await expect(peer.getByText(original,{exact:true})).toHaveCount(0);
    await expect(compose(author)).toHaveValue('A different unsent draft');
    await manage.click();
    await editor.getByRole('button',{name:'Delete for everyone'}).click();
    await expect(author.getByRole('dialog',{name:'Delete for everyone?'}).getByRole('button',{name:'Cancel'})).toBeFocused();
    await author.getByRole('dialog',{name:'Delete for everyone?'}).getByRole('button',{name:'Delete for everyone'}).click();
    await expect(author.getByText('Message deleted',{exact:true})).toBeVisible();
    await expect(compose(author)).toHaveValue('A different unsent draft');
    await expect(peer.locator('.reply-quote')).toContainText('Message unavailable',{timeout:10000});
    await expect.poll(() => hints).toEqual(['conversation_id','conversation_id']);
    await reloadSession(peer);
    await peer.locator('.person-option[aria-label="Edit Author"]').click();
    await expect(peer.getByText('Message deleted',{exact:true})).toBeVisible();
    await expect(peer.locator('.message-list')).not.toContainText(edited);
    await expect(peer.locator('.reply-quote')).toBeDisabled();
  } finally { await Promise.allSettled([author.close(),peer.close()]); }
});

test('group receipts distinguish device delivery from read and count eligible people', async ({browser}, testInfo) => {
  test.setTimeout(120_000);
  const author = await browser.newPage();
  const reader = await browser.newPage();
  const authorEmail = uniqueEmail('receipt-author');
  const readerEmail = uniqueEmail('receipt-reader');
  try {
    await register(author, authorEmail, 'Receipt Author');
    await register(reader, readerEmail, 'Receipt Reader');
    const token = await authenticatedToken(author.context(), authorEmail, 'receipts');
    const member = await userID(author.context(), token, readerEmail);
    const created = await author.request.post(`${chatBase}/api/chat/groups`, {
      headers: {Authorization:`${token.token_type} ${token.access_token}`},
      data:{name:'Receipt group', member_ids:[member]},
    });
    expect(created.status()).toBe(201);
    for (const page of [author,reader]) await reloadSession(page);
    const open = (page: Page) => page.locator('.person-option[aria-label="Receipt group"]').click();
    await open(author);
    await reader.route('**/conversations/*/receipts', route => route.abort());
    const draft = author.locator('textarea[name=message]');
    await draft.fill('Receipt test message');
    await draft.press('Enter');
    const message = author.locator('.message-bubble').filter({hasText:'Receipt test message'});
    const details = message.getByRole('button',{name:/Message details/});
    await expect(details).toHaveAccessibleName('Sent. Message details');
    await reader.unroute('**/conversations/*/receipts');
    await expect(details).toHaveAccessibleName('Delivered to at least one member. Message details',{timeout:20000});
    await details.click();
    const dialog = author.getByRole('dialog',{name:'Message details'});
    await expect(dialog.getByRole('listitem')).toHaveCount(1);
    await expect(dialog).toContainText('Receipt Reader');
    await expect(dialog).toContainText('Delivered');
    await open(reader);
    await expect(dialog.locator('li span')).toHaveText('Read',{timeout:15000});
    await expect(details).toHaveAccessibleName('Read by at least one member. Message details');
    await author.keyboard.press('Escape');
    await expect(details).toBeFocused();
    for (const width of [390,1024,1440,2560]) {
      await author.setViewportSize({width,height:width===390 ? 844 : 960});
      for (const theme of ['light','dark'] as const) {
        await setTheme(author,theme);
        await details.click();
        await expect(dialog.locator('li span')).toHaveText('Read');
        expect(await dialog.evaluate(el => {
          const box = el.getBoundingClientRect();
          const close = el.querySelector('button')!.getBoundingClientRect();
          return el.scrollWidth <= el.clientWidth + 1 && box.left >= 0 && box.right <= innerWidth &&
            box.bottom <= innerHeight && close.height >= 44 && close.left >= el.querySelector('h2')!.getBoundingClientRect().right;
        })).toBe(true);
        expect((await measureRenderedTextContrastAtSurface(dialog.locator('strong'))).ratio).toBeGreaterThanOrEqual(4.5);
        await author.screenshot({path:testInfo.outputPath(`receipts-${theme}-${width}.png`)});
        await author.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
      }
    }
    await expect(details).toBeFocused();
    await author.evaluate(() => localStorage.removeItem('zwei_selected_conversation'));
    await reloadSession(author);
    await waitForLiveConnection(author);
    await open(author);
    await expect(details).toHaveAccessibleName('Read by at least one member. Message details');
  } finally { await Promise.allSettled([author.close(),reader.close()]); }
});

test('favorites stay independent when archiving unpins a synchronized chat', async ({browser}, testInfo) => {
  test.setTimeout(150_000);
  const owner = await browser.newPage();
  const peer = await browser.newPage();
  const sibling = await browser.newPage();
  const email = uniqueEmail('pin-owner');
  const contact = uniqueEmail('favorite-contact');
  const navigate = (page: Page, name: string) => page.getByRole('navigation', {name:'Workspace'}).getByRole('button', {name, exact:true}).click();
  try {
    await register(owner, email, 'Fern Owner');
    await register(peer, contact, 'Willow Contact');
    await owner.getByPlaceholder('Name or email').fill(contact);
    await owner.locator('.search-result').filter({hasText:contact}).click();
    const pin = owner.getByRole('button', {name:'Pin Willow Contact', exact:true});
    const pinned = owner.waitForResponse(response => response.request().method() === 'PUT'
      && /^\/api\/chat\/organization\/pins\/[^/]+$/.test(new URL(response.url()).pathname));
    await pin.click();
    expect((await pinned).status()).toBe(204);
    await expect(owner.getByRole('heading', {name:'Pinned'})).toBeVisible();
    await owner.setViewportSize({width:390,height:844});
    await owner.getByRole('button',{name:'Back to chats'}).click();
    await navigate(owner,'People');
    const all = owner.getByRole('region',{name:'All contacts'});
    await all.getByRole('button',{name:'Favorite Willow Contact'}).click();
    const favorites = owner.getByRole('region',{name:'Favorites'});
    await expect(favorites.getByRole('button',{name:'Message Willow Contact'})).toBeVisible();
    await sibling.goto('/login');
    await login(sibling,email);
    await expect(sibling.getByRole('button',{name:'Unpin Willow Contact'})).toBeVisible();
    await navigate(peer,'People');
    await expect(peer.getByRole('region',{name:'All contacts'})).toContainText('Fern Owner');
    await expect(peer.getByRole('heading',{name:'Favorites'})).toHaveCount(0);
    for (const section of ['People','Chats']) {
      await navigate(owner,section);
      for (const width of [390,1024,1440,2560]) {
        await owner.setViewportSize({width,height:width===390 ? 844 : 960});
        for (const theme of ['light','dark'] as const) {
          await setTheme(owner,theme);
          const row = owner.locator(section==='People' ? '.contact-row' : '.conversation-row').first();
          await expect(row).toBeVisible();
          await row.hover();
          expect(await row.evaluate(el => {
            const buttons = Array.from(el.querySelectorAll('button'), b => b.getBoundingClientRect()).filter(b => b.width || b.height);
            return el.scrollWidth <= el.clientWidth + 1 && buttons.every((b,i) => b.width >= 44 && b.height >= 44 &&
              b.right <= innerWidth && (i === 0 || buttons[i-1].right <= b.left + 1));
          })).toBe(true);
          const heading = owner.getByRole('heading',{name:section==='People' ? 'Favorites' : 'Pinned',exact:true});
          expect((await measureRenderedTextContrastAtSurface(heading)).ratio).toBeGreaterThanOrEqual(4.5);
          await owner.screenshot({path:testInfo.outputPath(`organization-${section}-${theme}-${width}.png`)});
        }
      }
    }
    await owner.getByRole('button',{name:'Start a conversation'}).click();
    const start = owner.getByRole('dialog',{name:'Start a conversation'});
    await expect(start.getByRole('button',{name:'Message Willow Contact'})).toBeVisible();
    await expect(start).not.toContainText(email);
    await owner.screenshot({path:testInfo.outputPath('start-existing-contact.png')});
    await start.getByRole('button',{name:'New group'}).click();
    await owner.getByLabel('Group name').fill('Pine group');
    await owner.getByRole('checkbox', {name:'Willow Contact'}).check();
    await expect(owner.locator('.initial-members')).toContainText('2 of 16');
    await owner.screenshot({path:testInfo.outputPath('new-group-with-contact.png')});
    await owner.locator('.group-create-card').getByRole('button',{name:'Create group'}).click();
    await expect(owner.locator('.group-members li')).toHaveCount(2);
    await expect(owner.locator('.group-members')).toContainText('Willow Contact');
    await owner.locator('.group-manager-heading button').click();
    await owner.getByRole('button',{name:'Pin Pine group'}).click();
    await expect(owner.locator('.person-option').first()).toHaveAttribute('aria-label','Pine group');
    await owner.getByRole('button',{name:'Groups',exact:true}).click();
    await expect(owner.locator('.person-option')).toHaveCount(1);
    await owner.getByRole('button',{name:'All',exact:true}).click();
    await owner.getByRole('button',{name:'Archive Willow Contact'}).click();
    await expect(owner.getByRole('button',{name:'Unpin Willow Contact'})).toHaveCount(0);
    await owner.getByRole('button',{name:'Archived',exact:true}).click();
    await owner.getByRole('button',{name:'Restore Willow Contact'}).click();
    await expect(owner.getByText('No archived chats.')).toBeVisible();
    await owner.getByRole('button',{name:'All chats'}).click();
    await expect(pin).toBeVisible();
    await expect(sibling.getByRole('button',{name:'Pin Willow Contact',exact:true})).toBeVisible({timeout:22000});
    await navigate(sibling,'People');
    await expect(sibling.getByRole('region',{name:'Favorites'})).toContainText('Willow Contact');
  } finally {
    await Promise.allSettled([owner.close(), peer.close(), sibling.close()]);
  }
});

test('recipient isolation across chat switches and mobile Back', async ({browser}, testInfo) => {
  const sender = await browser.newPage();
  const a = await browser.newPage();
  const b = await browser.newPage();
  try {
    await register(sender, uniqueEmail('draft'), 'Draft Sender');
    for (const [peer, name] of [[a, 'First Peer'], [b, 'Second Peer']] as const) {
      const email = uniqueEmail('draft-peer');
      await register(peer, email, name);
      await sender.getByPlaceholder('Name or email').fill(email);
      await sender.locator('.search-result').filter({hasText: name}).click();
      await expect(sender.locator('.group-title-row h2')).toHaveText(name);
    }
    const row = (page: Page, name: string) => page.locator('.person-option').filter({hasText: name});
    const input = sender.locator('textarea[name=message]');
    await row(sender, 'First Peer').click();
    await expect(sender.locator('.group-title-row h2')).toHaveText('First Peer');
    await expect(input).toHaveValue('');
    await input.fill('first private');
    await expect(input).toHaveValue('first private');
    await input.selectText();
    await input.press('Control+b');
    await expect(input).toHaveValue('**first private**');
    await row(sender, 'Second Peer').click();
    await expect(input).toHaveValue('');
    await input.press('Control+z');
    await expect(input).toHaveValue('');
    await input.fill('second private');
    await row(sender, 'First Peer').click();
    await expect(input).toHaveValue('**first private**');
    await sender.setViewportSize({width: 390, height: 844});
    await sender.getByRole('button', {name: 'Back to chats'}).click();
    await row(sender, 'Second Peer').click();
    await expect(input).toHaveValue('second private');
    const more = sender.getByRole('button', {name: 'More chat actions'});
    await more.press('Enter');
    const sheet = sender.getByRole('dialog', {name: 'Chat actions'});
    await expect(sheet).toBeInViewport({ratio: 1});
    await sheet.getByRole('button', {name: 'Pin chat'}).click();
    await more.click();
    await sheet.getByRole('button', {name: 'Unpin chat'}).click();
    await more.click();
    await sheet.getByRole('button', {name: 'Calls'}).click();
    await sender.getByRole('button', {name: 'Close Calls'}).click();
    await expect(input).toHaveValue('second private');
    await sender.getByRole('button', {name: 'Contact details'}).click();
    await expect(sender.getByRole('region', {name: 'Contact details'})).toBeVisible();
    await sender.keyboard.press('Escape');
    await expect(sender.getByRole('button', {name: 'Contact details'})).toBeFocused();
    await sender.screenshot({path: testInfo.outputPath('restored-second.png')});
    await input.press('Enter');
    await expect(input).toHaveValue('');
    await sender.getByRole('button', {name: 'Back to chats'}).click();
    await row(sender, 'First Peer').click();
    await expect(input).toHaveValue('**first private**');
    await input.press('Enter');
    for (const [peer, own, foreign] of [[a, 'first private', 'second private'], [b, 'second private', 'first private']] as const) {
      await row(peer, 'Draft Sender').click();
      await expect(peer.getByText(own, {exact: true}).last()).toBeVisible();
      await expect(peer.getByText(foreign, {exact: true})).toHaveCount(0);
    }
  } finally { await Promise.all([sender, a, b].map(page => page.close())); }
});

test('appearance preview renders every wallpaper and readable sent color in both themes', async ({page}, testInfo) => {
  await register(page, uniqueEmail('appearance-preview'), 'Preview Person');
  await page.getByRole('navigation', {name: 'Workspace'}).getByRole('button', {name: 'Profile', exact: true}).click();
  const preview = page.locator('app-browser-settings .preview');
  const sent = preview.locator('.preview-sent');
  const surfaces = new Set<string>();
  for (const [style, pattern] of [['Plain', /^none$/], ['Mist', /^none$/], ['Dots', /image\/svg/]] as const) {
    await page.getByRole('button', {name: style, exact: true}).click();
    await expect(preview).toHaveAttribute('data-background', style);
    await expect(preview).toHaveCSS('background-image', pattern);
    surfaces.add(await preview.evaluate(el => getComputedStyle(el).background));
  }
  expect(surfaces.size).toBe(3);
  for (const theme of ['Dark', 'Light']) {
    await page.getByRole('button', {name: theme, exact: true}).click();
    await expect(page.locator('html')).toHaveClass(new RegExp(`${theme.toLowerCase()}-theme`));
    const surfaces = new Set<string>();
    for (const color of ['Mint', 'Sky', 'Sand', 'Stone', 'Lilac']) {
      const choice = page.getByRole('button', {name: color, exact: true});
      if (await choice.getAttribute('aria-pressed') !== 'true') await choice.click();
      await expect(sent).toHaveAttribute('data-bubble', color);
      const fill = await choice.locator('span').evaluate(node => getComputedStyle(node).backgroundColor);
      await expect(sent).toHaveCSS('background-color', fill);
      surfaces.add(fill);
      expect((await measureRenderedTextContrastAtSurface(sent)).ratio).toBeGreaterThanOrEqual(4.5);
    }
    expect(surfaces.size).toBe(5);
    for (const width of [390, 1024, 1440, 2560]) {
      await page.setViewportSize({width, height: width === 390 ? 844 : 960});
      await preview.scrollIntoViewIfNeeded();
      await expect(preview).toBeInViewport({ratio: 1});
      expect(await preview.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.screenshot({path: testInfo.outputPath(`appearance-${theme}-${width}.png`)});
    }
  }
});

test('private identity, invisible presence and appearance follow the account', async ({browser}, testInfo) => {
  test.setTimeout(150_000);
  const owner = await browser.newPage();
  const peer = await browser.newPage();
  const other = await browser.newPage();
  const email = uniqueEmail('identity-owner');
  try {
    await register(owner, email, 'Identity Owner');
    await register(peer, uniqueEmail('identity-peer'), 'Identity Peer');
    await other.goto('/login');
    await login(other, email);
    await Promise.all([owner, peer, other].map(page => waitForLiveConnection(page)));
    await owner.getByRole('navigation', {name: 'Workspace'}).getByRole('button', {name: 'Profile', exact: true}).click();
    const status = owner.getByRole('button', {name: 'Edit availability'});
    const identityPatches: unknown[] = [];
    owner.on('request', request => {
      if (request.method() === 'PATCH' && request.url().endsWith('/identity')) identityPatches.push(request.postDataJSON());
    });
    await status.click();
    const picker = owner.getByRole('dialog', {name: 'Availability'});
    await expect(picker.getByRole('button', {name: 'Online'})).toHaveAttribute('aria-pressed', 'true');
    await picker.getByRole('button', {name: 'Invisible'}).click();
    await expect(status).toContainText('Invisible');
    expect(identityPatches).toEqual([{availability: 'invisible'}]);
    const edit = owner.getByRole('dialog', {name: 'Edit profile'});
    const pencil = owner.getByRole('button', {name: 'Edit profile', exact: true});
    await pencil.click();
    await expect(owner.getByLabel('Display name', {exact: true})).toBeFocused();
    const png = await owner.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 120; canvas.height = 80;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#008573';
      ctx.fillRect(0,0,120,80);
      ctx.fillStyle = '#ff0000';
      ctx.fillRect(0,0,16,80);
      return canvas.toDataURL().split(',')[1];
    });
    const upload = owner.locator('app-avatar.edit input[type=file]');
    await upload.setInputFiles({name: 'iphone.heic', mimeType: 'image/heic', buffer: Buffer.from('unsupported image')});
    await expect(edit.getByRole('alert')).toContainText('HEIC photos aren’t supported');
    await expect(edit.getByRole('button', {name: 'Save profile'})).toBeDisabled();
    await upload.setInputFiles({name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('not an image')});
    await expect(edit.getByRole('alert')).toContainText('This picture could not be opened');
    await upload.setInputFiles({name: 'portrait.png', mimeType: 'image/png', buffer: Buffer.from(png,'base64')});
    const crop = owner.getByRole('dialog', {name: 'Adjust picture'});
    const apply = crop.getByRole('button', {name: 'Use picture'});
    const originalSize = owner.viewportSize()!;
    const originalTheme = await owner.evaluate(() => document.documentElement.className);
    for (const theme of ['light', 'dark']) {
      await owner.evaluate(theme => {
        document.documentElement.classList.remove('light-theme', 'dark-theme');
        document.documentElement.classList.add(`${theme}-theme`);
      }, theme);
      for (const width of [390, 1024, 1440, 2560]) {
        await owner.setViewportSize({width, height: width === 390 ? 844 : 960});
        await expect(apply).toBeInViewport({ratio: 1});
        expect(await crop.evaluate(el => {
          const [canvas, slider, footer] = ['canvas', 'input', 'footer'].map(s => el.querySelector(s)!.getBoundingClientRect());
          return el.scrollWidth <= el.clientWidth && canvas.width === canvas.height &&
            canvas.bottom <= slider.top && slider.bottom <= footer.top;
        })).toBe(true);
        expect((await measureRenderedTextContrastAtSurface(apply)).ratio).toBeGreaterThanOrEqual(4.5);
        if (width <= 1024) await crop.screenshot({path: testInfo.outputPath(`crop-${theme}-${width}.png`)});
      }
    }
    await owner.evaluate(theme => document.documentElement.className = theme, originalTheme);
    await owner.setViewportSize(originalSize);
    await crop.getByRole('slider').press('End');
    await expect(crop.getByRole('slider')).toHaveValue('4');
    await crop.getByRole('button', {name: 'Reset'}).click();
    const frame = crop.locator('canvas');
    const red = () => frame.evaluate(c => (c as HTMLCanvasElement).getContext('2d')!.getImageData(32,256,1,1).data[0]);
    expect(await red()).toBe(0);
    const box = (await frame.boundingBox())!;
    await owner.mouse.move(box.x + 10, box.y + box.height / 2);
    await owner.mouse.down();
    await owner.mouse.move(box.x + box.width, box.y + box.height / 2);
    await owner.mouse.up();
    expect(await red()).toBe(255);
    await apply.click();
    await expect(owner.locator('app-avatar.edit img')).toBeVisible();
    await owner.evaluate(() => {
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
        if (this.closest('app-avatar-editor')) {
          HTMLCanvasElement.prototype.getContext = original;
          return null;
        }
        return Reflect.apply(original, this, args);
      };
    });
    await upload.setInputFiles({name: 'another.png', mimeType: 'image/png', buffer: Buffer.from(png,'base64')});
    await expect(crop.getByRole('alert')).toContainText('Could not prepare picture');
    await expect(apply).toBeDisabled();
    await crop.getByRole('button', {name: 'Reset'}).click();
    await expect(apply).toBeEnabled();
    await crop.getByRole('button', {name: 'Cancel'}).click();
    await expect(owner.locator('app-avatar.edit img')).toHaveJSProperty('naturalWidth', 512);
    await owner.getByLabel('Display name', {exact: true}).fill('Mint Person');
    await owner.getByLabel('Bio', {exact: true}).fill('Shared with\ncontacts only');
    await expect(edit).toContainText('Line breaks are saved as spaces');
    await owner.route('**/identity', route => route.request().method() === 'PATCH' ? route.fulfill({status: 503}) : route.continue());
    await edit.getByRole('button', {name: 'Save profile'}).click();
    await expect(edit.getByRole('alert')).toBeVisible();
    await expect(edit.locator('textarea')).toHaveValue('Shared with\ncontacts only');
    await owner.unroute('**/identity');
    await owner.route('**/api/chat/pictures/users/**', route =>
      route.request().method() === 'PUT' ? route.fulfill({status: 503}) : route.continue());
    await edit.getByRole('button', {name: 'Save profile'}).click();
    await expect(edit.getByRole('alert')).toContainText('Could not save the picture');
    await expect(edit.locator('app-avatar.edit img')).toBeVisible();
    await owner.unroute('**/api/chat/pictures/users/**');
    await owner.getByRole('button', {name: 'Save profile'}).click();
    await expect(edit).toBeHidden();
    expect(identityPatches.at(-1)).toEqual({display_name: 'Mint Person', bio: 'Shared with contacts only'});
    await expect(status).toContainText('Invisible');
    await expect(owner.getByRole('group', {name: 'Appearance'})).toBeVisible();
    await owner.getByRole('button', {name: 'Lilac'}).click();
    await owner.getByRole('button', {name: 'Mist', exact: true}).click();
    await expect(other.locator('html')).toHaveAttribute('data-bubble','Lilac',{timeout: 22000});
    await expect(other.locator('html')).toHaveAttribute('data-background','Mist');
    await setTheme(other, 'dark');
    await owner.getByRole('button', {name: 'Dark', exact: true}).click();
    const example = owner.locator('app-browser-settings .preview');
    const wallpaper = await example.evaluate(el => getComputedStyle(el).backgroundImage);
    const bubble = await example.locator('.preview-sent').evaluate(el => getComputedStyle(el).backgroundColor);
    const request = peer.waitForResponse(response => response.url().endsWith('/api/chat/pictures') && response.request().method() === 'POST');
    await peer.getByPlaceholder('Name or email').fill(email);
    await expect(peer.locator('.search-result')).toContainText('Mint Person');
    expect(await (await request).json()).toEqual([]);
    await peer.locator('.search-result').click();
    await expect(peer.locator('.chat-presence')).toHaveText('Offline');
    await peer.getByRole('button', {name: 'Contact details'}).click();
    const card = peer.getByRole('region', {name: 'Contact details'});
    await expect(card).toContainText('Shared with contacts only');
    await expect.poll(() => card.locator('img').evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(512);
    await peer.getByRole('button', {name: 'Contact details'}).click();
    await peer.getByPlaceholder('Write a message…').fill('Check appearance');
    await peer.getByPlaceholder('Write a message…').press('Enter');
    await other.locator('.person-option[aria-label="Identity Peer"]').click();
    await other.getByPlaceholder('Write a message…').fill('See you tomorrow!');
    await other.getByPlaceholder('Write a message…').press('Enter');
    const delivered = other.locator('.message-own .message-content').filter({hasText: 'See you tomorrow!'});
    await expect(delivered).toHaveCSS('background-color', bubble);
    await expect(other.locator('main.chat-panel')).toHaveCSS('background-image', wallpaper);
    expect((await measureRenderedTextContrastAtSurface(delivered.locator('p span').first())).ratio).toBeGreaterThanOrEqual(4.5);
    await other.screenshot({path: testInfo.outputPath('appearance-thread-dark.png')});
    const priorWrites = identityPatches.length;
    const quiet = owner.getByRole('dialog', {name: 'Silence alerts'});
    for (const width of [390, 1024, 1440, 2560]) {
      await owner.setViewportSize({width,height:width===390 ? 844 : 960});
      for (const theme of ['light','dark'] as const) {
        await setTheme(owner,theme);
        await pencil.click();
        await edit.getByLabel('Display name').fill('Draft Person');
        await edit.locator('textarea').fill('A wrapping biography with a second line\nthat will become a space.');
        await expect(edit.locator('app-avatar')).toHaveCount(1);
        await expect(edit.locator('summary')).toHaveCount(0);
        await expect(edit.getByRole('button', {name: 'Save profile'})).toBeInViewport({ratio: 1});
        expect(await edit.evaluate(el => {
          const parts = ['input[name=display]', 'textarea', 'app-avatar', 'footer'].map(selector => el.querySelector(selector)!.getBoundingClientRect());
          return el.scrollWidth <= el.clientWidth + 1 && parts.every((r,i) => r.width > 0 && r.left >= 0 && r.right <= innerWidth && (!i || r.top >= parts[i-1].bottom));
        })).toBe(true);
        expect((await measureRenderedTextContrastAtSurface(edit.locator('h2'))).ratio).toBeGreaterThanOrEqual(4.5);
        await owner.screenshot({path:testInfo.outputPath(`identity-${theme}-${width}.png`)});
        await edit.getByRole('button', {name: 'Cancel'}).click();
        await expect(pencil).toBeFocused();
        await expect(owner.locator('.identity strong')).toHaveText('Mint Person');
        await status.click();
        await expect(picker.getByRole('button', {name: 'Invisible'})).toHaveAttribute('aria-pressed', 'true');
        await owner.screenshot({path:testInfo.outputPath(`availability-${theme}-${width}.png`)});
        await picker.getByRole('button', {name: 'Do not disturb'}).click();
        await expect(quiet.getByRole('button', {name: 'Until I turn it off'})).toBeInViewport({ratio: 1});
        await owner.screenshot({path:testInfo.outputPath(`quiet-${theme}-${width}.png`)});
        await quiet.getByRole('button', {name: 'Back'}).click();
        await owner.keyboard.press('Escape');
        await expect(status).toBeFocused();
      }
    }
    expect(identityPatches).toHaveLength(priorWrites);
    await status.click();
    await picker.getByRole('button', {name: 'Do not disturb'}).click();
    const saved = owner.waitForResponse(r => r.url().endsWith('/identity') && r.request().method() === 'PATCH');
    await quiet.getByRole('button', {name: '30 minutes'}).click();
    const expiry = (await (await saved).json()).dnd_until;
    expect(identityPatches.at(-1)).toEqual({availability: 'dnd', minutes: 30});
    await expect(status.locator('time')).toHaveAttribute('datetime', expiry);
    await pencil.click();
    await expect(edit.getByLabel('Display name')).toHaveValue('Mint Person');
    await edit.getByLabel('Bio', {exact: true}).fill('New bio');
    await edit.getByRole('button', {name: 'Save profile'}).click();
    await expect(edit).toBeHidden();
    expect(identityPatches.at(-1)).toEqual({bio: 'New bio'});
    await expect(status.locator('time')).toHaveAttribute('datetime', expiry);
    await expect(peer.locator('.chat-presence')).toHaveText('Do not disturb', {timeout: 20000});
    await peer.getByRole('button', {name: 'Start audio call'}).click();
    await expect(owner.getByRole('button', {name: 'Accept', exact: true})).toBeVisible();
    await owner.getByRole('button', {name: 'Decline'}).click();
  } finally {
    await Promise.allSettled([owner.close(), peer.close(), other.close()]);
  }
});

test('call history persists missed calls and clears the badge on sibling devices', async ({browser}, testInfo) => {
  test.setTimeout(120_000);
  const caller = await browser.newPage();
  const recipient = await browser.newPage();
  const sibling = await browser.newPage();
  const email = uniqueEmail('history-recipient');
  try {
    await register(caller, uniqueEmail('history-caller'), 'History Caller');
    await register(recipient, email, 'History Recipient');
    await sibling.goto('/login');
    await login(sibling, email);
    await Promise.all([caller, recipient, sibling].map(page => waitForLiveConnection(page)));
    await caller.getByPlaceholder('Name or email').fill(email);
    await caller.locator('.search-result').filter({hasText: email}).click();
    await caller.getByRole('button', {name: 'Start audio call'}).click();
    await expect(recipient.getByText('Incoming audio call.')).toBeVisible();
    await expect(recipient.locator('.past-event.missed')).toContainText('Missed call', {timeout: 48_000});
    await expect(sibling.locator('.missed-count')).toHaveText('1', {timeout: 12_000});
    await recipient.getByRole('navigation', {name: 'Workspace'}).getByRole('button', {name: /^Calls/}).click();
    await expect(recipient.locator('.past-call.missed')).toContainText('History Caller');
    const filters = recipient.getByRole('group', {name: 'Filter calls'});
    await filters.getByRole('button', {name: 'Groups'}).click();
    await expect(recipient.locator('.past-call')).toHaveCount(0);
    await filters.getByRole('button', {name: 'Missed'}).click();
    await expect(recipient.locator('.past-call.missed')).toContainText('History Caller');
    await expect(sibling.locator('.missed-count')).toHaveCount(0, {timeout: 12_000});
    await reloadSession(recipient);
    const failedScopes = new Set<string>();
    await recipient.route('**/api/chat/calls/acknowledge?*', route => {
      const request = route.request();
      const scope = new URL(request.url()).search;
      if (request.method() !== 'POST' || failedScopes.has(scope)) return route.continue();
      failedScopes.add(scope);
      return route.abort('failed');
    });
    await recipient.getByRole('navigation', {name: 'Workspace'}).getByRole('button', {name: 'Calls'}).click();
    const row = recipient.locator('.past-call.missed');
    await expect(row).toHaveCount(1);
    const callsNotice = recipient.getByRole('alert').filter({hasText: 'Could not clear missed calls.'});
    const threadNotice = recipient.getByRole('alert').filter({hasText: 'Could not clear missed calls in this conversation.'});
    const checkNotice = async (notice: Locator) => {
      await notice.scrollIntoViewIfNeeded();
      await expect(notice.getByRole('button', {name: 'Retry'})).toBeInViewport({ratio: 1});
      expect(await notice.evaluate(element => {
        const text = element.querySelector('p')!.getBoundingClientRect();
        const button = element.querySelector('button')!.getBoundingClientRect();
        const box = element.getBoundingClientRect();
        return element.scrollWidth <= element.clientWidth + 1 && box.left >= 0 && box.right <= innerWidth &&
          (text.right <= button.left || text.bottom <= button.top);
      })).toBe(true);
      expect((await measureRenderedTextContrastAtSurface(notice.locator('p'))).ratio).toBeGreaterThanOrEqual(4.5);
    };
    for (const width of [390, 1024, 1440, 2560]) {
      await recipient.setViewportSize({width, height: width === 390 ? 844 : 960});
      const back = recipient.getByRole('button', {name: 'Back to chats'});
      if (width === 390 && await back.isVisible()) {
        await back.click();
        await recipient.getByRole('navigation', {name: 'Workspace'}).getByRole('button', {name: 'Calls'}).click();
      }
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(recipient, theme);
        await checkNotice(callsNotice);
        await expect(row).toBeInViewport({ratio: 1});
        await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await expect(row.locator('.call-outcome')).toHaveCSS('text-decoration-line', 'none');
        expect((await measureRenderedTextContrastAtSurface(row.locator('.call-outcome'))).ratio).toBeGreaterThanOrEqual(4.5);
        expect((await measureRenderedTextContrastAtSurface(row.locator('time'))).ratio).toBeGreaterThanOrEqual(4.5);
        expect(await row.evaluate(element => {
          const buttons = [...element.querySelectorAll('button')].map(button => button.getBoundingClientRect());
          return element.scrollWidth <= element.clientWidth + 1 && buttons.every((box, i) =>
            box.width >= 44 && box.height >= 44 && (!i || box.left >= buttons[i-1].right));
        })).toBe(true);
        expect((await measureRenderedTextContrastAtSurface(row.locator('strong'))).ratio).toBeGreaterThanOrEqual(4.5);
        await recipient.screenshot({path: testInfo.outputPath(`history-${theme}-${width}.png`)});
      }
    }
    await callsNotice.getByRole('button', {name: 'Retry'}).click();
    await expect(callsNotice).toHaveCount(0);
    await row.locator('.past-detail').click();
    await expect(recipient.locator('.past-event.missed')).toHaveCount(1);
    for (const width of [390, 1024, 1440, 2560]) {
      await recipient.setViewportSize({width, height: width === 390 ? 844 : 960});
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(recipient, theme);
        await checkNotice(threadNotice);
        await recipient.screenshot({path: testInfo.outputPath(`history-thread-${theme}-${width}.png`)});
      }
    }
    await threadNotice.getByRole('button', {name: 'Retry'}).click();
    await expect(threadNotice).toHaveCount(0);
    await expect(recipient.locator('.past-event.missed')).toHaveCount(1);
    expect(failedScopes.size).toBe(2);
    await recipient.getByRole('navigation', {name: 'Workspace'}).getByRole('button', {name: 'Calls'}).click();
    await row.getByRole('button', {name: 'Audio call History Caller'}).click();
    await expect(caller.getByText('Incoming audio call.')).toBeVisible();
    await caller.getByRole('button', {name: 'Decline'}).click();
    await expect(recipient.locator('.past-event').filter({hasText: 'Declined'})).toHaveCount(1, {timeout: 12_000});
    const callback = recipient.locator('.past-event.missed').getByRole('button', {name: 'Call back History Caller'});
    await callback.press('Enter');
    await expect(caller.getByText('Incoming audio call.')).toBeVisible();
    await caller.getByRole('button', {name: 'Decline'}).click();
    await expect(caller.locator('.missed-count')).toHaveCount(0);
  } finally {
    await Promise.allSettled([caller.close(), recipient.close(), sibling.close()]);
  }
});

test('direct no-answer timeout converges to terminal call UI', async ({browser}, testInfo) => {
  // The production ringing lease is 30 seconds; retain a passing artifact of the terminal state.
  test.setTimeout(90_000);
  const callerEmail = uniqueEmail('no-answer-caller');
  const recipientEmail = uniqueEmail('no-answer-recipient');
  const callerContext = await browser.newContext({viewport: {width: 390, height: 844}});
  const recipientContext = await browser.newContext({viewport: {width: 390, height: 844}});
  const caller = await callerContext.newPage();
  const recipient = await recipientContext.newPage();

  try {
    await register(caller, callerEmail, 'No Answer Caller');
    await register(recipient, recipientEmail, 'No Answer Recipient');
    await Promise.all([waitForLiveConnection(caller), waitForLiveConnection(recipient)]);
    await caller.getByPlaceholder('Name or email').fill(recipientEmail);
    await caller.locator('.search-result').filter({hasText: recipientEmail}).click();
    await recipient.getByPlaceholder('Name or email').fill(callerEmail);
    await recipient.locator('.search-result').filter({hasText: callerEmail}).click();

    await caller.getByRole('button', {name: 'Start audio call'}).click();
    await expect(caller.getByText('Ringing...')).toBeVisible();
    const ringing = caller.locator('.outgoing-call-strip');
    await expect(ringing.locator('.call-presentation-avatar')).toBeHidden();
    await expect(ringing.locator('.call-presentation-copy strong')).toBeHidden();
    await expect(ringing.getByRole('button', {name: 'Cancel', exact: true})).toBeVisible();
    expect(await ringing.evaluate(el => {
      const status = el.querySelector('.call-presentation-copy span')!.getBoundingClientRect();
      const cancel = el.querySelector('.call-actions button')!.getBoundingClientRect();
      return Math.abs((status.top + status.bottom - cancel.top - cancel.bottom) / 2);
    })).toBeLessThan(2);
    expect(await ringing.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().height <= 56)).toBe(true);
    await caller.screenshot({path: testInfo.outputPath('compact-outgoing-ringing.png')});
    await expect(recipient.getByText('Incoming audio call.')).toBeVisible();
    await expect.poll(() => caller.locator('.call-terminal-notice').getByText('No answer.', {exact: true}).isVisible(), {timeout: 45_000}).toBe(true);

    // The terminal notice is the only direct-call UI during its dismissal window.
    await expect(caller.locator('app-call-terminal-notice')).toBeVisible();
    await expect(caller.locator('app-direct-call-surface')).toHaveCount(0);
    await expect(caller.getByText('No answer.', {exact: true})).toHaveCount(1);
    const noAnswerSupportCopy = caller.locator('.call-terminal-notice').getByRole('button', {name: 'Copy support reference'});
    await expect(noAnswerSupportCopy).toBeVisible();
    // Capture the terminal message before its five-second auto-dismissal. The
    // screenshots below deliberately retain the separate post-dismissal matrix.
    await setTheme(caller, 'light');
    await expect(caller.locator('.direct-call-terminal')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await caller.screenshot({path: testInfo.outputPath('direct-call-no-answer-terminal-visible-mobile.png'), fullPage: false});
    await setTheme(caller, 'dark');
    await caller.screenshot({path: testInfo.outputPath('direct-call-no-answer-terminal-visible-dark-mobile.png'), fullPage: false});
    await setTheme(caller, 'light');
    await expect(caller.getByText('Ringing...')).not.toBeVisible();
    await expect(caller.getByRole('button', {name: 'Cancel'})).toHaveCount(0);
    await expect(caller.getByRole('button', {name: 'End call'})).toHaveCount(0);
    await expect(caller.getByRole('button', {name: 'Start audio call'})).toBeEnabled();
    await expect(caller.getByPlaceholder('Write a message…')).toBeEnabled();
    await expect(recipient.getByRole('status', {name: 'Call status', exact: true}).getByText('Call ended.', {exact: true})).toBeVisible();
    await expect(recipient.getByText('Incoming audio call.')).not.toBeVisible();
    await expect(recipient.getByRole('button', {name: 'Start audio call'})).toBeEnabled();
    await expect(recipient.getByPlaceholder('Write a message…')).toBeEnabled();

    await expect(caller.locator('app-call-terminal-notice')).toHaveCount(0, {timeout: 10_000});
    // Terminal-state acceptance matrix: light/dark at desktop and mobile widths.
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(caller, theme);
      for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
        await caller.setViewportSize(viewport);
        await expect(caller.locator('.call-panel')).not.toBeVisible();
        await expect(caller.getByText('Ringing...')).not.toBeVisible();
        await expect(caller.getByRole('button', {name: 'Start audio call'})).toBeEnabled();
        await expect(caller.getByPlaceholder('Write a message…')).toBeEnabled();
        const containment = await caller.evaluate(() => ({scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth}));
        expect(containment.scrollWidth, `${theme}/${viewport.width}px terminal call viewport overflow`).toBeLessThanOrEqual(containment.clientWidth + 1);
        await caller.screenshot({path: testInfo.outputPath(`direct-call-no-answer-terminal-${theme}-${viewport.width}.png`), fullPage: false});
      }
    }
  } finally {
    await Promise.allSettled([callerContext.close(), recipientContext.close()]);
  }
});

test('shows group members who are typing by name and tracks each member independently', async ({browser}, testInfo) => {
  test.setTimeout(180_000);
  const participants = [
    {name: 'Typing owner', email: uniqueEmail('typing-owner')},
    {name: 'Alice', email: uniqueEmail('typing-alice')},
    {name: 'Bob', email: uniqueEmail('typing-bob')},
    {name: 'Carol', email: uniqueEmail('typing-carol')},
  ];
  const contexts = await Promise.all(participants.map(() => browser.newContext({viewport: {width: 1440, height: 900}})));
  const pages = await Promise.all(contexts.map(context => context.newPage()));
  const [owner, alice, bob, carol] = pages;
  if (!owner || !alice || !bob || !carol) throw new Error('Group typing browser pages were not created');

  try {
    for (const [index, page] of pages.entries()) await register(page, participants[index].email, participants[index].name);
    await Promise.all(pages.map(waitForLiveConnection));
    const ownerToken = await authenticatedToken(contexts[0], participants[0].email, 'typing-owner');
    const memberIDs = await Promise.all(participants.slice(1).map(user => userID(contexts[0], ownerToken, user.email)));
    const created = await contexts[0].request.post(`${chatBase}/api/chat/groups`, {
      headers: {Authorization: `${ownerToken.token_type} ${ownerToken.access_token}`},
      data: {name: 'Typing group', member_ids: memberIDs},
    });
    expect(created.status()).toBe(201);

    for (const page of pages) {
      await reloadSession(page);
      const group = page.locator('.person-option').filter({hasText: 'Typing group'});
      await expect(group).toBeVisible({timeout: 10_000});
      await group.click();
    }
    const typingIndicator = owner.locator('.typing-indicator');
    const aliceComposer = alice.getByPlaceholder('Write a message…');
    const bobComposer = bob.getByPlaceholder('Write a message…');
    const carolComposer = carol.getByPlaceholder('Write a message…');
    await aliceComposer.fill('typing');
    await expect(typingIndicator).toHaveText('Alice is typing…');
    await bobComposer.fill('typing');
    await expect(typingIndicator).toHaveText('Alice and Bob are typing…');
    await carolComposer.fill('typing');
    await expect(typingIndicator).toHaveText('Alice, Bob, and Carol are typing…');

    for (const theme of ['light', 'dark'] as const) {
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
        await owner.setViewportSize(viewport);
        await setTheme(owner, theme);
        await expect(typingIndicator).toHaveText('Alice, Bob, and Carol are typing…');
        const typingContrast = await measureRenderedTextContrast(typingIndicator);
        expect(typingContrast.ratio, `${theme}/${viewport.width}px group typing text contrast: ${JSON.stringify(typingContrast)}`).toBeGreaterThanOrEqual(4.5);
        const geometry = await typingIndicator.evaluate(element => {
          const indicator = element.getBoundingClientRect();
          const header = element.closest('header')?.getBoundingClientRect();
          return {left: indicator.left, right: indicator.right, top: indicator.top, bottom: indicator.bottom, header: header && {left: header.left, right: header.right, top: header.top, bottom: header.bottom}, viewportWidth: window.innerWidth};
        });
        expect(geometry.viewportWidth).toBe(viewport.width);
        expect(geometry.left).toBeGreaterThanOrEqual(0);
        expect(geometry.right).toBeLessThanOrEqual(viewport.width + 1);
        expect(geometry.header).toBeDefined();
        expect(geometry.top).toBeGreaterThanOrEqual(geometry.header?.top ?? 0);
        expect(geometry.bottom).toBeLessThanOrEqual((geometry.header?.bottom ?? 0) + 1);
        await owner.screenshot({path: testInfo.outputPath(`group-typing-${theme}-${viewport.width}.png`), fullPage: false});
        await owner.waitForTimeout(1_250);
        await aliceComposer.fill(`typing ${theme} ${viewport.width}`);
        await bobComposer.fill(`typing ${theme} ${viewport.width}`);
        await carolComposer.fill(`typing ${theme} ${viewport.width}`);
      }
    }

    await aliceComposer.fill('');
    await expect(typingIndicator).toHaveText('Bob and Carol are typing…');
    await bobComposer.fill('');
    await expect(typingIndicator).toHaveText('Carol is typing…');
    await carolComposer.fill('');
    await expect(typingIndicator).toHaveCount(0);
    await owner.screenshot({path: testInfo.outputPath('group-typing-stopped.png'), fullPage: false});
  } finally {
    await Promise.allSettled(contexts.map(context => context.close()));
  }
});

test('GIPHY media is click-to-load, profile opt-in persists, and disabled policy keeps links only', async ({browser}, testInfo) => {
  test.setTimeout(120_000);
  const aliceEmail = uniqueEmail('giphy-alice');
  const bobEmail = uniqueEmail('giphy-bob');
  const aliceContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const bobContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const alice = await aliceContext.newPage();
  const bob = await bobContext.newPage();
  const mediaRequests: string[] = [];
  const credentialedProviderRequests: string[] = [];
  const suppliedRendition = 'https://media2.giphy.com/media/v1.Y2lkPTc5MGI3NjExcmNlZHQwd2hybXFhOTN6Y3hndms1Z2pyZjkzeGo2Z2libTFhbm9sNCZlcD12MV9pbnRlcm5hbF9naWZfYnlfaWQmY3Q9Zw/gh6gFVh35jyzNvHegl/giphy.gif';
  let failSuppliedRendition = false;
  let restoreGiphySource: (() => Promise<void>) | undefined;
  const gif = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180"><rect width="320" height="180" rx="12" fill="#46a7bd"/><circle cx="160" cy="90" r="45" fill="#f6c86c"/></svg>';
  const tinyGif = Buffer.from('R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=', 'base64');
  const mockProvider = async (route: import('@playwright/test').Route): Promise<void> => {
    mediaRequests.push(route.request().url());
    if (route.request().headers().cookie || route.request().headers().authorization) credentialedProviderRequests.push(route.request().url());
    if (failSuppliedRendition && route.request().url().split('?')[0] === suppliedRendition) {
      await route.fulfill({status: 504, contentType: 'text/html', body: '<!doctype html><title>Gateway timeout</title><h1>504 Gateway Timeout</h1>'});
      return;
    }
    const tinyRendition = route.request().url().includes('fixture=auto');
    await route.fulfill({status: 200, contentType: tinyRendition ? 'image/gif' : 'image/svg+xml', headers: {'Access-Control-Allow-Origin': '*'}, body: tinyRendition ? tinyGif : gif});
  };
  await Promise.all([aliceContext.addCookies([{name: 'provider-session', value: 'must-not-leak', domain: 'giphy.com', path: '/', secure: true, sameSite: 'None'}]),
    bobContext.addCookies([{name: 'provider-session', value: 'must-not-leak', domain: 'giphy.com', path: '/', secure: true, sameSite: 'None'}])]);
  await Promise.all([
    alice.route('https://media1.giphy.com/**', mockProvider), bob.route('https://media1.giphy.com/**', mockProvider),
    alice.route('https://media2.giphy.com/**', mockProvider), bob.route('https://media2.giphy.com/**', mockProvider),
    alice.route('https://media4.giphy.com/**', mockProvider), bob.route('https://media4.giphy.com/**', mockProvider),
    alice.route('https://media.giphy.com/**', mockProvider), bob.route('https://media.giphy.com/**', mockProvider),
  ]);

  try {
    await register(alice, aliceEmail, 'GIPHY Alice');
    await register(bob, bobEmail, 'GIPHY Bob');
    await Promise.all([waitForLiveConnection(alice), waitForLiveConnection(bob)]);
    const nonAdminToken = await authenticatedToken(bobContext, bobEmail, 'inline-media-non-admin');
    const nonAdminResponse = await bobContext.request.get(`${adminBase}/api/admin/media-sources/giphy`, {
      headers: {Authorization: `${nonAdminToken.token_type} ${nonAdminToken.access_token}`},
    });
    expect(nonAdminResponse.status()).toBe(403);
    await alice.getByPlaceholder('Name or email').fill(bobEmail);
    await alice.locator('.search-result').filter({hasText: bobEmail}).click();
    await expect(alice.getByPlaceholder('Write a message…')).toBeEnabled();
    await bob.locator('.person-option').filter({hasText: 'GIPHY Alice'}).click();

    const direct = `${suppliedRendition}?fixture=one`;
    await alice.getByPlaceholder('Write a message…').fill(direct);
    await alice.getByRole('button', {name: 'Send message'}).click();
    const directMedia = bob.locator('app-inline-giphy').nth(0);
    await expect(directMedia.getByRole('link', {name: 'Open original GIPHY link'})).toHaveAttribute('href', direct);
    await expect(directMedia.getByRole('button', {name: 'Load GIPHY media'})).toBeVisible();
    expect(mediaRequests).toHaveLength(0);
    for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 768}, {width: 390, height: 844}]) {
      await bob.setViewportSize(viewport);
      for (const theme of ['light', 'dark']) {
        await bob.evaluate(value => {
          document.documentElement.classList.toggle('dark-theme', value === 'dark');
          document.body.classList.toggle('dark-theme', value === 'dark');
        }, theme);
        const geometry = await bob.evaluate(() => {
          const button = document.querySelector<HTMLButtonElement>('app-inline-giphy button');
          const box = button?.getBoundingClientRect();
          return {scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
            left: box?.left ?? -1, right: box?.right ?? Number.MAX_SAFE_INTEGER, color: button ? getComputedStyle(button).color : ''};
        });
        expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
        expect(geometry.left).toBeGreaterThanOrEqual(0);
        expect(geometry.right).toBeLessThanOrEqual(viewport.width + 1);
        expect(geometry.color).not.toBe('');
        if (viewport.width === 390) await bob.screenshot({path: testInfo.outputPath(`giphy-click-${theme}-mobile.png`)});
      }
    }
    await bob.evaluate(() => { document.documentElement.classList.remove('dark-theme'); document.body.classList.remove('dark-theme'); });
    await bob.setViewportSize({width: 390, height: 844});
    const sourceButton = directMedia.getByRole('button', {name: 'Load GIPHY media'});
    const buttonBox = await sourceButton.boundingBox();
    expect(buttonBox).not.toBeNull();
    expect(buttonBox!.x).toBeGreaterThanOrEqual(0);
    expect(buttonBox!.x + buttonBox!.width).toBeLessThanOrEqual(391);
    expect(await bob.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
    await sourceButton.click();
    await expect.poll(() => mediaRequests.length).toBe(1);
    const loadedImage = directMedia.locator('img');
    await expect(loadedImage).toBeVisible();
    await expect.poll(() => loadedImage.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    const sentMediaGeometry = await bob.evaluate(() => {
      const image = document.querySelector<HTMLImageElement>('.message-history app-inline-giphy img');
      const bubble = image?.closest<HTMLElement>('.message-bubble');
      const history = document.querySelector<HTMLElement>('.message-history');
      const composer = document.querySelector<HTMLElement>('.composer');
      if (!image || !bubble || !history || !composer) return null;
      const imageRect = image.getBoundingClientRect(); const bubbleRect = bubble.getBoundingClientRect();
      const historyRect = history.getBoundingClientRect(); const composerRect = composer.getBoundingClientRect();
      return {imageBottom: imageRect.bottom, bubbleBottom: bubbleRect.bottom, historyBottom: historyRect.bottom, composerTop: composerRect.top,
        historyClientBottom: historyRect.top + history.clientHeight, imageWidth: imageRect.width, bubbleWidth: bubbleRect.width};
    });
    expect(sentMediaGeometry).not.toBeNull();
    expect(sentMediaGeometry!.imageBottom).toBeLessThanOrEqual(sentMediaGeometry!.bubbleBottom - 10);
    expect(sentMediaGeometry!.bubbleBottom).toBeLessThanOrEqual(sentMediaGeometry!.historyClientBottom);
    expect(sentMediaGeometry!.composerTop - sentMediaGeometry!.historyBottom).toBeGreaterThanOrEqual(8);
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(bob, theme);
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 768}, {width: 390, height: 844}]) {
        await bob.setViewportSize(viewport);
        await expect(loadedImage).toBeVisible();
        const geometry = await bob.evaluate(() => {
          const image=document.querySelector<HTMLImageElement>('.message-history app-inline-giphy img');
          const bubble=image?.closest<HTMLElement>('.message-bubble'); const history=document.querySelector<HTMLElement>('.message-history');
          const composer=document.querySelector<HTMLElement>('.composer');
          if (!image || !bubble || !history || !composer) return null;
          const i=image.getBoundingClientRect(); const b=bubble.getBoundingClientRect(); const h=history.getBoundingClientRect(); const c=composer.getBoundingClientRect();
          return {imageLeft:i.left,imageRight:i.right,imageBottom:i.bottom,imageWidth:i.width,imageHeight:i.height,bubbleLeft:b.left,bubbleRight:b.right,bubbleBottom:b.bottom,
            historyClientBottom:h.top+history.clientHeight,historyBottom:h.bottom,composerTop:c.top,documentWidth:document.documentElement.scrollWidth,clientWidth:document.documentElement.clientWidth,
            bubbleBackground:getComputedStyle(image.closest('.message-content')!).backgroundColor};
        });
        expect(geometry).not.toBeNull();
        expect(geometry!.imageLeft).toBeGreaterThanOrEqual(geometry!.bubbleLeft);
        expect(geometry!.imageRight).toBeLessThanOrEqual(geometry!.bubbleRight);
        expect(geometry!.imageWidth).toBeGreaterThan(100);
        expect(geometry!.imageHeight).toBeGreaterThan(50);
        expect(geometry!.imageBottom).toBeLessThanOrEqual(geometry!.bubbleBottom - 10);
        expect(geometry!.bubbleBottom).toBeLessThanOrEqual(geometry!.historyClientBottom);
        expect(geometry!.composerTop - geometry!.historyBottom).toBeGreaterThanOrEqual(8);
        expect(geometry!.documentWidth).toBeLessThanOrEqual(geometry!.clientWidth + 1);
        expect(geometry!.bubbleBackground).toBe(theme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(32, 44, 42)');
        await bob.screenshot({path:testInfo.outputPath(`giphy-loaded-latest-${theme}-${viewport.width}.png`)});
      }
    }
    expect(credentialedProviderRequests).toHaveLength(0);

    const share = 'https://giphy.com/gifs/dancing-cat-YsTs5ltWtEhnq';
    await alice.getByPlaceholder('Write a message…').fill(share);
    await alice.getByRole('button', {name: 'Send message'}).click();
    const shareMedia = bob.locator('app-inline-giphy').nth(1);
    await expect(shareMedia.getByRole('link', {name: 'Open original GIPHY link'})).toHaveAttribute('href', share);
    await expect(shareMedia.getByText(/share links open on GIPHY/)).toBeVisible();
    await expect(shareMedia.locator('iframe')).toHaveCount(0);
    await expect(shareMedia.getByRole('button', {name: 'Load GIPHY media'})).toHaveCount(0);
    expect(mediaRequests).toHaveLength(1);

    await visitProfileRoute(alice);
    await alice.getByRole('checkbox', {name: 'Automatically load approved GIPHY images and GIFs'}).check();
    await expect(alice.getByRole('checkbox', {name: 'Automatically load approved GIPHY images and GIFs'})).toBeChecked();
    await alice.screenshot({path: testInfo.outputPath('giphy-profile-preference-mobile.png')});
    await alice.evaluate(() => { document.documentElement.classList.add('dark-theme'); document.body.classList.add('dark-theme'); });
    await expect(alice.getByRole('checkbox', {name: 'Automatically load approved GIPHY images and GIFs'})).toBeVisible();
    await alice.screenshot({path: testInfo.outputPath('giphy-profile-preference-dark-mobile.png')});
    await alice.evaluate(() => { document.documentElement.classList.remove('dark-theme'); document.body.classList.remove('dark-theme'); });
    await reloadSession(alice);
    await expect(alice.getByRole('checkbox', {name: 'Automatically load approved GIPHY images and GIFs'})).toBeChecked();
    await alice.getByRole('link', {name: 'Back to chats'}).click();
    await expect(alice).toHaveURL(/\/home$/);
    await expect(alice.getByPlaceholder('Write a message…')).toBeEnabled();
    const auto = 'https://media1.giphy.com/media/cZ7rmKfFYOvYI/200.webp?fixture=auto';
    await bob.getByPlaceholder('Write a message…').fill(auto);
    await bob.getByRole('button', {name: 'Send message'}).click();
    await expect(alice.locator('app-inline-giphy img[src*="fixture=auto"]')).toBeVisible();
    expect(mediaRequests.some(url => url.includes('fixture=auto'))).toBe(true);
    const tinyImageSize = await alice.locator('app-inline-giphy img[src*="fixture=auto"]').evaluate(image => {
      const rect = image.getBoundingClientRect();
      return {width: rect.width, height: rect.height};
    });
    expect(tinyImageSize.width, 'a 1px provider rendition must not expand into a blank media panel').toBeLessThanOrEqual(2);
    expect(tinyImageSize.height, 'a 1px provider rendition must not expand into a blank media panel').toBeLessThanOrEqual(2);
    await expect(alice.locator('app-inline-giphy img')).toHaveCount(2);
    await alice.setViewportSize({width: 390, height: 844});
    await alice.screenshot({path: testInfo.outputPath('giphy-auto-loaded-mobile.png')});

    const failed = suppliedRendition;
    failSuppliedRendition = true;
    await bob.getByPlaceholder('Write a message…').fill(failed);
    await bob.getByRole('button', {name: 'Send message'}).click();
    // The opted-in account auto-loads this image; its failed request must leave the source link visible.
    await expect(bob.locator('.message-history .message-pending-label')).toHaveCount(0);
    await expect(bob.locator('.message-history app-inline-giphy a[href="' + failed + '"]')).toBeVisible();
    const failedInlineMedia = alice.locator('app-inline-giphy').filter({has: alice.locator(`a[href="${failed}"]`)});
    const failedLoadButton = failedInlineMedia.getByRole('button', {name: 'Load GIPHY media'});
    if (await failedLoadButton.isVisible()) await failedLoadButton.click();
    await expect(alice.getByText('Media could not be loaded. Use the original link above or retry loading it.')).toBeVisible();
    const retryMedia = failedInlineMedia.getByRole('button', {name: 'Retry loading GIPHY media'});
    await expect(retryMedia).toBeVisible();
    await expect(alice.getByRole('link', {name: 'Open original GIPHY link'}).last()).toHaveAttribute('href', failed);
    await expect(failedInlineMedia.locator('img')).toHaveCount(0);
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(alice, theme);
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 768}, {width: 390, height: 844}]) {
        await alice.setViewportSize(viewport);
        const fallback = failedInlineMedia.getByRole('status');
        await expect(fallback).toBeVisible();
        await fallback.scrollIntoViewIfNeeded();
        const geometry = await failedInlineMedia.evaluate(container => {
          const fallback = container.querySelector<HTMLElement>('[role="status"]');
          const retry = container.querySelector<HTMLButtonElement>('button[aria-label="Retry loading GIPHY media"]');
          const link = container.querySelector<HTMLAnchorElement>('a');
          const fallbackRect = fallback?.getBoundingClientRect();
          const retryRect = retry?.getBoundingClientRect();
          const linkRect = link?.getBoundingClientRect();
          return {documentWidth: document.documentElement.scrollWidth, viewportWidth: document.documentElement.clientWidth,
            fallback: fallbackRect ? {left: fallbackRect.left, right: fallbackRect.right, top: fallbackRect.top, bottom: fallbackRect.bottom} : null,
            retry: retryRect ? {left: retryRect.left, right: retryRect.right, top: retryRect.top, bottom: retryRect.bottom} : null,
            link: linkRect ? {left: linkRect.left, right: linkRect.right, top: linkRect.top, bottom: linkRect.bottom} : null};
        });
        const context = `${theme}/${viewport.width}x${viewport.height} GIPHY timeout fallback ${JSON.stringify(geometry)}`;
        expect(geometry.documentWidth, context).toBeLessThanOrEqual(geometry.viewportWidth + 1);
        const mediaHeight = await failedInlineMedia.evaluate(element => element.getBoundingClientRect().height);
        expect(mediaHeight, `${context} should collapse the failed media slot`).toBeLessThan(150);
        expect(geometry.fallback, context).not.toBeNull();
        expect(geometry.retry, context).not.toBeNull();
        expect(geometry.link, context).not.toBeNull();
        if (geometry.fallback && geometry.retry && geometry.link) {
          expect(geometry.fallback.left, context).toBeGreaterThanOrEqual(0);
          expect(geometry.fallback.right, context).toBeLessThanOrEqual(viewport.width + 1);
          expect(geometry.fallback.top, context).toBeGreaterThanOrEqual(0);
          expect(geometry.fallback.bottom, context).toBeLessThanOrEqual(viewport.height + 1);
          expect(geometry.retry.left, context).toBeGreaterThanOrEqual(0);
          expect(geometry.retry.right, context).toBeLessThanOrEqual(viewport.width + 1);
          expect(geometry.retry.top, context).toBeGreaterThanOrEqual(0);
          expect(geometry.retry.bottom, context).toBeLessThanOrEqual(viewport.height + 1);
          expect(geometry.link.left, context).toBeGreaterThanOrEqual(0);
          expect(geometry.link.right, context).toBeLessThanOrEqual(viewport.width + 1);
          expect(geometry.link.top, context).toBeGreaterThanOrEqual(0);
          expect(geometry.link.bottom, context).toBeLessThanOrEqual(viewport.height + 1);
        }
        if ((theme === 'light' && viewport.width === 1440) || (theme === 'dark' && viewport.width === 390)) {
          await alice.screenshot({path: testInfo.outputPath(`giphy-504-fallback-${theme}-${viewport.width}.png`), fullPage: false});
        }
      }
    }
    const failedAttemptCount = mediaRequests.length;
    failSuppliedRendition = false;
    await retryMedia.click();
    const retriedMedia = failedInlineMedia.locator('img');
    await expect(retriedMedia).toBeVisible();
    await expect.poll(() => retriedMedia.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    expect(mediaRequests.length).toBeGreaterThan(failedAttemptCount);

    for (let index = 0; index < 4; index++) {
      await bob.getByPlaceholder('Write a message…').fill(`https://media1.giphy.com/media/cZ7rmKfFYOvYI/200.gif?auto-bound=${index}`);
      await bob.getByRole('button', {name: 'Send message'}).click();
      await expect(bob.getByPlaceholder('Write a message…')).toBeEnabled();
    }
    // Every approved rendition loads after opt-in, including beyond the former three-image cap.
    await expect(alice.locator('app-inline-giphy img')).toHaveCount(7);
    for (let index = 0; index < 4; index++) {
      const url = `https://media1.giphy.com/media/cZ7rmKfFYOvYI/200.gif?auto-bound=${index}`;
      const media = alice.locator('app-inline-giphy').filter({has: alice.locator(`a[href="${url}"]`)});
      const image = media.locator('img');
      await image.scrollIntoViewIfNeeded();
      await expect(image).toBeVisible();
      await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      await expect(media.getByRole('button', {name: 'Load GIPHY media'})).toHaveCount(0);
      expect(mediaRequests).toContain(url);
    }

    const adminToken = await authenticatedToken(aliceContext, adminEmail, 'inline-media-admin');
    const adminHeaders = {Authorization: `${adminToken.token_type} ${adminToken.access_token}`};
    const policyURL = `${adminBase}/api/admin/media-sources/giphy`;
    const currentPolicyResponse = await aliceContext.request.get(policyURL, {headers: adminHeaders});
    expect(currentPolicyResponse.status()).toBe(200);
    const currentPolicy = await currentPolicyResponse.json() as {enabled: boolean};
    restoreGiphySource = async () => { await aliceContext.request.put(policyURL, {headers: adminHeaders, data: {enabled: currentPolicy.enabled}}); };
    const disableResponse = await aliceContext.request.put(policyURL, {headers: adminHeaders, data: {enabled: false}});
    expect(disableResponse.status()).toBe(200);
    expect(await disableResponse.json()).toEqual({enabled: false});
    await reloadSession(alice);
    await expect(alice.getByPlaceholder('Write a message…')).toBeEnabled();
    const requestCountBeforeDisabledItem = mediaRequests.length;
    const disabledURL = 'https://media1.giphy.com/media/cZ7rmKfFYOvYI/200.gif?fixture=disabled';
    await bob.getByPlaceholder('Write a message…').fill(disabledURL);
    await bob.getByRole('button', {name: 'Send message'}).click();
    const disabledInlineMedia = alice.locator('app-inline-giphy').filter({has: alice.locator(`a[href="${disabledURL}"]`)});
    await expect(disabledInlineMedia.getByText('GIPHY media is disabled by the administrator.')).toBeVisible();
    await expect(disabledInlineMedia.getByRole('link', {name: 'Open original GIPHY link'})).toHaveAttribute('href', disabledURL);
    expect(mediaRequests).toHaveLength(requestCountBeforeDisabledItem);
    const disabledGeometry = await alice.evaluate(() => ({scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth}));
    expect(disabledGeometry.scrollWidth).toBeLessThanOrEqual(disabledGeometry.clientWidth + 1);
  } finally {
    await restoreGiphySource?.();
    await Promise.allSettled([aliceContext.close(), bobContext.close()]);
  }
});

test('hides persisted legacy stickers while showing ordinary and GIPHY history in direct and group chats', async ({browser}) => {
  test.setTimeout(150_000);
  const senderEmail = uniqueEmail('legacy-sticker-sender');
  const recipientEmail = uniqueEmail('legacy-sticker-recipient');
  const senderContext = await browser.newContext({viewport:{width:1440,height:900}});
  const recipientContext = await browser.newContext({viewport:{width:1440,height:900}});
  const sender = await senderContext.newPage(); const recipient = await recipientContext.newPage();
  try {
    await register(sender, senderEmail, 'Legacy sticker sender');
    await register(recipient, recipientEmail, 'Legacy sticker recipient');
    await Promise.all([waitForLiveConnection(sender), waitForLiveConnection(recipient)]);
    const token = await authenticatedToken(senderContext, senderEmail, 'legacy-sticker-history');
    const headers = {Authorization:`${token.token_type} ${token.access_token}`};
    const recipientID = await userID(senderContext, token, recipientEmail);
    const postMessage = async (conversationID: string, body: string, content_type: 'text' | 'sticker') => senderContext.request.post(`${chatBase}/api/chat/v2/conversations/${conversationID}/messages`, {
      headers, data:{client_message_id:crypto.randomUUID(), body, content_type},
    });
    const seedLegacySticker = async (conversationID: string, body: string) => {
      const response = await postMessage(conversationID, body, 'text');
      expect(response.status()).toBe(201);
      const message = await response.json() as {id: string};
      await markPersistedMessageAsLegacySticker(conversationID, message.id);
      const history = await senderContext.request.get(`${chatBase}/api/chat/conversations/${conversationID}/messages`, {headers});
      expect(history.status()).toBe(200);
      const result = await history.json() as {messages: {id: string; body: string; content_type: string}[]};
      expect(result.messages).toEqual(expect.arrayContaining([expect.objectContaining({id: message.id, body, content_type: 'sticker'})]));
    };
    const directResponse = await senderContext.request.post(`${chatBase}/api/chat/conversations`, {headers, data:{other_user_id:recipientID}});
    expect(directResponse.status()).toBe(201);
    const direct = await directResponse.json() as {id:string};
    await seedLegacySticker(direct.id, 'cat');
    await reloadSession(recipient); await waitForPresenceReady(recipient);
    await recipient.locator('.person-option').filter({hasText:'Legacy sticker sender'}).click();
    await expect(recipient.locator('.empty-messages')).toContainText('Sticker messages are no longer shown.');
    await expect(recipient.locator('.message-history .message-bubble')).toHaveCount(0);
    expect((await postMessage(direct.id, 'Visible direct text', 'text')).status()).toBe(201);
    expect((await postMessage(direct.id, 'https://media1.giphy.com/media/cZ7rmKfFYOvYI/200.gif', 'text')).status()).toBe(201);
    await reloadSession(recipient); await waitForPresenceReady(recipient);
    await recipient.locator('.person-option').filter({hasText:'Legacy sticker sender'}).click();
    const directHistory = recipient.locator('.message-history');
    await expect(directHistory.getByText('Visible direct text')).toBeVisible();
    await expect(directHistory.getByRole('link', {name:'Open original GIPHY link'})).toHaveAttribute('href', 'https://media1.giphy.com/media/cZ7rmKfFYOvYI/200.gif');
    await expect(directHistory.locator('.message-sticker')).toHaveCount(0);
    await expect(directHistory).not.toContainText('cat');

    const groupResponse = await senderContext.request.post(`${chatBase}/api/chat/groups`, {headers, data:{name:`Legacy sticker group ${Date.now()}`, member_ids:[recipientID]}});
    expect(groupResponse.status()).toBe(201);
    const group = await groupResponse.json() as {id:string;name:string};
    await seedLegacySticker(group.id, 'heart');
    expect((await postMessage(group.id, 'Visible group text', 'text')).status()).toBe(201);
    expect((await postMessage(group.id, 'https://media1.giphy.com/media/cZ7rmKfFYOvYI/200.gif', 'text')).status()).toBe(201);
    await reloadSession(recipient); await waitForPresenceReady(recipient);
    await recipient.locator('.person-option').filter({hasText:group.name}).click();
    const groupHistory = recipient.locator('.message-history');
    await expect(groupHistory.getByText('Visible group text')).toBeVisible();
    await expect(groupHistory.getByRole('link', {name:'Open original GIPHY link'})).toHaveAttribute('href', 'https://media1.giphy.com/media/cZ7rmKfFYOvYI/200.gif');
    await expect(groupHistory.locator('.message-sticker')).toHaveCount(0);
    await expect(groupHistory).not.toContainText('heart');
  } finally { await Promise.allSettled([senderContext.close(),recipientContext.close()]); }
});

test('searches, stages, cancels, and sends GIPHY URLs in direct and group chats', async ({browser}, testInfo) => {
  test.setTimeout(180_000);
  const senderEmail = uniqueEmail('giphy-sender');
  const recipientEmail = uniqueEmail('giphy-recipient');
  const contexts = [await browser.newContext({viewport: {width: 1440, height: 900}}), await browser.newContext({viewport: {width: 1440, height: 900}})];
  const [senderContext, recipientContext] = contexts;
  const sender = await senderContext.newPage();
  const recipient = await recipientContext.newPage();
  const gifURL = 'https://media3.giphy.com/media/v1.c2FuaXRpemVkLXRva2Vu/approved42/200.gif';
  let malformedResponseSent = false;
  let searchRequests = 0;
  const searchOffsets: number[] = [];
  let routeSearchLimit = '';
  let pageFailureSent = false;
  const pageRequestGates: Array<{entered: Deferred<void>; response: Deferred<void>}> = [];
  let expectedSearchQuery = 'cats';
  let mediaPolicyMode: 'enabled' | 'disabled' | 'failure' = 'enabled';
  let mediaPolicyRequests = 0;
  let giphyKeyMode: 'enabled' | 'failure' = 'enabled';
  let giphyKeyRequests = 0;
  await senderContext.route('**/api/auth/giphy-key', route => {
    giphyKeyRequests++;
    expect(route.request().headers().authorization).toMatch(/^Bearer /);
    if (giphyKeyMode === 'failure') return route.fulfill({status: 503, json: {error: 'unavailable'}});
    return route.fulfill({headers: {'cache-control': 'no-store'}, json: {api_key: 'public-e2e-key'}});
  });
  await senderContext.route('**/api/auth/media-policy', route => {
    mediaPolicyRequests++;
    if (mediaPolicyMode === 'failure') return route.abort();
    return route.fulfill({json: {giphy_enabled: mediaPolicyMode === 'enabled'}});
  });
  await senderContext.route('https://api.giphy.com/v1/gifs/search**', async route => {
    searchRequests++;
    const headers = route.request().headers();
    expect(headers.authorization).toBeUndefined(); expect(headers.cookie).toBeUndefined(); expect(headers.referer).toBeUndefined();
    const searchParams = new URL(route.request().url()).searchParams;
    expect(searchParams.get('q')).toBe(expectedSearchQuery);
    expect(searchParams.get('rating')).toBe('g');
    expect(searchParams.get('limit')).toBe('50');
    if (!malformedResponseSent) {
      malformedResponseSent = true;
      return route.fulfill({headers: {'access-control-allow-origin': 'https://chat.localhost'}, json: {data: [{id:'malformed'}]}});
    }
    if (searchParams.get('q') === 'nothing') {
      return route.fulfill({headers: {'access-control-allow-origin': 'https://chat.localhost'}, json: {data: [], meta: {pagination: {offset: 0, count: 0, total_count: 0}}}});
    }
    if (searchParams.get('q') === 'limited') {
      return route.fulfill({status: 429, headers: {'access-control-allow-origin': 'https://chat.localhost'}, json: {meta: {status: 429, msg: 'Rate limit exceeded', pagination: {offset: 0, count: 0, total_count: 0}}, data: []}});
    }
    const offset = Number(searchParams.get('offset'));
    routeSearchLimit = searchParams.get('limit') ?? '';
    searchOffsets.push(offset);
    if (offset === 50) {
      const requestGate = pageRequestGates.shift();
      expect(requestGate, 'each offset=50 provider request has a prepared route-entry signal').toBeDefined();
      requestGate?.entered.resolve();
      await requestGate?.response.promise;
    }
    if (offset === 50 && !pageFailureSent) { pageFailureSent = true; return route.fulfill({status: 503, headers: {'access-control-allow-origin': 'https://chat.localhost'}, json: {message: 'temporary provider failure'}}); }
    const pageItems = offset === 50 ? Array.from({length: 5}, (_, index) => ({id: `fixture-cat-${50 + index}`, title: `Cat GIF ${50 + index}`, rating: 'g', images: {fixed_height: {url: gifURL}}}))
      : Array.from({length: 50}, (_, index) => ({id: `fixture-cat-${index}`, title: index === 0 ? 'Cat GIF' : `Cat GIF ${index}`, rating: 'g', images: {fixed_height: {url: gifURL}}}));
    return route.fulfill({headers: {'access-control-allow-origin': 'https://chat.localhost'}, json: {data: pageItems, meta: {pagination: {offset, count: pageItems.length, total_count: 55}}}});
  });
  await senderContext.route('https://media3.giphy.com/**', route => route.fulfill({status: 504, body: 'media upstream timeout'}));
  const runGiphySearch = async () => {
    const searchButton = sender.getByRole('button', {name: 'Search', exact: true});
    await expect(searchButton).toBeEnabled();
    await searchButton.click();
  };
  try {
    await register(sender, senderEmail, 'GIF sender'); await register(recipient, recipientEmail, 'GIF recipient');
    await Promise.all([waitForLiveConnection(sender), waitForLiveConnection(recipient)]);
    await sender.getByPlaceholder('Name or email').fill(recipientEmail);
    await sender.locator('.search-result').filter({hasText: recipientEmail}).click();
    await recipient.locator('.person-option').filter({hasText: 'GIF sender'}).click();

    for (const theme of ['light', 'dark'] as const) {
      await setTheme(sender, theme);
      await setTheme(recipient, theme);
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 768}, {width: 390, height: 844}]) {
        await sender.setViewportSize(viewport);
        const requestsBeforeOpening = searchRequests;
        const keyRequestsBeforeOpening = giphyKeyRequests;
        const pickerTrigger = sender.getByRole('button', {name: 'Open GIPHY picker'});
        await expect(pickerTrigger).toHaveText('GIF');
        await expect(sender.locator('.composer button').filter({hasText: /^GIF$/})).toHaveCount(1);
        const composerGeometry = await sender.locator('.composer').evaluate(element => {
          const controls = Array.from(element.querySelectorAll<HTMLElement>('.composer-picker-trigger, button[aria-label="Send message"]'));
          return controls.filter(control => control.checkVisibility()).map(control => {
            const rect = control.getBoundingClientRect();
            return {label: control.getAttribute('aria-label'), left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom};
          });
        });
        expect(composerGeometry.map(control => control.label), `${theme}/${viewport.width} composer trigger/send geometry`)
          .toEqual(['Formatting', 'Open emoji picker', ...(viewport.width > 760 ? ['Mention someone'] : []), 'Open GIPHY picker', 'Send message']);
        for (let index = 0; index < composerGeometry.length; index++) {
          const control = composerGeometry[index];
          expect(control.left, `${theme}/${viewport.width} ${control.label} left containment ${JSON.stringify(composerGeometry)}`).toBeGreaterThanOrEqual(0);
          expect(control.right, `${theme}/${viewport.width} ${control.label} right containment ${JSON.stringify(composerGeometry)}`).toBeLessThanOrEqual(viewport.width + 1);
          expect(control.top, `${theme}/${viewport.width} ${control.label} top containment ${JSON.stringify(composerGeometry)}`).toBeGreaterThanOrEqual(0);
          expect(control.bottom, `${theme}/${viewport.width} ${control.label} bottom containment ${JSON.stringify(composerGeometry)}`).toBeLessThanOrEqual(viewport.height + 1);
          for (const adjacent of composerGeometry.slice(index + 1)) {
            const overlaps = control.left < adjacent.right && adjacent.left < control.right && control.top < adjacent.bottom && adjacent.top < control.bottom;
            expect(overlaps, `${theme}/${viewport.width} composer controls overlap: ${JSON.stringify({control, adjacent, composerGeometry})}`).toBe(false);
          }
        }
        const picker = sender.locator('#giphy-picker');
        const keyboardOpening = (theme === 'light' && viewport.width === 2560) || viewport.width === 1024;
        if (keyboardOpening) { await pickerTrigger.focus(); await pickerTrigger.press('Enter'); }
        else await pickerTrigger.click();
        const query = sender.getByRole('searchbox', {name: 'Search GIPHY'});
        expect(await query.getAttribute('maxlength')).toBe('50');
        if (keyboardOpening) {
          await expect(query).toBeFocused();
          const focusStyle = await query.evaluate(element => {const style=getComputedStyle(element);return {outlineStyle:style.outlineStyle,outlineWidth:style.outlineWidth};});
          expect(focusStyle.outlineStyle).not.toBe('none'); expect(parseFloat(focusStyle.outlineWidth)).toBeGreaterThan(0);
          if (viewport.width === 1024) await sender.screenshot({path:testInfo.outputPath(`giphy-picker-focused-${theme}-1024.png`)});
        }
        await expect(picker.getByText('Your search term and network metadata are sent directly to GIPHY when you search.')).toBeVisible();
        expect(searchRequests).toBe(requestsBeforeOpening);
        expect(giphyKeyRequests).toBe(keyRequestsBeforeOpening);
        if (keyboardOpening) {
          await query.press('Escape');
          await expect(picker).toHaveCount(0);
          await expect(pickerTrigger).toBeFocused();
          await pickerTrigger.click();
          await expect(picker).toBeVisible();
          expect(searchRequests).toBe(requestsBeforeOpening);
          expect(giphyKeyRequests).toBe(keyRequestsBeforeOpening);
        }
        pageFailureSent = false;
        await query.fill('cats'); await runGiphySearch();
        if (theme === 'light' && viewport.width === 2560) {
          await expect(picker.getByRole('alert')).toContainText('GIPHY search failed. Try again.');
          const retry = sender.getByRole('button', {name:'Retry'}); await expect(retry).toBeEnabled(); await retry.click();
        }
        await expect(picker.getByText('Powered by GIPHY')).toBeVisible();
        if (keyboardOpening) {
          expectedSearchQuery = 'nothing';
          await query.fill('nothing'); await runGiphySearch();
          await expect(picker.getByRole('status')).toContainText('No G-rated GIFs found.');
          await sender.screenshot({path:testInfo.outputPath(`giphy-empty-${theme}-${viewport.width}.png`)});
          expectedSearchQuery = 'cats';
          await query.fill('cats'); await runGiphySearch();
        }
        await expect(picker.getByRole('button', {name: 'Preview Cat GIF', exact: true})).toBeVisible();
        expect(searchOffsets.at(-1)).toBe(0);
        expect(routeSearchLimit).toBe('50');
        const results = picker.locator('.giphy-results');
        await expect(results.locator('button')).toHaveCount(50);
        const firstResult = results.locator('button').first();
        const firstBaseFilter = await firstResult.evaluate(button => getComputedStyle(button).filter);
        await firstResult.hover();
        await expect.poll(() => firstResult.evaluate(button => getComputedStyle(button).filter)).not.toBe(firstBaseFilter);
        await sender.screenshot({path:testInfo.outputPath(`giphy-picker-hover-${theme}-${viewport.width}.png`)});
        await firstResult.focus();
        const firstRing = await firstResult.evaluate(button => {
          const r=button.getBoundingClientRect(); const s=button.parentElement as HTMLElement;
          const style=getComputedStyle(button); const edge=parseFloat(style.outlineWidth)+parseFloat(style.outlineOffset);
          const left=s.getBoundingClientRect().left+s.clientLeft; const top=s.getBoundingClientRect().top+s.clientTop;
          return {left:r.left-edge,right:r.right+edge,top:r.top-edge,bottom:r.bottom+edge,scrollLeft:left,scrollRight:left+s.clientWidth,scrollTop:top,scrollBottom:top+s.clientHeight,outline:style.outlineStyle};
        });
        expect(firstRing.outline).toBe('solid');
        expect(firstRing.left).toBeGreaterThanOrEqual(firstRing.scrollLeft);
        expect(firstRing.right).toBeLessThanOrEqual(firstRing.scrollRight);
        expect(firstRing.top).toBeGreaterThanOrEqual(firstRing.scrollTop);
        expect(firstRing.bottom).toBeLessThanOrEqual(firstRing.scrollBottom);
        await sender.screenshot({path:testInfo.outputPath(`giphy-picker-focus-first-${theme}-${viewport.width}.png`)});

        // Hold each page response long enough to capture the actual pending UI state.
        pageFailureSent = false;
        const initialPageRequest = {entered: createDeferred<void>(), response: createDeferred<void>()};
        pageRequestGates.push(initialPageRequest);
        await results.evaluate(element => { element.scrollTop = element.scrollHeight; });
        await initialPageRequest.entered.promise;
        await expect(picker.getByRole('status')).toContainText('Loading more GIFs…');
        await sender.screenshot({path:testInfo.outputPath(`giphy-pagination-loading-${theme}-${viewport.width}.png`)});
        initialPageRequest.response.resolve();
        await expect(picker.getByRole('alert')).toContainText('Could not load more GIFs.');
        await expect(results.locator('button')).toHaveCount(50);
        await sender.screenshot({path:testInfo.outputPath(`giphy-pagination-error-retry-${theme}-${viewport.width}.png`)});

        const retryPageRequest = {entered: createDeferred<void>(), response: createDeferred<void>()};
        pageRequestGates.push(retryPageRequest);
        await picker.getByRole('button', {name:'Retry loading more'}).click();
        await retryPageRequest.entered.promise;
        await expect(picker.getByRole('status')).toContainText('Loading more GIFs…');
        await sender.screenshot({path:testInfo.outputPath(`giphy-pagination-retry-loading-${theme}-${viewport.width}.png`)});
        retryPageRequest.response.resolve();
        await expect(results.locator('button')).toHaveCount(55);
        await expect(picker.getByRole('status')).toContainText('End of GIPHY results.');
        expect(searchOffsets.at(-1)).toBe(50);
        await results.evaluate(element => { element.scrollTop = element.scrollHeight; });
        const lastResult = results.locator('button').last();
        await lastResult.hover(); await lastResult.focus();
        const lastRing = await lastResult.evaluate(button => {
          const r=button.getBoundingClientRect(); const s=button.parentElement as HTMLElement;
          const style=getComputedStyle(button); const edge=parseFloat(style.outlineWidth)+parseFloat(style.outlineOffset);
          const left=s.getBoundingClientRect().left+s.clientLeft; const top=s.getBoundingClientRect().top+s.clientTop;
          return {left:r.left-edge,right:r.right+edge,top:r.top-edge,bottom:r.bottom+edge,scrollLeft:left,scrollRight:left+s.clientWidth,scrollTop:top,scrollBottom:top+s.clientHeight,outline:style.outlineStyle};
        });
        expect(lastRing.outline).toBe('solid');
        expect(lastRing.left).toBeGreaterThanOrEqual(lastRing.scrollLeft);
        expect(lastRing.right).toBeLessThanOrEqual(lastRing.scrollRight);
        expect(lastRing.top).toBeGreaterThanOrEqual(lastRing.scrollTop);
        expect(lastRing.bottom).toBeLessThanOrEqual(lastRing.scrollBottom);
        await sender.screenshot({path:testInfo.outputPath(`giphy-pagination-end-${theme}-${viewport.width}.png`)});
        await expect(picker.locator('.giphy-results .giphy-thumbnail-fallback').first()).toBeVisible();
        await expect(picker.locator('.giphy-results img')).toHaveCount(0);
        const geometry = await picker.evaluate(element => {
          const r=element.getBoundingClientRect(); const t=document.querySelector<HTMLElement>('[aria-controls="giphy-picker"]')?.getBoundingClientRect();
          const style=getComputedStyle(element); const parse=(color:string)=>color.match(/[\d.]+/g)?.slice(0,3).map(Number) ?? [0,0,0];
          const luminance=(rgb:number[])=>rgb.map(value=>value/255).map(value=>value<=0.04045?value/12.92:((value+0.055)/1.055)**2.4).reduce((sum,value,index)=>sum+value*[0.2126,0.7152,0.0722][index],0);
          const foreground=luminance(parse(style.color)); const background=luminance(parse(style.backgroundColor));
          return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,triggerTop:t?.top ?? 0,scrollWidth:document.documentElement.scrollWidth,clientWidth:document.documentElement.clientWidth,
            surface:style.backgroundColor,text:style.color,contrast:(Math.max(foreground,background)+0.05)/(Math.min(foreground,background)+0.05)};
        });
        expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
        expect(geometry.left).toBeGreaterThanOrEqual(0); expect(geometry.right).toBeLessThanOrEqual(viewport.width + 1);
        expect(geometry.top).toBeGreaterThanOrEqual(0); expect(geometry.bottom).toBeLessThanOrEqual(viewport.height + 1);
        expect(geometry.bottom).toBeLessThanOrEqual(geometry.triggerTop + 1);
        expect(geometry.contrast).toBeGreaterThanOrEqual(4.5);
        expect(geometry.surface).toBe(theme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(32, 44, 42)');
        expect(geometry.text).toBe(theme === 'light' ? 'rgb(23, 32, 51)' : 'rgb(241, 245, 249)');
        await sender.screenshot({path:testInfo.outputPath(`giphy-picker-${theme}-${viewport.width}.png`)});
        await sender.getByRole('button', {name: 'Preview Cat GIF', exact: true}).click();
        await expect(picker.getByText('GIPHY media could not be loaded. You can still send the link or open the original GIF.')).toBeVisible();
        if (keyboardOpening) await sender.screenshot({path:testInfo.outputPath(`giphy-preview-media-failure-${theme}-${viewport.width}.png`)});
        const messageCountBeforeCancel = await sender.locator('.message-history .message-bubble').count();
        await sender.getByRole('button', {name: 'Cancel'}).click();
        await expect(sender.locator('.message-history .message-bubble')).toHaveCount(messageCountBeforeCancel);
        await query.fill('cats'); await runGiphySearch();
        await sender.getByRole('button', {name:'Preview Cat GIF', exact:true}).click();
        await sender.getByRole('button', {name:'Open emoji picker'}).click();
        await expect(picker).toHaveCount(0);
        await expect(sender.locator('#emoji-picker')).toBeVisible();
        await expect(sender.locator('.message-history .message-bubble')).toHaveCount(messageCountBeforeCancel);
        await pickerTrigger.click();
        await expect(sender.locator('#emoji-picker')).toHaveCount(0);
        await expect(query).toHaveValue('');
        await expect(picker.getByRole('button', {name:'Send', exact:true})).toHaveCount(0);
        await query.fill('cats'); await runGiphySearch();
        await sender.getByRole('button', {name:'Preview Cat GIF', exact:true}).click(); await sender.getByRole('button', {name:'Send', exact:true}).click();
        const incomingLink = recipient.locator('.message-history').getByRole('link', {name:'Open original GIPHY link'}).last();
        const outgoingLink = sender.locator('.message-history').getByRole('link', {name:'Open original GIPHY link'}).last();
        await expect(incomingLink).toHaveAttribute('href', gifURL);
        for (const link of [incomingLink, outgoingLink]) {
          const contrast = await link.evaluate(element => {
            const color = (value: string) => value.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? [0, 0, 0];
            const luminance = (rgb: number[]) => rgb.map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
            const foregroundColor = getComputedStyle(element).color;
            const backgroundColor = getComputedStyle(element.closest('.message-content') as HTMLElement).backgroundColor;
            const foreground = luminance(color(foregroundColor));
            const background = luminance(color(backgroundColor));
            return {ratio: (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05), foregroundColor, backgroundColor, own: element.closest('.message-bubble')?.classList.contains('message-own')};
          });
          expect(contrast.ratio, `${theme} GIPHY link contrast ${JSON.stringify(contrast)}`).toBeGreaterThanOrEqual(4.5);
          console.info(`Direct GIPHY rendered contrast ${theme} ${contrast.own ? 'outgoing' : 'incoming'}: ${JSON.stringify(contrast)}`);
        }
        await expect(sender.locator('.message-history .message-pending-label')).toHaveCount(0);
        if (viewport.width === 1440 || viewport.width === 390) {
          await sender.screenshot({path:testInfo.outputPath(`giphy-delivered-outgoing-${theme}-${viewport.width}.png`)});
          await recipient.screenshot({path:testInfo.outputPath(`giphy-delivered-incoming-${theme}-${viewport.width}.png`)});
        }
      }
    }

    for (const theme of ['light', 'dark'] as const) {
      await setTheme(sender, theme);
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 768}, {width: 390, height: 844}]) {
        await sender.setViewportSize(viewport);
        const draft = sender.getByRole('textbox', {name:'Message', exact:true});
        const emojiTrigger = sender.getByRole('button', {name:'Open emoji picker'});
        const giphyTrigger = sender.getByRole('button', {name:'Open GIPHY picker'});
        await draft.fill('preserved draft');
        await draft.press('Shift+Enter');
        await expect(draft).toHaveValue('preserved draft\n');
        await draft.press('Backspace');
        const navigation = sender.getByRole('navigation', {name: 'Workspace'});
        if (viewport.width <= 760) {
          await expect(navigation).toBeHidden();
        } else {
          await navigation.getByRole('button', {name: 'People'}).click();
          await expect(sender.locator('.recent-people')).toBeVisible();
          await navigation.getByRole('button', {name: 'Chats'}).click();
          await expect(draft).toHaveValue('preserved draft');
        }
        await draft.focus();
        await emojiTrigger.click();
        await expect(draft).toBeFocused();
        await expect(emojiTrigger).toHaveAttribute('aria-expanded', 'true');
        const geometry = await sender.locator('#emoji-picker').evaluate(element => { const r=element.getBoundingClientRect(); const t=document.querySelector<HTMLElement>('[aria-controls="emoji-picker"]')?.getBoundingClientRect(); return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,triggerTop:t?.top ?? 0,scrollWidth:document.documentElement.scrollWidth,clientWidth:document.documentElement.clientWidth}; });
        expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
        expect(geometry.left).toBeGreaterThanOrEqual(0); expect(geometry.right).toBeLessThanOrEqual(viewport.width + 1);
        expect(geometry.top).toBeGreaterThanOrEqual(0); expect(geometry.bottom).toBeLessThanOrEqual(viewport.height + 1);
        expect(geometry.bottom).toBeLessThanOrEqual(geometry.triggerTop + 1);
        if ((theme === 'light' && viewport.width === 2560) || (theme === 'dark' && viewport.width === 390)) await sender.screenshot({path:testInfo.outputPath(`emoji-picker-${theme}-${viewport.width}.png`)});
        await giphyTrigger.click();
        await expect(sender.locator('#emoji-picker')).toHaveCount(0);
        const picker = sender.locator('#giphy-picker');
        const query = picker.getByRole('searchbox', {name:'Search GIPHY'});
        await expect(query).toBeFocused();
        await query.fill('not sent');
        await query.click();
        await expect(picker).toBeVisible();
        await emojiTrigger.click();
        await expect(picker).toHaveCount(0);
        await expect(sender.locator('#emoji-picker')).toBeVisible();
        await giphyTrigger.click();
        await expect(sender.locator('#emoji-picker')).toHaveCount(0);
        await expect(query).toHaveValue('');
        await draft.click();
        await expect(picker).toHaveCount(0);
        await expect(draft).toBeFocused();
        await expect(draft).toHaveValue('preserved draft');
        await draft.fill('');
      }
    }

    await sender.setViewportSize({width: 1440, height: 900});
    const emojiPicker = sender.locator('#emoji-picker');
    const emojiPickerTrigger = sender.getByRole('button', {name:'Open emoji picker'});
    await expect(emojiPickerTrigger).toBeEnabled();
    await emojiPickerTrigger.click();
    await expect(emojiPicker).toBeVisible();
    expect(await emojiPicker.locator('button').count()).toBeGreaterThanOrEqual(24);
    expect(await emojiPicker.evaluate(panel => {
      const buttons = Array.from(panel.querySelectorAll('button'));
      return new Set(buttons.map(button => button.textContent)).size === buttons.length &&
        buttons.every(button => button.textContent === button.querySelector('span')?.textContent &&
          button.hasAttribute('aria-label') && button.offsetHeight >= 44 && button.offsetWidth >= 44) &&
        panel.scrollHeight <= panel.clientHeight + 1;
    })).toBe(true);
    await expect(emojiPicker.locator('button span').first()).toHaveCSS('font-size', '28px');
    await sender.getByRole('button', {name:'Insert Fire'}).click();
    const composer = sender.getByPlaceholder('Write a message…');
    await expect(composer).toHaveValue('🔥');
    await composer.type(' ordinary text');
    await sender.getByRole('button', {name:'Send message'}).click();
    const mixedEmoji = sender.locator('.message-history .message-bubble').last().locator('p');
    await expect(mixedEmoji).toContainText('🔥 ordinary text');
    await expect(mixedEmoji.locator('.message-emoji')).toHaveCSS('font-size', '22px');
    await expect(mixedEmoji.locator('span:not(.message-emoji)')).toHaveCSS('font-size', '14px');
    await sender.getByPlaceholder('Write a message…').fill('🎉');
    await sender.getByRole('button', {name:'Send message'}).click();
    const standaloneEmoji = sender.locator('.message-history .message-bubble').last().locator('p');
    await expect(standaloneEmoji).toContainText('🎉');
    await expect(standaloneEmoji).toHaveClass(/message-single-emoji/);
    await expect(standaloneEmoji.locator('.message-emoji')).toHaveCSS('font-size', '38px');
    for (const emoji of ['👍🏽','🇺🇸','1️⃣','👨‍👩‍👧‍👦']) {
      await sender.getByPlaceholder('Write a message…').fill(emoji);
      await sender.getByRole('button', {name:'Send message'}).click();
      const rendered = sender.locator('.message-history .message-bubble').last().locator('p');
      await expect(rendered).toContainText(emoji);
      await expect(rendered).toHaveClass(/message-single-emoji/);
      await expect(rendered.locator('.message-emoji')).toHaveCSS('font-size', '38px');
    }
    await sender.screenshot({path:testInfo.outputPath('emoji-messages-dark-1440.png')});

    for (const theme of ['light', 'dark'] as const) {
      await setTheme(sender, theme);
      await sender.setViewportSize({width: 1024, height: 768});
      await sender.getByRole('button', {name: 'Open GIPHY picker'}).click();
      const rateLimitPicker = sender.locator('#giphy-picker');
      const rateLimitQuery = rateLimitPicker.getByRole('searchbox', {name: 'Search GIPHY'});
      await rateLimitQuery.click();
      await expect(rateLimitPicker).toBeVisible();
      await sender.getByRole('textbox', {name:'Message', exact:true}).click();
      await expect(rateLimitPicker).toHaveCount(0);
      await expect(sender.getByRole('textbox', {name:'Message', exact:true})).toBeFocused();
      await sender.getByRole('button', {name: 'Open GIPHY picker'}).click();
      expectedSearchQuery = 'limited';
      const beforeRateLimit = searchRequests;
      await rateLimitQuery.fill('limited'); await runGiphySearch();
      await expect(rateLimitPicker.getByRole('alert')).toContainText('GIPHY search failed. Try again.');
      await expect.poll(() => searchRequests).toBe(beforeRateLimit + 1);
      const retry = rateLimitPicker.getByRole('button', {name: 'Retry'});
      await expect(retry).toBeDisabled();
      await expect(retry).toBeEnabled();
      await retry.click();
      await expect(rateLimitPicker.getByRole('alert')).toContainText('GIPHY search failed. Try again.');
      await expect.poll(() => searchRequests).toBe(beforeRateLimit + 2);
      await expect(rateLimitPicker.locator('[role="status"]')).toHaveCount(0);
      await expect(rateLimitPicker.getByRole('alert')).toContainText('GIPHY search failed. Try again.');
      await sender.screenshot({path: testInfo.outputPath(`giphy-rate-limit-${theme}-1024.png`)});
      await sender.getByRole('button', {name: 'Open GIPHY picker'}).click();
    }
    expectedSearchQuery = 'cats';

    const token = await authenticatedToken(senderContext, senderEmail, 'giphy-group-owner');
    const recipientID = await userID(senderContext, token, recipientEmail);
    const created = await senderContext.request.post(`${chatBase}/api/chat/groups`, {headers: {Authorization: `${token.token_type} ${token.access_token}`}, data: {name: `GIF group ${Date.now()}`, member_ids: [recipientID]}});
    expect(created.status()).toBe(201);
    const groupName = (await created.json() as {name: string}).name;
    await sender.setViewportSize({width:390,height:844});
    await sender.getByRole('button', {name:'Back to chats'}).click();
    await sender.locator('.person-option').filter({hasText: groupName}).click();
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(sender, theme);
      await sender.getByRole('button', {name:'Open GIPHY picker'}).click();
      await sender.getByRole('searchbox', {name:'Search GIPHY'}).fill('cats'); await runGiphySearch();
      await sender.getByRole('button', {name:'Preview Cat GIF', exact:true}).click(); await sender.getByRole('button', {name:'Send', exact:true}).click();
      const groupLink = sender.locator('.message-history app-inline-giphy a[href="' + gifURL + '"]').last();
      await expect(groupLink).toBeVisible();
      const groupLinkContrast = await groupLink.evaluate(element => {
        const color = (value: string) => value.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? [0, 0, 0];
        const luminance = (rgb: number[]) => rgb.map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
        const foregroundColor = getComputedStyle(element).color;
        const backgroundColor = getComputedStyle(element.closest('.message-content') as HTMLElement).backgroundColor;
        const foreground = luminance(color(foregroundColor));
        const background = luminance(color(backgroundColor));
        return {ratio: (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05), foregroundColor, backgroundColor, own: element.closest('.message-bubble')?.classList.contains('message-own')};
      });
      expect(groupLinkContrast.ratio, `${theme} group outgoing GIPHY link contrast ${JSON.stringify(groupLinkContrast)}`).toBeGreaterThanOrEqual(4.5);
      console.info(`Group GIPHY rendered contrast ${theme} outgoing: ${JSON.stringify(groupLinkContrast)}`);
      await expect(sender.locator('.message-history .message-bubble')).toHaveCount(theme === 'light' ? 1 : 2);
      await sender.screenshot({path:testInfo.outputPath(`giphy-group-send-${theme}-390.png`)});
    }
    await recipient.locator('.person-option').filter({hasText: groupName}).click();
    await expect(recipient.locator('.message-history .message-bubble')).toHaveCount(2);
    await expect(recipient.locator('.message-history app-inline-giphy a[href="' + gifURL + '"]')).toHaveCount(2);
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(recipient, theme);
      const incomingGroupLink = recipient.locator('.message-history app-inline-giphy a[href="' + gifURL + '"]').last();
      await expect(incomingGroupLink).toBeVisible();
      const incomingGroupContrast = await incomingGroupLink.evaluate(element => {
        const color = (value: string) => value.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? [0, 0, 0];
        const luminance = (rgb: number[]) => rgb.map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
        const foregroundColor = getComputedStyle(element).color;
        const backgroundColor = getComputedStyle(element.closest('.message-content') as HTMLElement).backgroundColor;
        const foreground = luminance(color(foregroundColor));
        const background = luminance(color(backgroundColor));
        return {ratio: (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05), foregroundColor, backgroundColor, own: element.closest('.message-bubble')?.classList.contains('message-own')};
      });
      expect(incomingGroupContrast.own, `${theme} group recipient link must render as incoming`).toBe(false);
      expect(incomingGroupContrast.ratio, `${theme} group incoming GIPHY link contrast ${JSON.stringify(incomingGroupContrast)}`).toBeGreaterThanOrEqual(4.5);
      console.info(`Group GIPHY rendered contrast ${theme} incoming: ${JSON.stringify(incomingGroupContrast)}`);
      await recipient.screenshot({path:testInfo.outputPath(`giphy-group-recipient-${theme}-1440.png`)});
    }

    giphyKeyMode = 'failure';
    const keyRequestsBeforeFailure = giphyKeyRequests;
    const requestsBeforeKeyFailure = searchRequests;
    await reloadSession(sender);
    await waitForPresenceReady(sender);
    await sender.getByRole('button', {name: 'Back to chats'}).click();
    await sender.locator('.person-option').filter({hasText: recipientEmail}).click();
    await sender.getByRole('button', {name: 'Open GIPHY picker'}).click();
    const picker = sender.locator('#giphy-picker');
    await expect(picker.getByLabel('Search GIPHY')).toBeVisible();
    await expect.poll(() => giphyKeyRequests).toBe(keyRequestsBeforeFailure);
    await picker.getByLabel('Search GIPHY').fill('cats');
    await picker.getByRole('button', {name: 'Search', exact: true}).click();
    await expect(picker.getByRole('alert')).toContainText('GIPHY search failed');
    expect(giphyKeyRequests).toBe(keyRequestsBeforeFailure + 1);
    expect(searchRequests).toBe(requestsBeforeKeyFailure);
    giphyKeyMode = 'enabled';
    await picker.getByRole('button', {name: 'Retry'}).click();
    await expect.poll(() => searchRequests).toBe(requestsBeforeKeyFailure + 1);
    expect(giphyKeyRequests).toBe(keyRequestsBeforeFailure + 2);

    mediaPolicyMode = 'disabled';
    const disabledPolicyRequestCount = mediaPolicyRequests;
    const requestsBeforeDisabledPolicy = searchRequests;
    await reloadSession(sender);
    await expect.poll(() => mediaPolicyRequests).toBe(disabledPolicyRequestCount + 1);
    await waitForPresenceReady(sender);
    await expect(sender.getByPlaceholder('Write a message…')).toBeVisible();
    const disabledPolicyTrigger = sender.getByRole('button', {name: 'Open GIPHY picker'});
    await expect(disabledPolicyTrigger).toBeDisabled();
    await disabledPolicyTrigger.evaluate(element => (element as HTMLButtonElement).click());
    await expect(sender.locator('#giphy-picker')).toHaveCount(0);
    expect(searchRequests).toBe(requestsBeforeDisabledPolicy);

    mediaPolicyMode = 'failure';
    const failedPolicyRequestCount = mediaPolicyRequests;
    const requestsBeforePolicyFailure = searchRequests;
    await reloadSession(sender);
    await expect.poll(() => mediaPolicyRequests).toBe(failedPolicyRequestCount + 1);
    await waitForPresenceReady(sender);
    await expect(sender.getByPlaceholder('Write a message…')).toBeVisible();
    const failedPolicyTrigger = sender.getByRole('button', {name: 'Open GIPHY picker'});
    await expect(failedPolicyTrigger).toBeDisabled();
    await failedPolicyTrigger.evaluate(element => (element as HTMLButtonElement).click());
    await expect(sender.locator('#giphy-picker')).toHaveCount(0);
    expect(searchRequests).toBe(requestsBeforePolicyFailure);
  } finally { await Promise.allSettled(contexts.map(context => context.close())); }
});

test('register, create conversation, and deliver a message', async ({ browser }, testInfo) => {
  // Active-call acceptance matrix: light/dark at 2560, 1440, 1024, and 390x844; screen-share content is checked at top/end on desktop/mobile, with no horizontal overflow, all device/share controls above stable sticky actions, and screenshots of both scroll positions.
  test.setTimeout(240_000);
  const aliceEmail = uniqueEmail('alice');
  const bobEmail = uniqueEmail('bob');
  const charlieEmail = uniqueEmail('charlie');
  const aliceDisplayName = 'Alice With A Long Display Name For Responsive Calls';
  const bobDisplayName = 'Bob With A Long Display Name For Responsive Calls';
  const desktop = { viewport: { width: 2560, height: 1440 } };
  const aliceContext = await browser.newContext(desktop);
  const bobContext = await browser.newContext(desktop);
  const charlieContext = await browser.newContext(desktop);
  await aliceContext.grantPermissions(['microphone'], {origin: 'https://chat.localhost'});
  await bobContext.grantPermissions(['microphone'], {origin: 'https://chat.localhost'});
  const alice = await aliceContext.newPage();
  const bob = await bobContext.newPage();
  const charlie = await charlieContext.newPage();

  try {
   await register(alice, aliceEmail, aliceDisplayName);
   await register(bob, bobEmail, bobDisplayName);
   await register(charlie, charlieEmail, 'Charlie');
   await Promise.all([waitForLiveConnection(alice), waitForLiveConnection(bob), waitForLiveConnection(charlie)]);
   await expect(workspaceProfile(alice)).toBeVisible();
    await expect(alice.locator('.conversation-rail')).toBeVisible();
    await expect(alice.getByText(/is typing/)).not.toBeVisible();
    await expect(alice.locator('.call-panel')).toHaveCount(0);
    await expect(alice.locator('.chat-empty')).toBeVisible();
    // Idle/no-selected-conversation sanity matrix: both themes, desktop and mobile.
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(alice, theme);
      for (const viewport of [{width: 2560, height: 1440}, {width: 390, height: 844}]) {
        await alice.setViewportSize(viewport);
        const context = `${theme}/${viewport.width}px idle Home without a selected conversation`;
        await expect(alice.locator('.call-panel')).toHaveCount(0);
        await expect(alice.locator('.conversation-rail')).toBeVisible();
        await expect(alice.locator('.person-option')).toHaveCount(0);
        if (viewport.width > 760) await expect(alice.locator('.chat-empty')).toBeVisible();
        else await expect(alice.locator('.chat-panel')).not.toBeVisible();
        const overflow = await alice.evaluate(() => ({documentWidth: document.documentElement.scrollWidth, viewportWidth: document.documentElement.clientWidth}));
        expect(overflow.documentWidth, context).toBeLessThanOrEqual(overflow.viewportWidth + 1);
        await alice.screenshot({path: testInfo.outputPath(`idle-empty-${theme}-${viewport.width}.png`), fullPage: false});
      }
    }
    await alice.setViewportSize(desktop.viewport);
    await setTheme(alice, 'dark');

    const peopleSearch = alice.getByPlaceholder('Name or email');
   await peopleSearch.fill(bobEmail);
   const bobResult = alice.locator('.search-result').filter({hasText: bobEmail});
   await expect(bobResult).toBeVisible();
   // Open-search acceptance matrix: light/dark × 2560x1440, 1440x900, 1024x900, 390x844.
   for (const theme of ['light', 'dark'] as const) {
     await setTheme(alice, theme);
     for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
       await alice.setViewportSize(viewport);
       await expect(bobResult).toBeVisible();
       const geometry = await alice.locator('.search-results').evaluate(results => {
         const rail = results.closest<HTMLElement>('.conversation-rail');
         const field = rail?.querySelector<HTMLElement>('.search-field');
         const input = field?.querySelector<HTMLInputElement>('input');
         const result = results.querySelector<HTMLElement>('.search-result');
         const modeTabs = rail?.querySelector<HTMLElement>('.archive-navigation');
         const outline = field?.querySelector<HTMLElement>('.mdc-notched-outline__trailing');
         if (!rail || !field || !input || !result || !modeTabs || !outline) throw new Error('Open people search is incomplete');
         const rect = (element: Element) => {
           const box = element.getBoundingClientRect();
           return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height};
         };
         return {
           input: rect(input), field: rect(field), results: rect(results), result: rect(result), modeTabs: rect(modeTabs), rail: rect(rail),
           documentWidth: document.documentElement.scrollWidth, viewportWidth: document.documentElement.clientWidth,
           resultsWidth: results.scrollWidth, resultsClientWidth: results.clientWidth,
           resultWidth: result.scrollWidth, resultClientWidth: result.clientWidth,
           surface: getComputedStyle(results).backgroundColor,
           border: getComputedStyle(results).borderTopWidth,
           borderStyle: getComputedStyle(results).borderTopStyle,
           outlineBorder: getComputedStyle(outline).borderTopWidth,
         };
       });
       const context = `${theme}/${viewport.width}px open search: ${JSON.stringify(geometry)}`;
       expect(geometry.documentWidth, context).toBeLessThanOrEqual(geometry.viewportWidth + 1);
       expect(geometry.resultsWidth, context).toBeLessThanOrEqual(geometry.resultsClientWidth + 1);
       expect(geometry.resultWidth, context).toBeLessThanOrEqual(geometry.resultClientWidth + 1);
       expect(geometry.input.width, context).toBeGreaterThan(0);
       expect(geometry.input.left, context).toBeGreaterThanOrEqual(geometry.field.left - 1);
       expect(geometry.input.right, context).toBeLessThanOrEqual(geometry.field.right + 1);
       expect(geometry.field.bottom, context).toBeLessThanOrEqual(geometry.results.top + 5);
       expect(geometry.result.top, context).toBeGreaterThanOrEqual(geometry.results.top - 1);
       expect(geometry.result.bottom, context).toBeLessThanOrEqual(geometry.results.bottom + 1);
       expect(geometry.results.bottom, context).toBeLessThanOrEqual(geometry.modeTabs.top + 1);
       expect(geometry.results.left, context).toBeGreaterThanOrEqual(geometry.rail.left - 1);
        expect(geometry.results.right, context).toBeLessThanOrEqual(geometry.rail.right + 1);
        expect(geometry.result.left, context).toBeGreaterThanOrEqual(geometry.results.left - 1);
        expect(geometry.result.right, context).toBeLessThanOrEqual(geometry.results.right + 1);
       expect(geometry.result.top, context).toBeGreaterThanOrEqual(0);
       expect(geometry.result.bottom, context).toBeLessThanOrEqual(viewport.height + 1);
        expect(geometry.borderStyle, context).toBe('none');
        expect(Number.parseFloat(geometry.border), context).toBe(0);
        expect(Number.parseFloat(geometry.outlineBorder), context).toBeGreaterThan(0);
         expect(geometry.surface, context).toBe(theme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(32, 44, 42)');
         await expect(alice.locator('.search-results')).toHaveCSS('box-shadow', 'none');
        const searchAdornment = alice.locator('.search-field zwei-icon');
        const searchAdornmentBox = await searchAdornment.boundingBox();
        expect(searchAdornmentBox, context).not.toBeNull();
        expect((searchAdornmentBox?.x ?? Number.POSITIVE_INFINITY) + (searchAdornmentBox?.width ?? 0), context).toBeLessThanOrEqual(geometry.input.left);
        const adornmentContrast = await measureRenderedTextContrastAtSurface(searchAdornment);
        expect(adornmentContrast.ratio, `${context} search icon contrast: ${JSON.stringify(adornmentContrast)}`).toBeGreaterThanOrEqual(3);
        await peopleSearch.focus();
        await peopleSearch.press('Home');
        await peopleSearch.press('End');
        const queryViewport = await peopleSearch.evaluate(input => ({
          value: input.value,
          selectionStart: input.selectionStart,
          scrollLeft: input.scrollLeft,
          scrollWidth: input.scrollWidth,
          clientWidth: input.clientWidth,
          documentWidth: document.documentElement.scrollWidth,
          viewportWidth: document.documentElement.clientWidth,
        }));
        expect(queryViewport.value, context).toBe(bobEmail);
        expect(queryViewport.selectionStart, context).toBe(queryViewport.value.length);
        expect(queryViewport.documentWidth, context).toBeLessThanOrEqual(queryViewport.viewportWidth + 1);
        if (queryViewport.scrollWidth > queryViewport.clientWidth + 1) {
          expect(queryViewport.scrollLeft, `${context} long query should scroll inside the input: ${JSON.stringify(queryViewport)}`).toBeGreaterThan(0);
        }
        for (const text of [bobResult.locator('strong'), bobResult.locator('small'), peopleSearch]) {
         const contrast = await measureRenderedTextContrastAtSurface(text);
         expect(contrast.ratio, `${context} text contrast: ${JSON.stringify(contrast)}`).toBeGreaterThanOrEqual(4.5);
       }
       await alice.screenshot({path: testInfo.outputPath(`search-results-open-${theme}-${viewport.width}.png`), fullPage: false});
     }
   }
   await alice.setViewportSize(desktop.viewport);
   await setTheme(alice, 'dark');
   await expect(alice.getByText(bobEmail)).toBeVisible();
   let initialHistoryFailures = 0;
   const initialHistoryStarted = createDeferred();
   const completeInitialHistory = createDeferred();
   await alice.route('**/api/chat/conversations/*/messages*', async route => {
     if (initialHistoryFailures++ === 0) {
       initialHistoryStarted.resolve();
       await completeInitialHistory.promise;
       await route.fulfill({status: 500, contentType: 'application/json', body: JSON.stringify({error: 'could not load history'})});
       return;
     }
     await route.continue();
   });
   await alice.getByText(bobEmail).click();
   await initialHistoryStarted.promise;
   await expect(alice.locator('.empty-messages')).toHaveCount(0);
   const initialHistoryLoading = alice.getByRole('status').filter({hasText: 'Loading messages…'});
   await expect(initialHistoryLoading).toBeVisible();
   // Initial-history loading acceptance matrix: light/dark × 2560, 1440, 1024, and 390x844.
   for (const theme of ['light', 'dark'] as const) {
     await setTheme(alice, theme);
     for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 768}, {width: 390, height: 844}]) {
       await alice.setViewportSize(viewport);
       await expect(initialHistoryLoading).toBeVisible();
       await expect(alice.getByText('No messages yet.', {exact: true})).toHaveCount(0);
       const geometry = await alice.evaluate(() => {
         const loading = document.querySelector<HTMLElement>('.message-history .history-loading-state[role="status"]');
         const history = document.querySelector<HTMLElement>('.message-history');
         if (!loading || !history) throw new Error('Initial history loading status is missing');
         const rect = (element: HTMLElement) => element.getBoundingClientRect().toJSON();
         return {loading: rect(loading), history: rect(history), documentWidth: document.documentElement.scrollWidth, viewportWidth: document.documentElement.clientWidth};
       });
       const context = `${theme}/${viewport.width}x${viewport.height} initial history loading: ${JSON.stringify(geometry)}`;
       expect(geometry.documentWidth, context).toBeLessThanOrEqual(geometry.viewportWidth + 1);
       expect(geometry.loading.left, context).toBeGreaterThanOrEqual(geometry.history.left - 1);
       expect(geometry.loading.right, context).toBeLessThanOrEqual(geometry.history.right + 1);
       expect(geometry.loading.top, context).toBeGreaterThanOrEqual(geometry.history.top - 1);
       expect(geometry.loading.bottom, context).toBeLessThanOrEqual(geometry.history.bottom + 1);
       const contrast = await measureRenderedTextContrastAtSurface(alice.locator('.message-history .history-loading-state'));
       expect(contrast.ratio, `${context} text contrast: ${JSON.stringify(contrast)}`).toBeGreaterThanOrEqual(4.5);
       await alice.screenshot({path: testInfo.outputPath(`initial-history-loading-${theme}-${viewport.width}.png`), fullPage: false});
     }
   }
   await alice.setViewportSize(desktop.viewport);
   await setTheme(alice, 'dark');
   completeInitialHistory.resolve();
   const initialHistoryNotice = alice.getByRole('alert').filter({hasText: 'Could not load messages. Try again.'});
   await expect(initialHistoryNotice).toBeVisible();
   await expect(alice.locator('.empty-messages')).toHaveCount(0);
   // Initial-history failure acceptance matrix: light/dark × 2560, 1440, 1024, and 390x844.
   for (const theme of ['light', 'dark'] as const) {
     await setTheme(alice, theme);
     for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 768}, {width: 390, height: 844}]) {
       await alice.setViewportSize(viewport);
       await expect(initialHistoryNotice).toBeVisible();
       await expect(alice.locator('.empty-messages')).toHaveCount(0);
       const geometry = await alice.evaluate(() => {
         const notice = document.querySelector<HTMLElement>('.message-history app-notice section[role="alert"]');
         const retry = notice?.querySelector<HTMLElement>('button');
         const history = document.querySelector<HTMLElement>('.message-history');
         if (!notice || !retry || !history) throw new Error('Initial history failure notice is incomplete');
         const rect = (element: HTMLElement) => element.getBoundingClientRect().toJSON();
         return {notice: rect(notice), retry: rect(retry), history: rect(history), documentWidth: document.documentElement.scrollWidth, viewportWidth: document.documentElement.clientWidth};
       });
       const context = `${theme}/${viewport.width}x${viewport.height} initial history error: ${JSON.stringify(geometry)}`;
       expect(geometry.documentWidth, context).toBeLessThanOrEqual(geometry.viewportWidth + 1);
       expect(geometry.notice.left, context).toBeGreaterThanOrEqual(geometry.history.left - 1);
       expect(geometry.notice.right, context).toBeLessThanOrEqual(geometry.history.right + 1);
       expect(geometry.retry.left, context).toBeGreaterThanOrEqual(geometry.notice.left - 1);
       expect(geometry.retry.right, context).toBeLessThanOrEqual(geometry.notice.right + 1);
       await alice.screenshot({path: testInfo.outputPath(`initial-history-error-${theme}-${viewport.width}.png`), fullPage: false});
     }
   }
   await alice.setViewportSize(desktop.viewport);
   await setTheme(alice, 'dark');
   await initialHistoryNotice.getByRole('button', {name: 'Retry'}).click();
   await expect(alice.getByText('No messages yet.', {exact: true})).toBeVisible();
   await alice.unroute('**/api/chat/conversations/*/messages*');
   await expect(alice.getByText('No messages yet.', {exact: true})).toBeVisible();
   // Acceptance matrix: rendered empty-message copy in light/dark at 2560, 1440, 1024, and 390px.
   for (const theme of ['light', 'dark'] as const) {
     for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 768}, {width: 390, height: 844}]) {
       await alice.setViewportSize(viewport);
       await setTheme(alice, theme);
       await assertEmptyMessageContrast(alice, theme, viewport);
       await alice.screenshot({path: testInfo.outputPath(`empty-messages-${theme}-${viewport.width}.png`), fullPage: false, timeout: 15_000});
     }
   }
   await alice.setViewportSize(desktop.viewport);
   await setTheme(alice, 'dark');
   await expect(alice.getByText('Online', { exact: true })).toBeVisible();
  await expect(alice.locator('.message-history')).toBeVisible();
  await expect(alice.getByLabel('Message composer')).toBeVisible();

  const aliceConversation = bob.locator('.person-option').filter({ hasText: 'Alice' });
  await expect(aliceConversation).toBeVisible();
  await aliceConversation.click();
  await expect(bob.getByText('Online', { exact: true })).toBeVisible();

   await alice.getByPlaceholder('Write a message…').fill('typing');
    await expect(bob.getByText(new RegExp(`${aliceDisplayName} is typing…`))).toBeVisible();
    await expect(bob.getByText(new RegExp(`${aliceDisplayName} is typing…`))).not.toBeVisible({ timeout: 3_000 });

   await bob.setViewportSize({width: 390, height: 844});
   await bob.getByRole('button', {name: 'Back to chats'}).click();
   await bob.setViewportSize(desktop.viewport);

      await expect(alice.getByRole('button', {name: 'Start audio call'})).toBeEnabled();
      await alice.getByRole('button', {name: 'Start audio call'}).click();
      await expect(alice.getByText('Ringing...')).toBeVisible();
      await expect(bob.getByText('Incoming audio call.')).toBeVisible();
      // Outgoing notification acceptance matrix: light/dark × 2560, 1440, 1024, and 390px.
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(alice, theme);
        for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
          await alice.setViewportSize(viewport);
          const outgoingPanel = alice.locator('.call-panel:not(.call-panel-full)');
          const outgoingCard = outgoingPanel.locator('.call-card');
          await expect(outgoingCard).toBeVisible();
          const outgoingSurface = await measureCallNotificationSurface(alice, '.call-card');
          const context = `${theme}/${viewport.width}px outgoing-call notification: ${JSON.stringify(outgoingSurface)}`;
          const expectedSurface = theme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(32, 44, 42)';
          expect(outgoingSurface.panelSurface, context).toBe(expectedSurface);
          expect(outgoingSurface.cardSurface, context).toBe(expectedSurface);
          expect(outgoingSurface.actionSurface, context).toBe(expectedSurface);
          expectCallNotificationLayout(outgoingSurface, context, viewport, true);
          expect(outgoingSurface.buttons, context).toHaveLength(1);
          await expect(outgoingCard.locator('.call-presentation-copy strong')).toBeHidden();
          const cancelContrast = await measureRenderedTextContrastAtSurface(outgoingCard.getByRole('button', {name: 'Cancel'}));
          expect(cancelContrast.ratio, `${context} Cancel contrast: ${JSON.stringify(cancelContrast)}`).toBeGreaterThanOrEqual(4.5);
          await expect(alice.locator('.message-history')).toBeVisible();
          await expect(alice.getByLabel('Message composer')).toBeVisible();
          await alice.screenshot({path: testInfo.outputPath(`outgoing-call-${theme}-${viewport.width}.png`), fullPage: false});
        }
      }
      const outgoingCancel = alice.locator('.call-panel:not(.call-panel-full) .call-actions button');
      await expect(alice.getByRole('button', {name: 'Start video call'})).toBeDisabled();
      await expect(alice.getByRole('button', {name: 'Start audio call'})).toBeDisabled();
      await alice.getByRole('button', {name: 'Back to chats'}).focus();
      await alice.keyboard.press('Tab');
      await expect(outgoingCancel).toBeFocused();
      expect(await outgoingCancel.evaluate(button => button.matches(':focus-visible'))).toBe(true);
      for (const theme of ['light', 'dark'] as const) {
       await setTheme(bob, theme);
       for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
         await bob.setViewportSize(viewport);
         const incomingPanel = bob.locator('.call-panel:not(.call-panel-full)');
         const incomingCard = incomingPanel.locator('.call-card-incoming');
          await expect(incomingCard).toBeVisible();
          await expect(bob.locator('.message-history')).toBeVisible();
          await expect(bob.getByLabel('Message composer')).toBeVisible();
          const accept = incomingCard.getByRole('button', {name: 'Accept'});
         const decline = incomingCard.getByRole('button', {name: 'Decline'});
         await expect(accept).toBeVisible();
         await expect(decline).toBeVisible();
          const incomingSurface = await measureCallNotificationSurface(bob, '.call-card-incoming');
          const context = `${theme}/${viewport.width}px incoming-call notification: ${JSON.stringify(incomingSurface)}`;
          const expectedSurface = theme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(32, 44, 42)';
          await expect(accept).toHaveCSS('border-radius', '22px');
          await expect(decline).toHaveCSS('border-radius', '22px');
          expect(incomingSurface.panelSurface, context).toBe(expectedSurface);
          expect(incomingSurface.cardSurface, context).toBe(expectedSurface);
          expect(incomingSurface.actionSurface, context).toBe(expectedSurface);
          expectCallNotificationLayout(incomingSurface, context, viewport);
          expect(incomingSurface.buttons, context).toHaveLength(2);
          if (viewport.width === 390) expectLongCallProfileNameTruncated(incomingSurface, context);
          const nameContrast = await measureRenderedTextContrastAtSurface(incomingCard.locator('app-call-profile .call-presentation-copy strong'));
          const statusContrast = await measureRenderedTextContrastAtSurface(incomingCard.locator('app-call-profile .call-presentation-copy span'));
          const acceptContrast = await measureRenderedTextContrastAtSurface(accept);
          const declineContrast = await measureRenderedTextContrastAtSurface(decline);
         expect(nameContrast.ratio, `${context} caller-name contrast: ${JSON.stringify(nameContrast)}`).toBeGreaterThanOrEqual(4.5);
         expect(statusContrast.ratio, `${context} incoming status contrast: ${JSON.stringify(statusContrast)}`).toBeGreaterThanOrEqual(4.5);
         expect(acceptContrast.ratio, `${context} Accept contrast: ${JSON.stringify(acceptContrast)}`).toBeGreaterThanOrEqual(4.5);
          expect(declineContrast.ratio, `${context} Decline contrast: ${JSON.stringify(declineContrast)}`).toBeGreaterThanOrEqual(4.5);
          await bob.screenshot({path: testInfo.outputPath(`incoming-call-${theme}-${viewport.width}.png`), fullPage: false});
        }
      }
      const incomingAccept = bob.getByRole('button', {name: 'Accept'});
      const incomingDecline = bob.getByRole('button', {name: 'Decline'});
      await expect(bob.getByRole('button', {name: 'Start video call'})).toBeDisabled();
      await expect(bob.getByRole('button', {name: 'Start audio call'})).toBeDisabled();
      await bob.getByRole('button', {name: 'Back to chats'}).focus();
      await bob.keyboard.press('Tab');
      await expect(incomingAccept).toBeFocused();
      expect(await incomingAccept.evaluate(button => button.matches(':focus-visible'))).toBe(true);
      await bob.keyboard.press('Tab');
      await expect(incomingDecline).toBeFocused();
      expect(await incomingDecline.evaluate(button => button.matches(':focus-visible'))).toBe(true);
      expect(await alice.locator('.call-card-incoming').count()).toBe(0);
     await bob.setViewportSize({width: 2560, height: 1440});
     await setTheme(bob, 'dark');
     await expect(alice.locator('.call-panel:not(.call-panel-full) .call-collapse-button')).not.toBeVisible();
       await expect(bob.locator('.call-panel:not(.call-panel-full) .call-collapse-button')).not.toBeVisible();
       expect(await bob.locator('.call-panel').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBeTruthy();
       await expect(bob.locator('.call-profile')).toContainText('Alice');
       await expect(bob.locator('.person-option.selected')).toContainText('Alice');
       const ringingMessage = 'Message sent while the call is ringing';
       await alice.getByPlaceholder('Write a message…').fill(ringingMessage);
       await alice.getByRole('button', {name: 'Send message'}).click();
       await expect(alice.getByText(ringingMessage, {exact: true})).toBeVisible();
       await expect(bob.getByText(ringingMessage, {exact: true})).toBeVisible();
       await expect(alice.locator('.call-panel:not(.call-panel-full)')).toBeVisible();
       await expect(bob.locator('.call-panel:not(.call-panel-full)')).toBeVisible();
       await bob.getByRole('button', {name: 'Accept'}).click();
        await expect(alice.getByText('Audio call connected.')).toBeVisible({timeout: 10_000});
       await expect(bob.getByText('Audio call connected.')).toBeVisible({timeout: 10_000});
      await expect(bob.locator('.call-panel-full')).toBeVisible();
      await expect(bob.locator('.call-panel-full .direct-call-control-row')).toBeVisible();
      await expect(bob.locator('.call-panel-full .direct-call-end-button')).toBeVisible();
      await bob.screenshot({path: testInfo.outputPath('direct-call-second-incoming-restored-full-surface.png'), fullPage: false});
      await expect(bob.locator('.call-profile')).toContainText('Alice');
      await expect(bob.locator('app-call-profile')).toContainText('Alice');
      await expect(alice.locator('.call-collapse-button')).toBeVisible();
     await expect(alice.locator('.message-history')).not.toBeVisible();
     await expect(alice.locator('.composer')).not.toBeVisible();
      await expect(alice.locator('.call-profile')).toContainText('Bob');
     await expect(alice.getByLabel('Microphone input', {exact: true})).toBeVisible();
     await expect(alice.getByLabel('Speaker output', {exact: true})).toBeVisible();
       await expect(alice.getByLabel('Microphone input', {exact: true})).toBeVisible();
        await expect(alice.getByLabel('Speaker output', {exact: true})).toBeVisible();
         await expect(alice.getByRole('combobox', {name: 'Screen share quality', exact: true})).toBeVisible();
          const qualitySelect = alice.getByRole('combobox', {name: 'Screen share quality', exact: true});
          const qualitySelectStyle = await qualitySelect.evaluate(element => {
            const style = getComputedStyle(element);
            return {height: style.height, borderRadius: style.borderRadius};
          });
         expect(qualitySelectStyle.height).toBe('48px');
         expect(qualitySelectStyle.borderRadius).toBe('12px');
         await qualitySelect.click();
            await expect(alice.locator('.call-quality-listbox')).toBeVisible();
            await expect(alice.locator('.call-quality-listbox .call-quality-option')).toHaveCount(4);
          await alice.waitForTimeout(250);
            const qualityPanelStyle = await alice.locator('.call-quality-listbox').evaluate(element => {
              const panel = element as HTMLElement;
              const style = getComputedStyle(panel);
              return {classes: panel.className, background: style.backgroundColor, color: style.color};
            });
            await expect(alice.locator('.call-quality-listbox .call-quality-option').filter({hasText: '2K · ultra'})).toBeVisible();
            expect(qualityPanelStyle.classes).toContain('call-select-panel');
            expect(qualityPanelStyle.classes).toContain('call-select-panel-dark');
            expect(qualityPanelStyle).toMatchObject({background: 'rgb(32, 44, 42)'});
            expect(qualityPanelStyle.color).toBe('rgb(241, 245, 249)');
           const darkQualityOption = alice.locator('.call-quality-listbox .call-quality-option').nth(1);
           await expect(darkQualityOption).toHaveCSS('background-color', 'rgb(36, 63, 54)');
           await expect(darkQualityOption).toHaveCSS('color', 'rgb(226, 248, 235)');
           await alice.screenshot({path: testInfo.outputPath('call-select-open-dark.png'), fullPage: false});
           await alice.keyboard.press('Escape');
           await expect(alice.locator('.call-quality-listbox')).toHaveCount(0);
           await alice.setViewportSize({width: 390, height: 844});
           const darkMobileQuality = alice.getByRole('combobox', {name: 'Screen share quality', exact: true});
           await darkMobileQuality.click();
           await expect(alice.locator('.call-quality-listbox')).toBeVisible();
           const darkMobileGeometry = await alice.locator('.call-quality-listbox').evaluate(panel => {
             const rect = panel.getBoundingClientRect();
             const pane = panel.closest<HTMLElement>('.cdk-overlay-pane')?.getBoundingClientRect() ?? rect;
             const actions = document.querySelector<HTMLElement>('.call-panel-full .call-actions')?.getBoundingClientRect();
             return {left: pane.left, right: pane.right, top: pane.top, bottom: pane.bottom, viewportWidth: document.documentElement.clientWidth, viewportHeight: window.innerHeight, actions: actions && {left: actions.left, right: actions.right, top: actions.top, bottom: actions.bottom}};
           });
           expect(darkMobileGeometry.left).toBeGreaterThanOrEqual(0);
           expect(darkMobileGeometry.right).toBeLessThanOrEqual(darkMobileGeometry.viewportWidth + 1);
           expect(darkMobileGeometry.top).toBeGreaterThanOrEqual(0);
           expect(darkMobileGeometry.bottom).toBeLessThanOrEqual(darkMobileGeometry.viewportHeight + 1);
           if (!darkMobileGeometry.actions) throw new Error('Mobile dark fixed call action bounds missing with selector open');
           const darkMobileOverlap = darkMobileGeometry.left < darkMobileGeometry.actions.right && darkMobileGeometry.right > darkMobileGeometry.actions.left && darkMobileGeometry.top < darkMobileGeometry.actions.bottom && darkMobileGeometry.bottom > darkMobileGeometry.actions.top;
           expect(darkMobileOverlap, `Mobile dark selector overlaps call actions: ${JSON.stringify(darkMobileGeometry)}`).toBeFalsy();
              await expect(alice.locator('.call-quality-listbox')).toHaveCSS('color', 'rgb(241, 245, 249)');
              await expect(alice.locator('.call-quality-listbox .call-quality-option').nth(1)).toHaveCSS('color', 'rgb(226, 248, 235)');
            await alice.screenshot({path: testInfo.outputPath('call-select-open-dark-mobile-contained.png'), fullPage: false});
            await alice.keyboard.press('Escape');
            await expect(alice.locator('.call-quality-listbox')).toHaveCount(0);
            await expect(darkMobileQuality).toHaveAttribute('aria-expanded', 'false');
            await alice.setViewportSize(desktop.viewport);
            await qualitySelect.focus();
           await alice.keyboard.press('ArrowDown');
           await expect(alice.locator('.call-quality-listbox')).toBeVisible();
           await expect(qualitySelect).toHaveAttribute('aria-expanded', 'true');
           await alice.keyboard.press('ArrowDown');
           await expect(qualitySelect).toHaveAttribute('aria-activedescendant', /call-quality-options-quality-[0-3]/);
             await alice.keyboard.press('Escape');
             await expect(alice.locator('.call-quality-listbox')).toHaveCount(0);
             await expect(qualitySelect).toHaveAttribute('aria-expanded', 'false');
             await qualitySelect.focus();
             await alice.keyboard.press('Enter');
             await expect(alice.locator('.call-quality-listbox')).toBeVisible();
             await expect(alice.locator('.call-quality-listbox [role="option"][aria-selected="true"]')).toContainText('720p');
             const activeQuality = alice.locator('.call-quality-listbox .call-quality-option-active');
             await expect(activeQuality).toHaveAttribute('role', 'option');
             await alice.keyboard.press('ArrowDown');
             await alice.keyboard.press('Enter');
             await expect(alice.locator('.call-quality-listbox')).toHaveCount(0);
             await expect(qualitySelect).toContainText('1080p');
             await expect(qualitySelect).toHaveAttribute('aria-expanded', 'false');
             await qualitySelect.click();
             await alice.locator('.call-quality-listbox [role="option"]').filter({hasText: '720p'}).click();
             await expect(qualitySelect).toContainText('720p');
            await qualitySelect.focus();
            await alice.keyboard.press('Space');
            await expect(alice.locator('.call-quality-listbox')).toBeVisible();
            await expect(qualitySelect).toHaveAttribute('aria-expanded', 'true');
            await alice.keyboard.press('Tab');
            await expect(alice.locator('.call-quality-listbox')).toHaveCount(0);
            await expect(qualitySelect).toHaveAttribute('aria-expanded', 'false');
            await qualitySelect.click();
            await expect(alice.locator('.call-quality-listbox')).toBeVisible();
             await alice.mouse.click(2, 2);
            await expect(alice.locator('.call-quality-listbox')).toHaveCount(0);
           await expect(alice.getByRole('button', {name: 'Share screen'})).toBeVisible();
          const screenAudioCheckbox = alice.getByRole('checkbox', {name: 'Share audio'});
          await expect(screenAudioCheckbox).toBeVisible();
          await screenAudioCheckbox.check();
         await alice.evaluate(installTrackCleanup);
         await alice.evaluate(() => {
           const mediaDevices = navigator.mediaDevices;
           Object.defineProperty(mediaDevices, 'getDisplayMedia', {
            configurable: true,
             value: async (options: {audio?: boolean; systemAudio?: string; windowAudio?: string}) => {
               if (options.audio !== true || options.systemAudio !== 'include' || options.windowAudio !== 'system') {
                 throw new Error('Screen-share request did not ask the browser to offer system audio');
               }
                const canvas = document.createElement('canvas');
                canvas.width = 3440;
                canvas.height = 1440;
                const context = canvas.getContext('2d');
                const drawTestCapture = (target: CanvasRenderingContext2D): void => {
                  target.fillStyle = '#b84a3a';
                  target.fillRect(0, 0, canvas.width, canvas.height);
                  const markerSize = 120;
                  target.fillStyle = '#19a974';
                  target.fillRect(canvas.width - markerSize, 0, markerSize, markerSize);
                  target.fillStyle = '#2878d0';
                  target.fillRect(0, canvas.height - markerSize, markerSize, markerSize);
                  target.fillStyle = '#e6c229';
                  target.fillRect(canvas.width - markerSize, canvas.height - markerSize, markerSize, markerSize);
                }
                if (context) drawTestCapture(context);
                const stream = canvas.captureStream(5);
               const audioContext = new AudioContext();
               const destination = audioContext.createMediaStreamDestination();
               const audioTrack = destination.stream.getAudioTracks()[0];
               if (audioTrack) stream.addTrack(audioTrack);
               const timer = window.setInterval(() => {
               if (!context) return;
                 drawTestCapture(context);
              }, 200);
              window.registerFixtureTrackCleanup(stream.getVideoTracks()[0], () => window.clearInterval(timer));
              if (audioTrack) window.registerFixtureTrackCleanup(audioTrack, () => void audioContext.close());
              return stream;
            },
          });
        });
        await alice.getByRole('button', {name: 'Share screen'}).click();
        await expect(alice.locator('.call-screen-stage')).toBeVisible();
        await expect(alice.locator('.call-sharing-indicator')).toContainText('Your screen is being shared with Bob');
        await expect(bob.locator('.call-sharing-indicator')).toContainText(`${aliceDisplayName} is sharing their screen with you`);
        await expect(alice.locator('.call-screen-main')).toBeVisible();
        await expect(alice.locator('.call-screen-main')).toHaveJSProperty('paused', false);
        await expect(bob.locator('.call-screen-stage')).toBeVisible({timeout: 10_000});
        await expect(bob.locator('.call-screen-remote')).toBeVisible({timeout: 10_000});
        expect(await bob.locator('.call-screen-remote').evaluate(element => {
          const video = element as HTMLVideoElement;
          return video.srcObject?.active === true && video.muted;
        })).toBeTruthy();
          await expect.poll(async () => bob.locator('.call-screen-remote').evaluate(element => {
            const video = element as HTMLVideoElement;
            return !video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
          }), {timeout: 10_000}).toBeTruthy();
          await expect.poll(async () => bob.locator('.call-screen-remote').evaluate(element => {
            const video = element as HTMLVideoElement;
            const canvas = document.createElement('canvas');
            canvas.width = 1;
            canvas.height = 1;
            const context = canvas.getContext('2d');
            if (!context) return false;
            context.drawImage(video, 0, 0, 1, 1);
            const pixel = context.getImageData(0, 0, 1, 1).data;
            return pixel[0] > 100 && pixel[0] > pixel[2] + 40;
          }), {timeout: 10_000}).toBeTruthy();
         const remoteScreenGeometry = await bob.locator('.call-screen-stage').evaluate(stage => {
           const video = stage.querySelector<HTMLVideoElement>('.call-screen-remote');
           if (!video) return undefined;
           const stageRect = stage.getBoundingClientRect();
           const videoRect = video.getBoundingClientRect();
           return {
              stage: {top: stageRect.top, bottom: stageRect.bottom, left: stageRect.left, width: stageRect.width, height: stageRect.height},
              video: {top: videoRect.top, bottom: videoRect.bottom, left: videoRect.left, right: videoRect.right, width: videoRect.width, height: videoRect.height},
              stageScrollHeight: stage.scrollHeight,
              stageClientHeight: stage.clientHeight,
              stageScrollWidth: stage.scrollWidth,
              stageClientWidth: stage.clientWidth,
              documentScrollWidth: document.documentElement.scrollWidth,
              documentClientWidth: document.documentElement.clientWidth,
              videoWidth: video.videoWidth,
              videoHeight: video.videoHeight,
              videoPixel: (() => {
                const canvas = document.createElement('canvas');
                canvas.width = 1;
                canvas.height = 1;
                const context = canvas.getContext('2d');
                if (!context) return undefined;
                context.drawImage(video, 0, 0, 1, 1);
                return [...context.getImageData(0, 0, 1, 1).data];
              })(),
            };
         });
         if (!remoteScreenGeometry) throw new Error('Remote screen geometry was not available');
          expect(remoteScreenGeometry.video.top).toBeGreaterThanOrEqual(remoteScreenGeometry.stage.top - 1);
          expect(remoteScreenGeometry.video.bottom).toBeLessThanOrEqual(remoteScreenGeometry.stage.bottom + 1);
          expect(remoteScreenGeometry.video.left).toBeGreaterThanOrEqual(remoteScreenGeometry.stage.left - 1);
          expect(remoteScreenGeometry.video.right).toBeLessThanOrEqual(remoteScreenGeometry.stage.left + remoteScreenGeometry.stage.width + 1);
          expect(remoteScreenGeometry.stageScrollHeight).toBeLessThanOrEqual(remoteScreenGeometry.stageClientHeight + 1);
          expect(remoteScreenGeometry.stageScrollWidth).toBeLessThanOrEqual(remoteScreenGeometry.stageClientWidth + 1);
          expect(remoteScreenGeometry.documentScrollWidth).toBeLessThanOrEqual(remoteScreenGeometry.documentClientWidth + 1);
          expect(remoteScreenGeometry.videoPixel?.[0]).toBeGreaterThan(100);
          expect(remoteScreenGeometry.videoPixel?.[0]).toBeGreaterThan((remoteScreenGeometry.videoPixel?.[2] ?? 0) + 40);
          const directCardContract = await alice.locator('.call-card').evaluate(card => ({width: getComputedStyle(card).width, radius: getComputedStyle(card).borderTopLeftRadius, padding: getComputedStyle(card).padding, maxWidth: getComputedStyle(document.documentElement).getPropertyValue('--zwei-call-card-max-width').trim(), height: getComputedStyle(document.documentElement).getPropertyValue('--zwei-call-card-height').trim(), sharedPadding: getComputedStyle(document.documentElement).getPropertyValue('--zwei-call-card-padding').trim(), sharedRadius: getComputedStyle(document.documentElement).getPropertyValue('--zwei-call-card-radius').trim()}));
          expect(directCardContract.maxWidth).toBe('720px');
          expect(directCardContract.height).toBe('clamp(620px, 78vh, 760px)');
          expect(directCardContract.sharedPadding).toBe('clamp(22px, 4vw, 42px)');
          expect(directCardContract.sharedRadius).toBe('28px');
      expect(directCardContract.radius).toBe('0px');
          const shareColumn = await alice.locator('.stage-column').boundingBox();
          expect(Number.parseFloat(directCardContract.width)).toBeGreaterThanOrEqual(shareColumn!.width - 48);
          expect(Number.parseFloat(directCardContract.width)).toBeLessThanOrEqual(shareColumn!.width);
          await expect(alice.getByRole('button', {name: 'Expand shared screen'})).toBeVisible();
        await alice.getByRole('button', {name: 'Expand shared screen'}).click();
        await expect(alice.getByRole('button', {name: 'Exit fullscreen'})).toBeVisible();
        expect(await alice.locator('.call-screen-stage').evaluate(element => document.fullscreenElement === element)).toBeTruthy();
        const directFullscreenGeometry = await alice.locator('.call-screen-stage').evaluate(stage => {
          const video = stage.querySelector<HTMLVideoElement>('.call-screen-main');
          if (!video || !video.videoWidth || !video.videoHeight) return undefined;
          const stageRect = stage.getBoundingClientRect();
          const videoRect = video.getBoundingClientRect();
          const scale = Math.min(videoRect.width / video.videoWidth, videoRect.height / video.videoHeight);
          const paintedWidth = video.videoWidth * scale;
          const paintedHeight = video.videoHeight * scale;
          const paintedRect = {
            left: videoRect.left + (videoRect.width - paintedWidth) / 2,
            right: videoRect.left + (videoRect.width + paintedWidth) / 2,
            top: videoRect.top + (videoRect.height - paintedHeight) / 2,
            bottom: videoRect.top + (videoRect.height + paintedHeight) / 2,
          };
          const ancestors = [];
          for (let ancestor: HTMLElement | null = video.parentElement; ancestor; ancestor = ancestor.parentElement) {
            const style = getComputedStyle(ancestor);
            ancestors.push({className: ancestor.className, overflowX: style.overflowX, overflowY: style.overflowY});
            if (ancestor === stage) break;
          }
          return {
            isFullscreen: document.fullscreenElement === stage,
            stage: {left: stageRect.left, right: stageRect.right, top: stageRect.top, bottom: stageRect.bottom, width: stageRect.width, height: stageRect.height, scrollWidth: stage.scrollWidth, clientWidth: stage.clientWidth, scrollHeight: stage.scrollHeight, clientHeight: stage.clientHeight},
            video: {left: videoRect.left, right: videoRect.right, top: videoRect.top, bottom: videoRect.bottom, width: videoRect.width, height: videoRect.height, videoWidth: video.videoWidth, videoHeight: video.videoHeight, objectFit: getComputedStyle(video).objectFit, objectPosition: getComputedStyle(video).objectPosition},
            paintedRect,
            ancestors,
            document: {scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, scrollHeight: document.documentElement.scrollHeight, clientHeight: document.documentElement.clientHeight},
          };
        });
        console.info(`DIRECT_FULLSCREEN_SCREEN_GEOMETRY ${JSON.stringify(directFullscreenGeometry)}`);
        if (!directFullscreenGeometry) throw new Error('Fullscreen shared video geometry was unavailable');
        expect(directFullscreenGeometry.isFullscreen).toBe(true);
        expect(directFullscreenGeometry.video.objectFit).toBe('contain');
        expect(directFullscreenGeometry.paintedRect.left).toBeGreaterThanOrEqual(directFullscreenGeometry.stage.left - 1);
        expect(directFullscreenGeometry.paintedRect.right).toBeLessThanOrEqual(directFullscreenGeometry.stage.right + 1);
        expect(directFullscreenGeometry.paintedRect.top).toBeGreaterThanOrEqual(directFullscreenGeometry.stage.top - 1);
        expect(directFullscreenGeometry.paintedRect.bottom).toBeLessThanOrEqual(directFullscreenGeometry.stage.bottom + 1);
        expect(directFullscreenGeometry.stage.scrollWidth).toBeLessThanOrEqual(directFullscreenGeometry.stage.clientWidth + 1);
        expect(directFullscreenGeometry.stage.scrollHeight).toBeLessThanOrEqual(directFullscreenGeometry.stage.clientHeight + 1);
        await alice.screenshot({path: testInfo.outputPath('call-screen-share-fullscreen-dark.png'), fullPage: false});
        await alice.getByRole('button', {name: 'Exit fullscreen'}).click();
        await bob.getByRole('button', {name: 'Expand shared screen'}).click();
        await expect(bob.getByRole('button', {name: 'Exit fullscreen'})).toBeVisible();
        const remoteFullscreenGeometry = await bob.locator('.call-screen-stage').evaluate(stage => {
          const video = stage.querySelector<HTMLVideoElement>('.call-screen-remote');
          if (!video || !video.videoWidth || !video.videoHeight) return undefined;
          const stageRect = stage.getBoundingClientRect();
          const videoRect = video.getBoundingClientRect();
          const style = getComputedStyle(video);
          const scale = Math.min(videoRect.width / video.videoWidth, videoRect.height / video.videoHeight);
          const paintedWidth = video.videoWidth * scale;
          const paintedHeight = video.videoHeight * scale;
          return {
            isFullscreen: document.fullscreenElement === stage,
            video: {objectFit: style.objectFit, videoWidth: video.videoWidth, videoHeight: video.videoHeight},
            stage: {left: stageRect.left, right: stageRect.right, top: stageRect.top, bottom: stageRect.bottom, width: stageRect.width, height: stageRect.height},
            paintedRect: {left: videoRect.left + (videoRect.width - paintedWidth) / 2, right: videoRect.left + (videoRect.width + paintedWidth) / 2, top: videoRect.top + (videoRect.height - paintedHeight) / 2, bottom: videoRect.top + (videoRect.height + paintedHeight) / 2},
          };
        });
        console.info(`REMOTE_FULLSCREEN_SCREEN_GEOMETRY ${JSON.stringify(remoteFullscreenGeometry)}`);
        if (!remoteFullscreenGeometry) throw new Error('Fullscreen remote screen geometry was unavailable');
        expect(remoteFullscreenGeometry.isFullscreen).toBe(true);
        expect(remoteFullscreenGeometry.video.objectFit).toBe('contain');
        expect(remoteFullscreenGeometry.paintedRect.left).toBeGreaterThanOrEqual(remoteFullscreenGeometry.stage.left - 1);
        expect(remoteFullscreenGeometry.paintedRect.right).toBeLessThanOrEqual(remoteFullscreenGeometry.stage.right + 1);
        expect(remoteFullscreenGeometry.paintedRect.top).toBeGreaterThanOrEqual(remoteFullscreenGeometry.stage.top - 1);
        expect(remoteFullscreenGeometry.paintedRect.bottom).toBeLessThanOrEqual(remoteFullscreenGeometry.stage.bottom + 1);
        await bob.screenshot({path: testInfo.outputPath('call-screen-share-remote-fullscreen-dark.png'), fullPage: false});
        await bob.getByRole('button', {name: 'Exit fullscreen'}).click();
        await alice.getByRole('button', {name: 'Stop sharing'}).click();
        await expect(alice.locator('.call-screen-stage')).not.toBeVisible();
        await expect(bob.locator('.call-screen-stage')).not.toBeVisible({timeout: 5_000});
        await expect(alice.locator('.call-sharing-indicator')).not.toBeVisible();
         await expect(bob.locator('.call-sharing-indicator')).not.toBeVisible();
         await alice.getByRole('button', {name: 'Share screen'}).click();
         await expect(alice.locator('.call-screen-stage')).toBeVisible();
         await alice.getByRole('button', {name: 'Call devices'}).click();
         await expect(alice.locator('.call-card')).toHaveCSS('width', '720px');
         await expect(screenAudioCheckbox).toBeChecked();
         await expect(screenAudioCheckbox).toBeDisabled();
         await expect(bob.locator('.call-screen-stage')).toBeVisible({timeout: 10_000});
         await expect(bob.locator('.call-screen-remote')).toBeVisible({timeout: 10_000});
         expect(await bob.locator('.call-screen-remote').evaluate(element => {
           const video = element as HTMLVideoElement;
           return video.srcObject?.active === true && video.muted;
         })).toBeTruthy();
         await expect.poll(async () => bob.locator('.call-screen-remote').evaluate(element => {
           const video = element as HTMLVideoElement;
           return !video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
         }), {timeout: 10_000}).toBeTruthy();
         await alice.getByRole('button', {name: 'Stop sharing'}).click();
         await expect(bob.locator('.call-screen-stage')).not.toBeVisible({timeout: 5_000});
         await alice.getByRole('button', {name: 'Share screen'}).click();
         await expect(bob.locator('.call-screen-remote')).toBeVisible({timeout: 10_000});
          await expect.poll(async () => bob.locator('.call-screen-remote').evaluate(element => {
            const video = element as HTMLVideoElement;
            return video.srcObject?.active === true && !video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
          }), {timeout: 10_000}).toBeTruthy();
          await expect.poll(async () => bob.locator('.call-screen-remote').evaluate(element => {
            const video = element as HTMLVideoElement;
            const canvas = document.createElement('canvas');
            canvas.width = 1;
            canvas.height = 1;
            const context = canvas.getContext('2d');
            if (!context) return false;
            context.drawImage(video, 0, 0, 1, 1);
            const pixel = context.getImageData(0, 0, 1, 1).data;
            return pixel[0] > 100 && pixel[0] > pixel[2] + 40;
          }), {timeout: 10_000}).toBeTruthy();
         await bob.screenshot({path: testInfo.outputPath('call-screen-share-restarted-remote-dark.png'), fullPage: false});
         const stageMessages = alice.locator('.video-toolbar').getByRole('button', {name: 'Messages'});
         await expect(stageMessages).toBeVisible();
         await expect(alice.locator('.call-devices')).toBeHidden();
         await alice.screenshot({path: testInfo.outputPath('share-compact.png')});
         await stageMessages.click();
         await expect(alice.getByPlaceholder('Write a message…')).toBeVisible();
         await expect(alice.locator('.call-screen-main')).toBeVisible();
         await alice.locator('.video-toolbar').getByRole('button', {name: 'Focus video'}).click();
         await alice.getByRole('button', {name: 'Call devices'}).click();
         const desktopCallControls = [
           alice.getByLabel('Microphone input', {exact: true}),
           alice.getByLabel('Speaker output', {exact: true}),
           alice.getByRole('combobox', {name: 'Screen share quality', exact: true}),
         ];
        const desktopControlBoxes = await Promise.all(desktopCallControls.map(control => control.boundingBox()));
        const desktopControlHeights = desktopControlBoxes.filter((box): box is NonNullable<typeof box> => Boolean(box)).map(box => box.height);
        expect(desktopControlHeights.length).toBe(desktopCallControls.length);
         expect(Math.max(...desktopControlHeights) - Math.min(...desktopControlHeights)).toBeLessThanOrEqual(2);
         await expect(alice.getByRole('button', {name: 'Stop sharing'})).toHaveCSS('height', '44px');
          const desktopContent = alice.locator('.call-panel-full .call-card-content');
        const desktopContentMetrics = await desktopContent.evaluate(element => {
          const content = element as HTMLElement;
          const rect = content.getBoundingClientRect();
          const measure = (node: HTMLElement | null) => {
            if (!node) return undefined;
            const bounds = node.getBoundingClientRect();
            return {left: bounds.left, right: bounds.right, width: bounds.width, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth};
          };
          const measureSelect = (label: Element) => {
            const select = label.querySelector<HTMLElement>('.call-select');
            if (!select) return {label: measure(label as HTMLElement)};
            const arrow = select.querySelector<HTMLElement>('.mat-mdc-select-arrow');
            return {label: measure(label as HTMLElement), select: measure(select), arrow: measure(arrow)};
          };
          return {
            viewport: `${window.innerWidth}x${window.innerHeight}`,
            scrollWidth: content.scrollWidth,
            clientWidth: content.clientWidth,
            scrollHeight: content.scrollHeight,
            clientHeight: content.clientHeight,
            contentRight: rect.right,
            children: Array.from(content.children).map(child => ({name: child.tagName.toLowerCase(), ...measure(child as HTMLElement)})),
            stage: measure(content.querySelector<HTMLElement>('.call-screen-stage')),
            devices: measure(content.querySelector<HTMLElement>('.call-devices')),
            tools: measure(content.querySelector<HTMLElement>('.call-screen-tools')),
            labels: Array.from(content.querySelectorAll<HTMLElement>('.call-devices label')).map(measureSelect),
         };
        });
        console.info(`DIRECT_CALL_CONTENT_GEOMETRY ${JSON.stringify(desktopContentMetrics)}`);
        expect(desktopContentMetrics.scrollWidth, `${desktopContentMetrics.viewport} direct call content horizontal overflow: ${JSON.stringify(desktopContentMetrics)}`).toBeLessThanOrEqual(desktopContentMetrics.clientWidth + 1);
        expect(desktopContentMetrics.devices?.scrollWidth, `${desktopContentMetrics.viewport} device-control horizontal overflow: ${JSON.stringify(desktopContentMetrics.devices)}`).toBeLessThanOrEqual((desktopContentMetrics.devices?.clientWidth ?? 0) + 1);
        for (const label of desktopContentMetrics.labels) {
          if (label.select) expect(label.select.scrollWidth, `${desktopContentMetrics.viewport} select overflow: ${JSON.stringify(label.select)}`).toBeLessThanOrEqual(label.select.clientWidth + 1);
          if (label.arrow) expect(label.arrow.scrollWidth, `${desktopContentMetrics.viewport} select-arrow overflow: ${JSON.stringify(label.arrow)}`).toBeLessThanOrEqual(label.arrow.clientWidth + 1);
        }
             const desktopAudioOption = alice.getByRole('checkbox', {name: 'Share audio'});
             await expect(desktopAudioOption).toBeVisible();
             const desktopFirstContent = desktopContent.locator('.call-screen-stage');
             await expect(desktopFirstContent).toBeVisible();
             const directSharingFrame = await alice.locator('.call-panel-full .zwei-call-frame').evaluate(frame => ({
               sharing: frame.classList.contains('zwei-call-frame-sharing-active'),
               borderColor: getComputedStyle(frame).borderTopColor,
               shadow: getComputedStyle(frame).boxShadow,
             }));
             expect(directSharingFrame.sharing).toBe(true);
             expect(directSharingFrame.borderColor).not.toBe('');
             expect(directSharingFrame.shadow).toBe('none');
             await expect(alice.locator('.call-screen-active .zwei-call-frame-header')).toBeHidden();
             const shareToolbar = alice.locator('.call-screen-active .direct-call-control-row');
             await expect(shareToolbar.getByRole('button')).toHaveCount(5);
             await expect(shareToolbar.getByRole('button').last()).toHaveAccessibleName('End call');
            const desktopTopState = await desktopContent.evaluate(element => {
              const content = element as HTMLElement;
              const first = content.querySelector<HTMLElement>('.call-screen-stage')?.getBoundingClientRect();
              const bounds = content.getBoundingClientRect();
              return {
                scrollTop: content.scrollTop,
                firstVisible: !!first && first.top >= bounds.top - 1 && first.bottom <= bounds.bottom + 1,
                scrollWidth: content.scrollWidth,
                clientWidth: content.clientWidth,
                actionsTop: content.closest('.call-card')?.querySelector<HTMLElement>('.call-actions')?.getBoundingClientRect().top,
              };
            });
            expect(desktopTopState.scrollTop).toBeLessThanOrEqual(1);
            expect(desktopTopState.firstVisible).toBeTruthy();
            expect(desktopTopState.scrollWidth).toBeLessThanOrEqual(desktopTopState.clientWidth + 1);
            await alice.screenshot({path: testInfo.outputPath('call-screen-share-desktop-dark-top.png'), fullPage: false});
            await desktopContent.evaluate(element => {
              const content = element as HTMLElement;
              content.scrollTop = content.scrollHeight;
            });
            const desktopEndState = await desktopContent.evaluate(element => {
              const content = element as HTMLElement;
              return {
                scrollTop: content.scrollTop,
                scrollHeight: content.scrollHeight,
                clientHeight: content.clientHeight,
                scrollWidth: content.scrollWidth,
                clientWidth: content.clientWidth,
              };
            });
            expect(desktopEndState.scrollTop + desktopEndState.clientHeight).toBeGreaterThanOrEqual(desktopEndState.scrollHeight - 1);
            expect(desktopEndState.scrollWidth).toBeLessThanOrEqual(desktopEndState.clientWidth + 1);
            await alice.screenshot({path: testInfo.outputPath('call-screen-share-desktop-dark-end.png'), fullPage: false});
            const desktopAudioBox = await alice.locator('.share-audio-toggle').boundingBox();
            const desktopContentBox = await desktopContent.boundingBox();
            const desktopActionsBox = await alice.locator('.call-panel-full .call-actions').boundingBox();
            if (!desktopAudioBox || !desktopContentBox || !desktopActionsBox) throw new Error('Desktop share-audio option or call actions were not visible');
            const desktopQualityBox = await alice.locator('.call-quality-trigger').boundingBox();
            if (!desktopQualityBox) throw new Error('Desktop quality control was not visible');
            expect(Math.abs(desktopAudioBox.y - desktopQualityBox.y)).toBeLessThanOrEqual(2);
            await expect(alice.locator('.share-audio-label')).toHaveText('Share audio');
            expect(desktopAudioBox.y).toBeGreaterThanOrEqual(desktopContentBox.y - 1);
            expect(desktopAudioBox.y + desktopAudioBox.height).toBeLessThanOrEqual(desktopContentBox.y + desktopContentBox.height + 1);
            expect(desktopAudioBox.y + desktopAudioBox.height).toBeLessThanOrEqual(desktopActionsBox.y - 1);
            expect(desktopQualityBox.y).toBeGreaterThanOrEqual(desktopContentBox.y - 1);
            expect(desktopQualityBox.y + desktopQualityBox.height).toBeLessThanOrEqual(desktopContentBox.y + desktopContentBox.height + 1);
            expect(desktopQualityBox.y + desktopQualityBox.height).toBeLessThanOrEqual(desktopActionsBox.y - 1);
            expect(Math.abs(desktopActionsBox.y - (desktopTopState.actionsTop ?? desktopActionsBox.y))).toBeLessThanOrEqual(1);
            expect(desktopActionsBox.y + desktopActionsBox.height).toBeLessThanOrEqual(1440);
          for (const control of desktopCallControls.slice(2, 3)) {
            await control.scrollIntoViewIfNeeded();
            const controlBox = await control.boundingBox();
            const contentBox = await desktopContent.boundingBox();
            if (!controlBox || !contentBox || controlBox.y < contentBox.y - 1 || controlBox.y + controlBox.height > contentBox.y + contentBox.height + 1) {
              throw new Error('Desktop screen-quality control was clipped by the call content surface');
            }
          }
          const desktopShareBox = await alice.getByRole('button', {name: 'Stop sharing'}).boundingBox();
          if (!desktopShareBox || !desktopActionsBox) throw new Error('Desktop sticky call actions were not rendered');
          expect(desktopShareBox.y).toBeGreaterThanOrEqual(desktopActionsBox.y - 1);
          expect(desktopShareBox.y + desktopShareBox.height).toBeLessThanOrEqual(desktopActionsBox.y + desktopActionsBox.height + 1);
        await expect(alice.getByRole('button', {name: 'Expand shared screen'})).toBeVisible();
        await expect(alice.locator('.call-diagnostics')).not.toBeAttached();
       await expect(alice.locator('.call-audio-diagnostics')).not.toBeAttached();
       await expect(alice.locator('audio')).toHaveJSProperty('paused', false);
       await expect(bob.locator('audio')).toHaveJSProperty('paused', false);
        await expect(alice.locator('.stage-call-duration')).toBeVisible();
        expect(await alice.locator('.call-panel').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBeTruthy();
        await alice.screenshot({path: testInfo.outputPath('call-active-dark.png'), fullPage: false});
       await bob.getByRole('button', {name: 'Minimize call'}).click();
       const quick = bob.getByRole('dialog', {name: 'Call controls'});
       await bob.getByRole('button', {name: 'Call controls', exact: true}).click();
       await quick.getByRole('button', {name: 'Mute microphone', exact: true}).click();
       await quick.getByRole('button', {name: 'Unmute microphone'}).click();
       await expect(quick.getByRole('button', {name: 'Turn camera on'})).toBeVisible();
       await bob.keyboard.press('Escape');
       await expect(quick).toBeHidden();
       const incomingDuringCall = `incoming-during-call-${Date.now()}`;
      await bob.getByPlaceholder('Write a message…').fill(incomingDuringCall);
      await bob.getByRole('button', {name: 'Send message'}).click();
      await expect(bob.getByText(incomingDuringCall)).toBeVisible();
      const bobChat = alice.locator('.conversation-rail').getByRole('button', {name: bobDisplayName, exact: true});
      const bobUnread = bobChat.locator('.unread-count');
      const incomingPeerRead = bob.getByText(incomingDuringCall).locator('xpath=ancestor::article').getByRole('img', {name: 'Read by peer'});
      await expect(bobUnread).toHaveText('1');
      await expect(incomingPeerRead).toHaveCount(0);
        await alice.getByPlaceholder('Name or email').fill(charlieEmail);
        await expect(alice.getByText(charlieEmail)).toBeVisible();
        await alice.getByText(charlieEmail).click();
        await expect(alice.locator('.call-panel-full')).not.toBeVisible();
        await expect(alice.getByRole('heading', {name: 'Charlie'})).toBeVisible();
        await expect(alice.locator('.chat-presence')).toContainText('Online');
        await expect(alice.getByPlaceholder('Write a message…')).toBeVisible();
        await expect.poll(() => bob.locator('.call-screen-remote').evaluate(video => {
          const stream = video.srcObject;
          return stream instanceof MediaStream && stream.active && stream.getVideoTracks().some(track => track.readyState === 'live' && track.enabled);
        })).toBe(true);
        await alice.getByPlaceholder('Write a message…').fill('');
         await alice.screenshot({path: testInfo.outputPath('call-minimized-other-chat.png'), fullPage: false});
          await expect(alice.locator('.chat-panel .call-minimized-banner .call-minimized-sharing-label')).toHaveText('Sharing screen · ');
        // Minimized call while browsing Charlie: verify copy/action containment across the same theme/viewport matrix.
        for (const theme of ['dark', 'light'] as const) {
          await setTheme(alice, theme);
          for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
            await alice.setViewportSize(viewport);
            const minimizedBanner = alice.locator('.chat-panel .call-minimized-banner');
            await expect(minimizedBanner).toBeVisible();
             await expect(minimizedBanner).toHaveClass(/\bcall-minimized-banner-chat\b/);
             await expect(minimizedBanner).not.toHaveClass(/\bcall-minimized-banner-rail\b/);
             const chatEnd = minimizedBanner.getByRole('button', {name: 'End ongoing call'});
             await expect(chatEnd).not.toHaveAttribute('title');
             await chatEnd.hover();
             await expect(alice.locator('.mat-mdc-tooltip-panel .mat-mdc-tooltip-surface:visible').filter({hasText: 'End ongoing call'}), 'the direct-call chat banner preserves its no-tooltip behavior').toHaveCount(0);
             expect(await minimizedBanner.evaluate(banner => banner.closest('.chat-panel') !== null)).toBe(true);
            await expect(alice.locator('.conversation-rail .call-minimized-banner')).toHaveCount(0);
            await expect(alice.locator('.call-minimized-banner:visible')).toHaveCount(1);
            const selectedSharingContrast = await minimizedBanner.locator('.call-minimized-sharing-label').evaluate(label => {
              const rgb = (value: string): number[] => value.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? [];
              const luminance = (color: string): number => rgb(color).map(channel => channel / 255).map(channel => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4).reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
              const foreground = getComputedStyle(label).color;
              const background = getComputedStyle(label.closest('.call-minimized-banner') as HTMLElement).backgroundColor;
              const foregroundLuminance = luminance(foreground);
              const backgroundLuminance = luminance(background);
              return {foreground, background, ratio: (Math.max(foregroundLuminance, backgroundLuminance) + .05) / (Math.min(foregroundLuminance, backgroundLuminance) + .05)};
            });
            expect(selectedSharingContrast.ratio, `${theme}/${viewport.width}px selected minimized sharing label contrast: ${JSON.stringify(selectedSharingContrast)}`).toBeGreaterThanOrEqual(4.5);
            const copy = minimizedBanner.getByRole('button', {name: 'Copy support reference'});
            await expect(copy).toBeVisible();
            const layout = await minimizedBanner.evaluate(banner => {
              const rect = banner.getBoundingClientRect();
              const controls = Array.from(banner.querySelectorAll<HTMLElement>('button')).map(control => control.getBoundingClientRect());
              const status = Array.from(banner.querySelectorAll<HTMLElement>('.call-minimized-summary strong, .call-minimized-summary small')).map(element => ({text: element.innerText, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight, rect: element.getBoundingClientRect().toJSON()}));
              const copyButton = banner.querySelector<HTMLElement>('app-copy-support-reference button');
              const header = banner.closest('.chat-panel')?.querySelector<HTMLElement>('.chat-header')?.getBoundingClientRect();
              const panel = banner.closest('.chat-panel')?.getBoundingClientRect();
              return {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, panelLeft: panel?.left, panelRight: panel?.right, scrollWidth: banner.scrollWidth, documentScrollWidth: document.documentElement.scrollWidth, documentClientWidth: document.documentElement.clientWidth, compactCopy: !!banner.querySelector('.support-reference-compact'), copyLabel: copyButton?.textContent?.trim(), copyWidth: copyButton?.getBoundingClientRect().width, copyHeight: copyButton?.getBoundingClientRect().height, copyRadius: copyButton && getComputedStyle(copyButton).borderRadius, controls: controls.map(control => ({left: control.left, right: control.right, top: control.top, bottom: control.bottom, width: control.width, height: control.height})), status, headerBottom: header?.bottom};
            });
            expect(layout.scrollWidth, `${theme}/${viewport.width}px minimized support action overflows: ${JSON.stringify(layout)}`).toBeLessThanOrEqual(layout.width + 1);
            expect(layout.documentScrollWidth, `${theme}/${viewport.width}px direct minimized call causes document horizontal overflow: ${JSON.stringify(layout)}`).toBeLessThanOrEqual(layout.documentClientWidth + 1);
            expect(layout.compactCopy, 'Direct-call copy control must share the compact icon presentation').toBeTruthy();
            expect(layout.copyLabel).toBe('');
            expect(layout.copyWidth).toBe(44);
            expect(layout.copyHeight).toBe(44);
            expect(layout.copyRadius).toBe('50%');
            expect(layout.bottom - layout.top, `${theme}/${viewport.width}px direct minimized banner should use the shared compact presentation: ${JSON.stringify(layout)}`).toBeLessThanOrEqual(80);
            expect(layout.headerBottom, `${theme}/${viewport.width}px direct minimized banner should measure its selected chat header`).toBeDefined();
            expect(layout.top - (layout.headerBottom ?? layout.top), `${theme}/${viewport.width}px direct minimized banner should leave at least 8px below the selected chat header: ${JSON.stringify(layout)}`).toBeGreaterThanOrEqual(8);
            expect(layout.left - (layout.panelLeft ?? layout.left), `${theme}/${viewport.width}px direct minimized banner should leave at least 12px at the chat panel's left edge: ${JSON.stringify(layout)}`).toBeGreaterThanOrEqual(12);
            expect((layout.panelRight ?? layout.right) - layout.right, `${theme}/${viewport.width}px direct minimized banner should leave at least 12px at the chat panel's right edge: ${JSON.stringify(layout)}`).toBeGreaterThanOrEqual(12);
            expect(layout.status.map(item => item.text).join(' ')).toContain('Call with Bob');
            expect(layout.status.map(item => item.text).join(' ')).toContain('Sharing screen');
            expect(layout.status.map(item => item.text).join(' ')).toMatch(/00:[0-5]\d/);
            for (const item of layout.status) {
              expect(item.scrollWidth, `${theme}/${viewport.width}px clipped minimized status: ${JSON.stringify(item)}`).toBeLessThanOrEqual(item.clientWidth + 1);
              expect(item.scrollHeight, `${theme}/${viewport.width}px vertically clipped minimized status: ${JSON.stringify(item)}`).toBeLessThanOrEqual(item.clientHeight + 1);
              expect(item.rect.left).toBeGreaterThanOrEqual(layout.left - 1);
              expect(item.rect.right).toBeLessThanOrEqual(layout.right + 1);
            }
            for (let index = 1; index < layout.controls.length; index++) {
              const previous = layout.controls[index - 1];
              const current = layout.controls[index];
              expect(current.left >= previous.right - 1 || current.top >= previous.bottom - 1 || current.bottom <= previous.top + 1, `${theme}/${viewport.width}px minimized controls overlap: ${JSON.stringify(layout)}`).toBeTruthy();
            }
            for (const control of layout.controls) {
              expect(control.left).toBeGreaterThanOrEqual(layout.left - 1);
              expect(control.right).toBeLessThanOrEqual(layout.right + 1);
              expect(control.width).toBeGreaterThanOrEqual(32);
              expect(control.height).toBeGreaterThanOrEqual(32);
            }
            for (const status of layout.status) {
              for (const control of layout.controls.slice(1)) {
                const overlaps = status.rect.left < control.right && status.rect.right > control.left && status.rect.top < control.bottom && status.rect.bottom > control.top;
                expect(overlaps, `${theme}/${viewport.width}px minimized status overlaps an action: ${JSON.stringify({status, control})}`).toBeFalsy();
              }
            }
            await alice.screenshot({path: testInfo.outputPath(`direct-call-minimized-support-${theme}-${viewport.width}.png`), fullPage: false});
          }
        }
        await alice.setViewportSize({width: 1440, height: 900});
        await setTheme(alice, 'dark');
        await alice.evaluate(() => Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText: async () => { throw new Error('clipboard denied'); }}}));
        await alice.locator('.chat-panel .call-minimized-banner').getByRole('button', {name: 'Copy support reference'}).click();
        await expect(alice.locator('.chat-panel .call-minimized-banner .support-reference-feedback')).toContainText('Could not copy support reference');
        await expect(alice.getByLabel('Support reference, select and copy manually', {exact: true})).toBeVisible();
        await expect(alice.locator('.chat-panel .call-minimized-banner .support-reference-compact')).toBeAttached();
      await expect(bobUnread).toHaveText('1');
      await expect(incomingPeerRead).toHaveCount(0);
      await bobChat.click();
      await expect(alice.getByRole('heading', {name: bobDisplayName, exact: true})).toBeVisible();
      await expect(alice.getByText(incomingDuringCall)).toBeVisible();
      await expect(bobUnread).toHaveCount(0);
      await expect(incomingPeerRead).toBeVisible({timeout: 5_000});
      await alice.getByRole('button', {name: 'Return to call with Bob'}).click();
      await bob.getByRole('button', {name: 'Return to call with Alice'}).click();
      await alice.setViewportSize({width: 390, height: 844});
       await expect(alice.locator('.call-duration')).not.toHaveText('00:00', {timeout: 3_000});
        await alice.getByRole('button', {name: 'Minimize call'}).click();
        await expect(alice.locator('.call-panel-full')).not.toBeVisible();
          const minimizedCallStatus = alice.locator('.chat-panel .call-minimized-banner');
          await expect(minimizedCallStatus).toContainText('Call with Bob');
          await expect(alice.locator('.call-minimized-banner:visible')).toHaveCount(1);
          const minimizedHeaderBox = await alice.locator('.chat-header').boundingBox();
          const minimizedBannerBox = await minimizedCallStatus.boundingBox();
          if (!minimizedHeaderBox || !minimizedBannerBox) throw new Error('Mobile selected chat header or minimized banner bounds were unavailable');
          expect(minimizedBannerBox.y).toBeGreaterThanOrEqual(minimizedHeaderBox.y + minimizedHeaderBox.height - 1);
         const minimizedCopy = minimizedCallStatus.getByRole('button', {name: 'Copy support reference'});
         await expect(minimizedCopy).toBeVisible();
         const minimizedLayout = await minimizedCallStatus.evaluate(banner => {
           const bannerRect = banner.getBoundingClientRect();
           const controls = Array.from(banner.querySelectorAll<HTMLElement>('button')).map(control => control.getBoundingClientRect());
           return {width: bannerRect.width, scrollWidth: banner.scrollWidth, controls: controls.map(rect => ({left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom}))};
         });
         expect(minimizedLayout.scrollWidth).toBeLessThanOrEqual(minimizedLayout.width + 1);
          for (let index = 1; index < minimizedLayout.controls.length; index++) {
            const previous = minimizedLayout.controls[index - 1];
            const current = minimizedLayout.controls[index];
            expect(current.left >= previous.right - 1 || current.top >= previous.bottom - 1 || current.bottom <= previous.top + 1, `Mobile minimized call controls overlap: ${JSON.stringify(minimizedLayout)}`).toBeTruthy();
          }
        await expect(minimizedCallStatus).toContainText(/00:[0-5]\d/);
        await alice.mouse.move(12, 12);
        await expect(alice.locator('.mat-mdc-tooltip-panel .mat-mdc-tooltip-surface:visible'), 'minimizing a call must dismiss its detached control tooltip').toHaveCount(0);
        await expect(alice.locator('audio')).toHaveJSProperty('paused', false);
       await expect.poll(() => alice.locator('audio').evaluate(audio => audio.srcObject instanceof MediaStream
         && audio.srcObject.active && audio.srcObject.getAudioTracks().some(track => track.readyState === 'live'))).toBe(true);
       await alice.screenshot({path: testInfo.outputPath('direct-call-minimized-audio-playing-mobile.png'), fullPage: false});
       await expect(alice.getByPlaceholder('Write a message…')).toBeVisible();
      await expect(alice.getByRole('button', {name: 'Return to call with Bob'})).toBeVisible();
      const duringCallMessage = `during-call-${Date.now()}`;
      await alice.getByPlaceholder('Write a message…').fill(duringCallMessage);
      await alice.getByRole('button', {name: 'Send message'}).click();
      await expect(alice.getByText(duringCallMessage)).toBeVisible();
      await alice.getByRole('button', {name: 'Return to call with Bob'}).click();
      await expect(alice.locator('.call-panel-full')).toBeVisible();
      await alice.getByRole('button', {name: 'Minimize call'}).click();
       await alice.getByRole('button', {name: 'Back to chats'}).click();
        await expect(alice.locator('.conversation-rail .call-minimized-banner')).toBeVisible();
        await expect(alice.locator('.call-minimized-banner:visible')).toHaveCount(1);
        await expect(alice.locator('.chat-panel .call-minimized-banner')).toHaveCount(0);
        await expect.poll(() => bob.locator('.call-screen-remote').evaluate(video => {
          const stream = video.srcObject;
          return stream instanceof MediaStream && stream.active && stream.getVideoTracks().some(track => track.readyState === 'live' && track.enabled);
        })).toBe(true);
        // Fallback rail acceptance matrix: light/dark at 1440x900 and 390x844.
        for (const theme of ['light', 'dark'] as const) {
          await setTheme(alice, theme);
          for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
            await alice.setViewportSize(viewport);
            const railBanner = alice.locator('.conversation-rail .call-minimized-banner');
            await expect(railBanner).toBeVisible();
            await expect(alice.locator('.call-minimized-banner:visible')).toHaveCount(1);
            await expect(alice.locator('.chat-panel .call-minimized-banner')).toHaveCount(0);
            await expect(railBanner).toHaveClass(/\bcall-minimized-banner-rail\b/);
             await expect(railBanner).not.toHaveClass(/\bcall-minimized-banner-chat\b/);
             expect(await railBanner.evaluate(banner => banner.closest('.conversation-rail') !== null)).toBe(true);
             await expect(railBanner.locator('.call-minimized-sharing-label')).toHaveText('Sharing screen · ');
             const railSharingContrast = await railBanner.locator('.call-minimized-sharing-label').evaluate(label => {
               const rgb = (value: string): number[] => value.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? [];
               const luminance = (color: string): number => rgb(color).map(channel => channel / 255).map(channel => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4).reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
               const foreground = getComputedStyle(label).color;
               const background = getComputedStyle(label.closest('.call-minimized-banner') as HTMLElement).backgroundColor;
               const foregroundLuminance = luminance(foreground);
               const backgroundLuminance = luminance(background);
               return {foreground, background, ratio: (Math.max(foregroundLuminance, backgroundLuminance) + .05) / (Math.min(foregroundLuminance, backgroundLuminance) + .05)};
             });
             expect(railSharingContrast.ratio, `${theme}/${viewport.width}px fallback minimized sharing label contrast: ${JSON.stringify(railSharingContrast)}`).toBeGreaterThanOrEqual(4.5);
              const restoreCall = railBanner.getByRole('button', {name: 'Return to call with Bob'});
              const endCall = railBanner.getByRole('button', {name: 'End ongoing call'});
              await expect(endCall).not.toHaveAttribute('title');
             await expect(restoreCall).toBeVisible();
             await expect(endCall).toBeVisible();
             await restoreCall.focus();
             await alice.keyboard.press('Tab');
             await expect(railBanner.getByRole('button', {name: 'Copy support reference'}), 'keyboard navigation from restore reaches the intervening support action').toBeFocused();
             await alice.keyboard.press('Tab');
             await expect(endCall, 'keyboard navigation reaches minimized end action').toBeFocused();
             await expect(endCall).toBeVisible();
            await alice.waitForTimeout(600);
            const railTooltipGeometry = await alice.evaluate(() => {
              const search = document.querySelector<HTMLElement>('.conversation-rail .search-field')?.getBoundingClientRect();
              const control = document.querySelector<HTMLElement>('.conversation-rail .call-minimized-end')?.getBoundingClientRect();
              const visibleTooltips = Array.from(document.querySelectorAll<HTMLElement>('.mat-mdc-tooltip-panel .mat-mdc-tooltip-surface'))
                .filter(tooltip => tooltip.textContent?.trim() === 'End ongoing call')
                .filter(tooltip => {
                  const style = getComputedStyle(tooltip);
                  const rect = tooltip.getBoundingClientRect();
                  return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0 && rect.width > 0 && rect.height > 0;
                })
                .map(tooltip => {
                  const rect = tooltip.getBoundingClientRect();
                  const overlaps = (target: DOMRect | undefined): boolean => !!target && rect.left < target.right && rect.right > target.left && rect.top < target.bottom && rect.bottom > target.top;
                  return {text: tooltip.textContent?.trim(), bounds: rect.toJSON(), overlapsSearch: overlaps(search), overlapsEndControl: overlaps(control)};
                });
              return {
                search: search?.toJSON(),
                endControl: control?.toJSON(),
                visibleTooltips,
              };
            });
            expect(railTooltipGeometry.search, `${theme}/${viewport.width}px rail search geometry`).toBeDefined();
            expect(railTooltipGeometry.endControl, `${theme}/${viewport.width}px rail end-control geometry`).toBeDefined();
            expect(railTooltipGeometry.visibleTooltips.filter(tooltip => tooltip.overlapsSearch || tooltip.overlapsEndControl), `${theme}/${viewport.width}px focused rail end tooltip must not overlap search or its control: ${JSON.stringify(railTooltipGeometry)}`).toEqual([]);
            expect(railTooltipGeometry.visibleTooltips, `${theme}/${viewport.width}px rail end action must not show a detached tooltip over the search/control region: ${JSON.stringify(railTooltipGeometry)}`).toEqual([]);
            console.log(`RAIL_END_TOOLTIP_GEOMETRY ${JSON.stringify({theme, viewport, ...railTooltipGeometry})}`);
            const geometry = await railBanner.evaluate(banner => {
              const bounds = banner.getBoundingClientRect();
              const rail = banner.closest('.conversation-rail')?.getBoundingClientRect();
              const controls = Array.from(banner.querySelectorAll<HTMLElement>('button')).map(button => button.getBoundingClientRect());
              return {bounds: bounds.toJSON(), rail: rail?.toJSON(), scrollWidth: banner.scrollWidth, clientWidth: banner.clientWidth, controls: controls.map(control => control.toJSON())};
            });
            expect(geometry.rail).toBeDefined();
            expect(geometry.bounds.left).toBeGreaterThanOrEqual((geometry.rail?.left ?? 0) - 1);
            expect(geometry.bounds.right).toBeLessThanOrEqual((geometry.rail?.right ?? viewport.width) + 1);
            expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
            for (let index = 1; index < geometry.controls.length; index++) {
              const previous = geometry.controls[index - 1];
              const current = geometry.controls[index];
              const overlaps = previous.left < current.right && previous.right > current.left && previous.top < current.bottom && previous.bottom > current.top;
              expect(overlaps, `${theme}/${viewport.width}px rail minimized controls overlap: ${JSON.stringify(geometry)}`).toBe(false);
            }
            await alice.screenshot({path: testInfo.outputPath(`direct-call-minimized-rail-${theme}-${viewport.width}.png`), fullPage: false});
          }
        }
       await alice.setViewportSize({width: 390, height: 844});
       await setTheme(alice, 'dark');
       await alice.locator('.conversation-rail').getByRole('button', {name: 'Return to call with Bob'}).click();
      await expect(alice.locator('.call-panel-full')).toBeVisible();
       await expect(alice.getByRole('button', {name: 'Mute microphone'})).toBeVisible();
     await expect(alice.getByRole('button', {name: 'End call'})).toBeVisible();
      const mobileMuteBox = await alice.getByRole('button', {name: 'Mute microphone'}).boundingBox();
       const mobileEndCallBox = await alice.getByRole('button', {name: 'End call'}).boundingBox();
      if (!mobileMuteBox || !mobileEndCallBox) {
        throw new Error('Mobile call controls bounds were not available');
      }
      expect(mobileEndCallBox.y).toBeGreaterThan(600);
      expect(mobileMuteBox.y + mobileMuteBox.height).toBeLessThanOrEqual(844);
      expect(mobileEndCallBox.y + mobileEndCallBox.height).toBeLessThanOrEqual(844);
       const mobileContent = alice.locator('.call-panel-full .call-card-content');
       expect(await mobileContent.evaluate(element => {
         const children = Array.from(element.children);
         const contentBottom = children.reduce((bottom, child) => Math.max(bottom, child.offsetTop + child.offsetHeight), 0);
         return element.scrollHeight - contentBottom;
       })).toBeLessThanOrEqual(2);
       const darkThemeColors = await callThemeColors(alice);
      expect(darkThemeColors.panel).not.toBe('rgba(0, 0, 0, 0)');
    expect(darkThemeColors.panel).not.toBe(darkThemeColors.text);
    expect(darkThemeColors.panel).not.toBe(darkThemeColors.control);
      expect(darkThemeColors.panel).not.toBe(darkThemeColors.controlBorder);
      expect(darkThemeColors.panel).not.toBe(darkThemeColors.icon);
      expect(darkThemeColors.panel).not.toBe(darkThemeColors.card);
      expect(darkThemeColors.action).toBe(darkThemeColors.card);
    expect(darkThemeColors.scrollTrack).not.toBe(darkThemeColors.scrollThumb);
    await workspaceTheme(alice, 'light');
       await expect(alice.locator('html')).toHaveClass(/light-theme/);
        const lightThemeColors = await callThemeColors(alice);
      expect(lightThemeColors.panel).not.toBe('rgba(0, 0, 0, 0)');
    expect(lightThemeColors.panel).not.toBe(lightThemeColors.text);
    expect(lightThemeColors.panel).not.toBe(lightThemeColors.control);
      expect(lightThemeColors.panel).not.toBe(lightThemeColors.controlBorder);
      expect(lightThemeColors.panel).not.toBe(lightThemeColors.icon);
      expect(lightThemeColors.panel).not.toBe(lightThemeColors.card);
     expect(lightThemeColors.scrollTrack).not.toBe(lightThemeColors.scrollThumb);
      expect(lightThemeColors.panel).not.toBe(darkThemeColors.panel);
      expect(lightThemeColors.card).not.toBe(darkThemeColors.card);
      expect(lightThemeColors.card).not.toBe(lightThemeColors.cardText);
       expect(lightThemeColors.action).toBe(lightThemeColors.card);
      expect(lightThemeColors.actionText).toBe('rgb(23, 32, 51)');
      expect(lightThemeColors.device).toBe('rgb(255, 255, 255)');
      expect(lightThemeColors.scrollThumb).not.toBe(darkThemeColors.scrollThumb);
         await expect(alice.locator('app-header .topbar')).toHaveCount(0);
         await expect(alice.locator('.cdk-overlay-backdrop-showing')).toHaveCount(0);
         await alice.setViewportSize({width: 390, height: 844});
         await qualitySelect.click();
         await expect(alice.locator('.call-quality-listbox')).toBeVisible();
         await expect(alice.locator('.call-quality-listbox')).toHaveClass(/call-select-panel-light/);
         await expect(alice.locator('.call-quality-listbox')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
         const lightQualityOption = alice.locator('.call-quality-listbox .call-quality-option').nth(1);
        await expect(lightQualityOption).toHaveCSS('background-color', 'rgb(217, 241, 228)');
        await expect(lightQualityOption).toHaveCSS('color', 'rgb(22, 58, 44)');
         const openLightPanelGeometry = await alice.locator('.call-quality-listbox').evaluate(panel => {
          const rect = panel.getBoundingClientRect();
          const actions = document.querySelector<HTMLElement>('.call-panel-full .call-actions')?.getBoundingClientRect();
          const content = document.querySelector<HTMLElement>('.call-panel-full .call-card-content');
           const trigger = document.querySelector<HTMLElement>('.call-panel-full .call-card-content .call-select[aria-label="Screen share quality"]')?.getBoundingClientRect();
           const panelElement = panel as HTMLElement;
           const pane = panel.closest<HTMLElement>('.cdk-overlay-pane');
           const bounds = pane?.getBoundingClientRect() ?? rect;
           return {left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom, scrollWidth: panelElement.scrollWidth, clientWidth: panelElement.clientWidth, trigger: trigger && {top: trigger.top, bottom: trigger.bottom}, content: content && {top: content.getBoundingClientRect().top, bottom: content.getBoundingClientRect().bottom, scrollTop: content.scrollTop, scrollHeight: content.scrollHeight, clientHeight: content.clientHeight, paddingTop: getComputedStyle(content).paddingTop}, actions: actions && {left: actions.left, right: actions.right, top: actions.top, bottom: actions.bottom}, viewportWidth: document.documentElement.clientWidth, viewportHeight: window.innerHeight};
        });
        console.info(`OPEN_LIGHT_QUALITY_GEOMETRY ${JSON.stringify(openLightPanelGeometry)}`);
        expect(openLightPanelGeometry.left).toBeGreaterThanOrEqual(0);
        expect(openLightPanelGeometry.right).toBeLessThanOrEqual(openLightPanelGeometry.viewportWidth + 1);
        expect(openLightPanelGeometry.top).toBeGreaterThanOrEqual(0);
        expect(openLightPanelGeometry.bottom).toBeLessThanOrEqual(openLightPanelGeometry.viewportHeight + 1);
        expect(openLightPanelGeometry.scrollWidth).toBeLessThanOrEqual(openLightPanelGeometry.clientWidth + 1);
        if (!openLightPanelGeometry.actions) throw new Error('Mobile fixed call action bounds missing with selector open');
        const menuOverlapsAction = openLightPanelGeometry.left < openLightPanelGeometry.actions.right && openLightPanelGeometry.right > openLightPanelGeometry.actions.left && openLightPanelGeometry.top < openLightPanelGeometry.actions.bottom && openLightPanelGeometry.bottom > openLightPanelGeometry.actions.top;
        expect(menuOverlapsAction, `Mobile light selector overlaps call actions: ${JSON.stringify(openLightPanelGeometry)}`).toBeFalsy();
        await expect(alice.locator('.call-quality-listbox')).toHaveCSS('color', 'rgb(23, 32, 51)');
        await expect(alice.locator('.call-quality-listbox .call-quality-option').nth(1)).toHaveCSS('color', 'rgb(22, 58, 44)');
        await alice.screenshot({path: testInfo.outputPath('call-select-open-light-mobile-contained.png'), fullPage: false});
        await alice.screenshot({path: testInfo.outputPath('call-select-open-light.png'), fullPage: false});
        await lightQualityOption.click();
        await expect(alice.locator('.call-quality-listbox')).toHaveCount(0);
        await expect(qualitySelect).toHaveAttribute('aria-expanded', 'false');
        await expect(alice.getByRole('button', {name: 'End call'})).toBeVisible();
       await alice.keyboard.press('Escape');
        await alice.screenshot({path: testInfo.outputPath('call-active-light.png'), fullPage: false});
       await alice.getByRole('button', {name: 'Expand shared screen'}).click();
       await expect(alice.getByRole('button', {name: 'Exit fullscreen'})).toBeVisible();
       expect(await alice.locator('.call-screen-stage').evaluate(element => document.fullscreenElement === element)).toBeTruthy();
       await alice.screenshot({path: testInfo.outputPath('call-screen-share-fullscreen-light.png'), fullPage: false});
       await alice.getByRole('button', {name: 'Exit fullscreen'}).click();
      await alice.setViewportSize({width: 1440, height: 900});
       const callCard = alice.locator('.call-panel-full .call-card');
       const callPanel = alice.locator('.call-panel-full');
       const sharedFrameHost = alice.locator('.call-panel-full app-call-surface-frame');
       const sharedSurfaceMetrics = await sharedFrameHost.evaluate(host => {
         const frame = host.querySelector<HTMLElement>('.zwei-call-frame');
         const hostStyle = getComputedStyle(host);
         const frameStyle = frame ? getComputedStyle(frame) : null;
         const hostRect = host.getBoundingClientRect();
         const frameRect = frame?.getBoundingClientRect();
         const probe = document.createElement('div');
         probe.style.backgroundColor = 'var(--grove-panel)';
         document.body.append(probe);
         const surface = getComputedStyle(probe).backgroundColor;
         probe.remove();
         return {backgroundColor: hostStyle.backgroundColor, backgroundImage: hostStyle.backgroundImage, cardBackground: frameStyle?.backgroundColor, surface, contained: !!frameRect && frameRect.left >= hostRect.left - 1 && frameRect.right <= hostRect.right + 1 && frameRect.top >= hostRect.top - 1 && frameRect.bottom <= hostRect.bottom + 1, scrollWidth: (host as HTMLElement).scrollWidth, clientWidth: (host as HTMLElement).clientWidth};
       });
       expect(sharedSurfaceMetrics.backgroundImage).toBe('none');
       expect(sharedSurfaceMetrics.backgroundColor).toBe(sharedSurfaceMetrics.surface);
       expect(sharedSurfaceMetrics.cardBackground).toBe(sharedSurfaceMetrics.surface);
       expect(sharedSurfaceMetrics.contained).toBe(true);
       expect(sharedSurfaceMetrics.scrollWidth).toBeLessThanOrEqual(sharedSurfaceMetrics.clientWidth + 1);
      const endCall = alice.getByRole('button', {name: 'End call'});
      const cardBox = await callCard.boundingBox();
      const panelBox = await callPanel.boundingBox();
      const endCallBox = await endCall.boundingBox();
      if (!cardBox || !panelBox || !endCallBox) {
        throw new Error('Active call surface bounds were not available');
      }
      expect(cardBox.y).toBeGreaterThanOrEqual(panelBox.y);
      expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(panelBox.x + panelBox.width + 1);
      expect(cardBox.y + cardBox.height).toBeLessThanOrEqual(panelBox.y + panelBox.height + 1);
      expect(endCallBox.x + endCallBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width + 1);
      expect(endCallBox.y + endCallBox.height).toBeLessThanOrEqual(panelBox.y + panelBox.height + 1);
      await alice.setViewportSize({width: 1024, height: 900});
      const mediumCardBox = await callCard.boundingBox();
      const mediumPanelBox = await callPanel.boundingBox();
      if (!mediumCardBox || !mediumPanelBox) {
        throw new Error('Medium call surface bounds were not available');
      }
      expect(mediumCardBox.y).toBeGreaterThanOrEqual(mediumPanelBox.y);
      expect(mediumCardBox.x + mediumCardBox.width).toBeLessThanOrEqual(mediumPanelBox.x + mediumPanelBox.width + 1);
      expect(mediumCardBox.y + mediumCardBox.height).toBeLessThanOrEqual(mediumPanelBox.y + mediumPanelBox.height + 1);
      expect(await callPanel.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBeTruthy();
      const meters = alice.locator('.call-panel-full .call-meter');
      for (let index = 0; index < await meters.count(); index += 1) {
        const meterBox = await meters.nth(index).boundingBox();
        if (!meterBox) {
          throw new Error('Medium call meter bounds were not available');
        }
        expect(meterBox.x + meterBox.width).toBeLessThanOrEqual(mediumCardBox.x + mediumCardBox.width + 1);
      }
      await alice.setViewportSize({width: 390, height: 844});
      await expect(callCard).toBeVisible();
      const mobileCardBox = await callCard.boundingBox();
      const mobilePanelBox = await callPanel.boundingBox();
      const mobileCollapseBox = await alice.getByRole('button', {name: 'Minimize call'}).boundingBox();
      const mobileToolbarBox = await alice.locator('.video-toolbar').boundingBox();
      const mobileContentBox = await alice.locator('.call-panel-full .call-card-content').boundingBox();
      if (!mobileCardBox || !mobilePanelBox) {
        throw new Error('Mobile call surface bounds were not available');
      }
      expect(mobileCardBox.x + mobileCardBox.width).toBeLessThanOrEqual(mobilePanelBox.x + mobilePanelBox.width + 1);
       if (!mobileCollapseBox || !mobileToolbarBox || !mobileContentBox) {
        throw new Error('Mobile collapse-control bounds were not available');
       }
         expect(mobileCollapseBox.x).toBeGreaterThanOrEqual(mobileToolbarBox.x);
         expect(mobileCollapseBox.x + mobileCollapseBox.width).toBeLessThanOrEqual(mobileToolbarBox.x + mobileToolbarBox.width + 1);
         expect(mobileCollapseBox.y).toBeGreaterThanOrEqual(mobileToolbarBox.y - 1);
         expect(mobileCollapseBox.y + mobileCollapseBox.height).toBeLessThanOrEqual(mobileToolbarBox.y + mobileToolbarBox.height + 1);
        const mobileScreenStage = alice.locator('.call-screen-stage');
        await expect(mobileScreenStage).toBeVisible();
        await expect(alice.locator('.call-sharing-indicator')).toBeHidden();
       const mobileScreenBox = await mobileScreenStage.boundingBox();
        if (!mobileScreenBox || mobileScreenBox.x < mobilePanelBox.x || mobileScreenBox.x + mobileScreenBox.width > mobilePanelBox.x + mobilePanelBox.width + 1) {
          throw new Error('Mobile shared-screen stage escaped the call panel');
        }
        const mobileViewportMetrics = await alice.evaluate(() => ({scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth}));
        expect(mobileViewportMetrics.scrollWidth).toBeLessThanOrEqual(mobileViewportMetrics.clientWidth + 1);
        const mobileCallControls = [
          alice.getByLabel('Microphone input', {exact: true}),
          alice.getByLabel('Speaker output', {exact: true}),
            alice.getByRole('combobox', {name: 'Screen share quality', exact: true}),
        ];
       const mobileControlBoxes = await Promise.all(mobileCallControls.map(control => control.boundingBox()));
        const mobileControlHeights = mobileControlBoxes.filter((box): box is NonNullable<typeof box> => Boolean(box)).map(box => box.height);
        expect(mobileControlHeights.length).toBe(mobileCallControls.length);
          expect(Math.max(...mobileControlHeights) - Math.min(...mobileControlHeights)).toBeLessThanOrEqual(2);
          const mobileStopShareBox = await alice.getByRole('button', {name: 'Stop sharing'}).boundingBox();
          if (!mobileStopShareBox) throw new Error('Mobile stop-sharing bounds were not available');
           await expect(screenAudioCheckbox).toBeVisible();
           const mobileAudioCheckboxBox = await alice.locator('.share-audio-toggle').boundingBox();
            if (!mobileAudioCheckboxBox) throw new Error('Mobile system-audio checkbox bounds were not available');
            const mobileQualityBox = await alice.locator('.call-quality-trigger').boundingBox();
            if (!mobileQualityBox) throw new Error('Mobile screen-quality bounds were not available');
            expect(Math.abs(mobileAudioCheckboxBox.y - mobileQualityBox.y)).toBeLessThanOrEqual(4);
           expect(mobileAudioCheckboxBox.x + mobileAudioCheckboxBox.width).toBeLessThanOrEqual(mobilePanelBox.x + mobilePanelBox.width + 1);
          const mobileFirstContent = alice.locator('.call-panel-full .call-card-content .call-screen-stage');
          await expect(mobileFirstContent).toBeVisible();
          await mobileContent.evaluate(element => { (element as HTMLElement).scrollTop = 0; });
          const mobileTopState = await mobileContent.evaluate(element => {
            const content = element as HTMLElement;
            const first = content.querySelector<HTMLElement>('.call-screen-stage')?.getBoundingClientRect();
            const bounds = content.getBoundingClientRect();
            return {
              scrollTop: content.scrollTop,
              firstVisible: !!first && first.top >= bounds.top - 1 && first.bottom <= bounds.bottom + 1,
              scrollWidth: content.scrollWidth,
              clientWidth: content.clientWidth,
              actionsTop: content.closest('.call-card')?.querySelector<HTMLElement>('.call-actions')?.getBoundingClientRect().top,
            };
          });
          expect(mobileTopState.scrollTop).toBeLessThanOrEqual(1);
          expect(mobileTopState.firstVisible).toBeTruthy();
          expect(mobileTopState.scrollWidth).toBeLessThanOrEqual(mobileTopState.clientWidth + 1);
          await expect(alice.getByRole('button', {name: 'Expand shared screen'})).toBeVisible();
          await alice.screenshot({path: testInfo.outputPath('call-active-mobile-light-top.png'), fullPage: false});
         const mobileStickyGeometry = await alice.locator('.call-panel-full .call-card-content').evaluate(element => {
            const content = element as HTMLElement;
            const profile = document.querySelector<HTMLElement>('.video-toolbar');
            const devices = document.querySelector<HTMLElement>('.call-panel-full .call-devices');
            const screenTools = document.querySelector<HTMLElement>('.call-panel-full .call-screen-tools');
            const contentBox = content.getBoundingClientRect();
            const profileAtTop = profile?.getBoundingClientRect();
            content.scrollTop = content.scrollHeight;
            const profileAtEnd = profile?.getBoundingClientRect();
            const devicesAtEnd = devices?.getBoundingClientRect();
            const screenToolsAtEnd = screenTools?.getBoundingClientRect();
           return {scrollTop: content.scrollTop, scrollHeight: content.scrollHeight, clientHeight: content.clientHeight, scrollWidth: content.scrollWidth, clientWidth: content.clientWidth, contentTop: contentBox.top, contentBottom: contentBox.bottom, profileAtTop, profileAtEnd, devicesAtEnd, screenToolsAtEnd};
         });
           expect(mobileStickyGeometry.scrollTop + mobileStickyGeometry.clientHeight).toBeGreaterThanOrEqual(mobileStickyGeometry.scrollHeight - 1);
           expect(mobileStickyGeometry.scrollWidth).toBeLessThanOrEqual(mobileStickyGeometry.clientWidth + 1);
          expect(Math.abs((mobileStickyGeometry.profileAtTop?.top || 0) - (mobileStickyGeometry.profileAtEnd?.top || 0))).toBeLessThanOrEqual(1);
          expect(mobileStickyGeometry.profileAtEnd?.bottom).toBeLessThanOrEqual(mobileStickyGeometry.contentTop + 1);
           expect(mobileStickyGeometry.devicesAtEnd?.bottom).toBeLessThanOrEqual(mobileStickyGeometry.contentBottom + 1);
            const mobileActionBox = await alice.locator('.call-panel-full .call-actions').boundingBox();
             const mobileFinalControlBoxes = await Promise.all(mobileCallControls.slice(0, 3).map(control => control.boundingBox()));
             const mobileAudioEndBox = await alice.locator('.share-audio-toggle').boundingBox();
             const mobileQualityEndBox = await alice.locator('.call-quality-trigger').boundingBox();
            const mobileShareActionBox = await alice.getByRole('button', {name: 'Stop sharing'}).boundingBox();
            const mobileMuteActionBox = await alice.getByRole('button', {name: 'Mute microphone'}).boundingBox();
            if (!mobileShareActionBox || !mobileMuteActionBox || !mobileActionBox || !mobileAudioEndBox || !mobileQualityEndBox) throw new Error('Mobile sticky call actions or end-of-content controls were not visible');
            expect(Math.abs(mobileActionBox.y - (mobileTopState.actionsTop ?? mobileActionBox.y))).toBeLessThanOrEqual(1);
            expect(mobileActionBox.y + mobileActionBox.height).toBeLessThanOrEqual(844);
           expect(mobileMuteActionBox.y).toBeGreaterThanOrEqual(mobileActionBox.y - 1);
           expect(mobileShareActionBox.y).toBeGreaterThanOrEqual(mobileActionBox.y - 1);
           expect(mobileMuteActionBox.y + mobileMuteActionBox.height).toBeLessThanOrEqual(mobileActionBox.y + mobileActionBox.height + 1);
            expect(mobileShareActionBox.y + mobileShareActionBox.height).toBeLessThanOrEqual(mobileActionBox.y + mobileActionBox.height + 1);
            expect(mobileShareActionBox.y + mobileShareActionBox.height).toBeLessThanOrEqual(844);
            expect(mobileFinalControlBoxes.length).toBe(3);
             for (const [index, controlBox] of mobileFinalControlBoxes.entries()) {
               if (!controlBox) throw new Error(`Mobile device control ${index} bounds missing at end of call-content scroll`);
               expect(controlBox.y).toBeGreaterThanOrEqual(mobileStickyGeometry.contentTop - 1);
               expect(controlBox.y + controlBox.height).toBeLessThanOrEqual(mobileActionBox.y - 1);
             }
             for (const [name, controlBox] of [['share audio', mobileAudioEndBox], ['screen quality', mobileQualityEndBox]] as const) {
               expect(controlBox.y, `Mobile ${name} control escaped the call content at scroll end`).toBeGreaterThanOrEqual(mobileStickyGeometry.contentTop - 1);
               expect(controlBox.y + controlBox.height, `Mobile ${name} control overlaps sticky actions`).toBeLessThanOrEqual(mobileActionBox.y - 1);
               expect(controlBox.y + controlBox.height, `Mobile ${name} control is clipped by the content surface`).toBeLessThanOrEqual(mobileStickyGeometry.contentBottom + 1);
             }
           await alice.screenshot({path: testInfo.outputPath('call-active-mobile-light-end.png'), fullPage: false});
          await alice.screenshot({path: testInfo.outputPath('call-active-mobile-light.png'), fullPage: false});
       await alice.getByRole('button', {name: 'Expand shared screen'}).click();
       await expect(alice.getByRole('button', {name: 'Exit fullscreen'})).toBeVisible();
       await alice.screenshot({path: testInfo.outputPath('call-screen-share-fullscreen-mobile-light.png'), fullPage: false});
       await alice.getByRole('button', {name: 'Exit fullscreen'}).click();
       await alice.setViewportSize(desktop.viewport);
     await alice.getByRole('button', {name: 'Mute microphone'}).click();
     await expect(alice.getByRole('button', {name: 'Unmute microphone'})).toBeVisible();
    await alice.getByRole('button', {name: 'End call'}).click();
    await expect(alice.locator('.person-option').filter({hasText: 'Bob'}).locator('.unread-count')).not.toBeVisible();
    await expect(bob.getByRole('status', {name: 'Call status', exact: true}).getByText('Call ended.', {exact: true})).toBeVisible();
      await expect(bob.locator('.call-diagnostics')).not.toBeAttached();
   await bob.locator('.person-option').filter({hasText: 'Alice'}).click();

   await visitProfileRoute(bob);
  await expect(bob.getByRole('heading', {name: 'Profile'})).toBeVisible();
  await expect(alice.getByRole('heading', {name: 'Bob'})).toBeVisible();
  await expect(alice.getByText('Offline', {exact: true})).toBeVisible();
  const startOfflineCall = alice.getByRole('button', {name: 'Start audio call'});
  await expect(startOfflineCall).toBeEnabled();
  await startOfflineCall.click();
  await expect(alice.getByText('Ringing...', {exact: true})).toBeVisible({timeout: 10_000});
  await expect(alice.locator('app-direct-call-surface')).toBeVisible();
  await expect(alice.getByRole('button', {name: 'Cancel', exact: true})).toBeVisible();
  await alice.screenshot({path: testInfo.outputPath('direct-call-recipient-offline-ringing.png'), fullPage: false});
  // Offline direct calls are allowed to ring (including the separate push
  // recovery flow); cancel here so the long messaging scenario owns no call.
  await alice.getByRole('button', {name: 'Cancel', exact: true}).click();
  await expect(alice.getByRole('status', {name: 'Call status', exact: true}).getByText('Call cancelled.', {exact: true})).toBeVisible();
  await expect(alice.locator('app-direct-call-surface')).toHaveCount(0);
  await bob.getByRole('link', {name: 'Back to chats'}).click();
  await expect(bob.getByRole('heading', {name: 'Chats'})).toBeVisible();
  const restoredSearch = bob.getByRole('textbox', {name: 'Search chats and people', exact: true});
  await expect(restoredSearch).toBeVisible();
  await expect(restoredSearch).toHaveValue('');
  await restoredSearch.fill(aliceEmail);
  await expect(restoredSearch).toHaveValue(aliceEmail);
  const restoredBobSearchResult = bob.locator('.search-result').filter({hasText: aliceEmail});
  await expect(restoredBobSearchResult).toBeVisible();
  await restoredBobSearchResult.click();
  await expect(bob.getByPlaceholder('Write a message…')).toBeEnabled({timeout: 10_000});

   const messages = [`hello-${Date.now()}`, `follow-up-${Date.now()}`];
  const started = Date.now();
  await alice.getByPlaceholder('Write a message…').fill(messages[0]);
  await expect(alice.getByRole('button', { name: 'Send message' })).toBeEnabled();
  await alice.getByPlaceholder('Write a message…').press('Enter');
   await expect(alice.getByText(messages[0])).toBeVisible({ timeout: 5_000 });
   await expect(bob.getByText(messages[0])).toBeVisible({ timeout: 5_000 });
  const sentBubble = (text: string) => alice.locator('article.message-own').filter({has: alice.getByText(text, {exact: true})});
  await expect(sentBubble(messages[0]).locator('time')).toContainText('Today');
  await expect(sentBubble(messages[0]).getByRole('img', {name: 'Read by peer'})).toBeVisible();

  await alice.getByPlaceholder('Write a message…').fill(messages[1]);
  await expect(alice.getByRole('button', { name: 'Send message' })).toBeEnabled();
  await alice.getByRole('button', { name: 'Send message' }).click();
  await expect(alice.getByText(messages[1])).toBeVisible({ timeout: 5_000 });
  await expect(bob.getByText(messages[1])).toBeVisible({ timeout: 5_000 });
  await expect(sentBubble(messages[1]).getByRole('img', {name: 'Read by peer'})).toBeVisible();
  await expect(sentBubble(messages[0]).getByRole('img', {name: 'Read by peer'})).toBeVisible();

  const reply = `reply-${Date.now()}`;
  await alice.setViewportSize({ width: 390, height: 844 });
  await alice.getByRole('button', { name: 'Back to chats' }).click();
  await alice.setViewportSize(desktop.viewport);
  await bob.getByPlaceholder('Write a message…').fill(reply);
  await bob.getByRole('button', { name: 'Send message' }).click();
  const aliceConversationAfterReply = alice.locator('.person-option').filter({ hasText: 'Bob' });
  await expect(aliceConversationAfterReply.locator('.unread-count')).toHaveText('1', { timeout: 5_000 });

  await reloadSession(alice);
  const restoredAliceConversation = alice.locator('.person-option').filter({ hasText: 'Bob' });
  await expect(restoredAliceConversation.locator('.unread-count')).toHaveText('1');
  await restoredAliceConversation.click();
  await expect(alice.getByRole('heading', { name: 'Bob' })).toBeVisible();
  await expect(alice.getByText(messages[0])).toBeVisible();
  await expect(alice.getByText(reply)).toBeVisible();
  await expect(alice.locator('.unread-count')).not.toBeVisible();
  await expect(alice.getByText(messages[0]).locator('xpath=ancestor::article')).toHaveClass(/message-own/);
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(alice, theme);
    for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
      await alice.setViewportSize(viewport);
      const sentMessage = alice.getByText(messages[0]).locator('xpath=ancestor::article');
      const senderContrast = await measureRenderedTextContrast(sentMessage.locator('.message-sender'));
      const timeContrast = await measureRenderedTextContrast(sentMessage.locator('time'));
      expect(senderContrast.ratio, `${theme}/${viewport.width} own-message sender contrast: ${JSON.stringify(senderContrast)}`).toBeGreaterThanOrEqual(4.5);
      expect(timeContrast.ratio, `${theme}/${viewport.width} own-message timestamp contrast: ${JSON.stringify(timeContrast)}`).toBeGreaterThanOrEqual(4.5);
      const readMarker = sentMessage.locator('.message-read');
      if (await readMarker.count()) {
        const readContrast = await measureRenderedTextContrast(readMarker);
        expect(readContrast.ratio, `${theme}/${viewport.width} own-message peer-read marker contrast: ${JSON.stringify(readContrast)}`).toBeGreaterThanOrEqual(4.5);
      }
      await alice.screenshot({path: testInfo.outputPath(`direct-own-message-metadata-${theme}-${viewport.width}.png`), fullPage: false});
    }
  }
  await expect(alice.getByText(reply).locator('xpath=ancestor::article')).not.toHaveClass(/message-own/);
  const shortMessageBox = await alice.getByText(messages[0]).locator('xpath=ancestor::article').boundingBox();
  expect(shortMessageBox?.width).toBeGreaterThanOrEqual(180);
  expect(shortMessageBox?.height).toBeGreaterThanOrEqual(64);
  expect(Date.now() - started).toBeLessThan(5_000);
  // This constraint is the desktop message-bubble contract; mobile intentionally
  // lets bubbles grow naturally so the inner scroll region is not unusable.
  await alice.setViewportSize(desktop.viewport);
  const longMessage = `long-message-${'x'.repeat(4_000)}`;
  await alice.getByPlaceholder('Write a message…').fill(longMessage);
  await alice.getByRole('button', { name: 'Send message' }).click();
  const longMessageBubble = alice.locator('.message-bubble').filter({hasText: 'long-message-'});
  await expect(longMessageBubble).toBeVisible({timeout: 5_000});
  const longMessageBox = await longMessageBubble.boundingBox();
  expect(longMessageBox?.width).toBeLessThanOrEqual(680);
  expect(longMessageBox?.height).toBeLessThanOrEqual(240);
  const messageColumn = await alice.locator('.message-list').boundingBox();
  expect(messageColumn?.width).toBeLessThanOrEqual(980);

  } finally {
    await Promise.allSettled([aliceContext.close(), bobContext.close(), charlieContext.close()]);
  }
});

test('message push click selects an authorized conversation and highlights the target message', async ({browser}, testInfo) => {
  test.setTimeout(120_000);
  const senderEmail = uniqueEmail('push-message-sender');
  const recipientEmail = uniqueEmail('push-message-recipient');
  const senderContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const recipientContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const sender = await senderContext.newPage();
  const recipient = await recipientContext.newPage();

  try {
    await register(sender, senderEmail, 'Push Sender');
    await register(recipient, recipientEmail, 'Push Recipient');
    const token = await authenticatedToken(recipientContext, recipientEmail, 'push-message-recipient');
    const headers = {Authorization: `${token.token_type} ${token.access_token}`};
    const senderID = await userID(recipientContext, token, senderEmail);
    const created = await recipientContext.request.post(`${chatBase}/api/chat/conversations`, {headers, data: {other_user_id: senderID}});
    expect(created.status()).toBe(201);
    const conversation = await created.json() as {id: string};
    const targetBody = `Push target ${Date.now()}`;
    const sent = await recipientContext.request.post(`${chatBase}/api/chat/v2/conversations/${conversation.id}/messages`, {
      headers,
      data: {client_message_id: crypto.randomUUID(), body: targetBody, content_type: 'text'},
    });
    expect(sent.status()).toBe(201);
    const target = await sent.json() as {id: string};
    const recipientConversations = await recipientContext.request.get(`${chatBase}/api/chat/conversations`, {headers});
    expect(recipientConversations.status()).toBe(200);
    expect((await recipientConversations.json() as Array<{id: string; other_user_id?: string; other_display_name?: string}>)).toContainEqual(expect.objectContaining({id: conversation.id, other_user_id: senderID, other_display_name: 'Push Sender'}));

    await reloadSession(recipient); // Memory-only access token is cleared; the HttpOnly refresh cookie survives.
    await expect(recipient).toHaveURL(/\/home$/);
    const malformedClients = await dispatchServiceWorkerNotificationClick(recipient, {kind: 'message', conversation_id: conversation.id, message_id: 'not-a-uuid'});
    expect(malformedClients.clients).toBeGreaterThan(0);
    expect(malformedClients.message).toEqual({type: 'NOTIFICATION_CLICK', data: expect.objectContaining({action: '', notification: {data: {kind: 'message', conversation_id: conversation.id, message_id: 'not-a-uuid'}}})});
    await expect(recipient).toHaveURL(/\/home$/);
    await expect(recipient.locator('.chat-empty')).toBeVisible();
    // Let the Angular worker client initialize against the newly activated fixture.
    await reloadSession(recipient);
    await expect(recipient).toHaveURL(/\/home$/);

    const clients = await dispatchServiceWorkerNotificationClick(recipient, {
      kind: 'message', conversation_id: conversation.id, message_id: target.id,
      onActionClick: {default: {operation: 'focusLastFocusedOrOpen', url: '/home'}},
    });
    expect(clients.clients).toBeGreaterThan(0);
    expect(clients.message).toEqual({type: 'NOTIFICATION_CLICK', data: expect.objectContaining({action: '', notification: {data: expect.objectContaining({kind: 'message', conversation_id: conversation.id, message_id: target.id})}})});
    const selected = recipient.locator('.person-option.selected');
    await expect(selected).toContainText('Push Sender', {timeout: 10_000});
    const targetArticle = recipient.locator(`#message-${target.id}`);
    await expect(targetArticle).toContainText(targetBody, {timeout: 10_000});
    await expect(targetArticle).toHaveClass(/message-highlight/);
    await expect(targetArticle).toBeInViewport();
    const geometry = await targetArticle.evaluate(element => {
      const box = element.getBoundingClientRect();
      return {documentWidth: document.documentElement.scrollWidth, viewportWidth: document.documentElement.clientWidth, left: box.left, right: box.right, highlight: getComputedStyle(element).outlineStyle};
    });
    expect(geometry.documentWidth).toBeLessThanOrEqual(geometry.viewportWidth + 1);
    expect(geometry.left).toBeGreaterThanOrEqual(0);
    expect(geometry.right).toBeLessThanOrEqual(geometry.viewportWidth + 1);
    expect(geometry.highlight).not.toBe('none');
    await recipient.screenshot({path: testInfo.outputPath('push-message-authorized-target-highlighted.png'), fullPage: false});

    // A failed refresh must not dispatch the click intent or navigate to its conversation.
    await recipient.route('**/api/auth/v3/refresh', route => route.fulfill({status: 503, contentType: 'application/json', body: '{"error":"refresh unavailable"}'}));
    const failedRefresh = recipient.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/v3/refresh' && response.request().method() === 'POST');
    await recipient.reload();
    expect((await failedRefresh).status()).toBe(503);
    await expect(recipient).toHaveURL(/\/login$/);
    // The failed response doesn't prove the rotation didn't commit. Keep
    // confirmation available without offering a second, independent sign-in.
    await expect(recipient.getByRole('button', {name: 'Check sign-in'})).toBeVisible();
    await expect(recipient.getByLabel('Email address')).toHaveCount(0);
    await expect(recipient.getByRole('button', {name: /recover sign-in capacity|retry session/i})).toHaveCount(0);
    const failedRefreshURL = recipient.url();
    const failedRefreshClients = await dispatchServiceWorkerNotificationClick(recipient, {kind: 'message', conversation_id: conversation.id, message_id: target.id});
    expect(failedRefreshClients.clients).toBeGreaterThan(0);
    await expect(recipient).toHaveURL(failedRefreshURL);
    await expect(recipient.locator('.chat-panel')).toHaveCount(0);
  } finally {
    await Promise.allSettled([senderContext.close(), recipientContext.close()]);
  }
});

test('archived direct-message push click opens Archived without unarchiving', async ({browser}, testInfo) => {
  test.setTimeout(120_000);
  const recipientEmail = uniqueEmail('push-archived-recipient');
  const peerEmail = uniqueEmail('push-archived-peer');
  const context = await browser.newContext({viewport: {width: 1440, height: 900}});
  const page = await context.newPage();
  const peerContext = await browser.newContext();
  const peerPage = await peerContext.newPage();
  try {
    await register(page, recipientEmail, 'Archived Push Peer');
    await register(peerPage, peerEmail, 'Archived Push Sender');
    const token = await authenticatedToken(context, recipientEmail, 'push-archived-recipient');
    const headers = {Authorization: `${token.token_type} ${token.access_token}`};
    const peerID = await userID(context, token, peerEmail);
    const created = await context.request.post(`${chatBase}/api/chat/conversations`, {headers, data: {other_user_id: peerID}});
    expect(created.status()).toBe(201);
    const conversation = await created.json() as {id: string};
    const targetBody = `Archived push target ${Date.now()}`;
    const sent = await context.request.post(`${chatBase}/api/chat/v2/conversations/${conversation.id}/messages`, {
      headers, data: {client_message_id: crypto.randomUUID(), body: targetBody, content_type: 'text'},
    });
    expect(sent.status()).toBe(201);
    const target = await sent.json() as {id: string};
    const archived = await context.request.put(`${chatBase}/api/chat/conversations/${conversation.id}/archive`, {headers});
    expect(archived.status()).toBe(204);
    const manualGroup = await context.request.post(`${chatBase}/api/chat/groups`, {
      headers, data: {name: 'Manual selection', member_ids: [peerID]},
    });
    expect(manualGroup.status()).toBe(201);
    const activeList = await context.request.get(`${chatBase}/api/chat/conversations`, {headers});
    expect((await activeList.json() as Array<{id: string}>).some(item => item.id === conversation.id)).toBe(false);

    await reloadSession(page);
    await expect(page).toHaveURL(/\/home$/);
    await reloadSession(page); // Allow Angular's worker client to initialize after refresh restoration.
    await expect(page.locator('.chat-empty')).toBeVisible();
    const archivedURL = '**/api/chat/conversations?archived=true';
    let releaseLookup = () => {};
    const gate = new Promise<void>(resolve => { releaseLookup = resolve; });
    await page.route(archivedURL, async route => {
      await gate;
      await route.continue();
    }, {times: 1});
    const lookup = page.waitForRequest(request => request.method() === 'GET' && request.url().endsWith('/api/chat/conversations?archived=true'));
    const draft = page.locator('textarea[name=message]');
    try {
      await dispatchServiceWorkerNotificationClick(page, {kind: 'message', conversation_id: conversation.id, message_id: target.id});
      await lookup;
      await page.locator('.person-option').filter({hasText: 'Manual selection'}).click();
      await draft.fill('Still editing');
    } finally {
      releaseLookup();
    }
    const response = await (await lookup).response();
    expect(response?.status()).toBe(200);
    await response?.finished();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.locator('.person-option.selected')).toContainText('Manual selection');
    await expect(draft).toHaveValue('Still editing');
    await expect(draft).toBeInViewport({ratio: 1});
    await page.screenshot({path: testInfo.outputPath('push-manual-selection-draft.png')});
    await draft.fill('');
    const click = await dispatchServiceWorkerNotificationClick(page, {kind: 'message', conversation_id: conversation.id, message_id: target.id});
    expect(click.clients).toBeGreaterThan(0);

    const targetArticle = page.locator(`#message-${target.id}`);
    await expect(targetArticle).toContainText(targetBody, {timeout: 10_000});
    await expect(targetArticle).toHaveClass(/message-highlight/);
    await expect(page.locator('.rail-heading h1')).toHaveText('Archived');
    await expect(page.locator('.person-option.selected')).toContainText('Archived Push Sender');

    for (const theme of ['light', 'dark'] as const) {
      await setTheme(page, theme);
      for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
        await page.setViewportSize(viewport);
        await expect(targetArticle).toBeInViewport();
        const geometry = await page.evaluate(() => {
          const article = document.querySelector<HTMLElement>('.message-highlight');
          const box = article?.getBoundingClientRect();
          return {scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
            left: box?.left ?? -1, right: box?.right ?? Infinity, outline: article ? getComputedStyle(article).outlineStyle : 'none'};
        });
        expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
        expect(geometry.left).toBeGreaterThanOrEqual(0);
        expect(geometry.right).toBeLessThanOrEqual(viewport.width + 1);
        expect(geometry.outline).not.toBe('none');
        await page.screenshot({path: testInfo.outputPath(`push-archived-direct-${theme}-${viewport.width}.png`), fullPage: false});
      }
    }

    const stillArchived = await context.request.get(`${chatBase}/api/chat/conversations?archived=true`, {headers});
    expect(stillArchived.status()).toBe(200);
    expect((await stillArchived.json() as Array<{id: string}>).some(item => item.id === conversation.id)).toBe(true);
    await reloadSession(page);
    await page.getByRole('button', {name: 'Archived'}).click();
    await expect(page.locator('.person-option')).toContainText('Archived Push Sender');
    const reloadArchived = await context.request.get(`${chatBase}/api/chat/conversations?archived=true`, {headers});
    expect((await reloadArchived.json() as Array<{id: string}>).some(item => item.id === conversation.id)).toBe(true);
    const reloadActive = await context.request.get(`${chatBase}/api/chat/conversations`, {headers});
    expect((await reloadActive.json() as Array<{id: string}>).some(item => item.id === conversation.id)).toBe(false);
  } finally {
    await Promise.allSettled([context.close(), peerContext.close()]);
  }
});

test('direct-call push click restores an offline recipient to ringing without answering', async ({browser}, testInfo) => {
  test.setTimeout(105_000);
  const callerEmail = uniqueEmail('push-direct-caller');
  const recipientEmail = uniqueEmail('push-direct-recipient');
  const callerContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const recipientContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const caller = await callerContext.newPage();
  let recipient = await recipientContext.newPage();
  const callIDPromise = new Promise<string>(resolve => {
    caller.on('websocket', socket => socket.on('framereceived', frame => {
      if (typeof frame.payload !== 'string') return;
      try {
        const event: unknown = JSON.parse(frame.payload);
        if (!isRecord(event) || event.type !== 'call.ringing' || !isRecord(event.payload) || typeof event.payload.call_id !== 'string') return;
        resolve(event.payload.call_id);
      } catch { /* Other realtime frames are unrelated to this call ID. */ }
    }));
  });

  const installCommandTypeRecorder = async (page: Page): Promise<void> => {
    await page.addInitScript(() => {
      const commandTypes: string[] = [];
      Object.defineProperty(window, '__directCallPushCommandTypes', {configurable: true, value: commandTypes});
      const originalSend = WebSocket.prototype.send;
      WebSocket.prototype.send = function(data: Parameters<WebSocket['send']>[0]): void {
        if (typeof data === 'string') {
          try {
            const command = JSON.parse(data) as {type?: string};
            if (typeof command.type === 'string') commandTypes.push(command.type);
          } catch { /* Do not record frame content. */ }
        }
        originalSend.call(this, data);
      };
    });
  };

  try {
    await Promise.all([installCommandTypeRecorder(caller), installCommandTypeRecorder(recipient)]);
    await register(caller, callerEmail, 'Push Call Caller');
    await register(recipient, recipientEmail, 'Push Call Recipient');
    await Promise.all([waitForLiveConnection(caller), waitForLiveConnection(recipient)]);

    await caller.getByPlaceholder('Name or email').fill(recipientEmail);
    await caller.locator('.search-result').filter({hasText: recipientEmail}).click();
    await expect(caller.getByRole('button', {name: 'Start audio call'})).toBeEnabled();
    await recipient.getByPlaceholder('Name or email').fill(callerEmail);
    await recipient.locator('.search-result').filter({hasText: callerEmail}).click();
    await expect(recipient.getByPlaceholder('Write a message…')).toBeEnabled();

    const callerToken = await authenticatedToken(callerContext, callerEmail, 'push-direct-caller-api');
    const callerHeaders = {Authorization: `${callerToken.token_type} ${callerToken.access_token}`};
    const recipientID = await userID(callerContext, callerToken, recipientEmail);
    const conversationsResponse = await callerContext.request.get(`${chatBase}/api/chat/conversations`, {headers: callerHeaders});
    expect(conversationsResponse.status()).toBe(200);
    const conversation = (await conversationsResponse.json() as Array<{id: string; other_user_id?: string}>).find(item => item.other_user_id === recipientID);
    expect(conversation, 'The selected caller-recipient direct conversation must exist').toBeDefined();
    if (!conversation) throw new Error('Direct conversation not found after selecting both users');

    // Closing the page drops the recipient's live socket while preserving the
    // same browser context and its restricted HttpOnly refresh cookie.
    const recipientBinding = await recipient.evaluate(() => localStorage.getItem('zwei.auth.v3.session:https://auth.localhost'));
    await recipient.close();
    await caller.getByRole('button', {name: 'Start audio call'}).click();
    await expect(caller.getByText('Ringing...', {exact: true})).toBeVisible({timeout: 10_000});
    const callID = await callIDPromise;

    recipient = await recipientContext.newPage();
    await installCommandTypeRecorder(recipient);
    const recipientSocketTraffic = new Promise<void>(resolve => {
      recipient.on('websocket', socket => socket.on('framesent', () => resolve()));
    });
    await restoreSession(recipient, () => recipient.goto('/home'), 'home', recipientBinding);
    await expect(recipient).toHaveURL(/\/home$/);
    // The selected conversation displays the peer's "Online" presence instead
    // of the generic "Live connection" label; wait for actual socket traffic
    // without inspecting/logging its URL or frame contents.
    await recipientSocketTraffic;
    const click = await dispatchServiceWorkerNotificationClick(recipient, {
      kind: 'direct_call', call_id: callID, conversation_id: conversation.id,
    });
    expect(click.clients).toBeGreaterThan(0);
    expect(click.message).toEqual({type: 'NOTIFICATION_CLICK', data: expect.objectContaining({action: '', notification: {data: {kind: 'direct_call', call_id: callID, conversation_id: conversation.id}}})});

    const selectedConversation = recipient.locator('.person-option.selected');
    await expect(selectedConversation).toContainText('Push Call Caller', {timeout: 10_000});
    const directCallSurface = recipient.getByRole('region', {name: 'Direct audio call', exact: true});
    await expect(directCallSurface).toBeVisible();
    const incomingStatus = directCallSurface.getByRole('status');
    await expect(incomingStatus).toHaveText('Incoming audio call. Choose Accept to answer.');
    await expect(recipient.getByRole('button', {name: 'Accept', exact: true})).toBeVisible();
    await expect(recipient.getByText('Audio call connected.', {exact: true})).toHaveCount(0);
    const commands = await recipient.evaluate(() => (window as Window & {__directCallPushCommandTypes: string[]}).__directCallPushCommandTypes);
    expect(commands).toContain('call.recover');
    expect(commands).not.toContain('call.accept');
    expect(commands).not.toContain('call.signal');
    const activeAudioTracks = await recipient.evaluate(() => Array.from(document.querySelectorAll('audio')).flatMap(audio => audio.srcObject instanceof MediaStream ? audio.srcObject.getAudioTracks() : []).filter(track => track.readyState === 'live').length);
    expect(activeAudioTracks).toBe(0);

    for (const theme of ['light', 'dark'] as const) {
      await setTheme(recipient, theme);
      for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
        await recipient.setViewportSize(viewport);
        await expect(incomingStatus).toHaveText('Incoming audio call. Choose Accept to answer.');
        await expect(recipient.getByRole('button', {name: 'Accept', exact: true})).toBeVisible();
        const geometry = await incomingStatus.evaluate(status => {
          const accept = [...document.querySelectorAll<HTMLElement>('button')].find(button => button.getAttribute('aria-label') === 'Accept' || button.textContent?.trim() === 'Accept');
          const statusBox = status.getBoundingClientRect();
          const acceptBox = accept?.getBoundingClientRect();
          return {width: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, height: document.documentElement.clientHeight, status: {left: statusBox.left, right: statusBox.right, top: statusBox.top, bottom: statusBox.bottom}, accept: acceptBox && {left: acceptBox.left, right: acceptBox.right, top: acceptBox.top, bottom: acceptBox.bottom}};
        });
        expect(geometry.width, `${theme}/${viewport.width}px direct-call push viewport overflow`).toBeLessThanOrEqual(geometry.clientWidth + 1);
        expect(geometry.accept, 'An explicit Accept action must be rendered').toBeDefined();
        expect(geometry.status.left).toBeGreaterThanOrEqual(0);
        expect(geometry.status.right).toBeLessThanOrEqual(geometry.clientWidth + 1);
        expect(geometry.status.top).toBeGreaterThanOrEqual(0);
        expect(geometry.status.bottom).toBeLessThanOrEqual(geometry.height + 1);
        expect(geometry.accept?.left).toBeGreaterThanOrEqual(0);
        expect(geometry.accept?.right).toBeLessThanOrEqual(geometry.clientWidth + 1);
        expect(geometry.status.right).toBeLessThanOrEqual((geometry.accept?.left ?? 0) + 1);
        expect(geometry.accept?.bottom).toBeLessThanOrEqual(geometry.height + 1);
        await recipient.screenshot({path: testInfo.outputPath(`push-direct-call-ringing-${theme}-${viewport.width}.png`), fullPage: false});
      }
    }
  } finally {
    await Promise.allSettled([callerContext.close(), recipientContext.close()]);
  }
});

test('starting a group call after an offline direct call does not join itself', async ({browser}, testInfo) => {
  test.setTimeout(120_000);
  const ownerEmail = uniqueEmail('offline-direct-group-owner');
  const recipientEmail = uniqueEmail('offline-direct-group-recipient');
  const ownerContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const recipientContext = await browser.newContext();
  const owner = await ownerContext.newPage();
  const recipient = await recipientContext.newPage();
  try {
    await installDeterministicGroupMedia(owner, '#b84a3a');
    await owner.addInitScript(() => {
      const commands: string[] = [];
      Object.defineProperty(window, '__groupCommands', {value: commands});
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function(data: Parameters<WebSocket['send']>[0]): void {
        if (typeof data === 'string') {
          try {
            const command = JSON.parse(data) as {type?: string};
            if (command.type?.startsWith('group.call.')) commands.push(command.type);
          } catch { /* Do not record frame contents. */ }
        }
        send.call(this, data);
      };
    });
    await register(owner, ownerEmail, 'Group Owner');
    await register(recipient, recipientEmail, 'Offline Recipient');
    await Promise.all([waitForLiveConnection(owner), waitForLiveConnection(recipient)]);
    const token = await authenticatedToken(ownerContext, ownerEmail, 'offline-direct-group');
    const memberID = await userID(ownerContext, token, recipientEmail);
    const created = await ownerContext.request.post(`${chatBase}/api/chat/groups`, {
      headers: {Authorization: `${token.token_type} ${token.access_token}`},
      data: {name: 'Offline call group', member_ids: [memberID]},
    });
    expect(created.status()).toBe(201);
    await reloadSession(owner);
    await waitForLiveConnection(owner);
    await owner.getByPlaceholder('Name or email').fill(recipientEmail);
    await owner.locator('.search-result').filter({hasText: recipientEmail}).click();
    await recipient.close();
    await expect(owner.getByText('Offline', {exact: true})).toBeVisible({timeout: 10_000});
    await owner.getByRole('button', {name: 'Start audio call'}).click();
    await expect(owner.getByText('Ringing...', {exact: true})).toBeVisible({timeout: 10_000});
    await owner.getByRole('button', {name: 'Cancel', exact: true}).click();
    await expect(owner.getByRole('status', {name: 'Call status', exact: true}).getByText('Call cancelled.', {exact: true})).toBeVisible();
    await owner.locator('.person-option').filter({hasText: 'Offline call group'}).click();
    await owner.getByRole('button', {name: 'Join or start group audio call'}).click();
    await expect(owner.locator('.group-call-panel')).toContainText('1 participant', {timeout: 10_000});
    const commands = await owner.evaluate(() => (window as Window & {__groupCommands: string[]}).__groupCommands);
    expect(commands).toContain('group.call.start');
    expect(commands).not.toContain('group.call.join');
    await owner.screenshot({path: testInfo.outputPath('offline-direct-then-group-start.png'), fullPage: false});
  } finally {
    await Promise.allSettled([ownerContext.close(), recipientContext.close()]);
  }
});

test('group-call push click discovers an authorized room without joining', async ({browser}, testInfo) => {
  test.setTimeout(120_000);
  const ownerEmail = uniqueEmail('push-group-owner');
  const recipientEmail = uniqueEmail('push-group-recipient');
  const ownerContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const recipientContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const owner = await ownerContext.newPage();
  const recipient = await recipientContext.newPage();
  try {
    await register(owner, ownerEmail, 'Push Group Owner');
    await register(recipient, recipientEmail, 'Push Group Recipient');
    const ownerToken = await authenticatedToken(ownerContext, ownerEmail, 'push-group-owner');
    const memberID = await userID(ownerContext, ownerToken, recipientEmail);
    const created = await ownerContext.request.post(`${chatBase}/api/chat/groups`, {
      headers: {Authorization: `${ownerToken.token_type} ${ownerToken.access_token}`},
      data: {name: 'Push call group', member_ids: [memberID]},
    });
    expect(created.status()).toBe(201);
    const group = await created.json() as {id: string};
    await reloadSession(owner);
    await waitForLiveConnection(owner);
    const ownerGroup = owner.locator('.person-option').filter({hasText: 'Push call group'});
    await expect(ownerGroup).toBeVisible();
    await ownerGroup.click();
    await owner.getByRole('button', {name: 'Join or start group audio call'}).click();
    await expect(owner.locator('.group-call-panel')).toContainText('1 participant', {timeout: 10_000});

    await recipient.addInitScript(() => {
      const commands: string[] = [];
      Object.defineProperty(window, '__pushGroupCallCommands', {configurable: true, value: commands});
      const originalSend = WebSocket.prototype.send;
      WebSocket.prototype.send = function(data: Parameters<WebSocket['send']>[0]): void {
        if (typeof data === 'string') {
          try {
            const event = JSON.parse(data) as {type?: string};
            if (event.type?.startsWith('group.call.')) commands.push(event.type);
          } catch { /* Preserve non-JSON application frames. */ }
        }
        originalSend.call(this, data);
      };
    });
    await reloadSession(recipient); // Restore through the HttpOnly cookie before handling the notification.
    await expect(recipient).toHaveURL(/\/home$/);
    const clients = await dispatchServiceWorkerNotificationClick(recipient, {kind: 'group_call', conversation_id: group.id});
    expect(clients.clients).toBeGreaterThan(0);
    const selectedGroup = recipient.locator('.person-option.selected');
    const availabilityNotice = recipient.getByRole('status').filter({hasText: 'A group call is available. Join from the selected conversation if you choose.'});
    const groupCallCommands = await recipient.evaluate(() => (window as Window & {__pushGroupCallCommands: string[]}).__pushGroupCallCommands);
    expect(groupCallCommands).toContain('group.call.discover');
    expect(groupCallCommands).not.toContain('group.call.sync');
    expect(groupCallCommands).not.toContain('group.call.join');
    expect(groupCallCommands).not.toContain('group.call.accept');
    await expect(recipient.locator('.group-call-panel')).toHaveCount(0);
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(recipient, theme);
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 768}, {width: 390, height: 844}]) {
        await recipient.setViewportSize(viewport);
        await expect(selectedGroup).toContainText('Push call group');
        await expect(availabilityNotice).toHaveText('A group call is available. Join from the selected conversation if you choose.');
        await expect(availabilityNotice).not.toContainText(/participant|roster/i);
        const joinButton = recipient.getByRole('button', {name: 'Join or start group audio call'});
        await expect(joinButton).toBeVisible();
        const geometry = await recipient.evaluate(() => {
          const notice = document.querySelector('.send-status');
          const button = [...document.querySelectorAll('button')].find(element => element.getAttribute('aria-label') === 'Join or start group audio call');
          if (!notice || !button) return null;
          const noticeBox = notice.getBoundingClientRect();
          const buttonBox = button.getBoundingClientRect();
          return {
            documentWidth: document.documentElement.scrollWidth,
            viewportWidth: document.documentElement.clientWidth,
            notice: {left: noticeBox.left, right: noticeBox.right, top: noticeBox.top, bottom: noticeBox.bottom},
            button: {left: buttonBox.left, right: buttonBox.right, top: buttonBox.top, bottom: buttonBox.bottom},
          };
        });
        expect(geometry).not.toBeNull();
        if (!geometry) throw new Error('Expected visible group-call notice and Join action');
        expect(geometry.documentWidth).toBeLessThanOrEqual(geometry.viewportWidth + 1);
        expect(geometry.notice.left).toBeGreaterThanOrEqual(0);
        expect(geometry.notice.right).toBeLessThanOrEqual(viewport.width + 1);
        expect(geometry.notice.top).toBeGreaterThanOrEqual(0);
        expect(geometry.notice.bottom).toBeLessThanOrEqual(viewport.height + 1);
        expect(geometry.button.left).toBeGreaterThanOrEqual(0);
        expect(geometry.button.right).toBeLessThanOrEqual(viewport.width + 1);
        expect(geometry.button.top).toBeGreaterThanOrEqual(0);
        expect(geometry.button.bottom).toBeLessThanOrEqual(viewport.height + 1);
        await recipient.screenshot({path: testInfo.outputPath(`push-group-call-${theme}-${viewport.width}.png`), fullPage: false});
      }
    }
  } finally {
    await Promise.allSettled([ownerContext.close(), recipientContext.close()]);
  }
});

test('Home people search clears results, distinguishes empty and failed states, and ignores superseded responses', async ({browser}, testInfo) => {
  test.setTimeout(120_000);
  const email = uniqueEmail('home-search');
  const context = await browser.newContext({viewport: {width: 1440, height: 900}});
  const page = await context.newPage();
  const validQuery = `valid-${Date.now()}`;
  const pluralQuery = `plural-${Date.now()}`;
  const emptyQuery = `empty-${Date.now()}`;
  const malformedQuery = `malformed-${Date.now()}`;
  const errorQuery = `error-${Date.now()}`;
  const staleQuery = `stale-${Date.now()}`;
  const currentQuery = `current-${Date.now()}`;
  const result = {id: 'search-result-user', display_name: 'Search Result Person', email: 'search-result@example.test'};
  let releaseStaleResponse = (): void => {};
  let staleRequestStarted = (): void => {};
  const staleResponseGate = new Promise<void>(resolve => { releaseStaleResponse = resolve; });
  const staleRequest = new Promise<void>(resolve => { staleRequestStarted = resolve; });

  try {
    await register(page, email, 'Home Search User');
    await waitForLiveConnection(page);
    await page.route('**/api/chat/users/search?*', async route => {
      const query = new URL(route.request().url()).searchParams.get('q');
      if (query === staleQuery) {
        staleRequestStarted();
        await staleResponseGate;
        await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify([{...result, id: 'stale-user', display_name: 'Stale Search Person'}])});
        return;
      }
      if (query === '松林') {
        await route.fulfill({json: [result, {...result, id: 'other', email: 'second@example.test'}]});
      } else if (query === pluralQuery) {
        await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify([result, {...result, id: 'second-search-result-user', display_name: 'Another Search Person', email: 'another-search-result@example.test'}])});
      } else if (query === validQuery || query === currentQuery) {
        await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify([result])});
      } else if (query === emptyQuery) {
        await route.fulfill({status: 200, contentType: 'application/json', body: '[]'});
      } else if (query === malformedQuery) {
        await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify([{id: 42, display_name: 'Malformed', email: 'malformed@example.test'}])});
      } else if (query === errorQuery) {
        await route.fulfill({status: 503, contentType: 'application/json', body: JSON.stringify({error: 'deterministic search failure'})});
      } else {
        await route.fallback();
      }
    });

    const search = page.getByPlaceholder('Name or email');
    const searchStatus = page.locator('.conversation-rail > .group-search-status[role="status"]');
    const resultOptions = page.locator('.search-result');
    await search.fill(validQuery);
    await expect(resultOptions).toHaveCount(1);
    await expect(resultOptions.first()).toHaveAttribute('aria-label', 'Start a conversation with Search Result Person');
    await expect(searchStatus).toHaveRole('status');
    await expect(searchStatus).toHaveText('1 person found.');

    await search.evaluate((input: HTMLInputElement) => {
      input.dispatchEvent(new CompositionEvent('compositionstart', {bubbles: true}));
      input.value = '松';
      input.dispatchEvent(new InputEvent('input', {bubbles: true, isComposing: true}));
    });
    await expect(page.locator('.search-results button')).toHaveCount(0);
    await expect(searchStatus).toHaveCount(0);
    await search.evaluate((input: HTMLInputElement) => {
      input.value = '松林';
      input.dispatchEvent(new CompositionEvent('compositionend', {bubbles: true, data: input.value}));
    });
    await expect(resultOptions).toHaveCount(2);
    for (const email of [result.email, 'second@example.test']) {
      const row = page.locator('.search-person').filter({hasText: email});
      for (const action of ['Start a conversation with', 'Audio call', 'Video call']) {
        await expect(row.getByRole('button', {name: `${action} ${result.display_name}, ${email}`, exact: true})).toBeVisible();
      }
    }
    for (const width of [1440, 320]) {
      await page.setViewportSize({width, height: 844});
      expect(await page.locator('.search-person small').evaluateAll(labels =>
        labels.length === 2 && labels.every(label => label.scrollWidth <= label.clientWidth && label.scrollHeight <= label.clientHeight)
        && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({path: testInfo.outputPath(`people-duplicate-names-${width}.png`)});
    }
    await page.setViewportSize({width: 1440, height: 900});

    await search.fill(pluralQuery);
    await expect(resultOptions).toHaveCount(2);
    await expect(searchStatus).toHaveText('2 people found.');

    await search.fill(emptyQuery);
    await expect(resultOptions).toHaveCount(0);
    await expect(searchStatus).toHaveRole('status');
    await expect(searchStatus).toHaveText('No people found. Try another name or email.');
    await expect(page.locator('.conversation-rail [role="alert"]')).toHaveCount(0);

    await search.fill(malformedQuery);
    await expect(resultOptions).toHaveCount(0);
    const malformedAlert = page.locator('.conversation-rail app-notice .app-notice');
    await expect(malformedAlert).toContainText('Could not search for people. Try again.');
    await expect(searchStatus).toHaveCount(0);

    await search.fill(errorQuery);
    await expect(resultOptions).toHaveCount(0);
    await expect(malformedAlert).toContainText('Could not search for people. Try again.');
    await expect(searchStatus).toHaveCount(0);

    // The stale request is deliberately held while a newer query completes. Releasing it
    // afterward proves that an obsolete completion cannot overwrite the current options.
    await search.fill(staleQuery);
    await staleRequest;
    await expect(resultOptions).toHaveCount(0);
    await search.fill(currentQuery);
    await expect(resultOptions).toHaveCount(1);
    await expect(resultOptions.first()).toContainText('Search Result Person');
    releaseStaleResponse();
    await expect(resultOptions).toHaveCount(1);
    await expect(resultOptions.first()).toContainText('Search Result Person');
    await expect(resultOptions).not.toContainText('Stale Search Person');

    // Capture the two distinct terminal states across the representative desktop/mobile
    // and light/dark matrix, using the same account and deterministic route responses.
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(page, theme);
      for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
        await page.setViewportSize(viewport);
        await search.fill(emptyQuery);
        await expect(resultOptions).toHaveCount(0);
        await expect(searchStatus).toHaveRole('status');
        await expect(searchStatus).toHaveText('No people found. Try another name or email.');
        await page.screenshot({path: testInfo.outputPath(`home-people-search-empty-${theme}-${viewport.width}.png`), fullPage: false});

        await search.fill(errorQuery);
        await expect(resultOptions).toHaveCount(0);
        await expect(malformedAlert).toContainText('Could not search for people. Try again.');
        await page.screenshot({path: testInfo.outputPath(`home-people-search-error-${theme}-${viewport.width}.png`), fullPage: false});
      }
    }
  } finally {
    releaseStaleResponse();
    await context.close();
  }
});

test('plays a background message sound without duplicating the visible message or creating a page notification', async ({browser}) => {
  const aliceEmail = uniqueEmail('notifications-alice');
  const bobEmail = uniqueEmail('notifications-bob');
  const aliceContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const bobContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const alice = await aliceContext.newPage();
  const bob = await bobContext.newPage();
  await installNotificationStubs(bob);

  try {
     await register(alice, aliceEmail, 'Alice');
     await register(bob, bobEmail, 'Bob');
     await Promise.all([waitForLiveConnection(alice), waitForLiveConnection(bob)]);

     await alice.getByPlaceholder('Name or email').fill(bobEmail);
     const aliceSearchResult = alice.locator('.search-result').filter({hasText: bobEmail});
     await expect(aliceSearchResult).toBeVisible();
      await aliceSearchResult.click();
      await expect(alice.getByPlaceholder('Write a message…')).toBeEnabled({timeout: 10_000});
      await expect(alice.getByText('No messages yet.', {exact: true})).toBeVisible();

     await bob.getByPlaceholder('Name or email').fill(aliceEmail);
     const bobSearchResult = bob.locator('.search-result').filter({hasText: aliceEmail});
     await expect(bobSearchResult).toBeVisible();
     await bobSearchResult.click();
    const bobConversation = bob.locator('.person-option').filter({hasText: 'Alice'});
    await expect(bobConversation).toBeVisible();
     await bobConversation.click();
     await expect(bob.getByPlaceholder('Write a message…')).toBeEnabled();
     await expect(bob.getByText('No messages yet.', {exact: true})).toBeVisible();

    await showAccount(bob);
    await bob.getByRole('button', {name: 'Alerts', exact: true}).click();
    const notificationMode = bob.getByRole('radio', {name: /Notifications and sounds/});
    await notificationMode.click();
    await expect(notificationMode).toHaveAttribute('aria-checked', 'true');
    expect(await bob.evaluate(() => (window as Window & {__zweiAudioState: {tones: number; unlocks: number}}).__zweiAudioState.unlocks)).toBe(1);
    await bob.getByRole('navigation', {name: 'Workspace'}).getByRole('button', {name: 'Chats'}).click();

    await bob.evaluate(() => Object.defineProperty(document, 'hasFocus', {configurable: true, value: () => true}));
    const visibleMessage = `visible-${Date.now()}`;
    await alice.getByPlaceholder('Write a message…').fill(visibleMessage);
    await alice.getByPlaceholder('Write a message…').press('Enter');
    await expect(bob.getByText(visibleMessage)).toBeVisible({timeout: 10_000});
    expect(await bob.evaluate(() => (window as Window & {__zweiNotificationRecords: BrowserNotificationRecord[]}).__zweiNotificationRecords)).toEqual([]);

    await bob.evaluate(() => Object.defineProperty(document, 'hasFocus', {configurable: true, value: () => false}));
    const backgroundMessage = `background-${Date.now()}`;
    await alice.getByPlaceholder('Write a message…').fill(backgroundMessage);
    await alice.getByPlaceholder('Write a message…').press('Enter');
    await expect(bob.getByText(backgroundMessage)).toBeVisible({timeout: 10_000});
    expect(await bob.evaluate(() => (window as Window & {__zweiNotificationRecords: BrowserNotificationRecord[]}).__zweiNotificationRecords)).toEqual([]);
    await expect.poll(async () => bob.evaluate(() => (window as Window & {__zweiAudioState: {tones: number; unlocks: number}}).__zweiAudioState.tones)).toBeGreaterThan(0);
  } finally {
    await aliceContext.close();
    await bobContext.close();
  }
});

test('contextual message actions preserve selection, edge navigation and swipe reply drafts', async ({browser}, testInfo) => {
  const author = await browser.newPage();
  const peer = await browser.newPage({hasTouch: true, viewport: {width: 390, height: 844}});
  const email = uniqueEmail('actions-author');
  const other = uniqueEmail('actions-peer');
  try {
    await register(author, email, 'Actions Author');
    await register(peer, other, 'Actions Peer');
    for (const [page, contact] of [[author, other], [peer, email]] as const) {
      await page.getByPlaceholder('Name or email').fill(contact);
      await page.locator('.search-result').filter({hasText: contact}).click();
    }
    const text = 'Selectable text https://example.test/hello';
    const input = author.getByPlaceholder('Write a message…');
    await input.fill(text);
    await input.press('Enter');
    const sent = author.locator('.message-own:not(.message-pending)').filter({hasText: text});
    const received = peer.locator('.message-bubble').filter({hasText: text});
    await expect(received).toBeVisible();
    await peer.getByRole('button', {name: 'Back to chats'}).click();
    const rowActions = peer.getByRole('button', {name: 'Actions for Actions Author'});
    await expect(rowActions).toBeVisible();
    expect(await rowActions.evaluate(button => {
      const action = button.getBoundingClientRect();
      const date = button.closest('.conversation-row')!.querySelector('.conversation-time')!.getBoundingClientRect();
      return date.width > 0 && date.right <= action.left + 2 &&
        Math.abs((action.top + action.bottom - date.top - date.bottom) / 2) <= 3;
    })).toBe(true);
    await peer.getByRole('button', {name: 'Actions Author', exact: true}).click();
    const reply = sent.getByRole('button', {name: 'Reply to message'});
    await author.mouse.move(1, 1);
    await expect(reply).toHaveCSS('opacity', '0');
    await sent.hover();
    await expect(reply).toHaveCSS('opacity', '1');
    await reply.focus();
    await author.mouse.move(1, 1);
    await expect(reply).toHaveCSS('opacity', '1');
    const dialog = (page: Page) => page.getByRole('dialog', {name: 'Message actions'});
    for (const theme of ['light', 'dark'] as const) {
      for (const [page, width, height] of [[author, 2560, 1440], [author, 1440, 900], [author, 1024, 768],
        [peer, 390, 844], [peer, 320, 640], [peer, 844, 390]] as const) {
        await page.setViewportSize({width, height});
        await setTheme(page, theme);
        if (page === author) await sent.locator('p').click({button: 'right', position: {x: 4, y: 6}});
        else {
          const more = received.getByRole('button', {name: 'Message actions'});
          await peer.getByRole('region', {name: 'Message history'}).focus();
          await expect(more).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
          await expect(more).toHaveCSS('font-size', '11px');
          await expect(more).toHaveCSS('height', '44px');
          expect(await more.evaluate(button => {
            const action = button.getBoundingClientRect();
            const time = button.closest('.message-line')!.querySelector('time')!.getBoundingClientRect();
            return action.left >= time.right && Math.abs((action.top + action.bottom - time.top - time.bottom) / 2) <= 2;
          })).toBe(true);
          await more.click();
        }
        const sheet = dialog(page);
        await expect(sheet.getByRole('button', {name: 'Reply', exact: true})).toBeFocused();
        await expect(sheet.getByRole('button', {name: 'Cancel', exact: true})).not.toHaveCSS(
          'background-color', await sheet.getByRole('button', {name: 'Reply', exact: true}).evaluate(node => getComputedStyle(node).backgroundColor)
        );
        const contrast = await measureRenderedTextContrastAtSurface(sheet.getByRole('button', {name: 'Reply', exact: true}));
        expect(contrast.ratio, `${theme}/${width} reply action`).toBeGreaterThanOrEqual(4.5);
        await expect(sheet.getByRole('button', {name: /Edit or delete/})).toHaveCount(page === author ? 1 : 0);
        expect(await sheet.evaluate(panel => {
          const box = panel.getBoundingClientRect();
          const buttons = Array.from(panel.querySelectorAll('button'), node => node.getBoundingClientRect());
          return panel.scrollWidth <= panel.clientWidth && box.left >= 0 && box.right <= innerWidth &&
            box.top >= 0 && box.bottom <= innerHeight && buttons.every((button, index) =>
              button.width >= 44 && button.height >= 44 && button.left >= box.left && button.right <= box.right &&
              button.top >= (buttons[index - 1]?.bottom ?? box.top) && button.bottom <= box.bottom);
        }), `${theme} ${width}`).toBe(true);
        await page.screenshot({path: testInfo.outputPath(`message-actions-${theme}-${width}.png`)});
        await page.keyboard.press('Escape');
        await expect(sheet).toBeHidden();
        if (page === peer) await expect(received.getByRole('button', {name: 'Message actions'})).toBeFocused();
      }
    }
    await peer.setViewportSize({width: 390, height: 844});
    await received.locator('p').click({position: {x: 4, y: 5}});
    await expect(dialog(peer)).toBeVisible();
    await peer.keyboard.press('Escape');
    await expect(dialog(peer)).toBeHidden();
    const draft = peer.getByPlaceholder('Write a message…');
    await draft.fill('Keep this draft');
    const preview = peer.locator('.reply-composer-preview');
    const gesture = (selector: string, x: number, dx: number, dy: number, hold = false) =>
      received.locator(selector).evaluate(async (target, args) => {
        const fire = (type: string, x: number, y: number) => {
          const point = new Touch({identifier: 1, target, clientX: x, clientY: y});
          return target.dispatchEvent(new TouchEvent(type, {bubbles: true, cancelable: true,
            touches: type === 'touchend' ? [] : [point], changedTouches: [point]}));
        };
        const start = fire('touchstart', args.x, 300);
        if (args.hold) await new Promise(resolve => setTimeout(resolve, 700));
        const move = fire('touchmove', args.x + args.dx, 300 + args.dy);
        return fire('touchend', args.x + args.dx, 300 + args.dy) && start && move;
      }, {x, dx, dy, hold});
    expect(await gesture('a', 110, 110, 1)).toBe(true);
    expect(await gesture('p', 110, 100, 110)).toBe(true);
    expect(await gesture('p', 110, 30, 2)).toBe(true);
    await received.locator('p').evaluate(p => window.getSelection()?.selectAllChildren(p));
    expect(await gesture('p', 110, 110, 1)).toBe(true);
    expect(await received.locator('p').evaluate(p => p.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true})))).toBe(true);
    expect(await peer.evaluate(() => window.getSelection()?.toString())).toContain('Selectable text');
    await peer.evaluate(() => window.getSelection()?.removeAllRanges());
    await expect(preview).toHaveCount(0);
    expect(await gesture('.message-heading', 110, 0, 0, true)).toBe(true);
    await expect(dialog(peer)).toBeVisible();
    await peer.mouse.click(2, 2);
    await expect(dialog(peer)).toBeHidden();
    await received.getByRole('button', {name: 'Message actions'}).click();
    await dialog(peer).getByRole('button', {name: 'Reply', exact: true}).press('Enter');
    await expect(preview).toContainText('Selectable text');
    await expect(draft).toHaveValue('Keep this draft');
    await peer.getByRole('button', {name: 'Cancel reply'}).click();
    expect(await gesture('p', 110, 100, 2)).toBe(true);
    await expect(preview).toContainText('Selectable text');
    await expect(draft).toHaveValue('Keep this draft');
    await expect(draft).toBeFocused();
    await peer.getByRole('button', {name: 'Cancel reply'}).click();
    expect(await gesture('p', 30, 100, 0)).toBe(true);
    await expect(peer.locator('.conversation-rail')).toBeVisible();
    await expect(preview).toHaveCount(0);
  } finally {
    await Promise.allSettled([author.close(), peer.close()]);
  }
});

test('replies survive delivery and reload and jump to the original', async ({browser}, testInfo) => {
  // Reply states (composer preview, received quote, jump): light/dark × 2560, 1440, 1024, 390px.
  const aliceEmail = uniqueEmail('reply-alice');
  const bobEmail = uniqueEmail('reply-bob');
  const aliceContext = await browser.newContext();
  const bobContext = await browser.newContext();
  const alice = await aliceContext.newPage();
  const bob = await bobContext.newPage();
  try {
    await register(alice, aliceEmail, 'Alice');
    await register(bob, bobEmail, 'Bob');
    await Promise.all([waitForLiveConnection(alice), waitForLiveConnection(bob)]);
    await alice.getByPlaceholder('Name or email').fill(bobEmail);
    await alice.getByText(bobEmail).click();
    await bob.getByPlaceholder('Name or email').fill(aliceEmail);
    await bob.locator('.search-result').filter({hasText: aliceEmail}).click();
    const original = `original-${Date.now()}-${'long-quote-'.repeat(30)}`;
    const answer = `answer-${Date.now()}`;
    await alice.getByPlaceholder('Write a message…').fill(original);
    await alice.getByRole('button', {name: 'Send message'}).click();
    const source = bob.locator('.message-bubble').filter({hasText: original});
    await source.getByRole('button', {name: 'Reply to message'}).click();
    await expect(bob.locator('.reply-composer-preview')).toContainText(original);
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(bob, theme);
      for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
        await bob.setViewportSize(viewport);
        const preview = bob.locator('.reply-composer-preview');
        const composer = bob.locator('.composer');
        const previewBox = await preview.boundingBox();
        const composerBox = await composer.boundingBox();
        expect(previewBox && composerBox).toBeTruthy();
        expect(Math.abs(previewBox!.x - composerBox!.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(previewBox!.width - composerBox!.width)).toBeLessThanOrEqual(1);
        expect(previewBox!.x).toBeGreaterThanOrEqual(0);
        expect(previewBox!.x + previewBox!.width).toBeLessThanOrEqual(viewport.width);
        expect(previewBox!.y + previewBox!.height).toBeLessThanOrEqual(composerBox!.y + 1);
        await bob.screenshot({path: testInfo.outputPath(`reply-preview-${theme}-${viewport.width}.png`)});
      }
    }
    await bob.getByRole('button', {name: 'Cancel reply'}).click();
    await expect(bob.locator('.reply-composer-preview')).toHaveCount(0);
    await source.getByRole('button', {name: 'Reply to message'}).click();
    let rateLimited = false;
    await alice.route('**/api/chat/conversations/*/messages/*', async route => {
      if (!rateLimited) {
        rateLimited = true;
        await route.fulfill({status: 429, headers: {'Retry-After': '1', 'Access-Control-Allow-Origin': 'https://chat.localhost', 'Access-Control-Expose-Headers': 'Retry-After'}, contentType: 'application/json', body: '{"error":"rate limited"}'});
      } else await route.continue();
    });
    await bob.getByPlaceholder('Write a message…').fill(answer);
    await bob.getByRole('button', {name: 'Send message'}).click();
    const received = alice.locator('.message-bubble').filter({hasText: answer});
    await expect(received.locator('.reply-quote')).toContainText('Try again');
    await received.getByRole('button', {name: /Try again/}).click();
    await expect(received.locator('.reply-quote')).toContainText(original);
    await alice.unroute('**/api/chat/conversations/*/messages/*');
    await reloadSession(alice);
    await expect(alice.locator('.message-bubble').filter({hasText: answer}).locator('.reply-quote')).toContainText(original);
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(alice, theme);
      await setTheme(bob, theme);
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
        await alice.setViewportSize(viewport);
        await bob.setViewportSize(viewport);
        const quote = alice.locator('.message-bubble').filter({hasText: answer}).locator('.reply-quote');
        const originalBubble = bob.locator('.message-bubble').filter({hasText: original}).filter({hasNot: bob.locator('.reply-quote')});
        const action = originalBubble.getByRole('button', {name: 'Reply to message'});
        const timestamp = originalBubble.locator('time');
        const sender = originalBubble.locator('.message-sender');
        await action.scrollIntoViewIfNeeded();
        await action.hover();
        await expect(action).toBeInViewport();
        await expect(sender).toBeVisible();
        const actionLayout = await originalBubble.evaluate(element => {
          const action = element.querySelector<HTMLElement>('.reply-action');
          const sender = element.querySelector<HTMLElement>('.message-sender');
          const bubble = element.getBoundingClientRect();
          const actionRect = action?.getBoundingClientRect();
          const senderRect = sender?.getBoundingClientRect();
          return actionRect && senderRect ? {
            action: {left: actionRect.left, right: actionRect.right, top: actionRect.top, bottom: actionRect.bottom, width: actionRect.width, height: actionRect.height},
            sender: {left: senderRect.left, right: senderRect.right, top: senderRect.top, bottom: senderRect.bottom},
            bubble: {left: bubble.left, right: bubble.right, top: bubble.top, bottom: bubble.bottom},
          } : null;
        });
        if (!actionLayout) throw new Error('Reply action and sender metadata must both be rendered');
        expect(actionLayout.action.width, `${theme}/${viewport.width}px reply target width`).toBeGreaterThanOrEqual(44);
        expect(actionLayout.action.height, `${theme}/${viewport.width}px reply target height`).toBeGreaterThanOrEqual(44);
        const replyInsetLeft = actionLayout.action.left - actionLayout.bubble.left;
        const replyInsetTop = actionLayout.action.top - actionLayout.bubble.top;
        expect(replyInsetLeft, `${theme}/${viewport.width}px reply action must have a compact left inset`).toBeGreaterThanOrEqual(0);
        expect(replyInsetLeft, `${theme}/${viewport.width}px reply action must have a compact left inset`).toBeLessThanOrEqual(12);
        expect(replyInsetTop, `${theme}/${viewport.width}px reply action must have a compact top inset`).toBeGreaterThanOrEqual(0);
        expect(replyInsetTop, `${theme}/${viewport.width}px reply action must have a compact top inset`).toBeLessThanOrEqual(12);
        expect(actionLayout.action.right, `${theme}/${viewport.width}px reply action must be on the sender's left`).toBeLessThanOrEqual(actionLayout.sender.left + 1);
        expect(Math.abs((actionLayout.action.top + actionLayout.action.bottom) / 2 - (actionLayout.sender.top + actionLayout.sender.bottom) / 2), `${theme}/${viewport.width}px reply action must align alongside sender metadata`).toBeLessThanOrEqual(2);
        const actionOverlapsSender = actionLayout.action.left < actionLayout.sender.right && actionLayout.action.right > actionLayout.sender.left && actionLayout.action.top < actionLayout.sender.bottom && actionLayout.action.bottom > actionLayout.sender.top;
        expect(actionOverlapsSender, `${theme}/${viewport.width}px reply action must not overlap sender metadata`).toBeFalsy();
        if (viewport.width === 390) {
          await expect(timestamp).toBeInViewport();
          const dimensions = await originalBubble.evaluate(element => ({height: element.clientHeight, scrollHeight: element.scrollHeight}));
          expect(dimensions.scrollHeight).toBeLessThanOrEqual(dimensions.height + 1);
        }
        await bob.screenshot({path: testInfo.outputPath(`reply-original-${theme}-${viewport.width}.png`)});
        await expect(quote).toBeVisible();
        expect(await quote.evaluate(node => {
          const style = getComputedStyle(node);
          return parseFloat(style.borderInlineStartWidth) >= 3 && node.scrollWidth <= node.clientWidth + 1;
        }), `contained quote with leading rule ${theme}/${viewport.width}`).toBe(true);
        const geometry = await quote.evaluate(element => {
          const rect = element.getBoundingClientRect();
          return {left: rect.left, right: rect.right, width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth};
        });
        expect(geometry.left).toBeGreaterThanOrEqual(0);
        expect(geometry.right).toBeLessThanOrEqual(geometry.width);
        expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width);
        const quoteBounds = await quote.boundingBox();
        const bubbleBounds = await quote.locator('..').boundingBox();
        expect(quoteBounds && bubbleBounds).toBeTruthy();
        expect(quoteBounds!.x + quoteBounds!.width).toBeLessThanOrEqual(bubbleBounds!.x + bubbleBounds!.width + 1);
        if (theme === 'light') expect((await measureRenderedTextContrast(alice.locator('.message-bubble').filter({hasText: answer}).locator('time'))).ratio).toBeGreaterThanOrEqual(4.5);
        await quote.focus();
        await alice.keyboard.press('Tab');
        await alice.keyboard.press('Shift+Tab');
        await expect(quote).toBeFocused();
        const focus = await quote.evaluate(element => ({style: getComputedStyle(element).outlineStyle, width: parseFloat(getComputedStyle(element).outlineWidth)}));
        expect(focus.style).not.toBe('none');
        expect(focus.width).toBeGreaterThanOrEqual(2);
        await alice.screenshot({path: testInfo.outputPath(`reply-${theme}-${viewport.width}.png`)});
      }
    }
    await alice.locator('.message-bubble').filter({hasText: answer}).locator('.reply-quote').click();
    await expect(alice.locator('.message-bubble.message-highlight').filter({hasText: original})).toBeVisible();
  } finally {
    await aliceContext.close();
    await bobContext.close();
  }
});

test('pull refresh reloads the active Home view and Profile without reloading or losing the draft', async ({browser}, testInfo) => {
  test.setTimeout(150_000);
  const aliceEmail = uniqueEmail('refresh-alice');
  const bobEmail = uniqueEmail('refresh-bob');
  const context = await browser.newContext({viewport: {width: 390, height: 844}});
  const bobContext = await browser.newContext();
  const alice = await context.newPage();
  const bob = await bobContext.newPage();
  const refreshViewports = [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 768}, {width: 390, height: 844}];
  const captureRefreshLayout = async (theme: 'light' | 'dark', state: string, viewport: {width: number; height: number}, controlSelector: string): Promise<void> => {
    await alice.setViewportSize(viewport);
    await setTheme(alice, theme);
    const geometry = await alice.evaluate(selector => {
      const control = document.querySelector(selector);
      if (!control) throw new Error(`Refresh control not found: ${selector}`);
      const rect = control.getBoundingClientRect();
      return {documentWidth: document.documentElement.scrollWidth, viewportWidth: document.documentElement.clientWidth, top: rect.top, bottom: rect.bottom, height: window.innerHeight};
    }, controlSelector);
    expect(geometry.documentWidth).toBeLessThanOrEqual(geometry.viewportWidth + 1);
    expect(geometry.top).toBeGreaterThanOrEqual(0);
    expect(geometry.bottom).toBeLessThanOrEqual(geometry.height);
    await alice.screenshot({path: testInfo.outputPath(`refresh-${state}-${theme}-${viewport.width}.png`)});
  };
  try {
    await register(alice, aliceEmail, 'Refresh Alice');
    await register(bob, bobEmail, 'Refresh Bob');
    await Promise.all([waitForLiveConnection(alice), waitForLiveConnection(bob)]);
    const initialURL = alice.url();
    await alice.getByPlaceholder('Name or email').fill(bobEmail);
    const bobResult = alice.locator('.search-result').filter({hasText: bobEmail});
    await expect(bobResult).toBeVisible();
    await bobResult.click();
    await expect(alice.getByPlaceholder('Write a message…')).toBeEnabled();
    await alice.getByRole('button', {name: 'Back to chats'}).click();
    const conversationRow = alice.locator('.person-option').filter({hasText: 'Refresh Bob'});
    await expect(conversationRow).toBeVisible();
    const listRequest = alice.waitForRequest(request => request.method() === 'GET' && request.url().includes('/api/chat/conversations'));
    await conversationRow.locator('span').first().evaluate(row => {
      const touch = (type: string, y: number) => {
        const point = new Touch({identifier: 1, target: row, clientX: 100, clientY: y});
        row.dispatchEvent(new TouchEvent(type, {bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [point], changedTouches: [point]}));
      };
      touch('touchstart', 20); touch('touchmove', 112); touch('touchend', 112);
    });
    await listRequest;
    expect(alice.url()).toBe(initialURL);
    await expect(alice.getByRole('button', {name: /Refresh(ing)? chats/})).toBeEnabled({timeout: 10_000});
    const refresh = alice.locator('.rail-heading .pull-refresh-control');
    await refresh.click();
    await expect(refresh).toHaveAttribute('aria-busy', 'true');
    await expect(refresh.locator('zwei-icon')).toHaveCSS('animation-duration', '0.5s');
    await expect(refresh).toBeEnabled();
    for (const theme of ['light', 'dark'] as const) {
      for (const viewport of refreshViewports) await captureRefreshLayout(theme, 'home', viewport, '.rail-heading .pull-refresh-control');
    }
    await conversationRow.click();
    await expect(alice.getByPlaceholder('Write a message…')).toBeEnabled();
    const draft = `kept-draft-${Date.now()}`;
    await alice.getByPlaceholder('Write a message…').fill(draft);
    const historyRequest = alice.waitForRequest(request => request.method() === 'GET' && /\/api\/chat\/conversations\/[^/]+\/messages(?:\?|$)/.test(request.url()));
    await alice.evaluate(() => {
      const surface = document.querySelector('.message-history');
      if (!surface) throw new Error('Message history scroll surface missing');
      const touch = (type: string, y: number) => {
        const point = new Touch({identifier: 2, target: surface, clientX: 100, clientY: y});
        surface.dispatchEvent(new TouchEvent(type, {bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [point], changedTouches: [point]}));
      };
      touch('touchstart', 20); touch('touchmove', 112); touch('touchend', 112);
    });
    await historyRequest;
    await expect(alice.getByPlaceholder('Write a message…')).toHaveValue(draft);
    expect(alice.url()).toBe(initialURL);
    await expect(alice.getByRole('button', {name: 'Refresh messages'})).toHaveCount(0);

    await alice.getByRole('button', {name: 'Back to chats'}).click();
    await visitProfileRoute(alice);
    await expect(alice.getByRole('heading', {name: 'Profile'})).toBeVisible();
    const profileRequest = alice.waitForRequest(request => request.method() === 'GET' && request.url().includes('/api/auth/me'));
    const profileRefresh = alice.getByRole('button', {name: 'Refresh profile'});
    await profileRefresh.click();
    await expect(profileRefresh.locator('zwei-icon')).toHaveCSS('animation-duration', '0.5s');
    await profileRequest;
    expect(alice.url()).toContain('/profile');
    for (const theme of ['light', 'dark'] as const) {
      for (const viewport of refreshViewports) await captureRefreshLayout(theme, 'profile', viewport, '.profile-refresh');
    }
  } finally {
    await context.close();
    await bobContext.close();
  }
});

test('recovers Home after a list failure and resends an interrupted message', async ({browser}) => {
  const aliceEmail = uniqueEmail('recovery-alice');
  const bobEmail = uniqueEmail('recovery-bob');
  const aliceContext = await browser.newContext();
  const bobContext = await browser.newContext();
  const alice = await aliceContext.newPage();
  const bob = await bobContext.newPage();
  const body = 'Keep this text intact: café 🌿';
  const sends: {connection: number; clientMessageId: unknown; body: unknown}[] = [];
  let connectionCount = 0;
  let failList = true;
  const allowSocket = createDeferred();

  try {
    // Keep an automatic reconnect from masking a broken Retry action.
    await alice.route('**/api/auth/ws-ticket', async route => {
      if (route.request().method() === 'POST') await allowSocket.promise;
      await route.continue();
    });
    await alice.route('**/api/chat/conversations', async route => {
      if (failList && route.request().method() === 'GET') {
        await route.fulfill({status: 503, headers: {'Access-Control-Allow-Origin': chatBase}, json: {error: 'Chats temporarily unavailable'}});
      } else {
        await route.continue();
      }
    });
    await alice.routeWebSocket('**/ws/v4?ticket=*', socket => {
      const connection = ++connectionCount;
      const server = socket.connectToServer();
      socket.onMessage(frame => {
        if (typeof frame === 'string') {
          let command: unknown;
          try { command = JSON.parse(frame); } catch { /* Forward non-JSON frames. */ }
          if (isRecord(command) && command.type === 'message.send' && isRecord(command.payload)) {
            sends.push({connection, clientMessageId: command.payload.client_message_id, body: command.payload.body});
            if (sends.length === 1) {
              // Drop this command before forwarding it to the server.
              void socket.close({code: 1011, reason: 'Interrupted send'});
              return;
            }
          }
        }
        server.send(frame);
      });
    });
    await register(alice, aliceEmail, 'Recovery Alice');
    await register(bob, bobEmail, 'Recovery Bob');
    await waitForLiveConnection(bob);

    const listError = alice.getByRole('alert').filter({hasText: 'Could not load chats.'});
    await expect(listError).toBeVisible();
    failList = false;
    await listError.getByRole('button', {name: 'Retry', exact: true}).click();
    await expect(alice.getByText('No conversations yet.', {exact: true})).toBeVisible();
    allowSocket.resolve();
    await waitForLiveConnection(alice);
    await expect(listError).toBeHidden();

    await alice.getByPlaceholder('Name or email').fill(bobEmail);
    await alice.getByRole('button', {name: 'Start a conversation with Recovery Bob', exact: true}).click();
    await bob.getByPlaceholder('Name or email').fill(aliceEmail);
    await bob.getByRole('button', {name: 'Start a conversation with Recovery Alice', exact: true}).click();
    await expect(bob.getByPlaceholder('Write a message…')).toBeEnabled();
    await alice.getByPlaceholder('Write a message…').fill(body);
    await alice.getByRole('button', {name: 'Send message', exact: true}).click();

    await expect.poll(() => sends.length, {timeout: 10_000}).toBe(2);
    const [first, retry] = sends;
    expect(first.clientMessageId).toBeTruthy();
    expect(retry.connection).toBeGreaterThan(first.connection);
    expect(retry.clientMessageId).toBe(first.clientMessageId);
    expect([first.body, retry.body]).toEqual([body, body]);

    const received = bob.getByRole('region', {name: 'Message history'}).getByText(body, {exact: true});
    await expect(received).toBeVisible();
    await expect(received).toHaveCount(1);
    await reloadSession(alice);
    const persisted = alice.getByRole('region', {name: 'Message history'}).getByText(body, {exact: true});
    await expect(persisted).toBeVisible();
    await expect(persisted).toHaveCount(1);
  } finally {
    allowSocket.resolve();
    await Promise.all([aliceContext.close(), bobContext.close()]);
  }
});

test('replays a message sent while the recipient is offline', async ({ browser }) => {
  const aliceEmail = uniqueEmail('offline-alice');
  const bobEmail = uniqueEmail('offline-bob');
  const aliceContext = await browser.newContext();
  const bobContext = await browser.newContext();
  const alice = await aliceContext.newPage();
  const bob = await bobContext.newPage();

  await register(alice, aliceEmail, 'Alice');
  await register(bob, bobEmail, 'Bob');
  await Promise.all([waitForLiveConnection(alice), waitForLiveConnection(bob)]);
  await alice.getByPlaceholder('Name or email').fill(bobEmail);
  await alice.getByText(bobEmail).click();
  await bob.getByPlaceholder('Name or email').fill(aliceEmail);
  const bobSearchResult = bob.locator('.search-result').filter({hasText: aliceEmail});
  await expect(bobSearchResult).toBeVisible();
  await bobSearchResult.click();
  await expect(bob.getByPlaceholder('Write a message…')).toBeEnabled({timeout: 10_000});

  await visitProfileRoute(bob);
  await expect(bob.getByRole('heading', {name: 'Profile'})).toBeVisible();
  const offlineMessage = `offline-${Date.now()}`;
  await alice.getByPlaceholder('Write a message…').fill(offlineMessage);
  await alice.getByPlaceholder('Write a message…').press('Enter');
  await expect(alice.getByText(offlineMessage)).toBeVisible();

  await bob.getByRole('link', {name: 'Back to chats'}).click();
  await expect(bob.getByPlaceholder('Write a message…')).toBeEnabled({timeout: 10_000});
  await expect(bob.getByText(offlineMessage)).toBeVisible({timeout: 10_000});

  await aliceContext.close();
  await bobContext.close();
});

test('shares read and unread state across a user\'s browser devices', async ({ browser }, testInfo) => {
  const aliceEmail = uniqueEmail('global-alice');
  const bobEmail = uniqueEmail('global-bob');
  const aliceContext = await browser.newContext();
  const aliceSecondContext = await browser.newContext();
  const bobContext = await browser.newContext();
  const alice = await aliceContext.newPage();
  const aliceSecond = await aliceSecondContext.newPage();
  const bob = await bobContext.newPage();

  await register(alice, aliceEmail, 'Alice');
  await register(bob, bobEmail, 'Bob');
  await Promise.all([waitForLiveConnection(alice), waitForLiveConnection(bob)]);
  await alice.getByPlaceholder('Name or email').fill(bobEmail);
  await alice.getByText(bobEmail).click();
  await bob.getByPlaceholder('Name or email').fill(aliceEmail);
  const bobSearchResult = bob.locator('.search-result').filter({hasText: aliceEmail});
  await expect(bobSearchResult).toBeVisible();
  await bobSearchResult.click();
  await expect(bob.getByPlaceholder('Write a message…')).toBeEnabled({timeout: 10_000});

  await aliceSecond.goto('/login');
  await login(aliceSecond, aliceEmail);
  const secondConversation = aliceSecond.locator('.person-option').filter({hasText: 'Bob'});
  await expect(secondConversation).toBeVisible();
  await bob.locator('.person-option').filter({hasText: 'Alice'}).click();
  const message = `global-read-${Date.now()}`;
  await bob.getByPlaceholder('Write a message…').fill(message);
  await bob.getByRole('button', {name: 'Send message'}).click();
  await expect(alice.getByText(message)).toBeVisible({timeout: 5_000});
  const bobMessage = bob.locator('.message-bubble').filter({hasText: message});
  await expect(bobMessage.locator('.message-read[aria-label="Read by peer"]')).toBeVisible({timeout: 10_000});
  await reloadSession(aliceSecond);
  await expect(aliceSecond.locator('.person-option').filter({hasText: 'Bob'})).toBeVisible();
  await expect(aliceSecond.locator('.person-option').filter({hasText: 'Bob'}).locator('.unread-count')).not.toBeVisible({timeout: 5_000});

  const nav = alice.locator('app-workspace-navigation');
  for (const section of ['People', 'Calls', 'Profile']) {
    await nav.getByRole('button', {name: section}).click();
    await expect(alice.locator('.message-history')).toBeHidden();
    const text = `away-in-${section}`;
    await bob.getByPlaceholder('Write a message…').fill(text);
    await bob.getByRole('button', {name: 'Send message'}).click();
    const receipt = bob.locator('.message-bubble').filter({hasText: text}).locator('.message-read');
    await expect(secondConversation.locator('.unread-count')).toHaveText('1');
    await expect(alice.locator('.message-bubble').filter({hasText: text})).toHaveCount(1);
    await expect(receipt).toHaveCount(0);
    await nav.getByRole('button', {name: 'Chats'}).click();
    await expect(alice.locator('.message-bubble').filter({hasText: text})).toBeVisible();
    await expect(receipt).toBeVisible();
    await expect(secondConversation.locator('.unread-count')).toHaveCount(0);
  }
  await alice.getByPlaceholder('Write a message…').fill('See you tomorrow!');
  await alice.getByRole('button', {name: 'Send message'}).click();
  await expect(alice.locator('.message-own .message-read')).toBeVisible();
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(alice, theme);
    for (const width of [1280, 390]) {
      await alice.setViewportSize({width, height: 844});
      await expect(alice.locator('.message-bubble:not(.message-own) .sender-picture').first()).toBeVisible();
      const ownPicture = alice.locator('.message-own .sender-picture').last();
      await expect(ownPicture).toBeInViewport({ratio: 1});
      expect(await ownPicture.evaluate(el => {
        const avatar = el.getBoundingClientRect();
        const line = el.closest('article')!.querySelector('.message-line')!.getBoundingClientRect();
        const list = el.closest('.message-list')!.getBoundingClientRect();
        return avatar.left > line.right && avatar.right <= list.right + 1 &&
          avatar.top >= line.top && avatar.bottom <= line.bottom;
      })).toBe(true);
      expect(await alice.locator('.composer').evaluate(node => {
        const box = node.getBoundingClientRect();
        const panel = node.closest('.chat-panel')!.getBoundingClientRect();
        return box.width <= 760 && Math.abs(box.left + box.right - panel.left - panel.right) < 2;
      })).toBe(true);
      await alice.mouse.move(1, 1);
      const neutral = theme === 'dark' ? 'rgb(32, 44, 42)' : 'rgb(255, 255, 255)';
      await expect(alice.locator('.chat-header')).toHaveCSS('background-color', neutral);
      for (const button of await alice.locator('.chat-header .call-button').all()) {
        await expect(button).toHaveCSS('background-color', neutral);
        await expect(button).toHaveCSS('border-top-color', neutral);
      }
      for (const selector of ['.message-own', ':not(.message-own)']) {
        const row = alice.locator(`.message-bubble${selector}`).last();
        const gap = await row.evaluate(node => node.querySelector('.message-meta')!.getBoundingClientRect().left -
          node.querySelector('.message-sender')!.getBoundingClientRect().right);
        expect(gap, `sender and time ${theme}/${width}/${selector}`).toBeCloseTo(6, 0);
      }
      await alice.screenshot({path: testInfo.outputPath(`populated-thread-${theme}-${width}.png`)});
      if (width === 390) {
        await expect(alice.locator('.topbar')).toHaveCount(0);
      }
      if (width === 390) await alice.getByRole('button', {name: 'Back to chats'}).click();
      const row = alice.locator('.conversation-row').first();
      expect(await row.evaluate(node => node.querySelector('.person-option')!.clientWidth >= node.clientWidth - 2)).toBe(true);
      await alice.screenshot({path: testInfo.outputPath(`populated-list-${theme}-${width}.png`)});
      await nav.getByRole('button', {name: 'Profile'}).click();
      await expect(alice.locator('.availability')).toBeVisible();
      await expect(alice.locator('.identity app-avatar')).toHaveCSS('width', '64px');
      await expect(alice.locator('app-browser-settings .theme-choice zwei-icon')).toHaveCount(2);
      const swatches = alice.locator('app-browser-settings button[data-bubble]');
      await expect(swatches).toHaveCount(5);
      expect(await swatches.evaluateAll(nodes => nodes.every(node => {
        const disc = node.querySelector('span')!;
        const box = disc.getBoundingClientRect();
        return box.width === box.height && box.width >= 28 && getComputedStyle(disc).borderRadius === '50%' &&
          box.bottom + 14 <= node.getBoundingClientRect().bottom && node.scrollWidth <= node.clientWidth;
      }))).toBe(true);
      await alice.screenshot({path: testInfo.outputPath(`identity-${theme}-${width}.png`)});
      await nav.getByRole('button', {name: 'Chats'}).click();
      if (width === 390) await row.locator('.person-option').click();
    }
  }
  await aliceContext.close();
  await aliceSecondContext.close();
  await bobContext.close();
});

test('mirrors incoming unread messages to the app badge until the conversation is read', async ({browser}, testInfo) => {
  const aliceEmail = uniqueEmail('badge-alice');
  const bobEmail = uniqueEmail('badge-bob');
  const carolEmail = uniqueEmail('badge-carol');
  const context = await browser.newContext({viewport: {width: 1440, height: 900}});
  await context.addInitScript(() => {
    const target = window as Window & {__badgeEvents: {type: string; count?: number}[]};
    target.__badgeEvents = [];
    Object.defineProperty(navigator, 'setAppBadge', {configurable: true, value: (count?: number) => { target.__badgeEvents.push({type: 'set', count}); return Promise.resolve(); }});
    Object.defineProperty(navigator, 'clearAppBadge', {configurable: true, value: () => { target.__badgeEvents.push({type: 'clear'}); return Promise.resolve(); }});
  });
  const aliceContext = await browser.newContext();
  const alice = await aliceContext.newPage();
  const bob = await context.newPage();
  const carolContext = await browser.newContext();
  const carol = await carolContext.newPage();

  try {
    await register(alice, aliceEmail, 'Alice');
    await register(bob, bobEmail, 'Bob');
    await register(carol, carolEmail, 'Carol');
    await Promise.all([waitForLiveConnection(alice), waitForLiveConnection(bob), waitForLiveConnection(carol)]);
    await alice.getByPlaceholder('Name or email').fill(bobEmail);
    await alice.getByText(bobEmail).click();
    await bob.getByPlaceholder('Name or email').fill(aliceEmail);
    await expect(bob.locator('.search-result').filter({hasText: aliceEmail})).toBeVisible();
    await bob.locator('.search-result').filter({hasText: aliceEmail}).click();
    await expect(bob.getByPlaceholder('Write a message…')).toBeEnabled();
    await carol.getByPlaceholder('Name or email').fill(bobEmail);
    await carol.getByText(bobEmail).click();
    await bob.getByPlaceholder('Name or email').fill(carolEmail);
    await expect(bob.locator('.search-result').filter({hasText: carolEmail})).toBeVisible();
    await bob.locator('.search-result').filter({hasText: carolEmail}).click();
    await expect(bob.getByPlaceholder('Write a message…')).toBeEnabled();

    const message = `badge-${Date.now()}`;
    await alice.getByPlaceholder('Write a message…').fill(message);
    await alice.getByRole('button', {name: 'Send message'}).click();
    await expect.poll(() => bob.evaluate(() => (window as Window & {__badgeEvents: {type: string; count?: number}[]}).__badgeEvents.some(event => event.type === 'set' && event.count === 1))).toBe(true);
    await expect(bob.locator('.person-option').filter({hasText: 'Alice'}).locator('.unread-count')).toHaveText('1');
    await bob.screenshot({path: testInfo.outputPath('app-badge-unread-desktop.png')});

    await bob.locator('.person-option').filter({hasText: 'Alice'}).click();
    await expect(bob.getByText(message)).toBeVisible();
    await expect.poll(() => bob.evaluate(() => (window as Window & {__badgeEvents: {type: string; count?: number}[]}).__badgeEvents.at(-1)?.type)).toBe('clear');
    await bob.screenshot({path: testInfo.outputPath('app-badge-read-desktop.png')});
  } finally {
    await Promise.all([context.close(), aliceContext.close(), carolContext.close()]);
  }
});

test('measures visible Home rail and composer text contrast in light and dark themes', async ({browser}, testInfo) => {
  const context = await browser.newContext({viewport: {width: 390, height: 844}});
  const page = await context.newPage();

  try {
    await register(page, uniqueEmail('mobile-text-contrast'), 'Contrast');
    await waitForLiveConnection(page);
    const archiveLink = page.getByRole('button', {name: 'Archived', exact: true});
    const searchInput = page.locator('.search-field input');
    const searchLabel = page.locator('.search-field .mdc-floating-label');
    const composer = page.locator('.composer textarea');
    await expect(archiveLink).toHaveText('Archived');
    await expect(composer).toBeDisabled();
    await expect(composer).toHaveAttribute('placeholder', 'Choose a chat to start messaging');

    for (const theme of ['light', 'dark'] as const) {
      await setTheme(page, theme);
      await expect(searchLabel).toHaveText('Search chats and people');
      await expect(searchLabel).toBeVisible();
      for (const width of [1024, 320, 390]) {
        await page.setViewportSize({width, height: 844});
        await expect.poll(() => searchLabel.evaluate(label => {
          const field = label.closest('.search-field')!.getBoundingClientRect();
          const compose = document.querySelector('.rail-heading .new-group-button')!.getBoundingClientRect();
          const refresh = document.querySelector('.rail-heading .pull-refresh-control')!.getBoundingClientRect();
          return label.scrollWidth <= label.clientWidth + 1 && field.right - label.getBoundingClientRect().right >= 12 &&
            Math.abs(compose.top - refresh.top) < 2 && compose.left >= refresh.right && compose.bottom <= field.top + 1;
        })).toBe(true);
        await page.screenshot({path: testInfo.outputPath(`rail-${theme}-${width}.png`)});
      }
      const unfocusedLabel = await measureRenderedTextContrastAtSurface(searchLabel);
      expect(unfocusedLabel.ratio, `${theme} unfocused search label contrast: ${JSON.stringify(unfocusedLabel)}`).toBeGreaterThanOrEqual(4.5);
      await searchInput.focus();
      await expect(searchInput).toBeFocused();
      await expect(page.locator('.search-field .mdc-text-field--focused')).toBeVisible();
      await expect.poll(async () => (await measureRenderedTextContrastAtSurface(searchInput, '::placeholder')).opacity).toBeGreaterThanOrEqual(0.99);
      const metrics = {
        archiveLink: await measureRenderedTextContrastAtSurface(archiveLink),
        searchPlaceholder: await measureRenderedTextContrastAtSurface(searchInput, '::placeholder'),
      };
      console.log(`HOME_MOBILE_TEXT_CONTRAST ${JSON.stringify({theme, viewport: {width: 390, height: 844}, metrics})}`);
      expect(metrics.archiveLink.ratio, `${theme} archive contrast: ${JSON.stringify(metrics.archiveLink)}`).toBeGreaterThanOrEqual(4.5);
      expect(metrics.searchPlaceholder.opacity, `${theme} focused search placeholder opacity`).toBeGreaterThan(0);
      expect(metrics.searchPlaceholder.ratio, `${theme} focused Name or email contrast: ${JSON.stringify(metrics.searchPlaceholder)}`).toBeGreaterThanOrEqual(4.5);
      await page.screenshot({path: testInfo.outputPath(`home-mobile-empty-text-contrast-${theme}-390.png`), fullPage: false});
      await searchInput.blur();
      await expect(searchInput).not.toBeFocused();

      // At mobile width the unselected chat panel is hidden; measure its real text at desktop width.
      await page.setViewportSize({width: 1440, height: 900});
      await expect(composer).toBeVisible();
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const idleSearch = await searchInput.evaluate(input => {
        const field = input.closest<HTMLElement>('.mat-mdc-form-field');
        const label = field?.querySelector<HTMLElement>('.mdc-floating-label');
        const labelRect = label?.getBoundingClientRect();
        const inputRect = input.getBoundingClientRect();
        return {focused: document.activeElement === input, placeholderOpacity: getComputedStyle(input, '::placeholder').opacity, labelFloatClass: !!label?.classList.contains('mdc-floating-label--float-above'), label: labelRect ? {left: labelRect.left, right: labelRect.right, top: labelRect.top, bottom: labelRect.bottom} : undefined, input: {left: inputRect.left, right: inputRect.right, top: inputRect.top, bottom: inputRect.bottom}};
      });
      console.log(`HOME_DESKTOP_IDLE_SEARCH ${JSON.stringify({theme, viewport: {width: 1440, height: 900}, idleSearch})}`);
      expect(idleSearch.focused).toBe(false);
      expect(Number.parseFloat(idleSearch.placeholderOpacity)).toBeLessThanOrEqual(0.01);
      expect(idleSearch.label).toBeDefined();
      const composerPlaceholder = await measureRenderedTextContrastAtSurface(composer, '::placeholder');
      expect(composerPlaceholder.opacity, `${theme} disabled composer placeholder opacity`).toBeGreaterThan(0);
      expect(composerPlaceholder.ratio, `${theme} empty composer placeholder contrast: ${JSON.stringify(composerPlaceholder)}`).toBeGreaterThanOrEqual(4.5);
      await page.screenshot({path: testInfo.outputPath(`home-desktop-empty-text-contrast-${theme}-1440.png`), fullPage: false});
      await page.setViewportSize({width: 390, height: 844});
    }
  } finally {
    await context.close();
  }
});

test('HTTP send reaches the live recipient once across an idempotent retry', async ({browser}) => {
  const sender = await browser.newContext();
  const recipient = await browser.newContext();
  try {
    const author = await sender.newPage();
    const peer = await recipient.newPage();
    const email = uniqueEmail('http-author');
    const contact = uniqueEmail('http-peer');
    const clientId = crypto.randomUUID();
    const barrierId = crypto.randomUUID();
    const received: string[] = [];
    peer.on('websocket', socket => socket.on('framereceived', ({payload}) => {
      if (typeof payload !== 'string' || !payload.includes('message.created')) return;
      const event = JSON.parse(payload);
      if (event.type === 'message.created' && [clientId, barrierId].includes(event.payload.client_message_id)) {
        received.push(event.payload.id);
      }
    }));
    await register(author, email, 'HttpAuthor');
    await register(peer, contact, 'HttpPeer');
    await Promise.all([waitForLiveConnection(author), waitForLiveConnection(peer)]);
    const token = await authenticatedToken(sender, email, 'http-fanout');
    const headers = {Authorization: `${token.token_type} ${token.access_token}`};
    const other = await userID(sender, token, contact);
    const created = await sender.request.post(`${chatBase}/api/chat/conversations`, {headers, data: {other_user_id: other}});
    expect(created.status()).toBe(201);
    const conversation = await created.json() as {id: string};
    const post = async (client_message_id: string, status: number): Promise<string> => {
      const response = await sender.request.post(`${chatBase}/api/chat/v2/conversations/${conversation.id}/messages`, {
        headers, data: {client_message_id, body: 'HTTP live delivery', content_type: 'text'},
      });
      expect(response.status()).toBe(status);
      return (await response.json() as {id: string}).id;
    };
    const first = await post(clientId, 201);
    await expect.poll(() => received.slice()).toEqual([first]);
    expect(await post(clientId, 200)).toBe(first);
    // Observe a later publication on the same connection before counting deliveries.
    const next = await post(barrierId, 201);
    await expect.poll(() => received.slice()).toEqual([first, next]);
  } finally {
    await Promise.allSettled([sender.close(), recipient.close()]);
  }
});

test('group HTTP surface enforces ownership and membership visibility', async ({ browser }) => {
  const ownerEmail = uniqueEmail('group-owner');
  const memberEmail = uniqueEmail('group-member');
  const ownerContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const memberContext = await browser.newContext({viewport: {width: 390, height: 844}});
  const owner = await ownerContext.newPage();
  const member = await memberContext.newPage();

  try {
    await register(owner, ownerEmail, 'Group owner');
    await register(member, memberEmail, 'Group member');
    const ownerToken = await fixtureToken(adminBase, ownerEmail, password, 'group-owner');
    const memberToken = await fixtureToken(adminBase, memberEmail, password, 'group-member');
    const memberSearch = await ownerContext.request.get(`${chatBase}/api/chat/users/search?q=${encodeURIComponent(memberEmail)}`, {headers: {Authorization: `${ownerToken.token_type} ${ownerToken.access_token}`}});
    expect(memberSearch.status()).toBe(200);
    const memberID = (await memberSearch.json() as Array<{id: string}>).find(item => item.id)?.id;
    expect(memberID).toBeTruthy();
    if (!memberID) throw new Error('member search did not return the active verified account');
    const createGroup = () => ownerContext.request.post(`${chatBase}/api/chat/groups`, {headers: {Authorization: `${ownerToken.token_type} ${ownerToken.access_token}`}, data: {name: 'Launch team', member_ids: [memberID]}});
    let created = await createGroup();
    if (created.status() === 429) {
      const retryAfter = Number(created.headers()['retry-after'] ?? '60');
      await owner.waitForTimeout(Math.max(retryAfter, 1) * 1_000);
      created = await createGroup();
    }
    expect(created.status()).toBe(201);
    const group = await created.json() as {id: string; name: string; membership_revision: number; members: Array<{user_id: string; role: string}>};
    expect(group.name).toBe('Launch team');
    expect(group.members).toHaveLength(2);
    expect(group.members.find(item => item.user_id === memberID)?.role).toBe('member');
    const renameAsMember = () => memberContext.request.patch(`${chatBase}/api/chat/groups/${group.id}`, {headers: {Authorization: `${memberToken.token_type} ${memberToken.access_token}`}, data: {name: 'Not allowed'}});
    let deniedRename = await renameAsMember();
    if (deniedRename.status() === 429) {
      const retryAfter = Number(deniedRename.headers()['retry-after'] ?? '60');
      await member.waitForTimeout(Math.max(retryAfter, 1) * 1_000);
      deniedRename = await renameAsMember();
    }
    expect(deniedRename.status()).toBe(403);
    const renamed = await ownerContext.request.patch(`${chatBase}/api/chat/groups/${group.id}`, {headers: {Authorization: `${ownerToken.token_type} ${ownerToken.access_token}`}, data: {name: 'Release team'}});
    expect(renamed.status()).toBe(200);
    expect((await renamed.json() as {name: string}).name).toBe('Release team');
    const left = await memberContext.request.post(`${chatBase}/api/chat/groups/${group.id}/leave`, {headers: {Authorization: `${memberToken.token_type} ${memberToken.access_token}`}});
    expect(left.status()).toBe(204);
    const removedProjection = await memberContext.request.get(`${chatBase}/api/chat/groups/${group.id}`, {headers: {Authorization: `${memberToken.token_type} ${memberToken.access_token}`}});
    expect(removedProjection.status()).toBe(404);
  } finally {
    await Promise.allSettled([ownerContext.close(), memberContext.close()]);
  }
});

test('keeps load older messages readable in both themes and responsive layouts', async ({browser}, testInfo) => {
  test.setTimeout(120_000);
  // Acceptance matrix: history top/end, light/dark, desktop 1440x900 and mobile 390x844.
  const aliceEmail = uniqueEmail('history-contrast-alice');
  const bobEmail = uniqueEmail('history-contrast-bob');
  const context = await browser.newContext({viewport: {width: 1440, height: 900}});
  const bobContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const alice = await context.newPage();
  const bob = await bobContext.newPage();

  try {
    await register(alice, aliceEmail, 'History Owner');
    await register(bob, bobEmail, 'History Peer');
    const token = await authenticatedToken(context, aliceEmail, 'history-contrast');
    const authorization = {Authorization: `${token.token_type} ${token.access_token}`};
    const peerID = await userID(context, token, bobEmail);
    const createdConversation = await context.request.post(`${chatBase}/api/chat/conversations`, {headers: authorization, data: {other_user_id: peerID}});
    expect(createdConversation.status()).toBe(201);
    const conversation = await createdConversation.json() as {id: string};

    for (let index = 1; index <= 41; index += 1) {
      const response = await context.request.post(`${chatBase}/api/chat/v2/conversations/${conversation.id}/messages`, {
        headers: authorization,
        data: {client_message_id: crypto.randomUUID(), body: `Older message ${String(index).padStart(2, '0')}`, content_type: 'text'},
      });
      expect(response.status(), `Creating history message ${index}`).toBe(201);
    }

    await reloadSession(bob);
    await waitForLiveConnection(bob);
    await bob.getByRole('button', {name: 'History Owner', exact: true}).click();
    await expect(bob.getByText('Older message 41', {exact: true})).toBeInViewport();
    await expect.poll(() => bob.locator('.message-history').evaluate(el =>
      el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
    await reloadSession(alice);
    await waitForLiveConnection(alice);
    const changeFeed = `**/api/chat/conversations/${conversation.id}/changes?**`;
    const callFeed = `**/api/chat/calls?conversation=${conversation.id}**`;
    const failFeed = (route: import('@playwright/test').Route) => route.fulfill({status: 503});
    await alice.route(changeFeed, failFeed);
    await alice.route(callFeed, failFeed);
    await alice.getByRole('button', {name: 'History Peer', exact: true}).click();
    const loadOlder = alice.getByRole('button', {name: 'Load older messages'});
    await expect(loadOlder).toBeVisible();
    await expect(alice.getByText('Older message 22', {exact: true})).toBeVisible();
    const updatesError = alice.getByRole('alert').filter({hasText: 'Some conversation updates could not load.'});
    await expect(updatesError).toHaveCount(1);
    await expect(updatesError).toBeVisible();
    await alice.unroute(changeFeed, failFeed);
    await alice.unroute(callFeed, failFeed);
    const feedsRetried = Promise.all([
      alice.waitForResponse(response => response.url().includes(`/conversations/${conversation.id}/changes?`) && response.ok()),
      alice.waitForResponse(response => response.url().includes(`/api/chat/calls?conversation=${conversation.id}`) && response.ok()),
    ]);
    await updatesError.getByRole('button', {name: 'Retry'}).click();
    await feedsRetried;
    await expect(updatesError).toBeHidden();
    await expect(alice.getByText('Older message 21', {exact: true})).toHaveCount(0);
    const srgbProbe = await alice.evaluate(() => {
      const probe = document.createElement('span');
      probe.id = 'contrast-srgb-probe';
      probe.setAttribute('aria-hidden', 'true');
      probe.textContent = 'Contrast probe';
      probe.style.cssText = 'position:fixed;left:-100px;top:-100px;color:rgb(23, 32, 51);background-color:color(srgb 0.915294 0.953412 0.989647 / 1)';
      document.body.append(probe);
      return getComputedStyle(probe).backgroundColor;
    });
    expect(srgbProbe, 'browser should preserve normalized sRGB computed colors for contrast sampling').toMatch(/^color\(srgb\b/i);
    const srgbProbeLocator = alice.locator('#contrast-srgb-probe');
    const srgbProbeContrast = await measureRenderedTextContrastAtSurface(srgbProbeLocator);
    expect(srgbProbeContrast.ratio, `normalized sRGB contrast sample: ${JSON.stringify(srgbProbeContrast)}`).toBeGreaterThanOrEqual(4.5);
    await srgbProbeLocator.evaluate(probe => probe.remove());

    for (const theme of ['light', 'dark'] as const) {
      await setTheme(alice, theme);
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 768}, {width: 390, height: 844}]) {
        await alice.setViewportSize(viewport);
        await expect(loadOlder).toBeVisible();
        const contrast = await measureRenderedTextContrastAtSurface(loadOlder);
        expect(contrast.ratio, `${theme}/${viewport.width}px load-older text contrast: ${JSON.stringify(contrast)}`).toBeGreaterThanOrEqual(4.5);
        const geometry = await loadOlder.evaluate(button => {
          const bounds = button.getBoundingClientRect();
          const history = button.closest<HTMLElement>('.message-history');
          return {
            left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom,
            color: getComputedStyle(button.querySelector('.mdc-button__label') || button).color,
            history: history?.getBoundingClientRect().toJSON(),
            documentWidth: document.documentElement.scrollWidth, viewportWidth: document.documentElement.clientWidth,
            historyScrollWidth: history?.scrollWidth, historyClientWidth: history?.clientWidth,
          };
        });
        expect(geometry.documentWidth, `${theme}/${viewport.width}px history page overflow`).toBeLessThanOrEqual(geometry.viewportWidth + 1);
        expect(geometry.historyScrollWidth).toBeLessThanOrEqual((geometry.historyClientWidth ?? 0) + 1);
        expect(geometry.left).toBeGreaterThanOrEqual((geometry.history?.left ?? 0) - 1);
        expect(geometry.right).toBeLessThanOrEqual((geometry.history?.right ?? 0) + 1);
        await alice.mouse.move(0, 0);
        await expect(loadOlder).toHaveCSS('border-top-width', '0px');
        await expect(loadOlder).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await loadOlder.hover();
        await expect(loadOlder).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await loadOlder.focus();
        await alice.keyboard.press('Tab');
        await alice.keyboard.press('Shift+Tab');
        const focus = await loadOlder.evaluate(button => ({visible: button.matches(':focus-visible'), outline: getComputedStyle(button).outlineStyle, width: getComputedStyle(button).outlineWidth}));
        expect(focus.visible).toBe(true);
        expect(focus.outline).not.toBe('none');
        expect(focus.width).not.toBe('0px');
        await alice.screenshot({path: testInfo.outputPath(`load-older-${theme}-${viewport.width}.png`), fullPage: false});
      }
    }
    await alice.setViewportSize({width: 390, height: 844});
    const olderURL = '**/api/chat/conversations/*/messages?before=*';
    await alice.route(olderURL, route => route.fulfill({status: 503}));
    await loadOlder.click();
    await expect(alice.getByText('Could not load older messages.', {exact: true})).toBeVisible();
    await expect(alice.getByText('Older message 22', {exact: true})).toBeVisible();
    await alice.unroute(olderURL);
    let releaseResponse: (() => void) | undefined;
    let acknowledgeIntercept: (() => void) | undefined;
    const intercepted = new Promise<void>(resolve => { acknowledgeIntercept = resolve; });
    const heldResponse = new Promise<void>(resolve => { releaseResponse = resolve; });
    const historyRoute = async (route: import('@playwright/test').Route): Promise<void> => {
      if (!new URL(route.request().url()).searchParams.has('before')) {
        await route.continue();
        return;
      }
      acknowledgeIntercept?.();
      await heldResponse;
      await route.continue();
    };
    await alice.route('**/api/chat/conversations/*/messages?**', historyRoute);
    const clickRequest = alice.getByRole('button', {name: 'Retry older messages'}).click();
    await intercepted;
    const loadingButton = alice.getByRole('button', {name: 'Loading…'});
    await expect(loadingButton).toBeDisabled();
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(alice, theme);
      const loadingGeometry = await loadingButton.evaluate(button => {
        const bounds = button.getBoundingClientRect();
        const history = button.closest<HTMLElement>('.message-history')?.getBoundingClientRect();
        return {label: button.innerText, hasLoadingIcon: !!button.querySelector('zwei-icon[name="hourglass_top"]'), disabled: (button as HTMLButtonElement).disabled, bounds: bounds.toJSON(), history: history?.toJSON(), color: getComputedStyle(button.querySelector('.mdc-button__label') || button).color, border: getComputedStyle(button).borderTopColor};
      });
      expect(loadingGeometry.label).toContain('Loading');
      expect(loadingGeometry.hasLoadingIcon).toBe(true);
      expect(loadingGeometry.disabled).toBe(true);
      expect(loadingGeometry.bounds.left).toBeGreaterThanOrEqual((loadingGeometry.history?.left ?? 0) - 1);
      expect(loadingGeometry.bounds.right).toBeLessThanOrEqual((loadingGeometry.history?.right ?? 0) + 1);
      await alice.screenshot({path: testInfo.outputPath(`load-older-loading-${theme}-390.png`), fullPage: false});
    }
    releaseResponse?.();
    await clickRequest;
    await alice.unroute('**/api/chat/conversations/*/messages?**', historyRoute);
    await expect(loadOlder).toBeVisible();
    await expect(alice.getByText('Older message 02', {exact: true})).toBeVisible();
    await loadOlder.click();
    await expect(alice.getByText('Older message 01', {exact: true})).toBeVisible();
    await expect(alice.getByRole('button', {name: 'Load older messages'})).toHaveCount(0);
    for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
      await alice.setViewportSize(viewport);
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(alice, theme);
        const historyStart = await alice.locator('.message-history').evaluate(history => {
          history.scrollTop = 0;
          const first = history.querySelector<HTMLElement>('.message-bubble');
          const firstRect = first?.getBoundingClientRect();
          const historyRect = history.getBoundingClientRect();
          const composerRect = history.parentElement?.querySelector<HTMLElement>('.composer')?.getBoundingClientRect();
          const style = getComputedStyle(history);
          return {
            scrollTop: history.scrollTop, scrollHeight: history.scrollHeight, clientHeight: history.clientHeight,
            firstText: first?.innerText, firstTop: firstRect?.top, firstBottom: firstRect?.bottom,
            historyTop: historyRect.top, historyBottom: historyRect.bottom, composerTop: composerRect?.top,
            scrollWidth: history.scrollWidth, clientWidth: history.clientWidth,
            overflowY: style.overflowY, paddingBottom: style.paddingBottom,
          };
        });
        const startContext = `${theme}/${viewport.width}x${viewport.height} history start: ${JSON.stringify(historyStart)}`;
        expect(historyStart.scrollTop, startContext).toBe(0);
        expect(historyStart.firstText, startContext).toContain('Older message 01');
        expect(historyStart.firstTop, startContext).toBeGreaterThanOrEqual(historyStart.historyTop - 1);
        expect(historyStart.firstBottom, startContext).toBeLessThanOrEqual(historyStart.historyBottom + 1);
        expect(historyStart.historyBottom, startContext).toBeLessThanOrEqual((historyStart.composerTop ?? 0) + 1);
        expect(historyStart.scrollWidth, startContext).toBeLessThanOrEqual(historyStart.clientWidth + 1);
        expect(historyStart.overflowY, startContext).toBe('auto');
        await alice.screenshot({path: testInfo.outputPath(`load-older-history-start-${theme}-${viewport.width}x${viewport.height}.png`), fullPage: false});

        const historyEnd = await alice.locator('.message-history').evaluate(history => {
          history.scrollTop = history.scrollHeight;
          const bubbles = history.querySelectorAll<HTMLElement>('.message-bubble');
          const last = bubbles.item(bubbles.length - 1);
          const lastRect = last?.getBoundingClientRect();
          const historyRect = history.getBoundingClientRect();
          const composerRect = history.parentElement?.querySelector<HTMLElement>('.composer')?.getBoundingClientRect();
          const style = getComputedStyle(history);
          return {
            scrollTop: history.scrollTop, scrollHeight: history.scrollHeight, clientHeight: history.clientHeight,
            scrollWidth: history.scrollWidth, clientWidth: history.clientWidth,
            lastText: last?.innerText, lastTop: lastRect?.top, lastBottom: lastRect?.bottom,
            historyTop: historyRect.top, historyBottom: historyRect.bottom, composerTop: composerRect?.top,
            overflowY: style.overflowY, paddingBottom: style.paddingBottom,
          };
        });
        const endContext = `${theme}/${viewport.width}x${viewport.height} history end: ${JSON.stringify(historyEnd)}`;
        expect(historyEnd.scrollTop, endContext).toBeGreaterThan(0);
        expect(historyEnd.scrollWidth, endContext).toBeLessThanOrEqual(historyEnd.clientWidth + 1);
        expect(historyEnd.lastText, endContext).toContain('Older message 41');
        expect(historyEnd.lastTop, endContext).toBeGreaterThanOrEqual(historyEnd.historyTop - 1);
        expect(historyEnd.lastBottom, endContext).toBeLessThanOrEqual(historyEnd.historyBottom + 1);
        expect(historyEnd.lastBottom, endContext).toBeLessThanOrEqual((historyEnd.composerTop ?? 0) - 1);
        expect(historyEnd.historyBottom, endContext).toBeLessThanOrEqual((historyEnd.composerTop ?? 0) + 1);
        expect(historyEnd.overflowY, endContext).toBe('auto');
        console.log(`HISTORY_GEOMETRY ${JSON.stringify({theme, viewport, start: historyStart, end: historyEnd})}`);
        await alice.screenshot({path: testInfo.outputPath(`load-older-end-of-history-${theme}-${viewport.width}x${viewport.height}.png`), fullPage: false});
      }
    }
  } finally {
    await Promise.allSettled([context.close(), bobContext.close()]);
  }
});

test('a departed member quarantines private group UI after a newer revision and retries a failed projection', async ({browser}, testInfo) => {
  test.setTimeout(120_000);
  // Acceptance matrix: failed quarantine -> authorized 404 recovery; light/dark x 1440x900/390x844.
  // At every error checkpoint private history, selection, details and actions stay absent; retry is reachable.
  const ownerEmail = uniqueEmail('departure-owner');
  const memberEmail = uniqueEmail('departure-member');
  const ownerContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const memberContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const owner = await ownerContext.newPage();
  const member = await memberContext.newPage();
  let groupID = '';
  let releaseLeave = (): void => {};
  let releaseProjection = (): void => {};
  let failProjection = false;
  const leaveGate = new Promise<void>(resolve => { releaseLeave = resolve; });
  const projectionGate = new Promise<void>(resolve => { releaseProjection = resolve; });
  let signalProjection = (): void => {};
  const projectionPending = new Promise<void>(resolve => { signalProjection = resolve; });
  let leaveStarted = (): void => {};
  const leavePending = new Promise<void>(resolve => { leaveStarted = resolve; });
  try {
    await Promise.all([installDeterministicGroupMedia(owner, '#b84a3a'), installDeterministicGroupMedia(member, '#2563eb')]);
    // Delay only the removal notification: the real server and all other frames remain live.
    // A removal frame may precede the HTTP response, so the test must not depend on that ordering.
    await member.routeWebSocket('**/ws/v4?ticket=*', socket => {
      const server = socket.connectToServer();
      server.onMessage(message => {
        if (typeof message === 'string') {
          let event: unknown;
          try { event = JSON.parse(message); } catch { /* Forward non-JSON frames. */ }
          if (isRecord(event) && event.type === 'group.membership.changed' && isRecord(event.payload)
            && event.payload.conversation_id === groupID && event.payload.deleted === true) return;
        }
        socket.send(message);
      });
    });
    await register(owner, ownerEmail, 'Owner');
    await register(member, memberEmail, 'Member');
    await Promise.all([waitForLiveConnection(owner), waitForLiveConnection(member)]);
    const ownerToken = await authenticatedToken(ownerContext, ownerEmail, 'departure-owner');
    const memberID = await userID(ownerContext, ownerToken, memberEmail);
    await owner.getByRole('button', {name: 'Start a conversation'}).click();
    await owner.getByRole('button', {name: 'New group'}).click();
    await owner.getByLabel('Group name').fill('Departure quarantine group');
    const createResponse = owner.waitForResponse(response => response.url().endsWith('/api/chat/groups') && response.request().method() === 'POST');
    await owner.locator('.group-create-card').getByRole('button', {name: 'Create group'}).click();
    const created = await createResponse;
    expect(created.status()).toBe(201);
    groupID = (await created.json() as {id: string}).id;
    await owner.getByRole('button', {name: 'Add person', exact: true}).click();
    await owner.getByLabel('Find a person').fill(memberEmail);
    await owner.getByRole('option', {name: new RegExp(memberEmail)}).click();
    await owner.getByRole('button', {name: 'Add member'}).click();
    const memberRow = owner.locator('.group-members li').filter({has: owner.locator('strong').getByText('Member', {exact: true})});
    await expect(memberRow).toBeVisible();
    await reloadSession(member);
    await waitForLiveConnection(member);
    await member.locator('.person-option').filter({hasText: 'Departure quarantine group'}).click();
    await owner.locator('.group-manager-heading button').click();
    await owner.getByPlaceholder('Write a message…').fill('Private departure history');
    await owner.getByRole('button', {name: 'Send message'}).click();
    await expect(member.getByRole('region', {name: 'Message history'}).getByText('Private departure history')).toBeVisible();
    await member.getByPlaceholder('Write a message…').fill('Private departure reply');
    await member.getByRole('button', {name: 'Send message'}).click();
    await expect(member.getByText('Private departure reply')).toBeVisible();

    const memberURL = `${chatBase}/api/chat/groups/${groupID}/members/${memberID}`;
    const authHeaders = {Authorization: `${ownerToken.token_type} ${ownerToken.access_token}`};
    const promoted = await ownerContext.request.patch(memberURL, {headers: authHeaders, data: {role: 'admin'}});
    expect(promoted.status()).toBe(200);
    await expect(member.getByRole('button', {name: 'Manage group'})).toBeVisible({timeout: 10_000});

    await owner.getByRole('button', {name: 'Join or start group audio call'}).click();
    await member.getByRole('button', {name: 'Join call'}).click();
    await Promise.all([owner, member].map(async page => {
      await expect(page.locator('.group-call-panel')).toContainText('2 participants in the group call.', {timeout: 10_000});
      await expect(page.getByRole('button', {name: 'Show messages', exact: true})).toBeVisible();
      await page.getByRole('button', {name: 'Show messages', exact: true}).click();
      await expect(page.getByRole('region', {name: 'Message history'})).toBeVisible();
      await expect(page.getByRole('textbox', {name: 'Message', exact: true})).toBeVisible();
      await page.getByRole('button', {name: 'Focus call', exact: true}).click();
      await expect(page.getByRole('region', {name: 'Message history'})).toBeHidden();
      if (page === member) {
        await page.setViewportSize({width: 390, height: 844});
        await page.getByRole('button', {name: 'Group members', exact: true}).click();
        const members = page.getByRole('region', {name: 'Group members online status'});
        await expect(members).toBeInViewport({ratio: 1});
        await members.getByRole('button', {name: 'Close member list'}).click();
        await page.setViewportSize({width: 1440, height: 900});
      }
      await expect(page.getByRole('button', {name: 'Leave or end group call'})).toBeVisible();
    await page.getByRole('button', {name: 'More call options'}).click();
      await expect(page.locator('.group-call-support').getByRole('button', {name: 'Copy support reference'})).toBeVisible();
    }));
    await owner.waitForTimeout(2_000);
    await owner.getByRole('button', {name: 'Leave or end group call'}).click({force: true});
    await owner.getByRole('dialog', {name: 'Leave or end group call?'}).getByRole('button', {name: 'End for everyone'}).click();
    await expect(owner.locator('dialog.grove-confirm').getByRole('button', {name: 'Cancel'})).toBeFocused();
    await owner.locator('dialog.grove-confirm').locator('.confirm-action').click();
    await expect(owner.locator('.group-call-terminal .call-terminal-message')).toHaveText('Group call ended.');
    await expect(member.locator('.group-call-terminal .call-terminal-message')).toHaveText('Group call ended.');
    await expect(owner.locator('.group-call-terminal').getByRole('button', {name: 'Copy support reference'})).toBeVisible();
    await expect(member.locator('.group-call-terminal').getByRole('button', {name: 'Copy support reference'})).toBeVisible();
    const endedActiveCallTracks = await Promise.all([owner, member].map(page => page.evaluate(() => {
      const tracks = (window as Window & {__groupLocalTracks?: MediaStreamTrack[]}).__groupLocalTracks ?? [];
      return tracks.length > 0 && tracks.every(track => track.readyState === 'ended');
    })));
    expect(endedActiveCallTracks).toEqual([true, true]);

    await owner.getByRole('button', {name: 'Join or start group audio call'}).click();
    await member.getByRole('button', {name: 'Join call'}).click();
    await Promise.all([owner, member].map(page => expect(page.locator('.group-call-panel')).toContainText('2 participants in the group call.', {timeout: 10_000})));

    // Demote while the member's own leave HTTP is held.
    await member.getByRole('button', {name: 'Minimize group call'}).click();
    await member.getByRole('button', {name: 'Manage group'}).click();
    await expect(member.getByRole('button', {name: 'Leave group'})).toBeVisible();
    await member.route(`**/api/chat/groups/${groupID}/leave`, async route => {
      leaveStarted();
      await leaveGate;
      await route.continue();
    });
    await member.route(`**/api/chat/groups/${groupID}`, async route => {
        if (route.request().method() === 'GET' && failProjection) {
          signalProjection();
          await projectionGate;
          await route.fulfill({status: 500, contentType: 'application/json', body: '{"error":"temporary projection failure"}'});
      } else await route.continue();
    });
    const leaveResponse = member.waitForResponse(response => response.url().endsWith(`/api/chat/groups/${groupID}/leave`) && response.request().method() === 'POST');
    await member.getByRole('button', {name: 'Leave group'}).click();
    await expect(member.locator('dialog.grove-confirm').getByRole('button', {name: 'Cancel'})).toBeFocused();
    await member.locator('dialog.grove-confirm').locator('.confirm-action').click();
    await leavePending;
    const revisionResponse = member.waitForResponse(response => response.url().endsWith(`/api/chat/groups/${groupID}`) && response.request().method() === 'GET' && response.status() === 200);
    const demoted = await ownerContext.request.patch(memberURL, {headers: authHeaders, data: {role: 'member'}});
    expect(demoted.status()).toBe(200);
    const advanced = await revisionResponse;
    const projection = await advanced.json() as {membership_revision: number};
    expect(projection.membership_revision).toBeGreaterThan((await promoted.json() as {membership_revision: number}).membership_revision);
    await expect(member.locator('.group-call-terminal')).toContainText('Group call ended.', {timeout: 10_000});
    await expect(member.locator('.group-call-panel')).toHaveCount(0);
    await expect(owner.locator('.group-call-panel')).toHaveCount(0);
    await expect(member.locator('audio[groupRemoteAudio]')).toHaveCount(0);
    await expect.poll(() => member.evaluate(() => {
      const tracks = (window as Window & {__groupLocalTracks?: MediaStreamTrack[]}).__groupLocalTracks ?? [];
      return tracks.length > 0 && tracks.every(track => track.readyState === 'ended');
    }), {timeout: 10_000}).toBeTruthy();
    await expect.poll(() => owner.evaluate(() => {
      const tracks = (window as Window & {__groupLocalTracks?: MediaStreamTrack[]}).__groupLocalTracks ?? [];
      return tracks.length > 0 && tracks.every(track => track.readyState === 'ended');
    }), {timeout: 10_000}).toBeTruthy();
    await member.screenshot({path: testInfo.outputPath('departure-quarantine-active-call-terminated-light-1440.png'), fullPage: false});
    await expect(member.getByRole('button', {name: 'Manage group'})).toHaveCount(0);
    await expect(member.getByRole('heading', {name: 'Departure quarantine group'})).toHaveCount(0);
    await expect(member.locator('.person-option').filter({hasText: 'Departure quarantine group'})).toHaveCount(0);
    await expect(member.locator('.message-history')).toHaveCount(0);
    await expect(member.getByText('Private departure history')).toHaveCount(0);
    await expect(member.getByText('Private departure reply')).toHaveCount(0);
    await expect(member.locator('.group-manager, .group-members, .member-actions')).toHaveCount(0);
    await expect(member.getByRole('button', {name: 'Join or start group audio call'})).toHaveCount(0);
    await expect(member.locator('.group-call-panel')).toHaveCount(0);
    await expect(member.locator('.group-call-terminal')).toContainText('Group call ended.');
    await expect(owner.locator('.group-call-panel')).toHaveCount(0);
    await expect(member.locator('.composer textarea')).toBeDisabled();
    await expect.poll(() => member.evaluate(() => {
      const tracks = (window as Window & {__groupLocalTracks?: MediaStreamTrack[]}).__groupLocalTracks ?? [];
      return tracks.length > 0 && tracks.every(track => track.readyState === 'ended');
    }), {timeout: 10_000}).toBeTruthy();
    await expect.poll(() => owner.evaluate(() => {
      const tracks = (window as Window & {__groupLocalTracks?: MediaStreamTrack[]}).__groupLocalTracks ?? [];
      return tracks.length > 0 && tracks.every(track => track.readyState === 'ended');
    }), {timeout: 10_000}).toBeTruthy();
    await expect(member.getByRole('status').filter({hasText: 'Checking group access'})).toBeVisible();
    failProjection = true;
    releaseLeave();
    expect((await leaveResponse).status()).toBe(204);
    await projectionPending;
    await expect(member.getByRole('status').filter({hasText: 'Checking group access'})).toBeVisible();
    await expect(member.getByText('Private departure history')).toHaveCount(0);
    await expect(member.locator('.composer textarea')).toBeDisabled();
    await member.setViewportSize({width: 390, height: 844});
    await setTheme(member, 'light');
    const pendingStatus = member.getByRole('status').filter({hasText: 'Checking group access'});
    const pendingContrast = await measureRenderedTextContrast(pendingStatus);
    expect(pendingContrast.ratio, `light mobile pending-access contrast: ${JSON.stringify(pendingContrast)}`).toBeGreaterThanOrEqual(4.5);
    const pendingRect = await pendingStatus.boundingBox();
    const pendingSurface = await pendingStatus.evaluate(element => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return {left: rect.left, right: rect.right, border: style.borderTopWidth, padding: style.paddingLeft, background: style.backgroundColor};
    });
    expect(pendingSurface.left, JSON.stringify(pendingSurface)).toBeGreaterThanOrEqual(8);
    expect(pendingSurface.border, JSON.stringify(pendingSurface)).not.toBe('0px');
    expect(pendingSurface.padding, JSON.stringify(pendingSurface)).toBe('14px');
    expect(pendingSurface.background, JSON.stringify(pendingSurface)).not.toBe('rgba(0, 0, 0, 0)');
    expect(pendingRect?.x).toBeGreaterThanOrEqual(0);
    expect((pendingRect?.x ?? 390) + (pendingRect?.width ?? 390)).toBeLessThanOrEqual(391);
    await member.screenshot({path: testInfo.outputPath('departure-quarantine-pending-light-390.png'), fullPage: false});
    releaseProjection();
    const alert = member.getByRole('alert').filter({hasText: 'The group is hidden until access is verified'});
    await expect(alert).toContainText('hidden until access is verified', {timeout: 10_000});
    for (const theme of ['light', 'dark'] as const) {
      for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
        await member.setViewportSize(viewport);
        await setTheme(member, theme);
        await expect(member.locator('.person-option').filter({hasText: 'Departure quarantine group'})).toHaveCount(0);
        await expect(member.getByRole('heading', {name: 'Departure quarantine group'})).toHaveCount(0);
        await expect(member.getByRole('region', {name: 'Message history'})).toHaveCount(0);
        await expect(member.getByText('Private departure history')).toHaveCount(0);
        await expect(member.getByText('Private departure reply')).toHaveCount(0);
        await expect(member.locator('.group-manager, .group-members, .member-actions')).toHaveCount(0);
        await expect(member.getByRole('button', {name: 'Manage group'})).toHaveCount(0);
        await expect(member.getByRole('button', {name: 'Join or start group audio call'})).toHaveCount(0);
        await expect(member.getByRole('button', {name: 'Leave group'})).toHaveCount(0);
        await expect(member.getByLabel('Message composer', {exact: true})).toHaveCount(0);
        await expect(member.locator('.composer textarea')).toBeDisabled();
        await expect(alert).toBeVisible();
        const emptyDescription = member.locator('.chat-empty p');
        await expect(emptyDescription).toBeVisible();
        const emptyContrast = await measureRenderedTextContrast(emptyDescription);
        expect(emptyContrast.ratio, `${theme} ${viewport.width}px empty-chat description contrast: ${JSON.stringify(emptyContrast)}`).toBeGreaterThanOrEqual(4.5);
        const refresh = alert.getByRole('button', {name: 'Refresh chats'});
        await expect(refresh).toBeVisible();
        await expect(refresh).toBeEnabled();
        const contrast = await measureRenderedTextContrast(refresh);
        expect(contrast.ratio, `${theme} ${viewport.width}px retry contrast: ${JSON.stringify(contrast)}`).toBeGreaterThanOrEqual(4.5);
        const geometry = await alert.evaluate(element => {
          const rect = element.getBoundingClientRect();
          const button = element.querySelector('button')?.getBoundingClientRect();
          return {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, button: button && {left: button.left, right: button.right, top: button.top, bottom: button.bottom}, width: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, height: window.innerHeight};
        });
        expect(geometry.width, JSON.stringify({theme, viewport, geometry})).toBeLessThanOrEqual(geometry.clientWidth + 1);
        expect(geometry.left).toBeGreaterThanOrEqual(0);
        expect(geometry.right).toBeLessThanOrEqual(viewport.width + 1);
        expect(geometry.top).toBeGreaterThanOrEqual(0);
        expect(geometry.bottom).toBeLessThanOrEqual(geometry.height + 1);
        expect(geometry.button?.left).toBeGreaterThanOrEqual(geometry.left - 1);
        expect(geometry.button?.right).toBeLessThanOrEqual(geometry.right + 1);
        await member.screenshot({path: testInfo.outputPath(`departure-quarantine-error-${theme}-${viewport.width}.png`), fullPage: false});
        if (viewport.width === 390) {
          await refresh.focus();
          await member.keyboard.press('Shift+Tab');
          await member.keyboard.press('Tab');
          await expect(refresh).toBeFocused();
          const focus = await refresh.evaluate(button => getComputedStyle(button).outlineStyle);
          expect(focus).not.toBe('none');
          await member.screenshot({path: testInfo.outputPath(`departure-quarantine-retry-focus-${theme}-390.png`), fullPage: false});
        }
      }
    }
    failProjection = false;
    await member.getByRole('button', {name: 'Back to chats'}).click();
    await expect(member.locator('.conversation-rail')).toBeVisible();
    await expect(member.locator('.chat-panel')).toBeHidden();
    const railAlert = member.locator('aside.conversation-rail app-notice .app-notice[role="alert"]');
    await expect(railAlert).toContainText('hidden until access is verified');
    await expect(railAlert.getByRole('button', {name: 'Refresh chats'})).toBeVisible();
    await member.screenshot({path: testInfo.outputPath('departure-quarantine-rail-retry-dark-390.png'), fullPage: false});
    const retry = member.waitForResponse(response => response.url().endsWith(`/api/chat/groups/${groupID}`) && response.request().method() === 'GET');
    await railAlert.getByRole('button', {name: 'Refresh chats'}).click();
    expect((await retry).status()).toBe(404);
    await expect(railAlert).toHaveCount(0);
    await expect(member.locator('.person-option').filter({hasText: 'Departure quarantine group'})).toHaveCount(0);
    await expect(member.getByText('Private departure history')).toHaveCount(0);
    await expect(member.locator('.conversation-rail')).toBeVisible();
    const railSearchLabel = member.locator('.search-field .mdc-floating-label');
    await expect(railSearchLabel).toBeVisible();
    await expect.poll(async () => {
      const label = await railSearchLabel.boundingBox();
      const icon = await member.locator('.search-field zwei-icon').boundingBox();
      return label && icon ? label.x >= icon.x + icon.width : false;
    }, {message: 'Recovered rail search label must not overlap its icon'}).toBe(true);
    await member.screenshot({path: testInfo.outputPath('departure-quarantine-recovered-404-dark-390.png'), fullPage: false});
  } finally {
    releaseLeave();
    releaseProjection();
    await Promise.allSettled([ownerContext.close(), memberContext.close()]);
  }
});

test('manages a group through authorized UI states', async ({browser}, testInfo) => {
  test.setTimeout(240_000);
  const ownerEmail = uniqueEmail('group-ui-owner');
  const memberEmail = uniqueEmail('group-ui-member');
  const removedEmail = uniqueEmail('group-ui-removed');
  const ownerContext = await browser.newContext({viewport: {width: 2560, height: 1440}});
  const memberContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const owner = await ownerContext.newPage();
  const member = await memberContext.newPage();

  try {
    await register(owner, ownerEmail, 'Owner');
    await register(member, memberEmail, 'Member');
    const removedContext = await browser.newContext();
    const removed = await removedContext.newPage();
    await register(removed, removedEmail, 'Removed');
    await removedContext.close();
    await Promise.all([waitForLiveConnection(owner), waitForLiveConnection(member)]);

     await expect(owner.getByText('Your messages, your space')).toBeVisible();
     await expect(owner.getByLabel('Message composer disabled until a conversation is selected')).toBeVisible();
     await owner.getByRole('button', {name: 'Start a conversation'}).click();
     await owner.getByRole('button', {name: 'New group'}).click();
     const createCard = owner.locator('.group-create-card');
     const groupNameInput = createCard.getByLabel('Group name');
     const createButton = createCard.getByRole('button', {name: 'Create group'});
     // Create-form acceptance matrix: empty, whitespace validation, and filled × both themes × four widths.
     // Only the existing submission below creates a group.
     for (const theme of ['light', 'dark'] as const) {
       await setTheme(owner, theme);
       for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
         await owner.setViewportSize(viewport);
         for (const state of ['empty', 'validation', 'filled'] as const) {
           await groupNameInput.fill(state === 'validation' ? '   ' : state === 'filled' ? 'Browser acceptance group' : '');
           if (state === 'validation') {
             await createButton.click();
             await expect(createCard.getByRole('alert')).toHaveText('Enter a group name.');
             await expect(owner.getByRole('heading', {name: 'New group'})).toBeVisible();
           } else if (state === 'empty') {
             expect(await groupNameInput.evaluate(input => (input as HTMLInputElement).validity.valueMissing)).toBe(true);
           } else {
             await expect(groupNameInput).toHaveValue('Browser acceptance group');
           }
           await groupNameInput.focus();
           await owner.keyboard.press('Tab');
           await owner.keyboard.press('Shift+Tab');
           await expect(groupNameInput).toBeFocused();
           const geometry = await createCard.evaluate(card => {
             const panel = card.closest<HTMLElement>('.group-create-panel');
             const heading = card.querySelector<HTMLElement>('h2');
             const input = card.querySelector<HTMLInputElement>('input');
             const actions = card.querySelector<HTMLElement>('.group-create-actions');
             const buttons = Array.from(actions?.querySelectorAll<HTMLButtonElement>('button') ?? []);
             if (!panel || !heading || !input || !actions || buttons.length !== 2) throw new Error('Create-group card controls missing');
             const rect = (element: Element) => {
               const box = element.getBoundingClientRect();
               return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height};
             };
             const style = getComputedStyle(card);
             const inputStyle = getComputedStyle(input);
             return {
               panel: rect(panel), card: rect(card), heading: rect(heading), input: rect(input), actions: rect(actions),
               buttons: buttons.map(rect), documentWidth: document.documentElement.scrollWidth,
               viewportWidth: document.documentElement.clientWidth, viewportHeight: window.innerHeight,
               surface: style.backgroundColor, borderWidth: style.borderTopWidth, borderStyle: style.borderTopStyle,
               inputSurface: inputStyle.backgroundColor, inputBorder: inputStyle.borderTopWidth,
               focus: {style: inputStyle.outlineStyle, width: inputStyle.outlineWidth, offset: inputStyle.outlineOffset},
             };
           });
           const context = `${theme}/${viewport.width}px group create ${state}: ${JSON.stringify(geometry)}`;
           expect(geometry.documentWidth, context).toBeLessThanOrEqual(geometry.viewportWidth + 1);
           expect(geometry.card.left, context).toBeGreaterThanOrEqual(geometry.panel.left - 1);
           expect(geometry.card.right, context).toBeLessThanOrEqual(geometry.panel.right + 1);
           expect(geometry.card.bottom, context).toBeLessThanOrEqual(geometry.viewportHeight + 1);
           expect(geometry.heading.top, context).toBeGreaterThanOrEqual(geometry.card.top);
           expect(geometry.heading.bottom, context).toBeLessThanOrEqual(geometry.input.top);
           expect(geometry.input.left, context).toBeGreaterThanOrEqual(geometry.card.left);
           expect(geometry.input.right, context).toBeLessThanOrEqual(geometry.card.right + 1);
           expect(geometry.input.bottom, context).toBeLessThanOrEqual(geometry.actions.top);
           expect(geometry.buttons, context).toHaveLength(2);
           for (const button of geometry.buttons) {
             expect(button.width, context).toBeGreaterThan(0);
             expect(button.height, context).toBeGreaterThanOrEqual(40);
             expect(button.left, context).toBeGreaterThanOrEqual(geometry.card.left);
             expect(button.right, context).toBeLessThanOrEqual(geometry.card.right + 1);
             expect(button.top, context).toBeGreaterThanOrEqual(geometry.actions.top - 1);
             expect(button.bottom, context).toBeLessThanOrEqual(geometry.card.bottom + 1);
           }
           expect(geometry.buttons[0].right, context).toBeLessThanOrEqual(geometry.buttons[1].left);
            expect(geometry.borderStyle, context).toBe('solid');
            expect(Number.parseFloat(geometry.borderWidth), context).toBeGreaterThan(0);
            expect(Number.parseFloat(geometry.inputBorder), context).toBeGreaterThan(0);
            expect(geometry.surface, context).toBe(theme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(32, 44, 42)');
            expect(geometry.inputSurface, context).toBe(theme === 'light' ? 'rgb(244, 246, 239)' : 'rgb(23, 31, 30)');
            const expectedBorder = theme === 'light' ? 'rgb(54, 121, 91)' : 'rgb(166, 229, 196)';
            await expect(createCard.locator('button[type=submit]')).toHaveCSS('background-color', 'rgb(166, 229, 196)');
            const borderColors = await createCard.evaluate(card => ({
              card: getComputedStyle(card).borderTopColor,
              input: getComputedStyle(card.querySelector('input') ?? card).borderTopColor,
            }));
            expect(borderColors, context).toEqual({card: expectedBorder, input: expectedBorder});
           expect(geometry.focus.style, context).not.toBe('none');
           expect(Number.parseFloat(geometry.focus.width), context).toBeGreaterThan(0);
           const focusInset = Number.parseFloat(geometry.focus.width) + Number.parseFloat(geometry.focus.offset);
           expect(geometry.input.left - focusInset, context).toBeGreaterThanOrEqual(geometry.card.left - 1);
           expect(geometry.input.right + focusInset, context).toBeLessThanOrEqual(geometry.card.right + 1);
           expect(geometry.input.bottom + focusInset, context).toBeLessThanOrEqual(geometry.actions.top);
            for (const text of [createCard.locator('h2'), createCard.locator('label'), createCard.locator('.group-create-actions button').first()]) {
              const contrast = await measureRenderedTextContrastAtSurface(text);
              expect(contrast.ratio, `${context} text contrast: ${JSON.stringify(contrast)}`).toBeGreaterThanOrEqual(4.5);
            }
            if (state === 'empty') {
              const placeholderContrast = await measureRenderedTextContrastAtSurface(groupNameInput, '::placeholder');
              expect(placeholderContrast.opacity, `${context} placeholder opacity: ${JSON.stringify(placeholderContrast)}`).toBe(1);
              expect(placeholderContrast.ratio, `${context} placeholder contrast: ${JSON.stringify(placeholderContrast)}`).toBeGreaterThanOrEqual(4.5);
            }
            if (state === 'validation') {
              const validationError = createCard.getByRole('alert');
              const errorContrast = await measureRenderedTextContrastAtSurface(validationError);
              expect(errorContrast.ratio, `${context} validation contrast: ${JSON.stringify(errorContrast)}`).toBeGreaterThanOrEqual(4.5);
            }
           await owner.screenshot({path: testInfo.outputPath(`group-create-${state}-${theme}-${viewport.width}.png`), fullPage: false});
            if (state === 'validation') {
              await createCard.getByRole('button', {name: 'Cancel'}).click();
              await expect(createCard).toHaveCount(0);
              await owner.locator('.new-group-button').click();
              await owner.getByRole('button', {name: 'New group'}).click();
              await expect(createCard.getByRole('alert')).toHaveCount(0);
           }
         }
         await owner.emulateMedia({reducedMotion: 'reduce'});
         expect(await owner.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true);
         const reducedMotion = await createCard.evaluate(card => {
           const style = getComputedStyle(card.querySelector('input') ?? card);
           return {transition: style.transitionDuration, animation: style.animationDuration};
         });
         expect(reducedMotion.transition.split(',').every(duration => Number.parseFloat(duration) <= .01), JSON.stringify(reducedMotion)).toBe(true);
         expect(reducedMotion.animation.split(',').every(duration => Number.parseFloat(duration) <= .01), JSON.stringify(reducedMotion)).toBe(true);
         await owner.emulateMedia({reducedMotion: null});
       }
     }
     await owner.setViewportSize({width: 2560, height: 1440});
     await setTheme(owner, 'dark');
     await owner.getByLabel('Group name').fill('Browser acceptance group');
    const createResponse = owner.waitForResponse(response => response.url().endsWith('/api/chat/groups') && response.request().method() === 'POST');
    await owner.locator('.group-create-card').getByRole('button', {name: 'Create group'}).click();
    const created = await createResponse;
    expect(created.status()).toBe(201);
    const groupID = (await created.json() as {id: string}).id;
    await expect(owner.getByRole('heading', {name: 'Browser acceptance group'})).toBeVisible();
    await expect(owner.locator('.group-members > li')).toHaveCount(1);
    const ownerOnlyRow = owner.locator('.group-members > li').filter({hasText: 'Owner'});
    await expect(ownerOnlyRow.locator('.member-actions')).toHaveCount(0);
    expect((await ownerOnlyRow.boundingBox())?.height ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(70);
     await expect(owner.getByText('No messages yet.', {exact: true})).toBeVisible();
    await expect(owner.locator('.composer')).toBeHidden();
    for (const theme of ['dark', 'light'] as const) {
      for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
        await owner.setViewportSize(viewport);
        await setTheme(owner, theme);
        await openGroupSettings(owner);
        await expect(owner.locator('.group-members > li')).toHaveCount(1);
        const ownerOnlyGeometry = await ownerOnlyRow.evaluate(row => {
          const rowRect = row.getBoundingClientRect();
          const identityRect = row.querySelector('.member-identity')?.getBoundingClientRect();
          return {height: rowRect.height, top: rowRect.top, bottom: rowRect.bottom, identityBottom: identityRect?.bottom, actionCount: row.querySelectorAll('.member-action-button').length, documentWidth: document.documentElement.scrollWidth, viewportWidth: document.documentElement.clientWidth};
        });
        expect(ownerOnlyGeometry.height).toBeLessThanOrEqual(70);
        expect(ownerOnlyGeometry.identityBottom).toBeLessThanOrEqual(ownerOnlyGeometry.bottom + 1);
        expect(ownerOnlyGeometry.actionCount).toBe(0);
        expect(ownerOnlyGeometry.top).toBeGreaterThanOrEqual(0);
        expect(ownerOnlyGeometry.bottom).toBeLessThanOrEqual(viewport.height);
        expect(ownerOnlyGeometry.documentWidth).toBeLessThanOrEqual(ownerOnlyGeometry.viewportWidth + 1);
        await owner.screenshot({path: testInfo.outputPath(`group-settings-owner-only-${theme}-${viewport.width}.png`), fullPage: false});
        if (viewport.width === 390) {
          const settingsPanel = owner.locator('.group-settings-panel');
          const ownerOnlyEnd = await settingsPanel.evaluate(element => {
            const panel = element as HTMLElement;
            panel.scrollTop = panel.scrollHeight;
            const panelRect = panel.getBoundingClientRect();
            const managerRect = panel.closest<HTMLElement>('.group-manager')?.getBoundingClientRect();
            const access = panel.querySelector<HTMLElement>('.group-danger-zone');
            const accessRect = access?.getBoundingClientRect();
            const buttons = Array.from(access?.querySelectorAll<HTMLElement>('button') ?? []).map(button => {
              const rect = button.getBoundingClientRect();
              return {label: button.innerText.trim(), top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width, height: rect.height, disabled: (button as HTMLButtonElement).disabled};
            });
            return {
              panel: {top: panelRect.top, bottom: panelRect.bottom, scrollTop: panel.scrollTop, scrollHeight: panel.scrollHeight, clientHeight: panel.clientHeight},
              manager: managerRect ? {top: managerRect.top, bottom: managerRect.bottom, left: managerRect.left, right: managerRect.right} : undefined,
              access: accessRect ? {top: accessRect.top, bottom: accessRect.bottom} : undefined,
              buttons,
              document: {scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, viewportHeight: window.innerHeight},
            };
          });
          expect(ownerOnlyEnd.panel.scrollTop + ownerOnlyEnd.panel.clientHeight).toBeGreaterThanOrEqual(ownerOnlyEnd.panel.scrollHeight - 1);
          expect(ownerOnlyEnd.manager).toBeDefined();
          expect(ownerOnlyEnd.manager?.top).toBeGreaterThanOrEqual(0);
          expect(ownerOnlyEnd.manager?.bottom).toBeLessThanOrEqual(ownerOnlyEnd.document.viewportHeight + 1);
          expect(ownerOnlyEnd.manager?.left).toBeGreaterThanOrEqual(0);
          expect(ownerOnlyEnd.manager?.right).toBeLessThanOrEqual(ownerOnlyEnd.document.clientWidth + 1);
          expect(ownerOnlyEnd.access?.top).toBeGreaterThanOrEqual(ownerOnlyEnd.panel.top - 1);
          expect(ownerOnlyEnd.access?.bottom).toBeLessThanOrEqual(ownerOnlyEnd.panel.bottom + 1);
          expect(ownerOnlyEnd.buttons.map(button => button.label)).toEqual(['Leave group', 'Delete group']);
          expect(ownerOnlyEnd.buttons.every(button => !button.disabled && button.height >= 44 && button.top >= ownerOnlyEnd.panel.top - 1 && button.bottom <= ownerOnlyEnd.panel.bottom + 1 && button.bottom <= ownerOnlyEnd.document.viewportHeight + 1), JSON.stringify(ownerOnlyEnd)).toBeTruthy();
          expect(ownerOnlyEnd.document.scrollWidth).toBeLessThanOrEqual(ownerOnlyEnd.document.clientWidth + 1);
          await expect(owner.getByRole('button', {name: 'Leave group'})).toBeVisible();
          await expect(owner.getByRole('button', {name: 'Delete group'})).toBeVisible();
          await owner.screenshot({path: testInfo.outputPath(`group-settings-owner-only-${theme}-390-end.png`), fullPage: false});
          await settingsPanel.evaluate(element => { (element as HTMLElement).scrollTop = 0; });
        }
      }
    }
    await owner.setViewportSize({width: 2560, height: 1440});
    await setTheme(owner, 'dark');
    await owner.screenshot({path: testInfo.outputPath('group-selected-dark-desktop.png'), fullPage: false});
    await workspaceTheme(owner, 'light');
    await expect(owner.locator('html')).toHaveClass(/light-theme/);
    await owner.getByRole('button', {name: 'Start a conversation'}).click();
    await owner.getByRole('button', {name: 'New group'}).click();
    const groupCreation = owner.getByRole('heading', {name: 'New group'});
    await expect(groupCreation).toBeVisible();
    await expect(owner.getByLabel('Message composer')).toHaveCount(0);
    const lightGroupButton = await owner.locator('.new-group-button').evaluate(element => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const channel = (color: string): number[] => color.match(/\d+(?:\.\d+)?/g)?.slice(0, 3).map(Number) ?? [];
      const luminance = (color: string): number => channel(color).map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
      const background = luminance(style.backgroundColor);
      const foreground = luminance(style.color);
      return {background: style.backgroundColor, color: style.color, contrast: (Math.max(background, foreground) + .05) / (Math.min(background, foreground) + .05), left: rect.left, right: rect.right, viewport: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth};
    });
    expect(lightGroupButton.background).not.toBe('rgb(0, 0, 0)');
    expect(lightGroupButton.contrast).toBeGreaterThanOrEqual(4.5);
    expect(lightGroupButton.left).toBeGreaterThanOrEqual(0);
    expect(lightGroupButton.right).toBeLessThanOrEqual(lightGroupButton.viewport + 1);
    expect(lightGroupButton.scrollWidth).toBeLessThanOrEqual(lightGroupButton.viewport);
    const lightCreationSurface = await owner.locator('.group-create-card').evaluate(element => {
      const panel = element.parentElement;
      const input = element.querySelector('input');
      return {card: getComputedStyle(element).backgroundColor, panel: panel ? getComputedStyle(panel).backgroundColor : '', input: input ? getComputedStyle(input).backgroundColor : '', text: getComputedStyle(element).color};
    });
    expect(lightCreationSurface.panel).toBe('rgb(244, 246, 239)');
    expect(lightCreationSurface.card).toBe('rgb(255, 255, 255)');
    expect(lightCreationSurface.input).toBe('rgb(244, 246, 239)');
    expect(lightCreationSurface.text).toBe('rgb(23, 32, 51)');
    await owner.screenshot({path: testInfo.outputPath('group-create-light-desktop.png'), fullPage: false});
    await owner.setViewportSize({width: 390, height: 844});
    const mobileCreation = await owner.locator('.group-create-card').evaluate(element => {
      const rect = element.getBoundingClientRect();
      return {left: rect.left, right: rect.right, viewport: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth};
    });
    expect(mobileCreation.left).toBeGreaterThanOrEqual(0);
    expect(mobileCreation.right).toBeLessThanOrEqual(mobileCreation.viewport + 1);
    expect(mobileCreation.scrollWidth).toBeLessThanOrEqual(mobileCreation.viewport);
    await owner.screenshot({path: testInfo.outputPath('group-create-light-mobile.png'), fullPage: false});
    await owner.getByRole('button', {name: 'Cancel'}).click();
    await expect(owner.locator('.conversation-rail')).toBeVisible();
    await owner.setViewportSize({width: 2560, height: 1440});
    await owner.getByRole('button', {name: 'Browser acceptance group', exact: true}).click();
    await expect(owner.getByRole('heading', {name: 'Browser acceptance group'})).toBeVisible();
    await openGroupSettings(owner);
    await owner.screenshot({path: testInfo.outputPath('group-manager-light-desktop.png'), fullPage: false});
    await owner.locator('.group-manager-heading button').click();
    const firstGroupMessage = `group-message-${Date.now()}`;
    await owner.getByPlaceholder('Write a message…').fill(firstGroupMessage);
    await owner.getByRole('button', {name: 'Send message'}).click();
    await expect(owner.getByText(firstGroupMessage)).toBeVisible();

    const ownerToken = await authenticatedToken(ownerContext, ownerEmail, 'group-ui-owner');
    const memberIDs = new Map<string, string>();
    for (const email of [memberEmail, removedEmail]) memberIDs.set(email, await userID(ownerContext, ownerToken, email));
    await setTheme(owner, 'dark');
    await openGroupSettings(owner);
    const previousViewport = owner.viewportSize()!;
    await owner.setViewportSize({width: 390, height: 844});
    const settingsBounds = await owner.getByRole('region', {name: 'Group settings'}).boundingBox();
    expect(settingsBounds?.x).toBeGreaterThanOrEqual(12);
    expect(settingsBounds!.x + settingsBounds!.width).toBeLessThanOrEqual(378);
    expect(settingsBounds!.y + settingsBounds!.height).toBeLessThanOrEqual(832);
    await owner.screenshot({path: testInfo.outputPath('group-settings-mobile-gutters.png')});
    await owner.setViewportSize(previousViewport);
    expect(await owner.locator('.group-manager').evaluate(panel => {
      const roster = panel.querySelector('.group-members')!.getBoundingClientRect();
      const lastMember = panel.querySelector('.group-members li:last-child')!.getBoundingClientRect();
      return roster.bottom - lastMember.bottom;
    })).toBeLessThan(32);
    const addPerson = owner.getByRole('button', {name: 'Add person', exact: true});
    await expect(addPerson).toHaveCSS('border-top-width', '0px');
    await expect(addPerson).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await addPerson.click();
    const memberSearch = owner.getByLabel('Find a person');
    await memberSearch.fill(memberEmail);
    await expect(owner.getByRole('option', {name: new RegExp(memberEmail)})).toBeVisible();
    await expect(owner.locator('.group-manager .group-search-status[role="status"]')).toHaveText('1 person found.');

    const emptyQuery = `empty-search-${Date.now()}`;
    let releaseEmptyResponse = (): void => {};
    let emptyRequestStarted = (): void => {};
    const emptyResponseGate = new Promise<void>(resolve => { releaseEmptyResponse = resolve; });
    const emptyRequest = new Promise<void>(resolve => { emptyRequestStarted = resolve; });
    await owner.route('**/api/chat/users/search?*', async route => {
      if (new URL(route.request().url()).searchParams.get('q') !== emptyQuery) return route.fallback();
      emptyRequestStarted();
      await emptyResponseGate;
      await route.fulfill({status: 200, contentType: 'application/json', body: '[]'});
    });
    await memberSearch.fill(emptyQuery);
    await emptyRequest;
    const searchStatus = owner.locator('.group-search-status');
    await expect(searchStatus).toHaveRole('status');
    await expect(searchStatus).toHaveText('Searching people…');
    await expect(owner.getByRole('option')).toHaveCount(0);
    await owner.screenshot({path: testInfo.outputPath('group-member-search-loading-dark-desktop.png'), fullPage: false});
    releaseEmptyResponse();
    await expect(searchStatus).toHaveText('No people found. Try another name or email.');
    await expect(owner.getByRole('option')).toHaveCount(0);
    await owner.screenshot({path: testInfo.outputPath('group-member-search-empty-dark-desktop.png'), fullPage: false});

    const errorQuery = `error-search-${Date.now()}`;
    let releaseErrorResponse = (): void => {};
    let errorRequestStarted = (): void => {};
    const errorResponseGate = new Promise<void>(resolve => { releaseErrorResponse = resolve; });
    const errorRequest = new Promise<void>(resolve => { errorRequestStarted = resolve; });
    await owner.route('**/api/chat/users/search?*', async route => {
      if (new URL(route.request().url()).searchParams.get('q') !== errorQuery) return route.fallback();
      errorRequestStarted();
      await errorResponseGate;
      await route.fulfill({status: 503, contentType: 'application/json', body: JSON.stringify({error: 'deterministic search failure'})});
    });
    await memberSearch.fill(errorQuery);
    await errorRequest;
    await expect(searchStatus).toHaveRole('status');
    await expect(searchStatus).toHaveText('Searching people…');
    await expect(owner.getByRole('option')).toHaveCount(0);
    releaseErrorResponse();
    const searchAlert = owner.locator('.group-manager app-notice .app-notice');
    await expect(searchAlert).toContainText('Could not search for people. Try again.');
    await expect(owner.getByRole('option')).toHaveCount(0);
    await owner.screenshot({path: testInfo.outputPath('group-member-search-error-dark-desktop.png'), fullPage: false});
    await owner.unroute('**/api/chat/users/search?*');

    const addMember = async (email: string): Promise<void> => {
      const id = memberIDs.get(email);
      if (!id) throw new Error(`missing member ID for ${email}`);
      const memberCount = await owner.locator('.group-members li').count();
      if (!(await memberSearch.isVisible())) await owner.getByRole('button', {name: 'Add person', exact: true}).click();
      await memberSearch.fill(email);
      await expect(owner.getByRole('option', {name: new RegExp(email)})).toBeVisible();
      await owner.getByRole('option', {name: new RegExp(email)}).click();
      await owner.getByRole('button', {name: 'Add member'}).click();
      await expect(owner.locator('.group-members li')).toHaveCount(memberCount + 1);
    };
    await addMember(memberEmail);
    const memberPresenceSnapshots = observePresenceSnapshots(member);
    const ownerID = await currentUserID(ownerContext, ownerToken);
    await reloadSession(member);
    await waitForLiveConnection(member);
    await expect(member.locator('.person-option').filter({hasText: 'Browser acceptance group'})).toBeVisible({timeout: 10_000});
    await member.locator('.person-option').filter({hasText: 'Browser acceptance group'}).click();
    await expect(member.getByRole('button', {name: 'Manage group'})).toHaveCount(0);
    await expect(member.locator('.group-manager')).toHaveCount(0);
    await expect.poll(() => memberPresenceSnapshots.length, {timeout: 10_000}).toBeGreaterThan(0);
    expect(memberPresenceSnapshots.some(userIDs => userIDs.includes(ownerID)), `presence snapshot peer counts: ${memberPresenceSnapshots.map(userIDs => userIDs.length).join(',')}`).toBe(true);
    await expect(member.locator('.chat-presence')).toHaveText('2 members online', {timeout: 10_000});
    await expect(member.getByText('Owner added Member to the group.', {exact: true})).toBeVisible();
    await member.getByRole('button', {name: 'More chat actions'}).click();
    const memberMenu = member.getByRole('dialog', {name: 'Chat actions'});
    await expect(memberMenu.getByRole('button', {name: 'Manage group'})).toHaveCount(0);
    await memberMenu.getByRole('button', {name: 'Group settings', exact: true}).click();
    const memberSettings = member.getByRole('region', {name: 'Group settings'});
    await expect(memberSettings.getByRole('button', {name: 'Leave group'})).toBeVisible();
    await expect(memberSettings.getByRole('button', {name: 'Add person'})).toHaveCount(0);
    await memberSettings.getByRole('button', {name: 'Close group settings'}).click();
    const attributedGroupMessage = `group-attribution-${Date.now()}`;
    await member.getByPlaceholder('Write a message…').fill(attributedGroupMessage);
    await member.getByRole('button', {name: 'Send message'}).click();
    const ownerMessage = owner.locator('.message-bubble').filter({hasText: attributedGroupMessage});
    await expect(ownerMessage).toBeVisible({timeout: 10_000});
    await expect(ownerMessage.locator('.message-sender')).toHaveText('Member');
    const ownerMemberRow = owner.locator('.group-members li').filter({hasText: 'Member'});
    let releaseRoleMutation = (): void => {};
    let signalRoleMutation = (): void => {};
    const roleMutationStarted = new Promise<void>(resolve => { signalRoleMutation = resolve; });
    const roleMutationGate = new Promise<void>(resolve => { releaseRoleMutation = resolve; });
    const memberID = memberIDs.get(memberEmail);
    if (!memberID) throw new Error('missing group member ID for role mutation');
    await owner.route(`**/api/chat/groups/${groupID}/members/${memberID}`, async route => {
      if (route.request().method() === 'PATCH') {
        signalRoleMutation();
        await roleMutationGate;
      }
      await route.continue();
    });
    const roleMutationResponse = owner.waitForResponse(response => response.url().endsWith(`/api/chat/groups/${groupID}/members/${memberID}`) && response.request().method() === 'PATCH');
    await ownerMemberRow.getByRole('button', {name: /Make Member an admin/}).click();
    await roleMutationStarted;
    try {
      await expect(ownerMemberRow.locator('.member-action-button')).toHaveCount(3);
      await expect(owner.locator('.group-settings-panel')).toHaveAttribute('aria-busy', 'true');
      expect(await ownerMemberRow.locator('.member-action-button').evaluateAll(buttons => buttons.every(button => (button as HTMLButtonElement).disabled))).toBe(true);
      const loadingStatus = owner.locator('.group-settings-loading');
      await expect(loadingStatus).toHaveText('Saving group settings…');
      // Keep the pending settings panel open while changing its theme.
      const settings = owner.getByRole('region', {name: 'Group settings'});
      const switchSettingsTheme = async (theme: 'light' | 'dark') => {
        const html = owner.locator('html');
        if (!(await html.evaluate((el, name) => el.classList.contains(`${name}-theme`), theme))) {
          await owner.keyboard.press('Alt+Shift+t');
        }
        await expect(html).toHaveClass(new RegExp(`\\b${theme}-theme\\b`));
        await expect(settings).toBeVisible();
        await expect(owner.locator('.group-settings-panel')).toHaveAttribute('aria-busy', 'true');
      };
      await switchSettingsTheme('light');
      const lightLoadingContrast = await measureRenderedTextContrast(loadingStatus);
      expect(lightLoadingContrast.ratio, `light loading status contrast: ${JSON.stringify(lightLoadingContrast)}`).toBeGreaterThanOrEqual(4.5);
      await owner.setViewportSize({width: 1440, height: 900});
      await owner.screenshot({path: testInfo.outputPath('group-member-actions-loading-disabled-light-1440.png'), fullPage: false});
      await switchSettingsTheme('dark');
      const darkLoadingContrast = await measureRenderedTextContrast(loadingStatus);
      expect(darkLoadingContrast.ratio, `dark loading status contrast: ${JSON.stringify(darkLoadingContrast)}`).toBeGreaterThanOrEqual(4.5);
      await owner.screenshot({path: testInfo.outputPath('group-member-actions-loading-disabled-dark-1440.png'), fullPage: false});
      await switchSettingsTheme('light');
      await owner.setViewportSize({width: 2560, height: 1440});
    } finally {
      releaseRoleMutation();
    }
    expect((await roleMutationResponse).status()).toBe(200);
    await owner.unroute(`**/api/chat/groups/${groupID}/members/${memberID}`);
    await expect(member.getByText('Owner made Member an admin.', {exact: true})).toBeVisible({timeout: 10_000});
    const demoteMember = ownerMemberRow.getByRole('button', {name: 'Make Member a member'});
    const manageGroup = owner.getByRole('button', {name: 'Manage group', exact: true});
    const ownerSettings = owner.getByRole('region', {name: 'Group settings'});
    // A membership refresh can close the drawer while access is being reverified.
    await expect.poll(async () => await demoteMember.isVisible() ||
      (!await ownerSettings.isVisible() && await manageGroup.isVisible())).toBe(true);
    if (!await ownerSettings.isVisible()) await manageGroup.click();
    await expect(demoteMember).toBeVisible();
    await expect(ownerMemberRow.getByRole('button', {name: 'Transfer ownership to Member'})).toBeVisible();
    await expect(ownerMemberRow.getByRole('button', {name: 'Remove Member'})).toBeVisible();
    await owner.screenshot({path: testInfo.outputPath('group-message-attribution-light-desktop.png'), fullPage: false});
    await member.screenshot({path: testInfo.outputPath('group-system-attribution-dark-desktop.png'), fullPage: false});
    await addMember(removedEmail);
    await expect(owner.locator('.group-members li')).toHaveCount(3);
    await expect(member.getByText('Owner added Removed to the group.', {exact: true})).toBeVisible({timeout: 10_000});
    await expect(member.getByRole('heading', {name: 'Browser acceptance group'})).toBeVisible();
    await expect(member.locator('.chat-presence')).toHaveText('2 members online', {timeout: 10_000});

    await owner.route(`**/api/chat/groups/${groupID}`, async route => {
      if (route.request().method() === 'GET') {
        await route.fulfill({status: 500, contentType: 'application/json', body: '{"error":"temporary projection failure"}'});
        return;
      }
      await route.continue();
    });
    const membershipRecovery = await ownerContext.request.patch(`${chatBase}/api/chat/groups/${groupID}/members/${memberIDs.get(memberEmail)}`, {
      headers: {Authorization: `${ownerToken.token_type} ${ownerToken.access_token}`},
      data: {role: 'member'},
    });
    expect(membershipRecovery.status()).toBe(200);
    await expect(owner.getByRole('alert')).toContainText('Could not refresh group membership', {timeout: 10_000});
    await expect(owner.getByRole('heading', {name: 'Browser acceptance group'})).toHaveCount(0);
    await expect(owner.locator('.person-option').filter({hasText: 'Browser acceptance group'})).toHaveCount(0);
    await expect(owner.locator('.message-history')).toHaveCount(0);
    await expect(owner.getByText(firstGroupMessage, {exact: true})).toHaveCount(0);
    await expect(owner.locator('.group-manager, .group-members, .member-actions')).toHaveCount(0);
    await expect(owner.getByRole('button', {name: 'Join or start group audio call'})).toHaveCount(0);
    await expect(owner.locator('.composer textarea')).toBeDisabled();
    const retryGroupProjection = owner.getByRole('alert').getByRole('button', {name: 'Refresh chats'});
    await expect(retryGroupProjection).toBeVisible();
    await owner.screenshot({path: testInfo.outputPath('group-projection-transient-error-dark.png'), fullPage: false, timeout: 15_000});
    await owner.unroute(`**/api/chat/groups/${groupID}`);
    await retryGroupProjection.click();
    await expect(owner.locator('app-notice.app-notice-error')).toHaveCount(0, {timeout: 10_000});
    await expect(owner.getByRole('heading', {name: 'Browser acceptance group'})).toBeVisible();
    await expect(owner.getByText(firstGroupMessage, {exact: true})).toBeVisible({timeout: 10_000});
    await owner.getByRole('button', {name: 'Manage group'}).click();
    await expect(owner.locator('.group-manager')).toBeVisible();
    const memberRow = owner.locator('.group-members li').filter({has: owner.locator('.member-identity strong').filter({hasText: /^Member$/})});
    await expect(memberRow.locator('.member-identity small')).toHaveText('member', {timeout: 10_000});
    await expect(owner.getByRole('button', {name: 'Join or start group audio call'})).toBeVisible();
    const restoreAdmin = await ownerContext.request.patch(`${chatBase}/api/chat/groups/${groupID}/members/${memberIDs.get(memberEmail)}`, {
      headers: {Authorization: `${ownerToken.token_type} ${ownerToken.access_token}`},
      data: {role: 'admin'},
    });
    expect(restoreAdmin.status()).toBe(200);
    await reloadSession(owner);
    const ownerGroupOption = owner.locator('.person-option').filter({hasText: 'Browser acceptance group'});
    await expect(ownerGroupOption).toBeVisible({timeout: 10_000});
    await ownerGroupOption.click();
    await expect(owner.getByRole('heading', {name: 'Browser acceptance group'})).toBeVisible();
    await owner.getByRole('button', {name: 'Manage group'}).click();
    await expect(owner.locator('.group-manager')).toBeVisible();
    await expect(memberRow.locator('.member-identity small')).toHaveText('admin', {timeout: 10_000});
    await expect(owner.locator('.group-manager form').getByRole('button', {name: 'Save name'})).toBeEnabled();

    await owner.route(`**/api/chat/groups/${groupID}`, route => {
      if (route.request().method() === 'PATCH') {
        return route.fulfill({status: 500, contentType: 'application/json', body: '{"error":"test failure"}'});
      }
      return route.fallback();
    });
    const groupReadWhileRouteInstalled = await owner.evaluate(async ({groupID, authorization}) => {
      const response = await fetch(`/api/chat/groups/${groupID}`, {headers: {Authorization: authorization}});
      return {status: response.status, body: await response.text()};
    }, {groupID, authorization: `${ownerToken.token_type} ${ownerToken.access_token}`});
    expect(groupReadWhileRouteInstalled.status).toBe(200);
    expect(groupReadWhileRouteInstalled.body).toBeTruthy();
    await owner.getByLabel('Name', {exact: true}).fill('Rejected rename');
    const rejectedRename = owner.waitForResponse(response => response.url().endsWith(`/api/chat/groups/${groupID}`) && response.request().method() === 'PATCH');
    await owner.locator('.group-manager form').getByRole('button', {name: 'Save name'}).click();
    expect((await rejectedRename).status()).toBe(500);
    await expect(owner.getByRole('alert')).toHaveText('Group changes could not be saved.');
    await owner.unroute(`**/api/chat/groups/${groupID}`);
    await expect(owner.locator('.group-manager')).toBeVisible();
    await owner.getByLabel('Name', {exact: true}).fill('Browser acceptance group renamed');
    const successfulRename = owner.waitForResponse(response => response.url().endsWith(`/api/chat/groups/${groupID}`) && response.request().method() === 'PATCH');
    await owner.locator('.group-manager form').getByRole('button', {name: 'Save name'}).click();
    expect((await successfulRename).status()).toBe(200);
    await expect(owner.getByRole('heading', {name: 'Browser acceptance group renamed'})).toBeVisible();

    await reloadSession(member);
    await expect(member.locator('.person-option').filter({hasText: 'Browser acceptance group renamed'})).toBeVisible({timeout: 10_000});
    await member.locator('.person-option').filter({hasText: 'Browser acceptance group renamed'}).click();
    await expect(member.getByRole('button', {name: 'Manage group'})).toBeVisible();
    await member.getByRole('button', {name: 'Manage group'}).click();
    const adminManager = member.locator('.group-manager');
    const adminOwnerRow = adminManager.locator('.group-members > li').filter({has: member.locator('strong').filter({hasText: /^Owner$/})});
    const adminSelfRow = adminManager.locator('.group-members > li').filter({has: member.locator('strong').filter({hasText: /^Member$/})});
    const adminTargetRow = adminManager.locator('.group-members > li').filter({has: member.locator('strong').filter({hasText: /^Removed$/})});
    await expect(adminOwnerRow.locator('.member-actions')).toHaveCount(0);
    await expect(adminSelfRow.locator('.member-actions')).toHaveCount(0);
    await expect(adminTargetRow.getByRole('button', {name: 'Make Removed an admin'})).toBeVisible();
    await expect(adminTargetRow.getByRole('button', {name: 'Remove Removed'})).toBeVisible();
    await expect(adminTargetRow.getByRole('button', {name: /Transfer ownership/})).toHaveCount(0);
    await setTheme(member, 'dark');
    await openGroupSettings(member);
    await member.screenshot({path: testInfo.outputPath('group-settings-admin-dark-owner-target-hidden.png'), fullPage: false});

    const removedMemberRow = owner.locator('.group-members > li').filter({has: owner.locator('strong').filter({hasText: /^Removed$/})});
    const removeResponse = owner.waitForResponse(response => response.url().endsWith(`/api/chat/groups/${groupID}/members/${memberIDs.get(removedEmail)}`) && response.request().method() === 'DELETE');
    await removedMemberRow.getByRole('button', {name: 'Remove Removed'}).click();
    await expect(owner.locator('dialog.grove-confirm').getByRole('button', {name: 'Cancel'})).toBeFocused();
    await owner.locator('dialog.grove-confirm').locator('.confirm-action').click();
    expect((await removeResponse).status()).toBe(200);
    await expect(removedMemberRow).toHaveCount(0);

    const transferResponse = owner.waitForResponse(response => response.url().endsWith(`/api/chat/groups/${groupID}/ownership`) && response.request().method() === 'POST');
    await ownerMemberRow.getByRole('button', {name: 'Transfer ownership to Member'}).click();
    await expect(owner.locator('dialog.grove-confirm').getByRole('button', {name: 'Cancel'})).toBeFocused();
    await owner.locator('dialog.grove-confirm').locator('.confirm-action').click();
    expect((await transferResponse).status()).toBe(200);
    await expect(ownerMemberRow.locator('.member-identity small')).toHaveText('owner');
    await expect(owner.locator('.group-members > li').filter({has: owner.locator('strong').filter({hasText: /^Owner$/})}).locator('.member-identity small')).toHaveText('admin');

  } finally {
    await Promise.allSettled([ownerContext.close(), memberContext.close()]);
  }
});

test('dismisses account and group panels when clicking outside', async ({page}, testInfo) => {
  test.setTimeout(90_000);
  const email = uniqueEmail('panel-dismissal');
  await register(page, email, 'Panel Owner');
  await waitForLiveConnection(page);
  const accountTrigger = workspaceProfile(page);
  await expect(accountTrigger).toBeVisible();
  await expect(page.locator('app-header .topbar')).toHaveCount(0);
  const token = await authenticatedToken(page.context(), email, 'panel-dismissal');
  const created = await page.context().request.post(`${chatBase}/api/chat/groups`, {
    headers: {Authorization: `${token.token_type} ${token.access_token}`}, data: {name: 'Panel dismissal group', member_ids: []},
  });
  expect(created.status()).toBe(201);
  await reloadSession(page);
  await waitForLiveConnection(page);
  await page.getByRole('button', {name: 'Panel dismissal group', exact: true}).click();

  const composer = page.getByRole('textbox', {name: 'Message', exact: true});
  for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
    await page.setViewportSize(viewport);
    for (const theme of ['dark', 'light'] as const) {
      await setTheme(page, theme);
      for (const [kind, trigger, panel, inside] of [
        ['settings', page.locator('.group-manage-trigger'), page.getByRole('region', {name: 'Group settings'}), 'Panel dismissal group'],
        ['members', page.getByRole('button', {name: 'Show group member online status'}), page.getByRole('region', {name: 'Group members online status'}), 'Members'],
      ] as const) {
        await trigger.click();
        await expect(panel).toBeVisible();
        await panel.getByText(inside, {exact: true}).click();
        await expect(trigger).toHaveAttribute('aria-expanded', 'true');
        await expect(panel).toBeInViewport();
        await page.screenshot({path: testInfo.outputPath(`${kind}-open-${theme}-${viewport.width}.png`)});
        if (kind === 'settings') {
          await expect(page.locator('.composer')).toBeHidden();
          await expect(page.locator('.settings-backdrop')).toBeVisible();
          await page.keyboard.press('Escape');
          await expect(trigger).toBeFocused();
          await expect(composer).toBeVisible();
        } else {
          await composer.click();
          await expect(composer).toBeFocused();
        }
        await expect(panel).toBeHidden();
        await expect(trigger).toHaveAttribute('aria-expanded', 'false');
        const {scrollWidth, clientWidth} = await page.evaluate(() => {
          const {scrollWidth, clientWidth} = document.documentElement;
          return {scrollWidth, clientWidth};
        });
        expect(scrollWidth).toBeLessThanOrEqual(clientWidth + 1);

        await trigger.click();
        await expect(panel).toBeVisible();
        if (kind === 'settings') {
          await page.locator('.settings-backdrop').click({position: {x: 4, y: 80}});
        } else {
          await composer.click();
        }
        await expect(panel).toBeHidden();
        await expect(composer).toBeVisible();
      }
      if (viewport.width > 760) {
        const draft = `Draft ${theme} ${viewport.width}`;
        await composer.fill(draft);
        await showAccount(page);
        await checkAccountLayout(page, testInfo, `account-open-${theme}-${viewport.width}`);
        await page.getByRole('navigation', {name: 'Workspace'}).getByRole('button', {name: 'Chats'}).click();
        await expect(composer).toHaveValue(draft);
      }
    }
  }
  await page.getByRole('button', {name: 'Back to chats'}).click();
  await signOutWorkspace(page);
  await expect(page).toHaveURL(/\/login$/);
  await expect(accountTrigger).toHaveCount(0);
});

test('attributes group messages and system actions to their members', async ({browser}, testInfo) => {
  test.setTimeout(90_000);
  const ownerEmail = uniqueEmail('group-attribution-owner');
  const memberEmail = uniqueEmail('group-attribution-member');
  const ownerContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const memberContext = await browser.newContext({viewport: {width: 390, height: 844}});
  const owner = await ownerContext.newPage();
  const member = await memberContext.newPage();

  try {
    await register(owner, ownerEmail, 'Owner');
    await register(member, memberEmail, 'Member');
    await waitForLiveConnection(owner);
    const token = await authenticatedToken(ownerContext, ownerEmail, 'group-attribution-owner');
    const created = await ownerContext.request.post(`${chatBase}/api/chat/groups`, {
      headers: {Authorization: `${token.token_type} ${token.access_token}`}, data: {name: 'Attribution group', member_ids: []},
    });
    expect(created.status()).toBe(201);
    await reloadSession(owner);
    await waitForLiveConnection(owner);
    await expect(owner.locator('.person-option').filter({hasText: 'Attribution group'})).toBeVisible({timeout: 10_000});
    await owner.locator('.person-option').filter({hasText: 'Attribution group'}).click();
    await owner.getByRole('button', {name: 'Manage group'}).click();
    await owner.getByRole('button', {name: 'Add person', exact: true}).click();
    await owner.getByLabel('Find a person').fill(memberEmail);
    await owner.getByRole('option', {name: new RegExp(memberEmail)}).click();
    await owner.getByRole('button', {name: 'Add member'}).click();

    await expect(member.locator('.person-option').filter({hasText: 'Attribution group'})).toBeVisible({timeout: 10_000});
    await waitForLiveConnection(member);
    await member.locator('.person-option').filter({hasText: 'Attribution group'}).click();
    const ordinaryMembers = member.getByRole('region', {name: 'Group members online status'});
    await member.locator('.member-title').press('Enter');
    await expect(ordinaryMembers).toBeVisible();
    await expect(member.getByRole('button', {name: 'Manage group'})).toHaveCount(0);
    await ordinaryMembers.getByRole('button', {name: 'Leave group'}).click();
    await expect(member.locator('dialog.grove-confirm').getByRole('button', {name: 'Cancel'})).toBeFocused();
    await member.keyboard.press('Escape');
    await member.keyboard.press('Escape');
    await expect(member.locator('.member-title')).toBeFocused();
    await expect(member.locator('.chat-presence')).toHaveText('2 members online', {timeout: 10_000});
    await expect(member.getByText('Owner added Member to the group.', {exact: true})).toBeVisible();
    await owner.locator('.group-manager-heading').getByRole('button', {name: 'Close group settings'}).click();
    const systemMessages = async (page: Page, participant: 'actor' | 'recipient', theme: 'light' | 'dark', viewport: {width: number; height: number}, expectedCopy: readonly string[]): Promise<void> => {
      await page.setViewportSize(viewport);
      await setTheme(page, theme);
      await expect(page.locator('.group-manager')).toHaveCount(0);
      const notices = page.locator('.message-bubble.message-system');
      const groupComposer = page.getByPlaceholder('Write a message…');
      for (const copy of expectedCopy) {
        const notice = notices.filter({hasText: copy});
        await expect(notice).toHaveCount(1);
        await expect(notice).not.toHaveClass(/message-own/);
        await expect(notice.locator('.message-read')).toHaveCount(0);
        await expect(notice.locator('.message-sender')).toHaveCount(0);
        const colors = await notice.evaluate(element => ({surface: getComputedStyle(element).backgroundColor, text: getComputedStyle(element.querySelector('p')!).color, time: getComputedStyle(element.querySelector('time')!).color, left: element.getBoundingClientRect().left, right: element.getBoundingClientRect().right}));
        await expect(notice).toHaveCSS('align-self', 'center');
        expect(colors.surface, `${theme}/${viewport.width} ${copy} flat system entry`).toBe('rgba(0, 0, 0, 0)');
        const textContrast = await measureRenderedTextContrast(notice.locator('p'));
        const timeContrast = await measureRenderedTextContrast(notice.locator('time'));
        expect(textContrast.ratio, `${theme}/${viewport.width} ${copy} contrast ${JSON.stringify({colors, textContrast})}`).toBeGreaterThanOrEqual(4.5);
        expect(timeContrast.ratio, `${theme}/${viewport.width} ${copy} timestamp contrast ${JSON.stringify({colors, timeContrast})}`).toBeGreaterThanOrEqual(4.5);
        expect(colors.left).toBeGreaterThanOrEqual(0);
        expect(colors.right).toBeLessThanOrEqual(viewport.width + 1);
        const noticeBox = await notice.boundingBox();
        const composerBox = await groupComposer.boundingBox();
        if (!noticeBox || !composerBox) throw new Error(`${theme}/${viewport.width} system message/composer geometry unavailable`);
        expect(noticeBox.y + noticeBox.height).toBeLessThanOrEqual(composerBox.y + 1);
      }
      await expect(page.locator('.mat-mdc-snack-bar-container')).toHaveCount(0);
        const history = page.locator('.message-history');
        const edgeVisibility = await history.evaluate(element => {
          const scroller = element as HTMLElement;
          const notices = Array.from(scroller.querySelectorAll<HTMLElement>('.message-bubble.message-system'));
          const measure = (rect: DOMRect, bounds: DOMRect) => ({top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, visible: rect.bottom > bounds.top && rect.top < bounds.bottom && rect.left >= bounds.left && rect.right <= bounds.right});
          const bounds = scroller.getBoundingClientRect();
          scroller.scrollTop = 0;
          const top = {scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight, first: notices[0] ? measure(notices[0].getBoundingClientRect(), bounds) : undefined};
          scroller.scrollTop = scroller.scrollHeight;
          const end = {scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight, last: notices.at(-1) ? measure(notices.at(-1)!.getBoundingClientRect(), bounds) : undefined};
          return {top, end, scrollWidth: scroller.scrollWidth, clientWidth: scroller.clientWidth, documentScrollWidth: document.documentElement.scrollWidth, documentClientWidth: document.documentElement.clientWidth};
        });
        expect(edgeVisibility.top.first?.visible, `${theme}/${viewport.width} first system notice visible at history top: ${JSON.stringify(edgeVisibility)}`).toBeTruthy();
        expect(edgeVisibility.end.last?.visible, `${theme}/${viewport.width} last system notice visible at history end: ${JSON.stringify(edgeVisibility)}`).toBeTruthy();
        expect(edgeVisibility.end.scrollTop + edgeVisibility.end.clientHeight, JSON.stringify(edgeVisibility)).toBeGreaterThanOrEqual(edgeVisibility.end.scrollHeight - 1);
        expect(edgeVisibility.scrollWidth).toBeLessThanOrEqual(edgeVisibility.clientWidth + 1);
        expect(edgeVisibility.documentScrollWidth).toBeLessThanOrEqual(edgeVisibility.documentClientWidth + 1);
        await expect(page.locator('.message-history')).toHaveJSProperty('scrollTop', edgeVisibility.end.scrollTop);
        await page.locator('.message-history').evaluate(element => { (element as HTMLElement).scrollTop = 0; });
        await page.screenshot({path: testInfo.outputPath(`group-system-messages-${participant}-${theme}-${viewport.width}-top.png`), fullPage: false});
        await page.locator('.message-history').evaluate(element => { const scroller = element as HTMLElement; scroller.scrollTop = scroller.scrollHeight; });
        await page.screenshot({path: testInfo.outputPath(`group-system-messages-${participant}-${theme}-${viewport.width}-end.png`), fullPage: false});
    };
    for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 768}, {width: 390, height: 844}]) {
      for (const theme of ['light', 'dark'] as const) {
        await systemMessages(owner, 'actor', theme, viewport, ['Owner added Member to the group.']);
        await systemMessages(member, 'recipient', theme, viewport, ['Owner added Member to the group.']);
      }
    }
    await owner.setViewportSize({width: 1440, height: 900});
    await member.setViewportSize({width: 390, height: 844});
    const groupMessage = `attributed-message-${Date.now()}`;
    await member.getByPlaceholder('Write a message…').fill(groupMessage);
    await member.getByRole('button', {name: 'Send message'}).click();
    const received = owner.locator('.message-bubble').filter({hasText: groupMessage});
    await expect(received).toBeVisible({timeout: 10_000});
    await expect(received.locator('.message-sender')).toHaveText('Member');
    await expect(received).not.toHaveClass(/message-own/);
    const ownMessage = member.locator('.message-bubble').filter({hasText: groupMessage});
    await expect(ownMessage).toHaveClass(/message-own/);
    for (const theme of ['light', 'dark'] as const) {
      for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
        await member.setViewportSize(viewport);
        await setTheme(member, theme);
        const ownSenderContrast = await measureRenderedTextContrast(ownMessage.locator('.message-sender'));
        const ownTimeContrast = await measureRenderedTextContrast(ownMessage.locator('time'));
        expect(ownSenderContrast.ratio, `${theme}/${viewport.width} own group-message sender contrast: ${JSON.stringify(ownSenderContrast)}`).toBeGreaterThanOrEqual(4.5);
        expect(ownTimeContrast.ratio, `${theme}/${viewport.width} own group-message timestamp contrast: ${JSON.stringify(ownTimeContrast)}`).toBeGreaterThanOrEqual(4.5);
        await member.screenshot({path: testInfo.outputPath(`group-own-message-metadata-${theme}-${viewport.width}.png`), fullPage: false});
      }
    }
    await member.setViewportSize({width: 390, height: 844});
    await setTheme(member, 'light');
    await owner.getByRole('button', {name: 'Manage group'}).click();
    await owner.locator('.group-members li').filter({hasText: 'Member'}).getByRole('button', {name: /Make Member an admin/}).click();
    await expect(member.getByText('Owner made Member an admin.', {exact: true})).toBeVisible({timeout: 10_000});
    await owner.locator('.group-manager-heading').getByRole('button', {name: 'Close group settings'}).click();

    for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
      for (const theme of ['light', 'dark'] as const) {
        await systemMessages(owner, 'actor', theme, viewport, ['Owner added Member to the group.', 'Owner made Member an admin.']);
        await systemMessages(member, 'recipient', theme, viewport, ['Owner added Member to the group.', 'Owner made Member an admin.']);
      }
    }

    for (const page of [owner, member]) {
      await page.setViewportSize({width: 1440, height: 900});
      await page.evaluate(() => window.localStorage.removeItem('zwei_selected_conversation'));
      await reloadSession(page);
      await expect(page).toHaveURL(/\/home$/);
      await expect(workspaceProfile(page)).toBeVisible();
      await expect(page.getByRole('heading', {name: 'Choose a conversation'})).toBeVisible();
      const unselectedComposer = page.locator('.composer textarea');
      await expect(unselectedComposer).toHaveAttribute('placeholder', 'Choose a chat to start messaging');
      await expect(unselectedComposer).toBeDisabled();
      await expect(page.locator('.person-option.selected')).toHaveCount(0);
      await expect(page.locator('.group-manager')).toHaveCount(0);
      await waitForLiveConnection(page);
      await page.locator('.person-option').filter({hasText: 'Attribution group'}).click();
      await expect(page.getByText('Owner added Member to the group.', {exact: true})).toBeVisible();
      await expect(page.getByText('Owner made Member an admin.', {exact: true})).toBeVisible();
      const reloadedSystemNotices = page.locator('.message-bubble.message-system');
      await expect(reloadedSystemNotices).toHaveCount(2);
      for (const copy of ['Owner added Member to the group.', 'Owner made Member an admin.']) {
        const notice = reloadedSystemNotices.filter({hasText: copy});
        await expect(notice).toHaveCount(1);
        await expect(notice).not.toHaveClass(/message-own/);
        await expect(notice.locator('.message-read')).toHaveCount(0);
      }
      await expect(page.locator('.group-manager')).toHaveCount(0);
      await page.screenshot({path: testInfo.outputPath(`group-system-messages-reloaded-${page === owner ? 'actor' : 'recipient'}-1440.png`), fullPage: false});
    }

    await setTheme(owner, 'light');
    await setTheme(member, 'dark');
    await member.setViewportSize({width: 390, height: 844});
    await assertChatPresenceContrast(owner, 'light', '2 members online');
    await assertChatPresenceContrast(member, 'dark', '2 members online');
    for (const page of [owner, member]) {
      await page.getByRole('button', {name: 'Show group member online status'}).click();
      const panel = page.getByRole('region', {name: 'Group members online status'});
      await expect(panel.locator('.group-presence-heading small')).toHaveText('2 members online');
      await expect(panel.locator('.group-presence-state')).toHaveText(['Online', 'Online']);
      await expect(panel.locator('summary')).toHaveCount(0);
      for (const selector of ['.group-presence-dot', '.group-presence-name strong', '.group-presence-name small', '.group-presence-state']) {
        expect(await panel.locator(selector).evaluateAll(cells =>
          Math.max(...cells.map(cell => cell.getBoundingClientRect().left)) -
          Math.min(...cells.map(cell => cell.getBoundingClientRect().left)))).toBeLessThan(1);
      }
      expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth &&
        [...el.querySelectorAll('li')].every(row => {
          const avatar = row.querySelector('app-avatar')!.getBoundingClientRect();
          const identity = row.querySelector('.group-presence-name')!.getBoundingClientRect();
          const name = row.querySelector('.group-presence-name strong')!.getBoundingClientRect();
          const role = row.querySelector('.group-presence-name small')!.getBoundingClientRect();
          return avatar.right <= identity.left && Math.abs(avatar.height - 32) < 1 &&
            name.right <= role.left && name.top < role.bottom && role.top < name.bottom;
        }))).toBe(true);
      const viewport = await page.evaluate(() => ({scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth}));
      expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth + 1);
    }
    await owner.screenshot({path: testInfo.outputPath('group-attribution-light-1440.png'), fullPage: false});
    await member.screenshot({path: testInfo.outputPath('group-attribution-dark-390.png'), fullPage: false});

    // Finish all owner-side interactions before disconnecting it; the member view should then
    // converge from the already-verified online projection to the offline count.
    await ownerContext.close();
    await assertChatPresenceContrast(member, 'dark', '1 member online');
    const memberPanel = member.getByRole('region', {name: 'Group members online status'});
    await expect(memberPanel.locator('.group-presence-heading small')).toHaveText('1 member online');
    await expect(memberPanel.locator('.group-presence-state')).toHaveText(['Online', 'Offline']);
    await member.screenshot({path: testInfo.outputPath('group-attribution-dark-390-owner-offline.png'), fullPage: false});
    await setTheme(member, 'light');
    const title = member.locator('.member-title');
    if (await memberPanel.isVisible()) await member.keyboard.press('Escape');
    await expect(memberPanel).toBeHidden();
    await title.press('Enter');
    await expect(memberPanel).toBeVisible();
    await expect(memberPanel.getByRole('button', {name: 'Manage group'})).toBeVisible();
    await expect(memberPanel.locator('li > app-avatar')).toHaveCount(2);
    await memberPanel.getByRole('button', {name: 'Leave group'}).click();
    await expect(member.locator('dialog.grove-confirm').getByRole('button', {name: 'Cancel'})).toBeFocused();
    await member.keyboard.press('Escape');
    await member.keyboard.press('Escape');
    await expect(title).toBeFocused();
    await expect(memberPanel).toBeHidden();
    await member.getByRole('button', {name: 'Show group member online status'}).click();
    await assertChatPresenceContrast(member, 'light', '1 member online');
    await member.screenshot({path: testInfo.outputPath('group-attribution-light-390-owner-offline.png'), fullPage: false});
  } finally {
    await Promise.allSettled([ownerContext.close(), memberContext.close()]);
  }
});

test('discovery separates scoped chat names from global People and launches calls by keyboard', async ({browser}, testInfo) => {
  const owner = await browser.newPage();
  const peer = await browser.newPage();
  const email = uniqueEmail('discovery-peer');
  const ownerEmail = uniqueEmail('discovery-owner');
  try {
    await register(owner, ownerEmail, 'Forest Owner');
    await register(peer, email, 'Birch Peer');
    const search = owner.getByPlaceholder('Name or email');
    await search.fill(email);
    await owner.locator('.search-result').filter({hasText: email}).click();
    await expect(owner.locator('.chat-header h2')).toHaveText('Birch Peer');
    const token = await authenticatedToken(owner.context(), ownerEmail, 'discovery');
    const created = await owner.request.post(`${chatBase}/api/chat/groups`, {
      headers: {Authorization: `${token.token_type} ${token.access_token}`},
      data: {name: 'Birch group', member_ids: [await userID(owner.context(), token, email)]},
    });
    expect(created.status()).toBe(201);
    await reloadSession(owner);
    await search.fill('birch');
    const chats = owner.locator('.people-list');
    await expect(chats.getByRole('heading', {name: 'Active chats'})).toBeVisible();
    await expect(chats.locator('.person-option')).toHaveCount(2);
    await expect(chats).not.toContainText(email);
    await expect(owner.getByRole('region', {name: 'People results'})).toContainText('Birch Peer');
    await owner.screenshot({path: testInfo.outputPath('discovery-active.png')});
    await search.fill('group');
    await expect(chats.locator('.person-option')).toHaveCount(1);
    await expect(chats.locator('.person-option')).toContainText('Birch group');
    await search.fill('birch');
    await chats.getByRole('button', {name: 'Archive Birch Peer'}).click();
    await expect(chats.locator('.person-option')).toHaveCount(1);
    await owner.locator('.archive-navigation').click();
    await expect(chats.getByRole('heading', {name: 'Archived chats'})).toBeVisible();
    await expect(chats.locator('.person-option')).toHaveCount(1);
    await expect(chats.locator('.person-option')).toContainText('Birch Peer');
    await owner.screenshot({path: testInfo.outputPath('discovery-archived.png')});
    await owner.getByRole('navigation', {name: 'Workspace'}).getByRole('button', {name: 'People'}).click();
    await search.fill(email);
    const results = owner.getByRole('region', {name: 'People results'});
    const message = results.getByRole('button', {name: 'Message Birch Peer'});
    const audio = results.getByRole('button', {name: 'Audio call Birch Peer'});
    const video = results.getByRole('button', {name: 'Video call Birch Peer'});
    for (const theme of ['dark', 'light'] as const) {
      await setTheme(owner, theme);
      for (const [width, height] of [[1440, 900], [390, 844], [320, 640], [844, 390]]) {
        await owner.setViewportSize({width, height});
        const compose = owner.locator('.rail-heading .new-group-button');
        await expect(compose).toBeVisible();
        await expect(message).toBeVisible();
        await compose.focus();
        await owner.keyboard.press('Tab');
        await expect(search).toBeFocused();
        for (const button of [message, audio, video]) {
          await owner.keyboard.press('Tab');
          await expect(button).toBeFocused();
          expect(await button.evaluate(node => node.matches(':focus-visible') && getComputedStyle(node).outlineStyle !== 'none')).toBe(true);
        }
        expect(await results.evaluate(region => {
          const box = region.getBoundingClientRect();
          const buttons = Array.from(region.querySelectorAll('button'), node => node.getBoundingClientRect());
          return region.scrollWidth <= region.clientWidth && document.documentElement.scrollWidth <= innerWidth &&
            box.top >= 0 && box.bottom <= innerHeight && buttons.every((button, index) =>
              button.height >= 44 && button.width >= 44 && button.top >= box.top && button.bottom <= box.bottom &&
              button.left >= (buttons[index - 1]?.right ?? box.left) && button.right <= box.right);
        }), `${theme} ${width}`).toBe(true);
        await owner.screenshot({path: testInfo.outputPath(`discovery-${theme}-${width}.png`)});
      }
    }
    await video.press('Enter');
    await expect(peer.getByText('Accept turns on your camera and microphone.')).toBeVisible();
    await peer.getByRole('button', {name: 'Accept', exact: true}).click();
    await expectCameraFrame(owner, 'Birch Peer');
    await owner.getByRole('button', {name: 'End call', exact: true}).click();
  } finally {
    await Promise.allSettled([owner.close(), peer.close()]);
  }
});

test('keeps long People search scrollable and keyboard-accessible across themes and viewports', async ({browser}, testInfo) => {
  const ownerContext = await browser.newContext({viewport: {width: 2560, height: 1440}});
  const owner = await ownerContext.newPage();
  const people = Array.from({length: 11}, (_, index) => ({
    id: `search-result-user-${index}`,
    display_name: `Member ${index}`,
    email: `e2e-search-member-${index}@example.test`,
  }));
  const conversationFor = (person: typeof people[number]) => ({
    id: `search-conversation-${person.id}`, other_user_id: person.id, other_display_name: person.display_name,
    other_email: person.email, created_at: new Date().toISOString(),
  });
  await owner.route('**/api/chat/users/search**', route => route.fulfill({json: people}));
  await owner.route('**/api/chat/conversations', async route => {
    if (route.request().method() === 'GET') return route.fulfill({json: [conversationFor(people[0])]});
    if (route.request().method() !== 'POST') return route.continue();
    const payload = route.request().postDataJSON() as {other_user_id?: string};
    const person = people.find(candidate => candidate.id === payload.other_user_id);
    if (!person) return route.fulfill({status: 400, contentType: 'application/json', body: JSON.stringify({error: 'unknown test user'})});
    return route.fulfill({status: 201, contentType: 'application/json', body: JSON.stringify(conversationFor(person))});
  });
  try {
    await owner.goto('/login');
    await login(owner, adminEmail);
    await waitForLiveConnection(owner);
    const peopleSearch = owner.getByPlaceholder('Name or email');
    await peopleSearch.fill('Member');
    const searchResults = owner.locator('.search-results');
    await expect(owner.locator('.group-search-status')).toContainText('11 people found.');
    await expect(searchResults.locator('.search-result')).toHaveCount(11);
    await searchResults.locator('.search-result').first().click();
    await expect(owner.locator('.chat-header h2')).toHaveText('Member 0');
    await owner.setViewportSize({width: 390, height: 844});
    await owner.getByRole('button', {name: 'Back to chats'}).click();
    await peopleSearch.fill('Member');
    await owner.setViewportSize({width: 2560, height: 1440});

    for (const theme of ['dark', 'light'] as const) {
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
        await owner.setViewportSize(viewport);
        const conversationOpen = await owner.locator('.workspace.conversation-open').count() > 0;
        if (viewport.width === 390 && conversationOpen) {
          await owner.getByRole('button', {name: 'Back to chats'}).click();
        } else if (viewport.width > 760 && !conversationOpen) {
          await owner.locator('.person-option').filter({hasText: 'Member 0'}).click();
        }
        await setTheme(owner, theme);
        await expect(searchResults, `${theme}/${viewport.width}px People search results`).toBeVisible();
        await expect(searchResults.locator('.search-result')).toHaveCount(people.length);
        const orderedResults = await searchResults.locator('.search-result').evaluateAll(results => results.map(result => result.textContent ?? ''));
        for (const [index, person] of people.entries()) expect(orderedResults[index]).toContain(person.display_name);
        await searchResults.locator('.search-result').first().scrollIntoViewIfNeeded();
        const searchGeometry = await searchResults.evaluate(results => {
          const rail = results.closest<HTMLElement>('.conversation-rail');
          const heading = rail?.querySelector<HTMLElement>('.rail-heading');
          const input = rail?.querySelector<HTMLElement>('.search-field');
          const status = rail?.querySelector<HTMLElement>('.group-search-status');
          const modeTabs = rail?.querySelector<HTMLElement>('.archive-navigation');
          const firstConversation = rail?.querySelector<HTMLElement>('.people-list .person-option');
          const rect = (element?: HTMLElement) => {
            const bounds = element?.getBoundingClientRect();
            return bounds && {left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom, width: bounds.width, height: bounds.height};
          };
          return {
            results: rect(results), heading: rect(heading), input: rect(input), status: rect(status), modeTabs: rect(modeTabs), firstConversation: rect(firstConversation),
            scrollTop: results.scrollTop, scrollHeight: results.scrollHeight, clientHeight: results.clientHeight,
            scrollWidth: results.scrollWidth, clientWidth: results.clientWidth,
            firstResult: rect(results.querySelector<HTMLElement>('.search-result') ?? undefined),
            lastResult: rect(results.querySelector<HTMLElement>('.search-person:last-child .search-result') ?? undefined),
            surface: getComputedStyle(results).backgroundColor, maxHeight: getComputedStyle(results).maxHeight,
            overflowY: getComputedStyle(results).overflowY,
            railScrollWidth: rail?.scrollWidth, railClientWidth: rail?.clientWidth,
            documentWidth: document.documentElement.scrollWidth, viewportWidth: document.documentElement.clientWidth,
          };
        });
        const context = `${theme}/${viewport.width}px People search: ${JSON.stringify(searchGeometry)}`;
        expect(searchGeometry.scrollHeight, context).toBeGreaterThan(searchGeometry.clientHeight);
        expect(searchGeometry.clientHeight, context).toBeLessThanOrEqual(Math.min(576, viewport.height * 0.52) + 1);
        expect(Number.parseFloat(searchGeometry.maxHeight), context).toBeCloseTo(Math.min(576, viewport.height * 0.52), 1);
        expect(searchGeometry.overflowY, context).toBe('auto');
        expect(searchGeometry.scrollTop, context).toBe(0);
        expect(searchGeometry.results?.top, context).toBeGreaterThanOrEqual(0);
        expect(searchGeometry.results?.bottom, context).toBeLessThanOrEqual(viewport.height + 1);
        expect(searchGeometry.results?.top, context).toBeGreaterThanOrEqual((searchGeometry.status?.bottom ?? 0) + 8);
        expect(searchGeometry.firstResult?.top, context).toBeGreaterThanOrEqual((searchGeometry.results?.top ?? 0) - 1);
        expect(searchGeometry.firstResult?.bottom, context).toBeLessThanOrEqual((searchGeometry.results?.bottom ?? 0) + 1);
        expect(searchGeometry.lastResult?.bottom, context).toBeGreaterThan((searchGeometry.results?.bottom ?? 0) + 1);
        expect(searchGeometry.heading?.bottom, context).toBeLessThanOrEqual((searchGeometry.results?.top ?? 0) + 1);
        expect(searchGeometry.input?.bottom, context).toBeLessThanOrEqual((searchGeometry.results?.top ?? 0) + 1);
        expect(searchGeometry.modeTabs?.bottom, context).toBeLessThanOrEqual(viewport.height + 1);
        expect(searchGeometry.modeTabs?.top, context).toBeGreaterThanOrEqual(0);
        expect(searchGeometry.firstConversation?.bottom, context).toBeLessThanOrEqual(viewport.height + 1);
        expect(searchGeometry.firstConversation?.bottom, context).toBeLessThanOrEqual((searchGeometry.modeTabs?.top ?? 0) + 1);
        expect(searchGeometry.firstConversation?.top, context).toBeGreaterThanOrEqual(searchGeometry.results.bottom - 1);
        expect(searchGeometry.firstConversation?.top, context).toBeGreaterThanOrEqual(0);
        expect(searchGeometry.scrollWidth, context).toBeLessThanOrEqual(searchGeometry.clientWidth + 1);
        expect(searchGeometry.railScrollWidth, context).toBeLessThanOrEqual((searchGeometry.railClientWidth ?? 0) + 1);
        expect(searchGeometry.documentWidth, context).toBeLessThanOrEqual(searchGeometry.viewportWidth + 1);
        await owner.screenshot({path: testInfo.outputPath(`people-search-results-${theme}-${viewport.width}-top.png`), fullPage: false});

        const firstResult = searchResults.locator('.search-result').first();
        const lastResult = searchResults.locator('.search-result').last();
        await firstResult.focus();
        for (let tab = 1; tab < people.length; tab += 1) {
          await owner.keyboard.press('Tab');
          await expect(searchResults.getByRole('button', {name: `Audio call Member ${tab - 1}`, exact: true})).toBeFocused();
          await owner.keyboard.press('Tab');
          await expect(searchResults.getByRole('button', {name: `Video call Member ${tab - 1}`, exact: true})).toBeFocused();
          await owner.keyboard.press('Tab');
        }
        await expect(lastResult, `${context} keyboard focus should reach the final result`).toBeFocused();
        const searchEnd = await searchResults.evaluate(results => {
          const last = results.querySelector<HTMLElement>('.search-person:last-child .search-result');
          const bounds = last?.getBoundingClientRect();
          const region = results.getBoundingClientRect();
          const resultStyle = last ? getComputedStyle(last) : undefined;
          const outlineWidth = Number.parseFloat(resultStyle?.outlineWidth ?? '0');
          const outlineOffset = Number.parseFloat(resultStyle?.outlineOffset ?? '0');
          const borderTop = Number.parseFloat(getComputedStyle(results).borderTopWidth);
          const borderBottom = Number.parseFloat(getComputedStyle(results).borderBottomWidth);
          const rail = results.closest<HTMLElement>('.conversation-rail');
          const statusRect = rail?.querySelector<HTMLElement>('.group-search-status')?.getBoundingClientRect();
          const firstVisibleResult = Array.from(results.querySelectorAll<HTMLElement>('.search-result')).find(result => result.getBoundingClientRect().bottom > region.top);
          const firstVisibleRect = firstVisibleResult?.getBoundingClientRect();
          return {
            scrollTop: results.scrollTop, scrollHeight: results.scrollHeight, clientHeight: results.clientHeight,
            region: {top: region.top, bottom: region.bottom},
            status: statusRect && {top: statusRect.top, bottom: statusRect.bottom},
            firstVisibleResult: firstVisibleRect && {top: firstVisibleRect.top, bottom: firstVisibleRect.bottom},
            lastResult: bounds && {top: bounds.top, bottom: bounds.bottom},
            focusRing: bounds && resultStyle && {
              style: resultStyle.outlineStyle, width: outlineWidth,
              top: bounds.top - outlineOffset - outlineWidth, bottom: bounds.bottom + outlineOffset + outlineWidth,
              clipTop: region.top + borderTop, clipBottom: region.bottom - borderBottom,
            },
            documentWidth: document.documentElement.scrollWidth, viewportWidth: document.documentElement.clientWidth,
          };
        });
        expect(searchEnd.scrollTop, `${context} keyboard focus should scroll within results: ${JSON.stringify(searchEnd)}`).toBeGreaterThan(0);
        expect(searchEnd.region.top, context).toBeGreaterThanOrEqual((searchEnd.status?.bottom ?? 0) + 8);
        expect(searchEnd.lastResult?.top, context).toBeGreaterThanOrEqual(searchEnd.region.top - 1);
        expect(searchEnd.lastResult?.bottom, context).toBeLessThanOrEqual(searchEnd.region.bottom + 1);
        expect(searchEnd.focusRing?.style, `${context} focused result should have a visible outline`).not.toBe('none');
        expect(searchEnd.focusRing?.width, `${context} focused result should have a visible outline`).toBeGreaterThan(0);
        expect(searchEnd.focusRing?.top, `${context} focused result outline should remain inside the scrollport`).toBeGreaterThanOrEqual(searchEnd.focusRing?.clipTop ?? 0);
        expect(searchEnd.focusRing?.bottom, `${context} focused result outline should remain inside the scrollport`).toBeLessThanOrEqual(searchEnd.focusRing?.clipBottom ?? 0);
        expect(searchEnd.documentWidth, context).toBeLessThanOrEqual(searchEnd.viewportWidth + 1);
        await owner.screenshot({path: testInfo.outputPath(`people-search-results-${theme}-${viewport.width}-keyboard-end.png`), fullPage: false});
        if (theme === 'light' && viewport.width === 390) {
          await lastResult.press('Enter');
          await expect(owner.locator('.chat-header h2')).toHaveText('Member 10', {timeout: 10_000});
          await owner.screenshot({path: testInfo.outputPath('people-search-result-keyboard-activation-light-390.png'), fullPage: false});
          await owner.getByRole('button', {name: 'Back to chats'}).click();
          await expect(peopleSearch).toBeVisible();
        }
      }
    }
  } finally {
    await ownerContext.close();
  }
});

test('contains group member, message, and rail lists across the required viewports and themes', async ({browser}, testInfo) => {
  // This flow provisions 12 accounts, then exercises multi-region scrolling,
  // member actions, and screenshots across both themes and four viewports.
  // The isolated Docker CI runner needs more time than the local browser.
  test.setTimeout(600_000);
  const ownerEmail = uniqueEmail('group-visual-owner');
  const memberEmails = Array.from({length: 11}, (_, index) => uniqueEmail(`group-visual-member-${index}`));
  const ownerContext = await browser.newContext({viewport: {width: 2560, height: 1440}});
  const owner = await ownerContext.newPage();

  try {
    await register(owner, ownerEmail, 'Owner');
    for (const [index, email] of memberEmails.entries()) {
      const context = await browser.newContext();
      const page = await context.newPage();
      await register(page, email, `Member ${index + 1}`);
      await context.close();
    }
    await waitForLiveConnection(owner);
    const ownerToken = await authenticatedToken(ownerContext, ownerEmail, 'group-visual-owner');
    const memberIDs = await Promise.all(memberEmails.map(email => userID(ownerContext, ownerToken, email)));
    const created = await ownerContext.request.post(`${chatBase}/api/chat/groups`, {
      headers: {Authorization: `${ownerToken.token_type} ${ownerToken.access_token}`}, data: {name: 'Browser acceptance group renamed', member_ids: memberIDs},
    });
    expect(created.status()).toBe(201);
    const groupID = (await created.json() as {id: string}).id;
    const adminResponse = await ownerContext.request.patch(`${chatBase}/api/chat/groups/${groupID}/members/${memberIDs[0]}`, {
      headers: {Authorization: `${ownerToken.token_type} ${ownerToken.access_token}`}, data: {role: 'admin'},
    });
    expect(adminResponse.status()).toBe(200);
    const firstGroupMessage = `group-visual-message-${Date.now()}`;
    await reloadSession(owner);
    await expect(owner.locator('.person-option').filter({hasText: 'Browser acceptance group renamed'})).toBeVisible({timeout: 10_000});
    await owner.locator('.person-option').filter({hasText: 'Browser acceptance group renamed'}).click();
    await owner.setViewportSize({width: 2560, height: 1440});
    await setTheme(owner, 'dark');
    if (!(await owner.locator('.workspace.conversation-open').count())) await owner.locator('.person-option').filter({hasText: 'Browser acceptance group renamed'}).click();
    await owner.getByRole('button', {name: 'Manage group'}).click();
    await expect(owner.locator('.group-members li')).toHaveCount(12);
    await owner.locator('.group-manager-heading button').click();
    await expect(owner.locator('.composer')).toBeVisible();
    await owner.getByPlaceholder('Write a message…').fill(firstGroupMessage);
    await owner.getByRole('button', {name: 'Send message'}).click();
    await expect(owner.getByText(firstGroupMessage)).toBeVisible();
    for (let index = 0; index < 12; index += 1) {
      const response = await ownerContext.request.post(`${chatBase}/api/chat/groups`, {
        headers: {Authorization: `${ownerToken.token_type} ${ownerToken.access_token}`}, data: {name: `Archive group ${index + 1}`, member_ids: []},
      });
      expect(response.status()).toBe(201);
    }
    await reloadSession(owner);
    await expect(owner.locator('.person-option').filter({hasText: 'Browser acceptance group renamed'})).toBeVisible({timeout: 10_000});
    await owner.locator('.person-option').filter({hasText: 'Browser acceptance group renamed'}).click();
    await owner.getByRole('button', {name: 'Manage group'}).click();
    for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
      await assertGroupLayout(owner, testInfo, 'dark', viewport);
      await assertGroupLayout(owner, testInfo, 'light', viewport);
    }
    const adminContext = await browser.newContext({viewport: {width: 1440, height: 900}});
    try {
      const groupAdmin = await adminContext.newPage();
      await groupAdmin.goto('/login');
      await login(groupAdmin, memberEmails[0]);
      await waitForLiveConnection(groupAdmin);
      await expect(groupAdmin.locator('.person-option').filter({hasText: 'Browser acceptance group renamed'})).toBeVisible();
      await groupAdmin.locator('.person-option').filter({hasText: 'Browser acceptance group renamed'}).click();
      await groupAdmin.getByRole('button', {name: 'Manage group'}).click();
      await expect(groupAdmin.locator('.group-manager')).toBeVisible();
      for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
        for (const theme of ['dark', 'light'] as const) {
          await groupAdmin.setViewportSize(viewport);
          await setTheme(groupAdmin, theme);
          await openGroupSettings(groupAdmin);
          const adminList = groupAdmin.locator('.group-members');
          const adminGapMetrics = await adminList.evaluate(list => {
            const scroller = list as HTMLElement;
            scroller.scrollTop = 0;
            const bounds = (element: HTMLElement) => {
              const rect = element.getBoundingClientRect();
              return {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom};
            };
            const rows = Array.from(scroller.querySelectorAll<HTMLElement>(':scope > li'));
            return {
              gaps: rows.slice(0, -1).map((row, index) => rows[index + 1].getBoundingClientRect().top - row.getBoundingClientRect().bottom),
              rowGap: getComputedStyle(scroller).rowGap,
              rowCount: rows.length,
              scrollHeight: scroller.scrollHeight,
              clientHeight: scroller.clientHeight,
              scrollWidth: scroller.scrollWidth,
              clientWidth: scroller.clientWidth,
              scrollTop: scroller.scrollTop,
              list: bounds(scroller),
              firstRow: rows[0] && bounds(rows[0]),
              firstActionsContained: rows[0] && Array.from(rows[0].querySelectorAll<HTMLElement>('.member-action-button')).every(button => {
                const buttonRect = button.getBoundingClientRect();
                const rowRect = rows[0].getBoundingClientRect();
                return buttonRect.left >= rowRect.left - 1 && buttonRect.right <= rowRect.right + 1 && buttonRect.top >= rowRect.top - 1 && buttonRect.bottom <= rowRect.bottom + 1;
              }),
            };
          });
          const expectedGap = viewport.width <= 760 ? 18 : 14.5;
          expect(adminGapMetrics.rowCount).toBeGreaterThan(1);
          expect(Math.max(...adminGapMetrics.gaps) - Math.min(...adminGapMetrics.gaps)).toBeLessThanOrEqual(1);
          for (const gap of adminGapMetrics.gaps) expect(Math.abs(gap - expectedGap), `${theme}/${viewport.width}px admin card gaps ${JSON.stringify(adminGapMetrics)}`).toBeLessThanOrEqual(1);
          expect(adminGapMetrics.scrollWidth).toBeLessThanOrEqual(adminGapMetrics.clientWidth + 1);
          expect(adminGapMetrics.scrollTop).toBe(0);
          expect(adminGapMetrics.firstRow?.top).toBeGreaterThanOrEqual(adminGapMetrics.list.top - 1);
          expect(adminGapMetrics.firstRow?.bottom).toBeLessThanOrEqual(adminGapMetrics.list.bottom + 1);
          expect(adminGapMetrics.firstActionsContained).toBeTruthy();
          await groupAdmin.screenshot({path: testInfo.outputPath(`group-settings-admin-${theme}-${viewport.width}-members-top.png`), fullPage: false});
          const adminEndMetrics = await adminList.evaluate(async list => {
            const scroller = list as HTMLElement;
            scroller.scrollTop = scroller.scrollHeight;
            await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
            const rows = Array.from(scroller.querySelectorAll<HTMLElement>(':scope > li'));
            const lastRow = rows[rows.length - 1];
            let listRect = scroller.getBoundingClientRect();
            const paddingBottom = Number.parseFloat(getComputedStyle(scroller).paddingBottom);
            let alignmentAdjustment = 0;
            const firstVisibleRow = rows.find(row => row.getBoundingClientRect().bottom > listRect.top);
            const firstVisibleRect = firstVisibleRow?.getBoundingClientRect();
            if (firstVisibleRect && firstVisibleRect.top < listRect.top) {
              const clippedTop = listRect.top - firstVisibleRect.top;
              if (clippedTop > paddingBottom + 1) throw new Error(`End alignment exceeds member-list bottom-padding allowance: ${JSON.stringify({clippedTop, paddingBottom})}`);
              alignmentAdjustment = clippedTop;
              scroller.scrollTop -= clippedTop - 0.7;
              await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
              listRect = scroller.getBoundingClientRect();
            }
            const rowRect = lastRow.getBoundingClientRect();
            const actions = Array.from(lastRow.querySelectorAll<HTMLElement>('.member-action-button')).map(button => button.getBoundingClientRect());
            const visibleRows = rows.filter(row => {
              const rect = row.getBoundingClientRect();
              return rect.bottom > listRect.top && rect.top < listRect.bottom;
            }).map(row => {
              const rect = row.getBoundingClientRect();
              return {name: row.querySelector('.member-identity strong')?.textContent?.trim(), top: rect.top, bottom: rect.bottom, fullyVisible: rect.top >= listRect.top - 1 && rect.bottom <= listRect.bottom + 1};
            });
            return {scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight, scrollWidth: scroller.scrollWidth, clientWidth: scroller.clientWidth, listTop: listRect.top, listBottom: listRect.bottom, lastRow: {name: lastRow.querySelector('.member-identity strong')?.textContent?.trim(), top: rowRect.top, bottom: rowRect.bottom}, paddingBottom, alignmentAdjustment, actions: actions.map(rect => ({left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom})), rowLeft: rowRect.left, rowRight: rowRect.right, visibleRows};
          });
          expect(adminEndMetrics.scrollTop).toBeGreaterThan(0);
          expect(adminEndMetrics.alignmentAdjustment).toBeLessThanOrEqual(adminEndMetrics.paddingBottom + 1);
          expect(adminEndMetrics.scrollHeight - (adminEndMetrics.scrollTop + adminEndMetrics.clientHeight)).toBeLessThanOrEqual(adminEndMetrics.paddingBottom + 1);
          expect(adminEndMetrics.scrollWidth).toBeLessThanOrEqual(adminEndMetrics.clientWidth + 1);
          expect(adminEndMetrics.lastRow.top).toBeGreaterThanOrEqual(adminEndMetrics.listTop - 1);
          expect(adminEndMetrics.lastRow.bottom).toBeLessThanOrEqual(adminEndMetrics.listBottom - 1);
          expect(adminEndMetrics.visibleRows.some(row => row.name === adminEndMetrics.lastRow.name && row.fullyVisible)).toBeTruthy();
          expect(adminEndMetrics.actions.every(action => action.left >= adminEndMetrics.rowLeft - 1 && action.right <= adminEndMetrics.rowRight + 1 && action.top >= adminEndMetrics.lastRow.top - 1 && action.bottom <= adminEndMetrics.lastRow.bottom + 1)).toBeTruthy();
          expect(adminEndMetrics.visibleRows.every(row => row.fullyVisible), `${theme}/${viewport.width}px admin list should rest on complete rows: ${JSON.stringify(adminEndMetrics)}`).toBeTruthy();
          await groupAdmin.screenshot({path: testInfo.outputPath(`group-settings-admin-${theme}-${viewport.width}-members-end.png`), fullPage: false});
        }
      }
    } finally {
      await adminContext.close();
    }
    await assertMobileGroupRail(owner, testInfo, 'dark');
    await assertMobileGroupRail(owner, testInfo, 'light');
    const touchContext = await browser.newContext({viewport: {width: 390, height: 844}, hasTouch: true});
    try {
      const touchOwner = await touchContext.newPage();
      await touchOwner.goto('/login');
      await login(touchOwner, ownerEmail);
      await waitForLiveConnection(touchOwner);
      await setTheme(touchOwner, 'dark');
      const touchGroup = touchOwner.locator('.person-option').filter({hasText: 'Browser acceptance group renamed'});
      await expect(touchGroup).toBeVisible();
      await touchGroup.click();
      await touchOwner.getByRole('button', {name: 'Manage group'}).click();
      const touchAdminRow = touchOwner.locator('.group-members > li').filter({has: touchOwner.locator('strong').filter({hasText: /^Member 1$/})});
      const touchMakeMember = touchAdminRow.getByRole('button', {name: 'Make Member 1 a member', exact: true});
      await expect(touchMakeMember).toHaveAttribute('aria-label', 'Make Member 1 a member');
      expect(await touchMakeMember.evaluate(button => {
        const rect = button.getBoundingClientRect();
        return {width: rect.width, height: rect.height};
      })).toEqual({width: 44, height: 44});
      const touchRoleResponse = touchOwner.waitForResponse(response => response.url().endsWith(`/api/chat/groups/${groupID}/members/${memberIDs[0]}`) && response.request().method() === 'PATCH');
      await touchMakeMember.tap();
      expect((await touchRoleResponse).status()).toBe(200);
      await expect(touchAdminRow.locator('.member-identity small')).toHaveText('member');
      await touchOwner.screenshot({path: testInfo.outputPath('group-settings-touch-dark-390.png'), fullPage: false});
    } finally {
      await touchContext.close();
    }
    // Close the selected conversation through the mobile UI before reloading;
    // changing storage alone leaves the component's selection alive.
    await owner.getByRole('button', {name: 'Back to chats'}).click();
    await expect(owner.locator('.person-option.selected')).toHaveCount(0);
    await owner.setViewportSize({width: 1440, height: 900});
    await reloadSession(owner);
    await waitForLiveConnection(owner);
    const ownerGroup = owner.locator('.person-option').filter({hasText: 'Browser acceptance group renamed'});
    await expect(ownerGroup).toBeVisible();
    await ownerGroup.click();
    await expect(owner.locator('.chat-header h2')).toHaveText('Browser acceptance group renamed');
    await expect(owner.getByText('Owner made Member 1 a member.', {exact: true})).toBeVisible();
    await setTheme(owner, 'dark');
    const manageGroup = owner.getByRole('button', {name: 'Manage group'});
    if (!(await owner.locator('.group-manager').isVisible())) await manageGroup.click();
    await expect(owner.locator('.group-manager')).toBeVisible();
    await expect(owner.locator('.group-manager .group-members > li').filter({has: owner.locator('strong').filter({hasText: /^Member 1$/})}).locator('.member-identity small')).toHaveText('member');
    const groupSettingsPanel = owner.locator('.group-manager .group-settings-panel');
    const deleteButton = groupSettingsPanel.getByRole('button', {name: 'Delete group'});
    await expect(deleteButton).toBeVisible();
    await deleteButton.scrollIntoViewIfNeeded();
    await expect(owner.locator('.group-manager')).toBeVisible();
    await expect(deleteButton).toBeVisible();
    await expect(deleteButton).toBeInViewport();
    const deleteResponse = owner.waitForResponse(response => response.url().endsWith(`/api/chat/groups/${groupID}`) && response.request().method() === 'DELETE');
    await deleteButton.click();
    await expect(owner.locator('dialog.grove-confirm').getByRole('button', {name: 'Cancel'})).toBeFocused();
    await owner.locator('dialog.grove-confirm').locator('.confirm-action').click();
    expect((await deleteResponse).status()).toBe(204);
    await expect(owner.locator('.person-option').filter({hasText: 'Browser acceptance group renamed'})).toHaveCount(0);
    const deletedProjection = await ownerContext.request.get(`${chatBase}/api/chat/groups/${groupID}`, {headers: {Authorization: `${ownerToken.token_type} ${ownerToken.access_token}`}});
    expect(deletedProjection.status()).toBe(404);
  } finally {
    await ownerContext.close();
  }
});

test('removing a member from an active group call stops only that member media and sends a minimal terminal projection', async ({browser}, testInfo) => {
  test.setTimeout(120_000);
  const ownerEmail = uniqueEmail('group-call-removal-owner');
  const removedEmail = uniqueEmail('group-call-removal-member');
  const remainingEmail = uniqueEmail('group-call-removal-remaining');
  const ownerContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const removedContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const remainingContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const owner = await ownerContext.newPage();
  const removed = await removedContext.newPage();
  const remaining = await remainingContext.newPage();
  let captureTerminalProjection = false;
  const removedTerminalPayloadKeys: string[][] = [];
  const removedTerminalSupportReferences: unknown[] = [];

  try {
    await Promise.all([
      installDeterministicGroupMedia(owner, '#b84a3a'),
      installDeterministicGroupMedia(removed, '#2563eb'),
      installDeterministicGroupMedia(remaining, '#15803d'),
    ]);
    await removed.routeWebSocket('**/ws/v4*', socket => {
      const server = socket.connectToServer();
      server.onMessage(message => {
        if (typeof message === 'string') {
          try {
            const event = JSON.parse(message) as {type?: string; payload?: unknown};
            if (captureTerminalProjection && event.type === 'group.call.ended' && typeof event.payload === 'object' && event.payload !== null) {
              removedTerminalPayloadKeys.push(Object.keys(event.payload).sort());
              removedTerminalSupportReferences.push((event.payload as Record<string, unknown>)['support_ref']);
            }
          } catch { /* Preserve malformed or non-JSON frames without recording them. */ }
        }
        socket.send(message);
      });
      socket.onMessage(message => server.send(message));
    });
    await Promise.all([register(owner, ownerEmail, 'Owner'), register(removed, removedEmail, 'Removed'), register(remaining, remainingEmail, 'Remaining')]);
    await Promise.all([waitForLiveConnection(owner), waitForLiveConnection(removed), waitForLiveConnection(remaining)]);

    const token = await authenticatedToken(ownerContext, ownerEmail, 'group-call-removal-owner');
    const [removedID, remainingID] = await Promise.all([userID(ownerContext, token, removedEmail), userID(ownerContext, token, remainingEmail)]);
    const created = await ownerContext.request.post(`${chatBase}/api/chat/groups`, {
      headers: {Authorization: `${token.token_type} ${token.access_token}`},
      data: {name: 'Active call membership group', member_ids: [removedID, remainingID]},
    });
    expect(created.status()).toBe(201);
    await Promise.all([owner, removed, remaining].map(async page => {
      await reloadSession(page);
      const conversation = page.locator('.person-option').filter({hasText: 'Active call membership group'});
      await expect(conversation).toBeVisible({timeout: 10_000});
      await conversation.click();
      await expect(page.getByRole('button', {name: 'Join or start group audio call'})).toBeVisible();
    }));

    await owner.getByRole('button', {name: 'Join or start group audio call'}).click();
    await removed.getByRole('button', {name: 'Join call'}).click();
    await remaining.getByRole('button', {name: 'Join call'}).click();
    await expect(owner.locator('.group-call-panel')).toContainText('3 participants in the group call.', {timeout: 10_000});
    await expect(removed.locator('.group-call-panel')).toContainText('3 participants in the group call.', {timeout: 10_000});
    await expect.poll(async () => removed.locator('audio[groupRemoteAudio]').evaluateAll(audios => audios.length > 0 && audios.every(audio => !audio.paused)), {timeout: 10_000}).toBeTruthy();

    const group = await created.json() as {id: string; membership_revision: number};
    const renamed = await ownerContext.request.patch(`${chatBase}/api/chat/groups/${group.id}`, {
      headers: {Authorization: `${token.token_type} ${token.access_token}`},
      data: {name: 'Renamed during call'},
    });
    expect(renamed.status()).toBe(200);
    expect(group.membership_revision).toBeGreaterThan(0);
    expect((await renamed.json()).membership_revision).toBe(group.membership_revision);
    for (const page of [owner, removed, remaining]) {
      await expect(page.locator('.person-option').filter({hasText: 'Renamed during call'})).toHaveCount(1);
      await expect(page.locator('.group-call-panel')).toContainText('3 participants in the group call.');
      await expect(page.locator('audio[groupRemoteAudio]').first()).toHaveJSProperty('paused', false);
    }

    captureTerminalProjection = true;
    const deletion = await ownerContext.request.delete(`${chatBase}/api/chat/groups/${group.id}/members/${removedID}`, {
      headers: {Authorization: `${token.token_type} ${token.access_token}`},
    });
    expect(deletion.status()).toBe(200);
    await expect.poll(() => removedTerminalPayloadKeys.length, {timeout: 10_000}).toBeGreaterThan(0);
    expect(removedTerminalPayloadKeys).toEqual(removedTerminalPayloadKeys.map(keys => {
      expect(keys).toEqual(expect.arrayContaining(['generation', 'room_id', 'state_revision', 'status', 'support_ref']));
      expect(keys).toHaveLength(5);
      return keys;
    }));
    expect(removedTerminalSupportReferences.length).toBeGreaterThan(0);
    for (const supportReference of removedTerminalSupportReferences) {
      expect(supportReference).toEqual(expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i));
    }
    await expect(removed.locator('.group-call-terminal')).toContainText('Group call ended.', {timeout: 10_000});
    await expect(removed.locator('.group-call-devices')).not.toBeVisible();
    await expect(removed.locator('.group-call-actions')).not.toBeVisible();
    await expect(owner.locator('.group-call-terminal')).toContainText('Group call ended.', {timeout: 10_000});
    await expect(remaining.locator('.group-call-terminal')).toContainText('Group call ended.', {timeout: 10_000});
    await expect(removed.locator('.person-option').filter({hasText: 'Renamed during call'})).toHaveCount(0);
    await expect(owner.locator('audio[groupRemoteAudio]')).toHaveCount(0);
    await expect(remaining.locator('audio[groupRemoteAudio]')).toHaveCount(0);
    for (const page of [owner, removed, remaining]) {
      await expect.poll(() => page.evaluate(() => {
        const tracks = (window as Window & {__groupLocalTracks?: MediaStreamTrack[]}).__groupLocalTracks ?? [];
        return tracks.length > 0 && tracks.every(track => track.readyState === 'ended');
      }), {timeout: 10_000}).toBeTruthy();
    }

    const message = `remaining-authorized-${Date.now()}`;
    await remaining.getByPlaceholder('Write a message…').fill(message);
    await remaining.getByRole('button', {name: 'Send message'}).click();
    await expect(owner.getByText(message)).toBeVisible({timeout: 10_000});
    await expect(removed.getByText(message)).toHaveCount(0);
    await owner.screenshot({path: testInfo.outputPath('group-call-removal-owner-terminal.png'), fullPage: false});
    await removed.screenshot({path: testInfo.outputPath('group-call-removal-removed-terminal.png'), fullPage: false});
    await remaining.screenshot({path: testInfo.outputPath('group-call-removal-remaining-active.png'), fullPage: false});
  } finally {
    await Promise.allSettled([ownerContext.close(), removedContext.close(), remainingContext.close()]);
  }
});

test('hands a three-person group call from A to B to C and lets C leave and rejoin B', async ({browser}, testInfo) => {
  test.setTimeout(150_000);
  const participants = [
    {name: 'A', email: uniqueEmail('handoff-a'), viewport: {width: 1440, height: 900}, color: '#b84a3a'},
    {name: 'B', email: uniqueEmail('handoff-b'), viewport: {width: 1440, height: 900}, color: '#2563eb'},
    {name: 'C', email: uniqueEmail('handoff-c'), viewport: {width: 390, height: 844}, color: '#15803d'},
  ];
  const contexts = await Promise.all(participants.map(({viewport}) => browser.newContext({viewport})));
  const [a, b, c] = await Promise.all(contexts.map(context => context.newPage()));

  try {
    for (const [index, {email, name, color}] of participants.entries()) {
      await installDeterministicGroupMedia([a, b, c][index], color);
      await register([a, b, c][index], email, `Person ${name}`);
    }
    await Promise.all([a, b, c].map(waitForLiveConnection));
    const token = await authenticatedToken(contexts[0], participants[0].email, 'handoff-a');
    const memberIDs = await Promise.all(participants.slice(1).map(participant => userID(contexts[0], token, participant.email)));
    const directConversation = await contexts[0].request.post(`${chatBase}/api/chat/conversations`, {
      headers: {Authorization: `${token.token_type} ${token.access_token}`},
      data: {other_user_id: memberIDs[1]},
    });
    expect([200, 201]).toContain(directConversation.status());
    const created = await contexts[0].request.post(`${chatBase}/api/chat/groups`, {
      headers: {Authorization: `${token.token_type} ${token.access_token}`},
      data: {name: 'Three-person handoff', member_ids: memberIDs},
    });
    expect(created.status()).toBe(201);
    const handoffGroupID = (await created.json() as {id: string}).id;
    for (const page of [a, b, c]) {
      await reloadSession(page);
      await waitForLiveConnection(page);
      const group = page.locator('.person-option').filter({hasText: 'Three-person handoff'});
      await expect(group).toBeVisible({timeout: 10_000});
      await group.click();
      await expect(page.getByRole('button', {name: 'Join or start group audio call'})).toBeEnabled();
    }
    await setTheme(a, 'light');
    await setTheme(b, 'dark');
    await setTheme(c, 'light');

    // A calls. Both B and C receive their own Join action before either joins.
    await a.getByRole('button', {name: 'Join or start group audio call'}).click();
    await Promise.all([b, c].map(page => expect(page.getByRole('button', {name: 'Join call'})).toBeVisible({timeout: 10_000})));
    await c.screenshot({path: testInfo.outputPath('handoff-a-incoming-c-light-390.png'), fullPage: false});
    await b.getByRole('button', {name: 'Join call'}).click();
    await expect(a.locator('.group-call-panel')).toContainText('2 participants in the group call.', {timeout: 10_000});
    await expect(a.locator('.group-invitation-status')).toBeVisible();
    await c.getByRole('button', {name: 'Join call'}).click();
    await Promise.all([a, b, c].map(page => expect(page.locator('.group-call-panel')).toContainText('3 participants in the group call.', {timeout: 10_000})));
    await Promise.all([a, b, c].map(page => expect(page.locator('.group-invitation-status')).toHaveCount(0)));
    for (const [page, name] of [[a, 'light-desktop'], [b, 'dark-desktop'], [c, 'light-mobile']] as const) {
      const containment = await page.evaluate(() => ({width: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth}));
      expect(containment.width).toBeLessThanOrEqual(containment.viewport);
      await page.screenshot({path: testInfo.outputPath(`handoff-complete-${name}.png`), fullPage: false});
    }
    await setTheme(c, 'dark');
    await expect(c.locator('.group-invitation-status')).toHaveCount(0);
    await c.screenshot({path: testInfo.outputPath('handoff-complete-dark-mobile.png'), fullPage: false});
    await setTheme(c, 'light');
    await Promise.all([a, b, c].map(assertGroupCallAudioConnected));
    await a.waitForTimeout(2_000);
    await a.getByRole('button', {name: 'Leave or end group call'}).click();
    await a.getByRole('dialog', {name: 'Leave or end group call?'}).getByRole('button', {name: 'End for everyone'}).click();
    await expect(a.locator('dialog.grove-confirm').getByRole('button', {name: 'Cancel'})).toBeFocused();
    await a.locator('dialog.grove-confirm').locator('.confirm-action').click();
     await Promise.all([a, b, c].map(page => expect(page.locator('.group-call-terminal .call-terminal-message')).toHaveText('Group call ended.', {timeout: 10_000})));
    const firstEndPresentation = await Promise.all([a, b, c].map(page => page.evaluate(() => {
      const host = document.querySelector('app-home');
      const component = host && window.ng ? window.ng.getComponent(host) as {
        selectedConversation?: {id?: string};
        groupCall?: {state?: {phase?: string; conversationID?: string; room?: {conversation_id?: string}}};
      } : undefined;
      return {
        selectedConversationID: component?.selectedConversation?.id,
        callPhase: component?.groupCall?.state?.phase,
        callOrigin: component?.groupCall?.state?.conversationID,
        roomConversationID: component?.groupCall?.state?.room?.conversation_id,
        terminalNotice: document.querySelector('.group-call-terminal .call-terminal-message')?.textContent?.trim(),
      };
    })));
    expect(firstEndPresentation.map(state => state.selectedConversationID)).toEqual([handoffGroupID, handoffGroupID, handoffGroupID]);
    expect(firstEndPresentation.map(state => state.terminalNotice)).toEqual(['Group call ended.', 'Group call ended.', 'Group call ended.']);

    // B calls. C leaves while A and B remain connected, then uses the primary
    // discover/join action rather than starting a competing room.
    await b.getByRole('button', {name: 'Join or start group audio call'}).click();
    await Promise.all([a, c].map(page => expect(page.getByRole('button', {name: 'Join call'})).toBeVisible({timeout: 10_000})));
    await a.getByRole('button', {name: 'Join call'}).click();
    await c.getByRole('button', {name: 'Join call'}).click();
    await Promise.all([a, b, c].map(page => expect(page.locator('.group-call-panel')).toContainText('3 participants in the group call.', {timeout: 10_000})));
    await c.getByRole('button', {name: 'Leave or end group call'}).click();
    await c.getByRole('button', {name: 'Leave call'}).click();
    await expect(c.locator('.group-call-panel')).toHaveCount(0);
    await expect(c.locator('.group-call-terminal')).toContainText('You left the group call.');
    await c.screenshot({path: testInfo.outputPath('handoff-c-left-origin-group-390.png'), fullPage: false});
    await c.getByRole('button', {name: 'Back to chats'}).click();
    await c.locator('.person-option').filter({hasText: 'Person A'}).click();
    await expect(c.locator('.group-call-terminal')).toHaveCount(0);
    await expect(c.locator('.message-history')).toBeVisible();
    await c.screenshot({path: testInfo.outputPath('handoff-c-left-unrelated-direct-390.png'), fullPage: false});
    await c.getByRole('button', {name: 'Back to chats'}).click();
    await c.locator('.person-option').filter({hasText: 'Three-person handoff'}).click();
    await expect(c.locator('.group-call-terminal')).toHaveText(/You left the group call\.|Group call ended\./);
    await Promise.all([a, b].map(page => expect(page.locator('.group-call-panel')).toContainText('2 participants in the group call.', {timeout: 10_000})));
    await expect(c.locator('.group-call-panel')).toHaveCount(0);
    await expect(c.locator('.message-history')).toBeVisible();
    await expect(c.locator('audio[groupRemoteAudio]')).toHaveCount(0);
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(c, theme);
      const primaryCall = c.getByRole('button', {name: 'Join or start group audio call'});
      await expect(primaryCall).toBeVisible();
      await expect(primaryCall).toBeEnabled();
      const rect = await primaryCall.boundingBox();
      expect(rect?.x).toBeGreaterThanOrEqual(0);
      expect((rect?.x ?? 390) + (rect?.width ?? 390)).toBeLessThanOrEqual(390);
      await c.screenshot({path: testInfo.outputPath(`handoff-b-c-left-${theme}-390.png`), fullPage: false});
    }
    await setTheme(c, 'light');
    await c.evaluate(() => { (window as Window & {__denyGroupMicrophone: boolean}).__denyGroupMicrophone = true; });
    await c.getByRole('button', {name: 'Join or start group audio call'}).click();
    await expect(c.locator('.group-call-terminal')).toContainText('Microphone permission was denied.');
    await expect(c.getByRole('button', {name: 'Join or start group audio call'})).toBeVisible();
    await expect(c.getByRole('button', {name: 'Join or start group audio call'})).toBeEnabled();
    await expect(c.locator('.group-call-panel')).toHaveCount(0);
    await assertTerminalCapture(c, 'light', {width: 390, height: 844});
    await c.screenshot({path: testInfo.outputPath('handoff-b-c-rejoin-permission-denied-light-390.png'), fullPage: false});
    console.log(`HANDOFF_REJOIN_FAILURE_SCREENSHOT ${testInfo.outputPath('handoff-b-c-rejoin-permission-denied-light-390.png')}`);
    await c.evaluate(() => { (window as Window & {__denyGroupMicrophone: boolean}).__denyGroupMicrophone = false; });
    await setTheme(c, 'dark');
    await c.getByRole('button', {name: 'Join or start group audio call'}).click();
    await Promise.all([a, b, c].map(page => expect(page.locator('.group-call-panel')).toContainText('3 participants in the group call.', {timeout: 10_000})));
    await assertGroupCallAudioConnected(c);
    await c.screenshot({path: testInfo.outputPath('handoff-b-c-rejoined-dark-390.png'), fullPage: false});
    await c.getByRole('button', {name: 'Minimize group call'}).click();
    await c.getByRole('button', {name: 'Back to chats'}).click();
    await c.locator('.person-option').filter({hasText: 'Person A'}).click();
    await b.getByRole('button', {name: 'Leave or end group call'}).click();
    await b.getByRole('dialog', {name: 'Leave or end group call?'}).getByRole('button', {name: 'End for everyone'}).click();
    await expect(b.locator('dialog.grove-confirm').getByRole('button', {name: 'Cancel'})).toBeFocused();
    await b.locator('dialog.grove-confirm').locator('.confirm-action').click();
    await Promise.all([a, b].map(page => expect(page.locator('.group-call-terminal')).toContainText('Group call ended.', {timeout: 10_000})));
    await expect(c.locator('.group-call-terminal')).toHaveCount(0);
    await c.getByRole('button', {name: 'Back to chats'}).click();
    await c.locator('.person-option').filter({hasText: 'Three-person handoff'}).click();
    await expect(c.locator('.group-call-terminal')).toContainText('Group call ended.', {timeout: 5_000});
    await c.screenshot({path: testInfo.outputPath('handoff-c-ended-origin-group-390.png'), fullPage: false});
    await c.getByRole('button', {name: 'Back to chats'}).click();
    await c.locator('.person-option').filter({hasText: 'Person A'}).click();
    await expect(c.locator('.group-call-terminal')).toHaveCount(0);
    await c.screenshot({path: testInfo.outputPath('handoff-c-ended-unrelated-direct-390.png'), fullPage: false});
    await c.getByRole('button', {name: 'Back to chats'}).click();
    await c.locator('.person-option').filter({hasText: 'Three-person handoff'}).click();

    // C starts the next room; both former participants receive Join and connect.
    await c.getByRole('button', {name: 'Join or start group audio call'}).click();
    await Promise.all([a, b].map(page => expect(page.getByRole('button', {name: 'Join call'})).toBeVisible({timeout: 10_000})));
    await a.getByRole('button', {name: 'Join call'}).click();
    await b.getByRole('button', {name: 'Join call'}).click();
    await Promise.all([a, b, c].map(page => expect(page.locator('.group-call-panel')).toContainText('3 participants in the group call.', {timeout: 10_000})));
    await Promise.all([a, b, c].map(assertGroupCallAudioConnected));
    await c.screenshot({path: testInfo.outputPath('handoff-c-active-dark-390.png'), fullPage: false});
    await c.getByRole('button', {name: 'Leave or end group call'}).click();
    await c.getByRole('dialog', {name: 'Leave or end group call?'}).getByRole('button', {name: 'End for everyone'}).click();
    await expect(c.locator('dialog.grove-confirm').getByRole('button', {name: 'Cancel'})).toBeFocused();
    await c.locator('dialog.grove-confirm').locator('.confirm-action').click();
    await Promise.all([a, b, c].map(page => expect(page.locator('.group-call-terminal')).toContainText('Group call ended.', {timeout: 10_000})));
    for (const page of [a, b, c]) await expect(page.getByText('Group call unavailable: user is already in a call')).toHaveCount(0);
  } finally {
    await Promise.allSettled(contexts.map(context => context.close()));
  }
});

test('ringing group call keeps quality accessible during manual support copy', async ({browser}, info) => {
  test.setTimeout(60_000);
  const owner = await browser.newPage({viewport: {width: 1440, height: 900}});
  const member = await browser.newPage();
  const email = uniqueEmail('quality-owner');
  const peer = uniqueEmail('quality-member');
  try {
    await register(owner, email, 'Quality owner');
    await register(member, peer, 'Quality member');
    const token = await authenticatedToken(owner.context(), email, 'quality-owner');
    const memberID = await userID(owner.context(), token, peer);
    const created = await owner.request.post(`${chatBase}/api/chat/groups`, {
      headers: {Authorization: `${token.token_type} ${token.access_token}`},
      data: {name: 'Quality access', member_ids: [memberID]},
    });
    expect(created.status()).toBe(201);
    await reloadSession(owner);
    await owner.locator('.person-option').filter({hasText: 'Quality access'}).click();
    await owner.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: {writeText: async () => { throw new Error('clipboard denied'); }},
    }));
    await owner.getByRole('button', {name: 'Join or start group audio call'}).click();
    await owner.getByRole('button', {name: 'More call options'}).click();
    const quality = owner.locator('.group-call-devices .call-quality-trigger');
    const manual = owner.getByLabel('Support reference, select and copy manually', {exact: true});
    for (const theme of ['dark', 'light'] as const) {
      await setTheme(owner, theme);
      for (const [width, height] of [[390, 640], [320, 640], [844, 390], [390, 844], [1024, 768], [1440, 900], [2560, 1440]]) {
        await owner.setViewportSize({width, height});
        await owner.locator('.group-call-support').getByRole('button', {name: 'Copy support reference'}).click();
        await expect(manual).toBeVisible();
        await owner.locator('.group-call-content').evaluate(content => content.scrollTop = content.scrollHeight);
        await quality.focus();
        const bounds = await quality.evaluate(element => {
          const box = element.getBoundingClientRect();
          const content = element.closest('.group-call-content')?.getBoundingClientRect();
          const footer = document.querySelector('.zwei-call-frame-footer')?.getBoundingClientRect();
          if (!content || !footer) throw new Error('Missing call boundaries');
          return {top: box.top, bottom: box.bottom, start: Math.max(0, content.top),
            end: Math.min(content.bottom, footer.left < box.right ? footer.top : innerHeight, innerHeight),
            overflow: document.documentElement.scrollWidth - innerWidth};
        });
        await owner.screenshot({path: info.outputPath(`quality-${theme}-${width}x${height}.png`)});
        await expect(owner.locator('.group-invitation-status')).toBeInViewport({ratio: 1});
        expect(bounds.overflow).toBeLessThanOrEqual(1);
        expect(bounds.top, JSON.stringify(bounds)).toBeGreaterThanOrEqual(bounds.start - 1);
        expect(bounds.bottom, JSON.stringify(bounds)).toBeLessThanOrEqual(bounds.end + 1);
        await expect(manual).toBeInViewport({ratio: 1});
        await expect(owner.getByRole('button', {name: 'Leave or end group call'})).toBeInViewport({ratio: 1});
        await quality.press('Enter');
        await expect(quality).toHaveAttribute('aria-expanded', 'true');
        await expect(owner.locator('.call-quality-listbox')).toBeInViewport({ratio: 1});
        await expect(quality).toBeInViewport({ratio: 1});
        await owner.screenshot({path: info.outputPath(`picker-${theme}-${width}x${height}.png`)});
        const layout = await quality.evaluate(trigger => {
          const box = (selector: string) => {
            const node = document.querySelector(selector);
            if (!node) throw new Error(`Missing ${selector}`);
            return node.getBoundingClientRect();
          };
          const picker = box('.cdk-overlay-pane.call-group-quality-picker');
          const card = box('.group-call-card');
          const copy = box('.group-call-support button');
          const label = box('.group-call-devices .call-quality-control > span');
          const content = box('.group-call-content');
          const value = trigger.querySelector('.call-quality-value');
          if (!value) throw new Error('Missing selected quality');
          return {
            cardInset: Math.min(picker.left - card.left, card.right - picker.right,
              picker.top - card.top, card.bottom - picker.bottom),
            copyGap: Math.max(copy.top - picker.bottom, copy.left - picker.right,
              picker.left - copy.right, picker.top - copy.bottom),
            labelInset: Math.min(label.top - content.top, content.bottom - label.bottom),
            valueOverflow: Math.max(value.scrollWidth - value.clientWidth, value.scrollHeight - value.clientHeight),
          };
        });
        const context = `${theme} ${width}x${height}: ${JSON.stringify(layout)}`;
        expect.soft(layout.cardInset, context).toBeGreaterThanOrEqual(0);
        expect.soft(layout.copyGap, context).toBeGreaterThanOrEqual(1);
        expect.soft(layout.labelInset, context).toBeGreaterThanOrEqual(0);
        expect.soft(layout.valueOverflow, context).toBe(0);
        await owner.keyboard.press('Escape');
        await expect(quality).toBeFocused();
      }
    }
  } finally {
    await Promise.all([owner.close(), member.close()]);
  }
});

test('group invitation expires without ending and solo starter can stay or end', async ({browser}, testInfo) => {
  test.setTimeout(180_000);
  const ownerEmail = uniqueEmail('group-deadline-owner');
  const memberEmail = uniqueEmail('group-deadline-member');
  const ownerContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const memberContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const owner = await ownerContext.newPage();
  const member = await memberContext.newPage();
  const commands: string[] = [];
  try {
    await owner.routeWebSocket('**/ws/v4*', socket => {
      const server = socket.connectToServer();
      server.onMessage(message => socket.send(message));
      socket.onMessage(message => {
        if (typeof message === 'string') {
          try { const parsed = JSON.parse(message) as {type?: string}; if (parsed.type) commands.push(parsed.type); } catch { /* Forward unchanged. */ }
        }
        server.send(message);
      });
    });
    await Promise.all([installDeterministicGroupMedia(owner, '#b84a3a'), installDeterministicGroupMedia(member, '#2563eb')]);
    await register(owner, ownerEmail, 'Deadline owner');
    await register(member, memberEmail, 'Deadline member');
    await Promise.all([waitForLiveConnection(owner), waitForLiveConnection(member)]);
    const token = await authenticatedToken(ownerContext, ownerEmail, 'group-deadline-owner');
    const memberID = await userID(ownerContext, token, memberEmail);
    const created = await ownerContext.request.post(`${chatBase}/api/chat/groups`, {
      headers: {Authorization: `${token.token_type} ${token.access_token}`},
      data: {name: 'Invitation deadline group', member_ids: [memberID]},
    });
    expect(created.status()).toBe(201);
    for (const page of [owner, member]) {
      await reloadSession(page);
      await page.locator('.person-option').filter({hasText: 'Invitation deadline group'}).click();
      await expect(page.getByRole('button', {name: 'Join or start group audio call'})).toBeEnabled({timeout: 10_000});
    }
    await owner.getByRole('button', {name: 'Join or start group audio call'}).click();
    await expect(owner.locator('.group-invitation-status')).toBeVisible({timeout: 10_000});
    await expect(member.locator('.group-invitation-status')).toBeVisible({timeout: 10_000});
    await expect(member.getByRole('button', {name: 'Join call'})).toBeVisible();
    await owner.getByRole('button', {name: 'Minimize group call'}).click();
    const prompt = owner.locator('.group-solo-prompt, .solo-strip');
    await expect(prompt).toBeVisible({timeout: 40_000});
    await expect(owner.locator('.group-invitation-status')).toHaveCount(0);
    await expect(member.locator('.group-invitation-status')).toHaveCount(0, {timeout: 5_000});
    await expect(member.getByRole('button', {name: 'Join call'})).toBeVisible();
    expect(commands.filter(type => type === 'group.call.end')).toHaveLength(0);
    await expect(prompt).toHaveCount(1);

    // Acceptance matrix for the prompt in its minimized state, including keyboard focus.
    for (const theme of ['dark', 'light'] as const) {
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
        await owner.setViewportSize(viewport);
        await setTheme(owner, theme);
        await owner.keyboard.press('Tab');
        await prompt.getByRole('button', {name: 'Stay in call'}).focus();
        await expect(prompt.getByRole('button', {name: 'Stay in call'})).toBeFocused();
        const geometry = await prompt.evaluate(element => {
          const rect = (node: Element) => { const r = node.getBoundingClientRect(); return {left: r.left, right: r.right, top: r.top, bottom: r.bottom}; };
          const buttons = Array.from(element.querySelectorAll('button')).filter(button => button.checkVisibility()).map(rect);
          const banner = document.querySelector('app-minimized-call-banner');
          const focus = element.querySelector('button:focus-visible');
          return {prompt: rect(element), buttons, banner: banner && rect(banner), focusOutline: focus && getComputedStyle(focus).outlineStyle, scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth};
        });
        const context = `${theme}/${viewport.width}: ${JSON.stringify(geometry)}`;
        expect(geometry.scrollWidth, context).toBeLessThanOrEqual(geometry.clientWidth + 1);
        expect(geometry.prompt.left, context).toBeGreaterThanOrEqual(0);
        expect(geometry.prompt.right, context).toBeLessThanOrEqual(viewport.width + 1);
        expect(geometry.prompt.top, context).toBeGreaterThanOrEqual(0);
        expect(geometry.prompt.bottom, context).toBeLessThanOrEqual(viewport.height + 1);
        await expect(owner.locator('app-minimized-call-banner')).toHaveCount(1);
        await expect(owner.locator('.group-solo-prompt')).toHaveCount(0);
        await expect(prompt.getByRole('button', {name: 'Leave or end group call'})).toHaveCount(1);
        expect(geometry.buttons).toHaveLength(viewport.width > 760 ? 6 : 4);
        for (const button of geometry.buttons) {
          expect(button.left, context).toBeGreaterThanOrEqual(geometry.prompt.left - 1);
          expect(button.right, context).toBeLessThanOrEqual(geometry.prompt.right + 1);
          expect(button.top, context).toBeGreaterThanOrEqual(geometry.prompt.top - 1);
          expect(button.bottom, context).toBeLessThanOrEqual(geometry.prompt.bottom + 1);
        }
        const [a, b] = geometry.buttons;
        expect(a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top, context).toBe(false);
        if (geometry.banner) expect(geometry.banner.bottom, context).toBeGreaterThanOrEqual(geometry.prompt.bottom - 1);
        expect(geometry.focusOutline, context).toBeTruthy();
        expect(geometry.focusOutline, context).not.toBe('none');
        expect((await measureRenderedTextContrastAtSurface(prompt.locator('small'))).ratio, context).toBeGreaterThanOrEqual(4.5);
        await owner.screenshot({path: testInfo.outputPath(`group-invitation-prompt-minimized-${theme}-${viewport.width}.png`)});
        for (const name of ['Stay in call', 'Leave or end group call']) {
          const contrast = await measureRenderedTextContrast(prompt.getByRole('button', {name}));
          expect(contrast.ratio, `${context} ${name} contrast: ${JSON.stringify(contrast)}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
    await owner.setViewportSize({width: 1440, height: 900});
    await owner.getByRole('button', {name: 'Return to group call'}).click();
    await expect(prompt).toBeVisible();
    for (const theme of ['dark', 'light'] as const) {
      for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
        await owner.setViewportSize(viewport);
        await setTheme(owner, theme);
        const restored = await owner.evaluate(() => {
          const prompt = document.querySelector('.group-solo-prompt')?.getBoundingClientRect();
          const frame = document.querySelector('.group-call-card')?.getBoundingClientRect();
          return {prompt: prompt && {left: prompt.left, right: prompt.right, top: prompt.top, bottom: prompt.bottom}, frame: frame && {left: frame.left, right: frame.right, top: frame.top, bottom: frame.bottom}, width: document.documentElement.scrollWidth, client: document.documentElement.clientWidth};
        });
        const context = `${theme}/${viewport.width} restored: ${JSON.stringify(restored)}`;
        expect(restored.prompt, context).not.toBeNull();
        expect(restored.frame, context).not.toBeNull();
        expect(restored.width, context).toBeLessThanOrEqual(restored.client + 1);
        expect(restored.prompt?.bottom, context).toBeLessThanOrEqual((restored.frame?.top ?? 0) + 1);
        expect(restored.frame?.bottom, context).toBeLessThanOrEqual(viewport.height + 1);
        await owner.screenshot({path: testInfo.outputPath(`group-invitation-prompt-restored-${theme}-${viewport.width}.png`)});
      }
    }
    // A late member can still join; joining dismisses the pending prompt.
    await member.getByRole('button', {name: 'Join call'}).click();
    await expect(prompt).toHaveCount(0, {timeout: 10_000});
    await expect(owner.locator('.group-call-panel')).toContainText('2 participants in the group call.', {timeout: 10_000});
    await owner.getByRole('button', {name: 'Leave or end group call'}).click();
    await owner.getByRole('dialog', {name: 'Leave or end group call?'}).getByRole('button', {name: 'End for everyone'}).click();
    await expect(owner.locator('dialog.grove-confirm').getByRole('button', {name: 'Cancel'})).toBeFocused();
    await owner.locator('dialog.grove-confirm').locator('.confirm-action').click();
    await expect(member.locator('.group-call-terminal')).toContainText('Group call ended.', {timeout: 10_000});
    await expect(owner.getByRole('button', {name: 'Join or start group audio call'})).toBeEnabled({timeout: 10_000});

    // A second room exercises Stay once, then a third exercises explicit End.
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(owner, theme);
      for (const width of [1440, 390]) {
        await owner.setViewportSize({width, height: 844});
        const more = owner.getByRole('button', {name: 'More chat actions'});
        await more.click();
        const sheet = owner.getByRole('dialog', {name: 'Chat actions'});
        await expect(sheet).toBeInViewport({ratio: 1});
        await expect(sheet.getByRole('button', {name: 'Manage group'})).toBeVisible();
        expect(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth &&
          [...el.querySelectorAll(':scope > button')].every(row => row.querySelector('zwei-icon') &&
            row.getBoundingClientRect().height >= 44 && getComputedStyle(row).borderTopWidth === '0px'))).toBe(true);
        await owner.screenshot({path: testInfo.outputPath(`chat-actions-${theme}-${width}.png`)});
        await owner.keyboard.press('Escape');
        await expect(more).toBeFocused();
      }
    }
    await owner.getByRole('button', {name: 'Join or start group audio call'}).click();
    await expect(prompt).toBeVisible({timeout: 40_000});
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(owner, theme);
      for (const width of [1090, 1440, 390]) {
        await owner.setViewportSize({width, height: 826});
        await expect(owner.locator('.chat-header')).toBeHidden();
        await expect(owner.locator('.group-call-participants app-avatar')).toBeVisible();
        await expect(owner.locator('.group-call-devices')).toBeHidden();
        await expect(owner.locator('.group-call-actions')).toBeInViewport({ratio: 1});
        await owner.screenshot({path: testInfo.outputPath(`solo-audio-${theme}-${width}.png`)});
      }
    }
    await prompt.getByRole('button', {name: 'Stay in call'}).click();
    await expect(prompt).toHaveCount(0);
    await expect(owner.getByRole('button', {name: 'Leave or end group call'})).toBeVisible();
    await owner.getByRole('button', {name: 'Leave or end group call'}).click();
    await owner.getByRole('dialog', {name: 'Leave or end group call?'}).getByRole('button', {name: 'End for everyone'}).click();
    await expect(owner.locator('dialog.grove-confirm').getByRole('button', {name: 'Cancel'})).toBeFocused();
    await owner.locator('dialog.grove-confirm').locator('.confirm-action').click();
    await expect(owner.getByRole('button', {name: 'Join or start group audio call'})).toBeEnabled({timeout: 10_000});
    await owner.setViewportSize({width: 1090, height: 826});
    await owner.getByRole('button', {name: 'Start group video call'}).click();
    await expect(prompt).toBeVisible({timeout: 40_000});
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(owner, theme);
      for (const width of [1090, 1440, 390]) {
        await owner.setViewportSize({width, height: 826});
        await expect(owner.locator('.group-call-card .zwei-call-frame-header')).toBeHidden();
        await expect(owner.locator('.video-toolbar')).toBeVisible();
        if (width > 760) await expect(owner.locator('.workspace')).toHaveClass(/stage-messages/);
        await expect.poll(() => owner.locator('.group-call-content').evaluate(body => {
          const video = body.querySelector('video');
          const rect = video?.getBoundingClientRect();
          const bar = document.querySelector('.group-call-actions')?.getBoundingClientRect();
          return !!rect && !!bar && rect.height > body.clientHeight * .8 && rect.bottom <= bar.top &&
            bar.bottom <= innerHeight && body.scrollWidth <= body.clientWidth;
        })).toBe(true);
        await owner.screenshot({path: testInfo.outputPath(`solo-video-${theme}-${width}.png`)});
      }
    }
    await prompt.getByRole('button', {name: 'End call'}).click();
    const confirmation = owner.getByRole('dialog', {name: 'End this call for everyone?'});
    await expect(confirmation).toBeVisible();
    await owner.screenshot({path: testInfo.outputPath('solo-end-confirm.png')});
    await owner.keyboard.press('Escape');
    await expect(prompt.getByRole('button', {name: 'End call'})).toBeFocused();
    await prompt.getByRole('button', {name: 'End call'}).click();
    await expect(owner.locator('dialog.grove-confirm').getByRole('button', {name: 'Cancel'})).toBeFocused();
    await owner.locator('dialog.grove-confirm').locator('.confirm-action').click();
    await expect(prompt).toHaveCount(0);
    await expect(owner.locator('.group-call-terminal')).toContainText('Group call ended.');
  } finally {
    await Promise.allSettled([ownerContext.close(), memberContext.close()]);
  }
});

test('runs a deterministic three-member group media lifecycle', async ({browser}, testInfo) => {
  test.setTimeout(240_000);
  const ownerEmail = uniqueEmail('group-media-owner');
  const memberEmail = uniqueEmail('group-media-member');
  const observerEmail = uniqueEmail('group-media-observer');
  const ownerContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const memberContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const observerContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const owner = await ownerContext.newPage();
  const member = await memberContext.newPage();
  const observer = await observerContext.newPage();
  let dropObserverTerminal = false;

  try {
    await observer.routeWebSocket('**/ws/v4*', socket => {
      const server = socket.connectToServer();
      server.onMessage(message => {
        if (dropObserverTerminal && typeof message === 'string') {
          try { if ((JSON.parse(message) as {type?: string}).type === 'group.call.ended') return; } catch { /* Forward non-JSON frames unchanged. */ }
        }
        socket.send(message);
      });
      socket.onMessage(message => server.send(message));
    });
    await Promise.all([
      installDeterministicGroupMedia(owner, '#b84a3a'),
      installDeterministicGroupMedia(member, '#2563eb'),
      installDeterministicGroupMedia(observer, '#15803d'),
    ]);
    await register(owner, ownerEmail, 'Group owner');
    await register(member, memberEmail, 'Group member');
    await register(observer, observerEmail, 'Group observer');
    await Promise.all([waitForLiveConnection(owner), waitForLiveConnection(member), waitForLiveConnection(observer)]);

    const ownerToken = await authenticatedToken(ownerContext, ownerEmail, 'group-media-owner');
    const [memberID, observerID] = await Promise.all([
      userID(ownerContext, ownerToken, memberEmail),
      userID(ownerContext, ownerToken, observerEmail),
    ]);
    const created = await ownerContext.request.post(`${chatBase}/api/chat/groups`, {
      headers: {Authorization: `${ownerToken.token_type} ${ownerToken.access_token}`},
      data: {name: 'Deterministic media group', member_ids: [memberID, observerID]},
    });
    expect(created.status()).toBe(201);
    const otherConversation = await ownerContext.request.post(`${chatBase}/api/chat/groups`, {
      headers: {Authorization: `${ownerToken.token_type} ${ownerToken.access_token}`},
      data: {name: 'Another group conversation', member_ids: [memberID]},
    });
    expect(otherConversation.status()).toBe(201);

    for (const page of [owner, member, observer]) {
      await reloadSession(page);
      const group = page.locator('.person-option').filter({hasText: 'Deterministic media group'});
      await expect(group).toBeVisible({timeout: 10_000});
      await group.click();
      const startGroupCall = page.getByRole('button', {name: 'Join or start group audio call'});
      await expect(startGroupCall).toBeVisible();
      await expect(startGroupCall).toBeEnabled({timeout: 10_000});
    }

    await assertGroupPresenceContrast(owner, testInfo, 'light');
    await assertGroupPresenceContrast(owner, testInfo, 'dark');

    await owner.getByRole('button', {name: 'Join or start group audio call'}).click();
    await expect(owner.locator('.group-call-panel')).toBeVisible();
    await expect(member.getByRole('button', {name: 'Join call'})).toBeVisible({timeout: 10_000});
    await expect(observer.getByRole('button', {name: 'Join call'})).toBeVisible({timeout: 10_000});
    await member.getByRole('button', {name: 'Join call'}).click();
    await expect(owner.locator('.group-call-panel')).toContainText('2 participants in the group call.', {timeout: 10_000});
    await expect(member.locator('.group-call-panel')).toContainText('2 participants in the group call.', {timeout: 10_000});
    await expect.poll(() => owner.evaluate(() => (window as Window & {__groupSyncRequests?: string[]}).__groupSyncRequests?.length ?? 0), {timeout: 20_000}).toBeGreaterThan(0);
    await Promise.all([owner, member].map(page => assertGroupCallAudioConnected(page)));

    await expect(owner.locator('.group-call-participants')).toContainText('Group owner');
    await expect(owner.locator('.group-call-participants')).toContainText('Group member');
    await expect(owner.locator('app-call-profile')).toContainText('Deterministic media group');
    await owner.getByRole('button', {name: 'More call options'}).click();
    await expect(owner.locator('app-call-participants')).toContainText('Group owner');
    for (const theme of ['light', 'dark'] as const) {
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
        await owner.setViewportSize(viewport);
        await setTheme(owner, theme);
        const presentationQuality = owner.getByRole('combobox', {name: 'Presentation quality'});
        const shareAudio = owner.getByRole('checkbox', {name: 'Share audio'});
        await expect(presentationQuality).toBeVisible();
        await expect(shareAudio).toBeVisible();
        await expect(shareAudio).not.toBeChecked();
        await expect(owner.locator('.share-audio-label')).toHaveText('Share audio');
        const uncheckedSurface = await owner.locator('.share-audio-toggle').evaluate(element => ({background: getComputedStyle(element).backgroundColor, border: getComputedStyle(element).borderColor}));
        await shareAudio.check();
        await expect(shareAudio).toBeChecked();
        const checkedSurface = await owner.locator('.share-audio-toggle').evaluate(element => ({background: getComputedStyle(element).backgroundColor, border: getComputedStyle(element).borderColor}));
        expect(checkedSurface).not.toEqual(uncheckedSurface);
        await shareAudio.focus();
        const checkedFocusGeometry = await measureShareAudioFocusClip(owner.locator('.share-audio-toggle'));
        console.info(`GROUP_SHARE_AUDIO_CHECKED_FOCUS ${JSON.stringify({theme, viewport, checkedFocusGeometry})}`);
        expect(checkedFocusGeometry.ring.left, `${theme}/${viewport.width}px checked focus ring clips left: ${JSON.stringify(checkedFocusGeometry)}`).toBeGreaterThanOrEqual(checkedFocusGeometry.clip.left - 1);
        expect(checkedFocusGeometry.ring.right, `${theme}/${viewport.width}px checked focus ring clips right: ${JSON.stringify(checkedFocusGeometry)}`).toBeLessThanOrEqual(checkedFocusGeometry.clip.right + 1);
        expect(checkedFocusGeometry.ring.top, `${theme}/${viewport.width}px checked focus ring clips top: ${JSON.stringify(checkedFocusGeometry)}`).toBeGreaterThanOrEqual(checkedFocusGeometry.clip.top - 1);
        expect(checkedFocusGeometry.ring.bottom, `${theme}/${viewport.width}px checked focus ring clips bottom: ${JSON.stringify(checkedFocusGeometry)}`).toBeLessThanOrEqual(checkedFocusGeometry.clip.bottom + 1);
        await owner.screenshot({path: testInfo.outputPath(`group-call-share-audio-checked-focus-${theme}-${viewport.width}.png`), fullPage: false});
        await shareAudio.uncheck();
        await expect(shareAudio).not.toBeChecked();
        const deviceRowWidths = await measureCallDeviceRowAlignment(owner.locator('.group-call-devices .call-presentation-devices'));
        console.info(`GROUP_CALL_DEVICE_ROW_WIDTHS ${JSON.stringify({theme, viewport, deviceRowWidths})}`);
        expect(Math.abs((deviceRowWidths.deviceRowSpan?.width ?? 0) - (deviceRowWidths.qualityAudioControls?.width ?? 0)), `${theme}/${viewport.width}px group device rows must have matching spans: ${JSON.stringify(deviceRowWidths)}`).toBeLessThanOrEqual(1);
        await shareAudio.blur();
        await shareAudio.hover();
        const hoverOutline = await owner.locator('.share-audio-toggle').evaluate(element => getComputedStyle(element).outlineStyle);
        expect(hoverOutline, `${theme}/${viewport.width}px Share audio hover must not show a keyboard ring`).toBe('none');
        await shareAudio.focus();
        await expect(shareAudio).toBeFocused();
        const shareAudioFocusStyle = await owner.locator('.share-audio-toggle').evaluate(element => {
          const checkbox = element.querySelector<HTMLInputElement>('input');
          const wrapper = element.getBoundingClientRect();
          const content = element.closest<HTMLElement>('.group-call-content')?.getBoundingClientRect();
          const style = getComputedStyle(element);
          const ringInset = Number.parseFloat(style.outlineWidth) + Number.parseFloat(style.outlineOffset);
          return {
            outline: style.outlineStyle,
            outlineWidth: style.outlineWidth,
            checkboxOutline: checkbox ? getComputedStyle(checkbox).outlineStyle : 'missing',
            ring: {left: wrapper.left - ringInset, right: wrapper.right + ringInset, top: wrapper.top - ringInset, bottom: wrapper.bottom + ringInset},
            content: content && {left: content.left, right: content.right, top: content.top, bottom: content.bottom},
          };
        });
        expect(shareAudioFocusStyle.outline).not.toBe('none');
        expect(shareAudioFocusStyle.outlineWidth).toBe('3px');
        expect(shareAudioFocusStyle.checkboxOutline).toBe('none');
        expect(shareAudioFocusStyle.content).toBeDefined();
        expect(shareAudioFocusStyle.ring.left).toBeGreaterThanOrEqual((shareAudioFocusStyle.content?.left ?? 0) - 1);
        expect(shareAudioFocusStyle.ring.right).toBeLessThanOrEqual((shareAudioFocusStyle.content?.right ?? 0) + 1);
        expect(shareAudioFocusStyle.ring.top).toBeGreaterThanOrEqual((shareAudioFocusStyle.content?.top ?? 0) - 1);
        expect(shareAudioFocusStyle.ring.bottom).toBeLessThanOrEqual((shareAudioFocusStyle.content?.bottom ?? 0) + 1);
        const uncheckedFocusGeometry = await measureShareAudioFocusClip(owner.locator('.share-audio-toggle'));
        expect(uncheckedFocusGeometry.ring.left, `${theme}/${viewport.width}px unchecked focus ring clips left: ${JSON.stringify(uncheckedFocusGeometry)}`).toBeGreaterThanOrEqual(uncheckedFocusGeometry.clip.left - 1);
        expect(uncheckedFocusGeometry.ring.right, `${theme}/${viewport.width}px unchecked focus ring clips right: ${JSON.stringify(uncheckedFocusGeometry)}`).toBeLessThanOrEqual(uncheckedFocusGeometry.clip.right + 1);
        expect(uncheckedFocusGeometry.ring.top, `${theme}/${viewport.width}px unchecked focus ring clips top: ${JSON.stringify(uncheckedFocusGeometry)}`).toBeGreaterThanOrEqual(uncheckedFocusGeometry.clip.top - 1);
        expect(uncheckedFocusGeometry.ring.bottom, `${theme}/${viewport.width}px unchecked focus ring clips bottom: ${JSON.stringify(uncheckedFocusGeometry)}`).toBeLessThanOrEqual(uncheckedFocusGeometry.clip.bottom + 1);
        await owner.screenshot({path: testInfo.outputPath(`group-call-share-audio-focus-${theme}-${viewport.width}.png`), fullPage: false});
        await presentationQuality.click();
        const qualityList = owner.getByRole('listbox', {name: 'Presentation quality options'});
        await expect(qualityList).toBeVisible();
        await owner.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        const pickerGeometry = await owner.evaluate(() => {
          const picker = document.querySelector<HTMLElement>('.call-quality-listbox')?.getBoundingClientRect();
          const actions = document.querySelector<HTMLElement>('.group-call-actions')?.getBoundingClientRect();
          const trigger = document.querySelector<HTMLElement>('.group-call-devices .call-quality-trigger')?.getBoundingClientRect();
          const intersects = (first: DOMRect, second: DOMRect) => first.left < second.right && first.right > second.left && first.top < second.bottom && first.bottom > second.top;
          const overlappingControls = Array.from(document.querySelectorAll<HTMLElement>('.group-call-devices .call-control:not(.call-quality-control) > span, .group-call-devices .call-control:not(.call-quality-control) [role="combobox"]'))
            .map(element => ({label: element.getAttribute('aria-label') || element.textContent?.trim() || '', rect: element.getBoundingClientRect()}))
            .filter(control => control.rect.width > 0 && control.rect.height > 0 && picker && intersects(control.rect, picker));
          const audioLabel = document.querySelector<HTMLElement>('.share-audio-label')?.getBoundingClientRect();
          const audioLabelOverlaps = Boolean(audioLabel && picker && audioLabel.width > 0 && intersects(audioLabel, picker));
          const support = document.querySelector<HTMLElement>('.group-call-support')?.getBoundingClientRect();
          const supportOverlaps = Boolean(support && picker && intersects(support, picker));
          return {left: picker?.left ?? -1, right: picker?.right ?? Infinity, top: picker?.top ?? -1, bottom: picker?.bottom ?? Infinity, triggerBottom: trigger?.bottom ?? Infinity, actionsTop: actions?.top ?? 0, overlappingControls: overlappingControls.map(control => control.label), audioLabelOverlaps, supportOverlaps};
        });
        expect(pickerGeometry.left).toBeGreaterThanOrEqual(0);
        expect(pickerGeometry.right, `${theme}/${viewport.width}px quality picker exceeds viewport`).toBeLessThanOrEqual(viewport.width + 1);
        expect(pickerGeometry.top, `${theme}/${viewport.width}px quality picker should open below its trigger`).toBeGreaterThanOrEqual(pickerGeometry.triggerBottom - 1);
        expect(pickerGeometry.bottom, `${theme}/${viewport.width}px quality picker overlaps the actions: ${JSON.stringify(pickerGeometry)}`).toBeLessThanOrEqual(pickerGeometry.actionsTop);
        expect(pickerGeometry.overlappingControls, `${theme}/${viewport.width}px quality picker overlaps microphone/speaker controls`).toEqual([]);
        expect(pickerGeometry.audioLabelOverlaps, `${theme}/${viewport.width}px quality picker obscures the Share audio label`).toBeFalsy();
        expect(pickerGeometry.supportOverlaps, `${theme}/${viewport.width}px quality picker obscures support controls: ${JSON.stringify(pickerGeometry)}`).toBe(false);
        await owner.screenshot({path: testInfo.outputPath(`group-call-quality-open-${theme}-${viewport.width}.png`), fullPage: false});
        await owner.keyboard.press('Escape');
        await expect(qualityList).toHaveCount(0);
      }
    }
    await owner.setViewportSize({width: 1440, height: 900});
    await setTheme(owner, 'dark');
    await owner.getByRole('button', {name: 'Mute microphone'}).click();
    await expect(owner.getByRole('button', {name: 'Unmute microphone'})).toBeVisible();
    await owner.getByRole('button', {name: 'Unmute microphone'}).click();
    await expect(owner.getByRole('button', {name: 'Mute microphone'})).toBeVisible();
    const deviceControls = owner.locator('.group-call-devices [role="combobox"]');
    await expect(deviceControls).toHaveCount(3);
    await expect(owner.getByLabel('Microphone input')).toBeEnabled();
    await expect(owner.getByLabel('Speaker output')).toBeEnabled();
    await expect(owner.getByLabel('Presentation quality')).toContainText('720p · balanced');

    await member.getByRole('button', {name: 'Present screen'}).click();
    await expect(member.getByRole('button', {name: 'Stop presenting'})).toBeVisible();
    await member.getByRole('button', {name: 'More call options'}).click();
    await expect(member.getByRole('checkbox', {name: 'Share audio'})).toBeDisabled();
    await member.getByRole('button', {name: 'More call options'}).click();
    await expect(owner.locator('.group-presentation')).toBeVisible({timeout: 10_000});
    const replace = owner.getByRole('button', {name: 'Present screen'});
    await replace.click();
    await owner.getByRole('dialog', {name: 'Replace the current presenter?'}).getByRole('button', {name: 'Cancel'}).click();
    await expect(replace).toBeFocused();
    await expect(owner.locator('.group-presentation')).toBeVisible();
    await expect.poll(async () => owner.locator('.group-presentation').evaluate(video => {
      const presentation = video as HTMLVideoElement;
      const track = presentation.srcObject?.getVideoTracks()[0];
      let brightness = 0;
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        const context = canvas.getContext('2d');
        if (context && presentation.videoWidth > 0 && presentation.videoHeight > 0) {
          context.drawImage(presentation, presentation.videoWidth / 2, presentation.videoHeight / 2, 1, 1, 0, 0, 1, 1);
          const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
          brightness = red + green + blue;
        }
      } catch { /* Wait for a rendered, non-background frame. */ }
      return presentation.srcObject?.active === true && track?.kind === 'video' && track.readyState === 'live' && brightness > 80;
    }), {timeout: 10_000}).toBeTruthy();
    await owner.screenshot({path: testInfo.outputPath('group-call-remote-presentation-dark.png'), fullPage: false, timeout: 15_000});
    const groupSharingFrame = await owner.locator('.group-call-card.zwei-call-frame').evaluate(frame => ({
      sharing: frame.classList.contains('zwei-call-frame-sharing-active'),
      borderColor: getComputedStyle(frame).borderTopColor,
      shadow: getComputedStyle(frame).boxShadow,
      footerSurface: getComputedStyle(frame.querySelector<HTMLElement>('.zwei-call-frame-footer') as HTMLElement).backgroundColor,
      actionSurface: getComputedStyle(frame.querySelector<HTMLElement>('.group-call-actions') as HTMLElement).backgroundColor,
      frameSurface: getComputedStyle(frame).backgroundColor,
    }));
    expect(groupSharingFrame.sharing).toBe(true);
    expect(groupSharingFrame.borderColor).not.toBe('');
    expect(groupSharingFrame.shadow).toBe('none');
    expect(groupSharingFrame.footerSurface).toBe(groupSharingFrame.frameSurface);
    expect(groupSharingFrame.actionSurface).toBe(groupSharingFrame.frameSurface);
    for (const theme of ['light', 'dark'] as const) {
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
        await assertGroupPresentationLayout(owner, testInfo, theme, viewport);
      }
    }
    for (const theme of ['dark', 'light'] as const) {
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
        await owner.setViewportSize(viewport);
        await setTheme(owner, theme);
        const fullscreenButton = owner.getByRole('button', {name: 'Expand shared presentation'});
        await expect(fullscreenButton).toBeVisible();
        if (viewport.width === 1440 && theme === 'dark') {
          await fullscreenButton.focus();
          await owner.keyboard.press('Tab');
          await owner.keyboard.press('Shift+Tab');
          await expect(fullscreenButton).toBeFocused();
          const focusStyle = await fullscreenButton.evaluate(button => ({outline: getComputedStyle(button).outlineStyle, width: getComputedStyle(button).outlineWidth}));
          expect(focusStyle.outline).toBe('solid');
          expect(focusStyle.width).toBe('3px');
        }
        await fullscreenButton.click();
        await expect(owner.getByRole('button', {name: 'Exit fullscreen'})).toBeVisible();
        const fullscreenMetrics = await owner.locator('.group-call-presentation').evaluate(stage => {
          const video = stage.querySelector('video');
          const heading = stage.querySelector<HTMLElement>('.group-call-presentation-heading');
          const control = stage.querySelector<HTMLElement>('.group-presentation-fullscreen');
          const stageRect = stage.getBoundingClientRect();
          const videoRect = video?.getBoundingClientRect();
          return {isFullscreen: document.fullscreenElement === stage, documentWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth, viewportHeight: innerHeight, stage: {left: stageRect.left, right: stageRect.right, top: stageRect.top, bottom: stageRect.bottom, width: stageRect.width, height: stageRect.height}, video: videoRect && {left: videoRect.left, right: videoRect.right, top: videoRect.top, bottom: videoRect.bottom}, headingVisible: !!heading && getComputedStyle(heading).visibility === 'visible' && heading.getBoundingClientRect().height > 0, controlVisible: !!control && getComputedStyle(control).visibility === 'visible' && control.getBoundingClientRect().width > 0};
        });
        expect(fullscreenMetrics.isFullscreen, `${theme}/${viewport.width}px actual fullscreen state`).toBe(true);
        expect(fullscreenMetrics.documentWidth).toBeLessThanOrEqual(fullscreenMetrics.viewportWidth + 1);
        expect(fullscreenMetrics.stage.left).toBe(0);
        expect(fullscreenMetrics.stage.top).toBe(0);
        expect(fullscreenMetrics.stage.width).toBeGreaterThanOrEqual(viewport.width - 1);
        expect(fullscreenMetrics.stage.height).toBeGreaterThanOrEqual(viewport.height - 1);
        expect(fullscreenMetrics.video?.left).toBeGreaterThanOrEqual(fullscreenMetrics.stage.left - 1);
        expect(fullscreenMetrics.video?.right).toBeLessThanOrEqual(fullscreenMetrics.stage.right + 1);
        expect(fullscreenMetrics.video?.top).toBeGreaterThanOrEqual(fullscreenMetrics.stage.top - 1);
        expect(fullscreenMetrics.video?.bottom).toBeLessThanOrEqual(fullscreenMetrics.stage.bottom + 1);
        expect(fullscreenMetrics.headingVisible && fullscreenMetrics.controlVisible, `${theme}/${viewport.width}px visible fullscreen toolbar`).toBe(true);
        await owner.screenshot({path: testInfo.outputPath(`group-call-presentation-fullscreen-${theme}-${viewport.width}.png`), fullPage: false, timeout: 15_000});
        if ((viewport.width + (theme === 'light' ? 1 : 0)) % 2 === 0) {
          await owner.getByRole('button', {name: 'Exit fullscreen'}).click();
        } else {
          await owner.keyboard.press('Escape');
        }
        await expect.poll(() => owner.evaluate(() => document.fullscreenElement === null)).toBe(true);
        await expect(owner.getByRole('button', {name: 'Expand shared presentation'})).toBeVisible();
      }
    }
    await owner.setViewportSize({width: 1440, height: 900});
    await setTheme(owner, 'dark');

    const assertRemotePresentationFrame = async (label: string): Promise<void> => {
      await expect(owner.locator('.group-presentation')).toBeVisible({timeout: 10_000});
      await expect.poll(async () => owner.locator('.group-presentation').evaluate(video => {
        const presentation = video as HTMLVideoElement;
        const track = presentation.srcObject?.getVideoTracks()[0];
        let frameBrightness = 0;
        try {
          const canvas = document.createElement('canvas');
          canvas.width = 1;
          canvas.height = 1;
          const context = canvas.getContext('2d');
          if (context && presentation.videoWidth > 0 && presentation.videoHeight > 0) {
            context.drawImage(presentation, presentation.videoWidth / 2, presentation.videoHeight / 2, 1, 1, 0, 0, 1, 1);
            const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
            frameBrightness = red + green + blue;
          }
        } catch { /* Wait for the browser's next received frame. */ }
        const rect = presentation.getBoundingClientRect();
        return presentation.srcObject?.active === true && track?.kind === 'video' && track.readyState === 'live'
          && rect.width > 0 && rect.height > 0 && getComputedStyle(presentation).visibility === 'visible' && frameBrightness > 80;
      }), {timeout: 20_000}).toBeTruthy();
      await owner.screenshot({path: testInfo.outputPath(`${label}.png`), fullPage: false, timeout: 15_000});
    };
    await owner.getByRole('button', {name: 'Expand shared presentation'}).click();
    await expect.poll(() => owner.evaluate(() => document.fullscreenElement !== null)).toBe(true);
    await member.getByRole('button', {name: 'Stop presenting'}).click();
    await expect(owner.locator('.group-call-presentation')).toHaveCount(0);
    await expect.poll(() => owner.evaluate(() => document.fullscreenElement === null)).toBe(true);
    await expect(member.getByRole('button', {name: 'Present screen'})).toBeVisible();
    await member.getByRole('button', {name: 'Present screen'}).click();
    await expect(member.getByRole('button', {name: 'Stop presenting'})).toBeVisible();
    await assertRemotePresentationFrame('group-call-remote-presentation-restarted-dark');
    await member.getByRole('button', {name: 'Minimize group call'}).click();
    const minimizedWhileSharing = member.locator('.call-minimized-banner:not(.call-minimized-banner-rail):not(.call-minimized-banner-chat)');
    await minimizedWhileSharing.getByRole('button', {name: 'Call controls'}).click();
    const fastControls = member.getByRole('dialog', {name: 'Call controls'});
    await fastControls.getByRole('button', {name: 'Mute microphone', exact: true}).click();
    await fastControls.getByRole('button', {name: 'Unmute microphone'}).click();
    await fastControls.getByRole('button', {name: 'Close'}).click();
    await assertRemotePresentationFrame('group-call-after-minimized-mute');
    await expect(minimizedWhileSharing).toContainText('Sharing screen');
    await expect(member.locator('.group-presentation')).toBeHidden();
    const memberOtherGroup = member.locator('.person-option').filter({hasText: 'Another group conversation'});
    await expect(memberOtherGroup).toBeVisible({timeout: 10_000});
    await memberOtherGroup.click();
    await expect(memberOtherGroup).toHaveClass(/selected/);
    for (const theme of ['light', 'dark'] as const) {
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}, {width: 320, height: 844}]) {
        await member.setViewportSize(viewport);
        await setTheme(member, theme);
        await expect(memberOtherGroup).toHaveClass(/selected/);
        await expect(minimizedWhileSharing).toContainText('Sharing screen');
        const bounds = await minimizedWhileSharing.evaluate(element => {
          const banner = element.getBoundingClientRect();
          const status = Array.from(element.querySelectorAll<HTMLElement>('.call-minimized-summary strong, .call-minimized-summary small'))
            .map(node => ({text: node.innerText, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth, scrollHeight: node.scrollHeight, clientHeight: node.clientHeight, rect: node.getBoundingClientRect()}));
          const controls = Array.from(element.querySelectorAll<HTMLElement>('.call-minimized-summary, .quick-call, .call-minimized-end'))
            .map(control => { const rect = control.getBoundingClientRect(); return {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height}; });
          return {height: banner.height, left: banner.left, right: banner.right, scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, controls, status, viewportHeight: innerHeight};
        });
        expect(bounds.height, `${theme}/${viewport.width}px minimized sharing banner height`).toBeLessThanOrEqual(80);
        expect(bounds.scrollWidth, `${theme}/${viewport.width}px minimized sharing document overflow`).toBeLessThanOrEqual(bounds.clientWidth + 1);
        expect(bounds.left).toBeGreaterThanOrEqual(0);
        expect(bounds.right).toBeLessThanOrEqual(viewport.width + 1);
        expect(bounds.controls).toHaveLength(3);
        for (const control of bounds.controls) {
          expect(control.left).toBeGreaterThanOrEqual(bounds.left - 1);
          expect(control.right).toBeLessThanOrEqual(bounds.right + 1);
          expect(control.top).toBeGreaterThanOrEqual(0);
          expect(control.bottom).toBeLessThanOrEqual(bounds.viewportHeight);
          expect(control.width).toBeGreaterThanOrEqual(44);
          expect(control.height).toBeGreaterThanOrEqual(44);
        }
        for (const status of bounds.status) {
          expect(status.scrollWidth, `${theme}/${viewport.width}px clipped sharing status: ${JSON.stringify(status)}`).toBeLessThanOrEqual(status.clientWidth + 1);
          expect(status.scrollHeight, `${theme}/${viewport.width}px vertically clipped sharing status: ${JSON.stringify(status)}`).toBeLessThanOrEqual(status.clientHeight + 1);
          for (const control of bounds.controls.slice(1)) {
            const overlaps = status.rect.left < control.right && status.rect.right > control.left && status.rect.top < control.bottom && status.rect.bottom > control.top;
            expect(overlaps, `${theme}/${viewport.width}px sharing status overlaps a control`).toBeFalsy();
          }
        }
        await member.screenshot({path: testInfo.outputPath(`group-call-minimized-while-sharing-other-conversation-${theme}-${viewport.width}.png`), fullPage: false, timeout: 15_000});
      }
    }
    await member.setViewportSize({width: 1440, height: 900});
    const memberActiveGroup = member.locator('.person-option').filter({hasText: 'Deterministic media group'});
    await expect(memberActiveGroup).toBeVisible();
    await memberActiveGroup.click();
    await expect(memberActiveGroup).toHaveClass(/selected/);
    await member.getByRole('button', {name: 'Return to group call'}).click();
    await assertRemotePresentationFrame('group-call-remote-presentation-restored-after-minimize-dark');
    for (const theme of ['light', 'dark'] as const) {
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
        await assertGroupPresentationLayout(owner, testInfo, theme, viewport);
        const restartedVideo = await owner.locator('.group-presentation').evaluate(video => {
          const presentation = video as HTMLVideoElement;
          const track = presentation.srcObject?.getVideoTracks()[0];
          let brightness = 0;
          try {
            const canvas = document.createElement('canvas');
            canvas.width = 1;
            canvas.height = 1;
            const context = canvas.getContext('2d');
            if (context && presentation.videoWidth > 0 && presentation.videoHeight > 0) {
              context.drawImage(presentation, presentation.videoWidth / 2, presentation.videoHeight / 2, 1, 1, 0, 0, 1, 1);
              const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
              brightness = red + green + blue;
            }
          } catch { /* A frame is not readable until the restarted track renders. */ }
          const rect = presentation.getBoundingClientRect();
          return {live: presentation.srcObject?.active === true && track?.readyState === 'live' && brightness > 80, width: rect.width, height: rect.height};
        });
        expect(restartedVideo.live, `${theme}/${viewport.width}px restarted group share must render a live non-background frame`).toBe(true);
        expect(restartedVideo.width).toBeGreaterThan(0);
        expect(restartedVideo.height).toBeGreaterThan(0);
        await owner.screenshot({path: testInfo.outputPath(`group-call-presentation-restarted-${theme}-${viewport.width}.png`), fullPage: false, timeout: 15_000});
      }
    }
    await owner.setViewportSize({width: 1440, height: 900});
    await setTheme(owner, 'dark');

    // Acceptance matrix: late join with a live share at 1440x900/dark, plus the
    // existing 2560/1440/1024/390 call-card layout checks in both themes and
    // light/dark presence contrast checks above.
    await owner.getByRole('button', {name: 'More call options', expanded: true}).click();
    await member.getByRole('button', {name: 'Turn camera on'}).click();
    await expectCameraFrame(owner, 'Group member');
    await expect(owner.locator('.group-presentation')).toBeVisible();
    await observer.getByRole('button', {name: 'Join call'}).click();
    await expectCameraFrame(observer, 'Group member');
    await expect(observer.locator('.group-presentation')).toBeVisible();
    await observer.screenshot({path: testInfo.outputPath('group-camera-late-join-with-presentation.png')});
    await member.getByRole('button', {name: 'Turn camera off'}).click();
    await expect(observer.locator('app-call-camera-tiles video')).toHaveCount(0);
    await expect(observer.locator('.group-presentation')).toBeVisible();
    await expect(observer.locator('.group-call-panel')).toContainText('3 participants in the group call.', {timeout: 10_000});
    await expect.poll(async () => observer.locator('.group-presentation').evaluate(video => {
      const presentation = video as HTMLVideoElement;
      const track = presentation.srcObject?.getVideoTracks()[0];
      const rect = presentation.getBoundingClientRect();
      let frameBrightness = 0;
      try {
        const frame = document.createElement('canvas');
        frame.width = 1;
        frame.height = 1;
        const context = frame.getContext('2d');
        if (context && presentation.videoWidth > 0 && presentation.videoHeight > 0) {
          // Sample the center of the source frame: browser letterboxing can make
          // the video's top-left rendered pixel black even while the captured
          // presentation is visibly live in the middle of its stage.
          context.drawImage(presentation, presentation.videoWidth / 2, presentation.videoHeight / 2, 1, 1, 0, 0, 1, 1);
          const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
          frameBrightness = red + green + blue;
        }
      } catch { /* Keep waiting for the browser to render the next received frame. */ }
      return presentation.srcObject?.active === true && track?.kind === 'video' && track.readyState === 'live'
        && rect.width > 0 && rect.height > 0 && getComputedStyle(presentation).visibility === 'visible' && frameBrightness > 80;
    }), {timeout: 20_000}).toBeTruthy();
    await observer.screenshot({path: testInfo.outputPath('group-call-late-join-presentation-dark.png'), fullPage: false, timeout: 15_000});
    // Tooltip acceptance matrix: late-join/live presentation × light/dark × desktop (1440), medium (1024), mobile (390).
    // Measure the rendered tooltip against the full quality row, action controls, and Leave button.
    for (const theme of ['light', 'dark'] as const) {
      for (const viewport of [{width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
        await observer.setViewportSize(viewport);
        await setTheme(observer, theme);
        const moreOptions = observer.getByRole('button', {name: 'More call options'});
        if (await moreOptions.isVisible() && await moreOptions.getAttribute('aria-expanded') === 'false') {
          await moreOptions.click();
        }
        await expect(observer.locator('.group-call-devices .call-quality-trigger')).toBeVisible();
        const scrollToControls = () => observer.locator('.group-call-content').evaluate(async element => {
          const content = element as HTMLElement;
          const before = {height: content.clientHeight, total: content.scrollHeight};
          content.scrollTop = before.total;
          await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
          const bounds = (selector: string) => {
            const rect = document.querySelector<HTMLElement>(selector)?.getBoundingClientRect();
            return rect && {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom};
          };
          const contentRect = content.getBoundingClientRect();
          return {
            before,
            scrollTop: content.scrollTop,
            scrollHeight: content.scrollHeight,
            clientHeight: content.clientHeight,
            content: {top: contentRect.top, bottom: contentRect.bottom},
            lastSelector: bounds('.group-call-devices .call-quality-trigger'),
            footer: bounds('.zwei-call-frame-footer'),
            actions: bounds('.group-call-active-controls'),
            leave: bounds('.stage-messages-toggle'),
          };
        });
        // A responsive stage resize can change the scroll range between frames.
        // Repeat only on reflow; a failed scroll on stable geometry must still fail.
        let scrollGeometry = await scrollToControls();
        await expect(async () => {
          if (scrollGeometry.before.height !== scrollGeometry.clientHeight ||
              scrollGeometry.before.total !== scrollGeometry.scrollHeight) {
            scrollGeometry = await scrollToControls();
          }
          expect(scrollGeometry.before).toEqual({height: scrollGeometry.clientHeight, total: scrollGeometry.scrollHeight});
        }).toPass({timeout: 3000});
        if (viewport.width === 390) {
          expect(scrollGeometry.lastSelector?.top).toBeGreaterThanOrEqual((scrollGeometry.content?.top ?? 0) - 1);
          expect(scrollGeometry.scrollTop + scrollGeometry.clientHeight).toBeGreaterThanOrEqual(scrollGeometry.scrollHeight - 1);
          expect(scrollGeometry.lastSelector?.bottom).toBeLessThanOrEqual((scrollGeometry.content?.bottom ?? 0) + 1);
          expect(scrollGeometry.lastSelector?.bottom).toBeLessThanOrEqual((scrollGeometry.footer?.top ?? 0) + 1);
          expect(scrollGeometry.actions?.bottom).toBeLessThanOrEqual((scrollGeometry.footer?.bottom ?? 0) + 1);
          expect(scrollGeometry.leave?.bottom).toBeLessThanOrEqual((scrollGeometry.footer?.bottom ?? 0) + 1);
        }
        const endCall = observer.getByRole('button', {name: 'Leave or end group call'});
        await endCall.hover();
        const endCallTooltip = observer.locator('.mat-mdc-tooltip-panel .mat-mdc-tooltip-surface').filter({hasText: 'Leave or end group call'}).last();
        await expect(endCallTooltip).toBeVisible();
         await waitForReadableTooltip(endCallTooltip);
        const tooltipGeometry = await observer.evaluate(() => {
          const tooltip = document.querySelector<HTMLElement>('.mat-mdc-tooltip-panel .mat-mdc-tooltip-surface');
          const bounds = (selector: string) => {
            const rect = document.querySelector<HTMLElement>(selector)?.getBoundingClientRect();
            return rect && {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom};
          };
          const tooltipRect = tooltip?.getBoundingClientRect();
          const intersects = (first: NonNullable<typeof tooltipRect>, second: {left: number; right: number; top: number; bottom: number} | undefined) => Boolean(second && first.left < second.right && first.right > second.left && first.top < second.bottom && first.bottom > second.top);
          const quality = bounds('.group-call-devices .call-quality-control');
          const actions = bounds('.group-call-active-controls');
          const leave = bounds('.stage-messages-toggle');
          return {
            tooltip: tooltipRect && {left: tooltipRect.left, right: tooltipRect.right, top: tooltipRect.top, bottom: tooltipRect.bottom},
            quality,
            actions,
            leave,
            intersectsQuality: Boolean(tooltipRect && intersects(tooltipRect, quality)),
            intersectsActions: Boolean(tooltipRect && intersects(tooltipRect, actions)),
            intersectsLeave: Boolean(tooltipRect && intersects(tooltipRect, leave)),
            viewport: {width: window.innerWidth, height: window.innerHeight},
          };
        });
        console.info(`GROUP_LATE_JOIN_TOOLTIP_GEOMETRY ${JSON.stringify({theme, viewport, tooltipGeometry})}`);
        expect(tooltipGeometry.tooltip, `${theme}/${viewport.width}px end-call tooltip must render`).toBeDefined();
        expect(tooltipGeometry.tooltip?.left, `${theme}/${viewport.width}px tooltip exceeds left viewport edge: ${JSON.stringify(tooltipGeometry)}`).toBeGreaterThanOrEqual(0);
        expect(tooltipGeometry.tooltip?.right, `${theme}/${viewport.width}px tooltip exceeds right viewport edge: ${JSON.stringify(tooltipGeometry)}`).toBeLessThanOrEqual(viewport.width + 1);
        expect(tooltipGeometry.tooltip?.top, `${theme}/${viewport.width}px tooltip exceeds top viewport edge: ${JSON.stringify(tooltipGeometry)}`).toBeGreaterThanOrEqual(0);
        expect(tooltipGeometry.tooltip?.bottom, `${theme}/${viewport.width}px tooltip exceeds bottom viewport edge: ${JSON.stringify(tooltipGeometry)}`).toBeLessThanOrEqual(viewport.height + 1);
        expect(tooltipGeometry.intersectsQuality, `${theme}/${viewport.width}px tooltip overlaps presentation quality selector: ${JSON.stringify(tooltipGeometry)}`).toBeFalsy();
        expect(tooltipGeometry.intersectsActions, `${theme}/${viewport.width}px tooltip overlaps group action row: ${JSON.stringify(tooltipGeometry)}`).toBeFalsy();
        expect(tooltipGeometry.intersectsLeave, `${theme}/${viewport.width}px tooltip overlaps Leave call: ${JSON.stringify(tooltipGeometry)}`).toBeFalsy();
        await observer.screenshot({path: testInfo.outputPath(`group-call-late-join-tooltip-${theme}-${viewport.width}.png`), fullPage: false, timeout: 15_000});
      }
    }

    await member.getByRole('button', {name: 'Leave or end group call'}).click();
    await member.getByRole('button', {name: 'Leave call'}).click();
    await expect(owner.locator('.group-call-panel')).toContainText('2 participants in the group call.', {timeout: 10_000});
    await expect(observer.locator('.group-call-panel')).toContainText('2 participants in the group call.', {timeout: 10_000});
    await expect(member.locator('.group-call-terminal')).toContainText('You left the group call.');
    await expect(owner.locator('.group-presentation')).toBeHidden({timeout: 10_000});
    await expect(observer.locator('.group-presentation')).toBeHidden({timeout: 10_000});
    await expect(owner.locator('audio[groupRemoteAudio]')).toHaveCount(1);
    const remoteAudio = await owner.locator('audio[groupRemoteAudio]').elementHandle();
    expect(remoteAudio).not.toBeNull();
    await owner.getByRole('button', {name: 'Minimize group call'}).click();
    const minimizedGroupCall = owner.locator('.call-minimized-banner:not(.call-minimized-banner-rail):not(.call-minimized-banner-chat)');
        const minimizedEndCall = owner.getByRole('button', {name: 'Leave or end group call'});
        await expect(minimizedGroupCall).toBeVisible();
        await expect(minimizedEndCall.locator('zwei-icon')).toBeVisible();
        await expect(minimizedEndCall).toHaveAttribute('aria-haspopup', 'dialog');
        await expect(minimizedEndCall).not.toHaveAttribute('title');
    await expect(owner.locator('audio[groupRemoteAudio]')).toHaveCount(1);
    await expect.poll(async () => remoteAudio?.evaluate(audio => audio.isConnected && !audio.paused), {timeout: 10_000}).toBe(true);
    const otherGroupOption = owner.locator('.person-option').filter({hasText: 'Another group conversation'});
    await expect(otherGroupOption).toBeVisible({timeout: 10_000});
    await otherGroupOption.click();
    await expect(otherGroupOption).toHaveClass(/selected/);
    await expect(minimizedGroupCall).toBeVisible();
    for (const theme of ['light', 'dark'] as const) {
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}, {width: 320, height: 844}]) {
        await owner.setViewportSize(viewport);
        await setTheme(owner, theme);
        await expect(otherGroupOption).toHaveClass(/selected/);
        await expect(minimizedGroupCall).toContainText('Deterministic media group');
        const height = await minimizedGroupCall.evaluate(element => ({height: element.getBoundingClientRect().height, scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth}));
        expect(height.height, `${theme}/${viewport.width}px minimized other-conversation banner height`).toBeLessThanOrEqual(80);
        expect(height.scrollWidth).toBeLessThanOrEqual(height.clientWidth + 1);
        await owner.screenshot({path: testInfo.outputPath(`group-call-minimized-other-conversation-${theme}-${viewport.width}.png`), fullPage: false, timeout: 15_000});
      }
    }
    await owner.setViewportSize({width: 1440, height: 900});
    const activeGroupOption = owner.locator('.person-option').filter({hasText: 'Deterministic media group'});
    await activeGroupOption.click();
    await expect(activeGroupOption).toHaveClass(/selected/);
    for (const theme of ['light', 'dark'] as const) {
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}, {width: 320, height: 844}]) {
        await owner.setViewportSize(viewport);
        await setTheme(owner, theme);
        const minimizedOptions = minimizedGroupCall.getByRole('button', {name: 'Call controls'});
        await expect(minimizedOptions).toBeVisible();
         const bounds = await minimizedGroupCall.evaluate(element => {
           const rect = element.getBoundingClientRect();
           const restore = element.querySelector<HTMLElement>('.call-minimized-summary')?.getBoundingClientRect();
           const end = element.querySelector<HTMLElement>('.call-minimized-end')?.getBoundingClientRect();
           const options = element.querySelector<HTMLElement>('.quick-call')?.getBoundingClientRect();
           const status = Array.from(element.querySelectorAll<HTMLElement>('.call-minimized-summary strong, .call-minimized-summary small')).map(node => ({text: node.innerText, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth, scrollHeight: node.scrollHeight, clientHeight: node.clientHeight, rect: node.getBoundingClientRect().toJSON()}));
             const copyButton = element.querySelector<HTMLElement>('.quick-call');
             const header = element.closest('.chat-panel')?.querySelector<HTMLElement>('.chat-header')?.getBoundingClientRect();
             const panel = element.closest('.chat-panel')?.getBoundingClientRect();
             return {rect: {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom}, panelLeft: panel?.left, panelRight: panel?.right, headerBottom: header?.bottom, restore: restore && {left: restore.left, right: restore.right, top: restore.top, bottom: restore.bottom}, end: end && {left: end.left, right: end.right, top: end.top, bottom: end.bottom}, options: options && {left: options.left, right: options.right, top: options.top, bottom: options.bottom, width: options.width, height: options.height}, optionsRadius: copyButton && getComputedStyle(copyButton).borderRadius, compactOptions: !!element.querySelector('.quick-call'), status, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, documentScrollWidth: document.documentElement.scrollWidth, documentClientWidth: document.documentElement.clientWidth, viewportHeight: window.innerHeight};
         });
        expect(bounds.documentScrollWidth).toBeLessThanOrEqual(bounds.documentClientWidth + 1);
         expect(bounds.scrollWidth).toBeLessThanOrEqual(bounds.clientWidth + 1);
         expect(bounds.status.map(item => item.text).join(' ')).toContain('Deterministic media group');
         expect(bounds.status.map(item => item.text).join(' ')).toContain('2 participants in the group call.');
         expect(bounds.compactOptions, 'Group-call options control should use the compact presentation').toBeTruthy();
           expect(bounds.rect.bottom - bounds.rect.top, `${theme}/${viewport.width}px minimized group-call banner should stay compact: ${JSON.stringify(bounds)}`).toBeLessThanOrEqual(80);
          if (!bounds.restore || !bounds.options || !bounds.end) throw new Error(`Minimized group call controls are missing: ${JSON.stringify(bounds)}`);
          expect(bounds.options.width).toBe(44);
          expect(bounds.options.height).toBe(44);
          expect(bounds.optionsRadius).toBe('22px');
         expect(bounds.end.right - bounds.end.left).toBeGreaterThanOrEqual(44);
          expect(bounds.end.bottom - bounds.end.top).toBeGreaterThanOrEqual(44);
           expect(Math.abs((bounds.restore.top + bounds.restore.bottom) / 2 - (bounds.options.top + bounds.options.bottom) / 2), `${theme}/${viewport.width}px group summary/copy row alignment: ${JSON.stringify(bounds)}`).toBeLessThanOrEqual(2);
           expect(Math.abs((bounds.options.top + bounds.options.bottom) / 2 - (bounds.end.top + bounds.end.bottom) / 2), `${theme}/${viewport.width}px group copy/End row alignment: ${JSON.stringify(bounds)}`).toBeLessThanOrEqual(2);
         for (const item of bounds.status) {
           expect(item.scrollWidth, `${theme}/${viewport.width}px clipped group-call status: ${JSON.stringify(item)}`).toBeLessThanOrEqual(item.clientWidth + 1);
           expect(item.scrollHeight, `${theme}/${viewport.width}px vertically clipped group-call status: ${JSON.stringify(item)}`).toBeLessThanOrEqual(item.clientHeight + 1);
           expect(item.rect.left).toBeGreaterThanOrEqual(bounds.rect.left - 1);
           expect(item.rect.right).toBeLessThanOrEqual(bounds.rect.right + 1);
           for (const control of [bounds.options, bounds.end]) {
             expect(control).toBeDefined();
             const overlaps = item.rect.left < (control?.right ?? 0) && item.rect.right > (control?.left ?? 0) && item.rect.top < (control?.bottom ?? 0) && item.rect.bottom > (control?.top ?? 0);
             expect(overlaps, `${theme}/${viewport.width}px group-call status overlaps an action: ${JSON.stringify({item, control})}`).toBeFalsy();
           }
         }
        expect(bounds.rect.left).toBeGreaterThanOrEqual(0);
        expect(bounds.rect.right).toBeLessThanOrEqual(viewport.width);
        expect(bounds.rect.top).toBeGreaterThanOrEqual(0);
        expect(bounds.headerBottom, `${theme}/${viewport.width}px group minimized banner should measure its selected chat header`).toBeDefined();
        expect(bounds.rect.top - (bounds.headerBottom ?? bounds.rect.top), `${theme}/${viewport.width}px group minimized banner should leave at least 8px below the selected chat header: ${JSON.stringify(bounds)}`).toBeGreaterThanOrEqual(8);
        expect(bounds.rect.left - (bounds.panelLeft ?? bounds.rect.left), `${theme}/${viewport.width}px group minimized banner should leave at least 12px at the chat panel's left edge: ${JSON.stringify(bounds)}`).toBeGreaterThanOrEqual(12);
        expect((bounds.panelRight ?? bounds.rect.right) - bounds.rect.right, `${theme}/${viewport.width}px group minimized banner should leave at least 12px at the chat panel's right edge: ${JSON.stringify(bounds)}`).toBeGreaterThanOrEqual(12);
        expect(bounds.rect.bottom).toBeLessThanOrEqual(bounds.viewportHeight);
        for (const control of [bounds.restore, bounds.options, bounds.end]) {
          expect(control).toBeDefined();
          expect(control?.left).toBeGreaterThanOrEqual(bounds.rect.left - 1);
          expect(control?.right).toBeLessThanOrEqual(bounds.rect.right + 1);
          expect(control?.top).toBeGreaterThanOrEqual(bounds.rect.top - 1);
          expect(control?.bottom).toBeLessThanOrEqual(bounds.rect.bottom + 1);
        }
        const endContrast = await measureRenderedTextContrast(minimizedEndCall);
        expect(endContrast.ratio, `${theme}/${viewport.width}px minimized end label contrast: ${JSON.stringify(endContrast)}`).toBeGreaterThanOrEqual(4.5);
        await minimizedEndCall.hover();
        const minimizedEndTooltip = owner.locator('.mat-mdc-tooltip-panel .mat-mdc-tooltip-surface').filter({hasText: 'Leave or end group call'}).last();
        await expect(minimizedEndTooltip).toBeHidden();
        await owner.mouse.move(0, 0);
        if (viewport.width === 390) {
          for (const control of [owner.getByRole('button', {name: 'Return to group call'}), minimizedOptions, minimizedEndCall]) {
            await control.focus();
            await owner.keyboard.press('Tab');
            await owner.keyboard.press('Shift+Tab');
            await expect(control).toBeFocused();
            const focus = await control.evaluate(element => ({visible: element.matches(':focus-visible'), outline: getComputedStyle(element).outlineStyle, width: Number.parseFloat(getComputedStyle(element).outlineWidth)}));
            expect(focus.visible && focus.outline !== 'none' && focus.width >= 2, `${theme}/390px minimized control focus: ${JSON.stringify(focus)}`).toBeTruthy();
             await control.evaluate(element => element.blur());
           }
         }
         await expect(minimizedEndTooltip, `${theme}/${viewport.width}px minimized screenshot must not retain the End tooltip`).not.toBeVisible();
         await owner.screenshot({path: testInfo.outputPath(`group-call-minimized-${theme}-${viewport.width}.png`), fullPage: false, timeout: 15_000});
      }
    }
    await owner.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {writeText: async () => { throw new Error('clipboard denied'); }},
    }));
    await owner.setViewportSize({width: 390, height: 844});
    await setTheme(owner, 'light');
    const minimizedNormalHeight = await minimizedGroupCall.evaluate(element => element.getBoundingClientRect().height);
    await minimizedGroupCall.getByRole('button', {name: 'Call controls'}).click();
    const quickControls = owner.getByRole('dialog', {name: 'Call controls'});
    await quickControls.getByRole('button', {name: 'Copy support reference'}).click();
    await expect(quickControls.locator('.support-reference-feedback')).toContainText('Could not copy support reference');
    const minimizedManualCopy = owner.getByLabel('Support reference, select and copy manually', {exact: true});
    await expect(minimizedManualCopy).toBeVisible();
    await expect(minimizedManualCopy).toHaveAttribute('tabindex', '0');
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(owner, theme);
      for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}, {width: 320, height: 844}]) {
        await owner.setViewportSize(viewport);
        await expect(quickControls).toBeInViewport({ratio: 1});
        await expect(minimizedManualCopy).toBeInViewport({ratio: 1});
        expect(await quickControls.evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth)).toBe(true);
        if (viewport.width === 390) expect(await minimizedGroupCall.evaluate(el => el.getBoundingClientRect().height)).toBe(minimizedNormalHeight);
        await owner.screenshot({path: testInfo.outputPath(`group-call-minimized-copy-failure-${theme}-${viewport.width}.png`), fullPage: false, timeout: 15_000});
      }
    }
    await quickControls.getByRole('button', {name: 'Close'}).click();
    await owner.setViewportSize({width: 1440, height: 900});
    await setTheme(owner, 'dark');
    await owner.getByRole('button', {name: 'Return to group call'}).click();
    await expect(owner.locator('.group-call-panel')).toBeVisible();
    await expect(owner.locator('audio[groupRemoteAudio]')).toHaveCount(1);
    expect(await owner.locator('audio[groupRemoteAudio]').evaluate(audio => audio.isSameNode(document.querySelector('audio[groupRemoteAudio]')))).toBeTruthy();
    expect(await remoteAudio?.evaluate(audio => audio.isConnected)).toBe(true);
    await expect.poll(async () => owner.locator('audio[groupRemoteAudio]').evaluateAll(audios => audios.length === 1 && audios.every(audio => !audio.paused)), {timeout: 10_000}).toBeTruthy();
    await owner.screenshot({path: testInfo.outputPath('group-call-restored-dark.png'), fullPage: false, timeout: 15_000});

    // Exercise the existing call transition on the chats rail without changing media ownership.
    await owner.getByRole('button', {name: 'Minimize group call'}).click();
    await expect(owner.locator('.call-minimized-banner')).toBeVisible();
    await owner.locator('.back-button').evaluate(button => (button as HTMLButtonElement).click());
    const railGroupCall = owner.locator('.conversation-rail .call-minimized-banner-rail');
    await expect(railGroupCall).toBeVisible();
    await expect(owner.locator('.group-call-panel')).toHaveCount(0);
    for (const theme of ['light', 'dark'] as const) {
      for (const viewport of [{width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
        await owner.setViewportSize(viewport);
        await setTheme(owner, theme);
        await expect(railGroupCall).toBeVisible();
        await expect(railGroupCall).toContainText('Deterministic media group');
        await expect(railGroupCall).toContainText('participants in the group call');
        await expect(railGroupCall.getByRole('button', {name: 'Return to group call'})).toBeVisible();
        const railGeometry = await railGroupCall.evaluate(banner => {
          const bounds = banner.getBoundingClientRect();
          const rail = banner.closest('.conversation-rail')?.getBoundingClientRect();
          const controls = Array.from(banner.querySelectorAll<HTMLElement>('button')).filter(button => button.checkVisibility()).map(control => control.getBoundingClientRect());
          return {bounds: bounds.toJSON(), rail: rail?.toJSON(), scrollWidth: banner.scrollWidth, clientWidth: banner.clientWidth,
            documentWidth: document.documentElement.scrollWidth, viewportWidth: document.documentElement.clientWidth,
            controls: controls.map(control => control.toJSON())};
        });
        expect(railGeometry.rail, `${theme}/${viewport.width}px minimized rail container`).toBeDefined();
        expect(railGeometry.bounds.left).toBeGreaterThanOrEqual((railGeometry.rail?.left ?? 0) - 1);
        expect(railGeometry.bounds.right).toBeLessThanOrEqual((railGeometry.rail?.right ?? viewport.width) + 1);
        expect(railGeometry.scrollWidth).toBeLessThanOrEqual(railGeometry.clientWidth + 1);
        expect(railGeometry.documentWidth).toBeLessThanOrEqual(railGeometry.viewportWidth + 1);
        for (let index = 0; index < railGeometry.controls.length; index++) {
          const control = railGeometry.controls[index];
          expect(control.left).toBeGreaterThanOrEqual(railGeometry.bounds.left - 1);
          expect(control.right).toBeLessThanOrEqual(railGeometry.bounds.right + 1);
          for (const other of railGeometry.controls.slice(index + 1)) {
            const overlaps = control.left < other.right && control.right > other.left && control.top < other.bottom && control.bottom > other.top;
            expect(overlaps, `${theme}/${viewport.width}px minimized rail controls overlap`).toBe(false);
          }
        }
        await owner.screenshot({path: testInfo.outputPath(`group-call-minimized-chats-rail-${theme}-${viewport.width}.png`), fullPage: false, timeout: 15_000});
      }
    }
    await owner.getByRole('button', {name: 'Return to group call'}).click();
    await expect(owner.locator('.group-call-panel')).toBeVisible();
    await expect(owner.locator('.call-minimized-banner-rail')).toHaveCount(0);
    await expect(owner.locator('.person-option').filter({hasText: 'Deterministic media group'})).toHaveClass(/selected/);
    // The last camera turning off no longer returns this room to audio-only
    // layout. Verify both the grid and More against the fixed footer.
    const restoredBody = owner.locator('.group-call-content');
    for (const theme of ['light', 'dark'] as const) {
      for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
        await owner.setViewportSize(viewport);
        await setTheme(owner, theme);
        await expect(owner.locator('.video-toolbar')).toBeVisible();
        await expect(restoredBody.locator('.camera-off')).toHaveCount(2);
        await expect(restoredBody.locator('video')).toHaveCount(0);
        for (const edge of ['top', 'end'] as const) {
          const options = owner.getByRole('button', {name: 'More call options'});
          if (edge === 'end') await options.click();
          await expect(options).toHaveAttribute('aria-expanded', String(edge === 'end'));
          const layout = await restoredBody.evaluate((body, position) => {
            body.scrollTop = position === 'top' ? 0 : body.scrollHeight;
            const panel = body.closest('.group-call-panel')!;
            const footer = panel.querySelector('.zwei-call-frame-footer')!.getBoundingClientRect();
            const clip = body.getBoundingClientRect();
            const target = position === 'top' ? '.camera-tiles button' : '.call-quality-trigger';
            const targets = Array.from(body.querySelectorAll(target));
            const visible = targets.every(button => {
              const rect = button.getBoundingClientRect();
              return rect.top >= clip.top - 1 && rect.bottom <= clip.bottom + 1 &&
                rect.left >= clip.left - 1 && rect.right <= clip.right + 1 &&
                button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
            });
            const controls = Array.from(panel.querySelectorAll('button'), button => {
              const rect = button.getBoundingClientRect();
              const bounds = body.contains(button) ? clip : panel.getBoundingClientRect();
              return {left: rect.left, right: rect.right, top: Math.max(rect.top, bounds.top), bottom: Math.min(rect.bottom, bounds.bottom)};
            }).filter(rect => rect.bottom > rect.top);
            const overlap = controls.some((a, i) => controls.slice(i + 1).some(b =>
              a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top));
            return {count: targets.length, visible, overlap, contained: clip.bottom <= footer.top + 1 &&
              footer.bottom <= innerHeight && body.scrollWidth <= body.clientWidth && document.documentElement.scrollWidth <= innerWidth};
          }, edge);
          expect(layout, `${theme}/${viewport.width}px restored video ${edge}`).toEqual({
            count: edge === 'top' ? 2 : 1, visible: true, overlap: false, contained: true,
          });
          await owner.screenshot({path: testInfo.outputPath(`group-video-restored-${theme}-${viewport.width}-${edge}.png`)});
          if (edge === 'end') await options.click();
        }
      }
    }

    // Keep the original audio-only card, restore and navigation contracts on
    // a fresh room. Only a call boundary should clear the video stage.
    await owner.getByRole('button', {name: 'Leave or end group call'}).click();
    await owner.getByRole('dialog', {name: 'Leave or end group call?'}).getByRole('button', {name: 'End for everyone'}).click();
    await expect(owner.locator('dialog.grove-confirm').getByRole('button', {name: 'Cancel'})).toBeFocused();
    await owner.locator('dialog.grove-confirm').locator('.confirm-action').click();
    await Promise.all([owner, observer].map(page => expect(page.locator('.group-call-terminal')).toContainText('Group call ended.')));
    await owner.getByRole('button', {name: 'Join or start group audio call'}).click();
    await observer.getByRole('button', {name: 'Join call', exact: true}).click();
    await Promise.all([owner, observer].map(page => assertGroupCallAudioConnected(page)));
    // The third invitee is absent. Exercise the transition to the same settled
    // two-person state as before, not a race with the 30s ringing deadline.
    await expect(owner.locator('.group-invitation-status')).toBeVisible();
    await expect(owner.locator('.group-invitation-status')).toHaveCount(0, {timeout: 35_000});
    await expect(owner.locator('.group-call-panel')).toContainText('2 participants in the group call.');
    await owner.getByRole('button', {name: 'Minimize group call'}).click();
    await owner.getByRole('button', {name: 'Back to chats'}).click();
    await railGroupCall.getByRole('button', {name: 'Return to group call'}).click();
    await expect(owner.locator('.group-call-panel')).toBeVisible();
    await expect(owner.locator('.video-toolbar, app-call-camera-tiles')).toHaveCount(0);
    await expect(owner.locator('.person-option').filter({hasText: 'Deterministic media group'})).toHaveClass(/selected/);
    for (const theme of ['light', 'dark'] as const) {
      for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
        await owner.setViewportSize(viewport);
        await setTheme(owner, theme);
        await expect(owner.locator('.group-call-panel')).toBeVisible();
        await expect(owner.locator('.call-minimized-banner')).toHaveCount(0);
        const restoredGeometry = await owner.locator('.group-call-panel').evaluate(panel => {
          const bounds = panel.getBoundingClientRect();
          const chat = panel.closest('.chat-panel')?.getBoundingClientRect();
          const actions = Array.from(panel.querySelectorAll<HTMLElement>('button')).map(button => button.getBoundingClientRect());
          return {bounds: bounds.toJSON(), chat: chat?.toJSON(), actions: actions.map(action => action.toJSON()),
            documentWidth: document.documentElement.scrollWidth, viewportWidth: document.documentElement.clientWidth};
        });
        expect(restoredGeometry.bounds.left).toBeGreaterThanOrEqual(0);
        expect(restoredGeometry.bounds.right).toBeLessThanOrEqual(viewport.width + 1);
        expect(restoredGeometry.bounds.bottom).toBeLessThanOrEqual(viewport.height + 1);
        expect(restoredGeometry.bounds.left).toBeGreaterThanOrEqual((restoredGeometry.chat?.left ?? 0) - 1);
        expect(restoredGeometry.bounds.right).toBeLessThanOrEqual((restoredGeometry.chat?.right ?? viewport.width) + 1);
        expect(restoredGeometry.documentWidth).toBeLessThanOrEqual(restoredGeometry.viewportWidth + 1);
        for (const action of restoredGeometry.actions) {
          expect(action.left).toBeGreaterThanOrEqual(0);
          expect(action.right).toBeLessThanOrEqual(viewport.width + 1);
          expect(action.bottom).toBeLessThanOrEqual(viewport.height + 1);
        }
        for (let index = 0; index < restoredGeometry.actions.length; index++) {
          for (const other of restoredGeometry.actions.slice(index + 1)) {
            const action = restoredGeometry.actions[index];
            const overlaps = action.left < other.right && action.right > other.left && action.top < other.bottom && action.bottom > other.top;
            expect(overlaps, `${theme}/${viewport.width}px restored call controls overlap`).toBe(false);
          }
        }
        await owner.screenshot({path: testInfo.outputPath(`group-call-restored-selected-${theme}-${viewport.width}.png`), fullPage: false, timeout: 15_000});
      }
    }

    for (const theme of ['light', 'dark'] as const) await assertGroupCallLayout(owner, testInfo, theme, {width: 1090, height: 826});
    const dark = await assertGroupCallLayout(owner, testInfo, 'dark', {width: 1440, height: 900});
    const light = await assertGroupCallLayout(owner, testInfo, 'light', {width: 1440, height: 900});
    await assertGroupCallLayout(owner, testInfo, 'dark', {width: 2560, height: 1440});
    await assertGroupCallLayout(owner, testInfo, 'light', {width: 2560, height: 1440});
    expect(light.surface).not.toBe(dark.surface);
    await assertGroupCallLayout(owner, testInfo, 'dark', {width: 1024, height: 900});
    await assertGroupCallLayout(owner, testInfo, 'light', {width: 1024, height: 900});
    await assertGroupCallLayout(owner, testInfo, 'dark', {width: 390, height: 844});
    await assertGroupCallLayout(owner, testInfo, 'light', {width: 390, height: 844});

    await owner.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {writeText: async () => undefined},
    }));
    const groupSupportCopy = owner.getByRole('button', {name: 'Copy support reference'});
    for (const theme of ['dark', 'light'] as const) {
      await setTheme(owner, theme);
      await owner.setViewportSize({width: 390, height: 844});
      const beforeSuccess = await owner.locator('.group-call-card').evaluate(card => ({
         header: card.querySelector<HTMLElement>('.zwei-call-frame-header')?.getBoundingClientRect().toJSON(),
         profileTop: card.querySelector<HTMLElement>('.zwei-call-frame-header app-call-profile')?.getBoundingClientRect().top,
        actionsTop: card.querySelector<HTMLElement>('.group-call-actions')?.getBoundingClientRect().top,
      }));
      await groupSupportCopy.click();
      await expect(owner.getByRole('status').filter({hasText: 'Support reference copied.'})).toBeVisible();
      const afterSuccess = await owner.locator('.group-call-card').evaluate(card => ({
         header: card.querySelector<HTMLElement>('.zwei-call-frame-header')?.getBoundingClientRect().toJSON(),
         profileTop: card.querySelector<HTMLElement>('.zwei-call-frame-header app-call-profile')?.getBoundingClientRect().top,
        actionsTop: card.querySelector<HTMLElement>('.group-call-actions')?.getBoundingClientRect().top,
        details: card.querySelector<HTMLElement>('.support-reference-details')?.getBoundingClientRect().toJSON(),
         iconPath: card.querySelector('.group-call-support app-copy-support-reference zwei-icon svg path')?.getAttribute('d'),
      }));
       expect(beforeSuccess.profileTop, 'projected profile should be measured inside the shared frame header').toBeDefined();
       expect(afterSuccess.profileTop).toBe(beforeSuccess.profileTop);
      expect(afterSuccess.actionsTop).toBe(beforeSuccess.actionsTop);
      expect(afterSuccess.header).toEqual(beforeSuccess.header);
      expect(afterSuccess.iconPath).toBe('M4 12l5 5L20 6');
      expect(afterSuccess.details?.width).toBeLessThanOrEqual(1);
      await owner.screenshot({path: testInfo.outputPath(`group-call-copy-success-${theme}-390x844.png`), fullPage: false, timeout: 15_000});
    }

    await owner.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {writeText: async () => { throw new Error('clipboard denied'); }},
    }));
    const groupSupportStatus = owner.getByRole('status').filter({hasText: 'Could not copy support reference'});
    const groupSupportFallback = owner.getByLabel('Support reference, select and copy manually', {exact: true});
    for (const theme of ['dark', 'light'] as const) {
      for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}, {width: 390, height: 640}]) {
        await setTheme(owner, theme);
        await owner.setViewportSize(viewport);
        await groupSupportCopy.click();
        await expect(groupSupportStatus).toBeVisible();
        await expect(groupSupportFallback).toBeVisible();
         const fallbackGeometry = await owner.locator('.group-call-support .support-reference-details').evaluate(details => {
          const statusElement = details.querySelector<HTMLElement>('[role="status"]');
          const fallbackElement = details.querySelector<HTMLElement>('.support-reference-manual');
          const status = statusElement?.getBoundingClientRect();
          const fallback = fallbackElement?.getBoundingClientRect();
          const card = details.closest('.group-call-card')?.getBoundingClientRect();
          const footer = details.closest('.group-call-card')?.querySelector<HTMLElement>('.zwei-call-frame-footer')?.getBoundingClientRect();
          const quality = details.closest('.group-call-card')?.querySelector<HTMLElement>('.group-call-devices .call-quality-control')?.getBoundingClientRect();
          const actions = details.closest('.group-call-card')?.querySelector<HTMLElement>('.group-call-actions')?.getBoundingClientRect();
           const profile = details.closest('.group-call-card')?.querySelector<HTMLElement>('.zwei-call-frame-header app-call-profile')?.getBoundingClientRect();
           const header = details.closest('.group-call-card')?.querySelector<HTMLElement>('.zwei-call-frame-header');
          const component = details.closest('app-copy-support-reference');
          return {status: status && {left: status.left, right: status.right, top: status.top, bottom: status.bottom}, fallback: fallback && {left: fallback.left, right: fallback.right, top: fallback.top, bottom: fallback.bottom}, detailsStyle: {position: getComputedStyle(details).position, display: getComputedStyle(details).display}, footer: footer && {left: footer.left, right: footer.right, top: footer.top, bottom: footer.bottom}, headerStyle: header && {position: getComputedStyle(header).position, display: getComputedStyle(header).display}, header: header?.getBoundingClientRect().toJSON(), component: component?.getBoundingClientRect().toJSON(), statusContent: statusElement && {scrollWidth: statusElement.scrollWidth, clientWidth: statusElement.clientWidth, scrollHeight: statusElement.scrollHeight, clientHeight: statusElement.clientHeight}, fallbackContent: fallbackElement && {scrollWidth: fallbackElement.scrollWidth, clientWidth: fallbackElement.clientWidth, scrollHeight: fallbackElement.scrollHeight, clientHeight: fallbackElement.clientHeight}, card: card && {left: card.left, right: card.right, top: card.top, bottom: card.bottom}, quality: quality && {top: quality.top, bottom: quality.bottom}, actions: actions && {top: actions.top, bottom: actions.bottom}, profile: profile && {left: profile.left, right: profile.right, top: profile.top, bottom: profile.bottom}, documentScrollWidth: document.documentElement.scrollWidth, documentClientWidth: document.documentElement.clientWidth};
        });
        const {status, fallback, statusContent, fallbackContent, card} = fallbackGeometry;
        if (!status || !fallback || !card) throw new Error(`Group-call copy fallback geometry is missing: ${JSON.stringify(fallbackGeometry)}`);
        await owner.screenshot({path: testInfo.outputPath(`group-call-copy-failure-${theme}-${viewport.width}x${viewport.height}.png`), fullPage: false, timeout: 15_000});
         expect(fallbackGeometry.footer).toBeDefined();
         expect(fallbackGeometry.actions, JSON.stringify(fallbackGeometry)).toBeDefined();
        expect(status.bottom).toBeLessThanOrEqual(fallback.top);
        expect(status.left).toBeGreaterThanOrEqual(card.left - 1);
        expect(fallback.left).toBeGreaterThanOrEqual(card.left - 1);
        expect(status.right).toBeLessThanOrEqual(card.right + 1);
        expect(fallback.right).toBeLessThanOrEqual(card.right + 1);
        expect(status.top).toBeGreaterThanOrEqual(card.top - 1);
        expect(fallback.bottom, JSON.stringify(fallbackGeometry)).toBeLessThanOrEqual(card.bottom + 1);
        expect(statusContent).toBeDefined();
        expect(fallbackContent).toBeDefined();
        expect(statusContent?.scrollWidth).toBeLessThanOrEqual((statusContent?.clientWidth ?? 0) + 1);
        expect(statusContent?.scrollHeight).toBeLessThanOrEqual((statusContent?.clientHeight ?? 0) + 1);
        expect(fallbackContent?.scrollWidth).toBeLessThanOrEqual((fallbackContent?.clientWidth ?? 0) + 1);
        expect(fallbackContent?.scrollHeight).toBeLessThanOrEqual((fallbackContent?.clientHeight ?? 0) + 1);
        if (viewport.width <= 760) {
          expect(fallbackGeometry.quality).toBeDefined();
          expect(fallbackGeometry.actions).toBeDefined();
          expect(fallbackGeometry.profile).toBeDefined();
          expect(fallbackGeometry.quality?.top ?? 0).toBeGreaterThanOrEqual((fallbackGeometry.profile?.bottom ?? 0) - 1);
           expect(fallback.bottom).toBeLessThanOrEqual((fallbackGeometry.actions?.top ?? viewport.height) - 1);
          expect(fallback.top).toBeGreaterThanOrEqual((fallbackGeometry.footer?.top ?? 0) - 1);
          expect(fallback.bottom).toBeLessThanOrEqual((fallbackGeometry.footer?.bottom ?? viewport.height) + 1);
          expect(fallbackGeometry.profile?.left).toBeGreaterThanOrEqual(card.left - 1);
          expect(fallbackGeometry.profile?.right).toBeLessThanOrEqual(card.right + 1);
        }
        expect(fallback.bottom, `${theme}/${viewport.width}x${viewport.height} group support fallback must remain above footer actions: ${JSON.stringify(fallbackGeometry)}`).toBeLessThanOrEqual((fallbackGeometry.actions?.top ?? 0) - 1);
        expect(fallbackGeometry.documentScrollWidth).toBeLessThanOrEqual(fallbackGeometry.documentClientWidth + 1);
        if (viewport.width <= 760) {
          const qualityVisibility = await owner.locator('.group-call-content').evaluate(content => {
            const quality = content.querySelector<HTMLElement>('.call-quality-trigger');
            quality?.scrollIntoView({block: 'nearest', inline: 'nearest'});
            const qualityBounds = quality?.getBoundingClientRect();
            const contentBounds = content.getBoundingClientRect();
            const actionsTop = content.closest('.group-call-card')?.querySelector<HTMLElement>('.group-call-actions')?.getBoundingClientRect().top;
            return {quality: qualityBounds && {top: qualityBounds.top, bottom: qualityBounds.bottom}, content: {top: contentBounds.top, bottom: contentBounds.bottom}, actionsTop};
          });
          if (!qualityVisibility.quality || qualityVisibility.actionsTop === undefined) throw new Error(`Group-call quality control geometry is missing: ${JSON.stringify(qualityVisibility)}`);
          expect(qualityVisibility.quality.top).toBeGreaterThanOrEqual(qualityVisibility.content.top - 1);
          expect(qualityVisibility.quality.bottom).toBeLessThanOrEqual(qualityVisibility.content.bottom + 1);
          expect(qualityVisibility.quality.bottom).toBeLessThanOrEqual(qualityVisibility.actionsTop + 1);
          await owner.screenshot({path: testInfo.outputPath(`group-call-copy-failure-quality-visible-${theme}-${viewport.width}x${viewport.height}.png`), fullPage: false, timeout: 15_000});
          const scrollEnd = await owner.locator('.group-call-content').evaluate(content => {
            const lastControl = content.querySelector<HTMLElement>('.share-audio-toggle');
            lastControl?.scrollIntoView({block: 'end', inline: 'nearest'});
            content.scrollTop = content.scrollHeight;
            const lastDeviceControl = lastControl?.getBoundingClientRect();
            const contentRect = content.getBoundingClientRect();
            const actions = content.closest('.group-call-card')?.querySelector<HTMLElement>('.group-call-actions')?.getBoundingClientRect();
            return {scrollTop: content.scrollTop, scrollHeight: content.scrollHeight, clientHeight: content.clientHeight, content: {top: contentRect.top, bottom: contentRect.bottom}, lastDeviceControl: lastDeviceControl && {top: lastDeviceControl.top, bottom: lastDeviceControl.bottom}, actions: actions && {top: actions.top}};
          });
          if (!scrollEnd.lastDeviceControl || !scrollEnd.actions) throw new Error(`Group-call mobile scroll geometry is missing: ${JSON.stringify(scrollEnd)}`);
          expect(scrollEnd.scrollHeight).toBeGreaterThanOrEqual(scrollEnd.clientHeight);
          if (scrollEnd.scrollHeight > scrollEnd.clientHeight) expect(scrollEnd.scrollTop).toBeGreaterThan(0);
          expect(scrollEnd.lastDeviceControl.top).toBeGreaterThanOrEqual(scrollEnd.content.top - 1);
          expect(scrollEnd.lastDeviceControl.bottom).toBeLessThanOrEqual(scrollEnd.content.bottom + 1);
          expect(scrollEnd.lastDeviceControl.bottom).toBeLessThanOrEqual(scrollEnd.actions.top + 1);
          await owner.screenshot({path: testInfo.outputPath(`group-call-copy-failure-scrolled-${theme}-${viewport.width}x${viewport.height}.png`), fullPage: false, timeout: 15_000});
          await owner.locator('.group-call-content').evaluate(content => { content.scrollTop = 0; });
        }
      }
    }

    const observerSyncsBeforeTerminal = await observer.evaluate(() => (window as Window & {__groupSyncRequests?: string[]}).__groupSyncRequests?.length ?? 0);
    dropObserverTerminal = true;
    await setTheme(owner, 'light');
    await setTheme(observer, 'dark');
    await owner.setViewportSize({width: 390, height: 844});
    await observer.setViewportSize({width: 1440, height: 900});
    await owner.getByRole('button', {name: 'Minimize group call'}).click();
    await expect(owner.locator('.call-minimized-banner')).toBeVisible();
    await owner.getByRole('button', {name: 'Back to chats'}).click();
    const mobileCallBanner = owner.locator('.call-minimized-banner-rail');
    const restoreGroupCall = owner.getByRole('button', {name: 'Return to group call'});
    const endMinimizedGroupCall = owner.getByRole('button', {name: 'Leave or end group call'});
    await expect(mobileCallBanner).toBeVisible();
    await expect(restoreGroupCall).toBeVisible();
    await expect(endMinimizedGroupCall).toBeEnabled();
    await owner.screenshot({path: testInfo.outputPath('group-call-mobile-back-to-chats-banner.png'), fullPage: false, timeout: 15_000});
    await restoreGroupCall.click();
    await expect(owner.locator('.group-call-panel')).toBeVisible();
    await expect(mobileCallBanner).toHaveCount(0);
    await owner.screenshot({path: testInfo.outputPath('group-call-mobile-restored.png'), fullPage: false, timeout: 15_000});
    await owner.getByRole('button', {name: 'Minimize group call'}).click();
    await owner.getByRole('button', {name: 'Back to chats'}).click();
    await expect(mobileCallBanner).toBeVisible();
    await expect(owner.getByRole('button', {name: 'Return to group call'})).toBeVisible();
    await owner.getByRole('button', {name: 'Leave or end group call'}).click();
    await owner.getByRole('dialog', {name: 'Leave or end group call?'}).getByRole('button', {name: 'End for everyone'}).click();
    await expect(owner.locator('dialog.grove-confirm').getByRole('button', {name: 'Cancel'})).toBeFocused();
    await owner.locator('dialog.grove-confirm').locator('.confirm-action').click();
    await expect(owner.getByRole('button', {name: 'Return to group call'})).toHaveCount(0);
    await expect(owner.locator('.call-minimized-banner-rail')).toHaveCount(0);
    await owner.setViewportSize({width: 1440, height: 900});
    const ownerTerminal = owner.locator('app-call-terminal-notice .group-call-terminal');
    await expect(ownerTerminal).toBeVisible({timeout: 5_000});
    await expect(ownerTerminal).toContainText('Group call ended.');
    const ownerTerminalCopy = ownerTerminal.getByRole('button', {name: 'Copy support reference'});
    await expect(ownerTerminalCopy).toBeVisible();
    const ownerTerminalCopyGeometry = await ownerTerminalCopy.evaluate(button => {
      const rect = button.getBoundingClientRect();
      const notice = button.closest('.call-terminal-notice')?.getBoundingClientRect();
      return {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height, radius: getComputedStyle(button).borderRadius, notice: notice?.toJSON()};
    });
    expect(ownerTerminalCopyGeometry.width).toBe(44);
    expect(ownerTerminalCopyGeometry.height).toBe(44);
    expect(ownerTerminalCopyGeometry.radius).toBe('50%');
    expect(ownerTerminalCopyGeometry.left).toBeGreaterThanOrEqual((ownerTerminalCopyGeometry.notice?.left ?? 0) - 1);
    expect(ownerTerminalCopyGeometry.right).toBeLessThanOrEqual((ownerTerminalCopyGeometry.notice?.right ?? 0) + 1);
    const ownerTerminalStyle = await ownerTerminal.evaluate(element => ({background: getComputedStyle(element).backgroundColor, color: getComputedStyle(element).color}));
    const ownerTerminalContrast = await measureRenderedTextContrastAtSurface(ownerTerminal.locator('.call-terminal-message'));
    expect(ownerTerminalContrast.ratio, `light owner terminal contrast: ${JSON.stringify({ownerTerminalStyle, ownerTerminalContrast})}`).toBeGreaterThanOrEqual(4.5);
    await assertTerminalCapture(owner, 'light', {width: 1440, height: 900});
    await owner.screenshot({path: testInfo.outputPath('group-call-terminal-owner-light-1440-immediate.png'), fullPage: false, timeout: 15_000});
    await owner.setViewportSize({width: 390, height: 844});
    await expect(ownerTerminal).toBeVisible();
    await assertTerminalCapture(owner, 'light', {width: 390, height: 844});
    await owner.screenshot({path: testInfo.outputPath('group-call-terminal-owner-light-390-immediate.png'), fullPage: false, timeout: 15_000});
    await owner.setViewportSize({width: 1440, height: 900});
    await owner.getByRole('button', {name: 'Deterministic media group', exact: true}).click();
    await expect.poll(() => observer.evaluate(() => (window as Window & {__groupSyncRequests?: string[]}).__groupSyncRequests?.length ?? 0), {timeout: 20_000}).toBeGreaterThan(observerSyncsBeforeTerminal);
    await expect(observer.locator('.group-call-terminal')).toContainText('Group call ended.', {timeout: 30_000});
    await expect(observer.locator('.group-call-devices')).not.toBeVisible();
    await expect(observer.locator('.group-call-actions')).not.toBeVisible();
    await expect(observer.locator('.group-call-terminal')).toBeVisible();
    await expect(observer.locator('app-call-terminal-notice')).toContainText('Group call ended.');
    const observerTerminal = observer.locator('app-call-terminal-notice .group-call-terminal');
    const observerTerminalStyle = await observerTerminal.evaluate(element => ({
      background: getComputedStyle(element).backgroundColor,
      color: getComputedStyle(element).color,
      text: element.querySelector('.call-terminal-message')?.textContent?.trim() ?? '',
    }));
    const observerTerminalContrast = await measureRenderedTextContrastAtSurface(observerTerminal.locator('.call-terminal-message'));
    expect(observerTerminalStyle.text).toBe('Group call ended.');
    expect(observerTerminalContrast.ratio, `dark terminal notice contrast: ${JSON.stringify({observerTerminalStyle, observerTerminalContrast})}`).toBeGreaterThanOrEqual(4.5);
    await assertTerminalCapture(observer, 'dark', {width: 1440, height: 900});
    await observer.screenshot({path: testInfo.outputPath('group-call-terminal-dark-1440-immediate.png'), fullPage: false, timeout: 15_000});
    await observer.setViewportSize({width: 390, height: 844});
    await expect(observerTerminal).toBeVisible();
    const observerTerminalCopy = observerTerminal.getByRole('button', {name: 'Copy support reference'});
    await expect(observerTerminalCopy).toBeVisible();
    const observerTerminalCopyGeometry = await observerTerminalCopy.evaluate(button => {
      const rect = button.getBoundingClientRect();
      const notice = button.closest('.call-terminal-notice')?.getBoundingClientRect();
      return {left: rect.left, right: rect.right, width: rect.width, height: rect.height, radius: getComputedStyle(button).borderRadius, notice: notice?.toJSON()};
    });
    expect(observerTerminalCopyGeometry.width).toBe(44);
    expect(observerTerminalCopyGeometry.height).toBe(44);
    expect(observerTerminalCopyGeometry.radius).toBe('50%');
    expect(observerTerminalCopyGeometry.left).toBeGreaterThanOrEqual((observerTerminalCopyGeometry.notice?.left ?? 0) - 1);
    expect(observerTerminalCopyGeometry.right).toBeLessThanOrEqual((observerTerminalCopyGeometry.notice?.right ?? 0) + 1);
    await assertTerminalCapture(observer, 'dark', {width: 390, height: 844});
    await observer.screenshot({path: testInfo.outputPath('group-call-terminal-dark-390-immediate.png'), fullPage: false, timeout: 15_000});
    // A fresh room begins at revision 1 even when the previous room ended at
    // a higher revision. The former member must receive a new Join prompt now,
    // without waiting for the old terminal notice to disappear.
    dropObserverTerminal = false;
    await setTheme(member, 'dark');
    await member.getByRole('button', {name: 'Join or start group audio call'}).click();
    await expect(owner.getByRole('button', {name: 'Join call'})).toBeVisible({timeout: 10_000});
    // Preserve the group-specific invitation semantics while exercising the shared
    // frame at every requested viewport/theme before anyone joins the live room.
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(owner, theme);
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 768}, {width: 390, height: 844}]) {
        await owner.setViewportSize(viewport);
        await owner.mouse.move(0, 0);
        const join = owner.getByRole('button', {name: 'Join call', exact: true});
        await expect(join).toBeVisible();
        await expect(owner.locator('.group-call-card')).toHaveAttribute('aria-label', 'Group audio call');
        await expect(owner.locator('.group-call-card')).toContainText('Incoming group call.');
        await expect(owner.locator('.group-call-card')).not.toContainText('Group call is starting.');
        if (viewport.width <= 760) {
          const collapse = owner.getByRole('button', {name: 'Minimize group call'});
          await expect(collapse).toHaveAttribute('aria-label', 'Minimize group call');
          await expect(collapse).not.toHaveAttribute('title');
          await expect(owner.locator('.mat-mdc-tooltip-panel .mat-mdc-tooltip-surface:visible').filter({hasText: 'Minimize group call'})).toHaveCount(0);
        }
        const frameGeometry = await owner.evaluate(() => {
          const frame = document.querySelector<HTMLElement>('.group-call-card');
          const rect = (element: Element | null) => {
            const bounds = element?.getBoundingClientRect();
            return bounds ? {left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom} : undefined;
          };
          const header = frame?.querySelector('.zwei-call-frame-header') ?? null;
          const body = frame?.querySelector('.zwei-call-frame-body') ?? null;
          const footer = frame?.querySelector('.zwei-call-frame-footer') ?? null;
          const button = frame?.querySelector('.group-call-join') ?? null;
          const frameRect = rect(frame ?? null);
          const buttonRect = rect(button);
          return {
            frame: frameRect, header: rect(header), body: rect(body), footer: rect(footer), button: buttonRect,
            frameLabel: frame?.getAttribute('aria-label'),
            hierarchy: !!frame && !!header && !!body && !!footer && header.parentElement === frame && body.parentElement === frame && footer.parentElement === frame,
            documentWidth: document.documentElement.scrollWidth, viewportWidth: document.documentElement.clientWidth,
          };
        });
        const context = `${theme}/${viewport.width}x${viewport.height} group invitation: ${JSON.stringify(frameGeometry)}`;
        expect(frameGeometry.hierarchy, context).toBe(true);
        expect(frameGeometry.frameLabel, context).toBe('Group audio call');
        expect(frameGeometry.frame, context).toBeDefined();
        expect(frameGeometry.header!.left, context).toBeGreaterThanOrEqual(frameGeometry.frame!.left - 1);
        expect(frameGeometry.header!.right, context).toBeLessThanOrEqual(frameGeometry.frame!.right + 1);
        expect(frameGeometry.body!.left, context).toBeGreaterThanOrEqual(frameGeometry.frame!.left - 1);
        expect(frameGeometry.body!.right, context).toBeLessThanOrEqual(frameGeometry.frame!.right + 1);
        expect(frameGeometry.footer!.left, context).toBeGreaterThanOrEqual(frameGeometry.frame!.left - 1);
        expect(frameGeometry.footer!.right, context).toBeLessThanOrEqual(frameGeometry.frame!.right + 1);
        expect(frameGeometry.button!.left, context).toBeGreaterThanOrEqual(frameGeometry.footer!.left - 1);
        expect(frameGeometry.button!.right, context).toBeLessThanOrEqual(frameGeometry.footer!.right + 1);
        expect(frameGeometry.button!.bottom, context).toBeLessThanOrEqual(frameGeometry.footer!.bottom + 1);
        expect(frameGeometry.documentWidth, context).toBeLessThanOrEqual(frameGeometry.viewportWidth + 1);
        await owner.screenshot({path: testInfo.outputPath(`group-call-second-room-incoming-${theme}-${viewport.width}x${viewport.height}.png`), fullPage: false});
      }
    }
    await owner.getByRole('button', {name: 'Join call'}).click();
    await expect(member.locator('.group-call-panel')).toContainText('2 participants in the group call.', {timeout: 10_000});
    await expect(owner.locator('.group-call-panel')).toContainText('2 participants in the group call.', {timeout: 10_000});
    await Promise.all([member, owner].map(page => assertGroupCallAudioConnected(page)));
    await member.screenshot({path: testInfo.outputPath('group-call-second-room-active-dark-1440.png'), fullPage: false});
    await member.getByRole('button', {name: 'Leave or end group call'}).click();
    await member.getByRole('dialog', {name: 'Leave or end group call?'}).getByRole('button', {name: 'End for everyone'}).click();
    await expect(member.locator('dialog.grove-confirm').getByRole('button', {name: 'Cancel'})).toBeFocused();
    await member.locator('dialog.grove-confirm').locator('.confirm-action').click();
    await expect(owner.locator('.group-call-terminal')).toContainText('Group call ended.', {timeout: 10_000});
    await expect(member.locator('.group-call-terminal')).toContainText('Group call ended.', {timeout: 10_000});

    await owner.getByRole('button', {name: 'Join or start group audio call'}).click();
    await expect(member.getByRole('button', {name: 'Join call'})).toBeVisible({timeout: 10_000});
    await member.getByRole('button', {name: 'Join call'}).click();
    await expect(owner.locator('.group-call-panel')).toContainText('2 participants in the group call.', {timeout: 10_000});
    await owner.getByRole('button', {name: 'Leave or end group call'}).click();
    await owner.getByRole('dialog', {name: 'Leave or end group call?'}).getByRole('button', {name: 'End for everyone'}).click();
    await expect(owner.locator('dialog.grove-confirm').getByRole('button', {name: 'Cancel'})).toBeFocused();
    await owner.locator('dialog.grove-confirm').locator('.confirm-action').click();
    await expect(member.locator('.group-call-terminal')).toContainText('Group call ended.', {timeout: 10_000});
    await expect(owner.getByText('Group call unavailable: user is already in a call')).toHaveCount(0);
    await owner.setViewportSize({width: 390, height: 844});
    await setTheme(owner, 'light');
    await owner.evaluate(() => {
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {configurable: true, value: () =>
        new Promise((_, reject) => {
          window.addEventListener('deny-microphone', () => reject(new DOMException('denied', 'NotAllowedError')), {once: true});
          document.documentElement.dataset['microphoneRequested'] = 'true';
        })});
    });
    await owner.getByRole('button', {name: 'Join or start group audio call'}).click();
    await expect(owner.locator('html')).toHaveAttribute('data-microphone-requested', 'true');
    await owner.setViewportSize({width: 1440, height: 900});
    await owner.locator('app-workspace-navigation').getByRole('button', {name: 'Profile'}).click();
    await owner.evaluate(() => window.dispatchEvent(new Event('deny-microphone')));
    await expect(owner.locator('.conversation-rail .group-call-terminal')).toContainText('Microphone permission was denied.');
    await expect(owner.locator('.conversation-rail .group-call-terminal')).toBeVisible();
    await expect(owner.locator('.identity')).toBeVisible();
    await owner.screenshot({path: testInfo.outputPath('profile-call-failure.png')});
    await owner.locator('app-workspace-navigation').getByRole('button', {name: 'Chats'}).click();
    await owner.setViewportSize({width: 390, height: 844});
    await expect(owner.locator('.group-call-terminal')).toContainText('Microphone permission was denied.', {timeout: 5_000});
    expect(await owner.evaluate(() => ({width: window.innerWidth, height: window.innerHeight}))).toEqual({width: 390, height: 844});
    const groupCallErrorNotice = owner.locator('.group-call-terminal');
    const groupCallErrorBounds = await groupCallErrorNotice.boundingBox();
    expect(groupCallErrorBounds?.x).toBeGreaterThanOrEqual(0);
    expect((groupCallErrorBounds?.x ?? 390) + (groupCallErrorBounds?.width ?? 390)).toBeLessThanOrEqual(390);
    await owner.screenshot({path: testInfo.outputPath('group-call-error-light-390.png'), fullPage: false, timeout: 15_000});
  } finally {
    await Promise.allSettled([ownerContext.close(), memberContext.close(), observerContext.close()]);
  }
});

test('formats selected messages and restores code after reload', async ({browser}, testInfo) => {
  test.setTimeout(180_000);
  const senderContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const recipientContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const sender = await senderContext.newPage();
  const recipient = await recipientContext.newPage();
  try {
    const senderEmail = uniqueEmail('format-sender');
    const recipientEmail = uniqueEmail('format-recipient');
    await register(sender, senderEmail, 'Format sender');
    await register(recipient, recipientEmail, 'Format recipient');
    await Promise.all([waitForLiveConnection(sender), waitForLiveConnection(recipient)]);
    await sender.getByPlaceholder('Name or email').fill(recipientEmail);
    await sender.locator('.search-result').filter({hasText: recipientEmail}).click();
    await recipient.locator('.person-option').filter({hasText: 'Format sender'}).click();
    const input = sender.getByRole('textbox', {name: 'Message'});
    await input.fill('hello *literal*');
    await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.setSelectionRange(0, 5); });
    await sender.getByRole('button', {name: 'Formatting'}).click();
    await sender.getByRole('button', {name: 'Bold selection'}).click();
    await input.press('Enter');
    const delivered = recipient.locator('.message-bubble').filter({hasText: 'hello *literal*'});
    await expect(delivered.locator('.message-bold')).toHaveText('hello');
    for (const theme of ['light', 'dark'] as const) {
      await sender.setViewportSize({width: 1440, height: 900});
      await setTheme(sender, theme);
      for (const width of [2560, 1440, 1024, 390]) {
        await sender.setViewportSize({width, height: width === 390 ? 844 : 900});
        const nav = sender.getByRole('navigation', {name: 'Workspace'});
        if (width === 390) {
          await expect(nav).toBeHidden();
          await sender.locator('app-home').evaluate(el => el.style.setProperty('--workspace-safe-bottom', '34px'));
          expect(await sender.locator('form.composer').evaluate(form => innerHeight - form.getBoundingClientRect().bottom))
            .toBeGreaterThanOrEqual(46);
        } else {
          await expect(nav).toBeInViewport();
          await sender.getByRole('button', {name: 'Mention someone'}).click();
          await expect(sender.getByRole('option', {name: 'Format recipient'})).toBeVisible();
          await sender.keyboard.press('Escape');
          await expect(sender.locator('.mention-picker')).toBeHidden();
        }
        for (const lines of [1, 2, 3, 5]) {
          await input.fill(Array(lines).fill('Draft').join('\n'));
          await expect(input).toHaveCSS('height', `${Math.max(44, 16 + Math.min(3, lines) * 24)}px`);
          expect(await input.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(lines > 3);
        }
        await input.fill('');
        await expect(input).toHaveCSS('height', '44px');
        for (const name of ['Formatting', 'Open emoji picker']) {
          await sender.getByRole('button', {name}).click();
          const picker = sender.locator('.composer-picker');
          await expect(picker).toHaveCount(1);
          await expect(picker).toBeInViewport({ratio: 1});
          expect(await picker.evaluate(el => {
            const box = el.getBoundingClientRect();
            const form = el.closest('form')!.getBoundingClientRect();
            return box.bottom <= form.top && box.left >= form.left && box.right <= form.right &&
              form.bottom <= innerHeight && document.documentElement.scrollWidth <= innerWidth;
          })).toBe(true);
          await sender.screenshot({path: testInfo.outputPath(`compact-${theme}-${width}-${name}.png`)});
          await input.click();
          await expect(picker).toHaveCount(0);
        }
        await sender.locator('app-home').evaluate(el => el.style.removeProperty('--workspace-safe-bottom'));
      }
    }
    await sender.setViewportSize({width: 1440, height: 900});
    await input.fill('line one\nhttps://example.test');
    await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.select(); });
    await sender.getByRole('button', {name: 'Formatting'}).click();
    await sender.getByRole('button', {name: 'Code selection'}).click();
    await sender.getByRole('button', {name: 'Send message'}).click();
    const code = recipient.locator('.message-bubble').filter({hasText: 'line one'});
    await expect(code.locator('.message-code-block')).toHaveText('line one\nhttps://example.test');
    await expect(code.getByRole('link')).toHaveCount(0);
    await reloadSession(recipient);
    await expect(code.locator('.message-code-block')).toHaveText('line one\nhttps://example.test');
    for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
      await recipient.setViewportSize(viewport);
      const bounds = await code.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return {left: rect.left, right: rect.right, width: document.documentElement.clientWidth, overflow: document.documentElement.scrollWidth};
      });
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(bounds.width);
      expect(bounds.overflow).toBeLessThanOrEqual(bounds.width);
      await recipient.screenshot({path: testInfo.outputPath(`formatted-${viewport.width}.png`)});
    }
  } finally {
    await senderContext.close();
    await recipientContext.close();
  }
});

test('preserves formatted links and exact code copy across direct and group chats', async ({browser}, testInfo) => {
  test.setTimeout(240_000);
  const desktop = {width: 1440, height: 900};
  const senderContext = await browser.newContext({viewport: desktop});
  const recipientContext = await browser.newContext({viewport: desktop});
  const sender = await senderContext.newPage();
  const recipient = await recipientContext.newPage();
  try {
    let order: {first: string; second: string; held?: string; secondDelivered: boolean; delivered: string[]} | undefined;
    await sender.routeWebSocket('**/ws/v4?ticket=*', socket => {
      const server = socket.connectToServer();
      server.onMessage(message => {
        if (typeof message !== 'string' || !order) { socket.send(message); return; }
        let event: unknown;
        try { event = JSON.parse(message); } catch { socket.send(message); return; }
        if (!isRecord(event) || event.type !== 'message.accepted' || !isRecord(event.payload) || typeof event.payload.body !== 'string') { socket.send(message); return; }
        if (event.payload.body.includes(order.first)) {
          if (!order.secondDelivered) order.held = message;
          else { socket.send(message); order.delivered.push('first'); }
          return;
        }
        if (event.payload.body.includes(order.second)) {
          socket.send(message);
          order.delivered.push('second');
          order.secondDelivered = true;
          if (order.held) { socket.send(order.held); order.delivered.push('first'); order.held = undefined; }
          return;
        }
        socket.send(message);
      });
    });
    await recipientContext.grantPermissions(['clipboard-read', 'clipboard-write'], {origin: chatBase});
    const senderEmail = uniqueEmail('format-regression-sender');
    const recipientEmail = uniqueEmail('format-regression-recipient');
    const groupName = 'Formatting regression group';
    await register(sender, senderEmail, 'Format regression sender');
    await register(recipient, recipientEmail, 'Format*`😀');
    await Promise.all([waitForLiveConnection(sender), waitForLiveConnection(recipient)]);
    const token = await authenticatedToken(senderContext, senderEmail, 'format-regression');
    const recipientID = await userID(senderContext, token, recipientEmail);
    const created = await senderContext.request.post(`${chatBase}/api/chat/groups`, {headers: {Authorization: `${token.token_type} ${token.access_token}`}, data: {name: groupName, member_ids: [recipientID]}});
    expect(created.status()).toBe(201);
    for (const page of [sender, recipient]) await reloadSession(page);
    await sender.getByPlaceholder('Name or email').fill(recipientEmail);
    await sender.locator('.search-result').filter({hasText: recipientEmail}).click();
    await recipient.locator('.person-option').filter({hasText: 'Format regression sender'}).click();
    const input = sender.getByRole('textbox', {name: 'Message'});
    const expectProtectedDelimiters = async (value: string): Promise<void> => {
      for (const index of [0, value.length - 1]) {
        await input.evaluate((element: HTMLTextAreaElement, offset) => { element.focus(); element.setSelectionRange(offset, offset + 1); }, index);
        await sender.getByRole('button', {name: 'Open emoji picker'}).click();
        await sender.getByRole('button', {name: 'Insert Smiling face', exact: true}).click();
        await expect(sender.locator('.send-status')).toContainText('cannot be edited');
        await expect(input).toHaveValue(value);
      }
    };

    for (const chat of ['direct', 'group'] as const) {
      if (chat === 'group') {
        await recipient.setViewportSize(desktop);
        for (const page of [sender, recipient]) await page.locator('.person-option').filter({hasText: groupName}).click();
      }
      order = {first: `correlation-${chat}-first`, second: `correlation-${chat}-second`, secondDelivered: false, delivered: []};
      for (const value of [order.first, order.second]) {
        await input.fill(value);
        await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.select(); });
        await sender.getByRole('button', {name: 'Formatting', exact: true}).click();
        await sender.getByRole('button', {name: 'Bold selection'}).click();
        await input.press('Enter');
      }
      await expect.poll(() => order?.delivered).toEqual(['second', 'first']);
      for (const value of [order.first, order.second]) {
        const bubble = sender.locator('.message-bubble').filter({hasText: value});
        await expect(bubble.locator('.message-bold')).toHaveText(value);
        await expect(bubble).not.toHaveClass(/message-pending/);
      }
      order = undefined;
      // Keep the compact timeline scrollable even on the 1440px-tall viewport.
      for (let index = 0; index < 6; index++) {
        await input.fill(`Earlier ${chat} note ${index}`);
        await input.press('Enter');
      }
      await expect(recipient.locator('.message-bubble').filter({hasText: `Earlier ${chat} note 5`})).toBeVisible();
      await input.fill('one\ntwo');
      await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.select(); });
      await sender.getByRole('button', {name: 'Formatting', exact: true}).click();
      await sender.getByRole('button', {name: 'Bold selection'}).focus();
      await sender.keyboard.press('Enter');
      await expect(sender.locator('.send-status')).toContainText('cannot span multiple lines');
      await expect(input).toHaveValue('one\ntwo');

      const url = `https://example.test/a*b?chat=${chat}`;
      const text = `${url} note 😀`;
      await input.fill(text);
      await input.evaluate((element: HTMLTextAreaElement) => { const start = element.value.indexOf('note'); element.focus(); element.setSelectionRange(start, start + 4); });
      await sender.getByRole('button', {name: 'Formatting', exact: true}).click();
      await sender.getByRole('button', {name: 'Bold selection'}).focus();
      await sender.keyboard.press('Enter');
      await input.press('Enter');
      const linkMessage = recipient.locator('.message-bubble').filter({hasText: url});
      const link = linkMessage.getByRole('link', {name: url, exact: true});
      await expect(link).toHaveAttribute('href', url);
      await expect(linkMessage.locator('.message-bold')).toHaveText('note');
      await expect(linkMessage.locator('.message-emoji')).toHaveText('😀');
      const preview = recipient.locator('.person-option.selected small[data-preview]');
      await expect(preview).toHaveAttribute('data-preview', text);
      await expect(preview).toHaveAttribute('aria-label', text);

      const inlineText = `inline-${chat}\\`;
      await input.fill(inlineText);
      await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.select(); });
      await sender.getByRole('button', {name: 'Formatting', exact: true}).click();
      await sender.getByRole('button', {name: 'Code selection'}).click();
      await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.setSelectionRange(2, 2); });
      await sender.keyboard.insertText('`');
      await expect(sender.locator('.send-status')).toContainText('backticks cannot be edited');
      await expect(input).toHaveValue(`\`${inlineText}\``);
      await expectProtectedDelimiters(`\`${inlineText}\``);
      await sender.getByRole('button', {name: 'Send message'}).click();

      const blockText = `block-${chat}\nend\\`;
      await input.fill(blockText);
      await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.select(); });
      await sender.getByRole('button', {name: 'Formatting', exact: true}).click();
      await sender.getByRole('button', {name: 'Code selection'}).click();
      await expectProtectedDelimiters(`\`\`\`${blockText}\`\`\``);
      await sender.getByRole('button', {name: 'Send message'}).click();
      const inlineEdits = [
        {name: 'Bold selection', selector: '.message-bold', value: `newline-${chat}-bold`, delimiter: '**'},
        {name: 'Italic selection', selector: '.message-italic', value: `newline-${chat}-italic`, delimiter: '*'},
        {name: 'Code selection', selector: '.message-code', value: `newline-${chat}-code`, delimiter: '`'},
      ];
      for (const edit of inlineEdits) {
        await input.fill(edit.value);
        await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.select(); });
        await sender.getByRole('button', {name: 'Formatting', exact: true}).click();
        await sender.getByRole('button', {name: edit.name}).click();
        await expectProtectedDelimiters(`${edit.delimiter}${edit.value}${edit.delimiter}`);
        await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.setSelectionRange(3, 3); });
        await sender.keyboard.insertText('paste\nline');
        await expect(sender.getByRole('status').filter({hasText: 'Inline formatting cannot contain line breaks.'})).toBeVisible();
        await expect(input).toHaveValue(`${edit.delimiter}${edit.value}${edit.delimiter}`);
        await sender.getByRole('button', {name: 'Send message'}).click();
      }
      await input.fill('a*b');
      await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.select(); });
      await sender.getByRole('button', {name: 'Formatting', exact: true}).click();
      await sender.getByRole('button', {name: 'Italic selection'}).click();
      await expect(input).toHaveValue('*a\\*b*');
      await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.setSelectionRange(2, 3); });
      await input.press('Backspace');
      await expect(sender.locator('.send-status')).toContainText('cannot be edited');
      await expect(input).toHaveValue('*a\\*b*');
      await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.setSelectionRange(2, 3); });
      await sender.getByRole('button', {name: 'Open emoji picker'}).click();
      await sender.getByRole('button', {name: 'Insert Smiling face', exact: true}).click();
      await expect(input).toHaveValue('*a\\*b*');
      await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.select(); });
      const replacement = `replace-${chat}-one\nreplace-${chat}-two`;
      await sender.keyboard.insertText(replacement);
      await expect(input).toHaveValue(replacement);
      await sender.getByRole('button', {name: 'Send message'}).click();
      const replacementMessage = recipient.locator('.message-bubble').filter({hasText: `replace-${chat}-one`});
      await expect(replacementMessage.locator('p')).toHaveText(replacement);
      await input.fill('ab');
      await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.select(); });
      await sender.getByRole('button', {name: 'Formatting', exact: true}).click();
      await sender.getByRole('button', {name: 'Italic selection'}).click();
      await expect(input).toHaveValue('*ab*');
      await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.select(); });
      await sender.keyboard.insertText('*abc\nx');
      await expect(input).toHaveValue('\\*abc\nx');
      await sender.getByRole('button', {name: 'Send message'}).click();
      const sharedPrefix = recipient.locator('.message-bubble').filter({hasText: '*abc'});
      await expect(sharedPrefix.locator('p')).toHaveText('*abc\nx');
      await input.fill('hello @For');
      await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.select(); });
      await sender.getByRole('button', {name: 'Formatting', exact: true}).click();
      await sender.getByRole('button', {name: 'Italic selection'}).click();
      await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.setSelectionRange(element.value.length - 1, element.value.length - 1); });
      await sender.keyboard.insertText('m');
      await sender.getByRole('option', {name: 'Format*`😀'}).click();
      await expect(input).toHaveValue('*hello @Format\\*\\`😀 *');
      await sender.getByRole('button', {name: 'Send message'}).click();
      const mention = recipient.locator('.message-bubble').filter({hasText: 'hello @Format*`😀'});
      await expect.poll(async () => (await mention.locator('.message-mention').allTextContents()).join('')).toBe('@Format*`😀');

      await input.fill('hello @For');
      await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.select(); });
      await sender.getByRole('button', {name: 'Formatting', exact: true}).click();
      await sender.getByRole('button', {name: 'Code selection'}).click();
      await input.evaluate((element: HTMLTextAreaElement) => { element.focus(); element.setSelectionRange(element.value.length - 1, element.value.length - 1); });
      await sender.keyboard.insertText('m');
      await sender.getByRole('option', {name: 'Format*`😀'}).click();
      await expect(sender.locator('.send-status')).toContainText('cannot be edited');
      await expect(input).toHaveValue('`hello @Form`');
      await input.fill('');
      const inline = recipient.locator('.message-bubble').filter({hasText: `inline-${chat}`});
      const block = recipient.locator('.message-bubble').filter({hasText: `block-${chat}`});
      for (const phase of ['live', 'history']) {
        if (phase === 'history') await reloadSession(recipient);
        await expect(link).toHaveAttribute('href', url);
        await expect(inline.locator('.message-code')).toHaveText(inlineText);
        await expect(block.locator('.message-code-block')).toHaveText(blockText);
        await expect(replacementMessage.locator('p')).toHaveText(replacement);
        await replacementMessage.getByRole('button', {name: 'Copy message'}).click();
        await expect(recipient.getByRole('status').filter({hasText: 'Message copied.'})).toBeVisible();
        expect(await recipient.evaluate(() => navigator.clipboard.readText())).toBe(replacement);
        await expect(sharedPrefix.locator('p')).toHaveText('*abc\nx');
        await expect.poll(async () => (await mention.locator('.message-mention').allTextContents()).join('')).toBe('@Format*`😀');
        for (const edit of inlineEdits) await expect(recipient.locator('.message-bubble').filter({hasText: edit.value}).locator(edit.selector)).toHaveText(edit.value);
        for (const [bubble, expected] of [[inline, inlineText], [block, blockText]] as const) {
          const copy = bubble.getByRole('button', {name: 'Copy code'});
          await copy.focus();
          await recipient.keyboard.press('Enter');
          await expect(recipient.getByRole('status').filter({hasText: 'Code copied.'})).toBeVisible();
          expect(await recipient.evaluate(() => navigator.clipboard.readText())).toBe(expected);
        }
      }
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(recipient, theme);
        for (const viewport of [{width: 2560, height: 1440}, desktop, {width: 1024, height: 768}, {width: 390, height: 844}]) {
          await recipient.setViewportSize(viewport);
          const timeline = recipient.locator('.message-history');
          await timeline.evaluate(node => node.scrollTop = 0);
          const jump = recipient.getByRole('button', {name: 'Jump to latest'});
          await expect(jump).toBeVisible();
          await expect(jump).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
          expect(await jump.evaluate(node => {
            const bounds = node.getBoundingClientRect();
            return bounds.top >= document.querySelector('.message-history')!.getBoundingClientRect().bottom - 1 &&
              bounds.bottom <= document.querySelector('.composer')!.getBoundingClientRect().top + 1;
          })).toBe(true);
          await recipient.screenshot({path: testInfo.outputPath(`timeline-${chat}-${theme}-${viewport.width}.png`)});
          await jump.click();
          await expect(recipient.getByRole('textbox', {name: 'Message', exact: true})).not.toBeFocused();
          await expect(jump).toBeHidden();
          await expect.poll(() => timeline.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThan(2);
          await block.scrollIntoViewIfNeeded();
          const copy = block.getByRole('button', {name: 'Copy code'});
          await copy.focus();
          await recipient.keyboard.press('Tab');
          await recipient.keyboard.press('Shift+Tab');
          await expect(copy).toBeFocused();
          await expect(copy).toHaveCSS('outline-style', 'solid');
          await expect.poll(() => copy.evaluate(node => {
            const box = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
            const history = node.closest('.message-history')!.getBoundingClientRect();
            const composer = document.querySelector('.composer')!.getBoundingClientRect();
            return box.top - ring >= history.top && box.bottom + ring <= Math.min(history.bottom, composer.top)
              && box.left - ring >= history.left && box.right + ring <= history.right;
          })).toBe(true);
          const bounds = await block.evaluate(element => {
            const rect = element.getBoundingClientRect();
            return {left: rect.left, right: rect.right, width: document.documentElement.clientWidth, overflow: document.documentElement.scrollWidth};
          });
          expect(bounds.left).toBeGreaterThanOrEqual(0);
          expect(bounds.right).toBeLessThanOrEqual(bounds.width + 1);
          expect(bounds.overflow).toBeLessThanOrEqual(bounds.width + 1);
          await recipient.screenshot({path: testInfo.outputPath(`formatted-code-${chat}-${theme}-${viewport.width}.png`)});
        }
      }
    }
  } finally { await Promise.allSettled([senderContext.close(), recipientContext.close()]); }
});

test('opens ordinary HTTP links from live and reloaded direct and group messages without previews', async ({browser}, testInfo) => {
  test.setTimeout(180_000);
  const desktop = {width: 1440, height: 900};
  const senderContext = await browser.newContext({viewport: desktop});
  const recipientContext = await browser.newContext({viewport: desktop});
  const sender = await senderContext.newPage();
  const recipient = await recipientContext.newPage();
  const senderEmail = uniqueEmail('link-sender');
  const recipientEmail = uniqueEmail('link-recipient');
  const groupName = 'Links acceptance group';
  const destination = 'https://chat-link.example.test';
  const destinationRequests: (string | undefined)[] = [];

  try {
    for (const context of [senderContext, recipientContext]) {
      await context.route(`${destination}/**`, async route => {
        destinationRequests.push(route.request().headers().referer);
        await route.fulfill({contentType: 'text/html', body: '<title>Link destination</title>'});
      });
    }
    await register(sender, senderEmail, 'Link sender');
    await register(recipient, recipientEmail, 'Link recipient');
    await Promise.all([waitForLiveConnection(sender), waitForLiveConnection(recipient)]);
    await expect(recipient.locator('.message-link')).toHaveCount(0);
    const token = await authenticatedToken(senderContext, senderEmail, 'link-sender');
    const recipientID = await userID(senderContext, token, recipientEmail);
    const created = await senderContext.request.post(`${chatBase}/api/chat/groups`, {
      headers: {Authorization: `${token.token_type} ${token.access_token}`},
      data: {name: groupName, member_ids: [recipientID]},
    });
    expect(created.status()).toBe(201);
    for (const page of [sender, recipient]) {
      await reloadSession(page);
      await expect(page.locator('.person-option').filter({hasText: groupName})).toBeVisible();
    }
    await sender.getByPlaceholder('Name or email').fill(recipientEmail);
    await sender.locator('.search-result').filter({hasText: recipientEmail}).click();
    await recipient.locator('.person-option').filter({hasText: 'Link sender'}).click();

    for (const chat of ['direct', 'group'] as const) {
      if (chat === 'group') {
        await recipient.setViewportSize(desktop);
        for (const page of [sender, recipient]) await page.locator('.person-option').filter({hasText: groupName}).click();
      }
      const url = `${destination}/${chat}/${'longsegment'.repeat(13)}?x=1&y=2`;
      const text = `😊 See (${url}). ftp://chat-link.example.test`;
      const composer = sender.getByLabel('Message composer').getByRole('textbox', {name: 'Message'});
      await expect(composer).toBeEnabled();
      const sent = sender.locator('.message-bubble').filter({hasText: url});
      const delivered = recipient.locator('.message-bubble').filter({hasText: url});
      const link = delivered.getByRole('link', {name: url, exact: true});
      await expect(link).toHaveCount(0);
      await expect(recipient.getByLabel('Message composer').getByRole('textbox', {name: 'Message'})).toBeEnabled();
      await composer.fill(text);
      await composer.press('Enter');
      await expect(sent.locator('p')).toHaveText(text);
      await expect(sent.getByRole('link')).toHaveAttribute('href', url);
      for (const phase of ['live', 'history']) {
        if (phase === 'history') await reloadSession(recipient);
        await expect(delivered.locator('p')).toHaveText(text);
        await expect(delivered.getByRole('link')).toHaveCount(1);
        await expect(link).toHaveAttribute('href', url);
        await expect(link).toHaveAttribute('target', '_blank');
        await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
        await expect(delivered.locator('img, iframe, video')).toHaveCount(0);
      }
      // Both selected-chat histories: light/dark × wide, desktop, medium, mobile.
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(recipient, theme);
        for (const viewport of [{width: 2560, height: 1440}, desktop, {width: 1024, height: 900}, {width: 390, height: 844}]) {
          await recipient.setViewportSize(viewport);
          await delivered.getByRole('button', {name: 'Reply to message'}).focus();
          await recipient.keyboard.press('Tab');
          await expect(delivered.getByRole('button', {name: 'Copy message'})).toBeFocused();
          await recipient.keyboard.press('Tab');
          await expect(link).toBeFocused();
          await expect(link).toHaveCSS('outline-style', 'solid');
          await expect(link).toHaveCSS('text-decoration-line', 'underline');
          const contrast = await measureRenderedTextContrastAtSurface(link);
          expect(contrast.ratio, `${chat}/${theme}/${viewport.width}: ${JSON.stringify(contrast)}`).toBeGreaterThanOrEqual(4.5);
          const geometry = await link.evaluate(anchor => {
            const bubble = anchor.closest('.message-bubble');
            const history = anchor.closest('.message-history');
            const composer = document.querySelector('.composer');
            if (!bubble || !history || !composer) throw new Error('Expected selected conversation surfaces');
            const frame = bubble.getBoundingClientRect();
            const scroller = history.getBoundingClientRect();
            const lines = [...anchor.getClientRects()];
            return {
              lines: lines.length,
              inside: lines.every(line => line.left >= Math.max(0, frame.left, scroller.left) - 1
                && line.right <= Math.min(innerWidth, frame.right, scroller.right) + 1
                && line.top >= Math.max(frame.top, scroller.top) - 1
                && line.bottom <= Math.min(frame.bottom, scroller.bottom, composer.getBoundingClientRect().top) + 1),
              overflow: [document.documentElement, history, bubble].map(element => element.scrollWidth - element.clientWidth),
            };
          });
          expect(geometry.inside, JSON.stringify({chat, theme, viewport, geometry})).toBe(true);
          expect(Math.max(...geometry.overflow)).toBeLessThanOrEqual(1);
          if (viewport.width === 390) expect(geometry.lines).toBeGreaterThan(1);
          await recipient.screenshot({path: testInfo.outputPath(`chat-link-${chat}-${theme}-${viewport.width}.png`)});
        }
      }
      expect(destinationRequests).toHaveLength(chat === 'direct' ? 0 : 2);
      const [popup] = await Promise.all([recipientContext.waitForEvent('page'), recipient.keyboard.press('Enter')]);
      await expect(popup).toHaveURL(url);
      await expect(popup).toHaveTitle('Link destination');
      expect(await popup.evaluate(() => ({noOpener: window.opener === null, referrer: document.referrer})))
        .toEqual({noOpener: true, referrer: ''});
      expect(destinationRequests).toHaveLength(chat === 'direct' ? 1 : 3);
      expect(destinationRequests.every(referer => referer === undefined)).toBe(true);
      await popup.close();
      const [pointerPopup] = await Promise.all([recipientContext.waitForEvent('page'), link.click()]);
      await expect(pointerPopup).toHaveURL(url);
      await expect(pointerPopup).toHaveTitle('Link destination');
      expect(await pointerPopup.evaluate(() => ({noOpener: window.opener === null, referrer: document.referrer})))
        .toEqual({noOpener: true, referrer: ''});
      expect(destinationRequests).toHaveLength(chat === 'direct' ? 2 : 4);
      expect(destinationRequests.every(referer => referer === undefined)).toBe(true);
      await pointerPopup.close();
     }
  } finally {
    await Promise.allSettled([senderContext.close(), recipientContext.close()]);
  }
});

test('offers chat-scoped @mentions and renders only selected mentions in direct and group messages', async ({browser}, testInfo) => {
  test.setTimeout(180_000);
  const users = [
    {name: 'Mention owner', email: uniqueEmail('mention-owner')},
    {name: 'Mention Bob', email: uniqueEmail('mention-bob')},
    {name: 'Mention Charlie', email: uniqueEmail('mention-charlie')},
  ];
  const contexts = await Promise.all(users.map(() => browser.newContext({viewport: {width: 1440, height: 900}})));
  const pages = await Promise.all(contexts.map(context => context.newPage()));
  const [owner, initialBob, charlie] = pages;
  if (!owner || !initialBob || !charlie) throw new Error('Mention browser pages were not created');
  let bob = initialBob;
  const offlineReplayBody = '@Mention Bob offline mention replay';
  let bobReplayMentions: unknown;
  const observeBobSocket = (page: Page) => page.on('websocket', socket => {
    if (new URL(socket.url()).pathname !== '/ws/v4') return;
    socket.on('framereceived', frame => {
      if (typeof frame.payload !== 'string') return;
      try {
        const event = JSON.parse(frame.payload);
        if (event.type === 'message.created' && event.payload?.body === offlineReplayBody) bobReplayMentions = event.payload.mentions;
      } catch { /* Ignore unrelated frames. */ }
    });
  });
  observeBobSocket(bob);
  await installNotificationStubs(charlie);

  try {
    for (const [index, page] of pages.entries()) await register(page, users[index].email, users[index].name);
    await Promise.all(pages.map(waitForLiveConnection));
    const token = await authenticatedToken(contexts[0], users[0].email, 'mention-owner');
    const [bobID, charlieID] = await Promise.all(users.slice(1).map(user => userID(contexts[0], token, user.email)));
    const created = await contexts[0].request.post(`${chatBase}/api/chat/groups`, {
      headers: {Authorization: `${token.token_type} ${token.access_token}`},
      data: {name: 'Mention acceptance group', member_ids: [bobID, charlieID]},
    });
    expect(created.status()).toBe(201);
    for (const page of pages) {
      await reloadSession(page);
      const group = page.locator('.person-option').filter({hasText: 'Mention acceptance group'});
      await expect(group).toBeVisible({timeout: 10_000});
    }

    // The direct chat offers its peer only: the sender and a user from another
    // conversation are never candidates. Exercise keyboard navigation/selection.
    const peopleSearch = owner.getByPlaceholder('Name or email');
    await peopleSearch.fill(users[1].email);
    await owner.locator('.search-result').filter({hasText: users[1].email}).click();
    await expect(bob.locator('.person-option').filter({hasText: users[0].name})).toBeVisible();
    await bob.locator('.person-option').filter({hasText: users[0].name}).click();
    const composer = owner.getByLabel('Message composer').getByRole('textbox', {name: 'Message'});
    await expect(composer).toBeEnabled();
    await composer.fill('@');
    const picker = owner.getByRole('listbox', {name: 'Mention a chat member'});
    await expect(picker.getByRole('option')).toHaveText([users[1].name]);
    await composer.fill('@Bo');

    // Keep passing visual artifacts for each theme and requested viewport while
    // the live picker and message controls are visible.
    for (const theme of ['light', 'dark'] as const) {
      await owner.locator('.chat-header h2').click();
      await expect(picker).toBeHidden();
      await setTheme(owner, theme);
      await composer.fill('@');
      await composer.fill('@Bo');
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
        await owner.setViewportSize(viewport);
        await expect(picker).toBeVisible();
        const geometry = await owner.evaluate(() => {
          const rect = (element: Element | null) => {
            const box = element?.getBoundingClientRect();
            return box ? {left: box.left, right: box.right, top: box.top, bottom: box.bottom} : undefined;
          };
          const form = document.querySelector('.composer');
          const panel = document.querySelector('.chat-panel');
          const list = form?.querySelector('.mention-picker') ?? null;
          const input = form?.querySelector('textarea') ?? null;
          const send = form?.querySelector('button[type="submit"]') ?? null;
          return {
            form: rect(form ?? null), panel: rect(panel), picker: rect(list), input: rect(input), send: rect(send),
            pickerWidth: (list as HTMLElement | null)?.scrollWidth, pickerClientWidth: (list as HTMLElement | null)?.clientWidth,
            documentWidth: document.documentElement.scrollWidth, viewportWidth: document.documentElement.clientWidth,
          };
        });
        const context = `${theme}/${viewport.width}px direct mention picker: ${JSON.stringify(geometry)}`;
        expect(geometry.form, context).toBeDefined();
        expect(geometry.picker, context).toBeDefined();
        expect(geometry.input, context).toBeDefined();
        expect(geometry.send, context).toBeDefined();
        expect(geometry.picker!.left, context).toBeGreaterThanOrEqual(geometry.form!.left - 1);
        expect(geometry.picker!.right, context).toBeLessThanOrEqual(geometry.form!.right + 1);
        expect(geometry.picker!.top, context).toBeGreaterThanOrEqual(geometry.panel!.top - 1);
        expect(geometry.picker!.bottom, context).toBeLessThanOrEqual(geometry.form!.top + 1);
        expect(geometry.input!.left, context).toBeGreaterThanOrEqual(geometry.form!.left - 1);
        expect(geometry.input!.right, context).toBeLessThanOrEqual(geometry.form!.right + 1);
        expect(geometry.input!.top, context).toBeGreaterThanOrEqual(geometry.form!.top - 1);
        expect(geometry.input!.bottom, context).toBeLessThanOrEqual(geometry.form!.bottom + 1);
        expect(geometry.send!.left, context).toBeGreaterThanOrEqual(geometry.form!.left - 1);
        expect(geometry.send!.right, context).toBeLessThanOrEqual(geometry.form!.right + 1);
        expect(geometry.send!.top, context).toBeGreaterThanOrEqual(geometry.form!.top - 1);
        expect(geometry.send!.bottom, context).toBeLessThanOrEqual(geometry.form!.bottom + 1);
        expect(geometry.pickerWidth, context).toBeLessThanOrEqual((geometry.pickerClientWidth ?? 0) + 1);
        expect(geometry.documentWidth, context).toBeLessThanOrEqual(geometry.viewportWidth + 1);
        await owner.screenshot({path: testInfo.outputPath(`mention-direct-picker-${theme}-${viewport.width}.png`), fullPage: false});
      }
    }
    await owner.setViewportSize({width: 1440, height: 900});
    await setTheme(owner, 'dark');
    await composer.press('ArrowDown');
    await expect(picker.getByRole('option')).toHaveAttribute('aria-selected', 'true');
    await expect(composer).toBeFocused();
    await expect(composer).toHaveAttribute('aria-activedescendant', await picker.getByRole('option').first().getAttribute('id') || '');
    await composer.press('Enter');
    await expect(owner.locator('.composer-mentions')).toContainText(users[1].name);
    await expect(composer).toHaveValue(`@${users[1].name} `);
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(owner, theme);
      for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
        await owner.setViewportSize(viewport);
        const chipGeometry = await owner.evaluate(() => {
          const form = document.querySelector<HTMLElement>('.composer');
          const chip = document.querySelector<HTMLElement>('.composer-mentions');
          const input = form?.querySelector<HTMLElement>('textarea');
          const send = form?.querySelector<HTMLElement>('button[type="submit"]');
          const formBox = form?.getBoundingClientRect();
          const chipBox = chip?.getBoundingClientRect();
          const inputBox = input?.getBoundingClientRect();
          const sendBox = send?.getBoundingClientRect();
          return {form: formBox && {left: formBox.left, right: formBox.right, top: formBox.top, bottom: formBox.bottom}, chip: chipBox && {left: chipBox.left, right: chipBox.right, top: chipBox.top, bottom: chipBox.bottom}, inputCenterY: inputBox ? inputBox.top + inputBox.height / 2 : undefined, sendCenterY: sendBox ? sendBox.top + sendBox.height / 2 : undefined, scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth};
        });
        expect(chipGeometry.chip?.left).toBeGreaterThanOrEqual((chipGeometry.form?.left ?? 0) - 1);
        expect(chipGeometry.chip?.right).toBeLessThanOrEqual((chipGeometry.form?.right ?? 0) + 1);
        expect(chipGeometry.chip?.top).toBeGreaterThanOrEqual((chipGeometry.form?.top ?? 0) - 1);
        expect(chipGeometry.chip?.bottom).toBeLessThanOrEqual((chipGeometry.form?.bottom ?? 0) + 1);
        expect(Math.abs((chipGeometry.inputCenterY ?? 0) - (chipGeometry.sendCenterY ?? 0))).toBeLessThanOrEqual(10);
        expect(chipGeometry.scrollWidth).toBeLessThanOrEqual(chipGeometry.clientWidth + 1);
        await owner.screenshot({path: testInfo.outputPath(`mention-composer-selected-${theme}-${viewport.width}.png`), fullPage: false});
      }
    }
    await owner.setViewportSize({width: 1440, height: 900});
    await setTheme(owner, 'dark');
    await composer.focus();
    await composer.press('End');
    await composer.pressSequentially('hello from a selected mention');
    await owner.getByRole('button', {name: 'Send message'}).click();
    const directMessage = owner.locator('.message-bubble').filter({hasText: 'hello from a selected mention'}).last();
    await expect(directMessage.locator('.message-mention')).toHaveText(`@${users[1].name}`);
    const bobDirectMessage = bob.locator('.message-bubble').filter({hasText: 'hello from a selected mention'}).last();
    await expect(bobDirectMessage.locator('.message-mention')).toHaveText(`@${users[1].name}`);
    await reloadSession(bob);
    await expect(bob.locator('.chat-presence')).toHaveText('Online', {timeout: 10_000});
    await bob.locator('.person-option').filter({hasText: users[0].name}).click();
    await expect(bob.locator('.message-bubble').filter({hasText: 'hello from a selected mention'}).last().locator('.message-mention')).toHaveText(`@${users[1].name}`);
    // Bob's reload and conversation selection can cause Angular to re-render
    // message lists. Query the current message and read both computed styles in
    // the same browser task so Angular cannot detach the measured nodes between
    // locator lookup and evaluation.
    const directMessageText = 'hello from a selected mention';
    const renderedDirectMessage = owner.locator('.message-bubble').filter({hasText: directMessageText}).last();
    await expect(renderedDirectMessage).toContainText(`@${users[1].name} ${directMessageText}`);
    const renderedDirectMention = renderedDirectMessage.locator('.message-mention');
    await expect(renderedDirectMention).toHaveText(`@${users[1].name}`);
    const directStyleHandle = await owner.waitForFunction(messageText => {
      const messages = Array.from(document.querySelectorAll<HTMLElement>('.message-bubble'));
      const message = messages.filter(element => element.textContent?.includes(messageText)).at(-1);
      const mention = message?.querySelector<HTMLElement>('.message-mention');
      const body = message?.querySelector<HTMLElement>('p');
      if (!message?.isConnected || !mention?.isConnected || !body?.isConnected) return false;
      const mentionStyle = getComputedStyle(mention);
      const bodyStyle = getComputedStyle(body);
      return {
        mention: {
          color: mentionStyle.getPropertyValue('color'),
          weight: mentionStyle.getPropertyValue('font-weight'),
          connected: mention.isConnected,
          className: mention.className,
        },
        body: {
          color: bodyStyle.getPropertyValue('color'),
          weight: bodyStyle.getPropertyValue('font-weight'),
        },
      };
    }, directMessageText);
    const {mention: directMentionStyle, body: directBodyStyle} = await directStyleHandle.jsonValue();
    expect(directMentionStyle.connected, JSON.stringify(directMentionStyle)).toBe(true);
    expect(directMentionStyle.className).toContain('message-mention');
    expect(directMentionStyle.color).not.toBe(directBodyStyle.color);
    const mentionWeight = directMentionStyle.weight === 'bold' ? 700 : Number.parseInt(directMentionStyle.weight, 10);
    const bodyWeight = directBodyStyle.weight === 'bold' ? 700 : Number.parseInt(directBodyStyle.weight, 10);
    expect(mentionWeight, JSON.stringify({directMentionStyle, directBodyStyle})).toBeGreaterThan(bodyWeight);
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(owner, theme);
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
        await owner.setViewportSize(viewport);
        const visibleMessage = owner.locator('.message-bubble').filter({hasText: 'hello from a selected mention'}).last();
        await visibleMessage.scrollIntoViewIfNeeded();
        const mentionContrast = await measureRenderedTextContrast(visibleMessage.locator('.message-mention'));
        expect(mentionContrast.ratio, `${theme}/${viewport.width} direct mention contrast: ${JSON.stringify(mentionContrast)}`).toBeGreaterThanOrEqual(4.5);
        const layout = await owner.evaluate(() => ({scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth}));
        expect(layout.scrollWidth, `${theme}/${viewport.width} direct mention viewport containment`).toBeLessThanOrEqual(layout.clientWidth + 1);
        await owner.screenshot({path: testInfo.outputPath(`mention-direct-message-${theme}-${viewport.width}.png`), fullPage: false});
      }
    }

    // Literal @text without selecting a suggestion remains ordinary text.
    await composer.fill('plain @not-a-member text');
    await owner.getByRole('button', {name: 'Send message'}).click();
    const plainDirect = owner.locator('.message-bubble').filter({hasText: 'plain @not-a-member text'}).last();
    await expect(plainDirect).toContainText('plain @not-a-member text');
    await expect(plainDirect.locator('.message-mention')).toHaveCount(0);
    await expect(bob.locator('.message-bubble').filter({hasText: 'plain @not-a-member text'}).last().locator('.message-mention')).toHaveCount(0);

    // Close the recipient page and wait for the sender's server-backed
    // presence state to become offline before sending the replay-only message.
    await bob.close();
    await expect(owner.locator('.chat-presence')).toHaveText('Offline', {timeout: 10_000});
    await owner.setViewportSize({width: 1440, height: 900});
    await composer.fill('@Bo');
    await expect(picker.getByRole('option')).toHaveText([users[1].name]);
    await composer.press('ArrowDown');
    await composer.press('Enter');
    await expect(composer).toHaveValue(`@${users[1].name} `);
    await composer.pressSequentially('offline mention replay');
    await owner.getByRole('button', {name: 'Send message'}).click();
    const offlineReplayMessage = owner.locator('.message-bubble').filter({hasText: 'offline mention replay'}).last();
    await expect(offlineReplayMessage.locator('.message-mention')).toHaveText(`@${users[1].name}`);
    bob = await contexts[1].newPage();
    bobReplayMentions = undefined;
    observeBobSocket(bob);
    // Keep the recipient conversation unselected so replay is observed before
    // history selection can advance the read cursor.
    await bob.addInitScript(() => localStorage.removeItem('zwei_selected_conversation'));
    await bob.goto(`${chatBase}/home`);
    await waitForLiveConnection(bob);
    const bobDirectRow = bob.locator('.person-option').filter({hasText: users[0].name});
    await expect(bobDirectRow.locator('.unread-count')).toBeVisible({timeout: 10_000});
    expect(Number(await bobDirectRow.locator('.unread-count').textContent())).toBeGreaterThan(0);
    await expect.poll(() => bobReplayMentions).toEqual([{user_id: bobID, start: 0, end: `@${users[1].name}`.length}]);
    await bobDirectRow.click();
    await expect(bob.locator('.message-bubble').filter({hasText: 'offline mention replay'}).last().locator('.message-mention')).toHaveText(`@${users[1].name}`);

    // In the group, candidates are exactly the other members; keyboard selection
    // and recipient-side rendering are checked again on the group protocol path.
    await reloadSession(owner);
    const ownerGroup = owner.locator('.person-option').filter({hasText: 'Mention acceptance group'});
    await expect(ownerGroup).toBeVisible({timeout: 10_000});
    await ownerGroup.click();
    for (const page of [bob, charlie]) {
      const group = page.locator('.person-option').filter({hasText: 'Mention acceptance group'});
      await group.click();
    }
    const groupComposer = owner.getByLabel('Message composer').getByRole('textbox', {name: 'Message'});
    const groupPicker = owner.getByRole('listbox', {name: 'Mention a chat member'});
    const selectedMentionChips = owner.locator('.composer-mentions span');
    await groupComposer.fill('@Bo');
    await expect(groupPicker.getByRole('option')).toHaveText([users[1].name]);
    await groupComposer.press('Enter');
    await expect(selectedMentionChips).toHaveText([users[1].name]);
    await groupComposer.pressSequentially('@Ch');
    await expect(groupPicker.getByRole('option')).toHaveText([users[2].name]);
    await groupComposer.press('Enter');
    await expect(groupComposer).toHaveValue(`@${users[1].name} @${users[2].name} `);
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(owner, theme);
      for (const viewport of [{width: 2560, height: 1440}, {width: 1440, height: 900}, {width: 1024, height: 900}, {width: 390, height: 844}]) {
        await owner.setViewportSize(viewport);
        await expect(selectedMentionChips, `${theme}/${viewport.width}px selected mention chips`).toHaveText([users[1].name, users[2].name]);
        const chipGeometry = await owner.evaluate(() => {
          const form = document.querySelector<HTMLElement>('.composer');
          const chips = form?.querySelector<HTMLElement>('.composer-mentions');
          const formBox = form?.getBoundingClientRect();
          const chipBox = chips?.getBoundingClientRect();
          return {
            form: formBox && {left: formBox.left, right: formBox.right, top: formBox.top, bottom: formBox.bottom},
            chips: chipBox && {left: chipBox.left, right: chipBox.right, top: chipBox.top, bottom: chipBox.bottom},
            documentWidth: document.documentElement.scrollWidth,
            viewportWidth: document.documentElement.clientWidth,
          };
        });
        expect(chipGeometry.chips?.left, `${theme}/${viewport.width}px mention chips stay inside the composer`).toBeGreaterThanOrEqual((chipGeometry.form?.left ?? 0) - 1);
        expect(chipGeometry.chips?.right, `${theme}/${viewport.width}px mention chips stay inside the composer`).toBeLessThanOrEqual((chipGeometry.form?.right ?? 0) + 1);
        expect(chipGeometry.documentWidth, `${theme}/${viewport.width}px multiple mentions cause no horizontal overflow`).toBeLessThanOrEqual(chipGeometry.viewportWidth + 1);
        await owner.screenshot({path: testInfo.outputPath(`mention-multiple-selected-${theme}-${viewport.width}.png`), fullPage: false});
      }
    }

    await owner.setViewportSize({width: 1440, height: 900});
    await setTheme(owner, 'dark');
    await groupComposer.pressSequentially('two-selected mentions verified');
    await owner.getByRole('button', {name: 'Send message'}).click();
    const multiMentionMessage = owner.locator('.message-bubble').filter({hasText: 'two-selected mentions verified'}).last();
    const expectedMentionText = [`@${users[1].name}`, `@${users[2].name}`];
    await expect(multiMentionMessage.locator('.message-mention')).toHaveText(expectedMentionText);
    await expect(bob.locator('.message-bubble').filter({hasText: 'two-selected mentions verified'}).last().locator('.message-mention')).toHaveText(expectedMentionText);
    await expect(charlie.locator('.message-bubble').filter({hasText: 'two-selected mentions verified'}).last().locator('.message-mention')).toHaveText(expectedMentionText);
    await expect(owner.locator('.chat-presence')).toHaveText(/^\d+ members? online$/);
    await expect(owner.locator('.send-status')).toHaveCount(0);

    await groupComposer.fill('@Bo');
    await groupComposer.press('Enter');
    await expect(groupComposer).toHaveValue(`@${users[1].name} `);
    await groupComposer.pressSequentially('@Bo');
    await expect(groupPicker.getByRole('option')).toHaveText([users[1].name]);
    await groupComposer.press('Enter');
    await expect(groupComposer).toHaveValue(`@${users[1].name} @${users[1].name} `);
    await expect(selectedMentionChips).toHaveText([users[1].name, users[1].name]);
    await groupComposer.pressSequentially('repeated group mention');
    await owner.getByRole('button', {name: 'Send message'}).click();
    const repeatedMentionMessage = owner.locator('.message-bubble').filter({hasText: 'repeated group mention'}).last();
    const expectedRepeatedMentions = [`@${users[1].name}`, `@${users[1].name}`];
    await expect(repeatedMentionMessage.locator('.message-mention')).toHaveText(expectedRepeatedMentions);
    await expect(bob.locator('.message-bubble').filter({hasText: 'repeated group mention'}).last().locator('.message-mention')).toHaveText(expectedRepeatedMentions);
    await expect(charlie.locator('.message-bubble').filter({hasText: 'repeated group mention'}).last().locator('.message-mention')).toHaveText(expectedRepeatedMentions);
    await expect(owner.locator('.send-status')).toHaveCount(0);
    await owner.screenshot({path: testInfo.outputPath('mention-same-member-twice.png'), fullPage: false});
    await owner.setViewportSize({width: 390, height: 844});
    await setTheme(owner, 'light');
    await expect(repeatedMentionMessage.locator('.message-mention')).toHaveText(expectedRepeatedMentions);
    const repeatedMentionLayout = await owner.evaluate(() => ({scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth}));
    expect(repeatedMentionLayout.scrollWidth, 'repeated mentions fit the mobile viewport').toBeLessThanOrEqual(repeatedMentionLayout.clientWidth + 1);
    await owner.screenshot({path: testInfo.outputPath('mention-same-member-twice-light-390.png'), fullPage: false});
    await owner.setViewportSize({width: 1440, height: 900});
    await setTheme(owner, 'dark');

    await groupComposer.fill('@');
    await expect(groupPicker.getByRole('option')).toHaveCount(2);
    await expect(groupPicker.getByRole('option').filter({hasText: users[1].name})).toBeVisible();
    await expect(groupPicker.getByRole('option').filter({hasText: users[2].name})).toBeVisible();
    await groupComposer.press('ArrowDown');
    await expect(groupPicker.getByRole('option').nth(1)).toHaveAttribute('aria-selected', 'true');
    await groupComposer.press('Escape');
    await owner.setViewportSize({width: 390, height: 844});
    await setTheme(owner, 'light');
    await groupComposer.fill('@Ch');
    await expect(groupPicker.getByRole('option')).toHaveText([users[2].name]);
    const groupPickerGeometry = await owner.evaluate(() => {
      const form = document.querySelector<HTMLElement>('.composer');
      const picker = form?.querySelector<HTMLElement>('.mention-picker');
      const rect = (element?: HTMLElement | null) => {
        const box = element?.getBoundingClientRect();
        return box && {left: box.left, right: box.right, top: box.top, bottom: box.bottom};
      };
       const panel = document.querySelector<HTMLElement>('.chat-panel');
       return {form: rect(form), panel: rect(panel), picker: rect(picker), documentWidth: document.documentElement.scrollWidth, viewportWidth: document.documentElement.clientWidth, pickerWidth: picker?.scrollWidth, pickerClientWidth: picker?.clientWidth};
    });
    expect(groupPickerGeometry.picker?.left).toBeGreaterThanOrEqual((groupPickerGeometry.form?.left ?? 0) - 1);
    expect(groupPickerGeometry.picker?.right).toBeLessThanOrEqual((groupPickerGeometry.form?.right ?? 0) + 1);
    expect(groupPickerGeometry.picker?.top).toBeGreaterThanOrEqual((groupPickerGeometry.panel?.top ?? 0) - 1);
    expect(groupPickerGeometry.picker?.bottom).toBeLessThanOrEqual((groupPickerGeometry.form?.top ?? 0) + 1);
    expect(groupPickerGeometry.pickerWidth).toBeLessThanOrEqual((groupPickerGeometry.pickerClientWidth ?? 0) + 1);
    expect(groupPickerGeometry.documentWidth).toBeLessThanOrEqual(groupPickerGeometry.viewportWidth + 1);
    await owner.screenshot({path: testInfo.outputPath('mention-group-picker-light-390.png'), fullPage: false});
    await setTheme(owner, 'dark');
    // The narrow keyboard shortcut does not click outside the picker.
    await expect(groupPicker).toBeVisible();
    await owner.locator('.chat-header h2').click();
    await expect(groupPicker).toBeHidden();
    await groupComposer.fill('@');
    await groupComposer.fill('@Ch');
    await expect(groupPicker).toBeVisible();
    const darkGroupPickerLayout = await owner.evaluate(() => ({scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth}));
    expect(darkGroupPickerLayout.scrollWidth).toBeLessThanOrEqual(darkGroupPickerLayout.clientWidth + 1);
    await owner.screenshot({path: testInfo.outputPath('mention-group-picker-dark-390.png'), fullPage: false});
    await groupComposer.press('ArrowDown');
    await groupComposer.press('Enter');
    await expect(groupComposer).toHaveValue(`@${users[2].name} `);

    await showAccount(charlie);
    await charlie.getByRole('button', {name: 'Alerts', exact: true}).click();
    const charlieNotificationMode = charlie.getByRole('radio', {name: /Notifications and sounds/});
    await charlieNotificationMode.click();
    await expect(charlieNotificationMode).toHaveAttribute('aria-checked', 'true');
    await charlie.getByRole('navigation', {name: 'Workspace'}).getByRole('button', {name: 'Chats'}).click();
    await expect(charlie.locator('.chat-presence')).toHaveText(/^\d+ members? online$/, {timeout: 10_000});
    await charlie.evaluate(() => Object.defineProperty(document, 'hasFocus', {configurable: true, value: () => false}));

    await groupComposer.pressSequentially('group mention delivery');
    await owner.getByRole('button', {name: 'Send message'}).click();
    await expect(owner.locator('.message-bubble').filter({hasText: 'group mention delivery'}).last().locator('.message-mention')).toHaveText(`@${users[2].name}`);
    const charlieMessage = charlie.locator('.message-bubble').filter({hasText: 'group mention delivery'}).last();
    await expect(charlieMessage.locator('.message-mention')).toHaveText(`@${users[2].name}`);
    expect(await charlie.evaluate(() => (window as Window & {__zweiNotificationRecords: BrowserNotificationRecord[]}).__zweiNotificationRecords)).toEqual([]);
    await expect.poll(async () => charlie.evaluate(() => (window as Window & {__zweiAudioState: {tones: number; unlocks: number}}).__zweiAudioState.tones)).toBeGreaterThan(0);
    const groupMentionStyle = await charlieMessage.locator('.message-mention').evaluate(element => {
      const style = getComputedStyle(element);
      const matchedRules: Array<{selector: string; color: string; fontWeight: string}> = [];
      const visitRules = (rules: CSSRuleList): void => {
        for (const rule of Array.from(rules)) {
          if (rule instanceof CSSStyleRule) {
            try {
              if (element.matches(rule.selectorText)) {
                matchedRules.push({selector: rule.selectorText, color: rule.style.color, fontWeight: rule.style.fontWeight});
              }
            } catch {
              // Ignore selectors that are not valid for Element.matches().
            }
          } else if ('cssRules' in rule) {
            visitRules((rule as CSSGroupingRule).cssRules);
          }
        }
      };
      for (const sheet of Array.from(document.styleSheets)) {
        try {
          visitRules(sheet.cssRules);
        } catch {
          // Cross-origin stylesheets do not expose their rules to CSSOM.
        }
      }
      return {color: style.color, weight: style.fontWeight, matchedRules};
    });
    const groupBodyStyle = await charlieMessage.locator('p').evaluate(element => {
      const style = getComputedStyle(element);
      return {color: style.color, weight: style.fontWeight};
    });
    console.info('Group mention computed styles:', JSON.stringify({groupMentionStyle, groupBodyStyle}));
    expect(groupMentionStyle.color).not.toBe(groupBodyStyle.color);
    const fontWeightValue = (weight: string): number => weight === 'bold' ? 700 : weight === 'normal' ? 400 : Number.parseInt(weight, 10);
    expect(fontWeightValue(groupMentionStyle.weight), JSON.stringify({groupMentionStyle, groupBodyStyle})).toBeGreaterThan(fontWeightValue(groupBodyStyle.weight));
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(charlie, theme);
      await charlieMessage.scrollIntoViewIfNeeded();
      await charlie.screenshot({path: testInfo.outputPath(`mention-group-message-${theme}.png`), fullPage: false});
    }
    const bobMessage = bob.locator('.message-bubble').filter({hasText: 'group mention delivery'}).last();
    await expect(bobMessage.locator('.message-mention')).toHaveText(`@${users[2].name}`);
    await expect(bobMessage).toContainText(`@${users[2].name} group mention delivery`);

    await bob.setViewportSize({width: 390, height: 844});
    await bob.getByRole('button', {name: 'Back to chats'}).click();
    await visitProfileRoute(bob);
    await expect(bob.getByRole('heading', {name: 'Profile'})).toBeVisible();
    await groupComposer.fill('@Bob');
    await expect(groupPicker.getByRole('option')).toHaveText([users[1].name]);
    await groupComposer.press('ArrowDown');
    await groupComposer.press('Enter');
    await expect(groupComposer).toHaveValue(`@${users[1].name} `);
    await groupComposer.pressSequentially('offline group mention replay');
    await owner.getByRole('button', {name: 'Send message'}).click();
    await bob.getByRole('link', {name: 'Back to chats'}).click();
    await waitForLiveConnection(bob);
    const bobGroupRow = bob.locator('.person-option').filter({hasText: 'Mention acceptance group'});
    await expect(bobGroupRow.locator('.unread-count')).toBeVisible({timeout: 10_000});
    expect(Number(await bobGroupRow.locator('.unread-count').textContent())).toBeGreaterThan(0);
    await bobGroupRow.click();
    await expect(bob.locator('.message-bubble').filter({hasText: 'offline group mention replay'}).last().locator('.message-mention')).toHaveText(`@${users[1].name}`);

    await owner.setViewportSize({width: 390, height: 844});
    await owner.getByRole('button', {name: 'Back to chats'}).click();
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(owner, theme);
      for (const viewport of [{width: 1440, height: 900}, {width: 390, height: 844}]) {
        await owner.setViewportSize(viewport);
        await expect(owner.locator('.composer textarea')).toBeDisabled();
        await expect(owner.getByRole('listbox', {name: 'Mention a chat member'})).toHaveCount(0);
        const emptyLayout = await owner.evaluate(() => ({scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth}));
        expect(emptyLayout.scrollWidth, `${theme}/${viewport.width} empty workspace containment`).toBeLessThanOrEqual(emptyLayout.clientWidth + 1);
        await owner.screenshot({path: testInfo.outputPath(`mention-empty-workspace-${theme}-${viewport.width}.png`), fullPage: false});
      }
    }
  } finally {
    await Promise.allSettled(contexts.map(context => context.close()));
  }
});
