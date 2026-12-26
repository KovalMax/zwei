import {preferredCapture} from '../shared/browser-preferences';

/** The group initial offer reserves its presentation slot before its camera slot. */
export function cameraTransceiver(connection: RTCPeerConnection, kind: 'direct' | 'group' = 'direct'): RTCRtpTransceiver | undefined {
    const sdp = connection.remoteDescription?.sdp ?? connection.localDescription?.sdp;
    const video = sdp?.split(/^m=/m).filter(section => section.startsWith('video '))[kind === 'direct' ? 0 : 1];
    const mid = video?.match(/^a=mid:([^\r\n]+)$/m)?.[1];
    return mid === undefined ? undefined : connection.getTransceivers().find(item => item.mid === mid && item.receiver.track.kind === 'video');
}

export async function replaceCameraTrack(sender: RTCRtpSender, track: MediaStreamTrack | null): Promise<void> {
    let timeout: number | undefined;
    try {
        await Promise.race([
            sender.replaceTrack(track),
            new Promise<never>((_resolve, reject) => {
                timeout = window.setTimeout(() => reject(new Error('Camera sender update timed out.')), 1_500);
            }),
        ]);
    } finally {
        window.clearTimeout(timeout);
    }
}

export class RemoteCamera {
    private enabled = false;
    private stream?: MediaStream;
    private track?: MediaStreamTrack;

    public constructor(private readonly publish: (stream?: MediaStream) => void) {}

    public get visibleStream(): MediaStream | undefined {
        return this.enabled && this.track?.readyState === 'live' && !this.track.muted ? this.stream : undefined;
    }

    public setEnabled(enabled: boolean): void {
        this.enabled = enabled;
        this.update();
    }

    public receive(track: MediaStreamTrack): void {
        this.track = track;
        this.stream = new MediaStream([track]);
        const update = (): void => { if (this.track === track) this.update(); };
        track.addEventListener('unmute', update);
        track.addEventListener('mute', update);
        track.addEventListener('ended', update, {once: true});
        this.update();
    }

    private update(): void {
        this.publish(this.visibleStream);
    }
}

export interface CameraState {
    readonly cameraStream?: MediaStream;
    readonly cameraPending?: boolean;
    readonly cameraError?: string;
}

/** Owns one local capture, even when it is sent to multiple group peers. */
export class CallCamera {
    private generation = 0;
    private stream?: MediaStream;
    private pending = false;

    public get track(): MediaStreamTrack | null {
        const track = this.stream?.getVideoTracks()[0];
        return track?.readyState === 'live' ? track : null;
    }

    public async toggle(
        publish: (state: CameraState) => void,
        send: (track: MediaStreamTrack | null) => Promise<void>,
    ): Promise<void> {
        if (this.pending) return;
        const generation = this.generation;
        if (this.stream) {
            await this.stop(publish, send);
            return;
        }
        this.pending = true;
        publish({cameraPending: true, cameraError: undefined});
        let attemptedSend = false;
        try {
            const stream = await navigator.mediaDevices.getUserMedia({
                audio: false,
                video: {...preferredCapture('videoinput'), width: {ideal: 1280, max: 1280}, height: {ideal: 720, max: 720}, frameRate: {ideal: 40, max: 40}},
            });
            if (generation !== this.generation) {
                stream.getTracks().forEach(track => track.stop());
                return;
            }
            this.stream = stream;
            const track = this.track;
            if (!track) throw new Error('No live camera track');
            track.addEventListener('ended', () => {
                if (!this.pending && this.stream === stream) void this.stop(publish, send);
            }, {once: true});
            attemptedSend = true;
            await send(track);
            if (generation !== this.generation) return;
            if (this.track !== track) throw new Error('Camera stopped during startup');
            publish({cameraStream: stream, cameraPending: false});
        } catch (error: unknown) {
            if (generation !== this.generation) return;
            const denied = error instanceof DOMException && error.name === 'NotAllowedError';
            const message = denied ? 'Camera permission was denied. Allow camera access for this site and try again.'
                : 'Could not turn on your camera. Check that it is connected and available, then try again.';
            this.release();
            if (attemptedSend) await send(null).catch(() => undefined);
            if (generation === this.generation) publish({cameraStream: undefined, cameraPending: false, cameraError: message});
        } finally {
            if (generation === this.generation) this.pending = false;
        }
    }

    public reset(): void {
        this.generation++;
        this.pending = false;
        this.release();
    }

    private async stop(publish: (state: CameraState) => void, send: (track: null) => Promise<void>): Promise<void> {
        const generation = this.generation;
        this.pending = true;
        this.release();
        publish({cameraStream: undefined, cameraPending: true, cameraError: undefined});
        const error = await send(null).then(() => undefined, () => 'Could not update camera state.');
        if (generation !== this.generation) return;
        this.pending = false;
        publish({cameraPending: false, cameraError: error});
    }

    private release(): void {
        const stream = this.stream;
        this.stream = undefined;
        stream?.getTracks().forEach(track => track.stop());
    }
}
