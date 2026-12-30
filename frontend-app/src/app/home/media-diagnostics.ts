import {ClientDiagnosticsService} from '../shared/client-diagnostics.service';

// One timer per call facade. Repeated state notifications must not postpone it.
export class MediaDiagnostics {
    private timer?: number;
    private report?: ReturnType<ClientDiagnosticsService['beginAttempt']>;
    private stalled = false;
    private phase = '';
    private ref?: string;

    constructor(private readonly flow: 'direct_call' | 'group_call') {}

    update(diagnostics: ClientDiagnosticsService | undefined, phase: string, missing: boolean, ref?: string): void {
        if (!diagnostics) return;
        if (phase !== this.phase) {
            if (phase === 'requesting' || phase === 'incoming') diagnostics.note('call_start');
            if (phase === 'active') diagnostics.note('call_active');
            this.phase = phase;
        }
        this.ref = ref;
        if (!missing) {
            if (phase === 'active' && this.stalled) this.report?.(this.flow, 'recovered', 0, undefined, ref);
            this.clear();
        } else if (!this.report) {
            this.report = diagnostics.beginAttempt();
            this.timer = window.setTimeout(() => {
                if (document.hidden) return;
                this.stalled = true;
                this.report?.(this.flow, 'media_stalled', 0, undefined, this.ref);
            }, 20_000);
        }
    }

    clear(): void {
        window.clearTimeout(this.timer);
        this.timer = undefined;
        this.report = undefined;
        this.stalled = false;
    }
}
