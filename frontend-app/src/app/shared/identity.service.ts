import {HttpClient} from '@angular/common/http';
import {computed, Injectable, OnDestroy, inject, signal} from '@angular/core';
import {Observable, Subscription, filter, fromEvent, merge, timer} from 'rxjs';
import {HostService} from '../auth/host.service';
import {backgrounds, bubbleColors} from './browser-preferences';

export type Availability = 'online' | 'away' | 'dnd' | 'invisible';
export interface Identity {
    display_name: string;
    bio: string;
    availability: Availability;
    dnd_until: string | null;
    bubble: string | null;
    background: string | null;
}

@Injectable()
export class IdentityService implements OnDestroy {
    private readonly http = inject(HttpClient);
    private readonly url = inject(HostService).authEndpoint('profile');
    private readonly subs = new Subscription();
    private revision = 0;
    readonly value = signal<Identity | undefined>(undefined);
    private readonly loadFailed = signal(false);
    readonly saveFailed = signal(false);
    readonly failed = computed(() => this.loadFailed() || this.saveFailed());
    readonly saving = signal(false);

    constructor() {
        this.subs.add(merge(timer(0, 15000), fromEvent(document, 'visibilitychange'))
            .pipe(filter(() => !document.hidden)).subscribe(() => this.reload()));
    }

    reload(): void {
        if (this.saving()) return;
        const revision = ++this.revision;
        this.subs.add(this.http.get<Identity>(`${this.url}/identity`).subscribe({
            next: value => { if (revision === this.revision) this.apply(value); },
            error: () => { if (revision === this.revision && !this.value()) this.loadFailed.set(true); },
        }));
    }

    private apply(value: Identity): void {
        this.loadFailed.set(false);
        this.value.set(value);
        const root = document.documentElement.dataset;
        root.bubble = bubbleColors.find(color => color === value.bubble) ?? 'Mint';
        root.background = backgrounds.find(style => style === value.background) ?? 'Dots';
    }

    save(update: Partial<Omit<Identity, 'dnd_until'>> & {minutes?: number}, saved?: (value: Identity) => void): void {
        if (this.saving()) return;
        this.revision++;
        this.saving.set(true);
        this.saveFailed.set(false);
        this.subs.add(this.http.patch<Identity>(`${this.url}/identity`, update).subscribe({
            next: value => { this.apply(value); this.saving.set(false); saved?.(value); },
            error: () => { this.saving.set(false); this.saveFailed.set(true); },
        }));
    }

    alertAllowed(at: string): Observable<boolean> {
        return this.http.get<boolean>(`${this.url}/alerts`, {params: {at}});
    }

    ngOnDestroy(): void { this.subs.unsubscribe(); }
}
