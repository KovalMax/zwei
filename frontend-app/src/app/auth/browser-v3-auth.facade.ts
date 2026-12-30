import {HttpErrorResponse} from '@angular/common/http';
import {Injectable, OnDestroy, inject, signal} from '@angular/core';
import {BehaviorSubject, Observable, Subject, catchError, defer, filter, finalize, map, merge, of, pairwise, shareReplay, switchMap} from 'rxjs';
import {AuthCookieLockUnavailableError} from './auth-cookie-lock.service';
import {BrowserV3Readiness} from './browser-cookie-ledger.service';
import {BrowserCookieLedgerError} from './browser-cookie-ledger.model';
import {BrowserV3Binding, BrowserV3Invitation, BrowserV3Login, BrowserV3OtpChallenge, BrowserV3PendingRegistration, BrowserV3Session, BrowserV3Setup, sameV3Binding} from './browser-v3-session.mapper';
import {BrowserV3PendingLogout, BrowserV3SessionService} from './browser-v3-session.service';
import {HostService} from './host.service';
import type {Token} from './token';
import {ClientDiagnosticsService, diagnosticHTTPContext} from '../shared/client-diagnostics.service';

export class BrowserAuthMaintenanceError extends Error {
    override name = 'BrowserAuthMaintenanceError';
    constructor() { super('Sign-in is temporarily unavailable during maintenance. Try again shortly.'); }
}

@Injectable({providedIn: 'root'})
export class BrowserV3AuthFacade implements OnDestroy {
    private readonly adapter = inject(BrowserV3SessionService);
    private readonly host = inject(HostService);
    private readonly diagnostics = inject(ClientDiagnosticsService);
    readonly selected = true;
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
    private readonly intentRevision = signal(0);
    private readonly storageChanged = (event: StorageEvent): void => {
        const sessionChanged = event.key === this.adapter.sessionStorageKey;
        if (event.key === null || sessionChanged) this.announceIntentChange();
        if (!this.ownedBinding) return;
        if (event.key === null || event.key.startsWith('zwei.auth.v3.bootstrap:')) this.clear();
        else if (sessionChanged) this.sessionIsCurrent();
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
        this.intentRevision();
        return this.adapter.pendingPurpose();
    }

    get pendingLogoutOperation(): BrowserV3PendingLogout | null {
        this.intentRevision();
        return this.adapter.pendingLogoutOperation();
    }

    get logoutSessionEnded(): boolean {
        this.intentRevision();
        return this.adapter.logoutSessionEnded();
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
        if (!this.adapter.isSelectedSession(this.ownedBinding)) {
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

    canRetryLoginCode(challengeId: string): boolean {
        return this.challenge?.challengeId === challengeId;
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

    private restartRevision?: number;

    get canRestartPassword(): boolean {
        return this.restartRevision === this.revision && this.adapter.canRestartPassword;
    }

    restartPassword(): Observable<boolean> {
        return defer(() => {
            if (!this.canRestartPassword) throw new BrowserCookieLedgerError('scope-changed');
            const revision = this.revision;
            const restart = this.adapter.restartPassword(() => revision === this.revision);
            return this.whenReady(() => restart).pipe(map(restarted => {
                if (restarted) this.clear();
                return restarted;
            }));
        });
    }

    recoverSession(): Observable<Token | null> {
        return defer(() => {
            this.restartRevision = undefined;
            const revision = this.revision;
            return this.whenReady(() => this.adapter.recoverSession()).pipe(switchMap(result => {
                if (result.state === 'unavailable' && this.adapter.canRestartPassword) this.restartRevision = revision;
                if (result.state === 'recovered') {
                    if (revision !== this.revision) throw new BrowserCookieLedgerError('scope-changed');
                    return of(this.publish(result.session, true));
                }
                if (result.state !== 'unavailable' || !result.resume || revision !== this.revision) return of(null);
                return this.adapter.refresh(result.resume).pipe(
                    map(session => revision === this.revision ? this.publish(session, false) : null),
                    catchError(() => of(null)),
                );
            }));
        });
    }

    restore(): Observable<Token | null> {
        return defer(() => {
            if (this.restoring) return this.restoring;
            const report = this.diagnostics.beginAttempt();
            const restoreRevision = this.revision;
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
                if (restoreRevision !== this.revision) return of(null);
                report('session_restore', 'restore_failed', ...diagnosticHTTPContext(error));
                this.restoreFailure = error instanceof AuthCookieLockUnavailableError ? 'lock-unavailable' : 'temporarily-unavailable';
                const unavailable = error instanceof AuthCookieLockUnavailableError ||
                    (error instanceof HttpErrorResponse && (error.status === 0 || error.status === 429 || error.status >= 500));
                if (!unavailable) this.clear(false);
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
            return this.whenReady(() => this.adapter.logoutAccount(binding, this.announceIntentChange));
        });
    }

    retryLogout(expected: BrowserV3PendingLogout): Observable<void> {
        return this.whenReady(() => this.adapter.confirmAccountLogout(expected, this.announceIntentChange));
    }

    finishLogoutHere(expected: BrowserV3PendingLogout): Observable<void> {
        return this.whenReady(() => this.adapter.finishLogoutHere(expected, this.announceIntentChange));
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

    private readonly announceIntentChange = (): void => {
        this.intentRevision.update(count => count + 1);
    };

    private clear(requireSignIn = true): void {
        if (this.ownedBinding) this.diagnostics.resetSession();
        this.revision++;
        if (requireSignIn) this.mustSignIn = true;
        this.ownedBinding = undefined;
        this.token.next(null);
    }

    private publish(session: BrowserV3Session, explicit: boolean): Token {
        if (!sameV3Binding(this.adapter.selectedBinding(), session.binding)) {
            this.diagnostics.beginAttempt()('account_session', 'session_mismatch');
            throw new BrowserCookieLedgerError('scope-changed');
        }
        this.mustSignIn = false;
        this.restoreFailure = null;
        this.ownedBinding = session.binding;
        // The server issues whole-second JWTs before the response reaches us.
        // Give both the interceptor and restore() the same early renewal deadline.
        const lifetimeMs = session.token.expires_in * 1000;
        const renewalLeadMs = Math.min(5_000, lifetimeMs / 10);
        const token = {...session.token, expires_in: Date.now() + lifetimeMs - renewalLeadMs};
        if (explicit) {
            this.diagnostics.resetSession();
            this.accepted.next();
        }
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
