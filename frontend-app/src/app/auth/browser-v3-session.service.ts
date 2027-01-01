import {HttpErrorResponse} from '@angular/common/http';
import {Injectable, inject} from '@angular/core';
import {Observable, catchError, defer, map, of, shareReplay, switchMap, tap, timeout} from 'rxjs';
import {ClientDiagnosticsService} from '../shared/client-diagnostics.service';
import {field} from './browser-cookie-ledger.mapper';
import {BrowserCookieLedgerDeadline, BrowserCookieLedgerError, BrowserCookieReservation} from './browser-cookie-ledger.model';
import {BrowserCookieLedgerService, SelectedBrowserCookieScope} from './browser-cookie-ledger.service';
import {BrowserV3IntentTransaction, PendingIssuance} from './browser-v3-session-intent';
import {
    BrowserV3Binding, BrowserV3Invitation, BrowserV3Login, BrowserV3OtpChallenge, BrowserV3OtpRequest, BrowserV3OtpVerification, BrowserV3PendingRegistration,
    BrowserV3RequestSelectors, BrowserV3Session, BrowserV3Setup, invitationFields, loginFields, mapBrowserV3OtpChallenge,
    mapBrowserV3Session, otpFields, otpRecoveryFields, otpRequestFields, pendingRegistrationFields, sameV3Binding, sameV3Session, selectorsFields, setupFields,
} from './browser-v3-session.mapper';
import {HostService} from './host.service';

type Writer = 'password' | 'invitation' | 'setup' | 'rotation' | 'otp';
type Issuance = {purpose: 'password' | 'invitation' | 'setup'} | {purpose: 'otp'; challenge: BrowserV3OtpChallenge} | {purpose: 'rotation'; prior: BrowserV3Binding};
type PendingRotation = Extract<PendingIssuance, {purpose: 'rotation'}>;
const sessionRoute = {password: 'login', invitation: 'register/invitation', setup: 'activate/setup', rotation: 'refresh', otp: 'login/code/verify'} as const;

export type BrowserV3Recovery =
    {readonly state: 'pending' | 'committed_unconfirmed'} |
    {readonly state: 'unavailable'; readonly resume?: BrowserV3Binding} |
    {readonly state: 'recovered'; readonly session: BrowserV3Session};

export interface BrowserV3PendingLogout {
    readonly requestId: string;
    readonly binding: BrowserV3Binding;
}

export function sameV3PendingLogout(current: BrowserV3PendingLogout | null, expected: BrowserV3PendingLogout): boolean {
    return current !== null && current.requestId === expected.requestId && sameV3Binding(current.binding, expected.binding);
}

/** Cookie-bound v3 operations. The selected-client facade owns readiness and memory tokens. */
@Injectable({providedIn: 'root'})
export class BrowserV3SessionService {
    private readonly ledger = inject(BrowserCookieLedgerService);
    private readonly diagnostics = inject(ClientDiagnosticsService);
    private readonly host = inject(HostService);

    readiness(): Observable<boolean> {
        return this.ledger.readiness();
    }

    capabilities() {
        return this.ledger.capabilities();
    }

    otpAvailability() {
        return this.ledger.otpAvailability();
    }

    registerPending(command: BrowserV3PendingRegistration): Observable<{status: 'pending'}> {
        if (this.host.isAdminHost()) throw new BrowserCookieLedgerError('invalid-request');
        return this.ledger.registerPending(pendingRegistrationFields(command));
    }

    pendingPurpose(): Writer | 'logout' | null {
        try {
            const pending = this.readIntent().current.pending;
            return pending?.phase === 'dispatched' ? pending.purpose : null;
        } catch { return null; }
    }

    pendingLogoutOperation(): BrowserV3PendingLogout | null {
        try {
            const {pending, binding} = this.readIntent().current;
            return pending?.purpose === 'logout' && binding ? {requestId: pending.requestId, binding} : null;
        } catch { return null; }
    }

    logoutSessionEnded(): boolean {
        try { return this.readIntent().current.logoutSessionEnded === true; }
        catch { return false; }
    }

    get sessionStorageKey(): string {
        return `zwei.auth.v3.session:${new URL(this.host.browserCookieLedgerEndpoint()).origin}`;
    }

    /** Writers must resolve the selected proof under the lock. */
    selectedBinding(): BrowserV3Binding | null {
        try {
            const {scopeId, binding, pending} = this.readIntent().current;
            if (!pending) return binding;
            if (!scopeId || pending.purpose !== 'rotation') return null;
            const source = rotationSourceBinding(scopeId, pending);
            return source && sameV3Binding(binding, source) ? binding : null;
        } catch { return null; }
    }

    /** Keep an existing tab's memory token while its own generation is being recovered. */
    isSelectedSession(owned: BrowserV3Binding): boolean {
        try {
            const {scopeId, binding, pending} = this.readIntent().current;
            if (!pending) return sameV3Session(binding, owned);
            if (!scopeId || pending.purpose !== 'rotation') return false;
            const source = rotationSourceBinding(scopeId, pending);
            if (!source || (binding ? !sameV3Binding(binding, source) : pending.phase !== 'dispatched')) return false;
            return sameV3Session(source, owned);
        } catch { return false; }
    }

    login(command: BrowserV3Login): Observable<BrowserV3Session> {
        return this.issue({purpose: 'password'}, () => loginFields(command));
    }

    registerInvitation(command: BrowserV3Invitation): Observable<BrowserV3Session> {
        return this.issue({purpose: 'invitation'}, () => invitationFields(command));
    }

    completeSetup(command: BrowserV3Setup): Observable<BrowserV3Session> {
        return this.issue({purpose: 'setup'}, () => setupFields(command));
    }

    requestCode(command: BrowserV3OtpRequest): Observable<BrowserV3OtpChallenge> {
        return this.owned(interested => this.ledger.runLocked(select => {
            this.assertInterested(interested);
            if (this.host.isAdminHost()) throw new BrowserCookieLedgerError('invalid-request');
            const fields = otpRequestFields(command);
            const tx = this.readIntent();
            this.assertIdle(tx);
            const send = (scope: SelectedBrowserCookieScope): Observable<BrowserV3OtpChallenge> => {
                this.assertInterested(interested);
                tx.assertCurrent();
                return scope.postSession('login/code/request', fields, 202).pipe(map(body => {
                    this.assertInterested(interested);
                    tx.assertCurrent();
                    return mapBrowserV3OtpChallenge(body, scope.id, fields['device_id']);
                }));
            };
            return select(tx.current.scopeId ?? undefined).pipe(switchMap(scope => {
                return send(scope).pipe(catchError(error => {
                    if (!this.forgetRejectedScope(error, scope, tx, interested)) throw error;
                    return select().pipe(switchMap(send));
                }));
            }));
        }));
    }

    /** The server derives proof from the same confirmed scope that issued the v3 challenge. */
    verifyCode(command: BrowserV3OtpVerification): Observable<BrowserV3Session> {
        return this.issue({purpose: 'otp', challenge: command}, () => otpFields(command));
    }

    recoverOtp(method: 'fence' | 'restart'): Observable<void> {
        return this.owned(interested => this.ledger.runLocked(select => {
            const tx = this.readIntent();
            const {pending, scopeId} = tx.current;
            if (!scopeId || pending?.purpose !== 'otp' || pending.phase !== 'dispatched') {
                throw new BrowserCookieLedgerError('invalid-request');
            }
            return select(scopeId).pipe(switchMap(scope => {
                this.assertInterested(interested);
                tx.assertCurrent();
                return scope.postSession(`login/code/${method}`, otpRecoveryFields({...pending, scopeId}), 204).pipe(map(() => {
                    scope.assertCurrent();
                    // A barrier is not an authenticated result. Neither resume
                    // the earlier OTP result nor fall back to an ambient session.
                    tx.write({...tx.current, binding: null, pending: null});
                }));
            }));
        }));
    }

    refresh(prior: BrowserV3Binding): Observable<BrowserV3Session> {
        return this.issue({purpose: 'rotation', prior}, () => ({}));
    }

    private unavailablePassword?: BrowserV3IntentTransaction;

    get canRestartPassword(): boolean {
        if (!this.unavailablePassword) return false;
        try { this.unavailablePassword.assertCurrent(); return true; }
        catch { return false; }
    }

    restartPassword(current = () => true): Observable<boolean> {
        const tx = this.unavailablePassword;
        return this.owned(interested => this.ledger.runLocked(select => {
            if (!tx || tx !== this.unavailablePassword || !current()) throw new BrowserCookieLedgerError('scope-changed');
            this.unavailablePassword = undefined;
            tx.assertCurrent();
            const {pending, scopeId} = tx.current;
            if (!scopeId || pending?.purpose !== 'password' || pending.phase !== 'dispatched') {
                throw new BrowserCookieLedgerError('invalid-request');
            }
            return select(scopeId).pipe(switchMap(scope => {
                this.assertInterested(interested);
                tx.assertCurrent();
                return scope.requestStatus(pending).pipe(map(status => {
                    this.assertInterested(interested);
                    scope.assertCurrent();
                    tx.assertCurrent();
                    if (!current()) throw new BrowserCookieLedgerError('scope-changed');
                    if (status.state !== 'unavailable') return false;
                    // Never reselect an older account or retire its independent proof.
                    tx.write({...tx.current, binding: null, pending: null});
                    return true;
                }));
            }));
        }));
    }

    /** Explicitly resume our dispatched write; status never authenticates or replays that write. */
    recoverSession(): Observable<BrowserV3Recovery> {
        return this.owned(interested => this.ledger.runLocked(select => {
            this.unavailablePassword = undefined;
            const tx = this.readIntent();
            const {pending, scopeId} = tx.current;
            if (!scopeId || pending?.phase !== 'dispatched' || pending.purpose === 'logout') {
                throw new BrowserCookieLedgerError('invalid-request');
            }
            return select(scopeId).pipe(switchMap(scope => {
                this.assertInterested(interested);
                tx.assertCurrent();
                return scope.requestStatus(pending).pipe(switchMap(status => {
                    this.assertInterested(interested);
                    tx.assertCurrent();
                    if (status.state !== 'committed_present') {
                        if (pending.purpose === 'password' && status.state === 'unavailable') {
                            scope.assertCurrent();
                            this.unavailablePassword = tx;
                        }
                        if (pending.purpose === 'rotation' && status.state === 'unavailable') {
                            scope.assertCurrent();
                            const resume = this.settleRotation(tx, scope.id, pending, 'unavailable');
                            if (resume) return of({state: 'unavailable', resume} as const);
                        }
                        return of({state: status.state} as const);
                    }
                    this.assertNewProof(tx, status.cookieName, pending.source?.cookieName);
                    const source = {cookieName: status.cookieName, subject: pending.source?.subject ?? null};
                    const request: PendingIssuance = {
                        requestId: crypto.randomUUID(), browserId: pending.browserId, generation: pending.generation,
                        purpose: 'rotation', phase: 'dispatched', source,
                    };
                    if (pending.source) {
                        // Keep the pending selectors for recovery and token
                        // continuity after deselecting the revoked predecessor.
                        tx.write({
                            ...tx.current,
                            binding: tx.current.binding?.cookieName === pending.source.cookieName ? null : tx.current.binding,
                            retiring: this.rememberRetirement(tx, pending.source.cookieName),
                        });
                    }
                    return scope.observe(source.cookieName).pipe(
                        switchMap(() => this.reserveForIssuance(scope, tx, {...request, cookieName: source.cookieName}, interested)),
                        switchMap(() => {
                            this.assertInterested(interested);
                            return this.dispatch(scope, tx, request, {}, interested);
                        }),
                        map(session => ({state: 'recovered' as const, session})),
                    );
                }));
            }));
        }));
    }

    /** Call only in response to the user's explicit account-wide logout intent. */
    logoutAccount(owned: BrowserV3Binding, onIntentChange?: () => void): Observable<void> {
        return this.owned(interested => this.ledger.runLocked(select => {
            const tx = this.readIntent();
            this.assertIdle(tx);
            const binding = tx.current.binding;
            if (!sameV3Session(binding, owned)) throw new BrowserCookieLedgerError('scope-changed');
            return select(binding.scopeId).pipe(switchMap(scope => {
                this.assertInterested(interested);
                scope.assertCurrent();
                const request = this.createRequest(binding);
                tx.write({...tx.current, pending: {...request, purpose: 'logout', phase: 'dispatched'}});
                onIntentChange?.();
                return this.sendLogout(scope, tx, binding, request, 'logout', interested, onIntentChange);
            }));
        }));
    }

    /** Confirm the existing proof-bound receipt; never resend an account-wide revocation. */
    confirmAccountLogout(expected: BrowserV3PendingLogout, onIntentChange?: () => void): Observable<void> {
        return this.withPendingLogout(expected, (scope, tx, binding, pending, interested) =>
            this.sendLogout(scope, tx, binding, pending, 'logout/retry', interested, onIntentChange).pipe(catchError(error => {
                tx.assertCurrent();
                // The receipt route also needs the original cookie. Its absence
                // can still allow session-only resolution under the confirmed scope.
                if (error instanceof HttpErrorResponse) {
                    const message = field(error.error, 'error');
                    if ((error.status === 401 && message === 'invalid credentials') ||
                        (error.status === 409 && message === 'browser cookie operation not available')) {
                        throw new BrowserCookieLedgerError('logout-receipt-unavailable');
                    }
                }
                throw error;
            })),
        );
    }

    /** Call only when the user explicitly chooses to end the selected session. */
    finishLogoutHere(expected: BrowserV3PendingLogout, onComplete: () => void): Observable<void> {
        return this.withPendingLogout(expected, (scope, tx, binding, pending, interested) =>
            scope.postSession('logout/settle', {
                ...selectorsFields(pending), subject: binding.subject, cookie_name: binding.cookieName, mode: 'session_only',
            }, 200).pipe(switchMap(body => {
                const state = field(body, 'state');
                const retirementRequired = field(body, 'retirement_required');
                if ((state !== 'account_confirmed' && state !== 'session_ended') || typeof retirementRequired !== 'boolean' ||
                    typeof body !== 'object' || body === null || Object.keys(body).length !== 2) {
                    throw new BrowserCookieLedgerError('invalid-response');
                }
                scope.assertCurrent();
                tx.write({
                    ...tx.current, binding: null, pending: null,
                    retiring: retirementRequired ? this.rememberRetirement(tx, binding.cookieName) : tx.current.retiring,
                    logoutSessionEnded: state === 'session_ended' ? true : undefined,
                });
                onComplete();
                return retirementRequired ? this.cleanupAfterCommit(scope, tx, binding.cookieName, interested) : of(undefined);
            })),
        );
    }

    private withPendingLogout(
        expected: BrowserV3PendingLogout,
        action: (scope: SelectedBrowserCookieScope, tx: BrowserV3IntentTransaction,
                 binding: BrowserV3Binding, request: BrowserV3RequestSelectors, interested: () => boolean) => Observable<void>,
    ): Observable<void> {
        return this.owned(interested => this.ledger.runLocked(select => {
            const tx = this.readIntent();
            const {pending, binding} = tx.current;
            if (pending?.purpose !== 'logout' || !binding || !sameV3PendingLogout({requestId: pending.requestId, binding}, expected)) {
                throw new BrowserCookieLedgerError('scope-changed');
            }
            return select(binding.scopeId).pipe(switchMap(scope => {
                this.assertInterested(interested);
                tx.assertCurrent();
                return action(scope, tx, binding, pending, interested);
            }));
        }));
    }

    private cleanupAfterCommit(
        scope: SelectedBrowserCookieScope, tx: BrowserV3IntentTransaction, cookieName: string, interested: () => boolean,
    ): Observable<void> {
        // The writer is settled. Prioritize its predecessor, then resume at most
        // one older handoff. Never hold the lock for a full transport timeout.
        return defer(() => {
            this.assertInterested(interested);
            tx.assertCurrent();
            return scope.retire(cookieName);
        }).pipe(
            switchMap(() => {
                this.assertInterested(interested);
                tx.assertCurrent();
                return scope.confirmRetirement(cookieName);
            }),
            switchMap(() => {
                this.forgetRetiredProof(scope, tx, cookieName);
                const older = tx.current.retiring[0];
                return older ? this.retireRevokedProof(scope, tx, older, interested) : of(undefined);
            }),
            timeout({first: 3_000}),
            catchError(() => {
                // Unconfirmed entries stay durable. Never publish a stale session.
                this.assertInterested(interested);
                scope.assertCurrent();
                tx.assertCurrent();
                return of(undefined);
            }),
        );
    }

    private forgetRetiredProof(scope: SelectedBrowserCookieScope, tx: BrowserV3IntentTransaction, cookieName: string): void {
        scope.assertCurrent();
        tx.write({...tx.current, retiring: tx.current.retiring.filter(name => name !== cookieName)});
    }

    private retireRevokedProof(scope: SelectedBrowserCookieScope, tx: BrowserV3IntentTransaction, cookieName: string, interested: () => boolean): Observable<void> {
        this.assertInterested(interested);
        scope.assertCurrent();
        tx.assertCurrent();
        // Advance before dispatch so even a timeout or interrupted tab leaves
        // the next handoff first, without dropping unconfirmed evidence.
        const queue = tx.current.retiring;
        if (queue.length > 1 && queue[0] === cookieName) {
            tx.write({...tx.current, retiring: [...queue.slice(1), cookieName]});
        }
        return scope.confirmRetirement(cookieName).pipe(
            catchError(error => {
                this.assertInterested(interested);
                tx.assertCurrent();
                // The server sends a receipt only if the exact revoked proof is present.
                if (!(error instanceof HttpErrorResponse) || error.status !== 409) throw error;
                return scope.retire(cookieName).pipe(
                    map(() => true),
                    catchError(retireError => {
                        this.assertInterested(interested);
                        tx.assertCurrent();
                        if (!(retireError instanceof HttpErrorResponse) || retireError.status !== 409) throw retireError;
                        return scope.recoverExpiredProof(cookieName).pipe(map(() => false));
                    }),
                    switchMap(needsConfirmation => {
                        this.assertInterested(interested);
                        tx.assertCurrent();
                        return needsConfirmation ? scope.confirmRetirement(cookieName) : of(undefined);
                    }),
                );
            }),
            map(() => this.forgetRetiredProof(scope, tx, cookieName)),
        );
    }

    private reserveForIssuance(
        scope: SelectedBrowserCookieScope, tx: BrowserV3IntentTransaction,
        reservation: BrowserCookieReservation, interested: () => boolean,
    ): Observable<BrowserCookieLedgerDeadline> {
        const {purpose} = reservation;
        // Snapshot once across reserve retries, independently of server recovery.
        const candidates = tx.current.retiring.slice(0, 2).values();
        // A full scope needs at most two free slots: one for login and one
        // reserved for rotation. Each deletion requires a separate echo.
        let recoverySteps = purpose === 'rotation' ? 2 : 4;
        const retireNext = (capacityError: BrowserCookieLedgerError): Observable<void> => defer(() => {
            const candidate = candidates.next();
            if (candidate.done) {
                if (!capacityError.recoveryAvailable || purpose === 'setup' || !recoverySteps) {
                    throw capacityError;
                }
                this.assertInterested(interested);
                tx.assertCurrent();
                recoverySteps--;
                return scope.recoverRetirement().pipe(catchError(error => {
                    if (error instanceof HttpErrorResponse && error.status === 409 &&
                        field(error.error, 'error') === 'browser cookie operation not available') throw capacityError;
                    throw error;
                }));
            }
            return this.retireRevokedProof(scope, tx, candidate.value, interested).pipe(catchError(error => {
                // Keep unconfirmed entries, but let another revoked proof make room.
                if (error instanceof HttpErrorResponse && error.status === 409 &&
                    field(error.error, 'error') === 'browser cookie operation not available') return retireNext(capacityError);
                throw error;
            }));
        });
        let report: ReturnType<ClientDiagnosticsService['beginAttempt']> | undefined;
        const reserve = (): Observable<BrowserCookieLedgerDeadline> => defer(() => {
            this.assertInterested(interested);
            tx.assertCurrent();
            return scope.reserve(reservation).pipe(catchError(error => {
                if ((purpose !== 'password' && purpose !== 'otp' && purpose !== 'rotation' && purpose !== 'setup') ||
                    !(error instanceof BrowserCookieLedgerError) || error.kind !== 'capacity') throw error;
                // Capacity is an explicit reservation rejection. No writer has run.
                if (!report) {
                    this.diagnostics.note('cookie_recovery');
                    report = this.diagnostics.beginAttempt();
                    report('account_session', 'cookie_capacity', 431, error.requestRef);
                }
                return retireNext(error).pipe(switchMap(reserve));
            }));
        });
        return reserve().pipe(tap({
            next: () => report?.('account_session', 'recovered'),
            error: () => report?.('account_session', 'recovery_failed'),
        }));
    }

    // Only before a session writer is dispatched. Never replay a rotation or
    // verification, or discard a pending operation with an ambiguous outcome.
    private forgetRejectedScope(error: unknown, scope: SelectedBrowserCookieScope, tx: BrowserV3IntentTransaction,
                                interested: () => boolean): boolean {
        if (!(error instanceof HttpErrorResponse) || error.status !== 401 ||
            field(error.error, 'error') !== 'browser cookie scope not confirmed' ||
            tx.current.scopeId !== scope.id || !interested()) return false;
        scope.assertCurrent();
        tx.forgetUnconfirmedScope();
        scope.forgetUnconfirmed();
        return true;
    }

    private issue(operation: Issuance, requestFields: () => Record<string, string>): Observable<BrowserV3Session> {
        return this.owned(interested => this.ledger.runLocked(select => {
            const {purpose} = operation;
            this.assertInterested(interested);
            if ((purpose === 'invitation' || purpose === 'setup' || purpose === 'otp') && this.host.isAdminHost()) {
                throw new BrowserCookieLedgerError('invalid-request');
            }
            const fields = requestFields();
            const tx = this.readIntent();
            this.assertIdle(tx);
            let prior: BrowserV3Binding | undefined;
            if (operation.purpose === 'rotation') {
                if (!sameV3Session(tx.current.binding, operation.prior)) throw new BrowserCookieLedgerError('scope-changed');
                prior = tx.current.binding;
            }
            const scopeId = operation.purpose === 'otp' ? operation.challenge.scopeId : tx.current.scopeId ?? undefined;
            if (tx.current.scopeId !== null && tx.current.scopeId !== scopeId) throw new BrowserCookieLedgerError('scope-changed');
            return select(scopeId).pipe(switchMap(scope => {
                this.assertInterested(interested);
                scope.assertCurrent();
                tx.assertCurrent();
                const request = this.createRequest(prior);
                let pending: PendingIssuance;
                if (operation.purpose === 'rotation') {
                    if (!prior) throw new BrowserCookieLedgerError('scope-changed');
                    pending = {...request, purpose: 'rotation', phase: 'reserving', source: {subject: prior.subject, cookieName: prior.cookieName}};
                } else if (operation.purpose === 'otp') {
                    pending = {...request, purpose: 'otp', phase: 'reserving', challengeId: operation.challenge.challengeId, deviceId: operation.challenge.deviceId};
                } else {
                    pending = {...request, purpose: operation.purpose, phase: 'reserving'};
                }
                const reservation: BrowserCookieReservation = pending.purpose === 'rotation'
                    ? {...request, purpose: pending.purpose, cookieName: pending.source.cookieName}
                    : {...request, purpose: pending.purpose};
                tx.write({...tx.current, scopeId: scope.id, pending});
                return this.reserveForIssuance(scope, tx, reservation, interested).pipe(
                    catchError(error => {
                        // A reservation may have committed; its pending debit
                        // stays on the server. No session writer was dispatched.
                        scope.assertCurrent();
                        tx.write({...tx.current, pending: null});
                        if (purpose === 'rotation' || purpose === 'password') {
                            this.forgetRejectedScope(error, scope, tx, interested);
                        }
                        throw error;
                    }),
                    switchMap(() => {
                        scope.assertCurrent();
                        tx.assertCurrent();
                        if (!interested()) {
                            tx.write({...tx.current, pending: null});
                            this.assertInterested(interested);
                        }
                        return this.dispatch(scope, tx, pending, fields, interested);
                    }),
                );
            }));
        }));
    }

    private dispatch(
        scope: SelectedBrowserCookieScope, tx: BrowserV3IntentTransaction, pending: PendingIssuance,
        fields: Record<string, string>, interested: () => boolean,
    ): Observable<BrowserV3Session> {
        const {purpose, source} = pending;
        scope.assertCurrent();
        tx.write({...tx.current, pending: {...pending, phase: 'dispatched'}});
        const body = {...selectorsFields(pending), ...fields, ...(source ? {cookie_name: source.cookieName} : {})};
        return scope.postSession(sessionRoute[purpose], body, 200).pipe(
            catchError(error => {
                if (purpose === 'rotation' && rejectedRotation(error)) {
                    scope.assertCurrent();
                    this.settleRotation(tx, scope.id, pending, 'rejected');
                } else if (purpose !== 'rotation' && knownWriterRejection(error, purpose)) {
                    scope.assertCurrent();
                    tx.write({...tx.current, pending: null});
                }
                throw error;
            }),
            switchMap(response => {
                this.assertInterested(interested);
                scope.assertCurrent();
                tx.assertCurrent();
                const issued = mapBrowserV3Session(response, scope.id, pending, source);
                this.assertNewProof(tx, issued.binding.cookieName, source?.cookieName);
                return scope.observe(issued.binding.cookieName).pipe(switchMap(() => {
                    this.assertInterested(interested);
                    scope.assertCurrent();
                    tx.write({
                        ...tx.current, binding: issued.binding, pending: null, logoutSessionEnded: undefined,
                        retiring: source ? this.rememberRetirement(tx, source.cookieName) : tx.current.retiring,
                    });
                    return source ? this.cleanupAfterCommit(scope, tx, source.cookieName, interested).pipe(map(() => issued)) : of(issued);
                }));
            }),
        );
    }

    private assertNewProof(tx: BrowserV3IntentTransaction, cookieName: string, prior?: string): void {
        if (cookieName === prior || tx.current.retiring.includes(cookieName) || tx.current.binding?.cookieName === cookieName) {
            throw new BrowserCookieLedgerError('invalid-response');
        }
    }

    private rememberRetirement(tx: BrowserV3IntentTransaction, cookieName: string): readonly string[] {
        const names = tx.current.retiring;
        return names.includes(cookieName) ? names : [...names, cookieName];
    }

    private settleRotation(
        tx: BrowserV3IntentTransaction, scopeId: string, request: PendingRotation,
        outcome: 'unavailable' | 'rejected',
    ): BrowserV3Binding | null {
        const {binding} = tx.current;
        const {cookieName} = request.source;
        const source = rotationSourceBinding(scopeId, request);
        const selectedSource = source !== null && sameV3Binding(binding, source);
        // A recovery of a different sign-in may still have the older binding
        // in storage. Only the exact source can stay selected after recovery.
        const resume = outcome === 'unavailable' && selectedSource ? binding : null;
        const retireSource = !resume && (selectedSource || binding?.cookieName !== cookieName);
        tx.write({
            ...tx.current, pending: null, binding: resume,
            retiring: retireSource ? this.rememberRetirement(tx, cookieName) : tx.current.retiring,
        });
        return resume;
    }

    private sendLogout(
        scope: SelectedBrowserCookieScope, tx: BrowserV3IntentTransaction, binding: BrowserV3Binding,
        request: BrowserV3RequestSelectors, route: 'logout' | 'logout/retry', interested: () => boolean, onIntentChange?: () => void,
    ): Observable<void> {
        tx.assertCurrent();
        return scope.postSession(route, {
            ...selectorsFields(request), subject: binding.subject, cookie_name: binding.cookieName, mode: 'account_wide',
        }, 204).pipe(switchMap(() => {
            scope.assertCurrent();
            tx.write({
                ...tx.current, binding: null, pending: null, logoutSessionEnded: undefined,
                retiring: this.rememberRetirement(tx, binding.cookieName),
            });
            // The request may still own the lock after its initiating view has gone away.
            onIntentChange?.();
            return this.cleanupAfterCommit(scope, tx, binding.cookieName, interested);
        }));
    }

    private readIntent(): BrowserV3IntentTransaction {
        return new BrowserV3IntentTransaction(this.sessionStorageKey);
    }

    private assertIdle(tx: BrowserV3IntentTransaction): void {
        const pending = tx.current.pending;
        if (pending?.phase === 'dispatched') throw new BrowserCookieLedgerError('operation-pending');
        // A previous owner may have reserved capacity and disappeared. The
        // phase proves it never dispatched a session writer, not a refund.
        if (pending) tx.write({...tx.current, pending: null});
    }

    private createRequest(binding?: BrowserV3Binding): BrowserV3RequestSelectors {
        const requestId = crypto.randomUUID();
        return {requestId, browserId: binding?.browserId ?? crypto.randomUUID(), generation: binding?.generation ?? crypto.randomUUID()};
    }

    private assertInterested(interested: () => boolean): void {
        if (!interested()) throw new BrowserCookieLedgerError('scope-changed');
    }

    /** Cancellation does not release the lock ahead of an already-dispatched write. */
    private owned<T>(start: (interested: () => boolean) => Observable<T>): Observable<T> {
        return new Observable<T>(subscriber => {
            let interested = true;
            const operation = start(() => interested).pipe(shareReplay({bufferSize: 1, refCount: false}));
            const subscription = operation.subscribe(subscriber);
            return () => { interested = false; subscription.unsubscribe(); };
        });
    }
}

function rotationSourceBinding(scopeId: string, {browserId, generation, source}: PendingRotation): BrowserV3Binding | null {
    const {subject, cookieName} = source;
    return subject === null ? null : {scopeId, browserId, generation, subject, cookieName};
}

function rejectedRotation(error: unknown): boolean {
    // The refresh route returns this response after voiding the reservation.
    return error instanceof HttpErrorResponse && error.status === 401 && field(error.error, 'error') === 'invalid credentials';
}

function knownWriterRejection(error: unknown, purpose: Writer): boolean {
    if (!(error instanceof HttpErrorResponse)) return false;
    const message = field(error.error, 'error');
    if (error.status === 400 && message === 'invalid request') return true;
    switch (purpose) {
        case 'password':
            return (error.status === 401 && message === 'invalid credentials') ||
                (error.status === 403 && message === 'account is not active') ||
                (error.status === 429 && message === 'password sign-in temporarily limited');
        case 'setup':
        case 'invitation':
            return (error.status === 400 && message === 'invalid or expired enrollment link') ||
                (purpose === 'invitation' && error.status === 409 && message === 'email already registered');
        case 'otp':
            return error.status === 422 && message === 'invalid login code' && field(error.error, 'reason') === 'wrong_code';
        default: return false;
    }
}
