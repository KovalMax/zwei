import {Injectable} from '@angular/core';
import {HttpErrorResponse} from '@angular/common/http';

export type DiagnosticFlow = 'unknown' | 'activation' | 'password_setup' | 'password_reset' |
    'password_sign_in' | 'email_code_request' | 'email_code_verify' | 'session_restore' | 'worker_update' |
    'registration' | 'account_session' | 'profile' | 'admin' | 'push' | 'chat_list' | 'chat_history' |
    'group_settings' | 'people_search' | 'pictures' | 'call_history' | 'message_sync' | 'chat_preferences' |
    'realtime' | 'message_send' | 'direct_call' | 'group_call' | 'runtime' | 'media_search';
type Crumb = 'foreground' | 'background' | 'online' | 'offline' | 'chat_open' | 'history_loaded' | 'send' |
    'socket_ready' | 'socket_lost' | 'call_start' | 'call_active' | 'cookie_recovery' | 'api_failed';
type DiagnosticOutcome = 'recovered' | 'next_success' | 'cookie_capacity' | 'recovery_failed' | 'history_stalled' |
    'scroll_mismatch' | 'duplicate_message' | 'pending_after_ack' | 'picture_render_failed' | 'media_stalled' |
    'composer_stalled' | 'resume_stalled' | 'session_mismatch' | 'dialog_unusable' |
    'link_missing' | 'link_invalid' | 'form_ready' | 'submit_started' | 'submit_succeeded' | 'submit_failed' |
    'restore_failed' | 'update_check_failed' | 'update_install_failed' | 'update_activation_failed' | 'worker_unrecoverable' |
    'request_failed' | 'reconnect_stalled' | 'delivery_delayed' | 'delivery_rejected' | 'call_failed' |
    'camera_failed' | 'playback_blocked' | 'screen_share_failed' | 'unexpected_error' | 'bootstrap_failed' | 'push_enrollment_failed';

const requestIDPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function diagnosticHTTPContext(error: unknown): [status: number, requestID?: string] {
    return error instanceof HttpErrorResponse ? [error.status, error.headers.get('X-Request-ID') ?? undefined] : [0];
}

@Injectable({providedIn: 'platform'})
export class ClientDiagnosticsService {
    private page?: string;
    private operation?: string;
    private readonly trail: {code: Crumb; time: number}[] = [];
    private readonly failures = new Map<string, {at: number; report: ReturnType<ClientDiagnosticsService['beginAttempt']>}>();
    private readonly repeats = new Map<string, number>();
    private suppressed = 0;
    private retryTimer?: number;
    private critical = 3;

    public resetSession(): void {
        this.page = undefined;
        this.operation = undefined;
        this.networkBurst = undefined;
        this.lastSuccessAt = this.resumedAt = this.onlineAt = undefined;
        this.trail.length = 0;
        this.offlineReports.length = 0;
        this.suppressed = 0;
        this.failures.clear();
        this.repeats.clear();
        window.clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
    }

    public note(code: Crumb): void {
        if (code === 'chat_open' || code === 'cookie_recovery') this.operation = globalThis.crypto?.randomUUID?.();
        this.trail.push({code, time: performance.now()});
        if (this.trail.length > 24) this.trail.shift();
    }

    public apiAttempt(flow: DiagnosticFlow, method: string) {
        const verb = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(method) ? method : 'OTHER';
        const key = `${verb}:${flow}`;
        const report = this.beginAttempt({method: verb});
        const page = this.page;
        return (error?: HttpErrorResponse) => {
            if (page !== this.page) return;
            if (error) {
                this.note('api_failed');
                report(flow, 'request_failed', ...diagnosticHTTPContext(error));
                if (!error.status || error.status >= 500) this.failures.set(key, {at: performance.now(), report});
                return;
            }
            this.recordAPISuccess();
            const failed = this.failures.get(key);
            this.failures.delete(key);
            if (failed && performance.now() - failed.at < 60_000) failed.report(flow, 'next_success');
        };
    }
    private remainingReports = 24;
    private refillAt = performance.now();
    private resumedAt?: number;
    private onlineAt?: number;
    private lastSuccessAt?: number;
    private networkBurst?: {id: string; started: number};
    private readonly offlineReports: string[] = [];
    private readonly reportedErrors = new WeakSet<object>();

    public reportRuntimeFailure(error: unknown): void {
        if (typeof error === 'object' && error !== null) {
            if (this.reportedErrors.has(error)) return;
            this.reportedErrors.add(error);
        }
        const kind = error instanceof TypeError ? 'type' : error instanceof RangeError ? 'range' :
            error instanceof ReferenceError ? 'reference' : error instanceof SyntaxError ? 'syntax' : 'other';
        let location = '';
        try {
            if (error instanceof Error && typeof error.stack === 'string') {
                for (const frame of error.stack.slice(0, 2048).split('\n')) {
                    if (!frame.includes(`${window.location.origin}/`)) continue;
                    const match = /\/((?:main|chunk|polyfills)-[A-Za-z0-9_-]{8})\.js:(\d{1,7}):(\d{1,7})\)?$/.exec(frame);
                    if (match) { location = `:${match[1]}:${match[2]}:${match[3]}`; break; }
                }
            }
        } catch { /* Stack access is optional. */ }
        this.beginAttempt({fingerprint: kind + location})('runtime', 'unexpected_error');
    }

    public observeBrowserErrors(): void {
        document.addEventListener('toggle', event => {
            const dialog = event.target;
            if (!(dialog instanceof HTMLDialogElement) || !dialog.open) return;
            const report = this.beginAttempt();
            window.setTimeout(() => {
                if (!dialog.open || !dialog.isConnected || document.hidden ||
                    dialog.querySelector('[aria-busy="true"], [role="status"], app-loading-spinner')) return;
                const controls = dialog.querySelectorAll<HTMLElement>('button:enabled, input:enabled, textarea:enabled, select:enabled, a[href], [tabindex="0"]');
                if (!Array.from(controls).some(control => control.getClientRects().length > 0)) {
                    report('runtime', 'dialog_unusable');
                }
            }, 2000);
        }, true);
        document.addEventListener('visibilitychange', () => {
            this.note(document.hidden ? 'background' : 'foreground');
            if (!document.hidden) this.resumedAt = performance.now();
        });
        window.addEventListener('error', (event: Event) => {
            if (event instanceof ErrorEvent) this.reportRuntimeFailure(event.error);
            else if (event.target instanceof HTMLScriptElement && event.target.src.startsWith(`${location.origin}/`)) {
                this.beginAttempt()('runtime', 'bootstrap_failed');
            }
        }, true);
        window.addEventListener('unhandledrejection', event => this.reportRuntimeFailure(event.reason));
        window.addEventListener('offline', () => this.note('offline'));
        window.addEventListener('online', () => {
            this.note('online');
            this.onlineAt = performance.now();
            for (const body of this.offlineReports.splice(0)) void this.send(body);
        });
    }

    public recordAPISuccess(): void {
        this.lastSuccessAt = performance.now();
    }

    private networkContext(now: number, attempt: string) {
        if (!this.networkBurst || now - this.networkBurst.started >= 30_000) {
            this.networkBurst = {id: attempt, started: now};
        }
        const age = (time?: number) => time === undefined ? undefined : Math.min(600_000, Math.round(now - time));
        let controlled: boolean | undefined;
        try {
            controlled = !!navigator.serviceWorker?.controller;
        } catch {
            // Some browser privacy settings deny service worker access.
        }
        return {
            burst: this.networkBurst.id, worker_controlled: controlled, hidden: document.hidden,
            resume_age_ms: age(this.resumedAt), online_age_ms: age(this.onlineAt),
            api_success_age_ms: age(this.lastSuccessAt),
        };
    }

    public beginAttempt(context: {method?: string; fingerprint?: string} = {}): (flow: DiagnosticFlow, outcome: DiagnosticOutcome, status?: number, requestID?: string, supportRef?: string) => void {
        const attempt = globalThis.crypto?.randomUUID?.();
        const page = this.page ??= globalThis.crypto?.randomUUID?.();
        const operation = this.operation;
        const started = performance.now();
        return (flow, outcome, status = 0, requestID, supportRef) => {
            if (!attempt || page !== this.page) return;
            const now = performance.now();
            const key = `${flow}:${outcome}:${status}:${context.method ?? context.fingerprint ?? ''}`;
            if (now - (this.repeats.get(key) ?? -Infinity) < 2000 && !requestID && !supportRef) {
                this.suppressed++;
                return;
            }
            if (this.repeats.size >= 64) this.repeats.clear();
            this.repeats.set(key, now);
            const refill = Math.floor((now - this.refillAt) / 10_000);
            if (refill > 0) {
                this.critical = Math.min(3, this.critical + refill);
                this.remainingReports = Math.min(24, this.remainingReports + refill);
                this.refillAt += refill * 10_000;
            }
            if (this.remainingReports > 0) this.remainingReports--;
            else if (this.critical && (flow === 'runtime' || outcome === 'restore_failed')) this.critical--;
            else { this.suppressed++; return; }
            const userAgent = navigator.userAgent;
            const browser = /Firefox|FxiOS/.test(userAgent) ? 'firefox'
                : /Chrome|Chromium|CriOS|Edg/.test(userAgent) ? 'chromium'
                : /AppleWebKit/.test(userAgent) ? 'webkit' : 'other';
            const standalone = window.matchMedia('(display-mode: standalone)').matches ||
                (navigator as Navigator & {standalone?: boolean}).standalone === true;
            const build = Array.from(document.scripts, script => script.getAttribute('src'))
                .map(src => /^(?:\.\/|\/)?main-([A-Z0-9]{8})\.js$/.exec(src ?? '')?.[1])
                .find(Boolean);
            const body = JSON.stringify({
                version: 1, attempt, flow, outcome, browser, build, mode: standalone ? 'standalone' : 'tab',
                page_ref: page, operation_ref: operation, method: context.method, fingerprint: context.fingerprint,
                suppressed: Math.min(this.suppressed, 65535) || undefined,
                trail: this.trail.filter(item => now - item.time < 60_000).slice(-12)
                    .map(item => `${item.code}:${Math.floor((now - item.time) / 100)}`),
                elapsed_ms: Math.min(600_000, Math.round(performance.now() - started)),
                http_status: status >= 400 && status <= 599 ? status : 0,
                request_id: requestID && requestIDPattern.test(requestID) ? requestID : undefined,
                support_ref: supportRef && requestIDPattern.test(supportRef) ? supportRef : undefined,
                offline: !navigator.onLine,
                network: outcome === 'request_failed' && (status === 504 || status === 0)
                    ? this.networkContext(now, attempt) : undefined,
            });
            this.suppressed = 0;
            if (navigator.onLine) void this.send(body);
            else {
                if (this.offlineReports.length === 8) this.offlineReports.shift();
                this.offlineReports.push(body);
            }
        };
    }

    private async send(body: string, retry = true): Promise<void> {
        const page = this.page;
        try {
            const response = await fetch('/api/auth/client-diagnostics', {
                method: 'POST',
                credentials: 'omit',
                redirect: 'error',
                referrerPolicy: 'no-referrer',
                keepalive: true,
                headers: {'Content-Type': 'application/json'},
                body,
            });
            if (response.status < 500) return;
        } catch { /* One shared retry slot prevents reporting storms. */ }
        if (retry && page === this.page && this.retryTimer === undefined) {
            this.retryTimer = window.setTimeout(() => {
                this.retryTimer = undefined;
                void this.send(body, false);
            }, 5000);
        }
    }
}
