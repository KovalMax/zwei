import {Component, inject} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {HttpErrorResponse} from '@angular/common/http';
import {firstValueFrom, Observable, of, Subject, throwError} from 'rxjs';
import {BrowserV3AuthFacade} from './browser-v3-auth.facade';
import {BrowserV3Binding, sameV3Session} from './browser-v3-session.mapper';
import {BrowserV3Recovery, BrowserV3SessionService} from './browser-v3-session.service';
import {HostService} from './host.service';

@Component({template: `{{ facade.pendingPurpose ?? 'idle' }}`})
class WaitingPage {
    readonly facade = inject(BrowserV3AuthFacade);
}

describe('BrowserV3AuthFacade (selected cutover client)', () => {
    const binding = {scopeId: 'scope', browserId: 'browser', generation: 'generation', subject: 'subject', cookieName: 'proof'};
    const next = {...binding, cookieName: 'next-proof'};
    const token = {access_token: 'memory-only', token_type: 'Bearer', expires_in: 300};
    const credentials = {email: 'e@example.test', password: 'a-password', deviceId: 'browser-test'};
    const host = {browserCookieLedgerEndpoint: () => 'https://auth.localhost/api/auth/v3/cookies/', isAdminHost: () => false};
    const sessionKey = 'zwei.auth.v3.session:' + new URL(host.browserCookieLedgerEndpoint()).origin;
    let adapter: ReturnType<typeof fakeAdapter>;
    let facade: BrowserV3AuthFacade;

    function fakeAdapter() {
        const selectedBinding = vi.fn(() => binding);
        return {
            sessionStorageKey: sessionKey,
            capabilities: vi.fn(() => of({ready: false})),
            otpAvailability: vi.fn(() => of(false)),
            selectedBinding,
            isSelectedSession: (owned: BrowserV3Binding) => sameV3Session(selectedBinding(), owned),
            pendingPurpose: vi.fn((): 'logout' | 'password' | 'otp' | null => null),
            login: vi.fn(() => of({binding, token})),
            refresh: vi.fn(() => of({binding: next, token})),
            recoverSession: vi.fn(() => of<BrowserV3Recovery>({state: 'pending'})),
            logoutAccount: vi.fn((_binding: BrowserV3Binding, _onIntentChange?: () => void): Observable<void> => of(undefined)),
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
            {provide: BrowserV3SessionService, useValue: adapter},
            {provide: HostService, useValue: host},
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

    it('renews before the server expiry boundary on consecutive short sessions', async () => {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(100_900);
        const short = {...token, expires_in: 30};
        adapter.capabilities.mockReturnValue(of({ready: true}));
        adapter.login.mockReturnValue(of({binding, token: short}));
        adapter.refresh.mockReturnValue(of({binding, token: short}));
        try {
            const initial = await firstValueFrom(facade.login(credentials));
            clock.mockReturnValue(120_000);
            expect(await firstValueFrom(facade.restore())).toBe(initial);
            expect(adapter.refresh).not.toHaveBeenCalled();
            for (const boundary of [130_000, 159_500]) {
                clock.mockReturnValue(boundary);
                await expect(firstValueFrom(facade.restore())).resolves.not.toBeNull();
            }
            expect(adapter.refresh).toHaveBeenCalledTimes(2);
        } finally {
            clock.mockRestore();
        }
    });

    it('keeps the session when another tab rotates its proof and renews using the new proof', async () => {
        let now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
        try {
            adapter.capabilities.mockReturnValue(of({ready: true}));
            const initial = await firstValueFrom(facade.login(credentials));
            const changes = vi.fn();
            const subscription = facade.sessionChanges.subscribe(changes);
            adapter.selectedBinding.mockReturnValue(next);
            window.dispatchEvent(new StorageEvent('storage', {key: sessionKey}));
            expect(facade.token.value).toBe(initial);

            now = initial.expires_in;
            await expect(firstValueFrom(facade.restore())).resolves.toMatchObject({access_token: token.access_token});
            expect(adapter.refresh).toHaveBeenCalledExactlyOnceWith(next);
            expect(changes).not.toHaveBeenCalled();

            adapter.selectedBinding.mockReturnValue({...next, generation: 'replacement'});
            window.dispatchEvent(new StorageEvent('storage', {key: sessionKey}));
            expect(facade.token.value).toBeNull();
            subscription.unsubscribe();
        } finally {
            clock.mockRestore();
        }
    });

    it('keeps the active session after a temporary renewal outage and can retry', async () => {
        adapter.capabilities.mockReturnValue(of({ready: true}));
        const initial = await firstValueFrom(facade.login(credentials));
        const clock = vi.spyOn(Date, 'now').mockReturnValue(initial.expires_in);
        try {
            adapter.refresh.mockReturnValueOnce(throwError(() => new HttpErrorResponse({status: 503})));
            await expect(firstValueFrom(facade.restore())).resolves.toBeNull();
            expect(facade.token.value).toBe(initial);
            expect(facade.restoreFailure).toBe('temporarily-unavailable');

            adapter.selectedBinding.mockReturnValue(next);
            await expect(firstValueFrom(facade.restore())).resolves.toMatchObject({access_token: token.access_token});
            expect(facade.restoreFailure).toBeNull();
        } finally {
            clock.mockRestore();
        }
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
        expect(adapter.logoutAccount).toHaveBeenCalledExactlyOnceWith(next, expect.any(Function));
        expect(facade.token.value).toBeNull();
    });

    it('updates a page that already shows the sign-out as incomplete when its late answer arrives', async () => {
        adapter.capabilities.mockReturnValue(of({ready: true}));
        await firstValueFrom(facade.login(credentials));
        const answer = new Subject<void>();
        let intentChanged: () => void = () => { throw new Error('logout did not start'); };
        adapter.logoutAccount.mockImplementation((_binding, onIntentChange) => {
            if (onIntentChange) intentChanged = onIntentChange;
            return answer;
        });
        const page = TestBed.createComponent(WaitingPage);
        await page.whenStable();
        expect(page.nativeElement.textContent).toBe('idle');

        const signedOut = firstValueFrom(facade.logout(true));
        adapter.pendingPurpose.mockReturnValue('logout');
        intentChanged();
        await page.whenStable();
        expect(page.nativeElement.textContent).toBe('logout');

        adapter.pendingPurpose.mockReturnValue(null);
        intentChanged();
        answer.next();
        answer.complete();
        await signedOut;
        await page.whenStable();
        expect(page.nativeElement.textContent).toBe('idle');
    });

    it.each(['otp', 'password'] as const)('shows a sibling logout and its direct replacement by %s issuance', async purpose => {
        const changed = (key = sessionKey) => window.dispatchEvent(new StorageEvent('storage', {key}));
        const page = TestBed.createComponent(WaitingPage);
        await page.whenStable();
        expect(page.nativeElement.textContent).toBe('idle');

        adapter.pendingPurpose.mockReturnValue('logout');
        changed('zwei.auth.v3.session:https://unrelated.example.test');
        await page.whenStable();
        expect(page.nativeElement.textContent).toBe('idle');
        changed();
        await page.whenStable();
        expect(page.nativeElement.textContent).toBe('logout');

        adapter.pendingPurpose.mockReturnValue(purpose);
        changed();
        await page.whenStable();
        expect(page.nativeElement.textContent).toBe(purpose);
        expect(facade.token.value).toBeNull();

        adapter.pendingPurpose.mockReturnValue(null);
        changed();
        await page.whenStable();
        expect(page.nativeElement.textContent).toBe('idle');
    });

    it('only continues the selected session after an explicit check identifies it for renewal', async () => {
        adapter.capabilities.mockReturnValue(of({ready: true}));
        await firstValueFrom(facade.logout(false));
        adapter.recoverSession.mockReturnValueOnce(of({state: 'unavailable'}));
        await expect(firstValueFrom(facade.recoverSession())).resolves.toBeNull();
        expect(adapter.refresh).not.toHaveBeenCalled();

        adapter.recoverSession.mockReturnValueOnce(of({state: 'unavailable', resume: binding}));
        adapter.selectedBinding.mockReturnValue(next);
        await expect(firstValueFrom(facade.recoverSession())).resolves.toMatchObject({access_token: token.access_token});
        expect(adapter.refresh).toHaveBeenCalledExactlyOnceWith(binding);
    });
});
