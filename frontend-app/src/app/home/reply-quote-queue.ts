import {HttpErrorResponse} from '@angular/common/http';
import {finalize, Observable, Subscription, timeout} from 'rxjs';
import {Message} from './message.model';

export class ReplyQuoteQueue {
    private replyRequests = new Subscription();
    private replyQueue: string[] = [];
    private replyActive = false;
    private replyTimer?: number;
    private replyLastRequestAt = 0;
    private replyGeneration = 0;

    constructor(
        private readonly selectedID: () => string | undefined,
        private readonly lookup: (conversationID: string, targetID: string) => Observable<Message>,
        private readonly resolve: (targetID: string, target: Message | undefined, missing: boolean) => void,
    ) {}

    // Keep pacing and Retry-After across selection changes: history shares a request budget.
    public reset(): void {
        this.replyGeneration++;
        window.clearTimeout(this.replyTimer);
        this.replyTimer = undefined;
        this.replyRequests.unsubscribe();
        this.replyRequests = new Subscription();
        this.replyQueue = [];
        this.replyActive = false;
    }

    public enqueue(targetID: string, priority: boolean): void {
        this.replyQueue = this.replyQueue.filter(id => id !== targetID);
        if (priority) this.replyQueue.unshift(targetID); else this.replyQueue.push(targetID);
        this.pumpReplyQueue();
    }

    private pumpReplyQueue(): void {
        const conversationID = this.selectedID();
        if (this.replyActive || this.replyTimer || !this.replyQueue.length || !conversationID) return;
        const delay = Math.max(0, this.replyLastRequestAt + 1000 - Date.now());
        if (delay) {
            this.replyTimer = window.setTimeout(() => { this.replyTimer = undefined; this.pumpReplyQueue(); }, delay);
            return;
        }
        const targetID = this.replyQueue.shift();
        if (!targetID) return;
        const generation = this.replyGeneration;
        this.replyActive = true;
        this.replyLastRequestAt = Date.now();
        this.replyRequests.add(this.lookup(conversationID, targetID).pipe(timeout({first: 15_000}), finalize(() => {
            if (generation !== this.replyGeneration) return;
            this.replyActive = false;
            this.pumpReplyQueue();
        })).subscribe({
            next: target => {
                if (generation !== this.replyGeneration || this.selectedID() !== conversationID) return;
                this.resolve(targetID, target, false);
            },
            error: (error: unknown) => {
                if (generation !== this.replyGeneration || this.selectedID() !== conversationID) return;
                if (error instanceof HttpErrorResponse && error.status === 429) {
                    const retrySeconds = Number(error.headers.get('Retry-After'));
                    const wait = Number.isFinite(retrySeconds) && retrySeconds > 0 ? Math.min(retrySeconds, 3600) * 1000 : 60_000;
                    this.replyLastRequestAt = Date.now() + wait - 1000;
                }
                this.resolve(targetID, undefined, error instanceof HttpErrorResponse && error.status === 404);
            },
        }));
    }
}
