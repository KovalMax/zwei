export const bubbleColors = ['Mint', 'Sky', 'Lilac', 'Sand', 'Stone'] as const;
export const backgrounds = ['Dots', 'Plain', 'Mist'] as const;
type Preference = MediaDeviceKind | 'bubble' | 'background';

export function readPreference(key: Preference): string {
    try {
        return localStorage.getItem(`zwei.preferences.${key}`) ?? '';
    } catch {
        return '';
    }
}

export function savePreference(key: Preference, value: string): boolean {
    try {
        if (value) localStorage.setItem(`zwei.preferences.${key}`, value);
        else localStorage.removeItem(`zwei.preferences.${key}`);
        return true;
    } catch {
        return false;
    }
}

export function applyChatAppearance(): void {
    const root = document.documentElement.dataset;
    const bubble = readPreference('bubble');
    const background = readPreference('background');
    root.bubble = bubbleColors.find(color => color === bubble) ?? 'Mint';
    root.background = backgrounds.find(style => style === background) ?? 'Dots';
}

// An unplugged device must not prevent starting a call.
export function preferredCapture(kind: 'audioinput' | 'videoinput'): MediaTrackConstraints | undefined {
    const id = readPreference(kind);
    return id ? {deviceId: {ideal: id}} : undefined;
}
