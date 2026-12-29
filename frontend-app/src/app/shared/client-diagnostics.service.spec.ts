import {ClientDiagnosticsService} from './client-diagnostics.service';

describe('ClientDiagnosticsService', () => {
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
