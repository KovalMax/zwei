import {HttpClient} from '@angular/common/http';
import {Injectable, OnDestroy, inject, signal} from '@angular/core';
import {Subscription, fromEvent, merge, timer} from 'rxjs';
import {backends} from '../../environments/environment';
import {Message} from './message.model';

interface MemberReceipt {
    user_id: string;
    display_name: string;
    delivered: boolean;
    read: boolean | null;
}

interface Batch {
    received: Set<string>;
    sent: Set<string>;
    delay?: number;
    retryAt?: number;
}

const endpoint = (id: string) => `${backends.chat}/api/chat/conversations/${encodeURIComponent(id)}`;
const pendingConversationLimit = 64;
const pendingPerDirection = 500;

@Injectable()
export class MessageReceipts implements OnDestroy {
    private readonly http = inject(HttpClient);
    private readonly pending = new Map<string, Batch>();
    private readonly busy = new Set<string>();
    private readonly subscriptions = new Subscription();
    private flushTimer?: Subscription;
    private details?: Subscription;
    private dialog?: HTMLDialogElement;
    private target?: Message;
    private selected?: string;
    private generation = 0;
    private retained?: () => readonly Message[];
    private author?: string;
    private probeOffset = 0;
    private rotateProbes = false;
    private readonly deferred = new WeakSet<Message>();
    readonly delivered = signal<ReadonlySet<string>>(new Set());
    readonly members = signal<MemberReceipt[] | undefined>(undefined);
    readonly unavailable = signal(false);

    constructor() {
        this.subscriptions.add(merge(timer(5000, 5000), fromEvent(window, 'online'), fromEvent(document, 'visibilitychange'))
            .subscribe(() => {
                if (document.hidden) return;
                this.flush();
                if (this.target && this.details?.closed) this.loadDetails();
            }));
    }

    select(id?: string, retained?: () => readonly Message[]): void {
        this.close();
        this.generation++;
        this.selected = id;
        this.retained = retained;
        this.probeOffset = 0;
        this.rotateProbes = false;
        this.delivered.set(new Set());
        for (const [key, batch] of this.pending) {
            // Detach the old request: even a late terminal error must not
            // discard confirmations queued for a new membership epoch.
            if (batch.received.size) this.pending.set(key, {received: new Set(batch.received), sent: new Set()});
            else this.pending.delete(key);
        }
    }

    applied(messages: readonly Message[], userID?: string): void {
        if (!userID) return;
        this.author = userID;
        for (const message of messages) {
            if (message.deletedAt || message.pending || message.uncertain || message.kind === 'system' || message.contentType === 'sticker' || !message.id) continue;
            const own = message.senderId === userID;
            if (own && message.conversationId !== this.selected) continue;
            const existing = this.pending.get(message.conversationId);
            // Reserve room for the open conversation during a prolonged outage.
            // Overflow stays unconfirmed until authorized history is applied again.
            if (!existing && this.pending.size >= pendingConversationLimit &&
                (message.conversationId !== this.selected || this.pending.size > pendingConversationLimit)) continue;
            const batch = existing ?? {received: new Set<string>(), sent: new Set<string>()};
            const ids = own ? batch.sent : batch.received;
            if (ids.size >= pendingPerDirection) {
                if (own && this.retained) this.rotateProbes = true;
                if (!own) this.deferred.add(message);
                continue;
            }
            ids.add(message.id);
            this.pending.set(message.conversationId, batch);
        }
        if (!this.flushTimer || this.flushTimer.closed) this.flushTimer = timer(120).subscribe(() => this.flush());
    }

    deleted(id: string): void {
        if (this.target?.id === id) this.close();
        if (!this.selected) return;
        const batch = this.pending.get(this.selected);
        batch?.received.delete(id);
        batch?.sent.delete(id);
    }

    private flush(): void {
        for (const [id, batch] of [...this.pending]) {
            if (this.busy.size >= 3) break;
            if (this.busy.has(id) || (batch.retryAt ?? 0) > Date.now()) continue;
            const received = this.firstBatch(batch.received);
            const sent = this.rotateProbes && this.selected === id && this.retained
                ? this.nextProbes(batch, this.retained()) : this.firstBatch(batch.sent);
            if (!received.length && (!sent.length || document.hidden)) continue;
            const generation = this.generation;
            this.pending.delete(id);
            this.pending.set(id, batch);
            this.busy.add(id);
            this.subscriptions.add(this.http.post<{delivered: string[]}>(`${endpoint(id)}/receipts`, {received, sent}, {timeout: 8000})
                .subscribe({
                    next: response => {
                        this.busy.delete(id);
                        batch.delay = 0;
                        batch.retryAt = 0;
                        if (!Array.isArray(response?.delivered)) return;
                        for (const key of received) batch.received.delete(key);
                        if (this.selected === id && generation === this.generation) {
                            const confirmed = new Set(this.delivered());
                            for (const key of sent) {
                                if (!batch.sent.delete(key)) continue;
                                if (response.delivered.includes(key)) confirmed.add(key);
                                else {
                                    confirmed.delete(key);
                                    if (!this.rotateProbes) batch.sent.add(key);
                                }
                            }
                            this.delivered.set(confirmed);
                            if (received.length && this.retained) {
                                for (const row of this.retained()) {
                                    if (batch.received.size >= pendingPerDirection) break;
                                    if (row.conversationId === id && !row.deletedAt && this.deferred.delete(row)) {
                                        batch.received.add(row.id);
                                    }
                                }
                            }
                        }
                        if (!batch.received.size && !batch.sent.size && this.pending.get(id) === batch &&
                            !(this.rotateProbes && this.selected === id)) this.pending.delete(id);
                    },
                    error: error => {
                        this.busy.delete(id);
                        batch.delay = Math.min(30000, (batch.delay || 500) * 2);
                        batch.retryAt = Date.now() + batch.delay;
                        if ([400,403,404].includes(error.status) && this.pending.get(id) === batch) this.pending.delete(id);
                    },
                }));
        }
    }

    private nextProbes(batch: Batch, rows: readonly Message[]): string[] {
        batch.sent.clear();
        const confirmed = this.delivered();
        for (let scanned = 0; scanned < rows.length && batch.sent.size < 100; scanned++) {
            const row = rows[this.probeOffset++ % rows.length];
            if (row.conversationId === this.selected && row.senderId === this.author && !row.pending &&
                !row.uncertain && !row.deletedAt && row.kind !== 'system' && row.contentType !== 'sticker' &&
                !confirmed.has(row.id)) batch.sent.add(row.id);
        }
        return [...batch.sent];
    }

    private firstBatch(ids: Set<string>): string[] {
        const page: string[] = [];
        for (const id of ids) {
            page.push(id);
            if (page.length === 100) break;
        }
        return page;
    }

    open(dialog: HTMLDialogElement, message: Message): void {
        this.close();
        this.target = message;
        this.dialog = dialog;
        dialog.showModal();
        this.loadDetails();
    }

    loadDetails(): void {
        const message = this.target;
        if (!message) return;
        this.details?.unsubscribe();
        this.unavailable.set(false);
        this.details = this.http.get<{members: MemberReceipt[]}>(
            `${endpoint(message.conversationId)}/messages/${encodeURIComponent(message.id)}/receipts`, {timeout: 8000}
        ).subscribe({
            next: response => {
                if (Array.isArray(response?.members)) this.members.set(response.members);
                else this.unavailable.set(true);
            },
            error: () => { this.members.set(undefined); this.unavailable.set(true); },
        });
    }

    close(): void {
        this.details?.unsubscribe();
        this.dialog?.close();
        this.dialog = undefined;
        this.target = undefined;
        this.members.set(undefined);
        this.unavailable.set(false);
    }

    ngOnDestroy(): void {
        this.close();
        this.flushTimer?.unsubscribe();
        this.subscriptions.unsubscribe();
    }
}
