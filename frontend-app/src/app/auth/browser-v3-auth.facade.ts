import {HttpErrorResponse} from '@angular/common/http';
import {Injectable, InjectionToken, OnDestroy, inject} from '@angular/core';
import {BehaviorSubject, Observable, Subject, catchError, defer, filter, finalize, map, merge, of, pairwise, shareReplay, switchMap} from 'rxjs';
import {AuthCookieLockUnavailableError} from './auth-cookie-lock.service';
import {BrowserV3Readiness} from './browser-cookie-ledger.service';
import {BrowserCookieLedgerError} from './browser-cookie-ledger.model';
import {BrowserV3Binding, BrowserV3Invitation, BrowserV3Login, BrowserV3OtpChallenge, BrowserV3PendingRegistration, BrowserV3Session, BrowserV3Setup, sameV3Binding} from './browser-v3-session.mapper';
import {BrowserV3SessionService} from './browser-v3-session.service';
import {HostService} from './host.service';
import type {Token} from './token';

declare const ZWEI_V3_AUTH: boolean | undefined;

/** Build-time rollout choice, not a query param, stored preference, or fallback. */
export const BROWSER_V3_SELECTED = new InjectionToken<boolean>('Browser auth v3 selected', {
    providedIn: 'root',
    factory: () => typeof ZWEI_V3_AUTH !== 'undefined' && ZWEI_V3_AUTH === true,
});

export class BrowserAuthMaintenanceError extends Error {
    override name = 'BrowserAuthMaintenanceError';
    constructor() { super('Sign-in is temporarily unavailable during maintenance. Try again shortly.'); }
}

@Injectable({providedIn: 'root'})
export class BrowserV3AuthFacade implements OnDestroy {
    private readonly adapter = inject(BrowserV3SessionService);
    private readonly host = inject(HostService);
    readonly selected = inject(BROWSER_V3_SELECTED);
    readonly token = new BehaviorSubject<Token | null>(null);
    private readonly accepted = new Subject<void>();
    readonly sessionChanges = merge(this.accepted, this.token.pipe(pairwise(), filter(([before, after]) => !!before && !after), map(() => undefined)));
    private capabilities?: BrowserV3Readiness;
    private capabilityCheck?: Observable<BrowserV3Readiness>;
    private otpEnabled = false;
    private restoring?: Observable<Token | null>;
    private ownedBinding?: BrowserV3Binding;
    private mustSignIn = false;
    private challenge?: BrowserV3OtpChallenge;
    private revision = 0;
    restoreFailure: 'lock-unavailable' | 'temporarily-unavailable' | null = null;
    private readonly storageChanged = (event: StorageEvent): void => {
        if (!this.ownedBinding) return;
        if (event.key === null || event.key.startsWith('zwei.auth.v3.bootstrap:')) this.clear();
        else if (event.key.startsWith('zwei.auth.v3.session:')) this.sessionIsCurrent();
    };

    constructor() {
        if (this.selected && typeof window !== 'undefined') window.addEventListener('storage', this.storageChanged);
    }

    ngOnDestroy(): void {
        if (this.selected && typeof window !== 'undefined') window.removeEventListener('storage', this.storageChanged);
    }

    get maintenance(): boolean {
        return this.capabilities?.ready === false;
    }

    get pendingPurpose() {
        return this.adapter.pendingPurpose();
    }

    get capacityRecoveryAvailable(): boolean {
        try { return !!this.adapter.capacityRecoveryCandidates()?.cookieNames.length; }
        catch { return false; }
    }

    recoverCapacity(): Observable<void> {
        return this.whenReady(() => {
            const candidates = this.adapter.capacityRecoveryCandidates();
            const name = candidates?.cookieNames[0];
            if (!candidates || !name) throw new BrowserCookieLedgerError('invalid-request');
            return this.adapter.recoverCapacity(candidates.scopeId, name);
        });
    }

    check(force = false): Observable<BrowserV3Readiness> {
        return defer(() => {
            if (this.capabilityCheck) return this.capabilityCheck;
            if (!force && this.capabilities) return of(this.capabilities);
            this.capabilityCheck = this.adapter.capabilities().pipe(
                map(value => this.capabilities = value),
                finalize(() => this.capabilityCheck = undefined),
                shareReplay({bufferSize: 1, refCount: false}),
            );
            return this.capabilityCheck;
        });
    }

    availableCode(force = false): Observable<boolean> {
        return this.check(force).pipe(switchMap(state => !state.ready || this.host.isAdminHost() ? of(false) : this.adapter.otpAvailability()),
            map(enabled => this.otpEnabled = enabled));
    }

    sessionIsCurrent(): boolean {
        if (!this.token.value || !this.ownedBinding) return false;
        const selected = this.adapter.selectedBinding();
        if (selected === null && this.restoring) return false;
        if (!sameV3Binding(selected, this.ownedBinding)) {
            this.clear();
            return false;
        }
        return true;
    }

    login(command: BrowserV3Login): Observable<Token> {
        return this.start(() => this.adapter.login(command));
    }

    invitation(command: BrowserV3Invitation): Observable<Token> {
        return this.start(() => this.adapter.registerInvitation(command));
    }

    registerPending(command: BrowserV3PendingRegistration): Observable<{status: 'pending'}> {
        return this.whenReady(() => this.adapter.registerPending(command));
    }

    setup(command: BrowserV3Setup): Observable<Token> {
        return this.start(() => this.adapter.completeSetup(command));
    }

    requestCode(email: string, deviceId: string): Observable<string> {
        return this.whenReady(() => this.adapter.requestCode({email, deviceId}), true).pipe(map(challenge => {
            this.challenge = challenge;
            return challenge.challengeId;
        }));
    }

    verifyCode(challengeId: string, code: string, deviceId: string): Observable<Token> {
        return this.start(() => {
            const challenge = this.challenge;
            if (!challenge || challenge.challengeId !== challengeId || challenge.deviceId !== deviceId) throw new BrowserCookieLedgerError('scope-changed');
            return this.adapter.verifyCode({...challenge, code});
        }, true);
    }

    forgetChallenge(): void {
        this.challenge = undefined;
    }

    recoverOtp(): Observable<'fenced' | 'restart-safe'> {
        return this.whenReady(() => this.adapter.recoverOtp('fence').pipe(
            map(() => 'fenced' as const),
            catchError(error => {
                if (!(error instanceof HttpErrorResponse) || error.status !== 401) throw error;
                return this.adapter.recoverOtp('restart').pipe(map(() => 'restart-safe' as const));
            }),
        ));
    }

    recoverSession(): Observable<Token | null> {
        return defer(() => {
            const revision = this.revision;
            return this.whenReady(() => this.adapter.recoverSession()).pipe(map(result => {
                if (result.state !== 'recovered') return null;
                if (revision !== this.revision) throw new BrowserCookieLedgerError('scope-changed');
                return this.publish(result.session, true);
            }));
        });
    }

    restore(): Observable<Token | null> {
        return defer(() => {
            if (this.restoring) return this.restoring;
            this.restoring = this.check().pipe(switchMap(state => {
                if (!state.ready || this.mustSignIn) return of(null);
                const token = this.token.value;
                if (token && !this.sessionIsCurrent()) return of(null);
                if (token && token.expires_in > Date.now()) return of(token);
                const binding = this.adapter.selectedBinding();
                if (!binding) return of(null);
                const revision = this.revision;
                return this.adapter.refresh(binding).pipe(map(session => {
                    if (revision !== this.revision) return null;
                    return this.publish(session, false);
                }));
            }), catchError(error => {
                this.restoreFailure = error instanceof AuthCookieLockUnavailableError ? 'lock-unavailable' : 'temporarily-unavailable';
                this.clear(false);
                return of(null);
            }), finalize(() => this.restoring = undefined), shareReplay({bufferSize: 1, refCount: false}));
            return this.restoring;
        });
    }

    logout(revoke: boolean): Observable<void> {
        return defer(() => {
            const binding = this.ownedBinding;
            this.clear();
            if (!revoke) return of(undefined);
            if (!binding) throw new BrowserCookieLedgerError('scope-changed');
            return this.whenReady(() => this.adapter.logoutAccount(binding));
        });
    }

    retryLogout(): Observable<void> {
        return this.whenReady(() => this.adapter.confirmAccountLogout());
    }

    private start(action: () => Observable<BrowserV3Session>, otp = false): Observable<Token> {
        return defer(() => {
            this.clear();
            const revision = this.revision;
            return this.whenReady(action, otp).pipe(map(session => {
                if (revision !== this.revision) throw new BrowserCookieLedgerError('scope-changed');
                return this.publish(session, true);
            }));
        });
    }

    private clear(requireSignIn = true): void {
        this.revision++;
        if (requireSignIn) this.mustSignIn = true;
        this.ownedBinding = undefined;
        this.token.next(null);
    }

    private publish(session: BrowserV3Session, explicit: boolean): Token {
        if (!sameV3Binding(this.adapter.selectedBinding(), session.binding)) throw new BrowserCookieLedgerError('scope-changed');
        this.mustSignIn = false;
        this.restoreFailure = null;
        this.ownedBinding = session.binding;
        const token = {...session.token, expires_in: Date.now() + session.token.expires_in * 1000};
        if (explicit) this.accepted.next();
        this.token.next(token);
        return token;
    }

    private whenReady<T>(action: () => Observable<T>, otp = false): Observable<T> {
        return this.check(this.maintenance).pipe(switchMap(state => {
            if (!state.ready || (otp && (!this.otpEnabled || this.host.isAdminHost()))) throw new BrowserAuthMaintenanceError();
            return action();
        }));
    }
}
