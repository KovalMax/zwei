import {ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, inject, input, output, signal, viewChild} from '@angular/core';
import {FormsModule} from '@angular/forms';
import {AvatarComponent} from '../shared/avatar.component';
import {SharedModule} from '../shared/shared.module';
import {Availability, Identity, IdentityService} from '../shared/identity.service';

type Panel = 'Edit profile' | 'Availability' | 'Silence alerts';

@Component({
    selector: 'app-identity-dialog',
    standalone: true,
    imports: [FormsModule, AvatarComponent, SharedModule],
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `
        <dialog #sheet aria-labelledby="identity-title" (cancel)="$event.preventDefault(); close()">
            @if (panel(); as title) {
                <header>
                    @if (title === 'Silence alerts') {
                        <button type="button" aria-label="Back" (click)="show('Availability')" [disabled]="busy">←</button>
                    }
                    <h2 id="identity-title">{{ title }}</h2>
                    @if (title !== 'Edit profile') {
                        <button type="button" aria-label="Close" (click)="close()" [disabled]="busy">×</button>
                    }
                </header>
                @if (title === 'Edit profile') {
                    <form (ngSubmit)="save()">
                        <fieldset [disabled]="busy">
                            <label>Display name<input autofocus required name="display" [(ngModel)]="display"></label>
                            @if (!validName) { <app-field-feedback kind="error">Enter a name of up to 100 UTF-8 bytes.</app-field-feedback> }
                            <label>Bio<textarea name="bio" rows="3" aria-describedby="bio-note" [(ngModel)]="bio"></textarea></label>
                            <small id="bio-note">{{ length }}/160 · Line breaks are saved as spaces.</small>
                            <app-avatar class="edit" [id]="userID()" [editable]="true" [deferred]="true"
                                        [initials]="display.trim().slice(0, 1)"></app-avatar>
                            <small>Your picture and bio are visible to direct contacts and current group members.</small>
                        </fieldset>
                        @if (textSaved()) { <p role="status">Profile text saved. Picture changes are pending.</p> }
                        <footer>
                            <button type="button" [disabled]="busy" (click)="close()">Cancel</button>
                            <button class="primary" type="submit" [disabled]="busy || pictureNeedsReplacement || !validName || length > 160">Save profile</button>
                        </footer>
                    </form>
                } @else if (title === 'Availability') {
                    @for (option of choices; track option.value) {
                        <button class="choice" type="button" [disabled]="busy" [attr.aria-pressed]="current() === option.value"
                                (click)="choose(option.value)">
                            {{ option.label }}
                            @if (current() === option.value) { <span aria-hidden="true">✓</span> }
                        </button>
                    }
                } @else {
                    <p>Messages and calls still arrive, without sounds or push notifications.</p>
                    @for (duration of durations; track duration.minutes) {
                        <button class="choice" type="button" [disabled]="busy" (click)="quiet(duration.minutes)">{{ duration.label }}</button>
                    }
                }
                @if (identity.saveFailed() && attempted) { <app-field-feedback kind="error">Could not save your changes. Try again.</app-field-feedback> }
            }
        </dialog>`,
    styles: `
        dialog { width: min(440px, 100% - 24px); max-width: none; max-height: calc(100dvh - 32px); box-sizing: border-box;
            border: 1px solid var(--chat-line); border-radius: 22px; background: var(--grove-panel); color: var(--chat-text-strong);
            margin: auto; padding: 18px; font: 600 14px/1.45 var(--zwei-font); overscroll-behavior: contain; }
        dialog::backdrop { background: rgb(5 18 15 / 65%); }
        header, footer, button { display: flex; align-items: center; gap: 8px; }
        h2 { flex: 1; margin: 0; font: 800 20px/1.3 var(--zwei-font); }
        header { margin-bottom: 12px; }
        fieldset { padding: 0; margin: 0; border: 0; min-width: 0; }
        input, textarea, button { color: inherit; background: var(--grove-paper); border: 1px solid var(--chat-line-strong);
            border-radius: 12px; font: inherit; min-height: 44px; padding: 8px 12px; box-sizing: border-box; }
        input, textarea { display: block; width: 100%; margin-top: 6px; font-size: 16px; }
        textarea { resize: vertical; }
        label { display: block; margin-top: 10px; }
        small, p { display: block; color: var(--chat-muted); margin: 6px 0; font-size: 13px; }
        button { cursor: pointer; justify-content: center; min-width: 44px; }
        button:disabled { cursor: default; opacity: .65; }
        .choice { width: 100%; justify-content: space-between; margin-block: 6px; border: none; min-height: 48px; }
        header button { font-size: 21px; padding: 0; background: transparent; border: none; }
        button:hover:enabled, button[aria-pressed=true] { background: var(--zwei-brand-surface); color: var(--zwei-brand-text); }
        footer { justify-content: flex-end; padding-top: 12px; }
        .primary { background: var(--zwei-mint); color: var(--zwei-mint-ink); }
        :focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
    `,
})
export class IdentityDialogComponent {
    readonly userID = input.required<string>();
    readonly current = input.required<Availability>();
    readonly saved = output<string>();
    protected readonly identity = inject(IdentityService);
    private readonly changes = inject(ChangeDetectorRef);
    private readonly sheet = viewChild.required<ElementRef<HTMLDialogElement>>('sheet');
    private readonly picture = viewChild(AvatarComponent);
    protected readonly panel = signal<Panel | null>(null);
    protected readonly textSaved = signal(false);
    protected readonly choices = [
        {value: 'online', label: 'Online'}, {value: 'away', label: 'Away'},
        {value: 'dnd', label: 'Do not disturb'}, {value: 'invisible', label: 'Invisible'},
    ] as const;
    protected readonly durations = [
        {minutes: 30, label: '30 minutes'}, {minutes: 60, label: '1 hour'},
        {minutes: 480, label: '8 hours'}, {minutes: 0, label: 'Until I turn it off'},
    ] as const;
    private original?: Identity;
    protected display = '';
    protected bio = '';
    protected attempted = false;
    protected get validName(): boolean {
        const name = this.display.trim();
        return !!name && new TextEncoder().encode(name).length <= 100;
    }
    protected get busy(): boolean { return this.identity.saving() || !!this.picture()?.saving(); }
    protected get pictureNeedsReplacement(): boolean {
        const picture = this.picture();
        return !!picture?.error() && !picture.pending();
    }
    private get normalizedBio(): string { return this.bio.replace(/\r\n|[\r\n]/g, ' ').trim(); }
    protected get length(): number { return Array.from(this.normalizedBio).length; }

    open(status: boolean): void {
        const account = this.identity.value();
        if (!account || this.busy) return;
        this.original = account;
        this.display = account.display_name;
        this.bio = account.bio;
        this.textSaved.set(false);
        this.show(status ? 'Availability' : 'Edit profile');
    }

    protected show(panel: Panel): void {
        this.attempted = false;
        this.panel.set(panel);
        this.changes.detectChanges();
        const dialog = this.sheet().nativeElement;
        if (!dialog.open) dialog.showModal();
        dialog.querySelector<HTMLElement>('input[name=display], button[aria-pressed=true], .choice:not([aria-pressed])')?.focus();
    }

    protected close(): void {
        if (this.busy) return;
        this.sheet().nativeElement.close();
        this.panel.set(null);
        this.original = undefined;
        this.display = this.bio = '';
    }

    protected choose(availability: Availability): void {
        if (availability === 'dnd') { this.show('Silence alerts'); return; }
        if (availability === this.current()) { this.close(); return; }
        this.attempted = true;
        this.identity.save({availability}, () => this.close());
    }

    protected quiet(minutes: 0 | 30 | 60 | 480): void {
        this.attempted = true;
        this.identity.save({availability: 'dnd', minutes}, () => this.close());
    }

    protected save(): void {
        if (this.busy || this.pictureNeedsReplacement || !this.validName || this.length > 160 || !this.original) return;
        const update: Partial<Pick<Identity, 'display_name' | 'bio'>> = {};
        if (this.display.trim() !== this.original.display_name) update.display_name = this.display.trim();
        if (this.normalizedBio !== this.original.bio) update.bio = this.normalizedBio;
        const picture = this.picture()!;
        const finish = () => picture.commit(() => this.close());
        if (!Object.keys(update).length) { finish(); return; }
        this.attempted = true;
        this.identity.save(update, value => {
            this.original = value;
            this.display = value.display_name;
            this.bio = value.bio;
            this.saved.emit(value.display_name);
            this.textSaved.set(!!picture.pending());
            finish();
        });
    }
}
