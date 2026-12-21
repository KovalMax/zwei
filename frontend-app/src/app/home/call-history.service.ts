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
    readonly ackFailed = signal(false);
    private expiryTimer?: Subscription;
    private acknowledgement?: Subscription;
    private ackGeneration = 0;
    private operation?: {operation_id: string; success: () => void};
    private prepare?: () => void;
    private request?: Subscription;
    private scope?: string;
    private refreshAt = 0;

    constructor(private http: HttpClient) {}

    reset(scope?: string, onAcknowledged?: () => void): void {
        this.request?.unsubscribe();
        this.expiryTimer?.unsubscribe();
        this.clearAcknowledgement();
        this.operation = undefined;
        this.prepare = onAcknowledged;
        this.refreshAt = 0;
        this.scope = scope;
        this.items.set([]);
        this.next.set('');
        this.failed.set(false);
        this.loading.set(false);
        if (scope) this.load();
    }

    refresh(): void {
        this.prune();
        if (Date.now() >= this.refreshAt) this.load();
    }

    private prune(rows = this.items()): void {
        this.expiryTimer?.unsubscribe();
        const now = Date.now();
        const live = rows.filter(row => row.expiry > now);
        if (rows !== this.items() || live.length !== rows.length) this.items.set(live);
        const earliest = live.reduce((time, row) => Math.min(time, row.expiry), Infinity);
        if (Number.isFinite(earliest)) {
            this.expiryTimer = timer(Math.min(earliest - now, 2147483647)).subscribe(() => this.prune());
        }
    }

    private clearAcknowledgement(): void {
        this.ackGeneration++;
        this.acknowledgement?.unsubscribe();
        this.ackFailed.set(false);
    }

    // A successful all-calls ACK covers only thread attempts already started.
    captureAcknowledgement(): () => void {
        // A thread whose server snapshot is still pending could include
        // misses newer than the global snapshot. It owns its own retry.
        if (!this.operation) return () => {};
        const generation = this.ackGeneration;
        return () => {
            if (generation === this.ackGeneration) this.clearAcknowledgement();
        };
    }

    acknowledge(): void {
        if (!this.scope) return;
        if (!this.operation) return;
        const {operation_id, success} = this.operation;
        this.acknowledgement?.unsubscribe();
        this.ackFailed.set(false);
        const query = this.scope === 'all' ? 'all=true' : `conversation=${encodeURIComponent(this.scope)}`;
        this.acknowledgement = this.http.post<void>(`${endpoint}/acknowledge?${query}`, {operation_id}, {timeout: 10000}).subscribe({
            next: success,
            error: () => this.ackFailed.set(true),
        });
    }

    private fetch(cursor: string) {
        const params = new URLSearchParams();
        if (this.scope && this.scope !== 'all') params.set('conversation', this.scope);
        if (cursor) params.set('before', cursor);
        if (!cursor && this.prepare) params.set('prepare_ack','true');
        return this.http.get<{items: unknown[]; next: string; acknowledgement?: {operation_id:string}}>(`${endpoint}?${params}`).pipe(map(page => {
            if (!Array.isArray(page.items) || typeof page.next !== 'string') throw new Error('Invalid page');
            const rows = page.items.map(record);
            if (this.scope !== 'all' && rows.some(row => row.conversationID !== this.scope)) throw new Error('Invalid scope');
            if (!cursor && this.prepare) {
                const id = page.acknowledgement?.operation_id;
                if (typeof id === 'string' && id.length > 0) {
                    this.operation = {operation_id:id,success:this.prepare};
                    this.prepare = undefined;
                    this.acknowledge();
                }
            }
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
                this.prune(older ? [...this.items(), ...rows] : rows);
                // Keep background request volume independent of scroll depth.
                this.refreshAt = Date.now() + Math.max(0, Math.ceil(this.items().length / 25) - 1) * 5000;
                this.loading.set(false);
                this.failed.set(false);
            },
            error: error => {
                if (error?.status === 0) {
                    this.prune();
                } else {
                    this.prune([]);
                    this.next.set('');
                }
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
            next: value => {
                if (Number.isSafeInteger(value?.pending) && value.pending >= 0) this.pending.set(value.pending);
            },
            error: () => { /* Keep the last confirmed count until polling succeeds. */ },
        });
    }

    open(page: CallPage, scope?: string): void {
        this.unavailable.set(false);
        const coveredThread = page === this.recent ? this.thread.captureAcknowledgement() : undefined;
        page.reset(scope, scope ? () => {
            coveredThread?.();
            this.refreshBadge();
        } : undefined);
    }

    retryAcknowledgement(page: CallPage): void {
        if (page.ackFailed()) page.acknowledge();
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
