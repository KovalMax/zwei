import {HttpErrorResponse, HttpHandler, HttpInterceptor, HttpRequest, HttpResponse} from '@angular/common/http';
import {inject, Injectable} from '@angular/core';
import {tap} from 'rxjs';
import {backends} from '../../environments/environment';
import {ClientDiagnosticsService, DiagnosticFlow} from './client-diagnostics.service';

const firstPartyOrigins = new Set([backends.auth, backends.admin, backends.chat].map(url => new URL(url).origin));
const operations: readonly [RegExp, DiagnosticFlow][] = [
    [/^\/api\/admin\//, 'admin'],
    [/^\/api\/auth\/register(?:\/|$)|^\/api\/auth\/v3\/register\//, 'registration'],
    [/^\/api\/auth\/(?:push\/|push-subscription(?:\/|$))/, 'push'],
    [/^\/api\/auth\/(?:me|media-policy)$/, 'profile'],
    [/^\/api\/auth\/ws-ticket$/, 'realtime'],
    [/^\/api\/auth\/(?:v3\/)?logout(?:\/|$)/, 'account_session'],
    [/^\/api\/chat\/conversations\/[^/]+\/messages(?:\/|$)/, 'chat_history'],
    [/^\/api\/chat\/conversations\/[^/]+\/(?:receipts|read|changes)(?:\/|$)/, 'message_sync'],
    [/^\/api\/chat\/conversations(?:\/|$)/, 'chat_list'],
    [/^\/api\/chat\/groups(?:\/|$)/, 'group_settings'],
    [/^\/api\/chat\/users\/search$/, 'people_search'],
    [/^\/api\/chat\/pictures(?:\/|$)/, 'pictures'],
    [/^\/api\/chat\/calls(?:\/|$)/, 'call_history'],
    [/^\/api\/chat\/organization(?:\/|$)/, 'chat_preferences'],
];

@Injectable()
export class DiagnosticInterceptor implements HttpInterceptor {
    private readonly diagnostics = inject(ClientDiagnosticsService);

    public intercept(request: HttpRequest<unknown>, next: HttpHandler) {
        let url: URL;
        try {
            url = new URL(request.url, window.location.origin);
        } catch {
            return next.handle(request);
        }
        const flow = url && firstPartyOrigins.has(url.origin)
            ? operations.find(([pattern]) => pattern.test(url.pathname))?.[1] : undefined;
        if (!flow) return next.handle(request);
        const report = this.diagnostics.apiAttempt(flow, request.method);
        return next.handle(request).pipe(tap({
            next: event => {
                if (event instanceof HttpResponse && event.ok) report();
            },
            error: (error: unknown) => {
                if (error instanceof HttpErrorResponse) {
                    report(error);
                }
            },
        }));
    }
}
