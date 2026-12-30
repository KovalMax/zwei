import {HttpErrorResponse} from '@angular/common/http';
import {ClientDiagnosticsService} from './client-diagnostics.service';

describe('ClientDiagnosticsService', () => {
    it('links network failures briefly and replenishes reporting capacity for long-running pages', () => {
        let now = 0;
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
        const send = vi.spyOn(window, 'fetch').mockResolvedValue(new Response(null, {status: 204}));
        try {
            const diagnostics = new ClientDiagnosticsService();
            diagnostics.recordAPISuccess();
            now = 200;
            const fail = () => diagnostics.beginAttempt()('chat_history', 'request_failed', 504, crypto.randomUUID());
            for (let i = 0; i < 25; i++) fail();
            expect(send).toHaveBeenCalledTimes(24);
            const network = (index: number) => JSON.parse(String(send.mock.calls[index][1]?.body)).network;
            expect(network(0).api_success_age_ms).toBe(200);
            expect(network(1).burst).toBe(network(0).burst);
            now += 30_000;
            fail();
            expect(network(24).burst).not.toBe(network(0).burst);
        } finally {
            clock.mockRestore();
            send.mockRestore();
        }
    });

    it('correlates a subsequent success and clears diagnostic history on account changes', () => {
        const send = vi.spyOn(window, 'fetch').mockResolvedValue(new Response(null, {status: 204}));
        try {
            const diagnostics = new ClientDiagnosticsService();
            diagnostics.note('chat_open');
            diagnostics.apiAttempt('chat_history', 'GET')(new HttpErrorResponse({status: 504}));
            diagnostics.apiAttempt('chat_history', 'GET')();
            const event = (i: number) => JSON.parse(String(send.mock.calls[i][1]?.body));
            expect(event(1)).toMatchObject({attempt: event(0).attempt, outcome: 'next_success'});
            const stale = diagnostics.apiAttempt('pictures', 'GET');
            diagnostics.resetSession();
            stale(new HttpErrorResponse({status: 500}));
            diagnostics.reportRuntimeFailure(new TypeError('secret'));
            expect(event(2)).toMatchObject({trail: [], fingerprint: 'type'});
            expect(event(2).page_ref).not.toBe(event(0).page_ref);
            expect(event(2).operation_ref).toBeUndefined();
        } finally {
            send.mockRestore();
        }
    });

    it('sends allowlisted context without credentials, referrer, or invalid identifiers', () => {
        const send = vi.spyOn(window, 'fetch').mockResolvedValue(new Response(null, {status: 204}));
        try {
            const requestID = 'bcd1af39-768e-4efb-864d-60fc42469423';
            const report = new ClientDiagnosticsService().beginAttempt();
            report('chat_history', 'request_failed', 503, requestID, 'private unsupported identifier');
            const [url, options] = send.mock.calls[0];
            expect(url).toBe('/api/auth/client-diagnostics');
            expect(options).toMatchObject({credentials: 'omit', referrerPolicy: 'no-referrer', keepalive: true});
            expect(JSON.parse(String(options?.body))).toMatchObject({
                flow: 'chat_history', outcome: 'request_failed', http_status: 503, request_id: requestID,
            });
            expect(String(options?.body)).not.toContain('private unsupported identifier');
        } finally {
            send.mockRestore();
        }
    });

    it('reports the same runtime exception only once without its message', () => {
        const send = vi.spyOn(window, 'fetch').mockResolvedValue(new Response(null, {status: 204}));
        try {
            const diagnostics = new ClientDiagnosticsService();
            const error = new Error('private exception text');
            diagnostics.reportRuntimeFailure(error);
            diagnostics.reportRuntimeFailure(error);
            expect(send).toHaveBeenCalledOnce();
            expect(String(send.mock.calls[0][1]?.body)).not.toContain(error.message);
        } finally {
            send.mockRestore();
        }
    });
});
