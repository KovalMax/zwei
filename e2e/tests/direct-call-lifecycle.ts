import {expect, Page, TestInfo} from '@playwright/test';
import {writeFile} from 'node:fs/promises';

declare global {
  interface Window {
    registerFixtureTrackCleanup(track: MediaStreamTrack, dispose: () => void): void;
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
  await expect(page.getByText('Audio call connected.')).toBeVisible({timeout: 15_000});
  await expect.poll(() => page.evaluate(() => {
    const {tracks, peers, media} = window.callProbe;
    for (const element of document.querySelectorAll('audio,video')) {
      if (element instanceof HTMLMediaElement && element.srcObject instanceof MediaStream && element.srcObject.active) media.add(element);
    }
    return media.size > 0 && [...tracks].some(track => track.kind === 'audio' && track.readyState === 'live')
      && [...peers].some(peer => peer.connectionState === 'connected');
  }), {timeout: 10_000}).toBe(true);
}

async function observeTerminal(page: Page) {
  await expect(page.locator('app-call-terminal-notice')).toBeVisible();
  await expect(page.locator('app-call-terminal-notice')).toBeHidden({timeout: 10_000});
  return page.evaluate(async () => {
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const {tracks, peers, media} = window.callProbe;
    document.querySelectorAll<HTMLMediaElement>('audio,video').forEach(element => media.add(element));
    const result = {
      acquired: tracks.size, created: peers.size,
      live: [...tracks].filter(track => track.readyState !== 'ended').length,
      open: [...peers].filter(peer => peer.signalingState !== 'closed').length,
      attached: [...media].filter(element => element.srcObject !== null).length,
    };
    // Release even detached elements before collecting post-cycle measurements.
    tracks.clear();
    peers.clear();
    media.clear();
    return result;
  });
}

export async function profileDirectCalls(pages: Page[], info: TestInfo): Promise<void> {
  const sessions = await Promise.all(pages.map(page => page.context().newCDPSession(page)));
  const samples = [];
  try {
    await Promise.all(pages.map(page => page.evaluate(installProbe)));
    for (let cycle = 1; cycle <= 10; cycle++) {
      await pages[0].getByRole('button', {name: 'Start audio call'}).click();
      await pages[1].getByRole('button', {name: 'Accept', exact: true}).click();
      await Promise.all(pages.map(observeActive));
      await pages[cycle % 2].getByRole('button', {name: 'End call', exact: true}).click();
      const resources = await Promise.all(pages.map(observeTerminal));
      const row = await Promise.all(sessions.map(async (session, index) => {
        await session.send('HeapProfiler.collectGarbage');
        const {documents, nodes, jsEventListeners} = await session.send('Memory.getDOMCounters');
        const {usedSize} = await session.send('Runtime.getHeapUsage');
        return {...resources[index], documents, nodes, listeners: jsEventListeners, heapBytes: usedSize};
      }));
      samples.push(row);
      for (const sample of row) {
        expect(sample.acquired).toBeGreaterThan(0);
        expect(sample.created).toBeGreaterThan(0);
        expect(sample).toMatchObject({live: 0, open: 0, attached: 0});
      }
    }
  } finally {
    await Promise.all(sessions.map(session => session.detach()));
    // Trend evidence, not an absolute budget: caches and timeline entries can grow.
    await writeFile(info.outputPath('lifecycle.json'), JSON.stringify(samples, null, 2));
  }
}
