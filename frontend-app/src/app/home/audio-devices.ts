export function audioDevices(devices: readonly MediaDeviceInfo[]) {
    return {
        inputDevices: devices.filter(device => device.kind === 'audioinput'),
        outputDevices: devices.filter(device => device.kind === 'audiooutput'),
    };
}

export function audioDeviceLabel(device: MediaDeviceInfo): string {
    return device.label || (device.kind === 'audioinput' ? 'Microphone' : 'Speaker');
}

export interface AudioOutputSink {
    setSinkId(deviceID: string): Promise<void>;
}

export function hasAudioOutputSink(audio: object): audio is AudioOutputSink {
    return 'setSinkId' in audio && typeof Reflect.get(audio, 'setSinkId') === 'function';
}
