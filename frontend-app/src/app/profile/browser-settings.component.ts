import {ChangeDetectionStrategy, Component, OnDestroy, signal} from '@angular/core';
import {applyChatAppearance, backgrounds, bubbleColors, readPreference, savePreference} from '../shared/browser-preferences';

@Component({
    selector: 'app-browser-settings',
    standalone: true,
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `
        <details>
            <summary>Chat appearance</summary>
            <p>On this browser</p>
            <fieldset><legend>Sent message color</legend>
                @for (color of colors; track color) {
                    <button type="button" [attr.data-bubble]="color" [attr.aria-pressed]="color === bubble"
                        (click)="choose('bubble', color)">{{ color }}</button>
                }
            </fieldset>
            <fieldset><legend>Chat background</legend>
                @for (style of styles; track style) {
                    <button type="button" [attr.aria-pressed]="style === background"
                        (click)="choose('background', style)">{{ style }}</button>
                }
            </fieldset>
        </details>
        <details #calls (toggle)="watchDevices(calls.open)">
            <summary>Calls</summary>
            <p>Defaults for your next call on this browser. Devices may appear after you grant access in a call.</p>
            @for (item of inputs; track item.kind) {
                <label>{{ item.label }}
                    <select #choice [disabled]="item.kind === 'audiooutput' && !supportsOutput"
                        (change)="chooseDevice(item.kind, choice)">
                        <option value="">System default</option>
                        @if (missing(item.kind)) {
                            <option [value]="selected[item.kind]" selected>Unavailable — using default</option>
                        }
                        @for (device of devices(); track device.kind + device.deviceId) {
                            @if (device.kind === item.kind) {
                                <option [value]="device.deviceId" [selected]="device.deviceId === selected[item.kind]">{{ device.label }}</option>
                            }
                        }
                    </select>
                </label>
            }
            @if (!supportsOutput) { <p>Speaker selection is unavailable in this browser.</p> }
            @if (unavailable()) { <p role="status">Could not list devices. Calls can still use system defaults.</p> }
        </details>
        @if (saveFailed) { <p role="alert">This browser could not save your preference.</p> }
    `,
    styles: `
        :host { display: block; color: var(--chat-text-strong); }
        details { border-top: 1px solid var(--chat-line); margin-top: 12px; }
        summary { padding: 14px 0; cursor: pointer; font-weight: 800; }
        p { color: var(--chat-muted); font-size: 14px; margin: 0 0 10px; }
        fieldset { display: flex; flex-wrap: wrap; gap: 8px; min-width: 0; margin: 0; border: 0; padding: 8px 0; }
        label, legend { display: block; font-size: 14px; font-weight: 700; }
        button, select { min-height: 44px; padding: 0 10px; border-radius: 12px; border: 1px solid var(--chat-line-strong);
            background: var(--grove-panel); color: inherit; font: inherit; cursor: pointer; }
        select { width: 100%; margin: 4px 0 12px; }
        button[data-bubble] { background: var(--sent-bubble, var(--zwei-brand-surface)); }
        button[aria-pressed=true] { box-shadow: inset 0 0 0 2px currentColor; font-weight: 800; }
        :focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
    `,
})
export class BrowserSettingsComponent implements OnDestroy {
    protected readonly colors = bubbleColors;
    protected readonly styles = backgrounds;
    protected bubble = readPreference('bubble') || 'Mint';
    protected background = readPreference('background') || 'Dots';
    protected readonly inputs = [
        {kind: 'audioinput', label: 'Microphone'},
        {kind: 'audiooutput', label: 'Speaker'},
        {kind: 'videoinput', label: 'Camera'},
    ] as const;
    protected readonly supportsOutput = 'setSinkId' in HTMLMediaElement.prototype;
    protected readonly devices = signal<MediaDeviceInfo[]>([]);
    protected readonly unavailable = signal(false);
    protected readonly selected = {
        audioinput: readPreference('audioinput'),
        audiooutput: readPreference('audiooutput'),
        videoinput: readPreference('videoinput'),
    };
    protected saveFailed = false;
    private generation = 0;

    protected missing(kind: MediaDeviceKind): boolean {
        return !!this.selected[kind] && !this.devices().some(device =>
            device.kind === kind && device.deviceId === this.selected[kind]);
    }

    protected chooseDevice(kind: MediaDeviceKind, choice: HTMLSelectElement): void {
        this.saveFailed = !savePreference(kind, choice.value);
        if (this.saveFailed) choice.value = this.selected[kind];
        else this.selected[kind] = choice.value;
    }

    protected choose(key: 'bubble' | 'background', value: string): void {
        this.saveFailed = !savePreference(key, value);
        if (this.saveFailed) return;
        this[key] = value;
        applyChatAppearance();
    }

    protected watchDevices(open: boolean): void {
        if (open) {
            navigator.mediaDevices?.addEventListener?.('devicechange', this.refresh);
            void this.refresh();
        } else {
            this.generation++;
            navigator.mediaDevices?.removeEventListener?.('devicechange', this.refresh);
        }
    }

    private readonly refresh = async (): Promise<void> => {
        const request = ++this.generation;
        try {
            const devices = await navigator.mediaDevices.enumerateDevices();
            if (request !== this.generation) return;
            this.devices.set(devices.filter(device => !!device.label && !!device.deviceId && device.deviceId !== 'default'));
            this.unavailable.set(false);
        } catch {
            if (request !== this.generation) return;
            this.devices.set([]);
            this.unavailable.set(true);
        }
    };

    public ngOnDestroy(): void { this.watchDevices(false); }
}
