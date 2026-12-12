import {provideHttpClient, withInterceptors} from '@angular/common/http';
import {HttpTestingController, provideHttpClientTesting} from '@angular/common/http/testing';
import {TestBed} from '@angular/core/testing';
import {firstValueFrom} from 'rxjs';
import {AuthCookieLockService} from './auth-cookie-lock.service';
import {SKIP_AUTH_INTERCEPTOR} from './auth-interceptor.service';
import {BrowserCookieLedgerService} from './browser-cookie-ledger.service';
import {HostService} from './host.service';

describe('BrowserCookieLedgerService (staged v3)', () => {
    const root = 'https://auth.localhost/api/auth/v3/cookies/';
    const storageKey = 'zwei.auth.v3.bootstrap:https://auth.localhost';
    const recoveredScopeKey = `${storageKey}:recovered`;
    const bootstrapId = 'b0b48395-ca89-453d-9f4f-2cbc7e7b5118';
    // Independent fixture: first 16 bytes of SHA-256(domain || UUID bytes).
    const scopeId = 'eec7c083-9306-9a42-81c2-92f409463077';
    const otherScope = '95e5cd5b-3543-ee9b-99d5-5a64844624bb';
    const cookieName = '__Host-zwei_v3_refresh_0123456789abcdef0123456789abcdef';
    const deadline = '2026-12-06T08:30:00.123456Z';
    let adapter: BrowserCookieLedgerService;
    let http: HttpTestingController;

    beforeEach(() => {
        localStorage.removeItem(storageKey);
        localStorage.removeItem(recoveredScopeKey);
        vi.spyOn(crypto, 'randomUUID').mockReturnValue(bootstrapId);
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
                AuthCookieLockService,
                {provide: HostService, useValue: {browserCookieLedgerEndpoint: () => root}},
            ],
        });
        adapter = TestBed.inject(BrowserCookieLedgerService);
        http = TestBed.inject(HttpTestingController);
    });

    afterEach(() => {
        http.verify();
        localStorage.removeItem(storageKey);
        localStorage.removeItem(recoveredScopeKey);
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    async function request(path: string, body: object) {
        const result = await vi.waitFor(() => http.expectOne(root + path));
        expect(result.request.method).toBe('POST');
        expect(result.request.body).toEqual(body);
        expect(result.request.detectContentTypeHeader()).toBe('application/json');
        expect(result.request.withCredentials).toBe(true);
        expect(result.request.headers.has('Authorization')).toBe(false);
        return result;
    }

    it('records an attempt before dispatch and shares it with a queued tab after a lost response', async () => {
        const first = firstValueFrom(adapter.selectScope()).catch(error => error);
        const second = firstValueFrom(adapter.selectScope());
        const sent = await request('bootstrap', {bootstrap_id: bootstrapId});
        expect(localStorage.getItem(storageKey)).toBe(bootstrapId);
        http.expectNone(root + 'confirm');
        sent.error(new ProgressEvent('error'));
        expect(await first).toEqual(expect.objectContaining({status: 0}));
        (await request('confirm', {scope_id: scopeId})).flush(null, {status: 401, statusText: 'Unauthorized'});
        (await request('bootstrap', {bootstrap_id: bootstrapId})).flush({scope_id: scopeId});
        (await request('confirm', {scope_id: scopeId})).flush(null, {status: 204, statusText: 'No Content'});
        expect(await second).toBe(scopeId);
        expect(crypto.randomUUID).toHaveBeenCalledTimes(1);
        expect(localStorage.getItem(storageKey)).toBe(bootstrapId);
    });

    it('recovers a lost confirm response by echoing exactly the same scope', async () => {
        const first = firstValueFrom(adapter.selectScope()).catch(error => error);
        (await request('bootstrap', {bootstrap_id: bootstrapId})).flush({scope_id: scopeId});
        (await request('confirm', {scope_id: scopeId})).error(new ProgressEvent('error'));
        expect(await first).toEqual(expect.objectContaining({status: 0}));
        const second = firstValueFrom(adapter.selectScope());
        (await request('confirm', {scope_id: scopeId})).flush(null, {status: 204, statusText: 'No Content'});
        expect(await second).toBe(scopeId);
        expect(crypto.randomUUID).toHaveBeenCalledTimes(1);
    });

    it('does not continue a cancelled request and leaves its attempt available for recovery', async () => {
        const selected = vi.fn();
        const subscription = adapter.selectScope().subscribe(selected);
        const sent = await request('bootstrap', {bootstrap_id: bootstrapId});
        subscription.unsubscribe();
        expect(sent.cancelled).toBe(true);
        expect(selected).not.toHaveBeenCalled();
        expect(localStorage.getItem(storageKey)).toBe(bootstrapId);
        const next = firstValueFrom(adapter.selectScope());
        (await request('confirm', {scope_id: scopeId})).flush(null, {status: 204, statusText: 'No Content'});
        await expect(next).resolves.toBe(scopeId);
        expect(crypto.randomUUID).toHaveBeenCalledTimes(1);
    });

    it('does not adopt a mismatched bootstrap selector or a response after the durable attempt changes', async () => {
        const first = firstValueFrom(adapter.selectScope()).catch(error => error);
        (await request('bootstrap', {bootstrap_id: bootstrapId})).flush({scope_id: otherScope});
        expect(await first).toEqual(expect.objectContaining({kind: 'invalid-response'}));
        const second = firstValueFrom(adapter.selectScope()).catch(error => error);
        const confirming = await request('confirm', {scope_id: scopeId});
        localStorage.removeItem(storageKey);
        confirming.flush(null, {status: 204, statusText: 'No Content'});
        expect(await second).toEqual(expect.objectContaining({kind: 'scope-changed'}));
    });

    it('recovers and persists one server-selected confirmed scope when local state is absent', async () => {
        const selected = firstValueFrom(adapter.selectScope());
        (await request('bootstrap', {bootstrap_id: bootstrapId})).flush({scope_id: otherScope, recovered: true});
        expect(localStorage.getItem(recoveredScopeKey)).toBeNull();
        (await request('confirm', {scope_id: otherScope})).flush(null, {status: 204, statusText: 'No Content'});
        await expect(selected).resolves.toBe(otherScope);
        expect(localStorage.getItem(recoveredScopeKey)).toBe(otherScope);

        const next = firstValueFrom(adapter.selectScope());
        (await request('confirm', {scope_id: otherScope})).flush(null, {status: 204, statusText: 'No Content'});
        await expect(next).resolves.toBe(otherScope);
        http.expectNone(root + 'bootstrap');
        expect(crypto.randomUUID).toHaveBeenCalledTimes(1);
    });

    it('only clears the matching attempt after an explicit bootstrap expiry, without automatic reprovisioning', async () => {
        localStorage.setItem(storageKey, bootstrapId);
        const first = firstValueFrom(adapter.selectScope()).catch(error => error);
        (await request('confirm', {scope_id: scopeId})).flush(null, {status: 401, statusText: 'Unauthorized'});
        (await request('bootstrap', {bootstrap_id: bootstrapId})).flush({reason: 'scope_proof_required'}, {status: 409, statusText: 'Conflict'});
        expect(await first).toEqual(expect.objectContaining({kind: 'scope-proof-required'}));
        expect(localStorage.getItem(storageKey)).toBe(bootstrapId);
        const second = firstValueFrom(adapter.selectScope()).catch(error => error);
        (await request('confirm', {scope_id: scopeId})).flush(null, {status: 401, statusText: 'Unauthorized'});
        (await request('bootstrap', {bootstrap_id: bootstrapId})).flush({reason: 'scope_bootstrap_expired'}, {status: 409, statusText: 'Conflict'});
        expect(await second).toEqual(expect.objectContaining({kind: 'scope-bootstrap-expired'}));
        expect(localStorage.getItem(storageKey)).toBeNull();
        expect(crypto.randomUUID).not.toHaveBeenCalled();
    });

    it('fails closed without durable storage or a Web Lock', async () => {
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage blocked'); });
        await expect(firstValueFrom(adapter.selectScope())).rejects.toMatchObject({kind: 'storage-unavailable'});
        vi.stubGlobal('navigator', {});
        await expect(firstValueFrom(adapter.selectScope())).rejects.toMatchObject({name: 'AuthCookieLockUnavailableError'});
    });

    it('reports the server counts without treating pending or deletion sends as refunded capacity', async () => {
        localStorage.setItem(storageKey, bootstrapId);
        const status = firstValueFrom(adapter.status(scopeId));
        (await request('status', {scope_id: scopeId})).flush({pending: 2, unseen: 1, observed: 3, deleting: 1});
        expect(await status).toEqual({pending: 2, unseen: 1, observed: 3, deleting: 1});
        const reservation = {purpose: 'password' as const, browserId: scopeId, generation: bootstrapId, requestId: otherScope};
        const reserve = firstValueFrom(adapter.reserve(scopeId, reservation)).catch(error => error);
        const sent = await request('reserve', {
            scope_id: scopeId, purpose: 'password', browser_id: scopeId, generation: bootstrapId, request_id: otherScope,
        });
        sent.flush({reason: 'browser_cookie_capacity'}, {status: 431, statusText: 'Request Header Fields Too Large'});
        expect(await reserve).toEqual(expect.objectContaining({kind: 'capacity'}));
        const retire = firstValueFrom(adapter.retire(scopeId, cookieName));
        (await request('retire', {scope_id: scopeId, cookie_name: cookieName})).flush({deadline});
        expect(await retire).toEqual({deadline});
        const confirm = firstValueFrom(adapter.confirmRetirement(scopeId, cookieName)).catch(error => error);
        (await request('retire/confirm', {scope_id: scopeId, cookie_name: cookieName})).flush({}, {status: 409, statusText: 'Conflict'});
        expect(await confirm).toEqual(expect.objectContaining({status: 409}));
        const statusAfter = firstValueFrom(adapter.status(scopeId));
        (await request('status', {scope_id: scopeId})).flush({pending: 2, unseen: 1, observed: 2, deleting: 2});
        expect(await statusAfter).toEqual({pending: 2, unseen: 1, observed: 2, deleting: 2});
    });

    it('uses only explicit proof names and maps successful observe, rotate reservation and retire confirmation', async () => {
        localStorage.setItem(storageKey, bootstrapId);
        await expect(firstValueFrom(adapter.status(otherScope))).rejects.toMatchObject({kind: 'scope-changed'});
        await expect(firstValueFrom(adapter.observe(scopeId, 'zwei_refresh_legacy'))).rejects.toMatchObject({kind: 'invalid-request'});
        const observe = firstValueFrom(adapter.observe(scopeId, cookieName));
        (await request('observe', {scope_id: scopeId, cookie_name: cookieName})).flush({newly_observed: false});
        expect(await observe).toEqual({newlyObserved: false});
        const reserve = firstValueFrom(adapter.reserve(scopeId, {
            purpose: 'rotation', browserId: scopeId, generation: bootstrapId, requestId: otherScope, cookieName,
        }));
        (await request('reserve', {
            scope_id: scopeId, request_id: otherScope, purpose: 'rotation', browser_id: scopeId, generation: bootstrapId, cookie_name: cookieName,
        })).flush({deadline}, {status: 201, statusText: 'Created'});
        expect(await reserve).toEqual({deadline});
        const confirm = firstValueFrom(adapter.confirmRetirement(scopeId, cookieName));
        (await request('retire/confirm', {scope_id: scopeId, cookie_name: cookieName})).flush(null, {status: 204, statusText: 'No Content'});
        await expect(confirm).resolves.toBeUndefined();
    });

    it('rejects malformed or wrong-status replies instead of reporting a definitive outcome', async () => {
        localStorage.setItem(storageKey, bootstrapId);
        const status = firstValueFrom(adapter.status(scopeId)).catch(error => error);
        (await request('status', {scope_id: scopeId})).flush({pending: -1, unseen: 0, observed: 0, deleting: 0});
        expect(await status).toEqual(expect.objectContaining({kind: 'invalid-response'}));
        const confirm = firstValueFrom(adapter.confirmRetirement(scopeId, cookieName)).catch(error => error);
        (await request('retire/confirm', {scope_id: scopeId, cookie_name: cookieName})).flush(null, {status: 200, statusText: 'OK'});
        expect(await confirm).toEqual(expect.objectContaining({kind: 'invalid-response'}));
    });

    it('discards only the explicitly selected competing scope and keeps the durable attempt', async () => {
        localStorage.setItem(storageKey, bootstrapId);
        await expect(firstValueFrom(adapter.discardDormantScope(scopeId, scopeId))).rejects.toMatchObject({kind: 'invalid-request'});
        const discard = firstValueFrom(adapter.discardDormantScope(scopeId, otherScope));
        (await request('scope/conflict', {scope_id: scopeId, discard_scope_id: otherScope})).flush(null, {status: 204, statusText: 'No Content'});
        await expect(discard).resolves.toBeUndefined();
        expect(localStorage.getItem(storageKey)).toBe(bootstrapId);
    });

    it('does not send a scoped request if a caller retains it after the lock is released', async () => {
        localStorage.setItem(storageKey, bootstrapId);
        const scope = await firstValueFrom(adapter.runLocked(select => select(scopeId)));
        await expect(firstValueFrom(scope.observe(cookieName))).rejects.toMatchObject({kind: 'scope-changed'});
    });
});
