import {CDPSession, expect, Page, TestInfo} from '@playwright/test';
import {writeFile} from 'node:fs/promises';

declare global {
  interface Window {
    registerFixtureTrackCleanup(track: MediaStreamTrack, dispose: () => void): void;
    releasedMedia: {cycle: number; ref: WeakRef<HTMLMediaElement>}[];
    collectionControl: WeakRef<HTMLVideoElement>;
    callProbe: {tracks: Set<MediaStreamTrack>; peers: Set<RTCPeerConnection>; media: Set<HTMLMediaElement>};
  }
}

export function installTrackCleanup(): void {
  // Avoid the `on…` prefix: Zone patches window event properties after init scripts.
  window.registerFixtureTrackCleanup = (track, dispose) => {
    // Explicit stop() does not dispatch ended.
    const stop = track.stop.bind(track);
    const finish = () => {
      track.removeEventListener('ended', finish);
      Reflect.deleteProperty(track, 'stop');
      dispose();
    };
    track.addEventListener('ended', finish);
    track.stop = () => {
      stop();
      finish();
    };
  };
}

function installProbe(): void {
  window.releasedMedia = [];
  const {tracks, peers} = window.callProbe = {
    tracks: new Set<MediaStreamTrack>(), peers: new Set<RTCPeerConnection>(), media: new Set<HTMLMediaElement>(),
  };
  const devices = navigator.mediaDevices;
  const capture = devices.getUserMedia.bind(devices);
  devices.getUserMedia = async constraints => {
    const stream = await capture(constraints);
    stream.getTracks().forEach(track => tracks.add(track));
    return stream;
  };
  const clone = MediaStreamTrack.prototype.clone;
  MediaStreamTrack.prototype.clone = function() {
    const copy = clone.call(this);
    if (tracks.has(this)) tracks.add(copy);
    return copy;
  };
  window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, {
    construct(target, args, type) {
      const peer = Reflect.construct(target, args, type) as RTCPeerConnection;
      peers.add(peer);
      return peer;
    },
  });
}

async function observeActive(page: Page): Promise<void> {
  await expect(page.getByText(/^(Audio call|Call) connected\.$/)).toBeVisible({timeout: 15_000});
  await expect.poll(() => page.evaluate(() => {
    const {tracks, peers, media} = window.callProbe;
    for (const element of document.querySelectorAll('audio,video')) {
      if (element instanceof HTMLMediaElement && element.srcObject instanceof MediaStream && element.srcObject.active) media.add(element);
    }
    return media.size > 0 && [...tracks].some(track => track.kind === 'audio' && track.readyState === 'live')
      && [...peers].some(peer => peer.connectionState === 'connected');
  }), {timeout: 10_000}).toBe(true);
}

async function observeTerminal(page: Page, cycle: number) {
  await expect(page.locator('app-call-terminal-notice')).toBeVisible();
  await expect(page.locator('app-call-terminal-notice')).toBeHidden({timeout: 10_000});
  return page.evaluate(async cohort => {
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const {tracks, peers, media} = window.callProbe;
    document.querySelectorAll<HTMLMediaElement>('audio,video').forEach(element => media.add(element));
    const result = {
      acquired: tracks.size, created: peers.size,
      live: [...tracks].filter(track => track.readyState !== 'ended').length,
      open: [...peers].filter(peer => peer.signalingState !== 'closed').length,
      attached: [...media].filter(element => element.srcObject !== null).length,
    };
    // Keep removed nodes observable until the teardown assertion, never through GC.
    // An unmounted control takes the same path and must disappear at every sample.
    const control = document.createElement('video');
    media.add(control);
    window.collectionControl = new WeakRef(control);
    media.forEach(element => window.releasedMedia.push({cycle: cohort, ref: new WeakRef(element)}));
    tracks.clear();
    peers.clear();
    media.clear();
    return result;
  }, cycle);
}

interface ExtendedProfile {
  expectCameraFrame(page: Page, name: string): Promise<void>;
  switchAccount(index: number): Promise<void>;
}

async function settled(session: CDPSession, page: Page, cycle: number) {
  // WeakRef targets stay alive until the end of the current JS job.
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  await session.send('HeapProfiler.collectGarbage');
  const {documents, nodes, jsEventListeners} = await session.send('Memory.getDOMCounters');
  const {usedSize} = await session.send('Runtime.getHeapUsage');
  const media = await page.evaluate(current => {
    const {tracks, peers, media} = window.callProbe;
    // Deduplicate by identity, preserving the first observation of each survivor.
    const remaining = new Map<HTMLMediaElement, number>();
    for (const {ref, cycle} of window.releasedMedia) {
      const element = ref.deref();
      if (element && !remaining.has(element)) remaining.set(element, cycle);
    }
    window.releasedMedia = [...remaining].map(([element, cycle]) => ({cycle, ref: new WeakRef(element)}));
    const detachedCohorts = [...remaining].filter(([element]) => !element.isConnected).map(([, cycle]) => cycle);
    return {
      probeReferences: tracks.size + peers.size + media.size,
      controlCollected: !window.collectionControl.deref(),
      detachedMedia: detachedCohorts.length,
      detachedCohorts,
      oldestDetachedAge: current - Math.min(current, ...detachedCohorts),
      survivingElements: remaining.size,
      retainedSources: [...remaining.keys()].filter(element => element.srcObject !== null).length,
    };
  }, cycle);
  expect(media).toMatchObject({probeReferences: 0, controlCollected: true});
  return {...media, documents, nodes, listeners: jsEventListeners, heapBytes: usedSize};
}

export async function profileDirectCalls(pages: Page[], info: TestInfo, extended?: ExtendedProfile): Promise<void> {
  const sessions = await Promise.all(pages.map(page => page.context().newCDPSession(page)));
  const samples = [];
  const switches = [];
  try {
    await Promise.all(pages.map(page => page.evaluate(installProbe)));
    for (let cycle = 1; cycle <= (extended ? 32 : 10); cycle++) {
      const video = !!extended && cycle % 2 === 0;
      await pages[0].getByRole('button', {name: video ? 'Start video call' : 'Start audio call'}).click();
      await pages[1].getByRole('button', {name: 'Accept', exact: true}).click();
      await Promise.all(pages.map(observeActive));
      if (extended) {
        const [caller, recipient] = pages;
        if (video) {
          await extended.expectCameraFrame(caller, 'Bob');
          await extended.expectCameraFrame(recipient, 'Alice');
          await caller.locator('app-call-camera-tiles video').evaluateAll(elements => {
            for (const element of elements) {
              if (element instanceof HTMLVideoElement && element.srcObject) window.callProbe.media.add(element);
            }
          });
        }
        await caller.getByRole('button', {name: 'Minimize call', exact: true}).click();
        if (video) {
          await expect(caller.locator('app-call-camera-tiles video')).toHaveCount(0);
          const minimized = await caller.evaluate(() => {
            const {media, tracks} = window.callProbe;
            const removed = [...media].filter(element => element instanceof HTMLVideoElement && !element.isConnected);
            return {
              removed: removed.length,
              attached: removed.filter(element => element.srcObject !== null).length,
              capturing: [...tracks].some(track => track.kind === 'video' && track.readyState === 'live'),
            };
          });
          expect(minimized.removed).toBeGreaterThan(0);
          expect(minimized).toMatchObject({attached: 0, capturing: true});
          await extended.expectCameraFrame(recipient, 'Alice');
        }
        await caller.getByRole('button', {name: /Return to call with Bob/}).click();
        await expect(caller.getByRole('button', {name: 'Minimize call', exact: true})).toBeVisible();
        if (video) {
          await extended.expectCameraFrame(caller, 'Bob');
          await Promise.all(pages.map(observeActive));
          await recipient.getByRole('button', {name: 'Turn camera off'}).click();
          await expect(caller.locator('video[aria-label="Bob camera"]')).toHaveCount(0);
          await recipient.getByRole('button', {name: 'Turn camera on'}).click();
          await extended.expectCameraFrame(caller, 'Bob');
          await Promise.all(pages.map(observeActive));
        }
      }
      await pages[cycle % 2].getByRole('button', {name: 'End call', exact: true}).click();
      const resources = await Promise.all(pages.map(page => observeTerminal(page, cycle)));
      const row = await Promise.all(sessions.map(async (session, index) => {
        return {...resources[index], ...await settled(session, pages[index], cycle)};
      }));
      samples.push(row);
      for (const sample of row) {
        expect(sample.acquired).toBeGreaterThan(0);
        expect(sample.created).toBeGreaterThan(0);
        expect(sample).toMatchObject({live: 0, open: 0});
        // Keep collecting the complete trend even when an element retains a stopped stream.
        expect.soft(sample).toMatchObject({attached: 0, retainedSources: 0});
      }
    }
    if (extended) {
      for (let index = 1; index <= 8; index++) {
        await extended.switchAccount(index);
        const sample = await settled(sessions[0], pages[0], samples.length);
        switches.push(sample);
        expect.soft(sample).toMatchObject({retainedSources: 0, survivingElements: 0});
      }
    }
  } finally {
    await Promise.all(sessions.map(session => session.detach()));
    // Trend evidence, not an absolute budget: caches and timeline entries can grow.
    await writeFile(info.outputPath('lifecycle.json'), JSON.stringify(samples, null, 2));
    if (extended) await writeFile(info.outputPath('switches.json'), JSON.stringify(switches, null, 2));
  }
}
