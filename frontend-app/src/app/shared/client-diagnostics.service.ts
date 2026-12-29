import {Injectable} from '@angular/core';
import {HttpErrorResponse} from '@angular/common/http';

export type DiagnosticFlow = 'unknown' | 'activation' | 'password_setup' | 'password_reset' |
    'password_sign_in' | 'email_code_request' | 'email_code_verify' | 'session_restore' | 'worker_update' |
    'registration' | 'account_session' | 'profile' | 'admin' | 'push' | 'chat_list' | 'chat_history' |
    'group_settings' | 'people_search' | 'pictures' | 'call_history' | 'message_sync' | 'chat_preferences' |
    'realtime' | 'message_send' | 'direct_call' | 'group_call' | 'runtime' | 'media_search';
type DiagnosticOutcome = 'link_missing' | 'link_invalid' | 'form_ready' | 'submit_started' | 'submit_succeeded' | 'submit_failed' |
    'restore_failed' | 'update_check_failed' | 'update_install_failed' | 'update_activation_failed' | 'worker_unrecoverable' |
    'request_failed' | 'reconnect_stalled' | 'delivery_delayed' | 'delivery_rejected' | 'call_failed' |
    'camera_failed' | 'playback_blocked' | 'screen_share_failed' | 'unexpected_error' | 'bootstrap_failed' | 'push_enrollment_failed';

const requestIDPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function diagnosticHTTPContext(error: unknown): [status: number, requestID?: string] {
    return error instanceof HttpErrorResponse ? [error.status, error.headers.get('X-Request-ID') ?? undefined] : [0];
}

@Injectable({providedIn: 'platform'})
export class ClientDiagnosticsService {
    private remainingReports = 24;
    private readonly offlineReports: string[] = [];
    private readonly reportedErrors = new WeakSet<object>();

    public reportRuntimeFailure(error: unknown): void {
        if (typeof error === 'object' && error !== null) {
            if (this.reportedErrors.has(error)) return;
            this.reportedErrors.add(error);
        }
        this.beginAttempt()('runtime', 'unexpected_error');
    }

    public observeBrowserErrors(): void {
        window.addEventListener('error', (event: Event) => {
            if (event instanceof ErrorEvent) this.reportRuntimeFailure(event.error);
            else if (event.target instanceof HTMLScriptElement && event.target.src.startsWith(`${location.origin}/`)) {
                this.beginAttempt()('runtime', 'bootstrap_failed');
            }
        }, true);
        window.addEventListener('unhandledrejection', event => this.reportRuntimeFailure(event.reason));
        window.addEventListener('online', () => {
            for (const body of this.offlineReports.splice(0)) this.send(body);
        });
    }

    public beginAttempt(): (flow: DiagnosticFlow, outcome: DiagnosticOutcome, status?: number, requestID?: string, supportRef?: string) => void {
        const attempt = globalThis.crypto?.randomUUID?.();
        const started = performance.now();
        return (flow, outcome, status = 0, requestID, supportRef) => {
            if (!attempt || this.remainingReports <= 0) return;
            this.remainingReports--;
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
                elapsed_ms: Math.min(600_000, Math.round(performance.now() - started)),
                http_status: status >= 400 && status <= 599 ? status : 0,
                request_id: requestID && requestIDPattern.test(requestID) ? requestID : undefined,
                support_ref: supportRef && requestIDPattern.test(supportRef) ? supportRef : undefined,
                offline: !navigator.onLine,
            });
            if (navigator.onLine) this.send(body);
            else {
                if (this.offlineReports.length === 8) this.offlineReports.shift();
                this.offlineReports.push(body);
            }
        };
    }

    private send(body: string): void {
        void fetch('/api/auth/client-diagnostics', {
            method: 'POST',
            credentials: 'omit',
            redirect: 'error',
            referrerPolicy: 'no-referrer',
            keepalive: true,
            headers: {'Content-Type': 'application/json'},
            body,
        }).catch(() => undefined);
    }
}
