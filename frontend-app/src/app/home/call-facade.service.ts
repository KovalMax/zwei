import {audioDeviceLabel, audioDevices, hasAudioOutputSink} from './audio-devices';
import {Injectable, OnDestroy, Optional} from '@angular/core';
import {ClientDiagnosticsService} from '../shared/client-diagnostics.service';
import {MediaDiagnostics} from './media-diagnostics';
import {preferredCapture, readPreference} from '../shared/browser-preferences';
import {BehaviorSubject, Subscription} from 'rxjs';
import {CallAcceptedSocketEvent, CallPayload, CallSignal, CallSignalSocketEvent, CallSocketEvent, ClientSocketEvent, DataProviderService, ICEServer} from './data-provider.service';
import {createRandomID} from '../login/login';
import {CallCamera, CameraState, cameraTransceiver, RemoteCamera, replaceCameraTrack} from './call-camera';

export type CallPhase = 'idle' | 'requesting' | 'outgoing' | 'incoming' | 'connecting' | 'active' | 'ended' | 'error';
export type CallRole = 'caller' | 'recipient';
export type ScreenShareQuality = '360p' | '720p' | '1080p' | '2k';
export interface CallDevice { readonly deviceID: string; readonly label: string; }
const videoInvitation = 'Video call';

export interface CallState extends CameraState {
    readonly video?: boolean;
    readonly phase: CallPhase;
    readonly role?: CallRole;
    readonly callID?: string;
    readonly supportRef?: string;
    readonly conversationID?: string;
    readonly peerID?: string;
    readonly muted: boolean;
    readonly localStream?: MediaStream;
    readonly remoteStream?: MediaStream;
    readonly screenShareStream?: MediaStream;
    readonly remoteScreenStream?: MediaStream;
    readonly remoteCameraStream?: MediaStream;
    readonly cameraReady?: boolean;
    readonly screenShareQuality: ScreenShareQuality;
    readonly screenShareAudioEnabled: boolean;
    readonly screenShareAudioActive: boolean;
    readonly screenShareTransition: boolean;
    readonly audioPlaybackBlocked?: boolean;
    readonly inputDevices?: readonly CallDevice[];
    readonly outputDevices?: readonly CallDevice[];
    readonly selectedInputDeviceID?: string;
    readonly selectedOutputDeviceID?: string;
    readonly outputSelectionSupported?: boolean;
    readonly statusLabel: string;
    readonly errorLabel?: string;
}
type DisplayMediaOptions = DisplayMediaStreamOptions & {
    readonly selfBrowserSurface?: 'include' | 'exclude';
    readonly surfaceSwitching?: 'include' | 'exclude';
    readonly monitorTypeSurfaces?: 'include' | 'exclude';
    readonly systemAudio?: 'include' | 'exclude';
    readonly windowAudio?: 'exclude' | 'window' | 'system';
};
const idleState: CallState = Object.freeze({phase: 'idle', muted: false, screenShareQuality: '720p', screenShareAudioEnabled: false, screenShareAudioActive: false, screenShareTransition: false, statusLabel: 'No active call.'});
const callNoticeDuration = 5_000;
const screenShareDimensions: Record<ScreenShareQuality, {width: number; height: number}> = {
    '360p': {width: 640, height: 360},
    '720p': {width: 1280, height: 720},
    '1080p': {width: 1920, height: 1080},
    '2k': {width: 2560, height: 1440},
};

class ReplaceTrackTimeoutError extends Error {
    public constructor() {
        super('RTCRtpSender.replaceTrack timed out.');
        this.name = 'ReplaceTrackTimeoutError';
    }
}

@Injectable()
export class CallFacade implements OnDestroy {
    private readonly stateSubject = new BehaviorSubject<CallState>(idleState);
    private readonly mediaDiagnostics = new MediaDiagnostics('direct_call');
    private readonly subscription: Subscription;
    private connection?: RTCPeerConnection;
    private readonly camera = new CallCamera();
    private remoteCamera?: RemoteCamera;
    private screenSender?: RTCRtpSender;
    private screenAudioSender?: RTCRtpSender;
    private displayCapture?: MediaStream;
    private pendingSignals: CallSignal[] = [];
    private remoteScreenStream?: MediaStream;
    private remoteScreenSharing = false;
    private signalingChain: Promise<void> = Promise.resolve();
    private readonly pendingRequestGenerations = new Map<string, {generation: number; type: string; createdAt: number}>();
    private readonly retiredCallIDs = new Set<string>();
    private readonly orphanedStartConversations = new Set<string>();
    private pendingCandidates: RTCIceCandidateInit[] = [];
    private remoteDescriptionReady = false;
    private callGeneration = 0;
    private inputOperationQueue: Promise<void> = Promise.resolve();
    private readonly pendingMicrophones = new Set<MediaStream>();
    private localRenegotiationPending = false;
    private remoteAudio?: HTMLAudioElement;
    private dismissTimer?: number;
    private readonly deviceChangeListener = (): void => { void this.refreshDevices(); };
    public readonly state$ = this.stateSubject.asObservable();

    public constructor(private readonly dataProvider: DataProviderService, @Optional() private readonly diagnostics?: ClientDiagnosticsService) {
        this.subscription = new Subscription();
        this.subscription.add(this.dataProvider.getObservable().subscribe(event => { if (event.type.startsWith('call.')) this.handleEvent(event as CallSocketEvent); }));
        this.subscription.add(this.dataProvider.readyChanges.subscribe(ready => {
            if (!ready && ['requesting', 'outgoing', 'incoming', 'connecting', 'active'].includes(this.state.phase)) {
                if (!this.state.callID && this.state.conversationID) {
                    while (this.orphanedStartConversations.size >= 32) {
                        const oldest = this.orphanedStartConversations.values().next();
                        if (oldest.done || oldest.value === undefined) break;
                        this.orphanedStartConversations.delete(oldest.value);
                    }
                    this.orphanedStartConversations.add(this.state.conversationID);
                }
                this.setError('Realtime connection lost. Reconnecting...', this.callGeneration);
            }
        }));
        navigator.mediaDevices?.addEventListener?.('devicechange', this.deviceChangeListener);
    }
    public get state(): CallState { return this.stateSubject.value; }
    public get inputDevices(): readonly CallDevice[] { return this.state.inputDevices || []; }
    public get outputDevices(): readonly CallDevice[] { return this.state.outputDevices || []; }
    public get selectedInputDeviceID(): string { return this.state.selectedInputDeviceID || ''; }
    public get selectedOutputDeviceID(): string { return this.state.selectedOutputDeviceID || ''; }
    public get outputSelectionSupported(): boolean { return this.state.outputSelectionSupported === true; }

    /** Displays a server-revalidated ringing projection only; it never accepts or requests media. */
    public showRecoveredRinging(callID: string, conversationID: string, callerID: string, video = false): void {
        if (!callID || !conversationID || !callerID || !this.canStart()) return;
        this.beginCallGeneration();
        this.clearDismissTimer();
        this.setState({...idleState, phase: 'incoming', role: 'recipient', callID, conversationID, peerID: callerID, video: video === true, muted: false, statusLabel: video === true ? videoInvitation : 'Incoming audio call. Choose Accept to answer.'});
    }

    public get screenShareQuality(): ScreenShareQuality { return this.state.screenShareQuality; }
    public screenShareSupported(): boolean { return typeof navigator.mediaDevices?.getDisplayMedia === 'function'; }
    public setScreenShareAudioEnabled(enabled: boolean): void {
        if (this.state.screenShareStream || this.state.screenShareTransition) return;
        this.setState({...this.state, screenShareAudioEnabled: enabled, screenShareAudioActive: false});
    }

    public async start(conversationID: string, peerID: string, video = false): Promise<void> {
        if (!this.canStart()) return;
        const generation = this.beginCallGeneration();
        this.clearDismissTimer();
        this.setState({...this.state, phase: 'requesting', role: 'caller', callID: undefined, supportRef: undefined, conversationID, peerID, muted: false, statusLabel: 'Requesting microphone access...'});
        const stream = await this.requestMicrophone(undefined, true, generation);
        if (!stream) return;
        if (!this.isCurrentGeneration(generation) || this.state.phase !== 'requesting') { this.stopStream(stream); return; }
        this.videoGeneration = video ? generation : undefined;
        this.setState({...this.state, phase: 'outgoing', role: 'caller', conversationID, peerID, video, muted: false, localStream: stream, statusLabel: video ? 'Calling with video…' : 'Calling...'});
        if (!this.sendRequest({type: 'call.start', request_id: createRandomID(), payload: {conversation_id: conversationID, ...(video ? {video: true} : {})}}, generation)) { this.stopStream(stream); return; }
    }
    public accept(): void {
        const state = this.state;
        if (state.phase !== 'incoming' || !state.callID) return;
        const generation = this.callGeneration;
        this.videoGeneration = state.video === true ? generation : undefined;
        this.setState({...state, phase: 'connecting', statusLabel: 'Connecting call...'});
        if (!this.sendRequest({type: 'call.accept', request_id: createRandomID(), payload: {call_id: state.callID}}, generation)) return;
    }
    public decline(): void { this.sendControl('call.decline', 'Call declined.'); }
    public cancel(): void { this.sendControl('call.cancel', 'Call cancelled.'); }
    public end(): void { this.sendControl('call.end', 'Call ended.'); }
    public toggleMute(): void {
        const state = this.state;
        if (!state.localStream) return;
        const muted = !state.muted;
        state.localStream.getAudioTracks().forEach(track => track.enabled = !muted);
        for (const pending of this.pendingMicrophones) pending.getAudioTracks().forEach(track => track.enabled = !muted);
        this.setState({...state, muted, statusLabel: muted ? 'Microphone muted.' : 'Microphone on.'});
    }
    public async toggleScreenShare(): Promise<void> {
        const {callID, phase, screenShareStream, screenShareTransition} = this.state;
        const connection = this.connection;
        if (screenShareTransition || phase !== 'active' || !connection || !callID) return;
        const generation = this.callGeneration;
        const current = (): boolean => this.ownsConnection(generation, connection, callID);
        this.setState({...this.state, screenShareTransition: true});
        await this.enqueueSignaling(async () => {
            if (!current()) return;
            if (screenShareStream) await this.stopScreenShare(screenShareStream, generation, connection, callID);
            else await this.startScreenShare(generation, connection, callID);
        }).catch(() => {
            if (current()) this.setError('Could not update screen sharing.', generation);
        });
        if (current()) this.setState({...this.state, screenShareTransition: false});
    }
    public async selectScreenShareQuality(quality: ScreenShareQuality): Promise<void> {
        if (!screenShareDimensions[quality]) return;
        const generation = this.callGeneration;
        const connection = this.connection;
        const stream = this.state.screenShareStream;
        const track = stream?.getVideoTracks()[0];
        this.setState({...this.state, screenShareQuality: quality});
        if (!track || typeof track.applyConstraints !== 'function') return;
        try {
            await track.applyConstraints(this.screenShareConstraints(quality));
        } catch {
            if (this.isCurrentGeneration(generation) && this.connection === connection && this.state.screenShareStream === stream) {
                this.setState({...this.state, statusLabel: 'Screen quality could not be changed.'});
            }
        }
    }
    private async startScreenShare(generation: number, connection: RTCPeerConnection, callID: string): Promise<void> {
        if (!this.screenShareSupported()) return;
        const current = (): boolean => this.ownsConnection(generation, connection, callID);
        let stream: MediaStream;
        try {
            const displayOptions: DisplayMediaOptions = {
                video: this.screenShareConstraints(this.state.screenShareQuality),
                audio: this.state.screenShareAudioEnabled,
                selfBrowserSurface: 'include',
                surfaceSwitching: 'include',
                monitorTypeSurfaces: 'include',
                systemAudio: 'include',
                windowAudio: 'system',
            };
            stream = await navigator.mediaDevices.getDisplayMedia(displayOptions);
        } catch (error: unknown) {
            const name = typeof error === 'object' && error !== null && 'name' in error && typeof error.name === 'string' ? error.name : '';
            if (name !== 'AbortError' && name !== 'NotAllowedError' && current()) {
                this.setState({...this.state, statusLabel: 'Screen sharing is unavailable.', errorLabel: 'Screen sharing is unavailable.'}, 'screen_share_failed');
            }
            return;
        }
        if (!current()) {
            this.stopDisplayStream(stream);
            return;
        }
        const track = stream.getVideoTracks()[0];
        if (!track || !this.isTrackLive(track)) {
            this.stopDisplayStream(stream);
            this.setState({...this.state, statusLabel: 'No live screen was selected.'});
            return;
        }
        this.displayCapture = stream;
        const audioTrack = stream.getAudioTracks()[0];
        const liveCapture = (): boolean => this.displayCapture === stream && this.isTrackLive(track) && audioTrack?.readyState !== 'ended';
        const queueStop = (stop: () => Promise<void>, label: string): void => {
            void this.enqueueSignaling(stop).catch(() => {
                if (current()) this.setError(label, generation);
            });
        };
        track.onended = () => {
            if (!current() || this.displayCapture !== stream) return;
            // System audio can outlive the browser's video track and a pending offer.
            this.releaseDisplay(stream);
            if (this.state.screenShareStream === stream) {
                queueStop(() => this.stopScreenShare(stream, generation, connection, callID), 'Screen sharing could not stop.');
            }
        };
        if (audioTrack) {
            audioTrack.onended = () => {
                if (!current() || this.displayCapture !== stream) return;
                if (this.state.screenShareStream !== stream) {
                    this.releaseDisplay(stream);
                    return;
                }
                audioTrack.onended = null;
                queueStop(() => this.stopScreenShareAudio(stream, generation, connection, callID), 'Screen-share audio could not stop.');
            };
        }

        let published = false;
        try {
            // The negotiated first video slot belongs to the camera. Reuse only
            // the sender that was allocated for the presentation.
            if (this.screenSender) await this.replaceTrack(this.screenSender, track);
            else this.screenSender = connection.addTransceiver(track, {direction: 'sendrecv', streams: [stream]}).sender;
            if (!current() || !liveCapture()) return;
            if (audioTrack) {
                if (this.screenAudioSender) await this.replaceTrack(this.screenAudioSender, audioTrack);
                else this.screenAudioSender = connection.addTrack(audioTrack, stream);
                if (!current() || !liveCapture()) return;
            }

            const statusLabel = this.state.screenShareAudioEnabled && !audioTrack ? 'You are sharing your screen. System audio was not available.' : 'You are sharing your screen.';
            published = true;
            this.setState({...this.state, screenShareStream: stream, screenShareAudioActive: Boolean(audioTrack), statusLabel, errorLabel: undefined});
            if (current()) this.sendSignal({type: 'screen-share-started'}, generation, callID);
            await this.createAndSendOffer(generation, connection, callID);
        } catch {
            if (current()) this.setState({...this.state, statusLabel: 'Screen sharing could not start.', errorLabel: 'Screen sharing could not start.'}, 'screen_share_failed');
        } finally {
            if (!published) {
                this.releaseDisplay(stream);
                const {detached, failed} = await this.detachDisplaySenders(current);
                if (current()) {
                    if (failed) this.setError('Screen sharing could not stop.', generation);
                    else if (detached) await this.createAndSendOffer(generation, connection, callID);
                }
            }
        }
    }
    private async stopScreenShare(stream: MediaStream, generation: number, connection: RTCPeerConnection, callID: string): Promise<void> {
        const current = (): boolean => this.ownsConnection(generation, connection, callID);
        if (!current() || this.state.screenShareStream !== stream) return;
        this.releaseDisplay(stream);
        this.setState({...this.state, screenShareStream: undefined, screenShareAudioActive: false, statusLabel: 'Screen sharing stopped.'});
        const {failed} = await this.detachDisplaySenders(current);
        if (!current()) return;
        if (failed) this.setState({...this.state, statusLabel: 'Screen sharing could not stop.'});
        this.sendSignal({type: 'screen-share-stopped'}, generation, callID);
        await this.createAndSendOffer(generation, connection, callID);
    }
    private async detachDisplaySenders(current: () => boolean): Promise<{detached: boolean; failed: boolean}> {
        let detached = false;
        let failed = false;
        for (const sender of [this.screenSender, this.screenAudioSender]) {
            if (!current()) break;
            if (sender?.track) {
                try {
                    await this.replaceTrack(sender, null);
                    detached = true;
                } catch {
                    // A normal rejection leaves the other sender eligible for detach.
                    // A timeout retires the connection, so the next ownership check fails.
                    failed = true;
                }
            }
        }
        return {detached, failed};
    }
    private async stopScreenShareAudio(stream: MediaStream, generation: number, connection: RTCPeerConnection, callID: string): Promise<void> {
        const current = (): boolean => this.ownsConnection(generation, connection, callID);
        if (!current() || this.state.screenShareStream !== stream) return;
        try {
            if (this.screenAudioSender) await this.replaceTrack(this.screenAudioSender, null);
            if (!current()) return;
            this.setState({...this.state, screenShareAudioActive: false, statusLabel: 'Screen sharing continues without system audio.'});
            await this.createAndSendOffer(generation, connection, callID);
        } catch {
            if (current()) this.setState({...this.state, screenShareAudioActive: false, statusLabel: 'System audio could not stop.'});
        }
    }
    private screenShareConstraints(quality: ScreenShareQuality): MediaTrackConstraints {
        const dimensions = screenShareDimensions[quality];
        return {width: {ideal: dimensions.width}, height: {ideal: dimensions.height}, frameRate: {ideal: 30, max: 30}};
    }
    private isTrackLive(track: MediaStreamTrack): boolean { return track.readyState === 'live'; }
    public playRemoteAudio(event: Event): void {
        const audio = event.currentTarget as HTMLAudioElement | null;
        if (!audio) return;
        this.remoteAudio = audio;
        void this.tryPlayRemoteAudio(audio, this.callGeneration);
    }
    public enableRemoteAudio(): void {
        if (this.remoteAudio) void this.tryPlayRemoteAudio(this.remoteAudio, this.callGeneration);
    }

    public playRemoteScreen(event: Event): void {
        const video = event.currentTarget as HTMLVideoElement | null;
        if (!video) return;
        video.autoplay = true;
        video.muted = true;
        if (this.state.remoteScreenStream && video.srcObject !== this.state.remoteScreenStream) video.srcObject = this.state.remoteScreenStream;
        void video.play().catch(() => undefined);
    }

    public selectInputDevice(deviceID: string): Promise<void> {
        const generation = this.callGeneration;
        const queued = this.inputOperationQueue.then(() => this.selectInputDeviceNow(deviceID, generation));
        this.inputOperationQueue = queued.catch(() => undefined);
        return queued;
    }
    private async selectInputDeviceNow(deviceID: string, generation: number): Promise<void> {
        if (!this.isCurrentGeneration(generation) || !deviceID || !this.state.localStream || deviceID === this.selectedInputDeviceID) return;
        if (!window.isSecureContext || typeof navigator.mediaDevices?.getUserMedia !== 'function') return;
        const currentStream = this.state.localStream;
        const connection = this.connection;
        let replacement: MediaStream;
        let sender: RTCRtpSender | undefined;
        let replacing = false;
        try {
            replacement = await navigator.mediaDevices.getUserMedia({audio: {deviceId: {exact: deviceID}}});
        } catch (error: unknown) {
            const label = this.microphoneErrorLabel(error);
            if (this.isCurrentGeneration(generation)) this.setState({...this.state, statusLabel: label, errorLabel: label});
            return;
        }
        if (!this.isCurrentGeneration(generation) || this.connection !== connection) {
            this.stopStream(replacement);
            return;
        }
        const track = replacement.getAudioTracks()[0];
        if (!track) {
            this.stopStream(replacement);
            return;
        }
        track.enabled = !this.state.muted;
        this.pendingMicrophones.add(replacement);
        try {
            sender = connection?.getSenders().find(item => item.track?.kind === 'audio');
            if (!sender) throw new Error('audio sender unavailable');
            replacing = true;
            await this.replaceTrack(sender, track);
            if (!this.isCurrentGeneration(generation) || this.connection !== connection) {
                this.stopStream(replacement);
                return;
            }
            this.stopStream(currentStream);
            this.setState({...this.state, localStream: replacement, selectedInputDeviceID: deviceID, errorLabel: undefined, statusLabel: 'Microphone changed.'});
            await this.refreshDevices(generation).catch(() => undefined);
        } catch (error: unknown) {
            if (!(error instanceof ReplaceTrackTimeoutError) && replacing && sender && this.isCurrentGeneration(generation) && this.connection === connection) {
                const previousTrack = currentStream.getAudioTracks()[0];
                if (previousTrack && previousTrack.readyState !== 'ended') await this.replaceTrack(sender, previousTrack).catch(() => undefined);
            }
            this.stopStream(replacement);
            if (this.isCurrentGeneration(generation)) {
                // A device selection is recoverable UI work, not a call transport
                // failure. Keep the active call and its existing microphone stream.
                this.setState({...this.state, statusLabel: 'Could not change the microphone.', errorLabel: 'Could not change the microphone.'});
            }
        } finally {
            this.pendingMicrophones.delete(replacement);
        }
    }

    public async selectOutputDevice(deviceID: string): Promise<void> {
        const generation = this.callGeneration;
        const audio = this.remoteAudio;
        this.setState({...this.state, selectedOutputDeviceID: deviceID});
        if (!audio) return;
        if (!(await this.applyOutputDevice(audio, deviceID, generation)) || !this.isCurrentGeneration(generation)) return;
        this.setState({...this.state, selectedOutputDeviceID: deviceID, outputSelectionSupported: true, errorLabel: undefined, statusLabel: 'Speaker changed.'});
    }
    public close(): void {
        this.mediaDiagnostics.clear();
        this.clearDismissTimer();
        const state = this.state;
        if (state.callID) {
            const type = state.phase === 'incoming' ? 'call.decline' : state.phase === 'outgoing' ? 'call.cancel' : 'call.end';
            this.dataProvider.send({type, request_id: createRandomID(), payload: {call_id: state.callID}});
        }
        this.invalidateCallGeneration();
        this.cleanup(); this.subscription.unsubscribe(); this.setState(idleState);
        navigator.mediaDevices?.removeEventListener?.('devicechange', this.deviceChangeListener);
    }
    public ngOnDestroy(): void { this.close(); }

    private handleEvent(event: CallSocketEvent): void {
        if (event.type === 'call.recovered') return;
        if (event.type === 'call.rejected') {
            this.prunePendingRequests();
            const request = event.request_id ? this.pendingRequestGenerations.get(event.request_id) : undefined;
            if (event.request_id) this.pendingRequestGenerations.delete(event.request_id);
            if (request && this.isCurrentGeneration(request.generation)) {
                if (event.payload.support_ref) this.setState({...this.state, supportRef: event.payload.support_ref});
                this.setError(this.rejectionLabel(event.payload.error), request.generation);
            }
            return;
        }
        if (event.type === 'call.incoming') {
            if (!this.isRetiredCall(event.payload.call_id)) this.handleIncoming(event.payload);
            return;
        }
        if (event.type === 'call.accepted') {
            if (this.isRetiredCall(event.payload.call_id)) return;
            // The recipient may accept after the server has reserved the call but before
            // this socket has rendered its preceding ringing event.  The outgoing
            // generation is the only safe pre-publication correlation available on
            // the v1 event contract; never adopt an accepted event outside it.
            if (this.state.callID === undefined && this.canAdoptEarlyAccepted(event.payload)) {
                this.clearPendingRequests(this.callGeneration, 'call.start');
                this.setState({...this.state, callID: event.payload.call_id, supportRef: event.payload.support_ref, statusLabel: 'Connecting call...'});
            }
            if (this.state.callID !== event.payload.call_id) return;
            this.enqueueSignaling(() => this.handleAccepted(event)).catch(() => {
                if (this.matches(event.payload.call_id)) this.setError('Could not connect the audio call.', this.callGeneration);
            });
            return;
        }
        if (event.type === 'call.signal') {
            if (this.isRetiredCall(event.payload.call_id)) return;
            if (event.payload.signal.type === 'screen-share-started' || event.payload.signal.type === 'screen-share-stopped') {
                this.handleScreenLifecycleSignal(event);
                return;
            }
            this.enqueueSignaling(() => this.handleSignal(event)).catch(() => {
                if (this.matches(event.payload.call_id)) this.setError('Could not process call signaling.', this.callGeneration);
            });
            return;
        }
        if (event.type === 'call.ringing' && this.state.callID === undefined && this.state.role === 'caller' && this.state.phase === 'outgoing' && this.state.conversationID === event.payload.conversation_id && !this.isRetiredCall(event.payload.call_id)) {
            this.orphanedStartConversations.delete(event.payload.conversation_id);
            this.clearPendingRequests(this.callGeneration, 'call.start');
            this.setState({...this.state, callID: event.payload.call_id, supportRef: event.payload.support_ref, statusLabel: 'Ringing...'});
            return;
        }
        if (event.type === 'call.ringing' && this.orphanedStartConversations.delete(event.payload.conversation_id)) {
            this.dataProvider.send({type: 'call.cancel', request_id: createRandomID(), payload: {call_id: event.payload.call_id}});
            return;
        }
        if (this.isRetiredCall(event.payload.call_id)) return;
        if (!this.matches(event.payload.call_id)) return;
        if (event.type === 'call.declined' || event.type === 'call.ended') {
            if (event.payload.support_ref) this.setState({...this.state, supportRef: event.payload.support_ref});
            this.terminal(event.type === 'call.declined' ? 'Call declined.' : this.state.phase === 'outgoing' ? 'No answer.' : 'Call ended.', this.callGeneration);
        }
    }
    private handleIncoming(payload: CallPayload): void {
        if (!this.canStart()) { this.dataProvider.send({type: 'call.decline', request_id: createRandomID(), payload: {call_id: payload.call_id}}); return; }
        this.clearDismissTimer();
        const video = payload.video === true;
        this.setState({...this.state, phase: 'incoming', role: 'recipient', callID: payload.call_id, supportRef: payload.support_ref, conversationID: payload.conversation_id, peerID: payload.caller_id, video, muted: false, statusLabel: video ? videoInvitation : 'Incoming audio call.'});
    }
    private async handleAccepted(event: CallAcceptedSocketEvent): Promise<void> {
        const generation = this.callGeneration;
        const state = this.state;
        if (this.connection || state.callID !== event.payload.call_id || (state.role === 'recipient' && state.phase !== 'connecting')) return;
        this.clearPendingRequests(generation, 'call.accept');
        let localStream = state.localStream;
        if (state.role === 'recipient') {
            localStream = await this.requestMicrophone(undefined, true, generation);
            if (!localStream) {
                return;
            }
        }
        if (!this.isCurrentGeneration(generation) || this.state.callID !== event.payload.call_id || !localStream || !this.createConnection(event.payload.ice_servers, localStream, generation, event.payload.call_id)) {
            if (localStream && localStream !== state.localStream) this.stopStream(localStream);
            return;
        }
        this.setState({...this.state, phase: 'connecting', callID: event.payload.call_id, supportRef: event.payload.support_ref || this.state.supportRef, conversationID: event.payload.conversation_id, peerID: this.peerFor(event.payload), localStream, statusLabel: 'Connecting call...'});
        for (const signal of this.pendingSignals.splice(0)) await this.applySignal(signal);
        if (this.state.role === 'caller') {
            await this.createAndSendOffer(generation, this.connection, event.payload.call_id);
        }
    }
    private async handleSignal(event: CallSignalSocketEvent): Promise<void> {
        if (!this.matches(event.payload.call_id)) return;
        if (!this.connection) { this.pendingSignals.push(event.payload.signal); return; }
        await this.applySignal(event.payload.signal);
    }

    public async toggleCamera(): Promise<void> {
        const connection = this.connection;
        const generation = this.callGeneration;
        const callID = this.state.callID;
        if (!connection || !callID || this.state.phase !== 'active' || !this.state.cameraReady) return;
        const current = (): boolean => this.isCurrentGeneration(generation) && this.connection === connection;
        await this.camera.toggle(
            state => { if (current()) this.setState({...this.state, ...state}); },
            async track => {
                if (!current()) return;
                const sender = cameraTransceiver(connection)?.sender;
                if (!sender) throw new Error('Camera sender unavailable');
                if (!track) this.sendSignal({type: 'camera-stopped'}, generation, callID);
                await replaceCameraTrack(sender, track);
                if (track && current()) this.sendSignal({type: 'camera-started'}, generation, callID);
            },
        );
    }

    private handleScreenLifecycleSignal(event: CallSignalSocketEvent): void {
        if (!this.matches(event.payload.call_id)) return;
        if (event.payload.signal.type === 'screen-share-stopped') {
            this.remoteScreenSharing = false;
            this.clearRemoteScreen();
            return;
        }
        if (event.payload.signal.type === 'screen-share-started') {
            this.remoteScreenSharing = true;
            this.restoreRemoteScreen();
        }
    }

    private clearRemoteScreen(): void {
        this.setState({...this.state, remoteScreenStream: undefined});
    }
    private restoreRemoteScreen(): void {
        if (this.remoteScreenSharing && this.remoteScreenStream) this.setState({...this.state, remoteScreenStream: this.remoteScreenStream});
    }
    private async applySignal(signal: CallSignal): Promise<void> {
        const connection = this.connection;
        const generation = this.callGeneration;
        const callID = this.state.callID;
        if (!connection || !callID) return;
        if (signal.type === 'camera-started' || signal.type === 'camera-stopped') {
            this.remoteCamera?.setEnabled(signal.type === 'camera-started');
            return;
        }
        if (signal.type === 'candidate') {
            if (!this.remoteDescriptionReady) {
                this.pendingCandidates.push(signal.candidate as RTCIceCandidateInit);
                return;
            }
            try {
                await connection.addIceCandidate(signal.candidate as RTCIceCandidateInit);
            } catch {
                if (this.isCurrentGeneration(generation)) this.setError('Could not connect the audio call.', generation);
            }
            return;
        }
        try {
            if (signal.type === 'offer') {
                const offerCollision = connection.signalingState !== 'stable';
                if (offerCollision && !this.isPolite()) return;
                if (offerCollision) {
                    this.localRenegotiationPending = true;
                    await connection.setLocalDescription({type: 'rollback'});
                }
                await connection.setRemoteDescription({type: 'offer', sdp: signal.sdp});
                const camera = cameraTransceiver(connection);
                if (camera) camera.direction = 'sendrecv';
                this.remoteDescriptionReady = true;
                await this.flushPendingCandidates(connection, generation);
                const answer = await connection.createAnswer();
                if (answer.type !== 'answer' || typeof answer.sdp !== 'string') throw new Error('answer unavailable');
                await connection.setLocalDescription(answer);
                this.sendSignal({type: 'answer', sdp: answer.sdp}, generation, callID);
                if (camera && this.connection === connection) this.setState({...this.state, cameraReady: true});
                this.restoreRemoteScreen();
                if (this.localRenegotiationPending) {
                    this.localRenegotiationPending = false;
                    await this.createAndSendOffer(generation, connection, callID);
                }
            }
            else if (signal.type === 'answer') {
                if (connection.signalingState !== 'have-local-offer') return;
                await connection.setRemoteDescription({type: 'answer', sdp: signal.sdp});
                if (this.connection === connection && cameraTransceiver(connection)) this.setState({...this.state, cameraReady: true});
                this.remoteDescriptionReady = true;
                await this.flushPendingCandidates(connection, generation);
                if (this.localRenegotiationPending) {
                    this.localRenegotiationPending = false;
                    await this.createAndSendOffer(generation, connection, callID);
                }
            }
        } catch {
            if (this.isCurrentGeneration(generation)) this.setError('Could not connect the audio call.', generation);
        }
    }
    private async flushPendingCandidates(connection: RTCPeerConnection, generation: number): Promise<void> {
        const candidates = this.pendingCandidates.splice(0);
        for (const candidate of candidates) {
            if (!this.isCurrentGeneration(generation) || this.connection !== connection) return;
            await connection.addIceCandidate(candidate);
        }
    }
    private createConnection(iceServers: ICEServer[], localStream: MediaStream, generation: number, callID: string): boolean {
        try {
            const connection = new RTCPeerConnection({iceServers});
            this.connection = connection;
            this.remoteDescriptionReady = false;
            this.pendingCandidates = [];
            localStream.getTracks().forEach(track => connection.addTrack(track, localStream));
            if (this.state.role === 'caller') connection.addTransceiver('video', {direction: 'sendrecv'});
            const remoteCamera = new RemoteCamera(remoteCameraStream => {
                if (this.isCurrentGeneration(generation) && this.connection === connection) {
                    this.setState({...this.state, remoteCameraStream});
                }
            });
            this.remoteCamera = remoteCamera;
            connection.onicecandidate = event => { if (event.candidate && this.isCurrentGeneration(generation) && this.connection === connection) this.sendSignal({type: 'candidate', candidate: event.candidate.toJSON()}, generation, callID); };
            connection.ontrack = event => {
                if (!this.isCurrentGeneration(generation) || this.connection !== connection || this.state.callID !== callID) return;
                if (event.transceiver && event.transceiver === cameraTransceiver(connection)) {
                    remoteCamera.receive(event.track);
                    return;
                }
                const remoteStream = event.streams[0] || new MediaStream([event.track]);
                if (event.track?.kind === 'video') {
                    this.remoteScreenStream = remoteStream;
                    this.remoteScreenSharing = true;
                    event.track.onended = () => {
                        if (this.remoteScreenStream === remoteStream) {
                            this.remoteScreenStream = undefined;
                            this.remoteScreenSharing = false;
                            this.clearRemoteScreen();
                        }
                    };
                    this.setState({...this.state, remoteScreenStream: remoteStream});
                    return;
                }
                const combinedAudioStream = this.mergeRemoteAudioStream(remoteStream, event.track);
                this.setState({...this.state, remoteStream: combinedAudioStream, audioPlaybackBlocked: false, phase: 'active', statusLabel: this.state.video ? 'Call connected.' : 'Audio call connected.'});
                if (this.remoteAudio) {
                    this.remoteAudio.srcObject = combinedAudioStream;
                    void this.tryPlayRemoteAudio(this.remoteAudio, generation);
                }
            };
            connection.onconnectionstatechange = () => {
                if (this.isCurrentGeneration(generation) && this.connection === connection && connection.connectionState === 'failed') this.setError('Could not connect the audio call.', generation);
            };
            return true;
        } catch { this.setError('Audio calls are not supported by this browser.'); return false; }
    }
    private mergeRemoteAudioStream(incoming: MediaStream, track: MediaStreamTrack): MediaStream {
        const current = this.state.remoteStream;
        if (!current || current === incoming || typeof current.addTrack !== 'function') return incoming;
        if (!current.getAudioTracks().includes(track)) current.addTrack(track);
        track.onended = () => {
            if (this.state.remoteStream === current) current.removeTrack(track);
        };
        return current;
    }
    private async createAndSendOffer(generation: number, connection: RTCPeerConnection | undefined, callID: string): Promise<void> {
        if (!connection || !this.ownsConnection(generation, connection, callID) || connection.signalingState === 'closed') return;
        if (connection.signalingState !== 'stable') {
            this.localRenegotiationPending = true;
            return;
        }
        try {
            await connection.setLocalDescription();
            if (!this.ownsConnection(generation, connection, callID)) return;
            const offer = connection.localDescription;
            if (offer?.type !== 'offer' || typeof offer.sdp !== 'string') throw new Error('offer unavailable');
            this.sendSignal({type: 'offer', sdp: offer.sdp}, generation, callID);
        } catch {
            if (this.ownsConnection(generation, connection, callID)) this.setError('Could not update the call media.', generation);
        }
    }
    private async requestMicrophone(deviceID?: string, endCallOnError = true, generation = this.callGeneration): Promise<MediaStream | undefined> {
        if (!window.isSecureContext) return this.microphoneFailure('Microphone access requires a secure HTTPS connection.', endCallOnError, generation);
        if (typeof navigator.mediaDevices?.getUserMedia !== 'function') return this.microphoneFailure('This browser does not support microphone access.', endCallOnError, generation);
        try {
            const stream = await navigator.mediaDevices.getUserMedia({audio: deviceID ? {deviceId: {exact: deviceID}} : preferredCapture('audioinput') ?? true});
            if (!this.isCurrentGeneration(generation)) {
                this.stopStream(stream);
                return undefined;
            }
            const track = stream.getAudioTracks()[0];
            this.setState({...this.state, selectedInputDeviceID: track?.getSettings().deviceId || deviceID,
                selectedOutputDeviceID: this.state.selectedOutputDeviceID || readPreference('audiooutput') || undefined});
            void this.refreshDevices(generation);
            return stream;
        } catch (error: unknown) {
            return this.microphoneFailure(this.microphoneErrorLabel(error), endCallOnError, generation);
        }
    }
    private microphoneFailure(label: string, endCall: boolean, generation: number): undefined {
        if (!this.isCurrentGeneration(generation)) return undefined;
        if (endCall) this.setError(label, generation);
        else this.setState({...this.state, statusLabel: label, errorLabel: label});
        return undefined;
    }
    private microphoneErrorLabel(error: unknown): string {
        const name = typeof error === 'object' && error !== null && 'name' in error && typeof error.name === 'string' ? error.name : '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') return 'Microphone permission was denied. Allow microphone access for this site and try again.';
        if (name === 'SecurityError') return 'Microphone access is blocked by browser security settings.';
        if (name === 'NotFoundError') return 'No microphone was found. Connect a microphone and try again.';
        if (name === 'NotReadableError' || name === 'AbortError') return 'The microphone is unavailable. Close other apps using it and try again.';
        return 'Microphone access is unavailable. Check the browser permission and microphone, then try again.';
    }
    private terminal(label: string, generation: number): void {
        if (!this.isCurrentGeneration(generation)) return;
        this.retireCurrentCall();
        this.invalidateCallGeneration();
        this.cleanup();
        this.setState({phase: 'ended', supportRef: this.state.supportRef, muted: false, screenShareQuality: this.state.screenShareQuality, screenShareAudioEnabled: this.state.screenShareAudioEnabled, screenShareAudioActive: false, screenShareTransition: false, statusLabel: label});
        this.dismissNotice();
    }
    private setError(label: string, generation = this.callGeneration): void {
        if (!this.isCurrentGeneration(generation)) return;
        const callID = this.state.callID;
        if (callID && this.state.phase !== 'requesting') {
            const type = this.state.phase === 'incoming' ? 'call.decline' : 'call.end';
            this.dataProvider.send({type, request_id: createRandomID(), payload: {call_id: callID}});
        }
        this.retireCurrentCall();
        this.invalidateCallGeneration();
        this.cleanup();
        this.setState({phase: 'error', supportRef: this.state.supportRef, muted: false, screenShareQuality: this.state.screenShareQuality, screenShareAudioEnabled: this.state.screenShareAudioEnabled, screenShareAudioActive: false, screenShareTransition: false, statusLabel: label, errorLabel: label});
        this.dismissNotice();
    }
    private async tryPlayRemoteAudio(audio: HTMLAudioElement, generation: number): Promise<void> {
        try {
            if (!this.isCurrentGeneration(generation)) return;
            if (this.state.remoteStream && audio.srcObject !== this.state.remoteStream) audio.srcObject = this.state.remoteStream;
            audio.autoplay = true;
            audio.muted = false;
            audio.volume = 1;
            if (this.outputSelectionSupported && this.selectedOutputDeviceID) await this.applyOutputDevice(audio, this.selectedOutputDeviceID, generation);
            await audio.play();
            if (!this.isCurrentGeneration(generation)) return;
            this.setState({...this.state, audioPlaybackBlocked: false, statusLabel: 'Audio call connected.'});
        } catch (error: unknown) {
            if (!this.isCurrentGeneration(generation)) return;
            const name = typeof error === 'object' && error !== null && 'name' in error && typeof error.name === 'string' ? error.name : '';
            if (name === 'NotAllowedError') this.setState({...this.state, audioPlaybackBlocked: true, statusLabel: 'Audio connected. Enable sound to hear the call.'});
            else this.setState({...this.state, statusLabel: 'Audio connected, but speaker playback failed.'});
        }
    }
    private async applyOutputDevice(audio: HTMLAudioElement, deviceID: string, generation = this.callGeneration): Promise<boolean> {
        if (!this.isCurrentGeneration(generation)) return false;
        if (!hasAudioOutputSink(audio)) {
            if (this.isCurrentGeneration(generation)) this.setState({...this.state, outputSelectionSupported: false, statusLabel: 'This browser does not support speaker selection.'});
            return false;
        }
        try {
            await audio.setSinkId(deviceID);
            return this.isCurrentGeneration(generation);
        } catch {
            if (this.isCurrentGeneration(generation)) this.setState({...this.state, outputSelectionSupported: true, statusLabel: 'Could not change the speaker.'});
            return false;
        }
    }
    private async refreshDevices(generation = this.callGeneration): Promise<void> {
        if (typeof navigator.mediaDevices?.enumerateDevices !== 'function') return;
        try {
            const devices = await navigator.mediaDevices.enumerateDevices();
            if (!this.isCurrentGeneration(generation)) return;
            const audio = audioDevices(devices);
            const option = (device: MediaDeviceInfo) => ({deviceID: device.deviceId, label: audioDeviceLabel(device)});
            const inputDevices = audio.inputDevices.map(option);
            const outputDevices = audio.outputDevices.map(option);
            const outputSelectionSupported = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
            const selectedInputDeviceID = inputDevices.some(device => device.deviceID === this.selectedInputDeviceID) ? this.selectedInputDeviceID : inputDevices[0]?.deviceID;
            const selectedOutputDeviceID = outputSelectionSupported && outputDevices.some(device => device.deviceID === this.selectedOutputDeviceID) ? this.selectedOutputDeviceID : undefined;
            this.setState({...this.state, inputDevices, outputDevices, selectedInputDeviceID, selectedOutputDeviceID, outputSelectionSupported});
        } catch {
            // Device enumeration is best-effort; active media tracks remain usable.
        }
    }
    private cleanup(): void {
        this.camera.reset();
        this.remoteCamera = undefined;
        this.stopStream(this.state.localStream);
        this.connection?.close();
        this.releaseDisplay();
        for (const pending of this.pendingMicrophones) this.stopStream(pending);
        this.pendingMicrophones.clear();
        this.connection = undefined;
        this.screenSender = undefined;
        this.screenAudioSender = undefined;
        this.remoteScreenStream = undefined;
        this.remoteScreenSharing = false;
        this.pendingSignals = [];
        this.pendingCandidates = [];
        this.remoteDescriptionReady = false;
        this.localRenegotiationPending = false;
        this.remoteAudio?.pause();
        if (this.remoteAudio) this.remoteAudio.srcObject = null;
        this.remoteAudio = undefined;
    }
    private releaseDisplay(stream = this.displayCapture): void {
        if (!stream || this.displayCapture !== stream) return;
        this.displayCapture = undefined;
        this.stopDisplayStream(stream);
    }
    private stopDisplayStream(stream: MediaStream): void {
        stream.getTracks().forEach(track => {
            track.onended = null;
            track.stop();
        });
    }
    private stopStream(stream?: MediaStream): void { stream?.getTracks().forEach(track => track.stop()); }
    private async replaceTrack(sender: RTCRtpSender, track: MediaStreamTrack | null): Promise<void> {
        let timeout: number | undefined;
        const ownerConnection = this.connection;
        const ownerGeneration = this.callGeneration;
        try {
            await Promise.race([
                sender.replaceTrack(track),
                new Promise<never>((_resolve, reject) => {
                    timeout = window.setTimeout(() => {
                        const error = new ReplaceTrackTimeoutError();
                        // replaceTrack cannot be cancelled. Retire the owning peer
                        // connection before the caller releases any captured track.
                        if (ownerConnection && this.connection === ownerConnection && this.isCurrentGeneration(ownerGeneration)) {
                            this.setError('Call ended because media could not be updated safely.', ownerGeneration);
                        }
                        reject(error);
                    }, 1_500);
                }),
            ]);
        } finally {
            if (timeout !== undefined) window.clearTimeout(timeout);
        }
    }
    private dismissNotice(): void {
        this.clearDismissTimer();
        this.dismissTimer = window.setTimeout(() => { this.dismissTimer = undefined; this.setState(idleState); }, callNoticeDuration);
    }
    private clearDismissTimer(): void { window.clearTimeout(this.dismissTimer); this.dismissTimer = undefined; }
    private canStart(): boolean { return ['idle', 'ended', 'error'].includes(this.state.phase); }
    private canAdoptEarlyAccepted(payload: CallPayload): boolean {
        const state = this.state;
        return state.phase === 'outgoing' && state.role === 'caller' && state.conversationID === payload.conversation_id &&
            Boolean(state.localStream) && [...this.pendingRequestGenerations.values()].some(request => request.generation === this.callGeneration && request.type === 'call.start');
    }
    private matches(callID: string): boolean { return this.state.callID === callID; }
    private ownsConnection(generation: number, connection: RTCPeerConnection, callID: string): boolean {
        return this.isCurrentGeneration(generation) && this.connection === connection && this.matches(callID);
    }
    private isCurrentGeneration(generation: number): boolean { return generation === this.callGeneration; }
    private beginCallGeneration(): number {
        this.callGeneration += 1;
        this.inputOperationQueue = Promise.resolve();
        this.pendingRequestGenerations.clear();
        this.signalingChain = Promise.resolve();
        return this.callGeneration;
    }
    private invalidateCallGeneration(): void {
        this.callGeneration += 1;
        this.inputOperationQueue = Promise.resolve();
        this.pendingRequestGenerations.clear();
        this.signalingChain = Promise.resolve();
        this.pendingCandidates = [];
        this.remoteDescriptionReady = false;
        this.localRenegotiationPending = false;
    }
    private retireCurrentCall(): void {
        const callID = this.state.callID;
        if (!callID) return;
        this.retiredCallIDs.add(callID);
        while (this.retiredCallIDs.size > 32) {
            const oldest = this.retiredCallIDs.values().next();
            if (oldest.done || oldest.value === undefined) break;
            this.retiredCallIDs.delete(oldest.value);
        }
    }
    private isRetiredCall(callID: string): boolean { return this.retiredCallIDs.has(callID); }
    private clearPendingRequests(generation: number, type?: string): void {
        for (const [requestID, request] of this.pendingRequestGenerations) {
            if (request.generation === generation && (!type || request.type === type)) this.pendingRequestGenerations.delete(requestID);
        }
    }
    private sendRequest(event: ClientSocketEvent, generation: number): boolean {
        if (!this.isCurrentGeneration(generation)) return false;
        this.prunePendingRequests();
        if ('request_id' in event) this.pendingRequestGenerations.set(event.request_id, {generation, type: event.type, createdAt: Date.now()});
        if (this.dataProvider.send(event)) return true;
        if ('request_id' in event) this.pendingRequestGenerations.delete(event.request_id);
        this.setError('The secure connection is unavailable.', generation);
        return false;
    }
    private prunePendingRequests(now = Date.now()): void {
        for (const [requestID, request] of this.pendingRequestGenerations) {
            const lifetime = request.type === 'call.signal' ? 15_000 : 60_000;
            if (now - request.createdAt > lifetime) this.pendingRequestGenerations.delete(requestID);
        }
        while (this.pendingRequestGenerations.size > 128) {
            const oldest = this.pendingRequestGenerations.keys().next();
            if (oldest.done || oldest.value === undefined) break;
            this.pendingRequestGenerations.delete(oldest.value);
        }
    }
    private enqueueSignaling(operation: () => Promise<void>): Promise<void> {
        const next = this.signalingChain.then(operation);
        this.signalingChain = next.catch(() => undefined);
        return next;
    }
    private isPolite(): boolean { return this.state.role === 'recipient'; }
    private sendSignal(signal: CallSignal, generation = this.callGeneration, callID = this.state.callID): void {
        if (!callID || !this.isCurrentGeneration(generation)) return;
        this.sendRequest({type: 'call.signal', request_id: createRandomID(), payload: {call_id: callID, signal}}, generation);
    }
    private sendControl(type: 'call.decline' | 'call.cancel' | 'call.end', label: string): void {
        const generation = this.callGeneration;
        const callID = this.state.callID;
        if (callID && !this.sendRequest({type, request_id: createRandomID(), payload: {call_id: callID}}, generation)) return;
        this.terminal(label, generation);
    }
    private peerFor(payload: CallPayload): string { return this.state.role === 'caller' ? payload.recipient_id : payload.caller_id; }
    private rejectionLabel(error: string): string { const value = error.toLowerCase(); return value.includes('busy') ? 'The recipient is busy.' : value.includes('answer') || value.includes('timeout') ? 'No answer.' : 'Call unavailable.'; }
    private videoGeneration?: number;
    private setState(state: CallState, failure: 'call_failed' | 'screen_share_failed' = 'call_failed'): void {
        this.mediaDiagnostics.update(this.diagnostics, state.phase,
            state.phase === 'connecting' || (state.phase === 'active' && !state.remoteStream), state.supportRef);
        const previous = this.state;
        const outcome = state.cameraError && state.cameraError !== previous.cameraError ? 'camera_failed'
            : state.audioPlaybackBlocked && !previous.audioPlaybackBlocked ? 'playback_blocked'
            : state.errorLabel && state.errorLabel !== previous.errorLabel ? failure : undefined;
        if (outcome) this.diagnostics?.beginAttempt()('direct_call', outcome, 0, undefined, state.supportRef);
        this.stateSubject.next(Object.freeze({...state}));
        if (this.videoGeneration === this.callGeneration && this.state.phase === 'active' && this.state.cameraReady) {
            this.videoGeneration = undefined;
            void this.toggleCamera();
        }
    }
}
