import {CallCamera, cameraTransceiver} from './call-camera';

it('uses negotiated video slots instead of track kind or transceiver creation order', () => {
    const first = {mid: 'presentation', receiver: {track: {kind: 'video'}}};
    const second = {mid: 'camera', receiver: {track: {kind: 'video'}}};
    const unassociated = {mid: null, receiver: {track: {kind: 'video'}}};
    const connection = {
        remoteDescription: {sdp: [
            'v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=mid:mic',
            'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=mid:presentation',
            'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=mid:camera', '',
        ].join('\r\n')},
        getTransceivers: () => [unassociated, second, first],
    } as unknown as RTCPeerConnection;
    expect(cameraTransceiver(connection)).toBe(first);
    expect(cameraTransceiver(connection, 'group')).toBe(second);
});

it('keeps an existing group presentation on its own sender when answering a new peer', async () => {
    const offerer = new RTCPeerConnection();
    const presenter = new RTCPeerConnection();
    const captureCanvas = (): MediaStreamTrack => {
        const canvas = document.createElement('canvas');
        canvas.getContext('2d')?.fillRect(0, 0, canvas.width, canvas.height);
        return canvas.captureStream().getVideoTracks()[0];
    };
    const screen = captureCanvas();
    const camera = captureCanvas();
    try {
        offerer.addTransceiver('video', {direction: 'recvonly'});
        const offeredCamera = offerer.addTransceiver('video', {direction: 'sendrecv'});
        const screenSender = presenter.addTrack(screen, new MediaStream([screen]));
        const receivedCamera = vi.fn();
        presenter.ontrack = event => {
            if (event.transceiver === cameraTransceiver(presenter, 'group')) receivedCamera(event.track);
        };

        const offer = await offerer.createOffer();
        await offerer.setLocalDescription(offer);
        await presenter.setRemoteDescription(offer);
        const answeredCamera = cameraTransceiver(presenter, 'group');
        if (!answeredCamera) throw new Error('The offer did not associate a camera transceiver.');
        expect(receivedCamera).toHaveBeenCalledWith(answeredCamera.receiver.track);
        expect(answeredCamera.sender).not.toBe(screenSender);
        answeredCamera.direction = 'sendrecv';
        const answer = await presenter.createAnswer();
        await presenter.setLocalDescription(answer);
        await offerer.setRemoteDescription(answer);

        expect(cameraTransceiver(offerer, 'group')).toBe(offeredCamera);
        expect(answeredCamera.currentDirection).toBe('sendrecv');
        await answeredCamera.sender.replaceTrack(camera);
        expect(screenSender.track).toBe(screen);
        await answeredCamera.sender.replaceTrack(null);
        expect(screenSender.track).toBe(screen);
    } finally {
        screen.stop();
        camera.stop();
        offerer.close();
        presenter.close();
    }
});

function capture(): {stream: MediaStream; track: MediaStreamTrack; stop: ReturnType<typeof vi.fn>} {
    const stop = vi.fn();
    const track = Object.assign(new EventTarget(), {readyState: 'live', stop}) as unknown as MediaStreamTrack;
    const stream = {getTracks: () => [track], getVideoTracks: () => [track]} as MediaStream;
    return {stream, track, stop};
}

describe('CallCamera', () => {
    let mediaDevices: PropertyDescriptor | undefined;
    const getUserMedia = vi.fn<MediaDevices['getUserMedia']>();
    let camera: CallCamera;

    beforeEach(() => {
        camera = new CallCamera();
        getUserMedia.mockReset();
        mediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
        Object.defineProperty(navigator, 'mediaDevices', {configurable: true, value: {getUserMedia}});
    });

    afterEach(() => {
        camera.reset();
        if (mediaDevices) Object.defineProperty(navigator, 'mediaDevices', mediaDevices);
        else Reflect.deleteProperty(navigator, 'mediaDevices');
    });

    it('captures only after opting in and releases the camera before detaching its sender', async () => {
        const {track, stream, stop} = capture();
        const publish = vi.fn();
        const send = vi.fn(async (next: MediaStreamTrack | null) => {
            if (!next) expect(stop).toHaveBeenCalledOnce();
        });
        getUserMedia.mockResolvedValue(stream);

        expect(getUserMedia).not.toHaveBeenCalled();
        await camera.toggle(publish, send);
        expect(getUserMedia).toHaveBeenCalledWith({audio: false, video: expect.objectContaining({
            width: {ideal: 1280, max: 1280}, height: {ideal: 720, max: 720}, frameRate: {ideal: 40, max: 40},
        })});
        expect(send).toHaveBeenLastCalledWith(track);
        expect(publish).toHaveBeenLastCalledWith({cameraStream: stream, cameraPending: false});

        await camera.toggle(publish, send);
        expect(send).toHaveBeenLastCalledWith(null);
        expect(camera.track).toBeNull();
        expect(publish).toHaveBeenLastCalledWith({cameraPending: false, cameraError: undefined});
    });

    it('stops a late permission result after the call closes without publishing or sending', async () => {
        const {stream, stop} = capture();
        let allowCamera: ((stream: MediaStream) => void) | undefined;
        getUserMedia.mockReturnValue(new Promise(resolve => { allowCamera = resolve; }));
        const publish = vi.fn();
        const send = vi.fn().mockResolvedValue(undefined);

        const pending = camera.toggle(publish, send);
        camera.reset();
        allowCamera?.(stream);
        await pending;

        expect(stop).toHaveBeenCalledOnce();
        expect(send).not.toHaveBeenCalled();
        expect(publish).toHaveBeenCalledOnce();
        expect(camera.track).toBeNull();
    });

    it('reports a denied camera without changing the peer connection', async () => {
        getUserMedia.mockRejectedValue(new DOMException('denied', 'NotAllowedError'));
        const publish = vi.fn();
        const send = vi.fn().mockResolvedValue(undefined);
        await camera.toggle(publish, send);
        expect(send).not.toHaveBeenCalled();
        expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({cameraPending: false, cameraError: expect.stringContaining('permission was denied')}));
    });
});
