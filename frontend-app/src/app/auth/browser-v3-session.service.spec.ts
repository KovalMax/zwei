import {provideHttpClient, withInterceptors} from '@angular/common/http';
import {HttpTestingController, provideHttpClientTesting} from '@angular/common/http/testing';
import {TestBed} from '@angular/core/testing';
import {firstValueFrom} from 'rxjs';
import {SKIP_AUTH_INTERCEPTOR} from './auth-interceptor.service';
import {BrowserV3SessionService} from './browser-v3-session.service';
import {HostService} from './host.service';

describe('BrowserV3SessionService (staged)', () => {
    const root = 'https://auth.localhost/api/auth/v3/';
    const bootstrapKey = 'zwei.auth.v3.bootstrap:https://auth.localhost';
    const sessionKey = 'zwei.auth.v3.session:https://auth.localhost';
    const bootstrap = 'b0b48395-ca89-453d-9f4f-2cbc7e7b5118';
    const scope = 'eec7c083-9306-9a42-81c2-92f409463077';
    const requestId = 'c0b48395-ca89-453d-9f4f-2cbc7e7b5118';
    const browserId = 'd0b48395-ca89-453d-9f4f-2cbc7e7b5118';
    const generation = 'e0b48395-ca89-453d-9f4f-2cbc7e7b5118';
    const subject = 'f0b48395-ca89-453d-9f4f-2cbc7e7b5118';
    const cookieName = '__Host-zwei_v3_refresh_0123456789abcdef0123456789abcdef';
    const nextCookie = '__Host-zwei_v3_refresh_abcdef0123456789abcdef0123456789';
    const deadline = '2026-12-06T08:30:00Z';
    const login = {email: 'example@example.test', password: 'a-password', deviceId: 'test-device'};
    const selectors = {scope_id: scope, request_id: requestId, browser_id: browserId, generation};
    const binding = {scopeId: scope, browserId, generation, subject, cookieName};
    let adapter: BrowserV3SessionService;
    let http: HttpTestingController;

    beforeEach(() => {
        localStorage.setItem(bootstrapKey, bootstrap);
        localStorage.removeItem(sessionKey);
        vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce(requestId).mockReturnValueOnce(browserId).mockReturnValue(generation);
        let queue = Promise.resolve();
        vi.stubGlobal('navigator', {locks: {request: (name: string, _: unknown, callback: () => Promise<void>) => {
            expect(name).toBe('zwei-refresh');
            queue = queue.then(callback);
            return queue;
        }}});
        TestBed.configureTestingModule({
            providers: [
                provideHttpClient(withInterceptors([(request, next) => {
                    expect(request.context.get(SKIP_AUTH_INTERCEPTOR)).toBe(true);
                    return next(request);
                }])),
                provideHttpClientTesting(),
                {provide: HostService, useValue: {browserCookieLedgerEndpoint: () => root + 'cookies/', isAdminHost: () => false}},
            ],
        });
        adapter = TestBed.inject(BrowserV3SessionService);
        http = TestBed.inject(HttpTestingController);
    });

    afterEach(() => {
        http.verify();
        localStorage.removeItem(bootstrapKey);
        localStorage.removeItem(sessionKey);
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    async function post(route: string, body: object) {
        const request = await vi.waitFor(() => http.expectOne(root + route));
        expect(request.request.method).toBe('POST');
        expect(request.request.body).toEqual(body);
        expect(request.request.withCredentials).toBe(true);
        expect(request.request.headers.has('Authorization')).toBe(false);
        return request;
    }

    const reserve = async (purpose: string, fields: object = selectors) => {
        const req = await post('cookies/reserve', {...fields, purpose});
        expect(localStorage.getItem(sessionKey)).toContain('pending');
        req.flush({deadline}, {status: 201, statusText: 'Created'});
    };

    const response = (name = cookieName, epoch = 3) => ({
        browser_id: browserId, generation, cookie_name: name, token_type: 'Bearer', expires_in: 900,
        access_token: `header.${btoa(JSON.stringify({sub: subject, browser_id: browserId, browser_generation: generation, browser_epoch: epoch}))}.signature`,
    });

    const confirmScope = async () => (await post('cookies/confirm', {scope_id: scope})).flush(null, {status: 204, statusText: 'No Content'});

    async function signIn() {
        const result = firstValueFrom(adapter.login(login));
        await confirmScope();
        await reserve('password');
        (await post('login', {...selectors, email: login.email, password: login.password, device_id: login.deviceId})).flush(response());
        expect(adapter.selectedBinding()).toBeNull();
        (await post('cookies/observe', {scope_id: scope, cookie_name: cookieName})).flush({newly_observed: true});
        return result;
    }

    it('persists only selectors under one lock before the credential request and adopts after cookie echo', async () => {
        const result = await signIn();
        expect(result).toEqual({binding, token: {access_token: response().access_token, token_type: 'Bearer', expires_in: 900}});
        expect(adapter.selectedBinding()).toEqual(binding);
        expect(localStorage.getItem(sessionKey)).not.toContain(login.password);
        expect(localStorage.getItem(sessionKey)).not.toContain(result.token.access_token);
    });

    it('does not adopt an unexpected epoch and holds an ambiguous issuance across later attempts', async () => {
        const result = firstValueFrom(adapter.login(login)).catch(error => error);
        await confirmScope();
        await reserve('password');
        (await post('login', {...selectors, email: login.email, password: login.password, device_id: login.deviceId})).flush(response(cookieName, 2));
        expect(await result).toEqual(expect.objectContaining({kind: 'invalid-response'}));
        expect(adapter.selectedBinding()).toBeNull();
        await expect(firstValueFrom(adapter.login(login))).rejects.toMatchObject({kind: 'operation-pending'});
    });

    it('does not adopt a response after cancellation or overwrite a changed durable intent', async () => {
        const adopted = vi.fn();
        const subscription = adapter.login(login).subscribe(adopted);
        await confirmScope();
        await reserve('password');
        const sent = await post('login', {...selectors, email: login.email, password: login.password, device_id: login.deviceId});
        subscription.unsubscribe();
        localStorage.setItem(sessionKey, 'replacement');
        sent.flush(response());
        expect(adopted).not.toHaveBeenCalled();
        expect(localStorage.getItem(sessionKey)).toBe('replacement');
        http.expectNone(root + 'cookies/observe');
    });

    it('uses the latest proof for queued refreshes and recovers when the ledger reaches capacity', async () => {
        await signIn();
        const rotate = firstValueFrom(adapter.refresh(binding));
        const refreshFields = {...selectors, request_id: generation, cookie_name: cookieName};
        await reserve('rotation', refreshFields);
        const sent = await post('refresh', refreshFields);
        expect(adapter.selectedBinding()).toEqual(binding);
        const queued = firstValueFrom(adapter.refresh(binding));
        sent.flush(response(nextCookie));
        (await post('cookies/observe', {scope_id: scope, cookie_name: nextCookie})).flush({newly_observed: true});
        expect((await rotate).binding.cookieName).toBe(nextCookie);
        const latestCookie = '__Host-zwei_v3_refresh_11111111111111111111111111111111';
        const nextFields = {...refreshFields, cookie_name: nextCookie};
        (await post('cookies/reserve', {...nextFields, purpose: 'rotation'}))
            .flush({reason: 'browser_cookie_capacity'}, {status: 431, statusText: 'Request Header Fields Too Large'});
        http.expectNone(root + 'refresh');
        (await post('cookies/retire/confirm', {scope_id: scope, cookie_name: cookieName})).flush(null, {status: 204, statusText: 'No Content'});
        await reserve('rotation', nextFields);
        (await post('refresh', nextFields)).flush(response(latestCookie));
        (await post('cookies/observe', {scope_id: scope, cookie_name: latestCookie})).flush({newly_observed: true});
        expect((await queued).binding.cookieName).toBe(latestCookie);
        await expect(firstValueFrom(adapter.refresh({...binding, generation: browserId}))).rejects.toMatchObject({kind: 'scope-changed'});
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').retiring).toEqual([nextCookie]);
    });

    it('skips an unavailable revoked proof and retires enough other proofs before signing in once', async () => {
        const unavailableCookie = '__Host-zwei_v3_refresh_22222222222222222222222222222222';
        localStorage.setItem(sessionKey, JSON.stringify({
            scopeId: scope, binding: null, pending: null, retiring: [unavailableCookie, cookieName, nextCookie],
        }));
        const result = firstValueFrom(adapter.login(login));
        const rejectCapacity = async () => {
            (await post('cookies/reserve', {...selectors, purpose: 'password'}))
                .flush({reason: 'browser_cookie_capacity'}, {status: 431, statusText: 'Request Header Fields Too Large'});
            http.expectNone(root + 'login');
        };
        await rejectCapacity();
        for (const route of ['cookies/retire/confirm', 'cookies/retire', 'cookies/retire/expired']) {
            (await post(route, {scope_id: scope, cookie_name: unavailableCookie}))
                .flush({error: 'browser cookie operation not available'}, {status: 409, statusText: 'Conflict'});
        }
        (await post('cookies/retire/confirm', {scope_id: scope, cookie_name: cookieName})).flush({}, {status: 409, statusText: 'Conflict'});
        (await post('cookies/retire', {scope_id: scope, cookie_name: cookieName})).flush({deadline});
        (await post('cookies/retire/confirm', {scope_id: scope, cookie_name: cookieName})).flush(null, {status: 204, statusText: 'No Content'});
        await rejectCapacity();
        (await post('cookies/retire/confirm', {scope_id: scope, cookie_name: nextCookie})).flush(null, {status: 204, statusText: 'No Content'});
        await reserve('password');
        const issuedCookie = '__Host-zwei_v3_refresh_11111111111111111111111111111111';
        (await post('login', {...selectors, email: login.email, password: login.password, device_id: login.deviceId})).flush(response(issuedCookie));
        (await post('cookies/observe', {scope_id: scope, cookie_name: issuedCookie})).flush({newly_observed: true});
        expect((await result).binding.cookieName).toBe(issuedCookie);
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').retiring).toEqual([unavailableCookie]);
    });

    it('uses the original bound proof and request id to confirm a lost account logout', async () => {
        await signIn();
        const first = firstValueFrom(adapter.logoutAccount(binding)).catch(error => error);
        const body = {...selectors, request_id: generation, subject, cookie_name: cookieName, mode: 'account_wide'};
        (await post('logout', body)).error(new ProgressEvent('error'));
        expect(await first).toEqual(expect.objectContaining({status: 0}));
        expect(adapter.selectedBinding()).toBeNull();
        const retry = firstValueFrom(adapter.confirmAccountLogout());
        (await post('logout/retry', body)).flush(null, {status: 204, statusText: 'No Content'});
        await expect(retry).resolves.toBeUndefined();
        expect(adapter.selectedBinding()).toBeNull();
    });

    it('does not dispatch a writer when the ledger reports capacity, even after an interrupted reserve', async () => {
        localStorage.setItem(sessionKey, JSON.stringify({
            scopeId: scope, binding: null,
            pending: {requestId: subject, browserId, generation, purpose: 'password', phase: 'reserving'}, retiring: [],
        }));
        const result = firstValueFrom(adapter.login(login)).catch(error => error);
        const sent = await post('cookies/reserve', {...selectors, purpose: 'password'});
        sent.flush({reason: 'browser_cookie_capacity'}, {status: 431, statusText: 'Request Header Fields Too Large'});
        expect(await result).toEqual(expect.objectContaining({kind: 'capacity'}));
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').pending).toBeNull();
        http.expectNone(root + 'login');
    });

    it('uses the v3 OTP challenge and persists only its nonsecret recovery selectors', async () => {
        const challengeId = 'M'.repeat(42) + 'A';
        const code = '152628';
        const request = firstValueFrom(adapter.requestCode({email: login.email, deviceId: login.deviceId}));
        await confirmScope();
        (await post('login/code/request', {scope_id: scope, email: login.email, device_id: login.deviceId}))
            .flush({challenge_id: challengeId}, {status: 202, statusText: 'Accepted'});
        const challenge = await request;
        expect(challenge).toEqual({scopeId: scope, challengeId, deviceId: login.deviceId});
        expect(localStorage.getItem(sessionKey)).toBeNull();
        const verify = firstValueFrom(adapter.verifyCode({...challenge, code})).catch(error => error);
        await reserve('otp');
        const sent = await post('login/code/verify', {...selectors, challenge_id: challengeId, code, device_id: login.deviceId});
        expect(localStorage.getItem(sessionKey)).not.toContain(code);
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').pending).toMatchObject({challengeId, deviceId: login.deviceId});
        sent.flush({error: 'invalid login code', reason: 'wrong_code'}, {status: 422, statusText: 'Unprocessable Entity'});
        expect(await verify).toEqual(expect.objectContaining({status: 422}));
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').pending).toBeNull();
        http.expectNone(root + 'cookies/observe');
    });

    it('does not bootstrap or switch protocols during readiness probing', async () => {
        localStorage.removeItem(bootstrapKey);
        const readiness = firstValueFrom(adapter.readiness());
        (await post('readiness', {})).flush({ready: false});
        await expect(readiness).resolves.toBe(false);
        const absent = firstValueFrom(adapter.readiness());
        (await post('readiness', {})).flush(null, {status: 404, statusText: 'Not Found'});
        await expect(absent).resolves.toBe(false);
        const malformed = firstValueFrom(adapter.readiness());
        (await post('readiness', {})).flush({ready: 'true'});
        await expect(malformed).resolves.toBe(false);
        expect(localStorage.getItem(bootstrapKey)).toBeNull();
    });

    it('only recovers an ambiguous write by observing its exact echoed proof and reserving a new rotation', async () => {
        const result = firstValueFrom(adapter.login(login)).catch(error => error);
        await confirmScope();
        await reserve('password');
        (await post('login', {...selectors, email: login.email, password: login.password, device_id: login.deviceId}))
            .error(new ProgressEvent('error'));
        expect(await result).toEqual(expect.objectContaining({status: 0}));
        for (const state of ['pending', 'committed_unconfirmed', 'unavailable']) {
            const recover = firstValueFrom(adapter.recoverSession());
            (await post('cookies/request/status', {...selectors, purpose: 'password'})).flush({state});
            await expect(recover).resolves.toEqual({state});
            expect(adapter.selectedBinding()).toBeNull();
            http.expectNone(root + 'refresh');
        }
        const malformed = firstValueFrom(adapter.recoverSession()).catch(error => error);
        (await post('cookies/request/status', {...selectors, purpose: 'password'}))
            .flush({state: 'committed_unconfirmed', cookie_name: cookieName});
        expect(await malformed).toEqual(expect.objectContaining({kind: 'invalid-response'}));
        const recover = firstValueFrom(adapter.recoverSession());
        (await post('cookies/request/status', {...selectors, purpose: 'password'})).flush({state: 'committed_present', cookie_name: cookieName});
        expect(adapter.selectedBinding()).toBeNull();
        (await post('cookies/observe', {scope_id: scope, cookie_name: cookieName})).flush({newly_observed: true});
        const refreshFields = {...selectors, request_id: generation, cookie_name: cookieName};
        await reserve('rotation', refreshFields);
        (await post('refresh', refreshFields)).flush(response(nextCookie));
        (await post('cookies/observe', {scope_id: scope, cookie_name: nextCookie})).flush({newly_observed: true});
        await expect(recover).resolves.toMatchObject({state: 'recovered', session: {binding: {...binding, cookieName: nextCookie}}});
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').retiring).toEqual([cookieName]);
    });

    it('leaves the original recovery intent in place if its rotation cannot reserve capacity', async () => {
        localStorage.setItem(sessionKey, JSON.stringify({
            scopeId: scope, binding: null, pending: {requestId, browserId, generation, purpose: 'setup', phase: 'dispatched'}, retiring: [],
        }));
        const recover = firstValueFrom(adapter.recoverSession()).catch(error => error);
        (await post('cookies/request/status', {...selectors, purpose: 'setup'})).flush({state: 'committed_present', cookie_name: cookieName});
        (await post('cookies/observe', {scope_id: scope, cookie_name: cookieName})).flush({newly_observed: false});
        (await post('cookies/reserve', {...selectors, purpose: 'rotation', cookie_name: cookieName}))
            .flush({reason: 'browser_cookie_capacity'}, {status: 431, statusText: 'Request Header Fields Too Large'});
        expect(await recover).toEqual(expect.objectContaining({kind: 'capacity'}));
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').pending).toMatchObject({requestId, purpose: 'setup'});
        http.expectNone(root + 'refresh');
    });

    it('sends only stored nonsecret selectors for OTP fence and restart, and retains them on a failed barrier', async () => {
        const challengeId = 'M'.repeat(42) + 'A';
        localStorage.setItem(sessionKey, JSON.stringify({
            scopeId: scope, binding: null, retiring: [],
            pending: {requestId, browserId, generation, purpose: 'otp', phase: 'dispatched', challengeId, deviceId: login.deviceId},
        }));
        const fields = {scope_id: scope, challenge_id: challengeId, device_id: login.deviceId};
        const restart = firstValueFrom(adapter.recoverOtp('restart')).catch(error => error);
        (await post('login/code/restart', fields)).flush({reason: 'challenge_not_expired'}, {status: 409, statusText: 'Conflict'});
        expect(await restart).toMatchObject({status: 409});
        expect(adapter.pendingPurpose()).toBe('otp');
        const fence = firstValueFrom(adapter.recoverOtp('fence'));
        (await post('login/code/fence', fields)).flush(null, {status: 204, statusText: 'No Content'});
        await expect(fence).resolves.toBeUndefined();
        expect(adapter.pendingPurpose()).toBeNull();
        expect(adapter.selectedBinding()).toBeNull();
    });

    it('uses the ordinary v3 registration route without bootstrapping a scope or sending a password', async () => {
        localStorage.removeItem(bootstrapKey);
        const pending = firstValueFrom(adapter.registerPending({email: login.email, deviceId: login.deviceId, displayName: 'Example'}));
        (await post('register', {email: login.email, device_id: login.deviceId, display_name: 'Example'}))
            .flush({status: 'pending'}, {status: 202, statusText: 'Accepted'});
        await expect(pending).resolves.toEqual({status: 'pending'});
        expect(localStorage.getItem(bootstrapKey)).toBeNull();
    });

    it.each([
        ['invitation', 'register/invitation', {email: login.email, display_name: 'Example', invitation_code: 'test-invite'}],
        ['setup', 'activate/setup', {token: 'test-setup'}],
    ] as const)('uses the %s reservation and never stores enrollment secrets', async (purpose, route, fields) => {
        const result = firstValueFrom(purpose === 'invitation'
            ? adapter.registerInvitation({...login, displayName: 'Example', invitationCode: 'test-invite'})
            : adapter.completeSetup({deviceId: login.deviceId, password: login.password, setupToken: 'test-setup'}));
        await confirmScope();
        await reserve(purpose);
        (await post(route, {...selectors, ...fields, password: login.password, device_id: login.deviceId})).flush(response());
        (await post('cookies/observe', {scope_id: scope, cookie_name: cookieName})).flush({newly_observed: false});
        expect((await result).binding).toEqual(binding);
        const durable = localStorage.getItem(sessionKey);
        expect(durable).not.toContain('test-invite');
        expect(durable).not.toContain('test-setup');
    });
});
