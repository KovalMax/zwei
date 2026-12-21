import {HttpClient, HttpErrorResponse} from '@angular/common/http';
import {Injectable, OnDestroy, inject, signal} from '@angular/core';
import {Subject, Subscription, fromEvent, merge, timer} from 'rxjs';
import {backends} from '../../environments/environment';
import {Message, MessageMention, updateMentionRanges} from './message.model';
import {MessageWire, toMessage, toMessageMentionWires} from './wire.mapper';

type Action = 'edit' | 'delete';
interface ChangePage { changes: MessageWire[]; next: number; more: boolean }
const base = (id: string) => `${backends.chat}/api/chat/conversations/${encodeURIComponent(id)}`;

export function canChange(message: Message, action: Action, now = Date.now()): boolean {
    if (message.pending || message.uncertain || message.deletedAt || message.kind === 'system' ||
        message.contentType === 'sticker' || message.sequence <= 0) return false;
    const deadline = Date.parse(message.createdAt) + (action === 'edit' ? 15 : 1440) * 60000;
    return now < deadline && (!message.expiresAt || now < Date.parse(message.expiresAt));
}

@Injectable()
export class MessageChanges implements OnDestroy {
    private readonly http = inject(HttpClient);
    private readonly changes = new Subject<Message>();
    readonly updates = this.changes.asObservable();
    private readonly subscriptions = new Subscription();
    private readonly latest = new Map<string, Message>();
    private conversation?: string;
    private read?: Subscription;
    private write?: Subscription;
    private cursor = 0;
    private awaitingHistory = false;
    private trailing = false;
    private continuation?: Subscription;
    private dialog?: HTMLDialogElement;
    readonly target = signal<Message | undefined>(undefined);
    readonly saving = signal(false);
    readonly error = signal('');
    readonly failed = signal(false);
    readonly canChange = canChange;
    body = '';
    mentions: MessageMention[] = [];
    action: Action = 'edit';

    constructor() {
        this.subscriptions.add(merge(timer(3000,3000), fromEvent(window,'online'), fromEvent(document,'visibilitychange'))
            .subscribe(() => { if (!document.hidden) this.refresh(); }));
    }

    select(id?: string, waitForHistory = false): void {
        this.close();
        this.read?.unsubscribe();
        this.continuation?.unsubscribe();
        this.awaitingHistory = waitForHistory;
        this.trailing = false;
        this.latest.clear();
        this.failed.set(false);
        this.cursor = 0;
        this.conversation = id;
        this.refresh();
    }

    startFromHistory(watermark = 0): boolean {
        if (!this.awaitingHistory) return false;
        this.awaitingHistory = false;
        this.cursor = watermark;
        this.refresh();
        return true;
    }

    refresh(): void {
        const id = this.conversation;
        if (!id || this.awaitingHistory) return;
        if (this.read && !this.read.closed) {
            this.trailing = true;
            return;
        }
        this.continuation?.unsubscribe();
        this.trailing = false;
        this.read = this.http.get<ChangePage>(`${base(id)}/changes`, {params:{after:this.cursor}, timeout:10000}).subscribe({
            next: page => {
                if (!page || !Array.isArray(page.changes) || !Number.isSafeInteger(page.next) ||
                    page.next < this.cursor || typeof page.more !== 'boolean' || (page.more && page.next === this.cursor)) {
                    this.failed.set(true);
                    return;
                }
                for (const wire of page.changes) {
                    const message = toMessage(wire);
                    if (!message || message.conversationId !== id || !message.revision) {
                        this.failed.set(true);
                        return;
                    }
                    this.current(message);
                }
                this.failed.set(false);
                this.cursor = page.next;
                // Yield between pages and cancel queued work on navigation.
                if (page.more || this.trailing) this.continuation = timer(page.more ? 600 : 0).subscribe(() => this.refresh());
            },
            error: () => this.failed.set(true),
        });
    }

    current(row: Message): Message {
        const known = this.latest.get(row.id);
        if (this.conversation !== row.conversationId || row.pending || row.uncertain) return row;
        if (known && (known.deletedAt || (known.revision ?? 1) >= (row.revision ?? 1))) return known;
        if ((row.revision ?? 1) <= 1) return row;
        // History, replay, linked previews and polling share one revision fence.
        // Publish the first observation even if that revision arrives before its change page.
        this.latest.set(row.id, row);
        if (this.target()?.id === row.id) {
            if (row.deletedAt) this.close();
            else this.error.set('This message changed on another device. Reopen it before saving.');
        }
        this.changes.next(row);
        return row;
    }

    open(dialog: HTMLDialogElement, message: Message): void {
        if (!canChange(message,'delete') || message.conversationId !== this.conversation) return;
        this.target.set(message);
        this.action = canChange(message,'edit') ? 'edit' : 'delete';
        this.body = message.body;
        this.mentions = [...(message.mentions ?? [])];
        this.dialog = dialog;
        dialog.showModal();
        this.focusControl();
    }

    confirmDelete(): void {
        this.action = 'delete';
        this.focusControl();
    }

    private focusControl(): void {
        const dialog = this.dialog;
        requestAnimationFrame(() => {
            if (dialog?.open && dialog === this.dialog) dialog.querySelector<HTMLElement>('textarea, footer button')?.focus();
        });
    }

    update(body: string): void {
        this.mentions = updateMentionRanges(this.body, body, this.mentions);
        this.body = body;
    }

    keydown(event: KeyboardEvent): void {
        if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
        event.preventDefault();
        this.save();
    }

    save(): void {
        const message = this.target();
        if (!message || this.saving()) return;
        if (this.action === 'edit' && (!this.body.trim() || this.body === message.body)) return;
        if (this.action === 'edit' && new TextEncoder().encode(this.body).length > 4096) {
            this.error.set('Shorten the message before saving.');
            return;
        }
        if (!canChange(message,this.action)) {
            this.error.set('The time limit for this action has passed.');
            return;
        }
        const revision = message.revision ?? 1;
        const payload = this.action === 'delete' ? {revision} : {
            revision, body:this.body, body_format:message.bodyFormat, mentions:toMessageMentionWires(this.mentions),
        };
        this.saving.set(true);
        this.error.set('');
        this.write = this.http.post<MessageWire>(`${base(message.conversationId)}/messages/${encodeURIComponent(message.id)}/${this.action}`,
            payload, {timeout:10000}).subscribe({
            next: wire => {
                const row = toMessage(wire);
                if (!row || row.id !== message.id || row.conversationId !== message.conversationId || (row.revision ?? 1) <= revision) {
                    this.error.set('Could not confirm this change. Check the message before retrying.');
                    this.saving.set(false);
                    return;
                }
                this.close();
                this.current(row);
            },
            error: (error: HttpErrorResponse) => {
                this.saving.set(false);
                this.error.set(error.status === 409 ? 'Message changed. Reopen it to see the latest version.' :
                    error.status === 404 ? 'This message is no longer available.' : 'Could not confirm this change. Check the message before retrying.');
                this.refresh();
            },
        });
    }

    close(): void {
        this.write?.unsubscribe();
        this.dialog?.close();
        this.dialog = undefined;
        this.target.set(undefined);
        this.error.set('');
        this.saving.set(false);
        this.body = '';
        this.mentions = [];
    }

    ngOnDestroy(): void {
        this.select();
        this.subscriptions.unsubscribe();
        this.changes.complete();
    }
}
