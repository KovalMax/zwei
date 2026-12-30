import {HttpErrorResponse, HttpEvent, HttpRequest} from '@angular/common/http';
import {mergeMap, retry, throwError, timer} from 'rxjs';
import {backends} from '../../environments/environment';

export function chatReadRetry(request: HttpRequest<unknown>, current: () => boolean) {
    const url = new URL(request.urlWithParams, location.origin);
    // Preparing a call acknowledgement creates server state even though it uses GET.
    const safe = request.method === 'GET' && url.origin === new URL(backends.chat).origin &&
        /^\/api\/chat\/(conversations\/[^/]+\/(messages|changes)|organization|calls)$/.test(url.pathname) &&
        !url.searchParams.has('prepare_ack');
    return retry<HttpEvent<unknown>>({
        count: safe ? 1 : 0,
        delay: (error: HttpErrorResponse) => {
            if (![429, 502, 503, 504].includes(error.status) || !navigator.onLine) return throwError(() => error);
            const header = error.headers?.get('Retry-After');
            const seconds = header == null ? 1 : /^\d+$/.test(header) ? Number(header) : NaN;
            if (!Number.isFinite(seconds) || seconds > 5) return throwError(() => error);
            return timer(Math.max(1, seconds) * 1000 + Math.random() * 400).pipe(
                mergeMap(() => current() && navigator.onLine ? [true] : throwError(() => error)),
            );
        },
    });
}
