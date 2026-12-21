import {PushClickIntent} from '../pwa/push-click.service';

// A newer click or manual navigation invalidates both group and archived-direct lookups.
export class PushNavigation {
    private pending?: PushClickIntent;
    private loadingID?: string;
    private loadGeneration = 0;
    private callTimeout?: number;

    public get intent(): PushClickIntent | undefined {
        return this.pending;
    }

    public start(intent: PushClickIntent, expired: () => void): void {
        this.finish();
        this.pending = intent;
        if (intent.kind === 'message') return;
        this.callTimeout = window.setTimeout(() => {
            if (this.pending !== intent) return;
            this.finish();
            expired();
        }, 30_000);
    }

    public beginLookup(intent: PushClickIntent): number | undefined {
        if (this.pending !== intent || this.loadingID === intent.conversationID) return undefined;
        this.loadingID = intent.conversationID;
        return ++this.loadGeneration;
    }

    public isCurrent(intent: PushClickIntent, generation: number): boolean {
        return this.loadGeneration === generation && this.pending === intent && this.loadingID === intent.conversationID;
    }

    public lookupComplete(): void {
        this.loadingID = undefined;
    }

    public finish(): void {
        this.pending = undefined;
        this.loadingID = undefined;
        window.clearTimeout(this.callTimeout);
        this.callTimeout = undefined;
    }
}
