import {ChangeDetectionStrategy, Component, OnDestroy, inject, input, output, signal} from '@angular/core';
import {FormsModule} from '@angular/forms';
import {backgrounds, bubbleColors, readPreference, savePreference} from '../shared/browser-preferences';
import {AvatarComponent} from '../shared/avatar.component';
import {Availability, Identity, IdentityService} from '../shared/identity.service';

@Component({
    selector: 'app-browser-settings',
    standalone: true,
    imports: [AvatarComponent, FormsModule],
    providers: [IdentityService],
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `
        @if (identity.value(); as account) {
            <details #edit>
                <summary (click)="!edit.open && begin(account)">Edit profile · {{ labels[account.availability] }}</summary>
                <app-avatar class="edit" [id]="userID()" [editable]="true" [initials]="account.display_name.slice(0, 1)"></app-avatar>
                <form (ngSubmit)="saveProfile(edit)">
                    <label>Display name<input name="display" [(ngModel)]="display" required maxlength="100"></label>
                    <label>Bio<input name="bio" [(ngModel)]="bio" maxlength="160"></label>
                    <p>Your picture and bio are visible to direct contacts and current group members.</p>
                    <label>Availability<select name="status" [(ngModel)]="status">
                        <option value="online">Online</option><option value="away">Away</option>
                        <option value="dnd">Do not disturb</option><option value="invisible">Invisible</option>
                    </select></label>
                    @if (status === 'dnd') {
                        <label>Silence alerts<select name="duration" [(ngModel)]="minutes">
                            @if (account.availability === 'dnd') { <option [ngValue]="-1">Keep current duration</option> }
                            <option [ngValue]="30">30 minutes</option><option [ngValue]="60">1 hour</option>
                            <option [ngValue]="480">8 hours</option><option [ngValue]="0">Until I turn it off</option>
                        </select></label>
                        <p>Messages and calls still arrive, without sounds or push notifications.</p>
                    }
                    <button type="submit" [disabled]="!display.trim() || identity.saving()">Save profile</button>
                </form>
            </details>
        }
        @if (identity.failed()) { <p role="alert">Could not sync your profile. Check your settings and try again.</p> }
        <details>
            <summary>Chat appearance</summary>
            <p>Synced across your devices</p>
            <fieldset><legend>Sent message color</legend>
                @for (color of colors; track color) {
                    <button type="button" [disabled]="identity.saving()" [attr.data-bubble]="color" [attr.aria-pressed]="color === (identity.value()?.bubble ?? 'Mint')"
                        (click)="choose('bubble', color)">{{ color }}</button>
                }
            </fieldset>
            <fieldset><legend>Chat background</legend>
                @for (style of styles; track style) {
                    <button type="button" [disabled]="identity.saving()" [attr.aria-pressed]="style === (identity.value()?.background ?? 'Dots')"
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
        input, button, select { min-height: 44px; padding: 0 10px; border-radius: 12px; border: 1px solid var(--chat-line-strong);
            background: var(--grove-panel); color: inherit; font: inherit; cursor: pointer; }
        input, select { display: block; width: 100%; box-sizing: border-box; margin: 4px 0 12px; }
        button[data-bubble] { background: var(--sent-bubble, var(--zwei-brand-surface)); }
        button[aria-pressed=true] { box-shadow: inset 0 0 0 2px currentColor; font-weight: 800; }
        :focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
    `,
})
export class BrowserSettingsComponent implements OnDestroy {
    protected readonly colors = bubbleColors;
    protected readonly styles = backgrounds;
    readonly userID = input.required<string>();
    readonly saved = output<string>();
    protected readonly identity = inject(IdentityService);
    protected readonly labels = {online: 'Online', away: 'Away', dnd: 'Do not disturb', invisible: 'Invisible'};
    protected display = '';
    protected bio = '';
    protected status: Availability = 'online';
    protected minutes = 30;

    protected begin(value: Identity): void {
        this.display = value.display_name;
        this.bio = value.bio;
        this.status = value.availability;
        this.minutes = this.status === 'dnd' ? -1 : 30;
    }

    protected saveProfile(details: HTMLDetailsElement): void {
        const availability = this.status === 'dnd' && this.minutes === -1 ? {} :
            {availability: this.status, minutes: this.status === 'dnd' ? this.minutes : undefined};
        this.identity.save({...availability, display_name: this.display, bio: this.bio}, value => {
            this.saved.emit(value.display_name);
            details.open = false;
        });
    }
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
        this.identity.save({[key]: value});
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
