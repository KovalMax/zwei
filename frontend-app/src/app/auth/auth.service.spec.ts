import { HttpClientTestingModule, HttpTestingController } from '@angular/common/http/testing';
import { HttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';

import { backends } from '../../environments/environment';
import { backends as productionBackends } from '../../environments/environment.prod';
import { AuthService, LegacyVerificationBindingConflictError, VerificationRestartPendingError } from './auth.service';
import { HostService } from './host.service';
import { AuthCookieLockService, AuthCookieLockUnavailableError } from './auth-cookie-lock.service';
import { RegistrationService } from '../registration/registration.service';
import { RegistrationModel } from '../registration/registration.model';

describe('AuthService', () => {
    const jwt = (sub: string, suffix = '') => `header.${btoa(JSON.stringify({sub}))}.${suffix || 'signature'}`;
    let service: AuthService;
    let http: HttpTestingController;

    beforeEach(() => {
        localStorage.removeItem('zwei.intended-session');
        localStorage.removeItem('zwei.pending-logout');
        localStorage.removeItem('zwei.pending-verification');
        localStorage.removeItem('zwei.explicit-otp-policy');
        vi.stubGlobal('navigator', {locks: {request: (_name: string, _options: unknown, callback: () => Promise<void>) => callback()}});
        TestBed.configureTestingModule({ imports: [HttpClientTestingModule], providers: [RegistrationService] });
        service = TestBed.inject(AuthService);
        http = TestBed.inject(HttpTestingController);
    });

    afterEach(() => { http.verify(); localStorage.removeItem('zwei.pending-verification'); localStorage.removeItem('zwei.explicit-otp-policy'); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

    it('reads and validates account-independent OTP availability without mutating a browser session', () => {
        let enabled: boolean | undefined;
        service.loginCodeAvailability().subscribe(value => enabled = value);
        const request = http.expectOne(`${backends.auth}/api/auth/v2/login/code/availability`);
        expect(request.request.method).toBe('GET');
        expect(request.request.withCredentials).toBe(true);
        request.flush({enabled: false});
        expect(enabled).toBe(false);
        let failed = false;
        service.loginCodeAvailability().subscribe({error: () => failed = true});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/availability`).flush({enabled: 'yes'});
        expect(failed).toBe(true);
    });

    it('does not leave sign-in options checking indefinitely', async () => {
        vi.useFakeTimers();
        try {
            let failed = false;
            service.loginCodeAvailability().subscribe({error: () => failed = true});
            const request = http.expectOne(`${backends.auth}/api/auth/v2/login/code/availability`);
            await vi.advanceTimersByTimeAsync(10_001);
            expect(failed).toBe(true);
            expect(request.cancelled).toBe(true);
        } finally { vi.useRealTimers(); }
    });

    it('requests and verifies a credentialed code and accepts the resulting browser session', () => {
        const id = 'A'.repeat(43);
        const publishedWhilePending: boolean[] = [];
        const observer = service.token.subscribe(token => { if (token) publishedWhilePending.push(service.pendingVerification); });
        let challenge = '';
        service.requestLoginCode('person@example.com', 'device-123').subscribe(value => challenge = value);
        const request = http.expectOne(`${backends.auth}/api/auth/v2/login/code/request`);
        expect(request.request.body).toEqual({email: 'person@example.com', device_id: 'device-123'});
        expect(request.request.withCredentials).toBe(true);
        request.flush({challenge_id: id}, {status: 202, statusText: 'Accepted'});
        expect(challenge).toBe(id);
        service.verifyLoginCode(challenge, '01234567', 'device-123').subscribe();
        const verify = http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`);
        expect(verify.request.body).toEqual({challenge_id: id, code: '01234567', device_id: 'device-123', device_name: 'Browser', mode: 'independent'});
        expect(verify.request.withCredentials).toBe(true);
        verify.flush({browser_id: 'browser', generation: 'one', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
        expect(service.sessionIsCurrent()).toBe(true);
        expect(publishedWhilePending).toEqual([false]);
        observer.unsubscribe();
    });

    it('retains a durable intent and does not adopt a verification after the caller cancels', () => {
        const challenge = 'A'.repeat(43);
        const subscription = service.verifyLoginCode(challenge, '01234567', 'device-123').subscribe();
        const request = http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`);
        expect(JSON.parse(localStorage.getItem('zwei.pending-verification')!)).toEqual({challenge_id: challenge, device_id: 'device-123', pre_binding: null});
        subscription.unsubscribe();
        expect(request.cancelled).toBe(false);
        request.flush({browser_id: 'browser', generation: 'one', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
        expect(service.token.value).toBeNull();
        expect(service.pendingVerification).toBe(true);
        service.restore().subscribe(token => expect(token).toBeNull());
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
        service.recoverPendingVerification().subscribe();
        const fence = http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`);
        expect(fence.request.withCredentials).toBe(true);
        expect(fence.request.body).toEqual({challenge_id: challenge, device_id: 'device-123'});
        fence.flush(null, {status: 204, statusText: 'No Content'});
        expect(service.pendingVerification).toBe(false);
    });

    it('does not silently retry a rejected code without resolving its verification intent', () => {
        service.verifyLoginCode('A'.repeat(43), '00000000', 'device-123').subscribe({error: () => {}});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`).flush({}, {status: 401, statusText: 'Invalid'});
        expect(service.pendingVerification).toBe(true);
        let blocked = false;
        service.verifyLoginCode('A'.repeat(43), '01234567', 'device-123').subscribe({error: () => blocked = true});
        expect(blocked).toBe(true);
        http.expectNone(`${backends.auth}/api/auth/v2/login/code/verify`);
    });

    it.each([429, 503])('retains a verification intent after %s until an explicit fence', status => {
        const previous = {subject: 'old-user', browser_id: 'old-browser', generation: 'old-generation'};
        service.acceptToken({...previous, access_token: jwt(previous.subject), token_type: 'Bearer', expires_in: 900});
        let failed = false;
        service.verifyLoginCode('A'.repeat(43), '01234567', 'device-123').subscribe({error: () => failed = true});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`).flush({error: 'temporarily unavailable', reason: 'wrong_code'}, {status, statusText: 'Unavailable'});
        expect(failed).toBe(true);
        expect(service.pendingVerification).toBe(true);
        expect(service.canRetryLoginCode('A'.repeat(43))).toBe(false);
        expect(service.token.value).toBeNull();
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(previous);
        let blocked = false;
        service.login({email: 'person@example.com', password: 'password'}).subscribe({error: () => blocked = true});
        expect(blocked).toBe(true);
        http.expectNone(`${backends.auth}/api/auth/v2/login`);
        service.recoverPendingVerification().subscribe();
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`).flush(null, {status: 204, statusText: 'No Content'});
        expect(service.pendingVerification).toBe(false);
        service.login({email: 'person@example.com', password: 'password'}).subscribe();
        const login = http.expectOne(`${backends.auth}/api/auth/v2/login`);
        expect(login.request.body.mode).toBe('independent');
        login.flush({browser_id: 'new-browser', generation: 'one', access_token: jwt('new-user'), token_type: 'Bearer', expires_in: 900});
        expect(service.sessionIsCurrent()).toBe(true);
        http.expectNone(`${backends.auth}/api/auth/v2/logout`);
    });

    it('sets the explicit-session policy before abandoning OTP and never restores an unrelated binding', () => {
        const previous = {subject: 'other', browser_id: 'other-browser', generation: 'one'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(previous));
        localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null}));
        const actions: string[] = [];
        const set = Storage.prototype.setItem;
        const remove = Storage.prototype.removeItem;
        const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key: string, value: string) {
            if (key === 'zwei.explicit-otp-policy') actions.push('policy');
            return set.call(this, key, value);
        });
        const removeSpy = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function(this: Storage, key: string) {
            if (key === 'zwei.pending-verification') actions.push('intent');
            return remove.call(this, key);
        });
        service.chooseIndependentPassword().subscribe();
        setSpy.mockRestore();
        removeSpy.mockRestore();
        expect(actions).toEqual(['policy', 'intent']);
        expect(service.pendingVerification).toBe(false);
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual({allowed_binding: null});
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(previous);
        service.restore().subscribe(token => expect(token).toBeNull());
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
        service.login({email: 'person@example.com', password: 'password'}).subscribe();
        const login = http.expectOne(`${backends.auth}/api/auth/v2/login`);
        expect(login.request.body.mode).toBe('independent');
        login.flush({browser_id: 'new-browser', generation: 'two', access_token: jwt('new-user'), token_type: 'Bearer', expires_in: 900});
        expect(service.sessionIsCurrent()).toBe(true);
        http.expectNone(`${backends.auth}/api/auth/v2/logout`);
    });

    it('removes only the exact staged OTP result before publishing the explicit policy', () => {
        const previous = {subject: 'old', browser_id: 'old-browser', generation: 'one'};
        const result = {subject: 'otp-user', browser_id: 'otp-browser', generation: 'two'};
        localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: previous, result_binding: result}));
        localStorage.setItem('zwei.intended-session', JSON.stringify(result));
        const actions: string[] = [];
        const set = Storage.prototype.setItem;
        const remove = Storage.prototype.removeItem;
        const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key: string, value: string) {
            if (key === 'zwei.explicit-otp-policy') actions.push('policy');
            return set.call(this, key, value);
        });
        const removeSpy = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function(this: Storage, key: string) {
            if (key === 'zwei.intended-session') actions.push('binding');
            if (key === 'zwei.pending-verification') actions.push('intent');
            return remove.call(this, key);
        });
        service.chooseIndependentPassword().subscribe();
        setSpy.mockRestore();
        removeSpy.mockRestore();
        expect(actions).toEqual(['binding', 'policy', 'intent']);
        expect(localStorage.getItem('zwei.intended-session')).toBeNull();
        expect(service.pendingVerification).toBe(false);
    });

    it('preserves the prior binding and a different-generation binding when choosing password', () => {
        const previous = {subject: 'old', browser_id: 'old-browser', generation: 'one'};
        const result = {subject: 'otp-user', browser_id: 'otp-browser', generation: 'two'};
        for (const binding of [previous, {...result, generation: 'different'}]) {
            localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: previous, result_binding: result}));
            localStorage.setItem('zwei.intended-session', JSON.stringify(binding));
            service.chooseIndependentPassword().subscribe();
            expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(binding);
            expect(service.pendingVerification).toBe(false);
        }
    });

    it('does not abandon OTP if the staged result binding cannot be removed', () => {
        const result = {subject: 'otp-user', browser_id: 'otp-browser', generation: 'two'};
        localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null, result_binding: result}));
        localStorage.setItem('zwei.intended-session', JSON.stringify(result));
        const remove = Storage.prototype.removeItem;
        const storage = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function(this: Storage, key: string) {
            if (key === 'zwei.intended-session') throw new Error('storage unavailable');
            return remove.call(this, key);
        });
        let failed = false;
        service.chooseIndependentPassword().subscribe({error: () => failed = true});
        storage.mockRestore();
        expect(failed).toBe(true);
        expect(service.pendingVerification).toBe(true);
        expect(localStorage.getItem('zwei.explicit-otp-policy')).toBeNull();
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(result);
    });

    it('fails closed if the explicit-session policy cannot be stored', () => {
        localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null}));
        const write = Storage.prototype.setItem;
        const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key: string, value: string) {
            if (key === 'zwei.explicit-otp-policy') throw new Error('storage unavailable');
            return write.call(this, key, value);
        });
        let failed = false;
        service.chooseIndependentPassword().subscribe({error: () => failed = true});
        storage.mockRestore();
        expect(failed).toBe(true);
        expect(service.pendingVerification).toBe(true);
        expect(localStorage.getItem('zwei.explicit-otp-policy')).toBeNull();
        http.expectNone(`${backends.auth}/api/auth/v2/login`);
    });

    it('does not replace a malformed existing policy when choosing password', () => {
        localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null}));
        localStorage.setItem('zwei.explicit-otp-policy', '');
        let failed = false;
        service.chooseIndependentPassword().subscribe({error: () => failed = true});
        expect(failed).toBe(true);
        expect(service.pendingVerification).toBe(true);
        expect(localStorage.getItem('zwei.explicit-otp-policy')).toBe('');
    });

    it('keeps OTP pending when the policy is stored but its intent cannot be removed', () => {
        const intent = {challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null};
        localStorage.setItem('zwei.pending-verification', JSON.stringify(intent));
        const remove = Storage.prototype.removeItem;
        const storage = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function(this: Storage, key: string) {
            if (key === 'zwei.pending-verification') throw new Error('storage unavailable');
            return remove.call(this, key);
        });
        let failed = false;
        service.chooseIndependentPassword().subscribe({error: () => failed = true});
        storage.mockRestore();
        expect(failed).toBe(true);
        expect(JSON.parse(localStorage.getItem('zwei.pending-verification')!)).toEqual(intent);
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual({allowed_binding: null});
        let blocked = false;
        service.login({email: 'person@example.com', password: 'password'}).subscribe({error: () => blocked = true});
        expect(blocked).toBe(true);
        http.expectNone(`${backends.auth}/api/auth/v2/login`);
    });

    it('does not abandon OTP when browser locking is unavailable', () => {
        const intent = {challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null};
        localStorage.setItem('zwei.pending-verification', JSON.stringify(intent));
        vi.stubGlobal('navigator', {});
        let failure: unknown;
        service.chooseIndependentPassword().subscribe({error: error => failure = error});
        expect(failure).toBeInstanceOf(AuthCookieLockUnavailableError);
        expect(JSON.parse(localStorage.getItem('zwei.pending-verification')!)).toEqual(intent);
        expect(localStorage.getItem('zwei.explicit-otp-policy')).toBeNull();
    });

    it('does not abandon a newer OTP intent after waiting for the cookie lock', async () => {
        const first = {challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null};
        const newer = {challenge_id: 'B'.repeat(43), device_id: 'device-456', pre_binding: null};
        localStorage.setItem('zwei.pending-verification', JSON.stringify(first));
        let grant: (() => Promise<void>) | undefined;
        vi.stubGlobal('navigator', {locks: {request: (_name: string, _options: unknown, callback: () => Promise<void>) => { grant = callback; return new Promise<void>(() => {}); }}});
        let failed = false;
        service.chooseIndependentPassword().subscribe({error: () => failed = true});
        localStorage.setItem('zwei.pending-verification', JSON.stringify(newer));
        void grant?.();
        await vi.waitFor(() => expect(failed).toBe(true));
        expect(JSON.parse(localStorage.getItem('zwei.pending-verification')!)).toEqual(newer);
        expect(localStorage.getItem('zwei.explicit-otp-policy')).toBeNull();
    });

    it('waits for the owned OTP request before abandoning its intent for password', async () => {
        let locked = false;
        const queue: (() => void)[] = [];
        vi.stubGlobal('navigator', {locks: {request: (_name: string, _options: unknown, callback: () => Promise<void>) => new Promise<void>((resolve, reject) => {
            const start = () => { locked = true; callback().then(() => { locked = false; resolve(); queue.shift()?.(); }, reject); };
            if (locked) queue.push(start); else start();
        })}});
        const verification = service.verifyLoginCode('A'.repeat(43), '01234567', 'device-123').subscribe();
        const pending = http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`);
        verification.unsubscribe();
        let chosen = false;
        service.chooseIndependentPassword().subscribe(() => chosen = true);
        expect(chosen).toBe(false);
        expect(localStorage.getItem('zwei.explicit-otp-policy')).toBeNull();
        pending.flush({browser_id: 'late-browser', generation: 'one', access_token: jwt('late-user'), token_type: 'Bearer', expires_in: 900});
        await Promise.resolve();
        await Promise.resolve();
        expect(chosen).toBe(true);
        expect(service.token.value).toBeNull();
        expect(service.pendingVerification).toBe(false);
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual({allowed_binding: null});
    });

    it('allows explicit password selection after a recovery request is cancelled', () => {
        localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null}));
        const recovery = service.recoverPendingVerification().subscribe({error: () => {}});
        const fence = http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`);
        recovery.unsubscribe();
        expect(fence.cancelled).toBe(true);
        expect(service.pendingVerification).toBe(true);
        service.chooseIndependentPassword().subscribe();
        expect(service.pendingVerification).toBe(false);
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual({allowed_binding: null});
        http.expectNone(`${backends.auth}/api/auth/v2/logout`);
    });

    it.each([429, 503])('does not disturb an existing session when a code request returns %s', status => {
        service.acceptToken({browser_id: 'browser', generation: 'one', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
        const before = localStorage.getItem('zwei.intended-session');
        let failed = false;
        service.requestLoginCode('person@example.com', 'device-123').subscribe({error: () => failed = true});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/request`).flush({error: 'temporarily unavailable'}, {status, statusText: 'Unavailable'});
        expect(failed).toBe(true);
        expect(service.pendingVerification).toBe(false);
        expect(service.sessionIsCurrent()).toBe(true);
        expect(localStorage.getItem('zwei.intended-session')).toBe(before);
        http.expectNone(`${backends.auth}/api/auth/v2/logout`);
    });

    it('retries the same challenge after a definitive request-local wrong-code response without clearing its intent', () => {
        const id = 'A'.repeat(43);
        let failed = false;
        service.verifyLoginCode(id, '00000000', 'device-123').subscribe({error: () => failed = true});
        const first = http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`);
        const intent = localStorage.getItem('zwei.pending-verification');
        first.flush({error: 'invalid login code', reason: 'wrong_code'}, {status: 422, statusText: 'Unprocessable Entity'});
        expect(failed).toBe(true);
        expect(service.pendingVerification).toBe(true);
        expect(service.canRetryLoginCode(id)).toBe(true);
        expect(localStorage.getItem('zwei.pending-verification')).not.toContain('00000000');
        const reloaded = new AuthService(TestBed.inject(HttpClient), TestBed.inject(HostService), TestBed.inject(AuthCookieLockService));
        expect(reloaded.canRetryLoginCode(id)).toBe(false);
        reloaded.ngOnDestroy();
        service.verifyLoginCode(id, '01234567', 'device-123').subscribe();
        const second = http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`);
        expect(second.request.body).toEqual({challenge_id: id, code: '01234567', device_id: 'device-123', device_name: 'Browser', mode: 'independent'});
        expect(localStorage.getItem('zwei.pending-verification')).toBe(intent);
        second.flush({browser_id: 'browser', generation: 'one', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
        expect(service.pendingVerification).toBe(false);
        expect(service.sessionIsCurrent()).toBe(true);
    });

    it('does not enable retry for ambiguous, malformed, or abandoned wrong-code responses', () => {
        for (const failure of [
            {status: 401, body: {error: 'invalid login code', reason: 'wrong_code'}},
            {status: 422, body: {error: 'invalid login code', reason: 'unknown'}},
            {status: 422, body: {reason: 'wrong_code'}},
        ]) {
            service.verifyLoginCode('A'.repeat(43), '00000000', 'device-123').subscribe({error: () => {}});
            http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`).flush(failure.body, {status: failure.status, statusText: 'Rejected'});
            expect(service.pendingVerification).toBe(true);
            expect(service.canRetryLoginCode('A'.repeat(43))).toBe(false);
            localStorage.removeItem('zwei.pending-verification');
        }
        const abandoned = service.verifyLoginCode('A'.repeat(43), '00000000', 'device-123').subscribe();
        const request = http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`);
        abandoned.unsubscribe();
        request.flush({error: 'invalid login code', reason: 'wrong_code'}, {status: 422, statusText: 'Rejected'});
        expect(service.pendingVerification).toBe(true);
        expect(service.canRetryLoginCode('A'.repeat(43))).toBe(false);
    });

    it('does not retry after the browser binding changes or recovery starts', () => {
        const id = 'A'.repeat(43);
        service.verifyLoginCode(id, '00000000', 'device-123').subscribe({error: () => {}});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`).flush({error: 'invalid login code', reason: 'wrong_code'}, {status: 422, statusText: 'Rejected'});
        localStorage.setItem('zwei.intended-session', JSON.stringify({subject: 'other', browser_id: 'other', generation: 'one'}));
        expect(service.canRetryLoginCode(id)).toBe(false);
        window.dispatchEvent(new StorageEvent('storage', {key: 'zwei.intended-session'}));
        localStorage.removeItem('zwei.intended-session');
        expect(service.canRetryLoginCode(id)).toBe(false);
        service.recoverPendingVerification().subscribe({error: () => {}});
        expect(service.canRetryLoginCode(id)).toBe(false);
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`).flush({}, {status: 503, statusText: 'Unavailable'});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/restart`).flush({}, {status: 409, statusText: 'Pending'});
        expect(service.pendingVerification).toBe(true);
    });

    it('preserves pending verification after an unconfirmed fence and blocks cookie mutations', () => {
        localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null}));
        service.recoverPendingVerification().subscribe({error: () => {}});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`).flush({}, {status: 401, statusText: 'Missing proof'});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/restart`).flush({}, {status: 409, statusText: 'Verification still pending'});
        expect(service.pendingVerification).toBe(true);
        service.login({email: 'person@example.com', password: 'password'}).subscribe({error: () => {}});
        service.requestLoginCode('person@example.com', 'device-123').subscribe({error: () => {}});
        service.setupPassword('setup', 'password123').subscribe({error: () => {}});
        http.expectNone(`${backends.auth}/api/auth/v2/login`);
        http.expectNone(`${backends.auth}/api/auth/v2/login/code/request`);
        http.expectNone(`${backends.auth}/api/auth/v2/activate/setup`);
    });

    it('requires a confirmed restart and never falls back to ambient password discovery', () => {
        const intent = {challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null};
        localStorage.setItem('zwei.pending-verification', JSON.stringify(intent));
        let failure: unknown;
        service.recoverPendingVerification().subscribe({error: error => failure = error});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`).flush({}, {status: 401, statusText: 'Missing proof'});
        const first = http.expectOne(`${backends.auth}/api/auth/v2/login/code/restart`);
        expect(first.request.body).toEqual({challenge_id: intent.challenge_id});
        expect(first.request.withCredentials).toBe(true);
        first.flush({}, {status: 409, statusText: 'Pending', headers: {'Retry-After': '7'}});
        expect(failure).toBeInstanceOf(VerificationRestartPendingError);
        expect((failure as VerificationRestartPendingError).retryAfterSeconds).toBe(7);
        expect(service.pendingVerification).toBe(true);
        let result = '';
        service.recoverPendingVerification().subscribe(value => result = value);
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`).flush({}, {status: 401, statusText: 'Missing proof'});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/restart`).flush(null, {status: 204, statusText: 'No Content'});
        expect(result).toBe('restart-safe');
        expect(service.pendingVerification).toBe(false);
        const reloaded = new AuthService(TestBed.inject(HttpClient), TestBed.inject(HostService), TestBed.inject(AuthCookieLockService));
        let loginFailed = false;
        reloaded.login({email: 'person@example.com', password: 'password'}).subscribe({error: () => loginFailed = true});
        const login = http.expectOne(`${backends.auth}/api/auth/v2/login`);
        expect(login.request.body.mode).toBe('independent');
        login.flush({}, {status: 400, statusText: 'Explicit mode unavailable'});
        expect(loginFailed).toBe(true);
        http.expectNone(`${backends.auth}/api/auth/v2/login`);
        reloaded.ngOnDestroy();
    });

    it('never restores an unselected ambient binding after restart but restores a later explicit OTP session', () => {
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
        localStorage.setItem('zwei.intended-session', JSON.stringify({subject: 'stale', browser_id: 'old', generation: 'one'}));
        service.restore().subscribe(token => expect(token).toBeNull());
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
        localStorage.removeItem('zwei.intended-session');
        service.verifyLoginCode('A'.repeat(43), '01234567', 'device-123').subscribe();
        const verify = http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`);
        expect(verify.request.body.mode).toBe('independent');
        verify.flush({browser_id: 'selected-browser', generation: 'one', access_token: jwt('selected-user'), token_type: 'Bearer', expires_in: 900});
        expect(service.sessionIsCurrent()).toBe(true);
        expect(service.requiresExplicitSession).toBe(true);
        const reloaded = new AuthService(TestBed.inject(HttpClient), TestBed.inject(HostService), TestBed.inject(AuthCookieLockService));
        reloaded.restore().subscribe();
        http.expectOne(`${backends.auth}/api/auth/v2/refresh`).flush({browser_id: 'selected-browser', generation: 'one', access_token: jwt('selected-user'), token_type: 'Bearer', expires_in: 900});
        expect(reloaded.sessionIsCurrent()).toBe(true);
        reloaded.login({email: 'person@example.com', password: 'password'}).subscribe({error: () => {}});
        const login = http.expectOne(`${backends.auth}/api/auth/v2/login`);
        expect(login.request.body.mode).toBe('independent');
        login.flush({}, {status: 400, statusText: 'Explicit mode unavailable'});
        reloaded.ngOnDestroy();
    });

    it('never restores a same-browser policy binding with a different generation', () => {
        const allowed = {subject: 'user', browser_id: 'browser', generation: 'one'};
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: allowed}));
        localStorage.setItem('zwei.intended-session', JSON.stringify({...allowed, generation: 'two'}));
        service.restore().subscribe(token => expect(token).toBeNull());
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
    });

    it('rejects a refresh response that changes the policy-selected generation', () => {
        const allowed = {subject: 'user', browser_id: 'browser', generation: 'one'};
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: allowed}));
        localStorage.setItem('zwei.intended-session', JSON.stringify(allowed));
        service.restore().subscribe(token => expect(token).toBeNull());
        http.expectOne(`${backends.auth}/api/auth/v2/refresh`).flush({browser_id: 'browser', generation: 'two', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
        expect(service.token.value).toBeNull();
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(allowed);
    });

    it('accepts a user-requested independent password session without selecting an ambient head', () => {
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
        service.login({email: 'person@example.com', password: 'password', device_id: 'device-123', device_name: 'Browser'}).subscribe();
        const login = http.expectOne(`${backends.auth}/api/auth/v2/login`);
        expect(login.request.withCredentials).toBe(true);
        expect(login.request.body).toEqual({email: 'person@example.com', password: 'password', device_id: 'device-123', device_name: 'Browser', mode: 'independent'});
        login.flush({browser_id: 'new-browser', generation: 'one', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
        expect(service.sessionIsCurrent()).toBe(true);
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual({allowed_binding: {subject: 'user', browser_id: 'new-browser', generation: 'one'}});
    });

    it('keeps an independent password request alive after component cancellation', () => {
        const subscription = service.login({email: 'person@example.com', password: 'password'}).subscribe();
        const request = http.expectOne(`${backends.auth}/api/auth/v2/login`);
        expect(request.request.body.mode).toBe('independent');
        subscription.unsubscribe();
        expect(request.cancelled).toBe(false);
        request.flush({browser_id: 'new-browser', generation: 'one', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
        expect(service.token.value).toBeNull();
        expect(localStorage.getItem('zwei.intended-session')).toBeNull();
    });

    it('uses independent heads for repeated password logins', () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
        for (const generation of ['two', 'three', 'four']) {
            service.login({email: 'person@example.com', password: 'password'}).subscribe();
            const request = http.expectOne(`${backends.auth}/api/auth/v2/login`);
            expect(request.request.body.mode).toBe('independent');
            request.flush({browser_id: `browser-${generation}`, generation, access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
            expect(service.sessionIsCurrent()).toBe(true);
        }
    });

    it('holds the cookie lock for an ordinary password request until its late response', async () => {
        let locked = false;
        const queue: (() => void)[] = [];
        vi.stubGlobal('navigator', {locks: {request: (_name: string, _options: unknown, callback: () => Promise<void>) => new Promise<void>((resolve, reject) => {
            const start = () => { locked = true; callback().then(() => { locked = false; resolve(); queue.shift()?.(); }, reject); };
            if (locked) queue.push(start); else start();
        })}});
        const first = service.login({email: 'a@example.test', password: 'password'}).subscribe();
        const pending = http.expectOne(`${backends.auth}/api/auth/v2/login`);
        first.unsubscribe();
        service.login({email: 'b@example.test', password: 'password'}).subscribe();
        http.expectNone(`${backends.auth}/api/auth/v2/login`);
        pending.flush({browser_id: 'first-browser', generation: 'one', access_token: jwt('a'), token_type: 'Bearer', expires_in: 900});
        await Promise.resolve();
        await Promise.resolve();
        const second = http.expectOne(`${backends.auth}/api/auth/v2/login`);
        expect(second.request.body.mode).toBe('independent');
        second.flush({browser_id: 'second-browser', generation: 'one', access_token: jwt('b'), token_type: 'Bearer', expires_in: 900});
        expect(service.token.value?.access_token).toBe(jwt('b'));
    });

    it('allows independent password setup under the policy without selecting an ambient session', () => {
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
        const token = 'A'.repeat(43);
        service.setupPassword(token, 'password123').subscribe();
        const request = http.expectOne(`${backends.auth}/api/auth/v2/activate/setup`);
        expect(request.request.withCredentials).toBe(true);
        request.flush({status: 'password_set', browser_id: 'new-browser', generation: 'one', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
        expect(service.sessionIsCurrent()).toBe(true);
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual({allowed_binding: {subject: 'user', browser_id: 'new-browser', generation: 'one'}});
    });

    it('does not send a password setup request from the admin host', () => {
        vi.spyOn(TestBed.inject(HostService), 'isAdminHost').mockReturnValue(true);
        let failed = false;
        service.setupPassword('A'.repeat(43), 'password123').subscribe({error: () => failed = true});
        const sent = http.match(`${backends.auth}/api/auth/v2/activate/setup`);
        for (const request of sent) request.flush({status: 'password_set', browser_id: 'setup-browser', generation: 'two', access_token: jwt('setup'), token_type: 'Bearer', expires_in: 900});
        expect(failed).toBe(true);
        expect(sent).toHaveLength(0);
        expect(localStorage.getItem('zwei.intended-session')).toBeNull();
    });

    it('does not read or write session state when admin-host setup is rejected', () => {
        vi.spyOn(TestBed.inject(HostService), 'isAdminHost').mockReturnValue(true);
        const previous = {subject: 'admin', browser_id: 'prior-browser', generation: 'one'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(previous));
        const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('storage unavailable'); });
        const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage unavailable'); });
        let failed = false;
        service.setupPassword('A'.repeat(43), 'password123').subscribe({error: () => failed = true});
        expect(failed).toBe(true);
        expect(read).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        read.mockRestore();
        write.mockRestore();
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(previous);
        http.expectNone(`${backends.auth}/api/auth/v2/activate/setup`);
    });

    it.each(['before binding write', 'after binding write'])('never restores an uncommitted admin-host setup at %s after reload', checkpoint => {
        vi.spyOn(TestBed.inject(HostService), 'isAdminHost').mockReturnValue(true);
        const prior = {subject: 'prior', browser_id: 'prior-browser', generation: 'one'};
        const result = {subject: 'setup', browser_id: 'setup-browser', generation: 'two'};
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: prior, pending_binding: {pre_binding: prior, result_binding: result}}));
        localStorage.setItem('zwei.intended-session', JSON.stringify(checkpoint === 'before binding write' ? prior : result));
        const reloaded = new AuthService(TestBed.inject(HttpClient), TestBed.inject(HostService), TestBed.inject(AuthCookieLockService));
        reloaded.restore().subscribe(token => expect(token).toBeNull());
        http.expectNone(`${backends.admin}/api/auth/v2/refresh`);
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(checkpoint === 'before binding write' ? prior : result);
        reloaded.ngOnDestroy();
    });

    it('does not restore an admin binding that differs from the persisted policy generation', () => {
        vi.spyOn(TestBed.inject(HostService), 'isAdminHost').mockReturnValue(true);
        const allowed = {subject: 'user', browser_id: 'browser', generation: 'one'};
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: allowed}));
        localStorage.setItem('zwei.intended-session', JSON.stringify({...allowed, generation: 'two'}));
        service.restore().subscribe(token => expect(token).toBeNull());
        http.expectNone(`${backends.admin}/api/auth/v2/refresh`);
    });

    it('does not restore an admin binding if its policy cannot be read', () => {
        vi.spyOn(TestBed.inject(HostService), 'isAdminHost').mockReturnValue(true);
        localStorage.setItem('zwei.intended-session', JSON.stringify({subject: 'setup', browser_id: 'setup-browser', generation: 'two'}));
        const get = Storage.prototype.getItem;
        const storage = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function(this: Storage, key: string) {
            if (key === 'zwei.explicit-otp-policy') throw new Error('storage unavailable');
            return get.call(this, key);
        });
        service.restore().subscribe(token => expect(token).toBeNull());
        storage.mockRestore();
        http.expectNone(`${backends.admin}/api/auth/v2/refresh`);
    });

    it('still supports ordinary admin password login with no explicit policy', () => {
        vi.spyOn(TestBed.inject(HostService), 'isAdminHost').mockReturnValue(true);
        service.login({email: 'admin@example.test', password: 'password'}).subscribe();
        const request = http.expectOne(`${backends.admin}/api/auth/v2/login`);
        expect(request.request.body.mode).toBe('independent');
        request.flush({browser_id: 'admin-browser', generation: 'one', access_token: jwt('admin'), token_type: 'Bearer', expires_in: 900});
        expect(service.sessionIsCurrent()).toBe(true);
    });

    it('requires an independent admin login and restores only its committed selector when a policy exists', () => {
        vi.spyOn(TestBed.inject(HostService), 'isAdminHost').mockReturnValue(true);
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
        service.login({email: 'admin@example.test', password: 'password'}).subscribe();
        const request = http.expectOne(`${backends.admin}/api/auth/v2/login`);
        expect(request.request.body.mode).toBe('independent');
        request.flush({browser_id: 'admin-browser', generation: 'one', access_token: jwt('admin'), token_type: 'Bearer', expires_in: 900});
        expect(service.sessionIsCurrent()).toBe(true);
        const reloaded = new AuthService(TestBed.inject(HttpClient), TestBed.inject(HostService), TestBed.inject(AuthCookieLockService));
        reloaded.restore().subscribe();
        const refresh = http.expectOne(`${backends.admin}/api/auth/v2/refresh`);
        expect(refresh.request.body).toEqual({browser_id: 'admin-browser', generation: 'one'});
        refresh.flush({browser_id: 'admin-browser', generation: 'one', access_token: jwt('admin'), token_type: 'Bearer', expires_in: 900});
        expect(reloaded.sessionIsCurrent()).toBe(true);
        reloaded.ngOnDestroy();
    });

    it('repairs a staged independent result before requesting a fresh code without adopting it', () => {
        const previous = {subject: 'old', browser_id: 'old-browser', generation: 'one'};
        const result = {subject: 'new', browser_id: 'new-browser', generation: 'two'};
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: previous, pending_binding: {pre_binding: previous, result_binding: result}}));
        localStorage.setItem('zwei.intended-session', JSON.stringify(result));
        service.restore().subscribe(value => expect(value).toBeNull());
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
        service.requestLoginCode('person@example.com', 'device-123').subscribe();
        const request = http.expectOne(`${backends.auth}/api/auth/v2/login/code/request`);
        expect(localStorage.getItem('zwei.intended-session')).toBeNull();
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual({allowed_binding: previous});
        request.flush({challenge_id: 'A'.repeat(43)}, {status: 202, statusText: 'Accepted'});
        service.verifyLoginCode('A'.repeat(43), '01234567', 'device-123').subscribe();
        const verify = http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`);
        expect(verify.request.body.mode).toBe('independent');
        verify.flush({browser_id: 'fresh-browser', generation: 'three', access_token: jwt('fresh'), token_type: 'Bearer', expires_in: 900});
        expect(service.sessionIsCurrent()).toBe(true);
    });

    it('recovers the write-ahead password binding after final policy storage fails', () => {
        const previous = {subject: 'old', browser_id: 'old-browser', generation: 'one'};
        const result = {subject: 'new', browser_id: 'new-browser', generation: 'two'};
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: previous}));
        localStorage.setItem('zwei.intended-session', JSON.stringify(previous));
        const write = Storage.prototype.setItem;
        const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key: string, value: string) {
            if (key === 'zwei.explicit-otp-policy' && !value.includes('pending_binding')) throw new Error('storage unavailable');
            return write.call(this, key, value);
        });
        let failed = false;
        service.login({email: 'person@example.com', password: 'password'}).subscribe({error: () => failed = true});
        http.expectOne(`${backends.auth}/api/auth/v2/login`).flush({browser_id: result.browser_id, generation: result.generation, access_token: jwt(result.subject), token_type: 'Bearer', expires_in: 900});
        storage.mockRestore();
        expect(failed).toBe(true);
        expect(service.token.value).toBeNull();
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual({allowed_binding: previous, pending_binding: {pre_binding: previous, result_binding: result}});
        expect(localStorage.getItem('zwei.explicit-otp-policy')).not.toContain('password');
        expect(localStorage.getItem('zwei.explicit-otp-policy')).not.toContain(jwt(result.subject));
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(result);
        service.restore().subscribe(value => expect(value).toBeNull());
        service.requestLoginCode('person@example.com', 'device-123').subscribe();
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/request`).flush({challenge_id: 'A'.repeat(43)}, {status: 202, statusText: 'Accepted'});
        expect(localStorage.getItem('zwei.intended-session')).toBeNull();
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual({allowed_binding: previous});
    });

    it.each(['stage', 'binding'] as const)('preserves the prior local selection if the independent password %s write fails', failurePoint => {
        const previous = {subject: 'old', browser_id: 'old-browser', generation: 'one'};
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: previous}));
        localStorage.setItem('zwei.intended-session', JSON.stringify(previous));
        const write = Storage.prototype.setItem;
        const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key: string, value: string) {
            if ((failurePoint === 'stage' && key === 'zwei.explicit-otp-policy' && value.includes('pending_binding')) ||
                (failurePoint === 'binding' && key === 'zwei.intended-session')) throw new Error('storage unavailable');
            return write.call(this, key, value);
        });
        let failed = false;
        service.login({email: 'person@example.com', password: 'password'}).subscribe({error: () => failed = true});
        http.expectOne(`${backends.auth}/api/auth/v2/login`).flush({browser_id: 'new-browser', generation: 'two', access_token: jwt('new'), token_type: 'Bearer', expires_in: 900});
        storage.mockRestore();
        expect(failed).toBe(true);
        expect(service.token.value).toBeNull();
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(previous);
        service.requestLoginCode('person@example.com', 'device-123').subscribe();
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/request`).flush({challenge_id: 'A'.repeat(43)}, {status: 202, statusText: 'Accepted'});
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(previous);
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual({allowed_binding: previous});
    });

    it('preserves the previous binding when a staged independent write has not replaced it', () => {
        const previous = {subject: 'old', browser_id: 'old-browser', generation: 'one'};
        const result = {subject: 'new', browser_id: 'new-browser', generation: 'two'};
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: previous, pending_binding: {pre_binding: previous, result_binding: result}}));
        localStorage.setItem('zwei.intended-session', JSON.stringify(previous));
        service.requestLoginCode('person@example.com', 'device-123').subscribe();
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/request`).flush({challenge_id: 'A'.repeat(43)}, {status: 202, statusText: 'Accepted'});
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(previous);
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual({allowed_binding: previous});
    });

    it('does not erase an unrelated binding while repairing an independent password write', () => {
        const previous = {subject: 'old', browser_id: 'old-browser', generation: 'one'};
        const result = {subject: 'new', browser_id: 'new-browser', generation: 'two'};
        const unrelated = {subject: 'other', browser_id: 'other-browser', generation: 'three'};
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: previous, pending_binding: {pre_binding: previous, result_binding: result}}));
        localStorage.setItem('zwei.intended-session', JSON.stringify(unrelated));
        let failed = false;
        service.requestLoginCode('person@example.com', 'device-123').subscribe({error: () => failed = true});
        expect(failed).toBe(true);
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(unrelated);
        http.expectNone(`${backends.auth}/api/auth/v2/login/code/request`);
    });

    it('does not adopt an independent password response after the caller has left', () => {
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
        const subscription = service.login({email: 'person@example.com', password: 'password'}).subscribe();
        const login = http.expectOne(`${backends.auth}/api/auth/v2/login`);
        subscription.unsubscribe();
        expect(login.cancelled).toBe(false);
        login.flush({browser_id: 'new-browser', generation: 'one', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
        expect(service.token.value).toBeNull();
        expect(localStorage.getItem('zwei.intended-session')).toBeNull();
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual({allowed_binding: null});
    });

    it('bounds an unanswered independent password request without adopting a session', async () => {
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
        vi.useFakeTimers();
        try {
            let failed = false;
            service.login({email: 'person@example.com', password: 'password'}).subscribe({error: () => failed = true});
            const login = http.expectOne(`${backends.auth}/api/auth/v2/login`);
            await vi.advanceTimersByTimeAsync(30_001);
            expect(failed).toBe(true);
            expect(login.cancelled).toBe(true);
            expect(service.token.value).toBeNull();
            expect(localStorage.getItem('zwei.intended-session')).toBeNull();
            expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual({allowed_binding: null});
        } finally { vi.useRealTimers(); }
    });

    it('never adopts a password response over a changed binding or an existing browser head', () => {
        const old = {subject: 'old', browser_id: 'old-browser', generation: 'one'};
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: old}));
        localStorage.setItem('zwei.intended-session', JSON.stringify(old));
        let failed = false;
        service.login({email: 'person@example.com', password: 'password'}).subscribe({error: () => failed = true});
        const first = http.expectOne(`${backends.auth}/api/auth/v2/login`);
        const newer = {subject: 'newer', browser_id: 'other-browser', generation: 'two'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(newer));
        first.flush({browser_id: 'independent-browser', generation: 'one', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
        expect(failed).toBe(true);
        expect(service.token.value).toBeNull();
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(newer);
        localStorage.setItem('zwei.intended-session', JSON.stringify(old));
        failed = false;
        service.login({email: 'person@example.com', password: 'password'}).subscribe({error: () => failed = true});
        http.expectOne(`${backends.auth}/api/auth/v2/login`).flush({browser_id: 'old-browser', generation: 'two', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
        expect(failed).toBe(true);
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(old);
    });

    it('fails closed if the independent password binding is written but its policy cannot be updated', () => {
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
        const write = Storage.prototype.setItem;
        const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key: string, value: string) {
            if (key === 'zwei.explicit-otp-policy') throw new Error('storage unavailable');
            return write.call(this, key, value);
        });
        let failed = false;
        service.login({email: 'person@example.com', password: 'password'}).subscribe({error: () => failed = true});
        http.expectOne(`${backends.auth}/api/auth/v2/login`).flush({browser_id: 'new-browser', generation: 'one', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
        storage.mockRestore();
        expect(failed).toBe(true);
        expect(service.token.value).toBeNull();
        const reloaded = new AuthService(TestBed.inject(HttpClient), TestBed.inject(HostService), TestBed.inject(AuthCookieLockService));
        reloaded.restore().subscribe(token => expect(token).toBeNull());
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
        reloaded.ngOnDestroy();
    });

    it('invalidates an existing tab session and blocks logout and restore when another tab starts verification', () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
        localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: {subject: 'user', browser_id: 'browser', generation: 'one'}}));
        window.dispatchEvent(new StorageEvent('storage', {key: 'zwei.pending-verification'}));
        expect(service.token.value).toBeNull();
        let failed = false;
        service.logout().subscribe({error: () => failed = true});
        expect(failed).toBe(true);
        service.restore().subscribe(token => expect(token).toBeNull());
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
        http.expectNone(`${backends.auth}/api/auth/v2/logout`);
    });

    it('uses an independent OTP head even when a previous browser head exists', () => {
        service.acceptToken({browser_id: 'old-browser', generation: 'old-generation', access_token: jwt('old-user'), token_type: 'Bearer', expires_in: 900});
        service.verifyLoginCode('A'.repeat(43), '01234567', 'device-123').subscribe();
        const request = http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`);
        expect(request.request.body).toEqual({challenge_id: 'A'.repeat(43), code: '01234567', device_id: 'device-123', device_name: 'Browser', mode: 'independent'});
        expect(JSON.parse(localStorage.getItem('zwei.pending-verification')!)).toEqual({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: {subject: 'old-user', browser_id: 'old-browser', generation: 'old-generation'}});
        request.flush({browser_id: 'new-browser', generation: 'new-generation', access_token: jwt('new-user'), token_type: 'Bearer', expires_in: 900});
        expect(service.pendingVerification).toBe(false);
        expect(service.sessionIsCurrent()).toBe(true);
    });

    it('does not adopt an allegedly independent response for the prior browser head', () => {
        service.acceptToken({browser_id: 'old-browser', generation: 'old-generation', access_token: jwt('old-user'), token_type: 'Bearer', expires_in: 900});
        let failed = false;
        service.verifyLoginCode('A'.repeat(43), '01234567', 'device-123').subscribe({error: () => failed = true});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`).flush({browser_id: 'old-browser', generation: 'new-generation', access_token: jwt('new-user'), token_type: 'Bearer', expires_in: 900});
        expect(failed).toBe(true);
        expect(service.token.value).toBeNull();
        expect(service.pendingVerification).toBe(true);
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual({subject: 'old-user', browser_id: 'old-browser', generation: 'old-generation'});
    });

    it('does not adopt an allegedly independent response reusing the old generation', () => {
        service.acceptToken({browser_id: 'old-browser', generation: 'old-generation', access_token: jwt('old-user'), token_type: 'Bearer', expires_in: 900});
        let failed = false;
        service.verifyLoginCode('A'.repeat(43), '01234567', 'device-123').subscribe({error: () => failed = true});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`).flush({browser_id: 'old-browser', generation: 'old-generation', access_token: jwt('new-user'), token_type: 'Bearer', expires_in: 900});
        expect(failed).toBe(true);
        expect(service.token.value).toBeNull();
        expect(service.pendingVerification).toBe(true);
    });

    it('requires an exact 204 fence and preserves the previous binding without automatically restoring it', () => {
        const binding = {subject: 'old-user', browser_id: 'old-browser', generation: 'old-generation'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(binding));
        localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: binding}));
        let failed = false;
        service.recoverPendingVerification().subscribe({error: () => failed = true});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`).flush({});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/restart`).flush({}, {status: 409, statusText: 'Pending'});
        expect(failed).toBe(true);
        expect(service.pendingVerification).toBe(true);
        service.recoverPendingVerification().subscribe();
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`).flush(null, {status: 204, statusText: 'No Content'});
        expect(service.pendingVerification).toBe(false);
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(binding);
        service.restore().subscribe(token => expect(token).toBeNull());
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
    });

    it('does not erase a different browser binding during recovery', () => {
        const binding = {subject: 'old-user', browser_id: 'old-browser', generation: 'old-generation'};
        const newer = {subject: 'new-user', browser_id: 'new-browser', generation: 'new-generation'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(newer));
        localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: binding}));
        let failed = false;
        service.recoverPendingVerification().subscribe({error: () => failed = true});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`).flush(null, {status: 204, statusText: 'No Content'});
        expect(failed).toBe(true);
        expect(service.pendingVerification).toBe(true);
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(newer);
    });

    it('never offers legacy forgetting for an unrelated binding under a staged intent', () => {
        const pre = {subject: 'old', browser_id: 'old-browser', generation: 'one'};
        const result = {subject: 'result', browser_id: 'old-browser', generation: 'two'};
        const unrelated = {subject: 'unrelated', browser_id: 'other-browser', generation: 'three'};
        localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: pre, result_binding: result}));
        localStorage.setItem('zwei.intended-session', JSON.stringify(unrelated));
        let failure: unknown;
        service.recoverPendingVerification().subscribe({error: error => failure = error});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`).flush(null, {status: 204, statusText: 'No Content'});
        expect(failure).toBeTruthy();
        expect(failure).not.toBeInstanceOf(LegacyVerificationBindingConflictError);
        let forgetFailed = false;
        service.forgetLegacyVerificationBinding().subscribe({error: () => forgetFailed = true});
        expect(forgetFailed).toBe(true);
        expect(service.pendingVerification).toBe(true);
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(unrelated);
    });

    it('never clears a changed recovery intent after a late fence response', () => {
        const first = {challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null};
        const newer = {challenge_id: 'B'.repeat(43), device_id: 'device-456', pre_binding: null};
        localStorage.setItem('zwei.pending-verification', JSON.stringify(first));
        let failed = false;
        service.recoverPendingVerification().subscribe({error: () => failed = true});
        const fence = http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`);
        localStorage.setItem('zwei.pending-verification', JSON.stringify(newer));
        fence.flush(null, {status: 204, statusText: 'No Content'});
        expect(failed).toBe(true);
        expect(JSON.parse(localStorage.getItem('zwei.pending-verification')!)).toEqual(newer);
    });

    it('does not overwrite a newer explicit policy after a late fence response', () => {
        const intent = {challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null};
        const newer = {allowed_binding: {subject: 'newer', browser_id: 'new-browser', generation: 'new'}};
        localStorage.setItem('zwei.pending-verification', JSON.stringify(intent));
        let failed = false;
        service.recoverPendingVerification().subscribe({error: () => failed = true});
        const fence = http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`);
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify(newer));
        fence.flush(null, {status: 204, statusText: 'No Content'});
        expect(failed).toBe(true);
        expect(service.pendingVerification).toBe(true);
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!)).toEqual(newer);
    });

    it('never clears a changed recovery intent after a late restart response', () => {
        const first = {challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null};
        const newer = {challenge_id: 'B'.repeat(43), device_id: 'device-456', pre_binding: null};
        localStorage.setItem('zwei.pending-verification', JSON.stringify(first));
        let failed = false;
        service.recoverPendingVerification().subscribe({error: () => failed = true});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`).flush({}, {status: 401, statusText: 'Missing proof'});
        const restart = http.expectOne(`${backends.auth}/api/auth/v2/login/code/restart`);
        localStorage.setItem('zwei.pending-verification', JSON.stringify(newer));
        restart.flush(null, {status: 204, statusText: 'No Content'});
        expect(failed).toBe(true);
        expect(JSON.parse(localStorage.getItem('zwei.pending-verification')!)).toEqual(newer);
    });

    it('fences and clears a staged result when verification cannot clear its intent', () => {
        const remove = Storage.prototype.removeItem;
        const storage = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function(this: Storage, key: string) {
            if (key === 'zwei.pending-verification') throw new Error('storage unavailable');
            return remove.call(this, key);
        });
        let failed = false;
        service.verifyLoginCode('A'.repeat(43), '01234567', 'device-123').subscribe({error: () => failed = true});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`).flush({browser_id: 'browser', generation: 'one', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
        storage.mockRestore();
        expect(failed).toBe(true);
        expect(service.token.value).toBeNull();
        expect(service.pendingVerification).toBe(true);
        expect(JSON.parse(localStorage.getItem('zwei.pending-verification')!)).toEqual({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null, result_binding: {subject: 'user', browser_id: 'browser', generation: 'one'}});
        service.recoverPendingVerification().subscribe();
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`).flush(null, {status: 204, statusText: 'No Content'});
        expect(service.pendingVerification).toBe(false);
        expect(localStorage.getItem('zwei.intended-session')).toBeNull();
        service.restore().subscribe(token => expect(token).toBeNull());
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
    });

    it('retains the original intent if staging fails, and retains the staged result if binding storage fails', () => {
        for (const failKey of ['stage', 'binding'] as const) {
            const write = Storage.prototype.setItem;
            const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key: string, value: string) {
                if ((failKey === 'stage' && key === 'zwei.pending-verification' && value.includes('result_binding')) ||
                    (failKey === 'binding' && key === 'zwei.intended-session')) throw new Error('storage unavailable');
                return write.call(this, key, value);
            });
            let failed = false;
            service.verifyLoginCode('A'.repeat(43), '01234567', 'device-123').subscribe({error: () => failed = true});
            http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`).flush({browser_id: 'browser', generation: 'one', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
            storage.mockRestore();
            expect(failed).toBe(true);
            const intent = JSON.parse(localStorage.getItem('zwei.pending-verification')!);
            expect(intent.result_binding).toEqual(failKey === 'binding' ? {subject: 'user', browser_id: 'browser', generation: 'one'} : undefined);
            expect(service.token.value).toBeNull();
            service.recoverPendingVerification().subscribe();
            http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`).flush(null, {status: 204, statusText: 'No Content'});
            expect(service.pendingVerification).toBe(false);
        }
    });

    it('recovers staged crash checkpoints after reload without adopting any session', () => {
        const pre = {subject: 'old', browser_id: 'browser', generation: 'old'};
        const result = {subject: 'new', browser_id: 'browser', generation: 'new'};
        for (const previous of [null, pre]) for (const stored of [null, previous, result]) {
            if (stored) localStorage.setItem('zwei.intended-session', JSON.stringify(stored));
            else localStorage.removeItem('zwei.intended-session');
            localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: previous, result_binding: result}));
            const reloaded = new AuthService(TestBed.inject(HttpClient), TestBed.inject(HostService), TestBed.inject(AuthCookieLockService));
            reloaded.recoverPendingVerification().subscribe();
            http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`).flush(null, {status: 204, statusText: 'No Content'});
            expect(reloaded.pendingVerification).toBe(false);
            expect(reloaded.token.value).toBeNull();
            if (stored && previous && stored === previous) expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(previous);
            else expect(localStorage.getItem('zwei.intended-session')).toBeNull();
            reloaded.ngOnDestroy();
        }
    });

    it('offers legacy local forgetting only after fencing and only for the exact observed binding', () => {
        const binding = {subject: 'other', browser_id: 'browser', generation: 'one'};
        localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null}));
        localStorage.setItem('zwei.intended-session', JSON.stringify(binding));
        let beforeFence: unknown;
        service.forgetLegacyVerificationBinding().subscribe({error: error => beforeFence = error});
        expect(beforeFence).toBeTruthy();
        let conflict: unknown;
        service.recoverPendingVerification().subscribe({error: error => conflict = error});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`).flush(null, {status: 204, statusText: 'No Content'});
        expect(conflict).toBeInstanceOf(LegacyVerificationBindingConflictError);
        expect(service.pendingVerification).toBe(true);
        service.forgetLegacyVerificationBinding().subscribe();
        expect(localStorage.getItem('zwei.intended-session')).toBeNull();
        expect(service.pendingVerification).toBe(false);
    });

    it('does not forget a local binding that changed after a legacy fence', () => {
        localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null}));
        localStorage.setItem('zwei.intended-session', JSON.stringify({subject: 'old', browser_id: 'browser', generation: 'one'}));
        service.recoverPendingVerification().subscribe({error: () => {}});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`).flush(null, {status: 204, statusText: 'No Content'});
        const newer = {subject: 'new', browser_id: 'browser', generation: 'two'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(newer));
        let failed = false;
        service.forgetLegacyVerificationBinding().subscribe({error: () => failed = true});
        expect(failed).toBe(true);
        expect(service.pendingVerification).toBe(true);
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(newer);
    });

    it('never adopts a stale verification over a newly changed or malformed binding', () => {
        for (const raw of [JSON.stringify({subject: 'new-user', browser_id: 'new-browser', generation: 'new-generation'}), 'malformed']) {
            let failed = false;
            service.verifyLoginCode('A'.repeat(43), '01234567', 'device-123').subscribe({error: () => failed = true});
            const verify = http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`);
            localStorage.setItem('zwei.intended-session', raw);
            verify.flush({browser_id: 'browser', generation: 'one', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
            expect(failed).toBe(true);
            expect(service.token.value).toBeNull();
            expect(service.pendingVerification).toBe(true);
            expect(localStorage.getItem('zwei.intended-session')).toBe(raw);
            localStorage.removeItem('zwei.intended-session');
            localStorage.removeItem('zwei.pending-verification');
        }
    });

    it('keeps the web lock until an unsubscribed verification finishes', async () => {
        let locked = false;
        const queue: (() => void)[] = [];
        vi.stubGlobal('navigator', {locks: {request: (_name: string, _options: unknown, callback: () => Promise<void>) => new Promise<void>((resolve, reject) => {
            const start = () => {
                locked = true;
                callback().then(() => { locked = false; resolve(); queue.shift()?.(); }, reject);
            };
            if (locked) queue.push(start); else start();
        })}});
        const subscription = service.verifyLoginCode('A'.repeat(43), '01234567', 'device-123').subscribe();
        const verify = http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`);
        subscription.unsubscribe();
        let blocked = false;
        service.requestLoginCode('person@example.com', 'device-123').subscribe({error: () => blocked = true});
        http.expectNone(`${backends.auth}/api/auth/v2/login/code/request`);
        verify.flush({browser_id: 'browser', generation: 'one', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
        await Promise.resolve();
        await Promise.resolve();
        expect(blocked).toBe(true);
        expect(service.pendingVerification).toBe(true);
        http.expectNone(`${backends.auth}/api/auth/v2/login/code/request`);
    });

    it('does not dispatch verification if its caller cancels while waiting for the lock', async () => {
        let release = (): void => {};
        const gate = new Promise<void>(resolve => release = resolve);
        vi.stubGlobal('navigator', {locks: {request: (_name: string, _options: unknown, callback: () => Promise<void>) => gate.then(callback)}});
        const subscription = service.verifyLoginCode('A'.repeat(43), '01234567', 'device-123').subscribe();
        subscription.unsubscribe();
        release();
        await Promise.resolve();
        await Promise.resolve();
        expect(service.pendingVerification).toBe(false);
        http.expectNone(`${backends.auth}/api/auth/v2/login/code/verify`);
    });

    it('bounds a stuck verification while retaining intent until a confirmed fence', async () => {
        vi.useFakeTimers();
        try {
            let failed = false;
            service.verifyLoginCode('A'.repeat(43), '01234567', 'device-123').subscribe({error: () => failed = true});
            const verify = http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`);
            await vi.advanceTimersByTimeAsync(30_001);
            expect(failed).toBe(true);
            expect(verify.cancelled).toBe(true);
            expect(service.pendingVerification).toBe(true);
            expect(service.canRetryLoginCode('A'.repeat(43))).toBe(false);
            service.recoverPendingVerification().subscribe();
            const fence = http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`);
            fence.flush(null, {status: 204, statusText: 'No Content'});
            expect(service.pendingVerification).toBe(false);
        } finally { vi.useRealTimers(); }
    });

    it('bounds both fence and restart without clearing an unconfirmed intent', async () => {
        vi.useFakeTimers();
        try {
            localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null}));
            let failed = false;
            service.recoverPendingVerification().subscribe({error: () => failed = true});
            const fence = http.expectOne(`${backends.auth}/api/auth/v2/login/code/fence`);
            await vi.advanceTimersByTimeAsync(30_001);
            expect(fence.cancelled).toBe(true);
            const restart = http.expectOne(`${backends.auth}/api/auth/v2/login/code/restart`);
            await vi.advanceTimersByTimeAsync(30_001);
            expect(restart.cancelled).toBe(true);
            expect(failed).toBe(true);
            expect(service.pendingVerification).toBe(true);
        } finally { vi.useRealTimers(); }
    });

    it('blocks code requests and verification while logout is pending or locks are unavailable', () => {
        localStorage.setItem('zwei.pending-logout', 'pending');
        service.requestLoginCode('person@example.com', 'device').subscribe({error: () => {}});
        service.verifyLoginCode('A'.repeat(43), '01234567', 'device-123').subscribe({error: () => {}});
        localStorage.removeItem('zwei.pending-logout');
        vi.stubGlobal('navigator', {});
        let failure: unknown;
        service.verifyLoginCode('A'.repeat(43), '01234567', 'device-123').subscribe({error: error => failure = error});
        expect(failure).toBeInstanceOf(AuthCookieLockUnavailableError);
        http.expectNone(`${backends.auth}/api/auth/v2/login/code/request`);
        http.expectNone(`${backends.auth}/api/auth/v2/login/code/verify`);
    });

    it('rejects malformed challenge and session responses without accepting a session', () => {
        let failures = 0;
        service.requestLoginCode('person@example.com', 'device').subscribe({error: () => failures++});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/request`).flush({challenge_id: ''}, {status: 202, statusText: 'Accepted'});
        service.verifyLoginCode('A'.repeat(43), '01234567', 'device-123').subscribe({error: () => failures++});
        http.expectOne(`${backends.auth}/api/auth/v2/login/code/verify`).flush({browser_id: 'browser', generation: 'one', access_token: jwt('user'), token_type: 'Bearer', expires_in: 0});
        expect(failures).toBe(2);
        expect(service.token.value).toBeNull();
    });

    it('sets a password through the credentialed v2 setup endpoint with device identity while preserving admin activation transport', () => {
        const token = 'A'.repeat(43);
        let setupStatus = '';
        service.setupPassword(token, 'password123').subscribe(response => setupStatus = response.status);
        const setup = http.expectOne(`${backends.auth}/api/auth/v2/activate/setup`);
        expect(setup.request.method).toBe('POST');
        expect(setup.request.body).toEqual({token, password: 'password123', device_id: expect.any(String), device_name: 'Browser'});
        expect(setup.request.withCredentials).toBe(true);
        setup.flush({status: 'password_set', browser_id: 'browser', generation: 'one', access_token: jwt('user'), token_type: 'Bearer', expires_in: 900});
        expect(setupStatus).toBe('password_set');

        service.activate(token).subscribe();
        const legacy = http.expectOne(request => request.url === backends.activation && request.params.get('token') === token);
        expect(legacy.request.method).toBe('POST');
        expect(legacy.request.body).toEqual({});
        legacy.flush({status: 'activated'});
    });

    it('commits password setup under the lock from the state captured before dispatch', () => {
        const old = {subject: 'old', browser_id: 'old-browser', generation: 'one'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(old));
        service.setupPassword('A'.repeat(43), 'password123').subscribe();
        const request = http.expectOne(`${backends.auth}/api/auth/v2/activate/setup`);
        request.flush({status: 'password_set', browser_id: 'new-browser', generation: 'two', access_token: jwt('new'), token_type: 'Bearer', expires_in: 900});
        expect(service.sessionIsCurrent()).toBe(true);
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual({subject: 'new', browser_id: 'new-browser', generation: 'two'});
    });

    it.each(['binding', 'policy', 'generation'])('does not adopt a late setup response after %s changes', change => {
        const old = {subject: 'old', browser_id: 'old-browser', generation: 'one'};
        const newer = {subject: 'newer', browser_id: 'newer-browser', generation: 'three'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(old));
        let accepted: boolean | undefined;
        service.setupPassword('A'.repeat(43), 'password123').subscribe(result => accepted = 'sessionAccepted' in result && result.sessionAccepted === true);
        const request = http.expectOne(`${backends.auth}/api/auth/v2/activate/setup`);
        if (change === 'binding') localStorage.setItem('zwei.intended-session', JSON.stringify(newer));
        if (change === 'policy') localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
        if (change === 'generation') {
            service.acceptToken({...old, access_token: jwt('old'), token_type: 'Bearer', expires_in: 900});
        }
        request.flush({status: 'password_set', browser_id: 'setup-browser', generation: 'two', access_token: jwt('setup'), token_type: 'Bearer', expires_in: 900});
        expect(accepted).toBe(false);
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(change === 'binding' ? newer : old);
        expect(service.token.value?.access_token).not.toBe(jwt('setup'));
    });

    it('does not dispatch setup when snapshot storage is unavailable', () => {
        const read = Storage.prototype.getItem;
        const storage = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function(this: Storage, key: string) {
            if (key === 'zwei.intended-session') throw new Error('storage unavailable');
            return read.call(this, key);
        });
        let failed = false;
        service.setupPassword('A'.repeat(43), 'password123').subscribe({error: () => failed = true});
        storage.mockRestore();
        expect(failed).toBe(true);
        http.expectNone(`${backends.auth}/api/auth/v2/activate/setup`);
    });

    it('does not adopt a setup response after the caller leaves', () => {
        const subscription = service.setupPassword('A'.repeat(43), 'password123').subscribe();
        const request = http.expectOne(`${backends.auth}/api/auth/v2/activate/setup`);
        subscription.unsubscribe();
        expect(request.cancelled).toBe(false);
        request.flush({status: 'password_set', browser_id: 'setup-browser', generation: 'two', access_token: jwt('setup'), token_type: 'Bearer', expires_in: 900});
        expect(localStorage.getItem('zwei.intended-session')).toBeNull();
        expect(service.token.value).toBeNull();
    });

    it.each(['policy', 'binding'])('keeps setup unselected when writing its %s fails', key => {
        const old = {subject: 'old', browser_id: 'old-browser', generation: 'one'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(old));
        let accepted: boolean | undefined;
        service.setupPassword('A'.repeat(43), 'password123').subscribe(result => accepted = result.sessionAccepted);
        const request = http.expectOne(`${backends.auth}/api/auth/v2/activate/setup`);
        const write = Storage.prototype.setItem;
        const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, name: string, value: string) {
            if (name === (key === 'policy' ? 'zwei.explicit-otp-policy' : 'zwei.intended-session')) throw new Error('storage unavailable');
            return write.call(this, name, value);
        });
        request.flush({status: 'password_set', browser_id: 'setup-browser', generation: 'two', access_token: jwt('setup'), token_type: 'Bearer', expires_in: 900});
        storage.mockRestore();
        expect(accepted).toBe(false);
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(old);
        expect(service.token.value).toBeNull();
        if (key === 'binding') {
            const policy = JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!);
            expect(policy.pending_binding.result_binding).toEqual({subject: 'setup', browser_id: 'setup-browser', generation: 'two'});
            service.restore().subscribe(result => expect(result).toBeNull());
            http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
        }
    });

    it('never restores a staged setup result when final policy publication fails', () => {
        const old = {subject: 'old', browser_id: 'old-browser', generation: 'one'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(old));
        let accepted: boolean | undefined;
        service.setupPassword('A'.repeat(43), 'password123').subscribe(result => accepted = result.sessionAccepted);
        const request = http.expectOne(`${backends.auth}/api/auth/v2/activate/setup`);
        const write = Storage.prototype.setItem;
        const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key: string, value: string) {
            if (key === 'zwei.explicit-otp-policy' && !value.includes('pending_binding')) throw new Error('storage unavailable');
            return write.call(this, key, value);
        });
        request.flush({status: 'password_set', browser_id: 'setup-browser', generation: 'two', access_token: jwt('setup'), token_type: 'Bearer', expires_in: 900});
        storage.mockRestore();
        expect(accepted).toBe(false);
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual({subject: 'setup', browser_id: 'setup-browser', generation: 'two'});
        expect(JSON.parse(localStorage.getItem('zwei.explicit-otp-policy')!).pending_binding.pre_binding).toEqual(old);
        service.restore().subscribe(result => expect(result).toBeNull());
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
    });

    it('does not select setup when a relevant cross-tab state change returns to the same value', () => {
        const old = {subject: 'old', browser_id: 'old-browser', generation: 'one'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(old));
        let accepted: boolean | undefined;
        service.setupPassword('A'.repeat(43), 'password123').subscribe(result => accepted = result.sessionAccepted);
        const request = http.expectOne(`${backends.auth}/api/auth/v2/activate/setup`);
        window.dispatchEvent(new StorageEvent('storage', {key: 'zwei.intended-session'}));
        request.flush({status: 'password_set', browser_id: 'setup-browser', generation: 'two', access_token: jwt('setup'), token_type: 'Bearer', expires_in: 900});
        expect(accepted).toBe(false);
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(old);
    });

    it('does not fall back or retry password setup after missing routes, token errors, server errors, or malformed v2 responses', () => {
        for (const failureCase of [
            {name: 'missing v2 route', status: 404, statusText: 'Not Found', body: {error: 'not found'}},
            {name: 'invalid token', status: 400, statusText: 'Bad Request', body: {error: 'invalid token'}},
            {name: 'server error', status: 503, statusText: 'Unavailable', body: {error: 'temporarily unavailable'}},
            {name: 'malformed session', status: 200, statusText: 'OK', body: {status: 'password_set'}},
        ]) {
            let failure: unknown;
            service.setupPassword('A'.repeat(43), 'password123').subscribe({error: error => failure = error});
            http.expectOne(`${backends.auth}/api/auth/v2/activate/setup`).flush(failureCase.body, {status: failureCase.status, statusText: failureCase.statusText});
            expect(failure, failureCase.name).toBeTruthy();
            http.expectNone(`${backends.auth}/api/auth/activate/setup`);
        }
    });

    it('rejects malformed activation setup sessions', () => {
        let failed = false;
        service.setupPassword('A'.repeat(43), 'password123').subscribe({error: () => failed = true});
        http.expectOne(`${backends.auth}/api/auth/v2/activate/setup`).flush({status: 'password_set', browser_id: '', generation: 'one', access_token: 'access', token_type: 'Bearer', expires_in: 900});
        expect(failed).toBe(true);
    });

    it('does not send setup credentials when cross-tab cookie locking is unsupported', () => {
        vi.stubGlobal('navigator', {});
        let failure: unknown;
        service.setupPassword('A'.repeat(43), 'password123').subscribe({error: error => failure = error});
        expect(failure).toBeInstanceOf(AuthCookieLockUnavailableError);
        http.expectNone(`${backends.auth}/api/auth/v2/activate/setup`);
    });

    it('signals accepted sessions, cross-tab invalidation and local logout', () => {
        let changes = 0;
        const subscription = service.sessionChanges.subscribe(() => changes++);
        const token = (subject: string, generation: string) => ({browser_id: 'browser', generation, token_type: 'Bearer', access_token: jwt(subject), expires_in: 900});
        service.acceptToken(token('a', 'one'));
        service.acceptToken(token('b', 'two'));
        expect(changes).toBe(2);
        localStorage.setItem('zwei.intended-session', JSON.stringify({subject: 'c', browser_id: 'browser', generation: 'three'}));
        window.dispatchEvent(new StorageEvent('storage', {key: 'zwei.intended-session'}));
        expect(changes).toBe(3);
        service.acceptToken(token('a', 'four'));
        service.logout(false).subscribe();
        expect(changes).toBe(5);
        subscription.unsubscribe();
    });

    it('detects a changed binding before a storage event arrives', () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 900});
        localStorage.setItem('zwei.intended-session', JSON.stringify({subject: 'b', browser_id: 'browser', generation: 'two'}));
        expect(service.sessionIsCurrent()).toBe(false);
        expect(service.token.value).toBeNull();
    });

    it('does not signal a session transition for a same-session refresh', () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: -1});
        let changes = 0;
        const subscription = service.sessionChanges.subscribe(() => changes++);
        service.restore().subscribe();
        http.expectOne(`${backends.auth}/api/auth/v2/refresh`).flush({browser_id: 'browser', generation: 'two', token_type: 'Bearer', access_token: jwt('a', 'new'), expires_in: 900});
        expect(changes).toBe(0);
        expect(service.sessionIsCurrent()).toBe(true);
        subscription.unsubscribe();
    });

    it('persists sign out during initial restore and retries after a lost refresh response', () => {
        const binding = {subject: 'a', browser_id: 'browser', generation: 'one'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(binding));
        service.restore().subscribe();
        const refresh = http.expectOne(`${backends.auth}/api/auth/v2/refresh`);
        let failed = false;
        service.logout().subscribe({error: () => failed = true});
        const pending = JSON.parse(localStorage.getItem('zwei.pending-logout')!);
        expect(pending).toEqual({...binding, receipt: expect.any(String)});
        refresh.flush({}, {status: 503, statusText: 'Lost response'});
        const retry = http.expectOne(`${backends.auth}/api/auth/v2/logout/retry`);
        expect(retry.request.body).toEqual(pending);
        retry.flush({}, {status: 401, statusText: 'No cookie'});
        expect(failed).toBe(true);
        expect(service.pendingLogout).toBe(true);
    });

    it('completes initial restore logout even when the caller cancels', () => {
        const binding = {subject: 'a', browser_id: 'browser', generation: 'one'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(binding));
        service.restore().subscribe();
        const refresh = http.expectOne(`${backends.auth}/api/auth/v2/refresh`);
        const subscription = service.logout().subscribe();
        subscription.unsubscribe();
        refresh.flush({...binding, token_type: 'Bearer', access_token: jwt('a'), expires_in: 900});
        const logout = http.expectOne(`${backends.auth}/api/auth/v2/logout`);
        logout.flush(null);
        expect(service.pendingLogout).toBe(false);
    });

    it('does not revoke a newer binding after a lost in-flight refresh', () => {
        const binding = {subject: 'a', browser_id: 'browser', generation: 'one'};
        const newer = {subject: 'b', browser_id: 'browser', generation: 'two'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(binding));
        service.restore().subscribe();
        const refresh = http.expectOne(`${backends.auth}/api/auth/v2/refresh`);
        let failed = false;
        service.logout().subscribe({error: () => failed = true});
        const pending = localStorage.getItem('zwei.pending-logout');
        localStorage.setItem('zwei.intended-session', JSON.stringify(newer));
        refresh.flush({}, {status: 503, statusText: 'Lost response'});
        expect(failed).toBe(true);
        expect(localStorage.getItem('zwei.pending-logout')).toBe(pending);
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(newer);
        http.expectNone(`${backends.auth}/api/auth/v2/logout/retry`);
        http.expectNone(`${backends.auth}/api/auth/v2/logout`);
    });

    it('offers durable recovery when logout follows an ambiguous failed restore', () => {
        const binding = {subject: 'a', browser_id: 'browser', generation: 'one'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(binding));
        service.restore().subscribe();
        http.expectOne(`${backends.auth}/api/auth/v2/refresh`).flush({}, {status: 503, statusText: 'Lost response'});
        let failed = false;
        service.logout().subscribe({error: () => failed = true});
        const retry = http.expectOne(`${backends.auth}/api/auth/v2/logout/retry`);
        expect(retry.request.body).toEqual({...binding, receipt: expect.any(String)});
        retry.flush({}, {status: 401, statusText: 'No cookie'});
        expect(failed).toBe(true);
        expect(service.pendingLogout).toBe(true);
    });

    it('persists only a scoped receipt and retries the same operation after reload', () => {
        const binding = {subject: 'a', browser_id: 'browser', generation: 'one'};
        service.acceptToken({...binding, token_type: 'Bearer', access_token: jwt('a'), expires_in: 900});
        service.logout().subscribe({error: () => {}});
        const pending = JSON.parse(localStorage.getItem('zwei.pending-logout')!);
        expect(pending).toEqual({...binding, receipt: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/)});
        const initial = http.expectOne(`${backends.auth}/api/auth/v2/logout`);
        expect(initial.request.body).toEqual({browser_id: 'browser', generation: 'one', receipt: pending.receipt});
        initial.flush({}, {status: 503, statusText: 'Unavailable'});
        const reloaded = new AuthService(TestBed.inject(HttpClient), TestBed.inject(HostService), TestBed.inject(AuthCookieLockService));
        reloaded.restore().subscribe(value => expect(value).toBeNull());
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
        reloaded.retryPendingLogout().subscribe();
        const retry = http.expectOne(`${backends.auth}/api/auth/v2/logout/retry`);
        expect(retry.request.body).toEqual(pending);
        expect(retry.request.withCredentials).toBe(true);
        retry.flush(null);
        expect(localStorage.getItem('zwei.pending-logout')).toBeNull();
        reloaded.ngOnDestroy();
    });

    it('uses cookie proof without rotating an expired session and retains intent on failure', () => {
        const binding = {subject: 'a', browser_id: 'browser', generation: 'one'};
        service.acceptToken({...binding, token_type: 'Bearer', access_token: jwt('a'), expires_in: 0});
        service.logout().subscribe({error: () => {}});
        expect(JSON.parse(localStorage.getItem('zwei.pending-logout')!)).toEqual({...binding, receipt: expect.any(String)});
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
        const request = http.expectOne(`${backends.auth}/api/auth/v2/logout/retry`);
        expect(request.request.body).toEqual(JSON.parse(localStorage.getItem('zwei.pending-logout')!));
        request.flush({}, {status: 503, statusText: 'Unavailable'});
        const reloaded = new AuthService(TestBed.inject(HttpClient), TestBed.inject(HostService), TestBed.inject(AuthCookieLockService));
        expect(reloaded.pendingLogout).toBe(true);
        reloaded.restore().subscribe(value => expect(value).toBeNull());
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
        reloaded.ngOnDestroy();
    });

    it('holds the cookie lock across cookie-proof logout against a queued login', async () => {
        const queue: Array<() => void> = [];
        let locked = false;
        vi.stubGlobal('navigator', {locks: {request: (_name: string, _options: unknown, callback: () => Promise<void>) => new Promise<void>((resolve, reject) => {
            const start = () => {
                locked = true;
                callback().then(resolve, reject).finally(() => {
                    locked = false;
                    queue.shift()?.();
                });
            };
            if (locked) queue.push(start); else start();
        })}});
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 0});
        const other = new AuthService(TestBed.inject(HttpClient), TestBed.inject(HostService), TestBed.inject(AuthCookieLockService));
        service.logout().subscribe({error: () => {}});
        // Simulate a login already queued before it can inspect the persisted intent.
        let loginFailed = false;
        const intent = localStorage.getItem('zwei.pending-logout')!;
        localStorage.removeItem('zwei.pending-logout');
        other.login({email: 'b@example.test', password: 'password'}).subscribe({error: () => loginFailed = true});
        localStorage.setItem('zwei.pending-logout', intent);
        http.expectNone(`${backends.auth}/api/auth/v2/login`);
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
        const logout = http.expectOne(`${backends.auth}/api/auth/v2/logout/retry`);
        expect(logout.request.body).toEqual({subject: 'a', browser_id: 'browser', generation: 'one', receipt: expect.any(String)});
        logout.flush({}, {status: 503, statusText: 'Unavailable'});
        await vi.waitFor(() => expect(loginFailed).toBe(true));
        http.expectNone(`${backends.auth}/api/auth/v2/login`);
        other.ngOnDestroy();
    });

    it('retains the intent on failure and refuses to retry against a different tab binding', () => {
        const binding = {subject: 'a', browser_id: 'browser', generation: 'one', receipt: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'};
        localStorage.setItem('zwei.pending-logout', JSON.stringify(binding));
        service.retryPendingLogout().subscribe({error: () => {}});
        http.expectOne(`${backends.auth}/api/auth/v2/logout/retry`).flush({}, {status: 503, statusText: 'Unavailable'});
        expect(JSON.parse(localStorage.getItem('zwei.pending-logout')!)).toEqual(binding);
        localStorage.setItem('zwei.intended-session', JSON.stringify({...binding, subject: 'b'}));
        let failed = false;
        service.retryPendingLogout().subscribe({error: () => failed = true});
        expect(failed).toBe(true);
        http.expectNone(`${backends.auth}/api/auth/v2/logout/retry`);
    });

    it('does not clear a newer pending intent when an older retry completes', () => {
        const binding = {subject: 'a', browser_id: 'browser', generation: 'one', receipt: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'};
        const newer = {...binding, receipt: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA'};
        localStorage.setItem('zwei.pending-logout', JSON.stringify(binding));
        let failure: unknown;
        service.retryPendingLogout().subscribe({error: error => failure = error});
        const retry = http.expectOne(`${backends.auth}/api/auth/v2/logout/retry`);
        localStorage.setItem('zwei.pending-logout', JSON.stringify(newer));
        retry.flush(null);
        expect(failure).toBeTruthy();
        expect(JSON.parse(localStorage.getItem('zwei.pending-logout')!)).toEqual(newer);
    });

    it('explicitly abandons an unconfirmed intent without claiming revocation', () => {
        const binding = {subject: 'a', browser_id: 'browser', generation: 'one'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(binding));
        localStorage.setItem('zwei.pending-logout', JSON.stringify({...binding, receipt: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'}));
        let done = false;
        service.abandonPendingLogout().subscribe(() => done = true);
        expect(done).toBe(true);
        expect(service.pendingLogout).toBe(false);
        expect(localStorage.getItem('zwei.intended-session')).toBeNull();
        expect(service.token.value).toBeNull();
        http.expectNone(`${backends.auth}/api/auth/v2/logout/retry`);
    });

    it('discards malformed pending state only on explicit action and preserves any intended binding', () => {
        const intended = JSON.stringify({subject: 'b', browser_id: 'other', generation: 'two'});
        const malformed = ['', '{', JSON.stringify({subject: 4, browser_id: 'browser', generation: 'one', receipt: 'bad'}),
            JSON.stringify({subject: 'a', browser_id: 'browser', generation: 'one', receipt: 'bad'})];
        for (const raw of malformed) for (const withIntended of [false, true]) {
            localStorage.removeItem('zwei.intended-session');
            if (withIntended) localStorage.setItem('zwei.intended-session', intended);
            localStorage.setItem('zwei.pending-logout', raw);
            service.restore().subscribe(value => expect(value).toBeNull());
            let retryFailed = false;
            service.retryPendingLogout().subscribe({error: () => retryFailed = true});
            expect(retryFailed).toBe(true);
            expect(localStorage.getItem('zwei.pending-logout')).toBe(raw);
            let done = false;
            service.abandonPendingLogout().subscribe(() => done = true);
            expect(done).toBe(true);
            expect(localStorage.getItem('zwei.pending-logout')).toBeNull();
            expect(localStorage.getItem('zwei.intended-session')).toBe(withIntended ? intended : null);
        }
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
        http.expectNone(`${backends.auth}/api/auth/v2/logout/retry`);
    });

    it('does not discard a pending intent that changed before abandonment', () => {
        const binding = {subject: 'a', browser_id: 'browser', generation: 'one'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(binding));
        localStorage.setItem('zwei.pending-logout', JSON.stringify({...binding, receipt: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'}));
        const original = Storage.prototype.getItem;
        let reads = 0;
        const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
            if (key === 'zwei.pending-logout' && ++reads === 2) this.setItem(key, 'newer');
            return original.call(this, key);
        });
        let failed = false;
        service.abandonPendingLogout().subscribe({error: () => failed = true});
        spy.mockRestore();
        expect(failed).toBe(true);
        expect(localStorage.getItem('zwei.pending-logout')).toBe('newer');
        expect(localStorage.getItem('zwei.intended-session')).toBe(JSON.stringify(binding));
    });

    it('never performs legacy refresh during v2 bootstrap', () => {
        let restored: unknown = 'pending';
        service.restore().subscribe(value => restored = value);
        expect(restored).toBeNull();
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
    });

    it('does not rotate or revoke without Web Locks and reports logout failure', () => {
        vi.stubGlobal('navigator', {});
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 0});
        service.restore().subscribe(value => expect(value).toBeNull());
        expect(service.restoreFailure).toBe('lock-unavailable');
        let failure: unknown;
        service.logout().subscribe({error: error => failure = error});
        expect(failure).toEqual(expect.objectContaining({name: 'AuthCookieLockUnavailableError'}));
        expect(service.token.value).toBeNull();
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
        http.expectNone(`${backends.auth}/api/auth/v2/logout`);
    });

    it('does not send credentials without Web Locks', () => {
        vi.stubGlobal('navigator', {});
        let failure: unknown;
        service.login({email: 'a@example.test', password: 'password'}).subscribe({error: error => failure = error});
        expect(failure).toEqual(expect.objectContaining({name: 'AuthCookieLockUnavailableError'}));
        http.expectNone(`${backends.auth}/api/auth/v2/login`);
    });

    it('restores only the durable intended binding after a page reload', () => {
        localStorage.setItem('zwei.intended-session', JSON.stringify({subject: 'a', browser_id: 'browser', generation: 'one'}));
        service.restore().subscribe(token => expect(token?.access_token).toBe(jwt('a', 'new')));
        const refresh = http.expectOne(`${backends.auth}/api/auth/v2/refresh`);
        expect(refresh.request.body).toEqual({browser_id: 'browser', generation: 'one'});
        refresh.flush({browser_id: 'browser', generation: 'two', token_type: 'Bearer', access_token: jwt('a', 'new'), expires_in: 900});
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual({subject: 'a', browser_id: 'browser', generation: 'two'});
    });

    it.each(['not json', '{}', '{"subject":"a","browser_id":"browser","generation":""}'])('does not restore corrupt binding %s', raw => {
        localStorage.setItem('zwei.intended-session', raw);
        service.restore().subscribe(token => expect(token).toBeNull());
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
    });

    it('fails closed when binding storage cannot be read or written', () => {
        const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
        service.restore().subscribe(token => expect(token).toBeNull());
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
        get.mockRestore();
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
        expect(() => service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 900})).toThrow();
        expect(service.token.value).toBeNull();
    });

    it('does not overwrite a binding changed while refresh was pending', () => {
        localStorage.setItem('zwei.intended-session', JSON.stringify({subject: 'a', browser_id: 'browser', generation: 'one'}));
        service.restore().subscribe(token => expect(token).toBeNull());
        const refresh = http.expectOne(`${backends.auth}/api/auth/v2/refresh`);
        const newer = {subject: 'a', browser_id: 'browser', generation: 'other'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(newer));
        refresh.flush({browser_id: 'browser', generation: 'two', token_type: 'Bearer', access_token: jwt('a'), expires_in: 900});
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(newer);
        expect(service.token.value).toBeNull();
    });

    it('invalidates an outdated tab on storage change without touching the new binding or revoking', () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 900});
        const newer = {subject: 'b', browser_id: 'other', generation: 'two'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(newer));
        window.dispatchEvent(new StorageEvent('storage', {key: 'zwei.intended-session'}));
        expect(service.token.value).toBeNull();
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(newer);
        http.expectNone(`${backends.auth}/api/auth/v2/logout`);
    });

    it('checks the current binding rather than invalidating on a delayed storage event', () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 900});
        window.dispatchEvent(new StorageEvent('storage', {key: 'zwei.intended-session', newValue: null}));
        expect(service.token.value?.access_token).toBe(jwt('a'));
    });

    it('keeps a live tab signed in when another tab refreshes the same binding', () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 900});
        const binding = localStorage.getItem('zwei.intended-session');
        window.dispatchEvent(new StorageEvent('storage', {key: 'zwei.intended-session', newValue: binding}));
        expect(service.token.value?.access_token).toBe(jwt('a'));
        http.expectNone(`${backends.auth}/api/auth/v2/logout`);
    });

    it('reports transient refresh failure and allows a successful retry', () => {
        localStorage.setItem('zwei.intended-session', JSON.stringify({subject: 'a', browser_id: 'browser', generation: 'one'}));
        service.restore().subscribe(value => expect(value).toBeNull());
        http.expectOne(`${backends.auth}/api/auth/v2/refresh`).flush({}, {status: 503, statusText: 'Unavailable'});
        expect(service.restoreFailure).toBe('temporarily-unavailable');
        service.restore().subscribe(value => expect(value?.access_token).toBe(jwt('a', 'new')));
        http.expectOne(`${backends.auth}/api/auth/v2/refresh`).flush({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a', 'new'), expires_in: 900});
        expect(service.restoreFailure).toBeNull();
    });

    it('checks ownership after acquiring the cookie lock before local removal', async () => {
        let grant: (() => Promise<void>) | undefined;
        vi.stubGlobal('navigator', {locks: {request: (_name: string, _options: unknown, callback: () => Promise<void>) => {
            grant = callback;
            return new Promise<void>(() => undefined);
        }}});
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 900});
        let completed = false;
        service.logout(false).subscribe(() => completed = true);
        expect(completed).toBe(false);
        const newer = {subject: 'b', browser_id: 'other', generation: 'two'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(newer));
        await grant?.();
        expect(completed).toBe(true);
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(newer);
        http.expectNone(`${backends.auth}/api/auth/v2/logout`);
    });

    it('does not establish a logout intent or revoke a session replaced while waiting for the lock', async () => {
        let grant: (() => Promise<void>) | undefined;
        vi.stubGlobal('navigator', {locks: {request: (_name: string, _options: unknown, callback: () => Promise<void>) => {
            grant = callback;
            return new Promise<void>(() => undefined);
        }}});
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 900});
        let failure: unknown;
        service.logout().subscribe({error: error => failure = error});
        expect(localStorage.getItem('zwei.pending-logout')).toBeNull();
        const newer = {subject: 'b', browser_id: 'other', generation: 'two'};
        localStorage.setItem('zwei.intended-session', JSON.stringify(newer));
        await grant?.();
        expect(failure).toBeTruthy();
        expect(localStorage.getItem('zwei.pending-logout')).toBeNull();
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(newer);
        http.expectNone(`${backends.auth}/api/auth/v2/logout`);
    });

    it('does not overwrite a different pending logout or report success', () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 900});
        const other = {subject: 'b', browser_id: 'other', generation: 'two'};
        localStorage.setItem('zwei.pending-logout', JSON.stringify(other));
        let failure: unknown;
        service.logout().subscribe({error: error => failure = error});
        expect(failure).toBeTruthy();
        expect(JSON.parse(localStorage.getItem('zwei.pending-logout')!)).toEqual(other);
        http.expectNone(`${backends.auth}/api/auth/v2/logout`);
    });

    it('reports failure and sends no revocation if saving the intent fails', () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 900});
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
        let failure: unknown;
        service.logout().subscribe({error: error => failure = error});
        expect(failure).toBeTruthy();
        expect(service.token.value).toBeNull();
        http.expectNone(`${backends.auth}/api/auth/v2/logout`);
    });

    it('finishes local cleanup after its caller unsubscribes while waiting for the lock', async () => {
        let grant: (() => Promise<void>) | undefined;
        vi.stubGlobal('navigator', {locks: {request: (_name: string, _options: unknown, callback: () => Promise<void>) => {
            grant = callback;
            return new Promise<void>(() => undefined);
        }}});
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 900});
        const subscription = service.logout(false).subscribe();
        subscription.unsubscribe();
        await grant?.();
        expect(localStorage.getItem('zwei.intended-session')).toBeNull();
    });

    it('fails closed without Web Locks if storage becomes unreadable with a live token', () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 900});
        vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
        service.restore().subscribe(token => expect(token).toBeNull());
        expect(service.token.value).toBeNull();
    });

    it('does not restore a refresh after logout', () => {
        localStorage.setItem('zwei.intended-session', JSON.stringify({subject: 'a', browser_id: 'browser', generation: 'one'}));
        service.restore().subscribe(token => expect(token).toBeNull());
        const refresh = http.expectOne(`${backends.auth}/api/auth/v2/refresh`);
        service.logout(false).subscribe();
        refresh.flush({browser_id: 'browser', generation: 'two', token_type: 'Bearer', access_token: jwt('a'), expires_in: 900});
        expect(localStorage.getItem('zwei.intended-session')).toBeNull();
        expect(service.token.value).toBeNull();
    });

    it.each([
        {subject: 'a', browser_id: 'browser', generation: 'newer'},
        {subject: 'b', browser_id: 'other', generation: 'newer'},
    ])('does not erase a newer tab binding on local logout: $subject', newer => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 900});
        localStorage.setItem('zwei.intended-session', JSON.stringify(newer));
        service.logout(false).subscribe();
        expect(JSON.parse(localStorage.getItem('zwei.intended-session')!)).toEqual(newer);
        expect(service.token.value).toBeNull();
    });

    it('uses v2 login, renews an expired selected session and revokes its selected generation', () => {
        const base = `${backends.auth}/api/auth/v2`;
        service.login({email: 'a@example.test', password: 'password'}).subscribe();
        const login = http.expectOne(`${base}/login`);
        expect(login.request.withCredentials).toBe(true);
        expect(login.request.body.mode).toBe('independent');
        login.flush({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 1});
        const accepted = service.token.value;
        if (!accepted) throw new Error('Expected accepted browser session');
        accepted.expires_in = Date.now() - 1;
        service.restore().subscribe();
        const refresh = http.expectOne(`${base}/refresh`);
        expect(refresh.request.body).toEqual({browser_id: 'browser', generation: 'one'});
        expect(refresh.request.withCredentials).toBe(true);
        refresh.flush({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a', 'new'), expires_in: 900});
        service.logout().subscribe();
        const logout = http.expectOne(`${base}/logout`);
        expect(logout.request.body).toEqual({browser_id: 'browser', generation: 'one', receipt: expect.any(String)});
        expect(logout.request.headers.get('Authorization')).toBe(`Bearer ${jwt('a', 'new')}`);
        expect(logout.request.withCredentials).toBe(true);
        logout.flush(null);
    });

    it('fails closed if a v2 refresh changes browser or account', () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 0});
        service.restore().subscribe(value => expect(value).toBeNull());
        http.expectOne(`${backends.auth}/api/auth/v2/refresh`).flush({browser_id: 'other', generation: 'two', token_type: 'Bearer', access_token: jwt('b'), expires_in: 900});
        expect(service.token.value).toBeNull();
    });

    it('logs out an expired session with its existing cookie and selector', () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 0});
        service.logout().subscribe();
        expect(service.token.value).toBeNull();
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
        const logout = http.expectOne(`${backends.auth}/api/auth/v2/logout/retry`);
        expect(logout.request.body).toEqual({subject: 'a', browser_id: 'browser', generation: 'one', receipt: expect.any(String)});
        logout.flush(null);
        expect(service.token.value).toBeNull();
    });

    it('reports revocation failure and retries with the receipt', () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 900});
        let failed = false;
        service.logout().subscribe({error: () => failed = true});
        http.expectOne(`${backends.auth}/api/auth/v2/logout`).flush({}, {status: 503, statusText: 'Unavailable'});
        expect(failed).toBe(true);
        expect(service.token.value).toBeNull();
        service.logout().subscribe();
        const retry = http.expectOne(`${backends.auth}/api/auth/v2/logout/retry`);
        expect(retry.request.body.receipt).toEqual(expect.any(String));
        retry.flush(null);
    });

    it.each([
        [409, 'sessions revoked; refresh cookie ownership mismatch'],
        [500, 'sessions revoked; could not verify refresh cookie'],
    ])('does not retry or restore after confirmed revocation with an uncleared cookie (%s)', (status, message) => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 900});
        let failure: unknown;
        service.logout().subscribe({error: error => failure = error});
        http.expectOne(`${backends.auth}/api/auth/v2/logout`).flush({error: message}, {status, statusText: 'Error'});
        expect(failure).toEqual(expect.objectContaining({name: 'LogoutCookieUnclearedError'}));
        service.restore().subscribe(token => expect(token).toBeNull());
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
        service.logout().subscribe({error: () => {}});
        http.expectNone(`${backends.auth}/api/auth/v2/logout`);
    });

    it('retries expired-token logout after a transient cookie-proof failure', async () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 0});
        let failed = false;
        service.logout().subscribe({error: () => failed = true});
        http.expectOne(`${backends.auth}/api/auth/v2/logout/retry`).flush({}, {status: 503, statusText: 'Unavailable'});
        await vi.waitFor(() => expect(failed).toBe(true));
        http.expectNone(`${backends.auth}/api/auth/v2/logout`);
        service.logout().subscribe();
        const request = http.expectOne(`${backends.auth}/api/auth/v2/logout/retry`);
        expect(request.request.body.receipt).toEqual(expect.any(String));
        request.flush(null);
    });

    it('accepts a token issued by registration into memory', () => {
        service.acceptToken({ browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 900 });

        expect(service.token.value?.access_token).toBe(jwt('a'));
        expect(service.token.value?.expires_in).toBeGreaterThan(Date.now());
    });

    it('renews an expired token once for concurrent callers', async () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 0});
        const results: Array<string | undefined> = [];
        service.restore().subscribe(token => results.push(token?.access_token));
        service.restore().subscribe(token => results.push(token?.access_token));
        const request = http.expectOne(`${backends.auth}/api/auth/v2/refresh`);
        expect(request.request.withCredentials).toBe(true);
        request.flush({browser_id: 'browser', generation: 'two', token_type: 'Bearer', access_token: jwt('a', 'new'), expires_in: 900});
        await vi.waitFor(() => expect(results).toEqual([jwt('a', 'new'), jwt('a', 'new')]));
    });

    it('waits for an in-flight rotation before revoking and never restores local state', async () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 0});
        service.restore().subscribe();
        const refresh = http.expectOne(`${backends.auth}/api/auth/v2/refresh`);
        service.logout().subscribe();
        expect(service.token.value).toBeNull();
        http.expectNone(`${backends.auth}/api/auth/v2/logout`);
        refresh.flush({browser_id: 'browser', generation: 'two', token_type: 'Bearer', access_token: jwt('a', 'new'), expires_in: 900});
        await Promise.resolve();
        await Promise.resolve();
        expect(service.token.value).toBeNull();
        const logout = http.expectOne(`${backends.auth}/api/auth/v2/logout`);
        expect(logout.request.headers.get('Authorization')).toBe(`Bearer ${jwt('a', 'new')}`);
        logout.flush(null);
    });

    it('rejects a refresh belonging to another account', () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 0});
        let result: unknown = 'pending';
        service.restore().subscribe(token => result = token);
        http.expectOne(`${backends.auth}/api/auth/v2/refresh`).flush({browser_id: 'browser', generation: 'two', token_type: 'Bearer', access_token: jwt('b'), expires_in: 900});
        expect(result).toBeNull();
        expect(service.token.value).toBeNull();
    });

    it('fails closed when either renewal identity is malformed', () => {
        expect(() => service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: 'malformed', expires_in: 0})).toThrow();
        service.restore().subscribe(token => expect(token).toBeNull());
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
        expect(service.token.value).toBeNull();
    });

    it('does not report success when cookie proof is rejected', () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 0});
        let failed = false;
        service.logout().subscribe({error: () => failed = true});
        http.expectNone(`${backends.auth}/api/auth/v2/refresh`);
        http.expectOne(`${backends.auth}/api/auth/v2/logout/retry`).flush({}, {status: 401, statusText: 'Unauthorized'});
        expect(failed).toBe(true);
        http.expectNone(`${backends.auth}/api/auth/v2/logout`);
    });

    it('retains the current token on the revoke request and clears it locally before completion', () => {
        service.acceptToken({browser_id: 'browser', generation: 'one', token_type: 'Bearer', access_token: jwt('a'), expires_in: 900});
        let completed = false;
        service.logout().subscribe(() => completed = true);
        const request = http.expectOne(`${backends.auth}/api/auth/v2/logout`);
        expect(request.request.method).toBe('POST');
        expect(request.request.withCredentials).toBe(true);
        expect(request.request.headers.get('Authorization')).toBe(`Bearer ${jwt('a')}`);
        expect(service.token.value).toBeNull();
        expect(completed).toBe(false);
        request.flush(null);
        expect(completed).toBe(true);
    });

    it('updates account profile fields through the authenticated profile endpoint', () => {
        let updatedProfile: unknown;
        service.updateProfile({alert_mode: 'sounds'}).subscribe(profile => updatedProfile = profile);
        const request = http.expectOne(`${backends.auth}/api/auth/me`);
        expect(request.request.method).toBe('PATCH');
        expect(request.request.body).toEqual({alert_mode: 'sounds'});
        request.flush({id: 'user-1', email: 'person@example.test', display_name: 'Person', retention_period: '30 days', alert_mode: 'sounds'});
        expect(updatedProfile).toEqual(expect.objectContaining({alert_mode: 'sounds'}));
    });

    it('routes activation verification through the configured auth service in every build', () => {
        expect(backends.activation).toBe(`${backends.auth}/api/auth/activate`);
        expect(productionBackends.activation).toBe(`${productionBackends.auth}/api/auth/activate`);
    });

    it('patches the account media preference through the typed profile endpoint', () => {
        service.updateProfile({auto_load_approved_media: false}).subscribe(profile => {
            expect(profile.auto_load_approved_media).toBe(false);
        });
        const request = http.expectOne(`${backends.auth}/api/auth/me`);
        expect(request.request.method).toBe('PATCH');
        expect(request.request.body).toEqual({auto_load_approved_media: false});
        request.flush({id: 'u', email: 'u@example.test', display_name: 'User', retention_period: '30d', auto_load_approved_media: false});
    });

    it('reads media policy with the auth service contract', () => {
        service.mediaPolicy().subscribe(policy => expect(policy).toEqual({giphy_enabled: true}));
        const request = http.expectOne(`${backends.auth}/api/auth/media-policy`);
        expect(request.request.method).toBe('GET');
        request.flush({giphy_enabled: true});
    });
});
