import {compareActivityInstants} from './conversation-activity';
import type {Conversation} from './conversation.model';
import type {Message} from './message.model';

const MAX_OBSERVED_MESSAGES = 256;

export interface ReadPosition {
    sequence: number;
    createdAt: string;
}

interface ObservedMessage extends ReadPosition {
    incoming: boolean;
    version: number;
}

interface UnreadSnapshot {
    lastMessageAt: string;
    unreadCount: number;
    createdAt: string;
    version: number;
}

/** Reconciles an unsequenced list aggregate with sequenced, deduplicated socket activity. */
export class ConversationReadState {
    private snapshot?: UnreadSnapshot;
    private lastMessageAt?: string;
    private readonly observed = new Map<number, ObservedMessage>();
    private overflowAt?: string;
    private confirmedVersion = 0;
    private confirmedAt?: string;
    private confirmed = 0;

    constructor(initial?: Conversation) {
        if (initial) {
            this.snapshot = {...this.snapshotFields(initial), version: 0};
            this.lastMessageAt = initial.lastMessageAt;
        }
    }

    get confirmedSequence(): number { return this.confirmed; }

    // The sender stores one strictly increasing activity time on both the message and its conversation.
    // Use this to identify snapshot overlap, and use the explicit sequence to account for a read.
    observe(message: Pick<Message, 'sequence' | 'createdAt'>, incoming: boolean, version: number): boolean {
        this.advanceActivity(message.createdAt);
        if (message.sequence <= this.confirmed) {
            this.rememberConfirmedActivity(message.createdAt);
            return false;
        }
        if (this.observed.has(message.sequence)) return false;
        if (this.observed.size === MAX_OBSERVED_MESSAGES) {
            const covered = [...this.observed.values()].find(item => !this.addsUnread(item));
            if (covered) this.observed.delete(covered.sequence);
            else {
                if (this.overflowAt && compareActivityInstants(message.createdAt, this.overflowAt) <= 0) return false;
                this.overflowAt = message.createdAt;
                return true;
            }
        }
        this.observed.set(message.sequence, {sequence: message.sequence, createdAt: message.createdAt, incoming, version});
        return false;
    }

    confirm(sequence: number, version: number, loadedAt?: string): boolean {
        if (sequence <= this.confirmed) {
            if (loadedAt) this.rememberConfirmedActivity(loadedAt);
            return false;
        }
        this.confirmed = sequence;
        this.confirmedVersion = version;
        if (loadedAt) this.rememberConfirmedActivity(loadedAt);
        for (const [observedSequence, message] of this.observed) {
            if (observedSequence > sequence) continue;
            this.rememberConfirmedActivity(message.createdAt);
            this.observed.delete(observedSequence);
        }
        return (this.snapshot?.unreadCount ?? 0) > 0;
    }

    merge(conversation: Conversation, version: number): boolean {
        const {lastMessageAt, unreadCount} = conversation;
        this.advanceActivity(lastMessageAt);
        if (this.snapshot && (version < this.snapshot.version || compareActivityInstants(lastMessageAt, this.snapshot.lastMessageAt) < 0)) return false;
        if (version < this.confirmedVersion) {
            // Even a zero from this request could be older than unread activity we already projected.
            return this.overflowAt !== undefined || (unreadCount > 0 && !this.covers(lastMessageAt, this.confirmedAt));
        }
        this.snapshot = {...this.snapshotFields(conversation), version};
        if (this.overflowAt && compareActivityInstants(lastMessageAt, this.overflowAt) >= 0) this.overflowAt = undefined;
        return this.overflowAt !== undefined;
    }

    project<T extends Conversation>(conversation: T, optimistic?: ReadPosition): T {
        const snapshot = this.snapshot;
        let unreadCount = snapshot && !this.covers(snapshot.lastMessageAt, optimistic?.createdAt) ? snapshot.unreadCount : 0;
        for (const message of this.observed.values()) {
            if (message.sequence > (optimistic?.sequence ?? 0) && this.addsUnread(message)) unreadCount++;
        }
        const lastMessageAt = this.lastMessageAt && compareActivityInstants(this.lastMessageAt, conversation.lastMessageAt) > 0
            ? this.lastMessageAt : conversation.lastMessageAt;
        return unreadCount === conversation.unreadCount && lastMessageAt === conversation.lastMessageAt
            ? conversation : {...conversation, unreadCount, lastMessageAt};
    }

    private snapshotFields({lastMessageAt, unreadCount, createdAt}: Conversation): Omit<UnreadSnapshot, 'version'> {
        return {lastMessageAt, unreadCount, createdAt};
    }

    private addsUnread(message: ObservedMessage): boolean {
        if (!message.incoming) return false;
        const snapshot = this.snapshot;
        if (!snapshot) return true;
        const ordering = compareActivityInstants(message.createdAt, snapshot.lastMessageAt);
        // An empty conversation with an equal-time synthetic arrival has no message to overlap.
        return ordering > 0 || (ordering === 0 && snapshot.unreadCount === 0 &&
            compareActivityInstants(snapshot.createdAt, snapshot.lastMessageAt) === 0 && message.version > snapshot.version);
    }

    private rememberConfirmedActivity(createdAt: string): void {
        if (!this.confirmedAt || compareActivityInstants(createdAt, this.confirmedAt) > 0) this.confirmedAt = createdAt;
        if (this.snapshot && this.snapshot.version < this.confirmedVersion && this.covers(this.snapshot.lastMessageAt, this.confirmedAt)) {
            this.snapshot.unreadCount = 0;
        }
    }

    private advanceActivity(createdAt: string): void {
        if (!this.lastMessageAt || compareActivityInstants(createdAt, this.lastMessageAt) > 0) this.lastMessageAt = createdAt;
    }

    private covers(lastMessageAt: string, knownThroughAt?: string): boolean {
        return knownThroughAt !== undefined && compareActivityInstants(lastMessageAt, knownThroughAt) <= 0;
    }
}
