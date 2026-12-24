import {HttpClient} from '@angular/common/http';
import {Component, DestroyRef, ElementRef, effect, inject, input, signal} from '@angular/core';
import {takeUntilDestroyed} from '@angular/core/rxjs-interop';
import {catchError, filter, fromEvent, merge, of, switchMap, timer} from 'rxjs';
import {backends} from '../../environments/environment';
import {PictureDirectory} from './picture-directory.service';

interface Picture {jpeg: string | null; bio: string}

@Component({
    selector: 'app-avatar',
    standalone: true,
    template: `
        <span class="portrait">
            @if (pending(); as draft) {
                @if (draft.preview) { <img alt="" [src]="draft.preview"> } @else { {{ initials() }} }
            } @else if (picture()?.jpeg; as jpeg) {
                <img alt="" [src]="'data:image/jpeg;base64,' + jpeg" (error)="picture.set(null)">
            } @else { {{ initials() }} }
        </span>
        @if (showBio() && picture()?.bio) { <span class="bio">{{ picture()?.bio }}</span> }
        @if (editable()) {
            <label class="picture-picker">
                <input type="file" aria-label="Picture" accept="image/jpeg,image/png" [disabled]="saving()" (change)="choose(file)" #file>
                <span>{{ pending()?.file ? 'Choose another picture' : 'Choose picture' }}</span>
            </label>
            <small class="picture-help">JPEG or PNG, up to 5 MB. Cropped to a square.</small>
            @if (pending()?.file || (!pending() && picture()?.jpeg)) {
                <button type="button" [disabled]="saving()" (click)="deferred() ? stageRemoval() : save(null)">Remove picture</button>
            }
            @if (failed()) { <small role="alert">Could not save this picture. Check the image and try again.</small> }
        }
    `,
    styles: `
        :host { display: grid; width: 100%; height: 100%; justify-items: center; align-items: center; min-width: 0; }
        .portrait { display: grid; place-items: center; width: 100%; height: 100%; border-radius: 50%; overflow: hidden; }
        img { width: 100%; height: 100%; object-fit: cover; min-width: 0; min-height: 0; }
        :host(.edit) { height: auto; gap: 8px; padding-block: 12px; }
        :host(.edit) .portrait { width: 76px; height: 76px; background: var(--zwei-brand-surface); color: var(--zwei-brand-text); }
        :host(.bio-only) { display: block; height: auto; }
        :host(.bio-only) .portrait { display: none; }
        label, input, small, button { max-width: 100%; min-width: 0; }
        .picture-picker { position: relative; display: inline-flex; margin-top: 4px; }
        .picture-picker input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
        .picture-picker span, button { display: inline-flex; align-items: center; min-height: 44px; padding-inline: 14px; border: 0; border-radius: 22px; background: var(--zwei-brand-surface); color: var(--zwei-brand-text); font: inherit; }
        .picture-picker input:focus-visible + span { outline: 2px solid var(--zwei-focus); outline-offset: 2px; }
        .picture-picker input:disabled + span { opacity: .6; }
        .picture-help { text-align: center; }
        .bio { white-space: normal; overflow-wrap: anywhere; }
    `,
})
export class AvatarComponent {
    readonly id = input<string>();
    readonly group = input(false);
    readonly initials = input('');
    readonly editable = input(false);
    readonly deferred = input(false);
    readonly pending = signal<{file: File | null; preview?: string} | undefined>(undefined);
    readonly showBio = input(false);
    protected readonly picture = signal<Picture | null>(null);
    readonly saving = signal(false);
    protected readonly failed = signal(false);
    private readonly host = inject(ElementRef<HTMLElement>);
    private readonly destroyRef = inject(DestroyRef);
    private readonly http = inject(HttpClient);
    private readonly directory = inject(PictureDirectory, {optional: true});
    private readonly visible = signal(false);
    private readonly version = signal(0);
    private pictureURL(id: string): string {
        return `${backends.chat}/api/chat/pictures/${this.group() ? 'groups' : 'users'}/${encodeURIComponent(id)}`;
    }

    constructor() {
        effect(cleanup => {
            const observer = new IntersectionObserver(([entry]) => this.visible.set(entry.isIntersecting));
            observer.observe(this.host.nativeElement);
            cleanup(() => observer.disconnect());
        });
        effect(cleanup => {
            const id = this.id();
            this.version();
            this.picture.set(null);
            if (!id || !this.visible()) return;
            const url = this.pictureURL(id);
            const group = this.group();
            const lookup = this.directory && !this.showBio() && !this.editable() ? this.directory : null;
            const updates = this.directory?.changes.pipe(filter(changed => changed === id)) ?? of();
            const sub = merge(timer(0, 60000), fromEvent(document, 'visibilitychange'), updates).pipe(
                filter(() => !document.hidden),
                switchMap(() => lookup ? lookup.lookup(id, group) : of(true)),
                switchMap(available => available ? this.http.get<Picture>(url).pipe(catchError(() => of(null))) : of(null)),
            ).subscribe(value => this.picture.set(value));
            cleanup(() => sub.unsubscribe());
        });
    }

    protected choose(input: HTMLInputElement): void {
        const file = input.files?.[0];
        input.value = '';
        if (!file) return;
        if (file.size > 5 * 1024 * 1024 || !['image/png', 'image/jpeg'].includes(file.type)) {
            this.failed.set(true);
            return;
        }
        if (!this.deferred()) { this.save(file); return; }
        this.saving.set(true);
        const reader = new FileReader();
        const invalid = () => { this.saving.set(false); this.failed.set(true); };
        reader.onerror = invalid;
        reader.onload = () => {
            const image = new Image();
            image.onerror = invalid;
            image.onload = () => {
                this.pending.set({file, preview: image.src});
                this.failed.set(false);
                this.saving.set(false);
            };
            image.src = String(reader.result);
        };
        reader.readAsDataURL(file);
    }

    protected stageRemoval(): void {
        this.pending.set(this.picture()?.jpeg ? {file: null} : undefined);
        this.failed.set(false);
    }

    commit(done: () => void): void {
        const draft = this.pending();
        if (!draft) { done(); return; }
        this.save(draft.file, done);
    }

    protected save(file: File | null, done?: () => void): void {
        if (this.saving()) return;
        this.saving.set(true);
        this.failed.set(false);
        const id = this.id();
        if (!id) { this.saving.set(false); this.failed.set(true); return; }
        const url = this.pictureURL(id);
        (file ? this.http.put(url, file) : this.http.delete(url)).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
            next: () => {
                this.saving.set(false);
                this.pending.set(undefined);
                this.directory?.changes.next(id);
                this.version.update(value => value + 1);
                done?.();
            },
            error: () => { this.saving.set(false); this.failed.set(true); },
        });
    }
}
