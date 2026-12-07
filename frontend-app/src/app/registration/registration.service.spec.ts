import {HttpClientTestingModule, HttpTestingController} from '@angular/common/http/testing';
import {TestBed} from '@angular/core/testing';
import {RegistrationModel} from './registration.model';
import {RegistrationService} from './registration.service';
import {backends} from '../../environments/environment';
import {HostService} from '../auth/host.service';
import {AuthService} from '../auth/auth.service';

describe('RegistrationService', () => {
    let service: RegistrationService;
    let http: HttpTestingController;

    beforeEach(() => {
        localStorage.removeItem('zwei.intended-session');
        TestBed.configureTestingModule({imports: [HttpClientTestingModule], providers: [RegistrationService]});
        service = TestBed.inject(RegistrationService);
        http = TestBed.inject(HttpTestingController);
    });

    afterEach(() => {
        localStorage.removeItem('zwei.pending-logout');
        localStorage.removeItem('zwei.pending-verification');
        localStorage.removeItem('zwei.explicit-otp-policy');
        localStorage.removeItem('zwei.intended-session');
        vi.unstubAllGlobals();
        http.verify();
    });

    it('does not send an invitation registration while sign out is pending', async () => {
        localStorage.setItem('zwei.pending-logout', '{}');
        const failed = vi.fn();
        service.registration(new RegistrationModel('user@example.test', 'password123', 'User', 'device', 'invite')).subscribe({error: failed});
        await vi.waitFor(() => expect(failed).toHaveBeenCalled());
        http.expectNone(`${backends.auth}/api/auth/v2/register`);
    });

    it('rechecks pending sign out after waiting for the cookie lock', async () => {
        let grant: (() => Promise<void>) | undefined;
        vi.stubGlobal('navigator', {locks: {request: (_name: string, _options: unknown, callback: () => Promise<void>) => {
            grant = callback;
            return new Promise<void>(() => undefined);
        }}});
        const failed = vi.fn();
        service.registration(new RegistrationModel('user@example.test', 'password123', 'User', 'device', 'invite')).subscribe({error: failed});
        expect(grant).toBeDefined();
        localStorage.setItem('zwei.pending-logout', '{}');
        void grant?.();
        await vi.waitFor(() => expect(failed).toHaveBeenCalled());
        http.expectNone(`${backends.auth}/api/auth/v2/register`);
    });

    it('rechecks interrupted verification after waiting for the cookie lock', async () => {
        let grant: (() => Promise<void>) | undefined;
        vi.stubGlobal('navigator', {locks: {request: (_name: string, _options: unknown, callback: () => Promise<void>) => {
            grant = callback;
            return new Promise<void>(() => undefined);
        }}});
        const failed = vi.fn();
        service.registration(new RegistrationModel('user@example.test', 'password123', 'User', 'device', 'invite')).subscribe({error: failed});
        localStorage.setItem('zwei.pending-verification', '{}');
        void grant?.();
        await vi.waitFor(() => expect(failed).toHaveBeenCalled());
        http.expectNone(`${backends.auth}/api/auth/v2/register`);
    });

    it('chooses independent mode if recovery policy appears while waiting for the lock', async () => {
        let grant: (() => Promise<void>) | undefined;
        vi.stubGlobal('navigator', {locks: {request: (_name: string, _options: unknown, callback: () => Promise<void>) => {
            grant = callback;
            return new Promise<void>(() => undefined);
        }}});
        const received = vi.fn();
        service.registration(new RegistrationModel('user@example.test', 'password123', 'User', 'device', 'invite')).subscribe(received);
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
        void grant?.();
        const request = await vi.waitFor(() => http.expectOne(`${backends.auth}/api/auth/v2/register`));
        expect(request.request.body.mode).toBe('independent');
        request.flush({browser_id: 'new-browser', generation: 'one', token_type: 'Bearer', access_token: `header.${btoa(JSON.stringify({sub: 'new-user'}))}.signature`, expires_in: 300}, {status: 201, statusText: 'Created'});
        await vi.waitFor(() => expect(received).toHaveBeenCalledWith({status: 'session-accepted'}));
    });

    it('uses independent invitation registration under the recovery policy and accepts only its own session', async () => {
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
        const received = vi.fn();
        service.registration(new RegistrationModel('user@example.test', 'password123', 'User', 'device', 'invite')).subscribe(received);
        const request = await vi.waitFor(() => http.expectOne(`${backends.auth}/api/auth/v2/register`));
        expect(request.request.withCredentials).toBe(true);
        expect(request.request.body).toEqual({email: 'user@example.test', password: 'password123', display_name: 'User', device_id: 'device', invitation_code: 'invite', mode: 'independent'});
        const access = `header.${btoa(JSON.stringify({sub: 'new-user'}))}.signature`;
        request.flush({browser_id: 'new-browser', generation: 'one', token_type: 'Bearer', access_token: access, expires_in: 300}, {status: 201, statusText: 'Created'});
        await vi.waitFor(() => expect(received).toHaveBeenCalledWith({status: 'session-accepted'}));
        expect(TestBed.inject(AuthService).sessionIsCurrent()).toBe(true);
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual({allowed_binding: {subject: 'new-user', browser_id: 'new-browser', generation: 'one'}});
    });

    it('keeps the lock and refuses stale invitation adoption after the caller leaves', async () => {
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
        const subscription = service.registration(new RegistrationModel('user@example.test', 'password123', 'User', 'device', 'invite')).subscribe();
        const request = await vi.waitFor(() => http.expectOne(`${backends.auth}/api/auth/v2/register`));
        subscription.unsubscribe();
        expect(request.cancelled).toBe(false);
        request.flush({browser_id: 'new-browser', generation: 'one', token_type: 'Bearer', access_token: `header.${btoa(JSON.stringify({sub: 'new-user'}))}.signature`, expires_in: 300}, {status: 201, statusText: 'Created'});
        expect(TestBed.inject(AuthService).token.value).toBeNull();
        expect(localStorage.getItem('zwei.intended-session')).toBeNull();
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual({allowed_binding: null});
    });

    it('holds the shared cookie lock until a cancelled independent invitation request terminates', async () => {
        let locked = false;
        const queue: (() => void)[] = [];
        vi.stubGlobal('navigator', {locks: {request: (_name: string, _options: unknown, callback: () => Promise<void>) => new Promise<void>((resolve, reject) => {
            const start = () => { locked = true; callback().then(() => { locked = false; resolve(); queue.shift()?.(); }, reject); };
            if (locked) queue.push(start); else start();
        })}});
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
        const subscription = service.registration(new RegistrationModel('user@example.test', 'password123', 'User', 'device', 'invite')).subscribe();
        const request = http.expectOne(`${backends.auth}/api/auth/v2/register`);
        subscription.unsubscribe();
        TestBed.inject(AuthService).requestLoginCode('user@example.test', 'device-123').subscribe();
        http.expectNone(`${backends.auth}/api/auth/v2/login/code/request`);
        request.flush({browser_id: 'new-browser', generation: 'one', token_type: 'Bearer', access_token: `header.${btoa(JSON.stringify({sub: 'new-user'}))}.signature`, expires_in: 300}, {status: 201, statusText: 'Created'});
        await Promise.resolve();
        await Promise.resolve();
        const next = http.expectOne(`${backends.auth}/api/auth/v2/login/code/request`);
        next.flush({challenge_id: 'A'.repeat(43)}, {status: 202, statusText: 'Accepted'});
        expect(TestBed.inject(AuthService).token.value).toBeNull();
    });

    it('does not retry without independent mode when the backend rejects it', async () => {
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
        const failed = vi.fn();
        service.registration(new RegistrationModel('user@example.test', 'password123', 'User', 'device', 'invite')).subscribe({error: failed});
        const request = await vi.waitFor(() => http.expectOne(`${backends.auth}/api/auth/v2/register`));
        expect(request.request.body.mode).toBe('independent');
        request.flush({error: 'invalid request'}, {status: 400, statusText: 'Bad Request'});
        await vi.waitFor(() => expect(failed).toHaveBeenCalled());
        expect(failed.mock.calls[0][0].error.error).toContain('Safe independent invitation registration is unavailable');
        http.expectNone(`${backends.auth}/api/auth/v2/register`);
        expect(TestBed.inject(AuthService).token.value).toBeNull();
    });

    it.each([{status: 409, reason: 'client_upgrade_required'}, {status: 431, reason: 'browser_cookie_capacity'}])('preserves the prior binding and surfaces $status without retry or revocation', async ({status, reason}) => {
        const previous = {subject: 'other', browser_id: 'other-browser', generation: 'one'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(previous));
        const failed = vi.fn();
        service.registration(new RegistrationModel('user@example.test', 'password123', 'User', 'device', 'invite')).subscribe({error: failed});
        const request = await vi.waitFor(() => http.expectOne(`${backends.auth}/api/auth/v2/register`));
        expect(request.request.body).toEqual({email: 'user@example.test', password: 'password123', display_name: 'User', device_id: 'device', invitation_code: 'invite', mode: 'independent'});
        request.flush({error: 'rejected', reason}, {status, statusText: 'Rejected'});
        await vi.waitFor(() => expect(failed).toHaveBeenCalled());
        expect(failed.mock.calls[0][0].error.reason).toBe(reason);
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(previous);
        http.expectNone(`${backends.auth}/api/auth/v2/register`);
        http.expectNone(`${backends.auth}/api/auth/v2/logout`);
    });

    it('does not adopt an invitation session when another tab changes and restores the local binding', async () => {
        const previous = {subject: 'old', browser_id: 'old-browser', generation: 'one'};
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: previous}));
        localStorage.setItem('zwei.intended-session', JSON.stringify(previous));
        const failed = vi.fn();
        service.registration(new RegistrationModel('user@example.test', 'password123', 'User', 'device', 'invite')).subscribe({error: failed});
        const request = await vi.waitFor(() => http.expectOne(`${backends.auth}/api/auth/v2/register`));
        localStorage.setItem('zwei.intended-session', JSON.stringify({subject: 'other', browser_id: 'other-browser', generation: 'two'}));
        window.dispatchEvent(new StorageEvent('storage', {key: 'zwei.intended-session'}));
        localStorage.setItem('zwei.intended-session', JSON.stringify(previous));
        request.flush({browser_id: 'new-browser', generation: 'three', token_type: 'Bearer', access_token: `header.${btoa(JSON.stringify({sub: 'new-user'}))}.signature`, expires_in: 300}, {status: 201, statusText: 'Created'});
        await vi.waitFor(() => expect(failed).toHaveBeenCalled());
        expect(TestBed.inject(AuthService).token.value).toBeNull();
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(previous);
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual({allowed_binding: previous});
    });

    it('retains a staged result on a storage failure so a later explicit action can repair it', async () => {
        const previous = {subject: 'old', browser_id: 'old-browser', generation: 'one'};
        const result = {subject: 'new-user', browser_id: 'new-browser', generation: 'two'};
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: previous}));
        localStorage.setItem('zwei.intended-session', JSON.stringify(previous));
        const write = Storage.prototype.setItem;
        const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key: string, value: string) {
            if (key === 'zwei.explicit-otp-policy' && !value.includes('pending_binding')) throw new Error('storage unavailable');
            return write.call(this, key, value);
        });
        const failed = vi.fn();
        service.registration(new RegistrationModel('user@example.test', 'password123', 'User', 'device', 'invite')).subscribe({error: failed});
        const request = await vi.waitFor(() => http.expectOne(`${backends.auth}/api/auth/v2/register`));
        request.flush({browser_id: result.browser_id, generation: result.generation, token_type: 'Bearer', access_token: `header.${btoa(JSON.stringify({sub: result.subject}))}.signature`, expires_in: 300}, {status: 201, statusText: 'Created'});
        storage.mockRestore();
        await vi.waitFor(() => expect(failed).toHaveBeenCalled());
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual({allowed_binding: previous, pending_binding: {pre_binding: previous, result_binding: result}});
        expect(TestBed.inject(AuthService).token.value).toBeNull();
        TestBed.inject(AuthService).requestLoginCode('user@example.test', 'device-123').subscribe();
        const code = await vi.waitFor(() => http.expectOne(`${backends.auth}/api/auth/v2/login/code/request`));
        code.flush({challenge_id: 'A'.repeat(43)}, {status: 202, statusText: 'Accepted'});
        expect(localStorage.getItem('zwei.intended-session')).toBeNull();
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual({allowed_binding: previous});
    });

    it('does not adopt an independent invitation response after the owning component is destroyed', async () => {
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
        const controller = new AbortController();
        service.registration(new RegistrationModel('user@example.test', 'password123', 'User', 'device', 'invite'), controller.signal).subscribe({error: () => {}});
        const request = await vi.waitFor(() => http.expectOne(`${backends.auth}/api/auth/v2/register`));
        controller.abort();
        expect(request.cancelled).toBe(false);
        request.flush({browser_id: 'new-browser', generation: 'one', token_type: 'Bearer', access_token: `header.${btoa(JSON.stringify({sub: 'new-user'}))}.signature`, expires_in: 300}, {status: 201, statusText: 'Created'});
        expect(TestBed.inject(AuthService).token.value).toBeNull();
        expect(localStorage.getItem('zwei.intended-session')).toBeNull();
    });

    it('allows passwordless pending registration under the explicit session policy', async () => {
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
        const received = vi.fn();
        service.registration(new RegistrationModel('user@example.test', '', 'User', 'device')).subscribe(received);
        const request = await vi.waitFor(() => http.expectOne(`${backends.auth}/api/auth/v2/register`));
        expect(request.request.body).not.toHaveProperty('password');
        request.flush({status: 'pending'}, {status: 202, statusText: 'Accepted'});
        await vi.waitFor(() => expect(received).toHaveBeenCalledWith({status: 'pending'}));
    });

    it('sends registration with credentials and returns only the access-token response', async () => {
        const received = vi.fn().mockName('received');
        const requestModel = new RegistrationModel('invitee@example.test', 'password123', 'Invitee', 'device-1', 'invite-code');
        service.registration(requestModel).subscribe(received);

        const request = await vi.waitFor(() => http.expectOne(`${backends.auth}/api/auth/v2/register`));
        expect(request.request.method).toBe('POST');
        expect(request.request.withCredentials).toBe(true);
        expect(request.request.body).toEqual({...requestModel, mode: 'independent'});

        const response = {browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: `header.${btoa(JSON.stringify({sub: 'invitee'}))}.signature`, expires_in: 300};
        request.flush(response);

        await vi.waitFor(() => expect(received).toHaveBeenCalledWith({status: 'session-accepted'}));
        expect(JSON.stringify(received.mock.calls)).not.toContain('refresh_token');
    });

    it('uses the v2 endpoint and returns pending without a session', async () => {
        const host = TestBed.inject(HostService);
        vi.spyOn(host, 'browserSessionEndpoint').mockReturnValue('/api/auth/v2/register');
        const received = vi.fn();
        service.registration(new RegistrationModel('user@example.test', 'password123', 'User', 'device')).subscribe(received);
        const request = await vi.waitFor(() => http.expectOne('/api/auth/v2/register'));
        expect(request.request.withCredentials).toBe(true);
        request.flush({status: 'pending'}, {status: 202, statusText: 'Accepted'});
        await vi.waitFor(() => expect(received).toHaveBeenCalledWith({status: 'pending'}));
    });

    it('omits passwords from ordinary registration while preserving invitation credentials', async () => {
        const ordinary = new RegistrationModel('user@example.test', '', 'User', 'device');
        service.registration(ordinary).subscribe();
        const ordinaryRequest = await vi.waitFor(() => http.expectOne(`${backends.auth}/api/auth/v2/register`));
        expect(ordinaryRequest.request.body).not.toHaveProperty('password');
        expect(ordinaryRequest.request.body).not.toHaveProperty('mode');
        ordinaryRequest.flush({status: 'pending'}, {status: 202, statusText: 'Accepted'});

        const invitation = new RegistrationModel('invite@example.test', 'password123', 'Invitee', 'device', 'invite-code');
        service.registration(invitation).subscribe();
        const invitationRequest = await vi.waitFor(() => http.expectOne(`${backends.auth}/api/auth/v2/register`));
        expect(invitationRequest.request.body).toHaveProperty('password', 'password123');
        expect(invitationRequest.request.body.mode).toBe('independent');
        invitationRequest.flush({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: `header.${btoa(JSON.stringify({sub: 'user'}))}.signature`, expires_in: 300});
    });

    it('accepts only a complete v2 invitation session and strips unexpected fields', async () => {
        const host = TestBed.inject(HostService);
        vi.spyOn(host, 'browserSessionEndpoint').mockReturnValue('/api/auth/v2/register');
        const received = vi.fn();
        service.registration(new RegistrationModel('user@example.test', 'password123', 'User', 'device', 'invite')).subscribe(received);
        const request = await vi.waitFor(() => http.expectOne('/api/auth/v2/register'));
        request.flush({browser_id: 'browser', generation: 'generation', token_type: 'Bearer', access_token: `header.${btoa(JSON.stringify({sub: 'user'}))}.signature`, expires_in: 300, refresh_token: 'unexpected'}, {status: 201, statusText: 'Created'});
        await vi.waitFor(() => expect(received).toHaveBeenCalledWith({status: 'session-accepted'}));
        expect(JSON.stringify(received.mock.calls)).not.toContain('unexpected');
    });

    it('rejects a v2 session without selectors', async () => {
        const host = TestBed.inject(HostService);
        vi.spyOn(host, 'browserSessionEndpoint').mockReturnValue('/api/auth/v2/register');
        const failed = vi.fn();
        service.registration(new RegistrationModel('user@example.test', 'password123', 'User', 'device', 'invite')).subscribe({error: failed});
        const request = await vi.waitFor(() => http.expectOne('/api/auth/v2/register'));
        request.flush({token_type: 'Bearer', access_token: 'access', expires_in: 300});
        await vi.waitFor(() => expect(failed).toHaveBeenCalled());
    });

    it('rejects a session response for ordinary registration', async () => {
        const host = TestBed.inject(HostService);
        vi.spyOn(host, 'browserSessionEndpoint').mockReturnValue('/api/auth/v2/register');
        const failed = vi.fn();
        service.registration(new RegistrationModel('user@example.test', 'password123', 'User', 'device')).subscribe({error: failed});
        const request = await vi.waitFor(() => http.expectOne('/api/auth/v2/register'));
        request.flush({browser_id: 'browser', generation: 'generation', token_type: 'Bearer', access_token: 'access', expires_in: 300});
        await vi.waitFor(() => expect(failed).toHaveBeenCalled());
    });
});
