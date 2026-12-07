import {TestBed} from '@angular/core/testing';
import {firstValueFrom, of, Subject} from 'rxjs';
import {BROWSER_V3_SELECTED, BrowserV3AuthFacade} from './browser-v3-auth.facade';
import {BrowserV3SessionService} from './browser-v3-session.service';
import {HostService} from './host.service';

describe('BrowserV3AuthFacade (selected cutover client)', () => {
    const binding = {scopeId: 'scope', browserId: 'browser', generation: 'generation', subject: 'subject', cookieName: 'proof'};
    const next = {...binding, cookieName: 'next-proof'};
    const token = {access_token: 'memory-only', token_type: 'Bearer', expires_in: 300};
    const credentials = {email: 'e@example.test', password: 'a-password', deviceId: 'browser-test'};
    let adapter: ReturnType<typeof fakeAdapter>;
    let facade: BrowserV3AuthFacade;

    function fakeAdapter() {
        return {
            capabilities: vi.fn(() => of({ready: false})),
            otpAvailability: vi.fn(() => of(false)),
            selectedBinding: vi.fn(() => binding),
            pendingPurpose: vi.fn(() => null),
            login: vi.fn(() => of({binding, token})),
            refresh: vi.fn(() => of({binding: next, token})),
            logoutAccount: vi.fn(() => of(undefined)),
            registerInvitation: vi.fn(() => of({binding, token})),
            registerPending: vi.fn(() => of({status: 'pending' as const})),
            completeSetup: vi.fn(() => of({binding, token})),
            requestCode: vi.fn(() => of({scopeId: binding.scopeId, challengeId: 'challenge', deviceId: credentials.deviceId})),
            verifyCode: vi.fn(() => of({binding, token})),
        };
    }

    beforeEach(() => {
        adapter = fakeAdapter();
        TestBed.configureTestingModule({providers: [
            {provide: BROWSER_V3_SELECTED, useValue: true},
            {provide: BrowserV3SessionService, useValue: adapter},
            {provide: HostService, useValue: {isAdminHost: () => false}},
        ]});
        facade = TestBed.inject(BrowserV3AuthFacade);
    });

    it('does not try session or OTP operations when readiness is false', async () => {
        expect(facade.selected).toBe(true);
        await expect(firstValueFrom(facade.restore())).resolves.toBeNull();
        await expect(firstValueFrom(facade.availableCode())).resolves.toBe(false);
        await expect(firstValueFrom(facade.login(credentials))).rejects.toMatchObject({name: 'BrowserAuthMaintenanceError'});
        await expect(firstValueFrom(facade.registerPending({...credentials, displayName: 'Example'}))).rejects.toMatchObject({name: 'BrowserAuthMaintenanceError'});
        expect(facade.maintenance).toBe(true);
        expect(adapter.refresh).not.toHaveBeenCalled();
        expect(adapter.login).not.toHaveBeenCalled();
        expect(adapter.registerPending).not.toHaveBeenCalled();
        expect(adapter.otpAvailability).not.toHaveBeenCalled();
    });

    it('requires explicit v3 OTP availability even when password sign-in is ready', async () => {
        adapter.capabilities.mockReturnValue(of({ready: true}));
        await expect(firstValueFrom(facade.availableCode())).resolves.toBe(false);
        await expect(firstValueFrom(facade.requestCode(credentials.email, credentials.deviceId))).rejects.toMatchObject({name: 'BrowserAuthMaintenanceError'});
        expect(adapter.requestCode).not.toHaveBeenCalled();
        adapter.otpAvailability.mockReturnValue(of(true));
        await expect(firstValueFrom(facade.availableCode())).resolves.toBe(true);
        await expect(firstValueFrom(facade.requestCode(credentials.email, credentials.deviceId))).resolves.toBe('challenge');
        await expect(firstValueFrom(facade.verifyCode('different', '12345678', credentials.deviceId))).rejects.toMatchObject({kind: 'scope-changed'});
        await firstValueFrom(facade.verifyCode('challenge', '12345678', credentials.deviceId));
        expect(adapter.verifyCode).toHaveBeenCalledWith({scopeId: binding.scopeId, challengeId: 'challenge', deviceId: credentials.deviceId, code: '12345678'});
    });

    it('shares one restore rotation, then sends only the resulting binding for account-wide logout', async () => {
        adapter.capabilities.mockReturnValue(of({ready: true}));
        const rotation = new Subject<{binding: typeof next; token: typeof token}>();
        adapter.refresh.mockReturnValue(rotation);
        const first = firstValueFrom(facade.restore());
        const second = firstValueFrom(facade.restore());
        expect(adapter.refresh).toHaveBeenCalledExactlyOnceWith(binding);
        adapter.selectedBinding.mockReturnValue(next);
        rotation.next({binding: next, token});
        rotation.complete();
        expect(await first).toEqual(await second);
        expect(facade.token.value?.access_token).toBe(token.access_token);
        await firstValueFrom(facade.logout(true));
        expect(adapter.logoutAccount).toHaveBeenCalledExactlyOnceWith(next);
        expect(facade.token.value).toBeNull();
    });
});
