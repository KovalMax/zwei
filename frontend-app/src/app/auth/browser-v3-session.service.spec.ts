import {provideHttpClient, withInterceptors} from '@angular/common/http';
import {HttpTestingController, provideHttpClientTesting} from '@angular/common/http/testing';
import {Component, DestroyRef, inject} from '@angular/core';
import {takeUntilDestroyed} from '@angular/core/rxjs-interop';
import {TestBed} from '@angular/core/testing';
import {firstValueFrom} from 'rxjs';
import {deriveScopeId} from './browser-cookie-ledger.mapper';
import {SKIP_AUTH_INTERCEPTOR} from './auth-interceptor.service';
import {BrowserV3AuthFacade} from './browser-v3-auth.facade';
import {BrowserV3PendingLogout, BrowserV3SessionService} from './browser-v3-session.service';
import {HostService} from './host.service';

@Component({template: `{{ facade.pendingPurpose ?? (facade.logoutSessionEnded ? 'session_ended' : 'idle') }}`})
class WaitingForLogout {
    readonly facade = inject(BrowserV3AuthFacade);
    private readonly destroyRef = inject(DestroyRef);

    recover(operation: BrowserV3PendingLogout, local: boolean): void {
        const result = local ? this.facade.finishLogoutHere(operation) : this.facade.retryLogout(operation);
        result.pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
    }
}

describe('BrowserV3SessionService (staged)', () => {
    const root = 'https://auth.localhost/api/auth/v3/';
    const bootstrapKey = 'zwei.auth.v3.bootstrap:https://auth.localhost';
    const host = {browserCookieLedgerEndpoint: () => root + 'cookies/', isAdminHost: () => false};
    const sessionKey = 'zwei.auth.v3.session:' + new URL(host.browserCookieLedgerEndpoint()).origin;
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
        configureAdapter();
    });

    function configureAdapter() {
        TestBed.configureTestingModule({
            providers: [
                provideHttpClient(withInterceptors([(request, next) => {
                    expect(request.context.get(SKIP_AUTH_INTERCEPTOR)).toBe(true);
                    return next(request);
                }])),
                provideHttpClientTesting(),
                {provide: HostService, useValue: host},
            ],
        });
        adapter = TestBed.inject(BrowserV3SessionService);
        http = TestBed.inject(HttpTestingController);
    }

    function reloadAdapter() {
        http.verify();
        TestBed.resetTestingModule();
        configureAdapter();
    }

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

    const response = (name = cookieName, epoch = 3, head = selectors) => ({
        browser_id: head.browser_id, generation: head.generation, cookie_name: name, token_type: 'Bearer', expires_in: 900,
        access_token: `header.${btoa(JSON.stringify({sub: subject, browser_id: head.browser_id, browser_generation: head.generation, browser_epoch: epoch}))}.signature`,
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

    async function retireFresh(name: string) {
        const proof = {scope_id: scope, cookie_name: name};
        (await post('cookies/retire', proof)).flush({deadline});
        (await post('cookies/retire/confirm', proof)).flush(null, {status: 204, statusText: 'No Content'});
    }

    it('keeps a completed logout and durable retirement if the deletion receipt confirmation is lost', async () => {
        await signIn();
        const result = firstValueFrom(adapter.logoutAccount(binding));
        (await post('logout', {...rotationSelectors, subject, cookie_name: cookieName, mode: 'account_wide'}))
            .flush(null, {status: 204, statusText: 'No Content'});
        const proof = {scope_id: scope, cookie_name: cookieName};
        (await post('cookies/retire', proof)).flush({deadline});
        (await post('cookies/retire/confirm', proof)).error(new ProgressEvent('error'));
        await expect(result).resolves.toBeUndefined();
        reloadAdapter();
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}')).toEqual({
            scopeId: scope, binding: null, pending: null, retiring: [cookieName],
        });
    });

    it('never publishes a rotation if another intent replaces it during cleanup', async () => {
        await signIn();
        const result = firstValueFrom(adapter.refresh(binding)).catch(error => error);
        await reserve('rotation', rotationFields);
        (await post('refresh', rotationFields)).flush(response(nextCookie));
        (await post('cookies/observe', {scope_id: scope, cookie_name: nextCookie})).flush({newly_observed: true});
        const cleanup = await post('cookies/retire', {scope_id: scope, cookie_name: cookieName});
        const replacement = JSON.stringify({scopeId: scope, binding: null, pending: null, retiring: []});
        localStorage.setItem(sessionKey, replacement);
        cleanup.error(new ProgressEvent('error'));
        expect(await result).toMatchObject({kind: 'scope-changed'});
        expect(localStorage.getItem(sessionKey)).toBe(replacement);
    });

    it('resumes only one older receipt alongside the fresh proof in a full rotation queue', async () => {
        await signIn();
        const retiring = Array.from({length: 14}, (_, i) => `__Host-zwei_v3_refresh_${i.toString(16).padStart(32, '0')}`);
        localStorage.setItem(sessionKey, JSON.stringify({scopeId: scope, binding, pending: null, retiring}));
        const result = firstValueFrom(adapter.refresh(binding));
        await reserve('rotation', rotationFields);
        (await post('refresh', rotationFields)).flush(response(nextCookie));
        (await post('cookies/observe', {scope_id: scope, cookie_name: nextCookie})).flush({newly_observed: true});
        await retireFresh(cookieName);
        (await post('cookies/retire/confirm', {scope_id: scope, cookie_name: retiring[0]}))
            .flush(null, {status: 204, statusText: 'No Content'});
        expect((await result).binding.cookieName).toBe(nextCookie);
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').retiring).toEqual(retiring.slice(1));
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
        http.expectNone(root + 'cookies/reserve');
        (await post('cookies/retire', {scope_id: scope, cookie_name: cookieName})).error(new ProgressEvent('error'));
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
        await retireFresh(nextCookie);
        expect((await queued).binding.cookieName).toBe(latestCookie);
        await expect(firstValueFrom(adapter.refresh({...binding, generation: browserId}))).rejects.toMatchObject({kind: 'scope-changed'});
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').retiring).toEqual([]);
    });

    const rotationSelectors = {...selectors, request_id: generation};
    const rotationFields = {...rotationSelectors, cookie_name: cookieName};

    it.each(['restore', 'request'] as const)('recovers a rejected scope during %s without replaying a writer', async phase => {
        await signIn();
        const command = {email: login.email, deviceId: login.deviceId};
        const fields = {email: login.email, device_id: login.deviceId};
        const reject = (req: Awaited<ReturnType<typeof post>>) =>
            req.flush({error: 'browser cookie scope not confirmed'}, {status: 401, statusText: 'Unauthorized'});
        if (phase === 'restore') {
            const restore = firstValueFrom(adapter.refresh(binding)).catch(error => error);
            reject(await post('cookies/reserve', {...rotationFields, purpose: 'rotation'}));
            expect(await restore).toMatchObject({status: 401});
        }
        const result = firstValueFrom(adapter.requestCode(command));
        if (phase === 'request') reject(await post('login/code/request', {...fields, scope_id: scope}));
        const fresh = await deriveScopeId(generation);
        (await post('cookies/bootstrap', {bootstrap_id: generation})).flush({scope_id: fresh});
        (await post('cookies/confirm', {scope_id: fresh})).flush(null, {status: 204, statusText: 'No Content'});
        (await post('login/code/request', {...fields, scope_id: fresh}))
            .flush({challenge_id: 'M'.repeat(42) + 'A'}, {status: 202, statusText: 'Accepted'});
        await expect(result).resolves.toMatchObject({scopeId: fresh});
        expect(adapter.selectedBinding()).toBeNull();
        expect(localStorage.getItem(bootstrapKey)).toBe(generation);
    });

    it('does not replace a confirmed scope on an unrelated 401', async () => {
        await signIn();
        const result = firstValueFrom(adapter.requestCode({email: login.email, deviceId: login.deviceId})).catch(error => error);
        (await post('login/code/request', {scope_id: scope, email: login.email, device_id: login.deviceId}))
            .flush({error: 'invalid credentials'}, {status: 401, statusText: 'Unauthorized'});
        expect(await result).toMatchObject({status: 401});
        expect(adapter.selectedBinding()).toEqual(binding);
        expect(localStorage.getItem(bootstrapKey)).toBe(bootstrap);
    });

    it.each(['confirmed', 'denied', 'confirmation lost'])('handles capacity during committed rotation recovery when retirement is %s', async outcome => {
        await signIn();
        const rotation = firstValueFrom(adapter.refresh(binding)).catch(error => error);
        await reserve('rotation', rotationFields);
        (await post('refresh', rotationFields)).flush(response(nextCookie));
        (await post('cookies/observe', {scope_id: scope, cookie_name: nextCookie})).error(new ProgressEvent('error'));
        await expect(rotation).resolves.toMatchObject({status: 0});
        reloadAdapter();

        vi.mocked(crypto.randomUUID).mockReturnValueOnce(subject);
        const recoveryFields = {...rotationSelectors, request_id: subject, cookie_name: nextCookie};
        const recovery = firstValueFrom(adapter.recoverSession()).catch(error => error);
        (await post('cookies/request/status', {...rotationSelectors, purpose: 'rotation'}))
            .flush({state: 'committed_present', cookie_name: nextCookie});
        (await post('cookies/observe', {scope_id: scope, cookie_name: nextCookie})).flush({newly_observed: false});
        expect(adapter.selectedBinding()).toBeNull();
        (await post('cookies/reserve', {...recoveryFields, purpose: 'rotation'}))
            .flush({reason: 'browser_cookie_capacity'}, {status: 431, statusText: 'Request Header Fields Too Large'});
        const oldProof = {scope_id: scope, cookie_name: cookieName};
        (await post('cookies/retire/confirm', oldProof)).flush({}, {status: 409, statusText: 'Conflict'});
        const retire = await post('cookies/retire', oldProof);
        if (outcome === 'denied') {
            retire.flush({error: 'browser cookie operation not available'}, {status: 409, statusText: 'Conflict'});
            (await post('cookies/retire/expired', oldProof))
                .flush({error: 'browser cookie operation not available'}, {status: 409, statusText: 'Conflict'});
            await expect(recovery).resolves.toMatchObject({kind: 'capacity'});
        } else {
            retire.flush({deadline});
            const confirmation = await post('cookies/retire/confirm', oldProof);
            http.expectNone(root + 'cookies/reserve');
            http.expectNone(root + 'refresh');
            if (outcome === 'confirmation lost') {
                confirmation.error(new ProgressEvent('error'));
                await expect(recovery).resolves.toMatchObject({status: 0});
            } else {
                confirmation.flush(null, {status: 204, statusText: 'No Content'});
                await reserve('rotation', recoveryFields);
                const recoveredProof = '__Host-zwei_v3_refresh_11111111111111111111111111111111';
                (await post('refresh', recoveryFields)).flush(response(recoveredProof));
                const observation = await post('cookies/observe', {scope_id: scope, cookie_name: recoveredProof});
                expect(adapter.selectedBinding()).toBeNull();
                observation.flush({newly_observed: true});
                await retireFresh(nextCookie);
                await expect(recovery).resolves.toMatchObject({state: 'recovered', session: {binding: {...binding, cookieName: recoveredProof}}});
                reloadAdapter();
                expect(adapter.pendingPurpose()).toBeNull();
                expect(adapter.selectedBinding()).toEqual({...binding, cookieName: recoveredProof});
                expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').retiring).toEqual([]);
                return;
            }
        }
        reloadAdapter();
        expect(adapter.selectedBinding()).toBeNull();
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}')).toMatchObject({
            pending: {purpose: 'rotation', phase: 'dispatched', requestId: generation},
            retiring: [cookieName],
        });
        await expect(firstValueFrom(adapter.refresh(binding))).rejects.toMatchObject({kind: 'operation-pending'});
        await expect(firstValueFrom(adapter.logoutAccount(binding))).rejects.toMatchObject({kind: 'operation-pending'});
        http.expectNone(root + 'refresh');
        http.expectNone(root + 'logout');
    });

    it.each(['logout', 'replacement'])('keeps the sibling token through recovery and clears it on %s', async end => {
        const sibling = TestBed.inject(BrowserV3AuthFacade);
        const recoveringTab = TestBed.runInInjectionContext(() => new BrowserV3AuthFacade());
        const emitStorage = () => window.dispatchEvent(new StorageEvent('storage', {
            key: sessionKey, newValue: localStorage.getItem(sessionKey), storageArea: localStorage,
        }));

        try {
            const signedIn = firstValueFrom(sibling.login(login));
            (await post('readiness', {})).flush({ready: true});
            await confirmScope();
            await reserve('password');
            (await post('login', {...selectors, email: login.email, password: login.password, device_id: login.deviceId})).flush(response());
            (await post('cookies/observe', {scope_id: scope, cookie_name: cookieName})).flush({newly_observed: true});
            const siblingToken = await signedIn;

            const restore = firstValueFrom(recoveringTab.restore());
            (await post('readiness', {})).flush({ready: true});
            await reserve('rotation', rotationFields);
            (await post('refresh', rotationFields)).flush(response(nextCookie));
            (await post('cookies/observe', {scope_id: scope, cookie_name: nextCookie})).error(new ProgressEvent('error'));
            await expect(restore).resolves.toBeNull();
            emitStorage();
            expect(sibling.token.value).toBe(siblingToken);

            vi.mocked(crypto.randomUUID).mockReturnValueOnce(subject);
            const recover = firstValueFrom(recoveringTab.recoverSession());
            (await post('cookies/request/status', {...rotationSelectors, purpose: 'rotation'}))
                .flush({state: 'committed_present', cookie_name: nextCookie});
            const observe = await post('cookies/observe', {scope_id: scope, cookie_name: nextCookie});
            expect(adapter.selectedBinding()).toBeNull();
            emitStorage();
            expect(sibling.token.value).toBe(siblingToken);
            expect(recoveringTab.token.value).toBeNull();

            observe.flush({newly_observed: true});
            const recoveryFields = {...rotationSelectors, request_id: subject, cookie_name: nextCookie};
            const recoveredProof = '__Host-zwei_v3_refresh_11111111111111111111111111111111';
            await reserve('rotation', recoveryFields);
            const refresh = await post('refresh', recoveryFields);
            emitStorage();
            expect(sibling.token.value).toBe(siblingToken);
            refresh.flush(response(recoveredProof));
            (await post('cookies/observe', {scope_id: scope, cookie_name: recoveredProof})).flush({newly_observed: true});
            await retireFresh(nextCookie);
            (await post('cookies/retire/confirm', {scope_id: scope, cookie_name: cookieName})).flush(null, {status: 204, statusText: 'No Content'});
            await expect(recover).resolves.toMatchObject({token_type: 'Bearer'});
            expect(adapter.selectedBinding()).toEqual({...binding, cookieName: recoveredProof});
            emitStorage();
            await expect(firstValueFrom(sibling.restore())).resolves.toBe(siblingToken);

            if (end === 'logout') {
                const logout = firstValueFrom(recoveringTab.logout(true));
                const sent = await post('logout', {...rotationSelectors, subject, cookie_name: recoveredProof, mode: 'account_wide'});
                emitStorage();
                expect(sibling.token.value).toBeNull();
                sent.flush(null, {status: 204, statusText: 'No Content'});
                await retireFresh(recoveredProof);
                await logout;
            } else {
                const fresh = {...selectors, request_id: subject, browser_id: requestId, generation: browserId};
                vi.mocked(crypto.randomUUID).mockReturnValueOnce(subject).mockReturnValueOnce(requestId).mockReturnValueOnce(browserId);
                const replacement = firstValueFrom(recoveringTab.login(login));
                await reserve('password', fresh);
                const sent = await post('login', {...fresh, email: login.email, password: login.password, device_id: login.deviceId});
                emitStorage();
                expect(sibling.token.value).toBeNull();
                const replacementProof = '__Host-zwei_v3_refresh_22222222222222222222222222222222';
                sent.flush(response(replacementProof, 3, fresh));
                (await post('cookies/observe', {scope_id: scope, cookie_name: replacementProof})).flush({newly_observed: true});
                await replacement;
            }
            emitStorage();
            await expect(firstValueFrom(sibling.restore())).resolves.toBeNull();
        } finally {
            recoveringTab.ngOnDestroy();
        }
    });

    it('allows a fresh sign-in after a rejected rotation and a reload', async () => {
        await signIn();
        const rotation = firstValueFrom(adapter.refresh(binding)).catch(error => error);
        await reserve('rotation', rotationFields);
        (await post('refresh', rotationFields)).flush({error: 'invalid credentials'}, {status: 401, statusText: 'Unauthorized'});
        expect(await rotation).toMatchObject({status: 401});

        reloadAdapter();
        expect(adapter.pendingPurpose()).toBeNull();
        expect(adapter.selectedBinding()).toBeNull();
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').retiring).toEqual([cookieName]);
        const fresh = {scope_id: scope, request_id: subject, browser_id: requestId, generation: browserId};
        vi.mocked(crypto.randomUUID).mockReturnValueOnce(subject).mockReturnValueOnce(requestId).mockReturnValueOnce(browserId);
        const loginAfterReload = firstValueFrom(adapter.login(login));
        await reserve('password', fresh);
        (await post('login', {...fresh, email: login.email, password: login.password, device_id: login.deviceId})).flush(response(nextCookie, 3, fresh));
        (await post('cookies/observe', {scope_id: scope, cookie_name: nextCookie})).flush({newly_observed: true});
        await expect(loginAfterReload).resolves.toMatchObject({binding: {browserId: fresh.browser_id, cookieName: nextCookie}});
    });

    it.each([
        {status: 0, message: 'Network error'},
        {status: 503, message: 'browser cookie ledger unavailable'},
        {status: 401, message: 'browser cookie scope not confirmed'},
    ])('keeps an ambiguous rotation ($message) pending until the server confirms it cannot commit', async ({status, message}) => {
        await signIn();
        const rotation = firstValueFrom(adapter.refresh(binding)).catch(error => error);
        await reserve('rotation', rotationFields);
        const sent = await post('refresh', rotationFields);
        if (status === 0) sent.error(new ProgressEvent('error'));
        else sent.flush({error: message}, {status, statusText: message});
        expect(await rotation).toMatchObject({status});

        reloadAdapter();
        expect(adapter.pendingPurpose()).toBe('rotation');
        await expect(firstValueFrom(adapter.login(login))).rejects.toMatchObject({kind: 'operation-pending'});
        const checkStatus = async (state: string) => {
            const recovery = firstValueFrom(adapter.recoverSession());
            (await post('cookies/request/status', {...rotationSelectors, purpose: 'rotation'})).flush({state});
            return recovery;
        };
        await expect(checkStatus('pending')).resolves.toEqual({state: 'pending'});
        expect(adapter.pendingPurpose()).toBe('rotation');
        await expect(checkStatus('unavailable')).resolves.toEqual({state: 'unavailable', resume: binding});
        expect(adapter.pendingPurpose()).toBeNull();
        expect(adapter.selectedBinding()).toEqual(binding);
    });

    it('recovers a lost rotation response when a committed proof appears after a status check', async () => {
        await signIn();
        const rotation = firstValueFrom(adapter.refresh(binding)).catch(error => error);
        await reserve('rotation', rotationFields);
        (await post('refresh', rotationFields)).error(new ProgressEvent('error'));
        expect(await rotation).toMatchObject({status: 0});

        reloadAdapter();
        const requestStatus = {...rotationSelectors, purpose: 'rotation'};
        const unconfirmed = firstValueFrom(adapter.recoverSession());
        (await post('cookies/request/status', requestStatus)).flush({state: 'committed_unconfirmed'});
        await expect(unconfirmed).resolves.toEqual({state: 'committed_unconfirmed'});
        expect(adapter.pendingPurpose()).toBe('rotation');

        const recovery = firstValueFrom(adapter.recoverSession());
        vi.mocked(crypto.randomUUID).mockReturnValueOnce(subject);
        (await post('cookies/request/status', requestStatus)).flush({state: 'committed_present', cookie_name: nextCookie});
        (await post('cookies/observe', {scope_id: scope, cookie_name: nextCookie})).flush({newly_observed: true});
        const recoveryFields = {...rotationSelectors, request_id: subject, cookie_name: nextCookie};
        await reserve('rotation', recoveryFields);
        const recoveredCookie = '__Host-zwei_v3_refresh_11111111111111111111111111111111';
        (await post('refresh', recoveryFields)).flush(response(recoveredCookie));
        (await post('cookies/observe', {scope_id: scope, cookie_name: recoveredCookie})).flush({newly_observed: true});
        await retireFresh(nextCookie);
        (await post('cookies/retire/confirm', {scope_id: scope, cookie_name: cookieName})).error(new ProgressEvent('error'));
        await expect(recovery).resolves.toMatchObject({state: 'recovered', session: {binding: {...binding, cookieName: recoveredCookie}}});
        expect(adapter.pendingPurpose()).toBeNull();
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').retiring).toContain(cookieName);
    });

    async function missingProof(name: string) {
        for (const route of ['cookies/retire/confirm', 'cookies/retire', 'cookies/retire/expired']) {
            (await post(route, {scope_id: scope, cookie_name: name}))
                .flush({error: 'browser cookie operation not available'}, {status: 409, statusText: 'Conflict'});
        }
    }

    it('preserves a missing proof but resumes the next older receipt on the following rotation', async () => {
        await signIn();
        const missing = '__Host-zwei_v3_refresh_22222222222222222222222222222222';
        const receipt = '__Host-zwei_v3_refresh_33333333333333333333333333333333';
        localStorage.setItem(sessionKey, JSON.stringify({scopeId: scope, binding, pending: null, retiring: [missing, receipt]}));
        const rotate = async (prior: string, issued: string, cleanup: () => Promise<void>) => {
            const result = firstValueFrom(adapter.refresh({...binding, cookieName: prior}));
            const fields = {...rotationFields, cookie_name: prior};
            await reserve('rotation', fields);
            (await post('refresh', fields)).flush(response(issued));
            (await post('cookies/observe', {scope_id: scope, cookie_name: issued})).flush({newly_observed: true});
            await retireFresh(prior);
            await cleanup();
            expect((await result).binding.cookieName).toBe(issued);
        };
        await rotate(cookieName, nextCookie, () => missingProof(missing));
        reloadAdapter();
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').retiring).toEqual([receipt, missing]);
        await rotate(nextCookie, '__Host-zwei_v3_refresh_11111111111111111111111111111111', async () => {
            (await post('cookies/retire/confirm', {scope_id: scope, cookie_name: receipt}))
                .flush(null, {status: 204, statusText: 'No Content'});
        });
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').retiring).toEqual([missing]);
    });

    it('limits local candidates across reserve retries without spending the server recovery budget', async () => {
        const unavailableCookie = '__Host-zwei_v3_refresh_22222222222222222222222222222222';
        localStorage.setItem(sessionKey, JSON.stringify({
            scopeId: scope, binding: null, pending: null, retiring: [unavailableCookie, cookieName, nextCookie],
        }));
        const result = firstValueFrom(adapter.login(login));
        const rejectCapacity = async () => {
            (await post('cookies/reserve', {...selectors, purpose: 'password'}))
                .flush({reason: 'browser_cookie_capacity', recovery_available: true}, {status: 431, statusText: 'Request Header Fields Too Large'});
            http.expectNone(root + 'login');
        };
        await rejectCapacity();
        await missingProof(unavailableCookie);
        (await post('cookies/retire/confirm', {scope_id: scope, cookie_name: cookieName})).flush({}, {status: 409, statusText: 'Conflict'});
        (await post('cookies/retire', {scope_id: scope, cookie_name: cookieName})).flush({deadline});
        (await post('cookies/retire/confirm', {scope_id: scope, cookie_name: cookieName})).flush(null, {status: 204, statusText: 'No Content'});
        for (let step = 0; step < 4; step++) {
            await rejectCapacity();
            (await post('cookies/retire/recover', {scope_id: scope})).flush(null, {status: 204, statusText: 'No Content'});
        }
        await reserve('password');
        const issuedCookie = '__Host-zwei_v3_refresh_11111111111111111111111111111111';
        (await post('login', {...selectors, email: login.email, password: login.password, device_id: login.deviceId})).flush(response(issuedCookie));
        (await post('cookies/observe', {scope_id: scope, cookie_name: issuedCookie})).flush({newly_observed: true});
        expect((await result).binding.cookieName).toBe(issuedCookie);
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').retiring).toEqual([nextCookie, unavailableCookie]);
    });

    it('reclaims a retired proof before submitting a single-use password setup once', async () => {
        localStorage.setItem(sessionKey, JSON.stringify({
            scopeId: scope, binding: null, pending: null, retiring: [cookieName],
        }));
        const setupToken = 'a'.repeat(43);
        const result = firstValueFrom(adapter.completeSetup({setupToken, password: login.password, deviceId: login.deviceId}));
        (await post('cookies/reserve', {...selectors, purpose: 'setup'}))
            .flush({reason: 'browser_cookie_capacity'}, {status: 431, statusText: 'Request Header Fields Too Large'});
        http.expectNone(root + 'activate/setup');
        (await post('cookies/retire/confirm', {scope_id: scope, cookie_name: cookieName})).flush(null, {status: 204, statusText: 'No Content'});
        await reserve('setup');
        (await post('activate/setup', {...selectors, token: setupToken, password: login.password, device_id: login.deviceId})).flush(response(nextCookie));
        (await post('cookies/observe', {scope_id: scope, cookie_name: nextCookie})).flush({newly_observed: true});
        expect((await result).binding.cookieName).toBe(nextCookie);
    });

    it('uses the original bound proof and request id to confirm a lost account logout', async () => {
        await signIn();
        const first = firstValueFrom(adapter.logoutAccount(binding)).catch(error => error);
        const body = {...selectors, request_id: generation, subject, cookie_name: cookieName, mode: 'account_wide'};
        (await post('logout', body)).error(new ProgressEvent('error'));
        expect(await first).toEqual(expect.objectContaining({status: 0}));
        expect(adapter.selectedBinding()).toBeNull();
        reloadAdapter();
        const expected = {requestId: generation, binding};
        expect(adapter.pendingLogoutOperation()).toEqual(expected);
        const retry = firstValueFrom(adapter.confirmAccountLogout(expected));
        (await post('logout/retry', body)).flush(null, {status: 204, statusText: 'No Content'});
        await retireFresh(cookieName);
        await expect(retry).resolves.toBeUndefined();
        expect(adapter.selectedBinding()).toBeNull();
    });

    it.each(['receipt', 'local'])('updates a remounted sign-in view when dispatched %s recovery outlives its initiating view', async mode => {
        const fixture = TestBed.createComponent(WaitingForLogout);
        await signIn();
        const expected = {requestId: generation, binding};
        const body = {...selectors, request_id: generation, subject, cookie_name: cookieName, mode: 'account_wide'};
        const original = firstValueFrom(adapter.logoutAccount(binding)).catch(error => error);
        (await post('logout', body)).error(new ProgressEvent('error'));
        await original;

        const local = mode === 'local';
        fixture.componentInstance.recover(expected, local);
        (await post('readiness', {})).flush({ready: true});
        const response = local ? await post('logout/settle', {...body, mode: 'session_only'}) : await post('logout/retry', body);
        fixture.destroy();

        const remounted = TestBed.createComponent(WaitingForLogout);
        await remounted.whenStable();
        expect(remounted.nativeElement.textContent).toBe('logout');
        if (local) response.flush(localLogoutResponse);
        else response.flush(null, {status: 204, statusText: 'No Content'});
        await remounted.whenStable();
        expect(remounted.nativeElement.textContent).toBe(local ? 'session_ended' : 'idle');
    });

    it.each([
        {requestId: subject, binding},
        {requestId: generation, binding: {...binding, cookieName: nextCookie}},
    ])('ignores a queued confirmation after the pending request or proof is replaced', async (replacement: BrowserV3PendingLogout) => {
        await signIn();
        const expected = {requestId: generation, binding};
        const original = firstValueFrom(adapter.logoutAccount(binding)).catch(error => error);
        const body = {...selectors, request_id: generation, subject, cookie_name: cookieName, mode: 'account_wide'};
        const sent = await post('logout', body);
        expect(adapter.pendingLogoutOperation()).toEqual(expected);
        const queued = firstValueFrom(adapter.confirmAccountLogout(expected));

        localStorage.setItem(sessionKey, JSON.stringify({
            scopeId: scope, binding: replacement.binding, retiring: [],
            pending: {...selectors, requestId: replacement.requestId, browserId, generation, phase: 'dispatched', purpose: 'logout'},
        }));
        sent.error(new ProgressEvent('error'));
        await original;
        await expect(queued).rejects.toMatchObject({kind: 'scope-changed'});
        expect(adapter.pendingLogoutOperation()).toEqual(replacement);
        http.expectNone(root + 'logout/retry');
        http.expectNone(root + 'logout');
    });

    const pendingLogout = {requestId, browserId, generation, purpose: 'logout', phase: 'dispatched'};
    const logoutOperation = {requestId, binding};
    const localLogoutFields = {...selectors, subject, cookie_name: cookieName, mode: 'session_only'};
    const localLogoutResponse = {state: 'session_ended', retirement_required: true};

    function storePendingLogout() {
        const raw = JSON.stringify({scopeId: scope, binding, pending: pendingLogout, retiring: [nextCookie]});
        localStorage.setItem(sessionKey, raw);
        return raw;
    }

    it.each([
        {status: 401, error: 'invalid credentials', unavailable: true},
        {status: 409, error: 'browser cookie operation not available', unavailable: true},
        {status: 401, error: 'browser cookie scope not confirmed', unavailable: false},
        {status: 409, error: 'browser cookie scope conflict', unavailable: false},
        {status: 503, error: 'browser cookie ledger unavailable', unavailable: false},
    ])('only offers local recovery on definite receipt rejection ($status, $error)', async ({status, error, unavailable}) => {
        const pending = storePendingLogout();
        const retry = firstValueFrom(adapter.confirmAccountLogout(logoutOperation)).catch(failure => failure);
        (await post('logout/retry', {...localLogoutFields, mode: 'account_wide'})).flush({error}, {status, statusText: 'Failure'});
        expect(await retry).toMatchObject(unavailable ? {kind: 'logout-receipt-unavailable'} : {status});
        expect(localStorage.getItem(sessionKey)).toBe(pending);
    });

    it.each(['response lost', 'durable write failed'])('reuses the exact local logout after reload if the %s', async fault => {
        const pending = storePendingLogout();
        const onComplete = vi.fn();
        const result = firstValueFrom(adapter.finishLogoutHere(logoutOperation, onComplete)).catch(error => error);
        const request = await post('logout/settle', localLogoutFields);
        if (fault === 'response lost') {
            request.error(new ProgressEvent('error'));
        } else {
            vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('storage blocked'); });
            request.flush(localLogoutResponse);
        }
        expect(await result).toMatchObject(fault === 'response lost' ? {status: 0} : {kind: 'storage-unavailable'});
        expect(onComplete).not.toHaveBeenCalled();
        expect(localStorage.getItem(sessionKey)).toBe(pending);

        reloadAdapter();
        expect(adapter.pendingLogoutOperation()).toEqual(logoutOperation);
        const retried = firstValueFrom(adapter.finishLogoutHere(logoutOperation, onComplete));
        (await post('logout/settle', localLogoutFields)).flush(localLogoutResponse);
        (await post('cookies/retire', {scope_id: scope, cookie_name: cookieName})).flush({}, {status: 409, statusText: 'Conflict'});
        await expect(retried).resolves.toBeUndefined();
        expect(onComplete).toHaveBeenCalledOnce();
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}')).toEqual({
            scopeId: scope, binding: null, pending: null, retiring: [nextCookie, cookieName], logoutSessionEnded: true,
        });
        reloadAdapter();
        expect(adapter.logoutSessionEnded()).toBe(true);
        expect(adapter.pendingLogoutOperation()).toBeNull();
        expect(adapter.selectedBinding()).toBeNull();
    });

    it.each([
        {status: 404, body: {error: 'not found'}, rejection: {status: 404}},
        {status: 204, body: null, rejection: {kind: 'invalid-response'}},
        {status: 200, body: {state: 'unknown', retirement_required: true}, rejection: {kind: 'invalid-response'}},
        {status: 200, body: {state: 'session_ended', retirement_required: 'true'}, rejection: {kind: 'invalid-response'}},
        {status: 200, body: {...localLogoutResponse, unexpected: true}, rejection: {kind: 'invalid-response'}},
        {status: 409, body: {error: 'browser cookie operation not available'}, rejection: {status: 409}},
    ])('keeps the selection blocked on an unconfirmed local logout ($status, $body)', async ({status, body, rejection}) => {
        const pending = storePendingLogout();
        const onComplete = vi.fn();
        const result = firstValueFrom(adapter.finishLogoutHere(logoutOperation, onComplete)).catch(error => error);
        (await post('logout/settle', localLogoutFields)).flush(body, {status, statusText: 'Response'});
        expect(await result).toMatchObject(rejection);
        expect(localStorage.getItem(sessionKey)).toBe(pending);
        expect(onComplete).not.toHaveBeenCalled();
        expect(adapter.selectedBinding()).toBeNull();
    });

    it('dismisses the original selection once on account confirmation without queuing an already retired proof', async () => {
        storePendingLogout();
        const onComplete = vi.fn();
        const confirmed = firstValueFrom(adapter.finishLogoutHere(logoutOperation, onComplete));
        const duplicate = firstValueFrom(adapter.finishLogoutHere(logoutOperation, onComplete)).catch(error => error);
        (await post('logout/settle', localLogoutFields)).flush({state: 'account_confirmed', retirement_required: false});
        await expect(confirmed).resolves.toBeUndefined();
        expect(await duplicate).toMatchObject({kind: 'scope-changed'});
        expect(onComplete).toHaveBeenCalledOnce();
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}')).toEqual({scopeId: scope, binding: null, pending: null, retiring: [nextCookie]});
        expect(adapter.logoutSessionEnded()).toBe(false);
    });

    it('ignores a local logout response and a queued action when the original operation is replaced', async () => {
        storePendingLogout();
        const onComplete = vi.fn();
        const result = firstValueFrom(adapter.finishLogoutHere(logoutOperation, onComplete)).catch(error => error);
        const request = await post('logout/settle', localLogoutFields);
        const queued = firstValueFrom(adapter.finishLogoutHere(logoutOperation, onComplete)).catch(error => error);
        const replacement = {scopeId: scope, binding: {...binding, cookieName: nextCookie},
            pending: {...pendingLogout, requestId: subject}, retiring: []};
        localStorage.setItem(sessionKey, JSON.stringify(replacement));
        request.flush(localLogoutResponse);
        expect(await result).toMatchObject({kind: 'scope-changed'});
        expect(await queued).toMatchObject({kind: 'scope-changed'});
        expect(onComplete).not.toHaveBeenCalled();
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}')).toEqual(replacement);
    });

    const idleAfterLocalLogout = {scopeId: scope, binding: null, pending: null, retiring: [nextCookie], logoutSessionEnded: true};

    it.each(['reservation failure', 'wrong password'])('preserves the local logout warning after a %s', async fault => {
        localStorage.setItem(sessionKey, JSON.stringify(idleAfterLocalLogout));
        const result = firstValueFrom(adapter.login(login)).catch(error => error);
        const reservation = await post('cookies/reserve', {...selectors, purpose: 'password'});
        expect(adapter.logoutSessionEnded()).toBe(true);
        if (fault === 'reservation failure') {
            reservation.flush({error: 'browser cookie ledger unavailable'}, {status: 503, statusText: 'Unavailable'});
        } else {
            reservation.flush({deadline}, {status: 201, statusText: 'Created'});
            const request = await post('login', {...selectors, email: login.email, password: login.password, device_id: login.deviceId});
            request.flush({error: 'invalid credentials'}, {status: 401, statusText: 'Unauthorized'});
        }
        expect(await result).toMatchObject({status: fault === 'reservation failure' ? 503 : 401});
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}')).toEqual(idleAfterLocalLogout);
        reloadAdapter();
        expect(adapter.logoutSessionEnded()).toBe(true);
    });

    it('shows the local logout warning after remount while a cancelled invitation reservation is pending', async () => {
        localStorage.setItem(sessionKey, JSON.stringify(idleAfterLocalLogout));
        const cancelled = adapter.registerInvitation({...login, displayName: 'Example', invitationCode: 'test-invite'}).subscribe();
        const reservation = await post('cookies/reserve', {...selectors, purpose: 'invitation'});
        cancelled.unsubscribe();

        const signIn = TestBed.createComponent(WaitingForLogout);
        await signIn.whenStable();
        expect(signIn.nativeElement.textContent).toBe('session_ended');

        reservation.flush({deadline}, {status: 201, statusText: 'Created'});
        await vi.waitFor(() => expect(localStorage.getItem(sessionKey)).toBe(JSON.stringify(idleAfterLocalLogout)));
        await signIn.whenStable();
        expect(signIn.nativeElement.textContent).toBe('session_ended');
        http.expectNone(root + 'register/invitation');
    });

    it('clears the local logout warning after the new sign-in proof is observed', async () => {
        localStorage.setItem(sessionKey, JSON.stringify(idleAfterLocalLogout));
        const result = firstValueFrom(adapter.login(login));
        await reserve('password');
        const request = await post('login', {...selectors, email: login.email, password: login.password, device_id: login.deviceId});
        request.flush(response());
        const observe = await post('cookies/observe', {scope_id: scope, cookie_name: cookieName});
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').logoutSessionEnded).toBe(true);
        observe.flush({newly_observed: true});
        await expect(result).resolves.toMatchObject({binding});
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}')).toEqual({scopeId: scope, binding, pending: null, retiring: [nextCookie]});
        expect(adapter.logoutSessionEnded()).toBe(false);
    });

    it('recovers copied cookies without local retirement history before sending credentials once', async () => {
        const result = firstValueFrom(adapter.login(login));
        await confirmScope();
        for (let step = 0; step < 4; step++) {
            (await post('cookies/reserve', {...selectors, purpose: 'password'})).flush(
                {reason: 'browser_cookie_capacity', recovery_available: true}, {status: 431, statusText: 'Capacity'});
            http.expectNone(root + 'login');
            (await post('cookies/retire/recover', {scope_id: scope})).flush(null, {status: 204, statusText: 'No Content'});
        }
        await reserve('password');
        (await post('login', {...selectors, email: login.email, password: login.password, device_id: login.deviceId})).flush(response());
        (await post('cookies/observe', {scope_id: scope, cookie_name: cookieName})).flush({newly_observed: true});
        await expect(result).resolves.toMatchObject({binding});
    });

    it('bounds copied-cookie recovery even when the browser ignores cookie updates', async () => {
        const result = firstValueFrom(adapter.login(login)).catch(error => error);
        await confirmScope();
        for (let step = 0; step <= 4; step++) {
            (await post('cookies/reserve', {...selectors, purpose: 'password'})).flush(
                {reason: 'browser_cookie_capacity', recovery_available: true}, {status: 431, statusText: 'Capacity'});
            if (step < 4) (await post('cookies/retire/recover', {scope_id: scope})).flush(null, {status: 204, statusText: 'No Content'});
        }
        await expect(result).resolves.toMatchObject({kind: 'capacity'});
        http.expectNone(root + 'login');
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').pending).toBeNull();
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
        await retireFresh(cookieName);
        await expect(recover).resolves.toMatchObject({state: 'recovered', session: {binding: {...binding, cookieName: nextCookie}}});
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').retiring).toEqual([]);
    });

    it('rechecks unavailable password attempts and deselects rather than restoring an older binding', async () => {
        const intent = {scopeId: scope, binding, retiring: [nextCookie],
            pending: {requestId, browserId, generation, purpose: 'password', phase: 'dispatched'}};
        localStorage.setItem(sessionKey, JSON.stringify(intent));
        for (const state of ['pending', 'committed_unconfirmed', 'committed_present', 'unavailable']) {
            const check = firstValueFrom(adapter.recoverSession());
            (await post('cookies/request/status', {...selectors, purpose: 'password'})).flush({state: 'unavailable'});
            await check;
            const restart = firstValueFrom(adapter.restartPassword());
            (await post('cookies/request/status', {...selectors, purpose: 'password'}))
                .flush(state === 'committed_present' ? {state, cookie_name: cookieName} : {state});
            await expect(restart).resolves.toBe(state === 'unavailable');
            expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}')).toEqual(
                state === 'unavailable' ? {...intent, binding: null, pending: null} : intent);
            expect(adapter.selectedBinding()).toBeNull();
        }
    });

    it('does not restart a replacement password attempt', async () => {
        const pending = {requestId, browserId, generation, purpose: 'password', phase: 'dispatched'};
        const intent = {scopeId: scope, binding: null, pending, retiring: []};
        localStorage.setItem(sessionKey, JSON.stringify(intent));
        const check = firstValueFrom(adapter.recoverSession());
        (await post('cookies/request/status', {...selectors, purpose: 'password'})).flush({state: 'unavailable'});
        await check;
        const restart = firstValueFrom(adapter.restartPassword()).catch(error => error);
        const replacement = JSON.stringify({...intent, pending: {...pending, requestId: generation}});
        localStorage.setItem(sessionKey, replacement);
        expect(await restart).toMatchObject({kind: 'scope-changed'});
        expect(localStorage.getItem(sessionKey)).toBe(replacement);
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

    it.each(['rejected', 'unavailable'])('clears the older account selection after the recovered sign-in rotation is %s', async outcome => {
        const pending = {requestId: subject, browserId: generation, generation: requestId, purpose: 'password', phase: 'dispatched'};
        localStorage.setItem(sessionKey, JSON.stringify({scopeId: scope, binding, pending, retiring: []}));
        const otherHead = {scope_id: scope, request_id: pending.requestId, browser_id: pending.browserId, generation: pending.generation};
        vi.mocked(crypto.randomUUID).mockReset().mockReturnValueOnce(browserId);
        const recovery = firstValueFrom(adapter.recoverSession()).catch(error => error);
        (await post('cookies/request/status', {...otherHead, purpose: 'password'})).flush({state: 'committed_present', cookie_name: nextCookie});
        (await post('cookies/observe', {scope_id: scope, cookie_name: nextCookie})).flush({newly_observed: true});
        const recoveryFields = {...otherHead, request_id: browserId};
        const refreshFields = {...recoveryFields, cookie_name: nextCookie};
        await reserve('rotation', refreshFields);
        const refresh = await post('refresh', refreshFields);
        if (outcome === 'rejected') {
            refresh.flush({error: 'invalid credentials'}, {status: 401, statusText: 'Unauthorized'});
            expect(await recovery).toMatchObject({status: 401});
        } else {
            refresh.error(new ProgressEvent('error'));
            expect(await recovery).toMatchObject({status: 0});
            const check = firstValueFrom(adapter.recoverSession());
            (await post('cookies/request/status', {...recoveryFields, purpose: 'rotation'})).flush({state: 'unavailable'});
            await expect(check).resolves.toEqual({state: 'unavailable'});
        }

        reloadAdapter();
        expect(adapter.pendingPurpose()).toBeNull();
        expect(adapter.selectedBinding()).toBeNull();
        expect(JSON.parse(localStorage.getItem(sessionKey) ?? '{}').retiring).toEqual([nextCookie]);
    });

    it('sends only stored nonsecret selectors for OTP fence and restart, and retains them on a failed barrier', async () => {
        const challengeId = 'M'.repeat(42) + 'A';
        localStorage.setItem(sessionKey, JSON.stringify({
            scopeId: scope, binding: null, retiring: [], logoutSessionEnded: true,
            pending: {requestId, browserId, generation, purpose: 'otp', phase: 'dispatched', challengeId, deviceId: login.deviceId},
        }));
        const fields = {scope_id: scope, challenge_id: challengeId, device_id: login.deviceId};
        const restart = firstValueFrom(adapter.recoverOtp('restart')).catch(error => error);
        (await post('login/code/restart', fields)).flush({reason: 'challenge_not_expired'}, {status: 409, statusText: 'Conflict'});
        expect(await restart).toMatchObject({status: 409});
        expect(adapter.pendingPurpose()).toBe('otp');
        reloadAdapter();
        expect(adapter.pendingPurpose()).toBe('otp');
        expect(adapter.logoutSessionEnded()).toBe(true);
        const fence = firstValueFrom(adapter.recoverOtp('fence'));
        (await post('login/code/fence', fields)).flush(null, {status: 204, statusText: 'No Content'});
        await expect(fence).resolves.toBeUndefined();
        expect(adapter.pendingPurpose()).toBeNull();
        expect(adapter.selectedBinding()).toBeNull();
        expect(adapter.logoutSessionEnded()).toBe(true);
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
