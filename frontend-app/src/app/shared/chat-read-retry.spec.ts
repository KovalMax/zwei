import {HttpErrorResponse, HttpHeaders, HttpRequest} from '@angular/common/http';
import {defer, throwError} from 'rxjs';
import {backends} from '../../environments/environment';
import {chatReadRetry} from './chat-read-retry';

describe('chat read retry', () => {
    afterEach(() => vi.useRealTimers());

    it.each([
        ['GET', 'conversations/a/messages', '2', true, 2],
        ['GET', 'calls?prepare_ack=true', '2', true, 1],
        ['POST', 'organization', '2', true, 1],
        ['GET', 'organization', '60', true, 1],
        ['GET', 'calls', '2', false, 1],
    ] as const)('bounds %s %s retry with delay %s and current session %s', (method, path, delay, current, expected) => {
        vi.useFakeTimers();
        const req = new HttpRequest(method, `${backends.chat}/api/chat/${path}`, null);
        const failure = new HttpErrorResponse({status: 429, headers: new HttpHeaders({'Retry-After': delay})});
        const send = vi.fn(() => throwError(() => failure));
        const error = vi.fn();
        defer(send).pipe(chatReadRetry(req, () => current)).subscribe({error});
        vi.advanceTimersByTime(1999);
        expect(send).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(5000);
        expect(send).toHaveBeenCalledTimes(expected);
        expect(error).toHaveBeenCalledWith(failure);
    });
});
