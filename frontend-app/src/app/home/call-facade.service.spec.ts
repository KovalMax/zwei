import { Subject } from 'rxjs';
import type { Mock } from 'vitest';
import {fakeAsync, tick} from '../../testing/vitest-timers';
import { CallFacade } from './call-facade.service';
import { CallSignal, DataProviderService, MessageSocketEvent, WEBSOCKET_PROTOCOL_VERSION } from './data-provider.service';

describe('CallFacade', () => {
    let events: Subject<MessageSocketEvent>;
    let send: Mock;
    let facade: CallFacade;
    let readyChanges: Subject<boolean>;
    let stream: MockStream;
    let connections: MockPeerConnection[];
    let originalMediaDevices: PropertyDescriptor | undefined;
    let originalPeerConnection: unknown;

    beforeEach(() => {
        events = new Subject<MessageSocketEvent>();
        readyChanges = new Subject<boolean>();
        send = vi.fn().mockName('send').mockReturnValue(true);
        stream = new MockStream();
        connections = [];
        originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
        originalPeerConnection = window.RTCPeerConnection;
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
                getUserMedia: vi.fn().mockName('getUserMedia').mockResolvedValue(stream),
                getDisplayMedia: vi.fn().mockName('getDisplayMedia').mockImplementation(() => Promise.resolve(new MockScreenStream())),
                enumerateDevices: vi.fn().mockName('enumerateDevices').mockResolvedValue([
                    { deviceId: 'microphone-1', kind: 'audioinput', label: 'Built-in microphone' },
                    { deviceId: 'microphone-2', kind: 'audioinput', label: 'USB microphone' },
                    { deviceId: 'speaker-1', kind: 'audiooutput', label: 'Built-in speakers' },
                ]),
            } });
        (window as unknown as {
            RTCPeerConnection: typeof RTCPeerConnection;
        }).RTCPeerConnection = class extends MockPeerConnection {
            constructor(configuration: RTCConfiguration) { super(configuration); connections.push(this); }
        } as unknown as typeof RTCPeerConnection;
        facade = new CallFacade({ getObservable: () => events.asObservable(), readyChanges: readyChanges.asObservable(), send } as unknown as DataProviderService);
    });

    afterEach(() => {
        facade.close();
        if (originalMediaDevices)
            Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
        (window as unknown as {
            RTCPeerConnection: unknown;
        }).RTCPeerConnection = originalPeerConnection;
    });

    it('prefers the browser microphone without requiring a previously connected device', async () => {
        localStorage.setItem('zwei.preferences.audioinput', 'unplugged');
        try {
            await facade.start('conversation-1', 'peer-1');
            expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({audio: {deviceId: {ideal: 'unplugged'}}});
            expect(facade.state.phase).toBe('outgoing');
        } finally {
            localStorage.removeItem('zwei.preferences.audioinput');
        }
    });

    it('does not send call.start when microphone permission is denied', async () => {
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: () => Promise.reject(new DOMException('denied', 'NotAllowedError')) } });

        await facade.start('conversation-1', 'peer-1');

        expect(send).not.toHaveBeenCalled();
        expect(facade.state.errorLabel).toBe('Microphone permission was denied. Allow microphone access for this site and try again.');
    });

    it('requires explicit acceptance and server admission even for a recovered video invitation', () => {
        facade.showRecoveredRinging('call-1', 'conversation-1', 'peer-1', true);
        expect(facade.state).toMatchObject({phase: 'incoming', video: true});
        expect(send).not.toHaveBeenCalled();
        facade.accept();
        expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
        events.next({version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.ended', payload: {...callPayload('active'), status: 'ended'}});
        expect(facade.state.phase).toBe('ended');
        expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    });

    it('renders a recovered ringing projection without sending accept or requesting microphone access', () => {
        facade.showRecoveredRinging('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333');
        expect(facade.state).toMatchObject({phase: 'incoming', role: 'recipient', callID: '11111111-1111-4111-8111-111111111111', statusLabel: 'Incoming audio call. Choose Accept to answer.'});
        expect(send).not.toHaveBeenCalled();
        expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    });

    it('retains a server-provided support reference through a terminal notice and tolerates omission', () => {
        const payload = {...callPayload('ringing'), support_ref: 'server-ref-1'};
        events.next({version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.incoming', payload});
        expect(facade.state.supportRef).toBe('server-ref-1');
        events.next({version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.ended', payload: {...payload, status: 'ended'}});
        expect(facade.state.phase).toBe('ended');
        expect(facade.state.supportRef).toBe('server-ref-1');

        facade.close();
        facade = new CallFacade({getObservable: () => events.asObservable(), readyChanges: readyChanges.asObservable(), send} as unknown as DataProviderService);
        events.next(incoming());
        expect(facade.state.supportRef).toBeUndefined();
    });

    it('clears the previous support reference when a new call attempt fails before receiving one', async () => {
        const payload = {...callPayload('ringing'), support_ref: 'previous-ref'};
        events.next({version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.incoming', payload});
        events.next({version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.ended', payload: {...payload, status: 'ended'}});
        expect(facade.state.supportRef).toBe('previous-ref');

        (navigator.mediaDevices.getUserMedia as Mock).mockRejectedValue(new DOMException('denied', 'NotAllowedError'));
        await facade.start('conversation-2', 'peer-2');

        expect(facade.state.phase).toBe('error');
        expect(facade.state.supportRef).toBeUndefined();
    });

    it('retains a support reference from a correlated call rejection notice', async () => {
        await facade.start('conversation-1', 'peer-1');
        const request = vi.mocked(send).mock.calls.find(([event]) => event.type === 'call.start')?.[0];
        if (!request || request.type !== 'call.start') throw new Error('Expected a call.start request.');
        events.next({version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.rejected', request_id: request.request_id, payload: {error: 'unavailable', support_ref: 'rejected-ref-1'}});
        expect(facade.state.phase).toBe('error');
        expect(facade.state.supportRef).toBe('rejected-ref-1');
    });

    it('cleans up microphone state when call.start cannot be queued', async () => {
        send.mockReturnValue(false);

        await facade.start('conversation-1', 'peer-1');

        expect(facade.state.phase).toBe('error');
        expect(facade.state.errorLabel).toBe('The secure connection is unavailable.');
        expect(facade.state.localStream).toBeUndefined();
        expect(stream.track.stop).toHaveBeenCalled();
    });

    it('does not leave an incoming call stuck in connecting when accept cannot be queued', () => {
        events.next(incoming());
        send.mockReturnValue(false);

        facade.accept();

        expect(facade.state.phase).toBe('error');
        expect(facade.state.errorLabel).toBe('The secure connection is unavailable.');
        expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    });

    it('explains when the browser cannot provide a microphone instead of reporting a permission denial', async () => {
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: () => Promise.reject(new DOMException('unavailable', 'NotReadableError')) } });

        await facade.start('conversation-1', 'peer-1');

        expect(send).not.toHaveBeenCalled();
        expect(facade.state.errorLabel).toBe('The microphone is unavailable. Close other apps using it and try again.');
    });

    it('ends a recipient call when microphone access fails after accept', async () => {
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: () => Promise.reject(new DOMException('denied', 'NotAllowedError')) } });
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();

        expect(vi.mocked(send).mock.calls.some(([event]) => event.type === 'call.end' && event.payload.call_id === 'call-1')).toBe(true);
        expect(facade.state.errorLabel).toContain('Microphone permission was denied.');
    });

    it('requests receiver microphone access only after accept and accepted ICE configuration', async () => {
        events.next(incoming());
        expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();

        facade.accept();
        expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
        events.next(accepted());
        await flush();

        expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({ audio: true });
        expect(connections[0].configuration.iceServers).toEqual([{ urls: ['turn:turn.example.test:3478'], username: 'user', credential: 'credential' }]);
    });

    it('keeps unlabeled audio devices selectable and excludes cameras', async () => {
        (navigator.mediaDevices.enumerateDevices as Mock).mockResolvedValue([
            {kind: 'audioinput', deviceId: 'mic', label: ''},
            {kind: 'videoinput', deviceId: 'camera', label: ''},
            {kind: 'audiooutput', deviceId: 'out', label: ''},
        ]);
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        expect(facade.inputDevices).toEqual([{deviceID: 'mic', label: 'Microphone'}]);
        expect(facade.outputDevices).toEqual([{deviceID: 'out', label: 'Speaker'}]);
    });

    it('lists audio devices and replaces the active microphone track', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();

        expect(facade.inputDevices.map(device => device.label)).toEqual(['Built-in microphone', 'USB microphone']);
        const replacement = new MockStream('microphone-2');
        (navigator.mediaDevices.getUserMedia as Mock).mockResolvedValue(replacement);

        await facade.selectInputDevice('microphone-2');

        expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({ audio: { deviceId: { exact: 'microphone-2' } } });
        expect(connections[0].sender.replaceTrack).toHaveBeenCalledWith(replacement.track);
        expect(facade.selectedInputDeviceID).toBe('microphone-2');
    });

    it('serializes concurrent selections, applies mute changes, and stops every acquired track on end', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        const firstStream = new MockStream('first');
        const secondStream = new MockStream('second');
        (navigator.mediaDevices.enumerateDevices as Mock).mockResolvedValue([
            {deviceId: 'first', kind: 'audioinput', label: 'First'},
            {deviceId: 'second', kind: 'audioinput', label: 'Second'},
        ]);
        (navigator.mediaDevices.getUserMedia as Mock).mockResolvedValueOnce(firstStream).mockResolvedValueOnce(secondStream);
        let finish: () => void = () => undefined;
        connections[0].sender.replaceTrack.mockImplementationOnce(() => new Promise<void>(resolve => finish = resolve));
        const first = facade.selectInputDevice('first');
        await flush();
        const second = facade.selectInputDevice('second');
        await flush();
        expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);
        facade.toggleMute();
        expect(firstStream.track.enabled).toBe(false);
        finish();
        await Promise.all([first, second]);
        expect(facade.selectedInputDeviceID).toBe('second');
        expect(secondStream.track.enabled).toBe(false);
        expect(stream.track.stop).toHaveBeenCalled();
        expect(firstStream.track.stop).toHaveBeenCalled();
        expect(secondStream.track.stop).not.toHaveBeenCalled();
        facade.end();
        expect(secondStream.track.stop).toHaveBeenCalled();
    });

    it('discards queued input selections after termination while capture is pending', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        const replacement = new MockStream('first');
        let finishCapture: (stream: MediaStream) => void = () => undefined;
        (navigator.mediaDevices.getUserMedia as Mock).mockImplementationOnce(() => new Promise<MediaStream>(resolve => finishCapture = resolve));
        const first = facade.selectInputDevice('first');
        await flush();
        const second = facade.selectInputDevice('second');
        facade.end();
        finishCapture(replacement as unknown as MediaStream);
        await Promise.all([first, second]);
        expect(stream.track.stop).toHaveBeenCalled();
        expect(replacement.track.stop).toHaveBeenCalled();
        expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);
        expect(facade.state.localStream).toBeUndefined();
    });

    it('rolls back a failed selection before applying the next queued selection', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        const failed = new MockStream('first');
        const next = new MockStream('second');
        (navigator.mediaDevices.getUserMedia as Mock).mockResolvedValueOnce(failed).mockResolvedValueOnce(next);
        let reject: (error: Error) => void = () => undefined;
        connections[0].sender.replaceTrack.mockImplementationOnce(() => new Promise<void>((_, rejectPromise) => reject = rejectPromise));
        const first = facade.selectInputDevice('first');
        await flush();
        const second = facade.selectInputDevice('second');
        reject(new Error('replacement failed'));
        await Promise.all([first, second]);
        expect(connections[0].sender.replaceTrack).toHaveBeenNthCalledWith(2, stream.track);
        expect(connections[0].sender.replaceTrack).toHaveBeenNthCalledWith(3, next.track);
        expect(failed.track.stop).toHaveBeenCalled();
        expect(stream.track.stop).toHaveBeenCalled();
        expect(facade.state.localStream).toBe(next as unknown as MediaStream);
        facade.end();
        expect(next.track.stop).toHaveBeenCalled();
    });

    it('does not block a new call on an old pending capture or apply its queued selection', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        let finishCapture: (stream: MediaStream) => void = () => undefined;
        (navigator.mediaDevices.getUserMedia as Mock).mockImplementationOnce(() => new Promise<MediaStream>(resolve => finishCapture = resolve));
        const first = facade.selectInputDevice('old-first');
        await flush();
        const queued = facade.selectInputDevice('old-second');
        facade.end();
        const newCall = new MockStream('new-call');
        const newInput = new MockStream('new-input');
        (navigator.mediaDevices.getUserMedia as Mock).mockResolvedValueOnce(newCall).mockResolvedValueOnce(newInput);
        await facade.start('conversation-2', 'peer-2');
        events.next({version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.ringing', payload: {...callPayload('ringing'), call_id: 'call-2', conversation_id: 'conversation-2'}});
        events.next({version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.accepted', payload: {...callPayload('active'), call_id: 'call-2', conversation_id: 'conversation-2', ice_servers: []}});
        await flush();
        await facade.selectInputDevice('new-input');
        const oldInput = new MockStream('old-first');
        finishCapture(oldInput as unknown as MediaStream);
        await Promise.all([first, queued]);
        expect(oldInput.track.stop).toHaveBeenCalled();
        expect(facade.state.localStream).toBe(newInput as unknown as MediaStream);
        expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(4);
        facade.end();
        expect(newInput.track.stop).toHaveBeenCalled();
    });

    it('keeps a muted direct call muted when switching microphone inputs', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        connections[0].ontrack?.({streams: [stream], track: stream.track} as unknown as RTCTrackEvent);
        facade.toggleMute();
        const replacement = new MockStream('microphone-2');
        (navigator.mediaDevices.getUserMedia as Mock).mockResolvedValue(replacement);
        connections[0].sender.replaceTrack.mockImplementation(async track => {
            if (track === replacement.getAudioTracks()[0]) expect(replacement.track.enabled).toBe(false);
        });

        await facade.selectInputDevice('microphone-2');

        expect(facade.state.muted).toBe(true);
        expect(replacement.track.enabled).toBe(false);
        expect(connections[0].sender.replaceTrack).toHaveBeenCalledWith(replacement.track);
    });

    it('updates both microphones when mute changes during a pending replacement', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        const replacement = new MockStream('microphone-2');
        (navigator.mediaDevices.getUserMedia as Mock).mockResolvedValue(replacement);
        let finish: () => void = () => undefined;
        connections[0].sender.replaceTrack.mockImplementationOnce(() => new Promise<void>(resolve => finish = resolve));
        const switching = facade.selectInputDevice('microphone-2');
        await flush();
        facade.toggleMute();
        expect(stream.track.enabled).toBe(false);
        expect(replacement.track.enabled).toBe(false);
        facade.toggleMute();
        expect(replacement.track.enabled).toBe(true);
        facade.toggleMute();
        finish();
        await switching;
        expect(facade.state.muted).toBe(true);
        expect(replacement.track.enabled).toBe(false);
    });

    it('stops a pending microphone immediately when the direct call ends', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        const replacement = new MockStream('microphone-2');
        (navigator.mediaDevices.getUserMedia as Mock).mockResolvedValue(replacement);
        let finish: () => void = () => undefined;
        connections[0].sender.replaceTrack.mockImplementationOnce(() => new Promise<void>(resolve => finish = resolve));
        const switching = facade.selectInputDevice('microphone-2');
        await flush();
        facade.end();
        expect(replacement.track.stop).toHaveBeenCalled();
        finish();
        await switching;
        expect(facade.state.localStream).toBeUndefined();
    });

    it('retires the connection before stopping a microphone replacement whose replaceTrack times out', fakeAsync(async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await tick();
        connections[0].ontrack?.({streams: [stream], track: stream.track} as unknown as RTCTrackEvent);
        const replacement = new MockStream('microphone-2');
        (navigator.mediaDevices.getUserMedia as Mock).mockResolvedValue(replacement);
        let finishReplacement: (() => void) | undefined;
        connections[0].sender.replaceTrack.mockImplementationOnce((track: MediaStreamTrack | null) => new Promise<void>(resolve => {
            finishReplacement = () => { connections[0].sender.track = track; resolve(); };
        }));

        const switching = facade.selectInputDevice('microphone-2');
        await tick();
        await tick(1_501);
        await switching;

        expect(facade.state.phase).toBe('error');
        expect(connections[0].close).toHaveBeenCalled();
        expect(replacement.track.stop).toHaveBeenCalled();
        expect(connections[0].sender.replaceTrack).toHaveBeenCalledTimes(1);
        finishReplacement?.();
        await flush();
        expect(facade.state.phase).toBe('error');
        expect(facade.state.localStream).toBeUndefined();
        expect(connections[0].close).toHaveBeenCalledTimes(1);
    }));

    it('keeps a healthy call after an ordinary microphone device-selection failure', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        connections[0].ontrack?.({streams: [stream], track: stream.track} as unknown as RTCTrackEvent);
        const replacement = new MockStream('microphone-2');
        (navigator.mediaDevices.getUserMedia as Mock).mockResolvedValue(replacement);
        connections[0].sender.replaceTrack.mockRejectedValueOnce(new Error('device selection failed'));

        await facade.selectInputDevice('microphone-2');

        expect(facade.state.phase).toBe('active');
        expect(facade.state.localStream).toBe(stream as unknown as MediaStream);
        expect(connections[0].close).not.toHaveBeenCalled();
        expect(replacement.track.stop).toHaveBeenCalled();
        expect(connections[0].sender.replaceTrack).toHaveBeenLastCalledWith(stream.track);
    });

    it('answers a matching offer after an accepted recipient call', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();

        events.next(signal('call-1', { type: 'offer', sdp: 'offer-sdp' }));
        await flush();

        expect(connections[0].remoteDescription).toEqual({ type: 'offer', sdp: 'offer-sdp' });
        expect(vi.mocked(send).mock.calls.some(([event]) => event.type === 'call.signal' && event.payload.signal.type === 'answer')).toBe(true);
    });

    it('queues an offer that arrives while recipient microphone access is pending', async () => {
        events.next(incoming());
        facade.accept();
        events.next(signal('call-1', { type: 'offer', sdp: 'offer-sdp' }));
        events.next(accepted());
        await flush();

        expect(connections[0].remoteDescription).toEqual({ type: 'offer', sdp: 'offer-sdp' });
    });

    it('binds the caller to the server-assigned call ID when ringing begins', async () => {
        await facade.start('conversation-1', 'peer-1');

        events.next(ringing());

        expect(facade.state.callID).toBe('call-1');
        expect(facade.state.statusLabel).toBe('Ringing...');
    });

    it('adopts a matching accepted event that arrives before the caller publishes ringing', async () => {
        send.mockImplementation(event => {
            if (event.type === 'call.start')
                events.next(accepted());
            return true;
        });

        await facade.start('conversation-1', 'peer-1');
        await flush();

        expect(facade.state.callID).toBe('call-1');
        expect(facade.state.phase).toBe('connecting');
        expect(connections).toHaveLength(1);
        expect(vi.mocked(send).mock.calls.some(([event]) => event.type === 'call.signal' && event.payload.signal.type === 'offer')).toBe(true);
    });

    it('rejects an early accepted event for a different outgoing conversation', async () => {
        send.mockImplementation(event => {
            if (event.type === 'call.start') {
                events.next({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.accepted', payload: { ...callPayload('active'), conversation_id: 'stale-conversation', ice_servers: [{ urls: ['turn:turn.example.test:3478'], username: 'user', credential: 'credential' }] } });
            }
            return true;
        });

        await facade.start('conversation-1', 'peer-1');
        await flush();

        expect(facade.state.callID).toBeUndefined();
        expect(facade.state.phase).toBe('outgoing');
        expect(connections).toHaveLength(0);
    });

    it('handles a synchronous ringing event after starting a call', async () => {
        send.mockImplementation(event => {
            if (event.type === 'call.start')
                events.next(ringing());
            return true;
        });

        await facade.start('conversation-1', 'peer-1');

        expect(facade.state.callID).toBe('call-1');
        expect(facade.state.statusLabel).toBe('Ringing...');
    });

    it('handles a synchronous accepted event after accepting a call', async () => {
        events.next(incoming());
        send.mockImplementation(event => {
            if (event.type === 'call.accept')
                events.next(accepted());
            return true;
        });

        facade.accept();
        await flush();

        expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({ audio: true });
        expect(connections).toHaveLength(1);
    });

    it('cleans up a pending outgoing call when realtime is lost before ringing', async () => {
        await facade.start('conversation-1', 'peer-1');

        readyChanges.next(false);

        expect(facade.state.phase).toBe('error');
        expect(stream.track.stop).toHaveBeenCalled();
        events.next(ringing());

        expect(vi.mocked(send).mock.calls.some(([event]) => event.type === 'call.cancel' && event.payload.call_id === 'call-1')).toBe(true);
    });

    it('declines an incoming call when realtime is lost before accept', () => {
        events.next(incoming());

        readyChanges.next(false);

        expect(vi.mocked(send).mock.calls.some(([event]) => event.type === 'call.decline' && event.payload.call_id === 'call-1')).toBe(true);
        expect(facade.state.phase).toBe('error');
    });

    it('dismisses an offline-call rejection after showing one error notice', async () => {
        vi.useFakeTimers();
        await facade.start('conversation-1', 'peer-1');
        const requestID = (lastArgument(send) as {request_id: string}).request_id;

        events.next({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.rejected', request_id: requestID, payload: { error: 'recipient is offline' } });

        expect(facade.state.statusLabel).toBe('Call unavailable.');
        vi.advanceTimersByTime(5000);
        expect(facade.state.phase).toBe('idle');
        vi.useRealTimers();
    });

    it('uses a safe, non-duplicated label for generic server rejection reasons', async () => {
        await facade.start('conversation-1', 'peer-1');
        const requestID = (lastArgument(send) as {request_id: string}).request_id;

        events.next({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.rejected', request_id: requestID, payload: { error: 'call unavailable' } });

        expect(facade.state.statusLabel).toBe('Call unavailable.');
        expect(facade.state.errorLabel).toBe('Call unavailable.');
    });

    it('mutes tracks and closes the peer connection and local tracks when ended', async () => {
        await facade.start('conversation-1', 'peer-1');
        events.next(ringing());
        events.next(accepted());
        await flush();
        connections[0].ontrack?.({ streams: [stream] } as unknown as RTCTrackEvent);

        facade.toggleMute();
        facade.end();

        expect(stream.track.enabled).toBe(false);
        expect(stream.track.stop).toHaveBeenCalled();
        expect(connections[0].close).toHaveBeenCalled();
        expect(facade.state.statusLabel).toBe('Call ended.');
    });

    it('offers a user gesture retry when remote audio autoplay is blocked', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        connections[0].ontrack?.({ streams: [stream] } as unknown as RTCTrackEvent);
        const audio = { play: vi.fn().mockName('play').mockRejectedValue(new DOMException('blocked', 'NotAllowedError')), pause: vi.fn().mockName('pause'), srcObject: stream } as unknown as HTMLAudioElement;

        facade.playRemoteAudio({ currentTarget: audio } as unknown as Event);
        await flush();

        expect(facade.state.audioPlaybackBlocked).toBe(true);
        expect(facade.state.statusLabel).toBe('Audio connected. Enable sound to hear the call.');
        audio.play = vi.fn().mockName('play').mockResolvedValue(undefined);
        facade.enableRemoteAudio();
        await flush();

        expect(facade.state.audioPlaybackBlocked).toBe(false);
        expect(facade.state.statusLabel).toBe('Audio call connected.');
    });

    it('attaches the received stream and restores audible playback before starting audio', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        const play = vi.fn().mockName('play').mockResolvedValue(undefined);
        const audio = { autoplay: false, muted: true, volume: 0, play, pause: vi.fn().mockName('pause'), srcObject: undefined } as unknown as HTMLAudioElement;

        facade.playRemoteAudio({ currentTarget: audio } as unknown as Event);
        connections[0].ontrack?.({ streams: [stream] } as unknown as RTCTrackEvent);
        await flush();

        expect(audio.srcObject).toBe(stream as unknown as MediaStream);
        expect(audio.autoplay).toBe(true);
        expect(audio.muted).toBe(false);
        expect(audio.volume).toBe(1);
        expect(play).toHaveBeenCalled();
    });

    it('attaches and starts remote screen playback when the video element is ready', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        const screen = new MockScreenStream();
        connections[0].ontrack?.({ streams: [screen], track: screen.track } as unknown as RTCTrackEvent);
        const play = vi.fn().mockName('play').mockResolvedValue(undefined);
        const video = { autoplay: false, muted: false, play, srcObject: undefined } as unknown as HTMLVideoElement;

        facade.playRemoteScreen({ currentTarget: video } as unknown as Event);
        await flush();

        expect(video.srcObject).toBe(screen as unknown as MediaStream);
        expect(video.autoplay).toBe(true);
        expect(video.muted).toBe(true);
        expect(play).toHaveBeenCalled();
    });

    it('selects a supported speaker after the remote audio element is ready', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        connections[0].ontrack?.({ streams: [stream] } as unknown as RTCTrackEvent);
        const setSinkId = vi.fn().mockName('setSinkId').mockResolvedValue(undefined);
        const audio = { play: vi.fn().mockName('play').mockResolvedValue(undefined), pause: vi.fn().mockName('pause'), setSinkId, srcObject: stream } as unknown as HTMLAudioElement;

        facade.playRemoteAudio({ currentTarget: audio } as unknown as Event);
        await flush();
        await facade.selectOutputDevice('speaker-1');

        expect(setSinkId).toHaveBeenCalledWith('speaker-1');
        expect(facade.selectedOutputDeviceID).toBe('speaker-1');

        await facade.selectOutputDevice('');

        expect(setSinkId).toHaveBeenCalledWith('');
        expect(facade.selectedOutputDeviceID).toBe('');
    });

    it('shares the screen with the selected quality and renegotiates media', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        connections[0].ontrack?.({ streams: [stream] } as unknown as RTCTrackEvent);

        await facade.selectScreenShareQuality('2k');
        await facade.toggleScreenShare();

        const displayOptions = lastArgument(navigator.mediaDevices.getDisplayMedia as Mock) as DisplayMediaStreamOptions & {
            selfBrowserSurface?: string;
            surfaceSwitching?: string;
            monitorTypeSurfaces?: string;
            systemAudio?: string;
            windowAudio?: string;
        };
        expect(displayOptions).toEqual({ video: { width: { ideal: 2560 }, height: { ideal: 1440 }, frameRate: { ideal: 30, max: 30 } }, audio: false, selfBrowserSurface: 'include', surfaceSwitching: 'include', monitorTypeSurfaces: 'include', systemAudio: 'include', windowAudio: 'system' });
        expect(facade.state.screenShareStream).toBeTruthy();
        expect(facade.state.screenShareQuality).toBe('2k');
        expect(vi.mocked(send).mock.calls.some(([event]) => event.type === 'call.signal' && event.payload.signal.type === 'offer')).toBe(true);
    });

    it('keeps the negotiated camera and muted microphone through screen-share start, stop, and restart', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        const peer = connections[0];
        const cameraSlot = peer.addTransceiver('video');
        const offer = ['v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=mid:audio',
            'm=video 9 UDP/TLS/RTP/SAVPF 96', `a=mid:${cameraSlot.mid}`, ''].join('\r\n');
        events.next(signal('call-1', {type: 'offer', sdp: offer}));
        await flush();
        expect(facade.state.cameraReady).toBe(true);
        peer.ontrack?.({streams: [stream], track: stream.track} as unknown as RTCTrackEvent);
        const cameraTrack = Object.assign(new EventTarget(), {kind: 'video', readyState: 'live', stop: vi.fn()});
        const cameraStream = {getTracks: () => [cameraTrack], getVideoTracks: () => [cameraTrack]};
        (navigator.mediaDevices.getUserMedia as Mock).mockResolvedValueOnce(cameraStream);
        await facade.toggleCamera();
        facade.toggleMute();
        expect(cameraSlot.sender.track).toBe(cameraTrack);

        await facade.toggleScreenShare();
        const firstDisplay = facade.state.screenShareStream;
        expect(firstDisplay).toBeDefined();
        const presentationSlot = peer.getTransceivers()[1];
        expect(presentationSlot.sender.track).toBe(firstDisplay?.getVideoTracks()[0]);
        expect(cameraSlot.sender.track).toBe(cameraTrack);

        await facade.toggleScreenShare();
        expect(presentationSlot.sender.track).toBeNull();
        expect(cameraSlot.sender.track).toBe(cameraTrack);

        await facade.toggleScreenShare();
        expect(peer.getTransceivers()).toEqual([cameraSlot, presentationSlot]);
        expect(facade.state.screenShareStream).not.toBe(firstDisplay);
        expect(presentationSlot.sender.track).toBe(facade.state.screenShareStream?.getVideoTracks()[0]);
        expect(facade.state.cameraStream).toBe(cameraStream);
        expect(cameraSlot.sender.track).toBe(cameraTrack);
        expect(cameraTrack.stop).not.toHaveBeenCalled();
        expect(peer.sender.track).toBe(stream.track);
        expect(stream.track.enabled).toBe(false);
    });

    it.each([
        {pending: 'video' as const, terminal: 'hangup'},
        {pending: 'audio' as const, terminal: 'error'},
        {pending: 'audio' as const, terminal: 'close'},
    ])('releases pending display on $terminal while $pending replacement is in flight', async ({pending, terminal}) => {
        const firstPeer = await activeRecipient();
        const senders = await stoppedDisplaySenders(firstPeer, true);
        const sender = senders[pending];
        if (!sender) throw new Error('Expected the timed sender.');
        const display = new MockScreenStream(true);
        (navigator.mediaDevices.getDisplayMedia as Mock).mockResolvedValueOnce(display);
        let finishReplacement = (): void => undefined;
        sender.replaceTrack.mockImplementationOnce(track => new Promise<void>(resolve => {
            finishReplacement = () => { sender.track = track; resolve(); };
        }));

        const starting = facade.toggleScreenShare();
        await flush();
        const pendingTrack = pending === 'video' ? display.track : display.audioTrack;
        expect(sender.replaceTrack).toHaveBeenLastCalledWith(pendingTrack);
        expect(facade.state.screenShareStream).toBeUndefined();
        if (terminal === 'hangup') facade.end();
        else if (terminal === 'error') readyChanges.next(false);
        else facade.close();

        expect(firstPeer.close).toHaveBeenCalledOnce();
        expectDisplayReleased(display);
        const endOfFirstCall = send.mock.calls.length;
        if (terminal !== 'close') {
            const nextPeer = await activeRecipient('call-2');
            const nextDisplay = new MockScreenStream(true);
            (navigator.mediaDevices.getDisplayMedia as Mock).mockResolvedValueOnce(nextDisplay);
            await facade.toggleScreenShare();

            finishReplacement();
            await starting;

            expect(facade.state.callID).toBe('call-2');
            expect(facade.state.screenShareStream).toBe(nextDisplay);
            expect(nextPeer.getSenders().some(item => item.track === nextDisplay.getAudioTracks()[0])).toBe(true);
            expect(nextDisplay.track.stop).not.toHaveBeenCalled();
            expect(nextDisplay.audioTrack?.stop).not.toHaveBeenCalled();
            if (pending === 'video') expect(senders.audio?.replaceTrack).not.toHaveBeenCalledWith(display.audioTrack);
        } else {
            finishReplacement();
            await starting;
            expect(facade.state.phase).toBe('idle');
        }
        expect(send.mock.calls.slice(endOfFirstCall).every(([event]) => event.payload.call_id !== 'call-1')).toBe(true);
        expectDisplayReleased(display);
    });

    it('detaches a partially installed display after optional audio replacement fails', async () => {
        const peer = await activeRecipient();
        const {video, audio} = await stoppedDisplaySenders(peer, true);
        if (!audio) throw new Error('Expected the display audio sender.');
        const display = new MockScreenStream(true);
        (navigator.mediaDevices.getDisplayMedia as Mock).mockResolvedValueOnce(display);
        audio.replaceTrack.mockRejectedValueOnce(new Error('audio sender failed'));
        send.mockClear();

        await facade.toggleScreenShare();

        expectDisplayReleased(display);
        expect(video.track).toBeNull();
        expect(audio.track).toBeNull();
        expect(peer.sender.track).toBe(stream.track);
        expect(facade.state.screenShareStream).toBeUndefined();
        expect(facade.state.phase).toBe('active');
        expect(facade.state.errorLabel).toBe('Screen sharing could not start.');
        expect(send.mock.calls.some(([event]) => event.payload.signal?.type === 'screen-share-started')).toBe(false);
        expect(send.mock.calls.some(([event]) => event.payload.signal?.type === 'offer')).toBe(true);
    });

    it('releases both tracks when display audio ends before replacement returns', async () => {
        const {video, audio} = await stoppedDisplaySenders(await activeRecipient(), true);
        if (!audio) throw new Error('Expected the display audio sender.');
        const display = new MockScreenStream(true);
        const audioTrack = display.audioTrack;
        if (!audioTrack) throw new Error('Expected the display audio track.');
        (navigator.mediaDevices.getDisplayMedia as Mock).mockResolvedValueOnce(display);
        let finishAudio = (): void => undefined;
        audio.replaceTrack.mockImplementationOnce(track => new Promise<void>(resolve => {
            finishAudio = () => { audio.track = track; resolve(); };
        }));
        send.mockClear();

        const starting = facade.toggleScreenShare();
        await flush();
        expect(audio.replaceTrack).toHaveBeenLastCalledWith(audioTrack);
        audioTrack.readyState = 'ended';
        audioTrack.onended?.(new Event('ended'));
        expectDisplayReleased(display);
        finishAudio();
        await starting;

        expect(video.track).toBeNull();
        expect(audio.track).toBeNull();
        expectDisplayReleased(display);
        expect(facade.state.screenShareStream).toBeUndefined();
        expect(send.mock.calls.some(([event]) => event.payload.signal?.type === 'screen-share-started')).toBe(false);
    });

    it('never starts an old audio detach or its timeout after a later call wins', fakeAsync(async () => {
        const peer = await activeRecipient();
        const {video, audio} = await stoppedDisplaySenders(peer, true);
        if (!audio) throw new Error('Expected the display audio sender.');
        const display = new MockScreenStream(true);
        (navigator.mediaDevices.getDisplayMedia as Mock).mockResolvedValueOnce(display);
        await facade.toggleScreenShare();
        audio.replaceTrack.mockClear();
        audio.replaceTrack.mockImplementationOnce(() => new Promise<void>(() => undefined));
        let finishVideo = (): void => undefined;
        video.replaceTrack.mockImplementationOnce(track => new Promise<void>(resolve => {
            finishVideo = () => { video.track = track; resolve(); };
        }));

        const stopping = facade.toggleScreenShare();
        await tick();
        expect(video.replaceTrack).toHaveBeenLastCalledWith(null);
        expectDisplayReleased(display);
        facade.end();
        const secondPeer = await activeRecipient('call-2');

        finishVideo();
        await tick();
        await tick(1_501);
        await stopping;

        expect(audio.replaceTrack).not.toHaveBeenCalled();
        expect(secondPeer.close).not.toHaveBeenCalled();
        expect(facade.state).toMatchObject({callID: 'call-2', phase: 'active'});
        expectDisplayReleased(display);
    }));

    it('releases a published display during a pending offer and suppresses old signaling', async () => {
        const firstPeer = await activeRecipient();
        const share = new MockScreenStream(true);
        (navigator.mediaDevices.getDisplayMedia as Mock).mockResolvedValueOnce(share);
        const setLocalDescription = firstPeer.setLocalDescription.bind(firstPeer);
        let finishOffer = (): void => undefined;
        const offer = vi.spyOn(firstPeer, 'setLocalDescription').mockImplementationOnce(() =>
            new Promise<void>(resolve => {
                finishOffer = () => { void setLocalDescription().then(resolve); };
            }));
        const starting = facade.toggleScreenShare();
        await flush();
        expect(offer).toHaveBeenCalledOnce();
        expect(facade.state.screenShareStream).toBe(share);
        facade.end();
        expectDisplayReleased(share);
        const nextPeer = await activeRecipient('call-2');
        send.mockClear();

        finishOffer();
        await starting;

        expect(send).not.toHaveBeenCalled();
        expect(nextPeer.close).not.toHaveBeenCalled();
        expect(facade.state).toMatchObject({callID: 'call-2', phase: 'active'});
        expectDisplayReleased(share);
    });

    it('releases display audio as soon as the browser ends published video during an offer', async () => {
        const peer = await activeRecipient();
        facade.setScreenShareAudioEnabled(true);
        const firstDisplay = new MockScreenStream(true);
        (navigator.mediaDevices.getDisplayMedia as Mock).mockResolvedValueOnce(firstDisplay);
        const setLocalDescription = peer.setLocalDescription.bind(peer);
        let finishOffer = (): void => undefined;
        const offer = vi.spyOn(peer, 'setLocalDescription').mockImplementationOnce(() =>
            new Promise<void>(resolve => {
                finishOffer = () => { void setLocalDescription().then(resolve); };
            }));

        const starting = facade.toggleScreenShare();
        await flush();
        expect(offer).toHaveBeenCalledOnce();
        expect(facade.state.screenShareStream).toBe(firstDisplay);
        const endVideo = firstDisplay.track.onended;
        if (!endVideo) throw new Error('Expected the display video termination handler.');
        firstDisplay.track.readyState = 'ended';
        endVideo(new Event('ended'));

        expectDisplayReleased(firstDisplay);
        expect(send.mock.calls.some(([event]) => event.payload.signal?.type === 'screen-share-stopped')).toBe(false);
        finishOffer();
        await starting;
        await vi.waitFor(() => {
            expect(send.mock.calls.filter(([event]) => event.payload.signal?.type === 'screen-share-stopped')).toHaveLength(1);
        });
        expect(facade.state.screenShareStream).toBeUndefined();
        expectDisplayReleased(firstDisplay);

        const nextDisplay = new MockScreenStream(true);
        (navigator.mediaDevices.getDisplayMedia as Mock).mockResolvedValueOnce(nextDisplay);
        await facade.toggleScreenShare();
        endVideo(new Event('ended'));
        await flush();

        expect(facade.state.screenShareStream).toBe(nextDisplay);
        expect(nextDisplay.track.stop).not.toHaveBeenCalled();
        expect(nextDisplay.audioTrack?.stop).not.toHaveBeenCalled();
        expect(send.mock.calls.filter(([event]) => event.payload.signal?.type === 'screen-share-stopped')).toHaveLength(1);
    });

    it.each(['video', 'audio'] as const)('announces the stop and detaches the other sender when display %s detach fails', async failed => {
        const peer = await activeRecipient();
        const cameraSender = peer.addTransceiver('video').sender;
        const cameraTrack = new MockScreenStream().getVideoTracks()[0];
        await cameraSender.replaceTrack(cameraTrack);
        facade.setScreenShareAudioEnabled(true);
        const display = new MockScreenStream(true);
        (navigator.mediaDevices.getDisplayMedia as Mock).mockResolvedValueOnce(display);
        await facade.toggleScreenShare();
        const video = peer.getSenders().find(sender => sender.track === display.getVideoTracks()[0]);
        const audio = peer.getSenders().find(sender => sender.track === display.getAudioTracks()[0]);
        if (!video || !audio) throw new Error('Expected separate display senders.');
        const failingSender = failed === 'video' ? video : audio;
        const otherSender = failed === 'video' ? audio : video;
        failingSender.replaceTrack.mockRejectedValueOnce(new Error('detach failed'));
        send.mockClear();

        await facade.toggleScreenShare();

        expect(failingSender.replaceTrack).toHaveBeenCalledWith(null);
        expect(otherSender.replaceTrack).toHaveBeenCalledWith(null);
        expect(otherSender.track).toBeNull();
        expect(send.mock.calls.filter(([event]) => event.payload.signal?.type === 'screen-share-stopped')).toHaveLength(1);
        expect(facade.state).toMatchObject({phase: 'active', screenShareAudioActive: false, statusLabel: 'Screen sharing could not stop.'});
        expect(facade.state.screenShareStream).toBeUndefined();
        expect(cameraSender.track).toBe(cameraTrack);
        expect(peer.sender.track).toBe(stream.track);
        expect(peer.close).not.toHaveBeenCalled();
        expectDisplayReleased(display);
    });

    it('keeps the caller peer and its display if acceptance is repeated', async () => {
        await facade.start('conversation-1', 'peer-1');
        events.next(ringing());
        events.next(accepted());
        await flush();
        const peer = connections[0];
        peer.ontrack?.({streams: [stream], track: stream.track} as unknown as RTCTrackEvent);
        const share = new MockScreenStream();
        (navigator.mediaDevices.getDisplayMedia as Mock).mockResolvedValueOnce(share);
        await facade.toggleScreenShare();
        events.next(accepted());
        await flush();

        expect(connections).toEqual([peer]);
        expect(facade.state).toMatchObject({phase: 'active', screenShareStream: share});
        expect(peer.getSenders().some(sender => sender.track === share.getVideoTracks()[0])).toBe(true);
        expect(share.track.stop).not.toHaveBeenCalled();
    });

    async function activeRecipient(callID = 'call-1'): Promise<MockPeerConnection> {
        events.next({version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.incoming', payload: {...callPayload('ringing'), call_id: callID}});
        facade.accept();
        events.next({version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.accepted', payload: {...callPayload('active'), call_id: callID, ice_servers: []}});
        await flush();
        const peer = connections[connections.length - 1];
        peer.ontrack?.({streams: [stream], track: stream.track} as unknown as RTCTrackEvent);
        expect(facade.state).toMatchObject({phase: 'active', callID});
        return peer;
    }

    async function stoppedDisplaySenders(peer: MockPeerConnection, withAudio = false): Promise<{video: MockSender; audio?: MockSender}> {
        facade.setScreenShareAudioEnabled(withAudio);
        const display = new MockScreenStream(withAudio);
        (navigator.mediaDevices.getDisplayMedia as Mock).mockResolvedValueOnce(display);
        await facade.toggleScreenShare();
        const video = peer.getSenders().find(sender => sender.track === display.getVideoTracks()[0]);
        const audio = peer.getSenders().find(sender => sender.track === display.getAudioTracks()[0]);
        if (!video || (withAudio && !audio)) throw new Error('Expected dedicated presentation senders.');
        events.next(signal('call-1', {type: 'answer', sdp: 'answer-sdp'}));
        await flush();
        await facade.toggleScreenShare();
        events.next(signal('call-1', {type: 'answer', sdp: 'answer-sdp'}));
        await flush();
        return {video, audio};
    }

    function expectDisplayReleased(display: MockScreenStream): void {
        expect(display.track.stop).toHaveBeenCalledOnce();
        expect(display.track.onended).toBeNull();
        if (display.audioTrack) {
            expect(display.audioTrack.stop).toHaveBeenCalledOnce();
            expect(display.audioTrack.onended).toBeNull();
        }
    }

    it('requests, forwards, and removes optional display audio with the screen share', async () => {
        const screen = new MockScreenStream(true);
        (navigator.mediaDevices.getDisplayMedia as Mock).mockResolvedValue(screen);
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        connections[0].ontrack?.({ streams: [stream] } as unknown as RTCTrackEvent);
        facade.setScreenShareAudioEnabled(true);

        await facade.toggleScreenShare();

        expect(navigator.mediaDevices.getDisplayMedia).toHaveBeenCalledWith(expect.objectContaining({ audio: true, systemAudio: 'include', windowAudio: 'system' }));
        expect(facade.state.screenShareAudioEnabled).toBe(true);
        expect(facade.state.screenShareAudioActive).toBe(true);
        const audioTrack = screen.audioTrack! as unknown as MediaStreamTrack;
        const audioSender = connections[0].getSenders().find(sender => sender.track === audioTrack) as unknown as {
            replaceTrack: Mock;
        };
        expect(audioSender).toBeTruthy();

        await facade.toggleScreenShare();

        expect(audioSender.replaceTrack).toHaveBeenCalledWith(null);
        expect(facade.state.screenShareAudioActive).toBe(false);
    });

    it('continues a selected share without audio when the browser returns no display-audio track', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        connections[0].ontrack?.({ streams: [stream] } as unknown as RTCTrackEvent);
        facade.setScreenShareAudioEnabled(true);

        await facade.toggleScreenShare();

        expect(facade.state.screenShareAudioActive).toBe(false);
        expect(facade.state.statusLabel).toBe('You are sharing your screen. System audio was not available.');
    });

    it('mixes a display-audio track into existing remote call audio', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        const microphone = new MockRemoteAudioStream();
        const displayAudio = new MockRemoteAudioStream();
        const audio = { play: vi.fn().mockName('play').mockResolvedValue(undefined), pause: vi.fn().mockName('pause'), srcObject: undefined } as unknown as HTMLAudioElement;
        facade.playRemoteAudio({ currentTarget: audio } as unknown as Event);

        connections[0].ontrack?.({ streams: [microphone], track: microphone.track } as unknown as RTCTrackEvent);
        connections[0].ontrack?.({ streams: [displayAudio], track: displayAudio.track } as unknown as RTCTrackEvent);
        await flush();

        expect(facade.state.remoteStream).toBe(microphone as unknown as MediaStream);
        expect(microphone.addTrack).toHaveBeenCalledWith(displayAudio.track as unknown as MediaStreamTrack);
        expect(audio.srcObject).toBe(microphone as unknown as MediaStream);
    });

    it('stops screen sharing when the browser ends the display track', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        connections[0].ontrack?.({ streams: [stream] } as unknown as RTCTrackEvent);

        await facade.toggleScreenShare();
        const track = facade.state.screenShareStream?.getVideoTracks()[0] as unknown as MockScreenTrack;
        track.onended?.(new Event('ended'));
        await flush();

        expect(facade.state.screenShareStream).toBeUndefined();
        expect(vi.mocked(send).mock.calls.some(([event]) => event.type === 'call.signal' && event.payload.signal.type === 'screen-share-stopped')).toBe(true);
    });

    it('does not publish a screen share whose track ends while replaceTrack is pending', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        connections[0].ontrack?.({streams: [stream], track: stream.track} as unknown as RTCTrackEvent);
        const {video: videoSender} = await stoppedDisplaySenders(connections[0]);
        send.mockClear();
        const display = new MockScreenStream();
        (navigator.mediaDevices.getDisplayMedia as Mock).mockResolvedValue(display);
        videoSender.replaceTrack.mockImplementation((track: MediaStreamTrack | null) => {
            videoSender.track = track;
            if (track?.kind === 'video') {
                display.track.readyState = 'ended';
                display.track.onended?.(new Event('ended'));
            }
            return Promise.resolve();
        });

        await facade.toggleScreenShare();

        expect(facade.state.screenShareStream).toBeUndefined();
        expect(facade.state.phase).toBe('active');
        expect(vi.mocked(send).mock.calls.some(([event]) => event.type === 'call.signal' && event.payload.signal.type === 'screen-share-started')).toBe(false);
        expect(display.track.stop).toHaveBeenCalledOnce();
        expect(videoSender.track).toBeNull();
    });

    it('rejects an already-ended captured screen track before installing handlers or publishing share state', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        connections[0].ontrack?.({streams: [stream], track: stream.track} as unknown as RTCTrackEvent);
        const display = new MockScreenStream();
        display.track.readyState = 'ended';
        (navigator.mediaDevices.getDisplayMedia as Mock).mockResolvedValue(display);

        await facade.toggleScreenShare();

        expect(display.track.onended).toBeNull();
        expect(display.track.stop).toHaveBeenCalled();
        expect(facade.state.screenShareStream).toBeUndefined();
        expect(vi.mocked(send).mock.calls.some(([event]) => event.type === 'call.signal' && event.payload.signal.type === 'screen-share-started')).toBe(false);
    });

    it('closes the connection before a timed-out screen-share start can complete late', fakeAsync(async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await tick();
        connections[0].ontrack?.({streams: [stream], track: stream.track} as unknown as RTCTrackEvent);
        const {video: videoSender} = await stoppedDisplaySenders(connections[0]);
        send.mockClear();
        const display = new MockScreenStream();
        (navigator.mediaDevices.getDisplayMedia as Mock).mockResolvedValue(display);
        let finishReplacement: (() => void) | undefined;
        videoSender.replaceTrack.mockImplementation((track: MediaStreamTrack | null) => new Promise<void>(resolve => {
            finishReplacement = () => { videoSender.track = track; resolve(); };
        }));

        const starting = facade.toggleScreenShare();
        await tick();
        await tick(1_501);
        await starting;

        expect(connections[0].close).toHaveBeenCalled();
        expect(facade.state.phase).toBe('error');
        expect(facade.state.screenShareStream).toBeUndefined();
        expect(display.track.stop).toHaveBeenCalled();
        expect(vi.mocked(send).mock.calls.some(([event]) => event.type === 'call.signal' && event.payload.signal.type === 'screen-share-started')).toBe(false);
        finishReplacement?.();
        await flush();
        expect(connections[0].close).toHaveBeenCalledTimes(1);
        expect(facade.state.screenShareStream).toBeUndefined();
        expect(videoSender.track).toBe(display.track as unknown as MediaStreamTrack);
        expect(display.track.stop).toHaveBeenCalled();
    }));

    it('closes the connection before a timed-out screen-share stop can complete late', fakeAsync(async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await tick();
        connections[0].ontrack?.({streams: [stream], track: stream.track} as unknown as RTCTrackEvent);
        const display = new MockScreenStream();
        (navigator.mediaDevices.getDisplayMedia as Mock).mockResolvedValue(display);
        await facade.toggleScreenShare();
        const videoSender = connections[0].getSenders().find(sender => sender.track?.kind === 'video') as unknown as {track: MediaStreamTrack | null; replaceTrack: Mock};
        let finishReplacement: (() => void) | undefined;
        videoSender.replaceTrack.mockImplementation((track: MediaStreamTrack | null) => new Promise<void>(resolve => {
            finishReplacement = () => { videoSender.track = track; resolve(); };
        }));

        const stopping = facade.toggleScreenShare();
        await tick();
        await tick(1_501);
        await stopping;

        expect(connections[0].close).toHaveBeenCalled();
        expect(facade.state.phase).toBe('error');
        expect(facade.state.screenShareStream).toBeUndefined();
        expect(display.track.stop).toHaveBeenCalled();
        finishReplacement?.();
        await flush();
        expect(connections[0].close).toHaveBeenCalledTimes(1);
        expect(facade.state.screenShareStream).toBeUndefined();
        expect(videoSender.track).toBeNull();
    }));

    it('clears the remote screen when the peer stops sharing', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        connections[0].ontrack?.({ streams: [new MockScreenStream()], track: new MockScreenTrack() } as unknown as RTCTrackEvent);
        expect(facade.state.remoteScreenStream).toBeTruthy();

        events.next(signal('call-1', { type: 'screen-share-stopped' }));

        expect(facade.state.remoteScreenStream).toBeUndefined();
    });

    it('restores a reused remote screen track after the peer starts sharing again', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        const remote = new MockScreenStream();
        connections[0].ontrack?.({ streams: [remote], track: remote.track } as unknown as RTCTrackEvent);

        events.next(signal('call-1', { type: 'screen-share-stopped' }));
        expect(facade.state.remoteScreenStream).toBeUndefined();
        expect(remote.track.stop).not.toHaveBeenCalled();

        events.next(signal('call-1', { type: 'screen-share-started' }));

        expect(facade.state.remoteScreenStream).toBe(remote as unknown as MediaStream);
        expect(remote.track.stop).not.toHaveBeenCalled();
    });

    it('ignores irrelevant and malformed call events while retaining its call state', async () => {
        await facade.start('conversation-1', 'peer-1');
        events.next(signal('other-call', { type: 'offer', sdp: 'ignored' }));
        events.next({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.signal', payload: { call_id: 'other-call', signal: { type: 'offer' } } } as MessageSocketEvent);

        expect(facade.state.phase).toBe('outgoing');
        expect(connections).toHaveLength(0);
    });

    it('queues candidates until the remote description is installed', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        events.next(signal('call-1', { type: 'candidate', candidate: { candidate: 'candidate' } }));
        await flush();
        expect(connections[0].addIceCandidate).not.toHaveBeenCalled();
        events.next(signal('call-1', { type: 'offer', sdp: 'offer-sdp' }));
        await flush();

        expect(connections[0].remoteDescription).toEqual({ type: 'offer', sdp: 'offer-sdp' });
        expect(connections[0].addIceCandidate).toHaveBeenCalledWith({ candidate: 'candidate' });
    });

    it('releases the server call when signaling fails and leaves retryable local state', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        events.next(signal('call-1', { type: 'offer', sdp: 'offer-sdp' }));
        await flush();
        connections[0].addIceCandidate.mockRejectedValue(new Error('candidate failed'));
        connections[0].ontrack?.({ streams: [stream] } as unknown as RTCTrackEvent);

        events.next(signal('call-1', { type: 'candidate', candidate: { candidate: 'bad' } }));
        await flush();

        expect(vi.mocked(send).mock.calls.some(([event]) => event.type === 'call.end' && event.payload.call_id === 'call-1')).toBe(true);
        expect(facade.state.phase).toBe('error');
        await facade.start('conversation-1', 'peer-1');
        expect(vi.mocked(send).mock.calls.some(([event]) => event.type === 'call.start')).toBe(true);
    });

    it('ignores a late readiness loss and rejection from a retired call when a new call is starting', async () => {
        await facade.start('conversation-1', 'peer-1');
        const firstRequestID = (lastArgument(send) as {request_id: string}).request_id;
        events.next(ringing());
        facade.end();
        await facade.start('conversation-1', 'peer-1');
        events.next({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.rejected', request_id: firstRequestID, payload: { error: 'busy' } });

        expect(facade.state.phase).toBe('outgoing');
    });

    it('stops a display stream that resolves after the call has been closed', async () => {
        let resolveDisplay: (stream: MediaStream) => void = () => undefined;
        const pendingDisplay = new Promise<MediaStream>(resolve => { resolveDisplay = resolve; });
        (navigator.mediaDevices.getDisplayMedia as Mock).mockReturnValue(pendingDisplay);
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        connections[0].ontrack?.({ streams: [stream] } as unknown as RTCTrackEvent);

        const toggle = facade.toggleScreenShare();
        await flush();
        facade.close();
        const screen = new MockScreenStream(true);
        screen.track.onended = vi.fn();
        if (screen.audioTrack) screen.audioTrack.onended = vi.fn();
        resolveDisplay(screen as unknown as MediaStream);
        await toggle;

        expect(screen.track.stop).toHaveBeenCalledOnce();
        expect(screen.audioTrack?.stop).toHaveBeenCalledOnce();
        expect(screen.track.onended).toBeNull();
        expect(screen.audioTrack?.onended).toBeNull();
        expect(facade.state.phase).toBe('idle');
    });

    it('ignores a display-picker rejection from a retired call', async () => {
        let rejectDisplay: (error: unknown) => void = () => undefined;
        const pendingDisplay = new Promise<MediaStream>((_, reject) => { rejectDisplay = reject; });
        (navigator.mediaDevices.getDisplayMedia as Mock).mockReturnValue(pendingDisplay);
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        connections[0].ontrack?.({ streams: [stream] } as unknown as RTCTrackEvent);

        const toggle = facade.toggleScreenShare();
        await flush();
        facade.close();
        rejectDisplay(new DOMException('picker closed', 'NotReadableError'));
        await toggle;

        expect(facade.state.phase).toBe('idle');
        expect(facade.state.errorLabel).toBeUndefined();
    });

    it('reoffers a polite peer media change after an offer collision', async () => {
        events.next(incoming());
        facade.accept();
        events.next(accepted());
        await flush();
        connections[0].ontrack?.({ streams: [stream] } as unknown as RTCTrackEvent);
        connections[0].signalingState = 'have-local-offer';

        await facade.toggleScreenShare();
        expect(vi.mocked(send).mock.calls.filter(([event]) => event.type === 'call.signal' && event.payload.signal.type === 'offer')).toHaveLength(0);

        events.next(signal('call-1', { type: 'offer', sdp: 'remote-offer' }));
        await flush();

        expect(vi.mocked(send).mock.calls.some(([event]) => event.type === 'call.signal' && event.payload.signal.type === 'answer')).toBe(true);
        expect(vi.mocked(send).mock.calls.filter(([event]) => event.type === 'call.signal' && event.payload.signal.type === 'offer')).toHaveLength(1);
    });
});

class MockStream {
    public readonly track = { kind: 'audio', enabled: true, stop: vi.fn().mockName('stop'), getSettings: () => ({ deviceId: this.deviceID }) };
    public constructor(private readonly deviceID = 'microphone-1') { }
    public getTracks(): MediaStreamTrack[] { return [this.track as unknown as MediaStreamTrack]; }
    public getAudioTracks(): MediaStreamTrack[] { return [this.track as unknown as MediaStreamTrack]; }
}

class MockScreenTrack {
    public readonly kind = 'video';
    public readyState: MediaStreamTrackState = 'live';
    public onended: ((event?: Event) => void) | null = null;
    public readonly stop = vi.fn().mockName('stop').mockImplementation(() => this.onended?.());
    public readonly applyConstraints = vi.fn().mockName('applyConstraints').mockResolvedValue(undefined);
}

class MockScreenStream {
    public readonly track = new MockScreenTrack();
    public readonly audioTrack?: MockRemoteAudioTrack;
    public constructor(withAudio = false) { this.audioTrack = withAudio ? new MockRemoteAudioTrack() : undefined; }
    public getTracks(): MediaStreamTrack[] { return [this.track as unknown as MediaStreamTrack, ...(this.audioTrack ? [this.audioTrack as unknown as MediaStreamTrack] : [])]; }
    public getVideoTracks(): MediaStreamTrack[] { return [this.track as unknown as MediaStreamTrack]; }
    public getAudioTracks(): MediaStreamTrack[] { return this.audioTrack ? [this.audioTrack as unknown as MediaStreamTrack] : []; }
}

class MockRemoteAudioTrack {
    public readonly kind = 'audio';
    public readyState: MediaStreamTrackState = 'live';
    public onended: ((event?: Event) => void) | null = null;
    public readonly stop = vi.fn().mockName('stop').mockImplementation(() => this.onended?.());
}

class MockRemoteAudioStream {
    public readonly track = new MockRemoteAudioTrack();
    private readonly tracks = [this.track];
    public readonly addTrack = vi.fn().mockName('addTrack').mockImplementation((track: MockRemoteAudioTrack) => this.tracks.push(track));
    public readonly removeTrack = vi.fn().mockName('removeTrack').mockImplementation((track: MockRemoteAudioTrack) => this.tracks.splice(this.tracks.indexOf(track), 1));
    public getTracks(): MediaStreamTrack[] { return this.tracks as unknown as MediaStreamTrack[]; }
    public getAudioTracks(): MediaStreamTrack[] { return this.tracks as unknown as MediaStreamTrack[]; }
}

class MockSender {
    public constructor(public track: MediaStreamTrack | null) {}
    public readonly replaceTrack = vi.fn(async (track: MediaStreamTrack | null) => { this.track = track; });
}

class MockPeerConnection {
    public onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null = null;
    public ontrack: ((event: RTCTrackEvent) => void) | null = null;
    public onconnectionstatechange: (() => void) | null = null;
    public connectionState: RTCPeerConnectionState = 'new';
    public signalingState: RTCSignalingState = 'stable';
    public localDescription?: RTCSessionDescriptionInit;
    public remoteDescription?: RTCSessionDescriptionInit;
    public close = vi.fn().mockName('close');
    public constructor(public readonly configuration: RTCConfiguration) { }
    public readonly sender = new MockSender(null);
    private readonly senders = [this.sender];
    private readonly transceivers: RTCRtpTransceiver[] = [];
    public getTransceivers(): RTCRtpTransceiver[] { return this.transceivers; }
    public addTransceiver(track: string | MediaStreamTrack): RTCRtpTransceiver {
        const sender = new MockSender(typeof track === 'string' ? null : track);
        this.senders.push(sender);
        const transceiver = {
            mid: String(this.transceivers.length + 1),
            direction: 'sendrecv',
            receiver: {track: {kind: typeof track === 'string' ? track : track.kind}},
            sender,
        } as unknown as RTCRtpTransceiver;
        this.transceivers.push(transceiver);
        return transceiver;
    }
    public addTrack(track: MediaStreamTrack): RTCRtpSender {
        if (track.kind === 'audio' && this.sender.track === null) {
            this.sender.track = track;
            return this.sender as unknown as RTCRtpSender;
        }
        const sender = new MockSender(track);
        this.senders.push(sender);
        return sender as unknown as RTCRtpSender;
    }
    public getSenders(): MockSender[] { return this.senders; }
    public async createOffer(): Promise<RTCSessionDescriptionInit> { return { type: 'offer', sdp: 'offer-sdp' }; }
    public async createAnswer(): Promise<RTCSessionDescriptionInit> { return { type: 'answer', sdp: 'answer-sdp' }; }
    public async setLocalDescription(description?: RTCSessionDescriptionInit): Promise<void> {
        if (description?.type === 'rollback')
            this.signalingState = 'stable';
        else if (description?.type === 'answer') {
            this.localDescription = description;
            this.signalingState = 'stable';
        }
        else {
            this.localDescription = description || { type: 'offer', sdp: 'offer-sdp' };
            this.signalingState = 'have-local-offer';
        }
    }
    public async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
        this.remoteDescription = description;
        if (description.type === 'offer')
            this.signalingState = 'have-remote-offer';
        else if (description.type === 'answer')
            this.signalingState = 'stable';
    }
    public readonly addIceCandidate = vi.fn().mockName('addIceCandidate').mockResolvedValue(undefined);
}

function incoming(): MessageSocketEvent { return { version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.incoming', payload: callPayload('ringing') }; }
function ringing(): MessageSocketEvent { return { version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.ringing', payload: callPayload('ringing') }; }
function accepted(): MessageSocketEvent { return { version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.accepted', payload: { ...callPayload('active'), ice_servers: [{ urls: ['turn:turn.example.test:3478'], username: 'user', credential: 'credential' }] } }; }
function signal(callID: string, value: CallSignal): MessageSocketEvent { return { version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.signal', payload: { call_id: callID, signal: value } }; }
function callPayload(status: 'ringing' | 'active') { return { call_id: 'call-1', conversation_id: 'conversation-1', caller_id: 'caller-1', recipient_id: 'peer-1', caller_device_id: 'device-1', status, expires_at: '2026-08-05T12:00:00Z' }; }
async function flush(): Promise<void> { for (let index = 0; index < 8; index += 1)
    await Promise.resolve(); }

function lastArgument(mock: Mock): unknown {
    const call = mock.mock.lastCall;
    if (!call) throw new Error('Expected the mock to have been called.');
    return call[0];
}
