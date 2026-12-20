import {HttpClient} from '@angular/common/http';
import {Injectable, OnDestroy, signal} from '@angular/core';
import {EMPTY, Subscription, expand, filter, fromEvent, map, merge, reduce, timer} from 'rxjs';
import {backends} from '../../environments/environment';
import {Message} from './message.model';

const endpoint = `${backends.chat}/api/chat/calls`;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export interface CallRecord {
    id: string;
    conversationID: string;
    group: boolean;
    name: string;
    label: string;
    missed: boolean;
    started: string;
    expiry: number;
}

function record(value: unknown): CallRecord {
    if (!value || typeof value !== 'object') throw new Error('Invalid call');
    const row = value as Record<string, unknown>;
    const {id, conversation_id, group, outgoing, name, started_at, expires_at, missed, duration_ms, outcome} = row;
    if (typeof id !== 'string' || !uuid.test(id) || typeof conversation_id !== 'string' || !uuid.test(conversation_id)
        || typeof group !== 'boolean' || typeof outgoing !== 'boolean' || typeof missed !== 'boolean' || typeof name !== 'string'
        || typeof started_at !== 'string' || !Number.isFinite(Date.parse(started_at))
        || (expires_at !== null && (typeof expires_at !== 'string' || !Number.isFinite(Date.parse(expires_at))))
        || (duration_ms !== null && (typeof duration_ms !== 'number' || !Number.isSafeInteger(duration_ms) || duration_ms < 0))
        || typeof outcome !== 'string' || !['answered', 'declined', 'cancelled', 'unanswered'].includes(outcome)) throw new Error('Invalid call');
    const seconds = Math.floor((duration_ms ?? 0) / 1000);
    const duration = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    const direction = outgoing ? 'Outgoing' : 'Incoming';
    const label = missed ? (group ? 'Missed group call' : 'Missed call')
        : group && duration_ms === null ? 'Group call ended'
        : outcome === 'answered' ? `${group ? 'Group' : direction} call · ${duration}`
        : `${direction} call · ${outcome === 'declined' ? 'Declined' : outcome === 'cancelled' ? 'Cancelled' : 'No answer'}`;
    return {id, conversationID: conversation_id, group, name, label, missed, started: started_at, expiry: expires_at ? Date.parse(expires_at) : Infinity};
}

export class CallPage {
    readonly items = signal<CallRecord[]>([]);
    readonly loading = signal(false);
    readonly failed = signal(false);
    readonly next = signal('');
    private request?: Subscription;
    private scope?: string;
    private refreshAt = 0;

    constructor(private http: HttpClient) {}

    reset(scope?: string): void {
        this.request?.unsubscribe();
        this.scope = scope;
        this.items.set([]);
        this.next.set('');
        this.failed.set(false);
        this.loading.set(false);
        if (scope) this.load();
    }

    refresh(): void {
        if (Date.now() >= this.refreshAt) this.load();
    }

    private fetch(cursor: string) {
        const params = new URLSearchParams();
        if (this.scope && this.scope !== 'all') params.set('conversation', this.scope);
        if (cursor) params.set('before', cursor);
        return this.http.get<{items: unknown[]; next: string}>(`${endpoint}?${params}`).pipe(map(page => {
            if (!Array.isArray(page.items) || typeof page.next !== 'string') throw new Error('Invalid page');
            const rows = page.items.map(record);
            if (this.scope !== 'all' && rows.some(row => row.conversationID !== this.scope)) throw new Error('Invalid scope');
            return {rows, next: page.next};
        }));
    }

    load(older = false): void {
        if (!this.scope || this.loading()) return;
        this.loading.set(true);
        // Revalidate the loaded range: retaining a cached tail could keep a
        // revoked group's calls visible beyond the first page.
        const pages = older ? 1 : Math.max(1, Math.ceil(this.items().length / 25));
        this.request = this.fetch(older ? this.next() : '').pipe(
            expand((page, index) => page.next && index + 1 < pages ? this.fetch(page.next) : EMPTY),
            reduce((all, page) => ({rows: all.rows.concat(page.rows), next: page.next})),
        ).subscribe({
            next: ({rows, next}) => {
                this.next.set(next);
                this.items.set((older ? [...this.items(), ...rows] : rows).filter(row => row.expiry > Date.now()));
                // Keep background request volume independent of scroll depth.
                this.refreshAt = Date.now() + Math.max(0, Math.ceil(this.items().length / 25) - 1) * 5000;
                this.loading.set(false);
                this.failed.set(false);
            },
            error: () => {
                this.items.set([]);
                this.next.set('');
                this.loading.set(false);
                this.failed.set(true);
            },
        });
    }
}

@Injectable()
export class CallHistoryService implements OnDestroy {
    readonly pending = signal(0);
    readonly recent: CallPage;
    readonly thread: CallPage;
    readonly unavailable = signal(false);
    readonly ackFailed = signal(false);
    private readonly subscriptions = new Subscription();
    private badge?: Subscription;

    constructor(private http: HttpClient) {
        this.recent = new CallPage(http);
        this.thread = new CallPage(http);
        this.subscriptions.add(merge(timer(0, 5000), fromEvent(document, 'visibilitychange'))
            .pipe(filter(() => !document.hidden)).subscribe(() => {
                this.refreshBadge();
                this.recent.refresh();
                this.thread.refresh();
            }));
    }

    private refreshBadge(): void {
        this.badge?.unsubscribe();
        this.badge = this.http.get<{pending: number}>(`${endpoint}?badge=true`).subscribe({
            next: value => this.pending.set(Number.isSafeInteger(value?.pending) && value.pending > 0 ? value.pending : 0),
            error: () => this.pending.set(0),
        });
    }

    open(page: CallPage, scope?: string): void {
        page.reset(scope);
        this.unavailable.set(false);
        if (!scope) return;
        const query = scope === 'all' ? 'all=true' : `conversation=${encodeURIComponent(scope)}`;
        this.subscriptions.add(this.http.post<void>(`${endpoint}/acknowledge?${query}`, {}).subscribe({
            next: () => { this.ackFailed.set(false); this.refreshBadge(); },
            error: () => this.ackFailed.set(true),
        }));
    }

    ngOnDestroy(): void {
        this.subscriptions.unsubscribe();
        this.badge?.unsubscribe();
        this.recent.reset();
        this.thread.reset();
    }
}

export function mergeTimeline(messages: Message[], calls: CallRecord[]): Array<{key: string; message?: Message; call?: CallRecord}> {
    const timeline: Array<{key: string; message?: Message; call?: CallRecord}> = [];
    const pending = [...calls];
    for (const message of messages) {
        while (pending.length && Date.parse(pending[pending.length - 1].started) <= Date.parse(message.createdAt)) {
            const call = pending.pop();
            if (call) timeline.push({key: call.id, call});
        }
        timeline.push({key: `${message.senderId}:${message.clientMessageId}`, message});
    }
    for (const call of pending.reverse()) timeline.push({key: call.id, call});
    return timeline;
}
