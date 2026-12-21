import {randomBytes} from 'node:crypto';
import {createSocket, type Socket} from 'node:dgram';
import {expect, Page, test} from '@playwright/test';
import {fixtureToken, registerFixtureAccount} from '../tests/session-helpers';

const password = 'Password123!';
const base = 'https://chat.localhost';
const admin = 'https://kyc.localhost';

// Test output contains only status, counters, expiry timestamps and booleans.
// Never expose credentials, SDP, candidate addresses/IDs, or WebSocket URLs.
async function installRelayObserver(page: Page, coordinateOffers: boolean, transport: 'udp' | 'tcp'): Promise<void> {
  await page.addInitScript(({coordinate, transport: relayTransport}: {coordinate: boolean; transport: 'udp' | 'tcp'}) => {
    type SourceSnapshot = {duration: number; reports: number; sent: number; sameSender: boolean; sameTrack: boolean; sameTransceiver: boolean};
    type Peer = {connection: RTCPeerConnection; initialServers: RTCIceServer[]; initialExpiry: number; configured: boolean; restarted: boolean; beforeLocal: string; beforeRemote: string; events: string[]; sourceSteps: {step: string; snapshot: SourceSnapshot}[]; rollbackBefore?: SourceSnapshot; rollbackAfter?: SourceSnapshot; senderBefore?: RTCRtpSender; trackBefore?: MediaStreamTrack | null; transceiverBefore?: RTCRtpTransceiver};
    type Room = {conversation_id?: string; room_id?: string; generation?: number};
    type Gate = {enabled: boolean; ready: boolean; committed: boolean; released: boolean; timedOut: boolean; failed: boolean; offers: number; forceInitialRetry: boolean; droppedInitialOffer: boolean; retriedInitialOffer: boolean; frames: {socket: WebSocket; data: string}[]; bytes: number; timer?: number};
    type Observer = {peers: Peer[]; nativePeer: typeof RTCPeerConnection; pending: WeakMap<WebSocket, Map<string, Room>>; responseServers?: RTCIceServer[]; refreshedExpiry: number; refreshedAt: number; correlated: boolean; iceErrors: number[]; lastRtpIDs: string; rtpIDChanges: number; gate: Gate; drain: () => void};
    const NativePeer = window.RTCPeerConnection;
    const gate: Gate = {enabled: coordinate, ready: false, committed: false, released: false, timedOut: false, failed: false, offers: 0, forceInitialRetry: false, droppedInitialOffer: false, retriedInitialOffer: false, frames: [], bytes: 0};
    const observer: Observer = {peers: [], nativePeer: NativePeer, pending: new WeakMap(), refreshedExpiry: 0, refreshedAt: 0, correlated: false, iceErrors: [], lastRtpIDs: '', rtpIDChanges: 0, gate, drain: () => {}};
    Object.defineProperty(window, '__relayObserver', {value: observer});
    const serversForTransport = (servers: RTCIceServer[] | undefined): RTCIceServer[] =>
      (servers ?? []).flatMap(server => {
        const urls = typeof server.urls === 'string' ? [server.urls] : server.urls ?? [];
        const selected = urls.filter(url => url.includes(`?transport=${relayTransport}`));
        return selected.length ? [{...server, urls: selected}] : [];
      });
    const NativeSocket = window.WebSocket;
    const send = NativeSocket.prototype.send;
    NativeSocket.prototype.send = function(data): void {
      if (typeof data === 'string') {
        let message: {type?: string; request_id?: string; payload?: Room & {signal?: {type?: string}}} | undefined;
        try { message = JSON.parse(data) as typeof message; } catch { /* Forward non-JSON frames unchanged. */ }
        if (message) {
          if (message.type === 'group.call.credentials' && message.request_id && message.payload?.room_id && message.payload.conversation_id && message.payload.generation) {
            let pending = observer.pending.get(this);
            if (!pending) { pending = new Map(); observer.pending.set(this, pending); }
            if (pending.size >= 8) pending.clear();
            pending.set(message.request_id, {room_id: message.payload.room_id, conversation_id: message.payload.conversation_id, generation: message.payload.generation});
          }
          const peer = observer.peers.length === 1 ? observer.peers[0] : undefined;
          if (gate.forceInitialRetry && peer?.configured && peer.restarted && message.type === 'group.call.signal' && message.payload?.signal?.type === 'offer') {
            if (!gate.droppedInitialOffer) { gate.droppedInitialOffer = true; return; }
            gate.retriedInitialOffer = true;
          }
          if (gate.enabled && !gate.released && message.type === 'group.call.signal' && peer?.configured && peer.restarted) {
            if (gate.timedOut || gate.failed) return;
            if (gate.frames.length >= 256 || gate.bytes + data.length > 512_000) {
              gate.failed = true;
              gate.frames.length = 0;
              return;
            }
            gate.frames.push({socket: this, data});
            gate.bytes += data.length;
            if (message.payload?.signal?.type === 'offer') {
              gate.offers++;
              if (!gate.ready) {
                gate.ready = true;
                gate.timer = window.setTimeout(() => { gate.timedOut = true; gate.frames.length = 0; }, 6_000);
              }
            }
            return;
          }
        }
      }
      send.call(this, data);
    };
    observer.drain = () => {
      if (!gate.committed || gate.timedOut || gate.failed) { gate.failed = true; gate.frames.length = 0; return; }
      window.clearTimeout(gate.timer);
      try {
        for (const frame of gate.frames) send.call(frame.socket, frame.data);
        gate.released = true;
      } catch { gate.failed = true; }
      finally { gate.frames.length = 0; gate.bytes = 0; }
    };
    window.WebSocket = new Proxy(NativeSocket, {
      construct(target, args, newTarget) {
        const socket = Reflect.construct(target, args, newTarget) as WebSocket;
        socket.addEventListener('message', event => {
          if (typeof event.data !== 'string') return;
          try {
            const message = JSON.parse(event.data) as {type?: string; request_id?: string; payload?: Room & {ice_expires_at?: string; ice_servers?: RTCIceServer[]}};
            const expiry = Date.parse(message.payload?.ice_expires_at ?? '');
            const responseServers = serversForTransport(message.payload?.ice_servers);
            const pending = observer.pending.get(socket);
            const request = message.request_id ? pending?.get(message.request_id) : undefined;
            if (message.type === 'group.call.credentials' && request && message.request_id && message.payload
              && request.room_id === message.payload.room_id && request.conversation_id === message.payload.conversation_id && request.generation === message.payload.generation
              && !observer.correlated && Number.isFinite(expiry) && responseServers.length
              && Number(message.payload.ice_servers[0].username?.split(':')[0]) * 1000 === expiry) {
              pending?.delete(message.request_id);
              observer.correlated = true;
              observer.responseServers = responseServers;
              observer.refreshedExpiry = expiry;
              observer.refreshedAt = Date.now();
            }
          } catch { /* Never retain or report the frame. */ }
        });
        return socket;
      },
    });
    const identity = (servers: RTCIceServer[] | undefined): string => JSON.stringify((servers ?? []).map(server => ({
      urls: typeof server.urls === 'string' ? [server.urls] : server.urls,
      username: server.username, credential: server.credential,
    })));
    const selected = (connection: RTCPeerConnection): RTCIceCandidatePair | null =>
      connection.getSenders().find(sender => sender.track?.kind === 'audio')?.transport?.iceTransport.getSelectedCandidatePair() ?? null;
    window.RTCPeerConnection = new Proxy(NativePeer, {
      construct(target, args, newTarget) {
        const configuration = (args[0] ?? {}) as RTCConfiguration;
        const selectedServers = serversForTransport(configuration.iceServers);
        const connection = Reflect.construct(target, [{...configuration, iceServers: selectedServers, iceTransportPolicy: 'relay'}], newTarget) as RTCPeerConnection;
        const initialServers = structuredClone(selectedServers);
        const initialExpiry = Number(initialServers[0]?.username?.split(':')[0]) * 1000;
        const peer: Peer = {connection, initialServers, initialExpiry, configured: false, restarted: false, beforeLocal: '', beforeRemote: '', events: [], sourceSteps: []};
        const record = (operation: string): void => { if (observer.refreshedAt && peer.events.length < 32) peer.events.push(`${operation}/${connection.signalingState}`); };
        const sourceSnapshot = async (): Promise<SourceSnapshot> => {
          const senders = connection.getSenders();
          const sender = senders.find(item => item.track?.kind === 'audio');
          const result = {duration: 0, reports: 0, sent: 0, sameSender: !!peer.senderBefore && senders.includes(peer.senderBefore), sameTrack: !!peer.trackBefore && sender?.track === peer.trackBefore, sameTransceiver: !!peer.transceiverBefore && connection.getTransceivers().includes(peer.transceiverBefore)};
          (await connection.getStats()).forEach(report => {
            if (report.type === 'media-source' && report.kind === 'audio') { result.reports++; result.duration += report.totalSamplesDuration ?? 0; }
            if (report.type === 'outbound-rtp' && report.kind === 'audio') result.sent += report.packetsSent ?? 0;
          });
          return result;
        };
        const localDescription = connection.setLocalDescription.bind(connection);
        connection.setLocalDescription = async description => {
          record(`local-${description?.type ?? 'auto'}`);
          if ((coordinate || gate.forceInitialRetry) && description?.type === 'rollback') {
            peer.senderBefore = connection.getSenders().find(item => item.track?.kind === 'audio');
            peer.trackBefore = peer.senderBefore?.track;
            peer.transceiverBefore = connection.getTransceivers().find(item => item.sender === peer.senderBefore);
            peer.rollbackBefore = await sourceSnapshot();
          }
          await localDescription(description);
          if ((coordinate || gate.forceInitialRetry) && description?.type === 'rollback') peer.rollbackAfter = await sourceSnapshot();
          else if ((coordinate || gate.forceInitialRetry) && peer.rollbackBefore && peer.sourceSteps.length < 8) peer.sourceSteps.push({step: `local-${description?.type ?? 'auto'}`, snapshot: await sourceSnapshot()});
        };
        const remoteDescription = connection.setRemoteDescription.bind(connection);
        connection.setRemoteDescription = async description => {
          record(`remote-${description.type}`);
          await remoteDescription(description);
          if ((coordinate || gate.forceInitialRetry) && peer.rollbackBefore && peer.sourceSteps.length < 8) peer.sourceSteps.push({step: `remote-${description.type}`, snapshot: await sourceSnapshot()});
        };
        const configure = connection.setConfiguration.bind(connection);
        connection.setConfiguration = next => {
          const selectedServers = serversForTransport(next?.iceServers);
          const matched = observer.correlated && !!observer.responseServers && identity(selectedServers) === identity(observer.responseServers);
          // This synchronous native snapshot is taken immediately before applying
          // the matched response to this exact peer, not from a polling cache.
          const pair = matched && !peer.configured ? selected(connection) : null;
          configure({...next, iceServers: selectedServers, iceTransportPolicy: 'relay'});
          if (pair?.local?.type === 'relay' && pair.remote?.type === 'relay' && pair.local.candidate && pair.remote.candidate) {
            record('configuration');
            peer.beforeLocal = pair.local.candidate;
            peer.beforeRemote = pair.remote.candidate;
            peer.configured = true;
          }
        };
        const restart = connection.restartIce.bind(connection);
        connection.restartIce = () => { restart(); if (peer.configured && identity(connection.getConfiguration().iceServers) === identity(observer.responseServers)) { peer.restarted = true; record('restart'); } };
        connection.addEventListener('icecandidateerror', event => { if (!observer.iceErrors.includes(event.errorCode)) observer.iceErrors.push(event.errorCode); });
        observer.peers.push(peer);
        return connection;
      },
    });
  }, {coordinate: coordinateOffers, transport});
}

function turnErrorCode(response: Buffer): number | undefined {
  if (response.length < 20 || response.readUInt16BE(0) !== 0x0113) return undefined;
  for (let offset = 20; offset + 4 <= response.length;) {
    const type = response.readUInt16BE(offset);
    const length = response.readUInt16BE(offset + 2);
    const valueOffset = offset + 4;
    if (valueOffset + length > response.length) return undefined;
    if (type === 0x0009 && length >= 4) {
      const code = response[valueOffset + 2];
      return (code & 0x07) * 100 + response[valueOffset + 3];
    }
    offset = valueOffset + Math.ceil(length / 4) * 4;
  }
  return undefined;
}

async function coturnUdpResponses(messageType: number, count: number, waitMs: number): Promise<{count: number; errorCodes: number[]; sendDurationMs: number}> {
  const socket: Socket = createSocket('udp4');
  return new Promise((resolve, reject) => {
    const responses: Buffer[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sent = 0;
    let settled = false;
    const startedAt = Date.now();
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      socket.close();
      reject(error);
    };
    const finishWhenSent = (): void => {
      if (sent !== count || timer) return;
      const sendDurationMs = Date.now() - startedAt;
      timer = setTimeout(() => {
        settled = true;
        socket.close(() => resolve({
          count: responses.length,
          errorCodes: responses.map(turnErrorCode).filter((code): code is number => code !== undefined),
          sendDurationMs,
        }));
      }, waitMs);
    };
    socket.on('error', fail);
    socket.on('message', response => responses.push(response));
    socket.bind(0, () => {
      for (let index = 0; index < count; index++) {
        const request = Buffer.alloc(20);
        request.writeUInt16BE(messageType, 0);
        request.writeUInt32BE(0x2112a442, 4);
        randomBytes(12).copy(request, 8);
        socket.send(request, 3478, 'turn.chat.localhost', error => {
          if (error) fail(error);
          else {
            sent++;
            finishWhenSent();
          }
        });
      }
    });
  });
}

async function createAccount(page: Page, email: string, name: string): Promise<void> {
  const token = await fixtureToken(admin, 'e2e-admin@example.test', password, 'TURN test');
  let code: string;
  try {
    const invitation = await page.context().request.post(`${admin}/api/admin/invitations`, {
      headers: {Authorization: `${token.token_type} ${token.access_token}`}, data: {email},
    });
    if (invitation.status() !== 201) throw new Error();
    const payload = await invitation.json() as {code: unknown};
    if (typeof payload.code !== 'string' || !payload.code) throw new Error();
    code = payload.code;
  } catch {
    throw new Error('TURN fixture invitation failed');
  }
  await registerFixtureAccount(base, email, password, `Relay ${name}`, code);
  await page.goto('/login');
  await page.getByRole('button', {name: 'Use password'}).click();
  await page.locator('[formControlName="email"]').fill(email);
  await page.locator('[formControlName="password"]').fill(password);
  await page.getByRole('button', {name: 'Sign in'}).click();
  await page.waitForURL(/\/home$/);
  await expect.poll(() => page.locator('.chat-presence').textContent(), {timeout: 15_000}).toBe('Live connection');
}

test('fixture authentication failures report only HTTP status', async () => {
  const email = `unused-${crypto.randomUUID()}@example.test`;
  for (const issue of [
    () => fixtureToken(admin, email, password, 'Negative fixture'),
    () => registerFixtureAccount(base, email, password, 'Negative fixture', randomBytes(32).toString('hex')),
  ]) {
    let sanitized = false;
    try {
      await issue();
    } catch (error) {
      sanitized = error instanceof Error && /^Fixture authentication failed: HTTP 4\d\d$/.test(error.message);
    }
    // Never pass the error, response body, or request fields to the reporter.
    expect(sanitized).toBe(true);
  }
});

type SourceSnapshot = {duration: number; reports: number; sent: number; sameSender: boolean; sameTrack: boolean; sameTransceiver: boolean};
type Sample = {relay: boolean; sent: number; received: number; sentBytes: number; receivedBytes: number; pairSentBytes: number; pairReceivedBytes: number; sourceDuration: number; sourceReports: number; lost: number; outboundReports: number; inboundReports: number; newLocal: boolean; newPair: boolean; correlated: boolean; configured: boolean; restarted: boolean; currentMatches: boolean; configuredTurnTransports: string[]; rtpIDChanges: number; initialExpiry: number; refreshedExpiry: number; refreshedAt: number; now: number; states: string[]; iceErrors: number[]; relayCandidates: number; tracks: string[]; transceivers: string[]; events: string[]; sourceSteps: {step: string; snapshot: SourceSnapshot}[]; rollbackBefore?: SourceSnapshot; rollbackAfter?: SourceSnapshot};
function safeDiagnostics({initialExpiry, refreshedExpiry, refreshedAt, now, ...state}: Sample) {
  return {...state, elapsedAfterExpiry: initialExpiry ? now - initialExpiry : undefined, renewalLead: refreshedAt && initialExpiry ? initialExpiry - refreshedAt : undefined, refreshedRemaining: refreshedExpiry ? refreshedExpiry - now : undefined};
}
async function sample(page: Page): Promise<Sample> {
  return page.evaluate(async () => {
    type Snapshot = {duration: number; reports: number; sent: number; sameSender: boolean; sameTrack: boolean; sameTransceiver: boolean};
    type Peer = {connection: RTCPeerConnection; initialExpiry: number; configured: boolean; restarted: boolean; beforeLocal: string; beforeRemote: string; events: string[]; sourceSteps: {step: string; snapshot: Snapshot}[]; rollbackBefore?: Snapshot; rollbackAfter?: Snapshot};
    type Observer = {peers: Peer[]; correlated: boolean; refreshedExpiry: number; refreshedAt: number; iceErrors: number[]; lastRtpIDs: string; rtpIDChanges: number; responseServers?: RTCIceServer[]};
    const o = (window as unknown as {__relayObserver: Observer}).__relayObserver;
    const peer = o.peers.length === 1 ? o.peers[0] : undefined;
    const reportingConnection = peer?.connection;
    let relay = false, sent = 0, received = 0, sentBytes = 0, receivedBytes = 0, pairSentBytes = 0, pairReceivedBytes = 0, sourceDuration = 0, sourceReports = 0, lost = 0, relayCandidates = 0, newLocal = false, newPair = false, rtpIDsChanged = false;
    const outboundIDs: string[] = [], inboundIDs: string[] = [];
    if (reportingConnection) {
      const stats = await reportingConnection.getStats();
      let pair: RTCStats | undefined;
      stats.forEach(report => { if (report.type === 'transport' && report.selectedCandidatePairId) pair = stats.get(report.selectedCandidatePairId); });
      if (pair) {
        const selected = pair as RTCStats & {localCandidateId: string; remoteCandidateId: string};
        const local = stats.get(selected.localCandidateId), remote = stats.get(selected.remoteCandidateId);
        relay = local?.candidateType === 'relay' && remote?.candidateType === 'relay';
        pairSentBytes = (pair as RTCStats & {bytesSent?: number}).bytesSent ?? 0;
        pairReceivedBytes = (pair as RTCStats & {bytesReceived?: number}).bytesReceived ?? 0;
      }
      const currentPair = reportingConnection.getSenders().find(sender => sender.track?.kind === 'audio')?.transport?.iceTransport.getSelectedCandidatePair();
      newLocal = !!peer?.beforeLocal && !!currentPair?.local?.candidate && peer.beforeLocal !== currentPair.local.candidate;
      newPair = newLocal || (!!peer?.beforeRemote && !!currentPair?.remote?.candidate && peer.beforeRemote !== currentPair.remote.candidate);
      stats.forEach(report => {
        if (report.type === 'local-candidate' && report.candidateType === 'relay') relayCandidates++;
        if (report.type === 'media-source' && report.kind === 'audio') { sourceReports++; sourceDuration += report.totalSamplesDuration ?? 0; }
        if (report.type === 'outbound-rtp' && report.kind === 'audio') { outboundIDs.push(report.id); sent += report.packetsSent ?? 0; sentBytes += report.bytesSent ?? 0; }
        if (report.type === 'inbound-rtp' && report.kind === 'audio') { inboundIDs.push(report.id); received += report.packetsReceived ?? 0; receivedBytes += report.bytesReceived ?? 0; lost += report.packetsLost ?? 0; }
      });
      const currentIDs = outboundIDs.length && inboundIDs.length ? `${outboundIDs.sort().join('|')}~${inboundIDs.sort().join('|')}` : '';
      rtpIDsChanged = !!o.lastRtpIDs && !!currentIDs && o.lastRtpIDs !== currentIDs;
      if (rtpIDsChanged) o.rtpIDChanges++;
      if (currentIDs) o.lastRtpIDs = currentIDs;
    }
    const identity = (servers: RTCIceServer[] | undefined): string => JSON.stringify((servers ?? []).map(server => ({urls: typeof server.urls === 'string' ? [server.urls] : server.urls, username: server.username, credential: server.credential})));
    const currentMatches = !!o.responseServers && identity(reportingConnection?.getConfiguration().iceServers) === identity(o.responseServers);
    const configuredTurnTransports = (reportingConnection?.getConfiguration().iceServers ?? []).flatMap(server => {
      const urls = typeof server.urls === 'string' ? [server.urls] : server.urls ?? [];
      return urls.flatMap(url => /[?&]transport=(udp|tcp)(?:&|$)/.exec(url)?.[1] ?? []);
    });
    return {relay, sent, received, sentBytes, receivedBytes, pairSentBytes, pairReceivedBytes, sourceDuration, sourceReports, lost, outboundReports: outboundIDs.length, inboundReports: inboundIDs.length, newLocal, newPair, correlated: o.correlated, configured: !!peer?.configured, restarted: !!peer?.restarted, currentMatches, configuredTurnTransports, rtpIDChanges: o.rtpIDChanges, initialExpiry: peer?.initialExpiry ?? 0, refreshedExpiry: o.refreshedExpiry, refreshedAt: o.refreshedAt, now: Date.now(), states: o.peers.map(({connection: c}) => `${c.connectionState}/${c.iceConnectionState}/${c.iceGatheringState}/${c.signalingState}/local:${c.localDescription?.type ?? 'none'}/remote:${c.remoteDescription?.type ?? 'none'}/servers:${c.getConfiguration().iceServers?.length ?? 0}`), tracks: [...(reportingConnection?.getSenders().map(s => `send/${s.track?.kind ?? 'none'}/${s.track?.readyState ?? 'none'}/${s.track?.enabled ?? false}`) ?? []), ...(reportingConnection?.getReceivers().map(r => `receive/${r.track.kind}/${r.track.readyState}/${r.track.muted}`) ?? [])], transceivers: reportingConnection?.getTransceivers().map(t => `${t.direction}/${t.currentDirection ?? 'none'}/${t.sender.track?.kind ?? 'none'}/${t.sender.getParameters().encodings.map(e => e.active).join(',')}`) ?? [], events: peer?.events ?? [], sourceSteps: peer?.sourceSteps ?? [], rollbackBefore: peer?.rollbackBefore, rollbackAfter: peer?.rollbackAfter, iceErrors: o.iceErrors, relayCandidates};
  });
}

// The probe never sends SDP, candidates or credentials to Playwright. A fresh
// native connection must allocate through coturn after the actual old expiry.
async function freshAllocation(page: Page, useOriginal: boolean): Promise<boolean> {
  return page.evaluate(async original => {
    type Peer = {connection: RTCPeerConnection; initialServers: RTCIceServer[]; initialExpiry: number; configured: boolean; restarted: boolean};
    type Observer = {peers: Peer[]; nativePeer: typeof RTCPeerConnection; responseServers?: RTCIceServer[]};
    const o = (window as unknown as {__relayObserver: Observer}).__relayObserver;
    const peer = o.peers.length === 1 ? o.peers[0] : undefined;
    if (!peer || Date.now() <= peer.initialExpiry || !peer.configured || !peer.restarted) return false;
    const servers = original ? peer.initialServers : peer.connection.getConfiguration().iceServers;
    const identity = (items: RTCIceServer[] | undefined): string => JSON.stringify((items ?? []).map(server => ({urls: typeof server.urls === 'string' ? [server.urls] : server.urls, username: server.username, credential: server.credential})));
    if (!original && (!o.responseServers || identity(servers) !== identity(o.responseServers))) return false;
    const probe = new o.nativePeer({iceServers: servers, iceTransportPolicy: 'relay'});
    try {
      const allocated = new Promise<boolean>(resolve => {
        const timer = window.setTimeout(() => resolve(false), 8_000);
        probe.addEventListener('icecandidate', event => {
          if (event.candidate?.type === 'relay') { window.clearTimeout(timer); resolve(true); }
          else if (!event.candidate) { window.clearTimeout(timer); resolve(false); }
        });
      });
      probe.createDataChannel('allocation-probe');
      await probe.setLocalDescription(await probe.createOffer());
      return await allocated;
    } finally { probe.close(); }
  }, useOriginal);
}

// A successful peer connection establishes that this transport reaches Coturn.
// With the same TURN username but a deliberately wrong password, the server
// must reject allocation; report only candidate/gathering booleans, error codes,
// and the transport parsed from the error URL (never the URL itself).
async function invalidCredentialAllocation(page: Page): Promise<{relayCandidate: boolean; errorCodes: number[]; errorTransports: string[]}> {
  return page.evaluate(async () => {
    type Peer = {initialServers: RTCIceServer[]};
    type Observer = {peers: Peer[]; nativePeer: typeof RTCPeerConnection};
    const o = (window as unknown as {__relayObserver: Observer}).__relayObserver;
    const peer = o.peers.length === 1 ? o.peers[0] : undefined;
    if (!peer?.initialServers.length) return {relayCandidate: false, errorCodes: [], errorTransports: []};
    const servers = peer.initialServers.map(server => ({...server, credential: `${server.credential ?? ''}-invalid`}));
    const probe = new o.nativePeer({iceServers: servers, iceTransportPolicy: 'relay'});
    const errorCodes = new Set<number>();
    const errorTransports = new Set<string>();
    try {
      // A TURN auth error can leave Chromium gathering pending. Bound the
      // observation, but assert the authentication outcome and absence of relay
      // allocation rather than treating ICE gathering completion as auth behavior.
      const allocation = new Promise<boolean>(resolve => {
        const timer = window.setTimeout(() => resolve(false), 8_000);
        const finish = (relayCandidate: boolean): void => {
          window.clearTimeout(timer);
          resolve(relayCandidate);
        };
        probe.addEventListener('icecandidate', event => {
          if (event.candidate?.type === 'relay') finish(true);
          else if (!event.candidate) finish(false);
        });
        probe.addEventListener('icecandidateerror', event => {
          errorCodes.add(event.errorCode);
          const transport = /[?&]transport=(udp|tcp)(?:&|$)/.exec(event.url ?? '')?.[1];
          if (transport) errorTransports.add(transport);
        });
      });
      probe.createDataChannel('invalid-auth-probe');
      await probe.setLocalDescription(await probe.createOffer());
      return {relayCandidate: await allocation, errorCodes: [...errorCodes], errorTransports: [...errorTransports]};
    } finally { probe.close(); }
  });
}

type BarrierStatus = {ready: boolean; outstanding: boolean; committed: boolean; released: boolean; timedOut: boolean; failed: boolean; offers: number; forceInitialRetry: boolean; droppedInitialOffer: boolean; retriedInitialOffer: boolean; queued: number};
async function barrierStatus(page: Page): Promise<BarrierStatus> {
  return page.evaluate(() => {
    type Observer = {peers: {connection: RTCPeerConnection}[]; gate: {ready: boolean; committed: boolean; released: boolean; timedOut: boolean; failed: boolean; offers: number; forceInitialRetry: boolean; droppedInitialOffer: boolean; retriedInitialOffer: boolean; frames: unknown[]}};
    const o = (window as unknown as {__relayObserver: Observer}).__relayObserver;
    return {ready: o.gate.ready, outstanding: o.peers.length === 1 && o.peers[0].connection.signalingState === 'have-local-offer', committed: o.gate.committed, released: o.gate.released, timedOut: o.gate.timedOut, failed: o.gate.failed, offers: o.gate.offers, forceInitialRetry: o.gate.forceInitialRetry, droppedInitialOffer: o.gate.droppedInitialOffer, retriedInitialOffer: o.gate.retriedInitialOffer, queued: o.gate.frames.length};
  });
}

async function coordinateRestartOffers(pages: Page[]): Promise<void> {
  await expect.poll(async () => {
    const status = await Promise.all(pages.map(barrierStatus));
    if (status.some(item => item.timedOut || item.failed)) throw new Error(`restart offer barrier failed: ${JSON.stringify(status)}`);
    return status.every(item => item.ready && item.outstanding && item.offers === 1);
  }, {timeout: 60_000, intervals: [50], message: 'both real peer connections must hold their local restart offers before delivery'}).toBe(true);
  // Commit on both pages before either page transmits. No signaling value leaves
  // the page; only booleans and bounded counters cross the Playwright boundary.
  const committed = await Promise.all(pages.map(page => page.evaluate(() => {
    type Observer = {peers: {connection: RTCPeerConnection}[]; gate: {ready: boolean; committed: boolean; timedOut: boolean; failed: boolean; offers: number}};
    const o = (window as unknown as {__relayObserver: Observer}).__relayObserver;
    if (o.peers.length !== 1 || o.peers[0].connection.signalingState !== 'have-local-offer' || !o.gate.ready || o.gate.offers !== 1 || o.gate.timedOut || o.gate.failed) return false;
    o.gate.committed = true;
    return true;
  })));
  expect(committed, 'both local restart offers must still be outstanding at the barrier').toEqual([true, true]);
  await Promise.all(pages.map(page => page.evaluate(() => {
    const o = (window as unknown as {__relayObserver: {drain: () => void}}).__relayObserver;
    o.drain();
  })));
  const status = await Promise.all(pages.map(barrierStatus));
  expect(status.every(item => item.committed && item.released && !item.failed && !item.timedOut && item.queued === 0), 'both buffered streams must drain').toBe(true);
  console.log('TURN restart barrier', JSON.stringify(status));
}

for (const scenario of [
  {name: 'group audio renews UDP relay credentials across their original expiry', coordinated: false, retry: false, verifyAuthentication: true, transport: 'udp' as const},
  {name: 'simultaneous UDP relay restart offers preserve audio after original expiry', coordinated: true, retry: false, verifyAuthentication: false, transport: 'udp' as const},
  {name: 'UDP relay retries a lost restart offer without losing audio', coordinated: false, retry: true, verifyAuthentication: false, transport: 'udp' as const},
  {name: 'authenticated TURN over TCP carries group audio over UDP relay', coordinated: false, retry: false, verifyAuthentication: true, transport: 'tcp' as const},
]) test(scenario.name, async ({browser}) => {
  const ownerEmail = `turn-owner-${Date.now()}@example.test`;
  const memberEmail = `turn-member-${Date.now()}@example.test`;
  const ownerContext = await browser.newContext({baseURL: base, ignoreHTTPSErrors: true});
  const memberContext = await browser.newContext({baseURL: base, ignoreHTTPSErrors: true});
  try {
    const owner = await ownerContext.newPage(), member = await memberContext.newPage();
    await Promise.all([installRelayObserver(owner, scenario.coordinated, scenario.transport), installRelayObserver(member, scenario.coordinated, scenario.transport)]);
    await createAccount(owner, ownerEmail, 'Owner');
    await createAccount(member, memberEmail, 'Member');
    await owner.getByRole('button', {name: 'Create group'}).click();
    await owner.getByLabel('Group name').fill('Relay acceptance');
    await owner.locator('.group-create-card').getByRole('button', {name: 'Create group'}).click();
    await owner.getByLabel('Find a person').fill(memberEmail);
    await owner.getByRole('option', {name: new RegExp(memberEmail)}).click();
    await owner.getByRole('button', {name: 'Add member'}).click();
    await expect(owner.locator('.group-members li').filter({hasText: 'Relay Member'})).toBeVisible();
    await expect(member.locator('.person-option').filter({hasText: 'Relay acceptance'})).toBeVisible({timeout: 15_000});
    await member.locator('.person-option').filter({hasText: 'Relay acceptance'}).click();
    await owner.getByRole('button', {name: 'Join or start group audio call'}).click();
    await member.getByRole('button', {name: 'Join call'}).click();
    for (const page of [owner, member]) {
      await expect(page.locator('.group-call-panel')).toContainText('2 participants in the group call.', {timeout: 15_000});
      try {
        await expect.poll(async () => (await sample(page)).relay, {timeout: 25_000, message: 'selected candidate pair must be relay on both ends'}).toBe(true);
      } catch {
        throw new Error(`selected relay pair unavailable: ${JSON.stringify((await Promise.all([sample(owner), sample(member)])).map(safeDiagnostics))}`);
      }
    }
    const before = await Promise.all([sample(owner), sample(member)]);
    for (const s of before) {
      expect(s.configuredTurnTransports, 'only the selected TURN transport is configured').toEqual([scenario.transport]);
      expect(s.initialExpiry - s.now, 'initial credential still has time to exercise before expiry').toBeGreaterThan(5_000);
      expect(s.initialExpiry - s.now).toBeLessThanOrEqual(45_000);
    }
    for (const [index, page] of [owner, member].entries()) {
      await expect.poll(async () => { const s = await sample(page); return s.relay && s.sent > before[index].sent && s.received > before[index].received && s.now < before[index].initialExpiry; }, {timeout: 10_000, message: 'audio RTP must increase before original expiry'}).toBe(true);
    }
    if (scenario.verifyAuthentication) {
      const result = await invalidCredentialAllocation(owner);
      expect(result.relayCandidate, 'a wrong TURN password must not allocate a relay candidate').toBe(false);
      expect(result.errorCodes, 'Coturn should report an authentication rejection').toContain(401);
      expect(result.errorTransports, 'the authentication rejection must come from the selected TURN transport').toContain(scenario.transport);
    }
    if (scenario.transport === 'tcp') {
      owner.once('dialog', dialog => dialog.accept());
      await owner.getByRole('button', {name: 'End group call for everyone'}).click();
      await expect(member.locator('.group-call-terminal')).toContainText('Group call ended.');
      return;
    }
    if (scenario.retry) {
      const selected = await Promise.all([owner, member].map(page => page.evaluate(() => {
        type Observer = {peers: {connection: RTCPeerConnection}[]; gate: {forceInitialRetry: boolean}};
        const o = (window as unknown as {__relayObserver: Observer}).__relayObserver;
        if (o.peers.length !== 1 || o.peers[0].connection.currentLocalDescription?.type !== 'offer') return false;
        o.gate.forceInitialRetry = true;
        return true;
      })));
      expect(selected.filter(Boolean), 'exactly one initial offerer must exercise restart timeout').toHaveLength(1);
    }
    if (scenario.coordinated) await coordinateRestartOffers([owner, member]);
    const renewalHistory: Sample[][] = [];
    await expect.poll(async () => {
      const current = await Promise.all([sample(owner), sample(member)]);
      if (scenario.coordinated && renewalHistory.length < 128) renewalHistory.push(current);
      return current.every(s => s.now > s.initialExpiry + 2_000 && s.correlated && s.refreshedAt < s.initialExpiry && s.refreshedExpiry > s.initialExpiry && s.configured && s.restarted && s.currentMatches && s.newLocal && s.newPair && s.relay);
    }, {timeout: 70_000, intervals: [100, 250, 500], message: 'correlated renewal, same-peer configuration/restart, and a new local relay pair are required after original expiry'}).toBe(true);
    const after = await Promise.all([sample(owner), sample(member)]);
    if (scenario.coordinated) {
      expect(after.some(s => s.events.some(event => event.startsWith('local-rollback/'))), 'the coordinated offers must exercise the native collision/rollback path').toBe(true);
    }
    if (scenario.retry) {
      const retries = await Promise.all([owner, member].map(barrierStatus));
      const index = retries.findIndex(item => item.forceInitialRetry);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(retries[index].droppedInitialOffer && retries[index].retriedInitialOffer, 'the initial offerer must retry a deliberately lost restart offer').toBe(true);
      expect(after[index].events.some(event => event.startsWith('local-rollback/')), 'the retry must use native rollback').toBe(true);
    }
    // Run the allocation controls before the RTP assertion so even a one-way
    // media failure establishes whether the renewed credentials still work.
    const expiredAllocations = await Promise.all([freshAllocation(owner, true), freshAllocation(member, true)]);
    expect(expiredAllocations, 'expired original credentials must not create new relay allocations').toEqual([false, false]);
    const renewedAllocations = await Promise.all([freshAllocation(owner, false), freshAllocation(member, false)]);
    expect(renewedAllocations, 'refreshed credentials must create new relay allocations after original expiry').toEqual([true, true]);
    console.log('TURN allocation controls', JSON.stringify({expired: expiredAllocations, renewed: renewedAllocations}));
    const afterProbe = await Promise.all([sample(owner), sample(member)]);
    const history: Sample[][] = [after, afterProbe];
    for (const [index, page] of [owner, member].entries()) {
      try {
        await expect.poll(async () => {
          const current = await Promise.all([sample(owner), sample(member)]);
          history.push(current);
          const s = current[index];
          return s.relay && s.sent > after[index].sent && s.received > after[index].received;
        }, {timeout: 10_000, message: 'audio RTP must continue increasing after original expiry'}).toBe(true);
      } catch {
        const sourceStopped = renewalHistory.find(items => items.some(item => item.sourceReports > 0 && item.sourceDuration === 0));
        throw new Error(`audio RTP did not increase: ${JSON.stringify({before: before.map(safeDiagnostics), firstObservedSourceStop: sourceStopped?.map(safeDiagnostics), first: history[0].map(safeDiagnostics), last: history[history.length - 1].map(safeDiagnostics)})}`);
      }
    }
    for (let index = 0; index < afterProbe.length; index++) {
      expect(afterProbe[index].relay && afterProbe[index].sent > after[index].sent && afterProbe[index].received > after[index].received, 'relay RTP continues while fresh allocations are tested').toBe(true);
    }
    console.log('TURN RTP diagnostics', JSON.stringify(afterProbe.map((s, index) => ({
      beforeSent: before[index].sent, beforeReceived: before[index].received,
      expirySent: after[index].sent, expiryReceived: after[index].received,
      finalSent: s.sent, finalReceived: s.received, lost: s.lost,
      rtpIDChanges: s.rtpIDChanges, states: s.states, tracks: s.tracks,
      transceivers: s.transceivers, events: s.events, sourceDuration: s.sourceDuration,
    }))));
    owner.once('dialog', dialog => dialog.accept());
    await owner.getByRole('button', {name: 'End group call for everyone'}).click();
    await expect(member.locator('.group-call-terminal')).toContainText('Group call ended.');
  } finally {
    await Promise.all([ownerContext.close(), memberContext.close()]);
  }
});

test('Coturn ignores anonymous STUN and rate-limits unauthenticated UDP allocations', async () => {
  const bindingResponses = await coturnUdpResponses(0x0001, 1, 300);
  expect(bindingResponses.count, 'anonymous STUN Binding must not receive a response').toBe(0);

  // Coturn uses fixed one-second windows. A burst shorter than one second may
  // straddle at most two windows, so allow two full per-window budgets.
  const allocationResponses = await coturnUdpResponses(0x0003, 240, 1_000);
  expect(allocationResponses.sendDurationMs, 'the request burst must fit within one second').toBeLessThan(1_000);
  expect(allocationResponses.count, 'unauthenticated TURN Allocate requests must receive authentication challenges').toBeGreaterThan(0);
  expect(allocationResponses.errorCodes, 'Coturn must return only 401 authentication challenges').toEqual(
    Array(allocationResponses.count).fill(401),
  );
  expect(allocationResponses.count, 'the 401 limiter must suppress part of the 240-request burst').toBeLessThan(240);
  expect(allocationResponses.count, 'UDP 401 responses must stay within two fixed-window per-source limits').toBeLessThanOrEqual(200);
});
