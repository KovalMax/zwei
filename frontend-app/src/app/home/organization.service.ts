import {HttpClient} from '@angular/common/http';
import {Injectable, OnDestroy, computed, inject, signal} from '@angular/core';
import {EMPTY, Subscription, catchError, filter, from, fromEvent, merge, mergeMap, timeout, timer} from 'rxjs';
import {backends} from '../../environments/environment';
import {Conversation, GroupConversation} from './conversation.model';
import {ConversationService, GroupProjectionNotFoundError} from './conversation.service';
import {HomeGroupAccessFacade} from './home-group-access-facade.service';
import {UserSearchResult} from './user.model';

interface Organization {
    favorites: string[];
    pins: string[];
    pinned_group_ids: string[];
    contacts: Pick<UserSearchResult, 'id' | 'display_name'>[];
}

export type ChatFilter = 'All' | 'Unread' | 'Groups';

@Injectable()
export class OrganizationService implements OnDestroy {
    private readonly http = inject(HttpClient);
    private readonly chats = inject(ConversationService);
    private readonly access = inject(HomeGroupAccessFacade);
    private readonly url = `${backends.chat}/api/chat/organization`;
    private readonly subscriptions = new Subscription();
    private read?: Subscription;
    private groups?: Subscription;
    private invalidation?: Subscription;
    private readonly snapshot = signal<Organization | undefined>(undefined);
    readonly pending = signal('');
    readonly error = signal('');
    readonly failed = signal(false);
    dismiss(): void { this.error.set(''); }
    readonly ready = computed(() => !!this.snapshot());
    readonly pins = computed(() => new Set(this.snapshot()?.pins));
    readonly contacts = computed(() => [...(this.snapshot()?.contacts ?? [])].sort((a,b) => a.display_name.localeCompare(b.display_name)));
    readonly favorites = computed(() => {
        const byID = new Map(this.contacts().map(person => [person.id, person]));
        return (this.snapshot()?.favorites ?? []).map(id => byID.get(id)).filter(person => person !== undefined);
    });
    readonly favoriteIDs = computed(() => new Set(this.favorites().map(person => person.id)));
    readonly missingGroups = signal<GroupConversation[]>([]);

    connect(current: () => readonly Conversation[]): void {
        this.current = current;
        this.subscriptions.add(merge(timer(0, 15000), fromEvent(document, 'visibilitychange'), fromEvent(window, 'online'))
            .pipe(filter(() => !document.hidden)).subscribe(() => {
                if (!this.groups || this.groups.closed) this.reload();
            }));
    }

    private current: () => readonly Conversation[] = () => [];

    reload(): void {
        this.invalidation?.unsubscribe();
        this.read?.unsubscribe();
        this.groups?.unsubscribe();
        this.read = this.http.get<Organization>(this.url, {timeout: 10000}).subscribe({
            next: value => {
                this.failed.set(false);
                this.snapshot.set(value);
                const loaded = new Set(this.current().map(chat => chat.id));
                const missing = new Set((value.pinned_group_ids ?? []).filter(id => !loaded.has(id)));
                this.missingGroups.update(items => items.filter(group => missing.has(group.id)));
                this.groups = from(missing).pipe(mergeMap(id => this.chats.getGroup(id).pipe(
                    timeout(10000),
                    filter(group => group.id === id),
                    catchError((error: unknown) => {
                        if (error instanceof GroupProjectionNotFoundError) this.dropPin(id);
                        else this.failed.set(true);
                        return EMPTY;
                    })), 3)).subscribe(group => {
                    if (this.access.isQuarantined(group.id) || !this.access.acceptProjection(group.id, group.membershipRevision)) {
                        this.missingGroups.update(items => items.filter(item => item.id !== group.id));
                        return;
                    }
                    this.missingGroups.update(items => [...items.filter(item => item.id !== group.id), group]);
                });
            },
            error: () => {
                this.failed.set(true);
                this.snapshot.set(undefined);
                this.missingGroups.set([]);
            },
        });
    }

    private dropPin(id: string): void {
        this.missingGroups.update(items => items.filter(item => item.id !== id));
        this.snapshot.update(value => value && {...value, pins:value.pins.filter(pin => pin !== id)});
    }

    archived(id: string): void {
        this.dropPin(id);
        this.reload();
    }

    invalidate(): void {
        this.read?.unsubscribe();
        this.groups?.unsubscribe();
        this.snapshot.set(undefined);
        this.missingGroups.set([]);
        // A membership snapshot can revoke many groups at once. Hide stale
        // data immediately, then fetch one replacement for the entire burst.
        this.invalidation?.unsubscribe();
        this.invalidation = timer(120).subscribe(() => this.reload());
    }

    toggle(kind: 'pins' | 'favorites', id: string): void {
        if (this.pending() || !this.ready()) return;
        const url = `${this.url}/${kind}/${encodeURIComponent(id)}`;
        const remove = (kind === 'pins' ? this.pins() : this.favoriteIDs()).has(id);
        this.pending.set(id);
        this.error.set('');
        const request = remove ? this.http.delete<void>(url) : this.http.put<void>(url, {});
        this.subscriptions.add(request.subscribe({
            next: () => {
                this.pending.set('');
                this.snapshot.update(value => value && {...value, [kind]: remove ?
                    value[kind].filter(item => item !== id) : [id, ...value[kind].filter(item => item !== id)]});
                this.reload();
            },
            error: () => {
                this.pending.set('');
                this.error.set(kind === 'pins' ? 'Could not update pinned chats.' : 'Could not update favorites.');
                this.reload();
            },
        }));
    }

    ngOnDestroy(): void {
        this.invalidation?.unsubscribe();
        this.subscriptions.unsubscribe();
        this.read?.unsubscribe();
        this.groups?.unsubscribe();
    }
}

export function chatSections(items: readonly Conversation[], pins: ReadonlySet<string>, mode: ChatFilter) {
    const visible = items.filter(item => mode === 'All' || (mode === 'Unread' ? item.unreadCount > 0 : item.kind === 'group'));
    const byID = new Map(visible.map(item => [item.id, item]));
    const pinned = [...pins].map(id => byID.get(id)).filter(item => item !== undefined);
    const recent = visible.filter(item => !pins.has(item.id));
    return {rows: [...pinned, ...recent], count: pinned.length};
}
