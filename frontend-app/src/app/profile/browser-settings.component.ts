import {ChangeDetectionStrategy, Component, OnDestroy, computed, inject, input, output, signal, viewChild} from '@angular/core';
import {FormsModule} from '@angular/forms';
import {backgrounds, bubbleColors, readPreference, savePreference} from '../shared/browser-preferences';
import {IdentityDialogComponent} from './identity-dialog.component';
import {SharedModule} from '../shared/shared.module';
import {AccountActions} from '../navigation/account-actions.service';
import {IdentityService} from '../shared/identity.service';
import {toObservable, toSignal} from '@angular/core/rxjs-interop';
import {of, switchMap, timer, map} from 'rxjs';

@Component({
    selector: 'app-browser-settings',
    standalone: true,
    imports: [IdentityDialogComponent, FormsModule, SharedModule],
    providers: [IdentityService],
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `
        <app-identity-dialog [userID]="userID()" [current]="current()" (saved)="saved.emit($event)"></app-identity-dialog>
        @if (identity.failed()) { <app-field-feedback kind="error">Could not sync your profile. Check your settings and try again.</app-field-feedback> }
        <details [open]="tab() === 'Account'" [hidden]="tab() && tab() !== 'Account'">
            <summary [hidden]="tab()">Chat appearance</summary>
            @if (tab()) {
                <fieldset><legend>Appearance</legend>
                    <button class="theme-choice" type="button" [attr.aria-pressed]="!actions.isDark()" (click)="actions.setDark(false)"><zwei-icon name="light_mode"></zwei-icon>Light</button>
                    <button class="theme-choice" type="button" [attr.aria-pressed]="actions.isDark()" (click)="actions.setDark(true)"><zwei-icon name="dark_mode"></zwei-icon>Dark</button>
                </fieldset>
            }
            <p>Synced across your devices</p>
            <fieldset><legend>Sent message color</legend>
                @for (color of colors; track color) {
                    <button type="button" [disabled]="identity.saving()" [attr.data-bubble]="color" [attr.aria-pressed]="color === (identity.value()?.bubble ?? 'Mint')"
                        (click)="choose('bubble', color)"><span aria-hidden="true"></span>{{ color }}</button>
                }
            </fieldset>
            <fieldset><legend>Chat background</legend>
                @for (style of styles; track style) {
                    <button type="button" [disabled]="identity.saving()" [attr.aria-pressed]="style === (identity.value()?.background ?? 'Dots')"
                        (click)="choose('background', style)">{{ style }}</button>
                }
            </fieldset>
            @if (tab()) {
                <div class="preview" [attr.data-background]="identity.value()?.background ?? 'Dots'">
                    <span class="preview-received">Same time tomorrow?</span>
                    <span class="preview-sent" [attr.data-bubble]="identity.value()?.bubble ?? 'Mint'">See you tomorrow!</span>
                </div>
            }
        </details>
        <details #calls [hidden]="tab() && tab() !== 'Calls'" [open]="active() && tab() === 'Calls'" (toggle)="watchDevices(calls.open)">
            <summary [hidden]="tab()">Calls</summary>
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
        @if (saveFailed) { <app-field-feedback kind="error">This browser could not save your preference.</app-field-feedback> }
    `,
    styles: `
        :host { display: block; color: var(--chat-text-strong); }
        [hidden] { display: none; }
        .preview { display: grid; gap: 12px; padding: 16px; border-radius: 16px; background: var(--conversation-wallpaper); }
        .preview span { padding: 8px 13px; font-size: .9375rem; line-height: 1.45; }
        .preview-received { justify-self: start; background: var(--grove-panel); border-radius: 6px 18px 18px; }
        .preview-sent { justify-self: end; }
        details { border-top: 1px solid var(--chat-line); margin-top: 12px; }
        summary { padding: 14px 0; cursor: pointer; font-weight: 800; }
        p { color: var(--chat-muted); font-size: 14px; margin: 0 0 10px; }
        fieldset { display: flex; flex-wrap: wrap; gap: 8px; min-width: 0; margin: 0; border: 0; padding: 8px 0; }
        label, legend { display: block; font-size: 14px; font-weight: 700; }
        input, button, select { min-height: 44px; padding: 0 10px; border-radius: 12px; border: 1px solid var(--chat-line-strong);
            background: var(--grove-panel); color: inherit; font: inherit; cursor: pointer; }
        input, select { display: block; width: 100%; box-sizing: border-box; margin: 4px 0 12px; }
        fieldset button { border: 0; background: var(--grove-paper); font-size: .875rem; }
        fieldset button[aria-pressed=true]:not([data-bubble]) {
            background: var(--preference-selected, #e5e8ec);
            font-weight: 700;
        }
        :host-context(.dark-theme) { --preference-selected: #384341; }
        fieldset button[aria-pressed=true]:not([data-bubble])::after {
            content: ""; display: inline-block; width: 5px; height: 9px; margin-inline-start: 8px;
            border: solid var(--zwei-brand-edge); border-width: 0 2px 2px 0; transform: rotate(45deg);
        }
        fieldset button:focus-visible { outline: 2px solid var(--zwei-focus); outline-offset: 2px; }
        .theme-choice { display: flex; align-items: center; justify-content: center; gap: 8px; }
        button[data-bubble] {
            display: grid; justify-items: center; gap: 7px; padding: 5px 0; min-width: 44px;
            border: none; background: transparent; box-shadow: none; font-size: 13px;
        }
        button[data-bubble] span { width: 32px; height: 32px; border-radius: 50%; background: var(--sent-bubble); }
        button[data-bubble][aria-pressed=true] span { outline: 2px solid currentColor; outline-offset: 2px; }
        :focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
    `,
})
export class BrowserSettingsComponent implements OnDestroy {
    protected readonly actions = inject(AccountActions);
    protected readonly colors = bubbleColors;
    protected readonly styles = backgrounds;
    readonly userID = input.required<string>();
    readonly tab = input<'Account' | 'Alerts' | 'Calls'>();
    readonly active = input(true);
    readonly saved = output<string>();
    protected readonly identity = inject(IdentityService);
    readonly account = this.identity.value;
    private readonly editor = viewChild.required(IdentityDialogComponent);
    private readonly expired = toSignal(toObservable(this.account).pipe(switchMap(account => {
        const until = account?.dnd_until;
        if (!until) return of(null);
        return timer(Math.max(0, Date.parse(until) - Date.now())).pipe(map(() => until));
    })));
    readonly current = computed(() => {
        const account = this.account();
        return account?.availability === 'dnd' && account.dnd_until &&
            (this.expired() === account.dnd_until || Date.parse(account.dnd_until) <= Date.now())
            ? 'online' : account?.availability ?? 'online';
    });
    get availability(): string {
        return this.labels[this.current()];
    }

    editIdentity(status: boolean): void {
        this.editor().open(status);
    }
    protected readonly labels = {online: 'Online', away: 'Away', dnd: 'Do not disturb', invisible: 'Invisible'};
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
            this.selected.videoinput = readPreference('videoinput');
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
