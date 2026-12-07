import {HttpClient, HttpErrorResponse, HttpHeaders} from '@angular/common/http';
import {Login} from '../login/login';
import {Token} from './token';
import {Injectable, OnDestroy} from '@angular/core';
import {Profile, ProfileUpdate} from './profile.model';
import {BehaviorSubject, defer, merge, Observable, of, Subject, throwError} from 'rxjs';
import {catchError, filter, finalize, map, pairwise, shareReplay, switchMap, tap, timeout} from 'rxjs/operators';
import {HostService} from './host.service';
import {AuthCookieLockService, AuthCookieLockUnavailableError} from './auth-cookie-lock.service';
import type {BrowserSessionSelector, ContinuedBrowserSession} from './browser-session.model';
import {getDeviceID} from '../login/login';
import {BrowserV3AuthFacade} from './browser-v3-auth.facade';
import type {BrowserV3Invitation, BrowserV3PendingRegistration} from './browser-v3-session.mapper';

export class LogoutCookieUnclearedError extends Error {
    override name = 'LogoutCookieUnclearedError';
}

export class LegacyVerificationBindingConflictError extends Error {
    override name = 'LegacyVerificationBindingConflictError';
}

export class VerificationRestartPendingError extends Error {
    override name = 'VerificationRestartPendingError';
    constructor(public readonly retryAfterSeconds?: number) { super('Sign-in restart is still pending'); }
}

/** The backend confirms this request performed no session mutation. */
export class LoginCodeWrongError extends Error {
    override name = 'LoginCodeWrongError';
}

export class PasswordSetupHostError extends Error {
    override name = 'PasswordSetupHostError';
    constructor() { super('Open the original password setup link on the chat site'); }
}

export type VerificationRecoveryOutcome = 'fenced' | 'restart-safe';

export type RestoreFailure = 'lock-unavailable' | 'temporarily-unavailable';

interface IntendedSession extends BrowserSessionSelector { subject: string; }
interface PendingLogout extends IntendedSession { receipt: string; }
interface PendingVerification { challenge_id: string; device_id: string; pre_binding: IntendedSession | null; result_binding?: IntendedSession; }
interface RetryableVerification { raw: string; challengeId: string; deviceId: string; preBinding: IntendedSession | null; policyRaw: string | null; generation: number; }
const intendedKey = 'zwei.intended-session';
const pendingLogoutKey = 'zwei.pending-logout';
const pendingVerificationKey = 'zwei.pending-verification';
const explicitOtpPolicyKey = 'zwei.explicit-otp-policy';
const pendingVerificationMessage = 'Recover the interrupted sign-in first';
const verificationTimeoutMs = 30_000;

@Injectable({providedIn: 'root'})
export class AuthService implements OnDestroy {
    private legacyRestoreFailure: RestoreFailure | null = null;
    public get restoreFailure(): RestoreFailure | null { return this.selectedV3 ? this.selectedV3.restoreFailure : this.legacyRestoreFailure; }
    public set restoreFailure(failure: RestoreFailure | null) { this.legacyRestoreFailure = failure; }
    private tokenSubject: BehaviorSubject<Token | null> = new BehaviorSubject<Token | null>(null);
    private readonly acceptedSession = new Subject<void>();
    private readonly legacySessionChanges = merge(this.acceptedSession, this.tokenSubject.pipe(pairwise(), filter(([previous, current]) => !!previous && !current), map(() => undefined)));
    public get sessionChanges() { return this.selectedV3?.sessionChanges ?? this.legacySessionChanges; }
    private get selectedV3(): BrowserV3AuthFacade | undefined { return this.v3?.selected ? this.v3 : undefined; }
    public get browserV3Selected(): boolean { return !!this.selectedV3; }
    public get browserV3Maintenance(): boolean { return this.selectedV3?.maintenance === true; }
    public get browserV3CapacityRecovery(): boolean { return this.selectedV3?.capacityRecoveryAvailable === true; }
    public get pendingV3Session(): boolean {
        const purpose = this.selectedV3?.pendingPurpose;
        return !!purpose && purpose !== 'logout';
    }

    public registerV3Invitation(command: BrowserV3Invitation): Observable<Token> {
        if (!this.selectedV3) return throwError(() => new Error('Browser auth v3 is not selected'));
        return this.selectedV3.invitation(command);
    }

    public registerV3Pending(command: BrowserV3PendingRegistration): Observable<{status: 'pending'}> {
        if (!this.selectedV3) return throwError(() => new Error('Browser auth v3 is not selected'));
        return this.selectedV3.registerPending(command);
    }

    public recoverV3Session(): Observable<Token | null> {
        if (!this.selectedV3) return throwError(() => new Error('Browser auth v3 is not selected'));
        return this.selectedV3.recoverSession();
    }

    public recoverV3Capacity(): Observable<void> {
        if (!this.selectedV3) return throwError(() => new Error('Browser auth v3 is not selected'));
        return this.selectedV3.recoverCapacity();
    }

    public sessionIsCurrent(): boolean {
        if (this.selectedV3) return this.selectedV3.sessionIsCurrent();
        if (!this.tokenSubject.value) return false;
        if (this.pendingLogout || this.pendingVerification || !this.sameBinding(this.readBinding(), this.ownedBinding) || !this.policyAllowsBinding(this.ownedBinding)) {
            this.invalidateLocalSession();
            return false;
        }
        return true;
    }
    private restoreResult?: Observable<Token | null>;
    private refreshInFlight?: Observable<Token | null>;
    private refreshOwnsLock = false;
    private generation = 0;
    private revokeToken?: Token;
    private logoutCookieUncleared = false;
    private browserSelector?: BrowserSessionSelector;
    private revokeBinding?: IntendedSession;
    private ownedBinding?: IntendedSession;
    private legacyVerificationForget?: {intentRaw: string; bindingRaw: string; policyRaw: string | null};
    private retryableVerification?: RetryableVerification;
    private storageRevision = 0;
    private readonly storageChanged = (event: StorageEvent): void => {
        if (event.key === pendingVerificationKey || event.key === pendingLogoutKey || event.key === explicitOtpPolicyKey || event.key === intendedKey || event.key === null) this.storageRevision++;
        if (this.retryableVerification && (event.key === pendingVerificationKey || event.key === pendingLogoutKey || event.key === explicitOtpPolicyKey || event.key === intendedKey || event.key === null)) {
            this.invalidateLocalSession();
            return;
        }
        if (event.key === pendingLogoutKey && this.pendingLogout) { this.invalidateLocalSession(); return; }
        if (event.key === pendingVerificationKey && this.pendingVerification) { this.invalidateLocalSession(); return; }
        if (event.key === explicitOtpPolicyKey && this.ownedBinding && !this.policyAllowsBinding(this.ownedBinding)) { this.invalidateLocalSession(); return; }
        if (event.key !== intendedKey && event.key !== null) return;
        if (this.ownedBinding && !this.sameBinding(this.readBinding(), this.ownedBinding)) this.invalidateLocalSession();
    };

    constructor(private http: HttpClient, private host: HostService, private cookieLock: AuthCookieLockService, private v3?: BrowserV3AuthFacade) {
        if (!this.selectedV3 && typeof window !== 'undefined') window.addEventListener('storage', this.storageChanged);
    }

    ngOnDestroy(): void { if (typeof window !== 'undefined') window.removeEventListener('storage', this.storageChanged); }

    get token(): BehaviorSubject<Token | null> {
        return this.selectedV3?.token ?? this.tokenSubject;
    }

    public login(login: Login): Observable<Token> {
        if (this.selectedV3) return this.selectedV3.login({
            email: login.email, password: login.password, deviceId: login.device_id ?? getDeviceID(), deviceName: login.device_name,
        });
        if (this.pendingVerification) return throwError(() => new Error(pendingVerificationMessage));
        if (this.pendingLogout) return throwError(() => new Error('Complete the pending sign out first'));
        return this.loginWithSessionPolicy(login);
    }

    /** A post-recovery password sign-in must never discover or replace ambient heads. */
    private loginWithSessionPolicy(login: Login): Observable<Token> {
        return new Observable<Token>(subscriber => {
            let interested = true;
            const generation = ++this.generation;
            const operation = this.cookieLock.run(() => {
                if (!interested) return throwError(() => new Error('Sign-in cancelled'));
                if (this.pendingVerification || this.pendingLogout || generation !== this.generation) return throwError(() => new Error('Sign-in recovery required'));
                let policyRaw: string | null;
                let bindingRaw: string | null;
                let priorBinding: IntendedSession | null;
                let policy: ExplicitOtpPolicy | null;
                try {
                    this.repairIndependentPolicy();
                    policyRaw = localStorage.getItem(explicitOtpPolicyKey);
                    policy = policyRaw ? this.parseExplicitPolicy(policyRaw) : null;
                    bindingRaw = localStorage.getItem(intendedKey);
                    priorBinding = this.parseBinding(bindingRaw);
                    if ((policyRaw && !policy) || (bindingRaw && !priorBinding)) throw new Error('Local sign-in state unavailable');
                } catch { return throwError(() => new Error('Local sign-in state unavailable')); }
                this.invalidateLocalSession();
                const ownedGeneration = this.generation;
                const ownedRevision = this.storageRevision;
                const request: IndependentPasswordLogin = {...login, mode: 'independent'};
                return this.http.post<unknown>(this.host.browserSessionEndpoint('login'), request, {withCredentials: true}).pipe(
                    timeout({first: verificationTimeoutMs}),
                    map(parseLoginCodeSession),
                    tap(session => {
                        if (!interested || ownedGeneration !== this.generation || ownedRevision !== this.storageRevision || this.pendingVerification || this.pendingLogout ||
                            localStorage.getItem(explicitOtpPolicyKey) !== policyRaw || localStorage.getItem(intendedKey) !== bindingRaw ||
                            session.browser_id === priorBinding?.browser_id || session.browser_id === policy?.allowed_binding?.browser_id) throw new Error('Sign-in state changed');
                        try {
                            this.commitIndependentToken(session, policyRaw, priorBinding, () => interested && ownedGeneration === this.generation && ownedRevision === this.storageRevision && !this.pendingVerification && !this.pendingLogout, true);
                        } catch (error) { this.invalidateLocalSession(); throw error; }
                    }),
                );
            }).pipe(shareReplay({bufferSize: 1, refCount: false}));
            const subscription = operation.subscribe(subscriber);
            return () => { interested = false; subscription.unsubscribe(); };
        });
    }

    /** Prepare a response commit while the caller owns the shared cookie lock. */
    public prepareIndependentRegistration(isInterested: () => boolean): (session: ContinuedBrowserSession) => void {
        if (this.selectedV3) throw new Error('Legacy invitation requests are disabled');
        if (!isInterested() || this.pendingVerification || this.pendingLogout) throw new Error('Sign-in recovery required');
        this.repairIndependentPolicy();
        const policyRaw = localStorage.getItem(explicitOtpPolicyKey);
        const bindingRaw = localStorage.getItem(intendedKey);
        const previous = this.parseBinding(bindingRaw);
        if ((policyRaw !== null && !this.parseExplicitPolicy(policyRaw)) || (bindingRaw !== null && !previous)) throw new Error('Local sign-in state unavailable');
        this.invalidateLocalSession();
        const generation = this.generation;
        const revision = this.storageRevision;
        return session => {
            const current = () => isInterested() && generation === this.generation && revision === this.storageRevision && !this.pendingVerification && !this.pendingLogout;
            if (!current() || localStorage.getItem(explicitOtpPolicyKey) !== policyRaw || localStorage.getItem(intendedKey) !== bindingRaw) throw new Error('Sign-in state changed');
            try { this.commitIndependentToken(session, policyRaw, previous, current, true); }
            catch (error) { this.invalidateLocalSession(); throw error; }
        };
    }

    public requestLoginCode(email: string, deviceId: string): Observable<string> {
        if (this.selectedV3) return this.selectedV3.requestCode(email, deviceId);
        return this.cookieLock.run(() => {
            if (this.pendingVerification) return throwError(() => new Error(pendingVerificationMessage));
            if (this.pendingLogout) return throwError(() => new Error('Complete the pending sign out first'));
            try { this.repairIndependentPolicy(); } catch { return throwError(() => new Error('Local sign-in state changed')); }
            const request: LoginCodeRequest = {email, device_id: deviceId};
            return this.http.post<unknown>(this.host.browserSessionEndpoint('login/code/request'), request, {withCredentials: true})
                .pipe(map(parseLoginCodeChallenge));
        });
    }

    public loginCodeAvailability(retry = false): Observable<boolean> {
        if (this.selectedV3) return this.selectedV3.availableCode(retry);
        return this.http.get<unknown>(this.host.browserSessionEndpoint('login/code/availability'), {withCredentials: true}).pipe(
            timeout({first: 10_000}),
            map(value => {
                if (typeof value !== 'object' || value === null || !('enabled' in value) || typeof value.enabled !== 'boolean') throw new Error('Invalid sign-in availability');
                return value.enabled;
            }),
        );
    }

    public verifyLoginCode(challengeId: string, code: string, deviceId: string): Observable<Token> {
        if (this.selectedV3) return this.selectedV3.verifyCode(challengeId, code, deviceId).pipe(catchError(error => {
            if (isConfirmedWrongLoginCode(error)) throw new LoginCodeWrongError('The code is incorrect');
            throw error;
        }));
        return new Observable<Token>(subscriber => {
            let interested = true;
            const retry = this.retryableVerification;
            const retryGeneration = this.generation;
            this.retryableVerification = undefined;
            const generation = ++this.generation;
            // Once subscribed, this owned operation outlives the component and
            // keeps the lock through the terminal response, even on navigation.
            const operation = this.cookieLock.run(() => {
                if (!interested) return throwError(() => new Error('Sign-in cancelled'));
                if (this.pendingLogout) return throwError(() => new Error('Complete the pending sign out first'));
                if (generation !== this.generation) return throwError(() => new Error('Browser session changed'));
                if (!/^[A-Za-z0-9_-]{43}$/.test(challengeId) || deviceId.trim() !== deviceId || deviceId.length < 8 || deviceId.length > 128) return throwError(() => new Error('Invalid sign-in request'));
                let intent: PendingVerification;
                let raw: string;
                let policyRaw: string | null;
                try {
                    policyRaw = localStorage.getItem(explicitOtpPolicyKey);
                    if (this.pendingVerification) {
                        if (!retry || retry.generation !== retryGeneration || retry.challengeId !== challengeId || retry.deviceId !== deviceId ||
                            localStorage.getItem(pendingVerificationKey) !== retry.raw || policyRaw !== retry.policyRaw || !this.matchesStoredBinding(retry.preBinding)) throw new Error('Sign-in recovery required');
                        const parsed = this.parsePendingVerification(retry.raw);
                        if (!parsed || parsed.result_binding) throw new Error('Sign-in recovery required');
                        intent = parsed;
                        raw = retry.raw;
                    } else {
                        if (retry) throw new Error('Sign-in state changed');
                        this.repairIndependentPolicy();
                        policyRaw = localStorage.getItem(explicitOtpPolicyKey);
                        const bindingRaw = localStorage.getItem(intendedKey);
                        const binding = this.parseBinding(bindingRaw);
                        if (bindingRaw && !binding) throw new Error('Invalid browser session');
                        if (binding && !this.policyAllowsBinding(binding)) throw new Error('Browser session requires explicit sign-in');
                        intent = {challenge_id: challengeId, device_id: deviceId, pre_binding: binding};
                        raw = JSON.stringify(intent);
                        localStorage.setItem(pendingVerificationKey, raw);
                    }
                } catch { return throwError(() => new Error('Unable to preserve sign-in recovery')); }
                this.invalidateLocalSession();
                const ownedGeneration = this.generation;
                const ownedRevision = this.storageRevision;
                const request: LoginCodeVerification = {challenge_id: challengeId, code, device_id: deviceId, device_name: 'Browser', mode: 'independent'};
                return this.http.post<unknown>(this.host.browserSessionEndpoint('login/code/verify'), request, {withCredentials: true}).pipe(
                    timeout({first: verificationTimeoutMs}),
                    map(parseLoginCodeSession),
                    tap(session => {
                        if (!interested || ownedGeneration !== this.generation || ownedRevision !== this.storageRevision || localStorage.getItem(pendingVerificationKey) !== raw ||
                            localStorage.getItem(explicitOtpPolicyKey) !== policyRaw || !this.matchesStoredBinding(intent.pre_binding) ||
                            (intent.pre_binding && session.browser_id === intent.pre_binding.browser_id)) throw new Error('Sign-in recovery required');
                        try {
                            const binding = this.bindingFor(session);
                            const stagedRaw = JSON.stringify({...intent, result_binding: binding});
                            localStorage.setItem(pendingVerificationKey, stagedRaw);
                            if (!interested || ownedGeneration !== this.generation || ownedRevision !== this.storageRevision || this.pendingLogout || localStorage.getItem(pendingVerificationKey) !== stagedRaw ||
                                localStorage.getItem(explicitOtpPolicyKey) !== policyRaw || !this.matchesStoredBinding(intent.pre_binding)) throw new Error('Sign-in recovery changed');
                            localStorage.setItem(intendedKey, JSON.stringify(binding));
                            if (!interested || ownedGeneration !== this.generation || ownedRevision !== this.storageRevision || this.pendingLogout || localStorage.getItem(pendingVerificationKey) !== stagedRaw ||
                                !this.matchesStoredBinding(binding)) throw new Error('Sign-in recovery changed');
                            this.setPolicyBindingIfRequired(binding);
                            if (localStorage.getItem(pendingVerificationKey) !== stagedRaw || !this.matchesStoredBinding(binding)) throw new Error('Sign-in recovery changed');
                            localStorage.removeItem(pendingVerificationKey);
                            this.publishToken(session, binding);
                        } catch (error) { this.invalidateLocalSession(); throw error; }
                    }),
                    catchError((error: unknown) => {
                        if (isConfirmedWrongLoginCode(error) && interested && ownedGeneration === this.generation && ownedRevision === this.storageRevision && !this.pendingLogout &&
                            localStorage.getItem(pendingVerificationKey) === raw && localStorage.getItem(explicitOtpPolicyKey) === policyRaw && this.matchesStoredBinding(intent.pre_binding)) {
                            this.retryableVerification = {raw, challengeId, deviceId, preBinding: intent.pre_binding, policyRaw, generation: ownedGeneration};
                            return throwError(() => new LoginCodeWrongError('The code is incorrect'));
                        }
                        return throwError(() => error);
                    }),
                );
            }).pipe(shareReplay({bufferSize: 1, refCount: false}));
            const subscription = operation.subscribe(subscriber);
            return () => { interested = false; subscription.unsubscribe(); };
        });
    }

    public canRetryLoginCode(challengeId: string): boolean {
        const retry = this.retryableVerification;
        if (!retry || retry.challengeId !== challengeId || retry.generation !== this.generation || this.pendingLogout) return false;
        try {
            return localStorage.getItem(pendingVerificationKey) === retry.raw && localStorage.getItem(explicitOtpPolicyKey) === retry.policyRaw && this.matchesStoredBinding(retry.preBinding);
        } catch { return false; }
    }

    public clearLoginCodeRetry(): void { this.retryableVerification = undefined; this.selectedV3?.forgetChallenge(); }

    public acceptToken(token: Token | ContinuedBrowserSession): void {
        if (this.selectedV3) throw new Error('Legacy browser session responses are disabled');
        if (this.pendingVerification) throw new Error(pendingVerificationMessage);
        if (this.requiresExplicitSession) throw new Error('Choose an explicit sign-in method');
        this.commitToken(token);
    }

    private commitToken(token: Token | ContinuedBrowserSession): void {
        if (this.pendingLogout) throw new Error('Complete the pending sign out first');
        const binding = this.bindingFor(token);
        try { localStorage.setItem(intendedKey, JSON.stringify(binding)); }
        catch { this.tokenSubject.next(null); throw new Error('Browser session storage unavailable'); }
        this.publishToken(token, binding);
    }

    private bindingFor(token: Token | ContinuedBrowserSession): IntendedSession {
        const selector = this.selectorOf(token);
        const subject = this.subjectOf(token);
        if (!selector || !subject) throw new Error('Browser session identity missing');
        return {subject, ...selector};
    }

    private publishToken(token: Token | ContinuedBrowserSession, binding: IntendedSession): void {
        this.acceptedSession.next();
        this.generation++;
        this.browserSelector = {browser_id: binding.browser_id, generation: binding.generation};
        this.ownedBinding = binding;
        this.revokeToken = undefined;
        this.revokeBinding = undefined;
        this.logoutCookieUncleared = false;
        this.restoreFailure = null;
        this.restoreResult = undefined;
        this.handleToken(token);
    }

    public restore(revocationToken?: Token): Observable<Token | null> {
        if (this.selectedV3) return this.selectedV3.restore();
        if (this.pendingVerification) { this.invalidateLocalSession(); return of(null); }
        if (!this.policyAllowsBinding(this.readBinding())) { this.invalidateLocalSession(); return of(null); }
        if (!revocationToken && this.pendingLogout) { this.invalidateLocalSession(); return of(null); }
        const token = this.tokenSubject.value || revocationToken;
        if (this.tokenSubject.value && !this.sameBinding(this.readBinding(), this.ownedBinding)) {
            this.invalidateLocalSession();
            return of(null);
        }
        if (token && token.expires_in > Date.now()) return of(token);
        let stored: IntendedSession | null;
        try { stored = this.parseBinding(localStorage.getItem(intendedKey)); }
        catch { this.invalidateLocalSession(); return of(null); }
        const binding = stored || (revocationToken ? this.revokeBinding : null);
        if (!binding || (token && this.subjectOf(token) !== binding.subject)) return of(null);
        if (!this.ownedBinding) this.ownedBinding = binding;
        const selector = this.browserSelector || binding;
        const generation = this.generation;
        if (!this.refreshInFlight) {
            let requestedGeneration: string | undefined;
            // Cookie rotation must never proceed without cross-tab exclusion.
            const refresh = this.cookieLock.run(() => {
                if (this.pendingVerification) return of(null);
                if (!this.policyAllowsBinding(this.readBinding())) return of(null);
                if (!revocationToken && this.pendingLogout) return of(null);
                const logoutRefresh = !!revocationToken && this.revokeToken === revocationToken && !this.tokenSubject.value && this.generation === generation + 1;
                let current: IntendedSession | null | undefined;
                try { current = this.parseBinding(localStorage.getItem(intendedKey)) || (logoutRefresh ? this.revokeBinding : null); }
                catch { return of(null); }
                if (!current || current.subject !== binding.subject || current.browser_id !== binding.browser_id || (generation !== this.generation && !logoutRefresh)) return of(null);
                requestedGeneration = current.generation;
                this.refreshOwnsLock = true;
                return this.http.post<Token | ContinuedBrowserSession>(this.host.browserSessionEndpoint('refresh'), {browser_id: current.browser_id, generation: current.generation}, {withCredentials: true}).pipe(finalize(() => this.refreshOwnsLock = false));
            });
            this.refreshInFlight = refresh.pipe(
                map(restored => {
                    if (!restored) return null;
                    this.restoreFailure = null;
                    const nextSelector = this.selectorOf(restored);
                    if ((!nextSelector || nextSelector.browser_id !== selector.browser_id) ||
                        this.subjectOf(restored) !== binding.subject || !this.policyAllowsBinding({subject: binding.subject, ...nextSelector})) {
                        if (generation === this.generation) {
                            this.tokenSubject.next(null);
                            this.restoreResult = of(null);
                        }
                        return null;
                    }
                    if (generation === this.generation) {
                        const current = this.readBinding();
                        if (!current || current.subject !== binding.subject || current.browser_id !== binding.browser_id || current.generation !== requestedGeneration) return null;
                        try { localStorage.setItem(intendedKey, JSON.stringify({subject: binding.subject, ...nextSelector})); }
                        catch { this.tokenSubject.next(null); return null; }
                        this.browserSelector = nextSelector;
                        this.ownedBinding = {subject: binding.subject, ...nextSelector};
                    }
                    return restored;
                }),
                catchError((error: unknown) => {
                    if (error instanceof AuthCookieLockUnavailableError) this.restoreFailure = 'lock-unavailable';
                    else if (!(error instanceof HttpErrorResponse) || error.status !== 401) this.restoreFailure = 'temporarily-unavailable';
                    if (error instanceof HttpErrorResponse && error.status === 401 && generation === this.generation) {
                        this.restoreFailure = null;
                        this.tokenSubject.next(null);
                        this.restoreResult = of(null);
                    }
                    return of(null);
                }),
                finalize(() => this.refreshInFlight = undefined),
                shareReplay({bufferSize: 1, refCount: false}),
            );
        }
        return this.refreshInFlight.pipe(map(restored => {
            if (generation !== this.generation) return null;
            const current = this.tokenSubject.value;
            if (current && restored && (!this.subjectOf(current) || this.subjectOf(current) !== this.subjectOf(restored))) {
                this.tokenSubject.next(null);
                this.restoreResult = of(null);
                return null;
            }
            if (restored && this.tokenSubject.value !== restored) this.handleToken(restored);
            return restored;
        }));
    }

    public logout(revoke = true): Observable<void> {
        if (this.selectedV3) return this.selectedV3.logout(revoke);
        if (this.pendingVerification) return throwError(() => new Error(pendingVerificationMessage));
        if (revoke && this.logoutCookieUncleared) return throwError(() => new LogoutCookieUnclearedError());
        if (revoke && !this.tokenSubject.value && this.pendingLogout) return this.retryPendingLogout();
        const token = this.tokenSubject.value || this.revokeToken;
        const selector = this.browserSelector || this.ownedBinding || this.readBinding() || undefined;
        this.revokeBinding = this.ownedBinding || this.revokeBinding || (revoke ? this.readBinding() || undefined : undefined);
        const needsRefresh = !!(revoke && token && token.expires_in <= Date.now());
        if (revoke) this.revokeToken = token || undefined;
        const pending = this.refreshInFlight;
        const ownedBinding = this.ownedBinding || this.revokeBinding;
        let reserved: PendingLogout | undefined;
        let reservationError: Error | undefined;
        // An active refresh still holds the shared lock. Persist the recovery
        // intent before its response can be lost or the page can disappear.
        if (revoke && pending && this.refreshOwnsLock) {
            try {
                if (!ownedBinding || !this.sameBinding(this.parseBinding(localStorage.getItem(intendedKey)), ownedBinding) || localStorage.getItem(pendingLogoutKey)) {
                    throw new Error('Browser session changed');
                }
                const bytes = crypto.getRandomValues(new Uint8Array(32));
                const receipt = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
                reserved = {...ownedBinding, receipt};
                localStorage.setItem(pendingLogoutKey, JSON.stringify(reserved));
            } catch { reservationError = new Error('Unable to preserve pending sign out'); }
        }
        this.generation++;
        const logoutGeneration = this.generation;
        this.ownedBinding = undefined;
        this.tokenSubject.next(null);
        this.restoreResult = of(null);
        if (reservationError) return throwError(() => reservationError);
        const result = (pending || of(null)).pipe(switchMap(rotated => {
            if (revoke && pending && !rotated && reserved) return this.retryPendingLogout();
            if (revoke && pending && needsRefresh && !rotated) {
                if (typeof navigator === 'undefined' || typeof navigator.locks?.request !== 'function') return throwError(() => new AuthCookieLockUnavailableError());
                return throwError(() => new Error('Unable to refresh session for logout'));
            }
            if (rotated && token && (!this.subjectOf(token) || this.subjectOf(token) !== this.subjectOf(rotated))) {
                return throwError(() => new Error('Session identity changed during logout'));
            }
            if (!revoke) return this.cookieLock.run(() => this.pendingVerification ? throwError(() => new Error(pendingVerificationMessage)) : this.removeOwnedBinding(ownedBinding));
            const current = rotated || token;
            const revokeSelector = rotated ? this.selectorOf(rotated) : selector;
            if (!revokeSelector || revokeSelector.browser_id !== selector?.browser_id) return throwError(() => new Error('Browser session unavailable'));
            if (this.generation === logoutGeneration) {
                this.revokeToken = rotated ? {...rotated, expires_in: Date.now() + rotated.expires_in * 1000} : current || undefined;
                this.browserSelector = revokeSelector;
            }
            return this.cookieLock.run(() => {
                if (this.pendingVerification) return throwError(() => new Error(pendingVerificationMessage));
                let pendingBinding: PendingLogout | undefined;
                try {
                    const existing = localStorage.getItem(pendingLogoutKey);
                    const intended = localStorage.getItem(intendedKey);
                    if (!ownedBinding || (existing && !this.samePending(this.parsePendingLogout(existing), reserved)) ||
                        (intended && !this.sameBinding(this.parseBinding(intended), ownedBinding)) || (!intended && !existing)) {
                        return throwError(() => new Error('Browser session changed'));
                    }
                    const bytes = crypto.getRandomValues(new Uint8Array(32));
                    const receipt = reserved?.receipt || btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
                    pendingBinding = {...ownedBinding, ...revokeSelector, receipt};
                    localStorage.setItem(pendingLogoutKey, JSON.stringify(pendingBinding));
                    this.revokeBinding = pendingBinding;
                } catch { return throwError(() => new Error('Browser session storage unavailable')); }
                if (!current || (needsRefresh && !rotated)) return this.sendPendingLogout(pendingBinding);
                return of(current).pipe(
                    switchMap(refreshed => {
                        const next = this.selectorOf(refreshed);
                        const intended = localStorage.getItem(intendedKey);
                        if (!next || next.browser_id !== revokeSelector.browser_id || this.subjectOf(refreshed) !== ownedBinding?.subject ||
                            (intended && !this.sameBinding(this.parseBinding(intended), ownedBinding)) || !this.samePending(this.parsePendingLogout(localStorage.getItem(pendingLogoutKey)), pendingBinding)) {
                            return throwError(() => new Error('Session identity changed during logout'));
                        }
                        pendingBinding = {...ownedBinding, ...next, receipt: pendingBinding!.receipt};
                        try { localStorage.setItem(pendingLogoutKey, JSON.stringify(pendingBinding)); }
                        catch { return throwError(() => new Error('Browser session storage unavailable')); }
                        this.revokeBinding = pendingBinding;
                        if (this.generation === logoutGeneration) {
                            this.revokeToken = refreshed === current ? current : {...refreshed, expires_in: Date.now() + refreshed.expires_in * 1000};
                            this.browserSelector = next;
                        }
                        const headers = new HttpHeaders().set('Authorization', refreshed.token_type.concat(' ', refreshed.access_token));
                        return this.removeOwnedBinding(ownedBinding).pipe(
                            switchMap(() => this.http.post<void>(this.host.browserSessionEndpoint('logout'), {...next, receipt: pendingBinding!.receipt}, {withCredentials: true, headers})),
                            tap(() => this.clearPendingLogout(pendingBinding)),
                        );
                    }),
                );
            }).pipe(
                tap(() => { if (this.generation === logoutGeneration) { this.revokeToken = undefined; this.revokeBinding = undefined; this.browserSelector = undefined; } }),
                catchError((error: HttpErrorResponse) => {
                    const confirmed = (error.status === 409 && error.error?.error === 'sessions revoked; refresh cookie ownership mismatch') ||
                        (error.status === 500 && error.error?.error === 'sessions revoked; could not verify refresh cookie');
                    if (!confirmed) return throwError(() => error);
                    if (this.generation === logoutGeneration) {
                        this.revokeToken = undefined;
                        this.logoutCookieUncleared = true;
                        this.restoreResult = of(null);
                    }
                    return throwError(() => new LogoutCookieUnclearedError());
                }),
            );
        }));
        // Once started, local invalidation must outlive a cancelled HTTP request or guard.
        return result.pipe(shareReplay({bufferSize: 1, refCount: false}));
    }

    public profile(): Observable<Profile> { return this.http.get<Profile>(this.host.authEndpoint('profile')); }

    // Storage failures and malformed intents fail closed: neither restores nor new sessions may proceed.
    public get pendingLogout(): boolean {
        if (this.selectedV3) return this.selectedV3.pendingPurpose === 'logout';
        try { return localStorage.getItem(pendingLogoutKey) !== null; } catch { return true; }
    }

    public get pendingVerification(): boolean {
        if (this.selectedV3) return this.selectedV3.pendingPurpose === 'otp';
        try { return localStorage.getItem(pendingVerificationKey) !== null; } catch { return true; }
    }

    public get requiresExplicitSession(): boolean {
        if (this.selectedV3) return false;
        try { return localStorage.getItem(explicitOtpPolicyKey) !== null; } catch { return true; }
    }

    /** Explicitly abandon uncertain OTP without claiming it was fenced or signed out. */
    public chooseIndependentPassword(): Observable<void> {
        if (this.selectedV3) return throwError(() => new Error('Confirm the interrupted verification first'));
        return defer(() => {
            let expected: string | null;
            try { expected = localStorage.getItem(pendingVerificationKey); }
            catch { return throwError(() => new Error('Unable to preserve secure sign-in state')); }
            const intent = this.parsePendingVerification(expected);
            if (!expected || !intent) return throwError(() => new Error('Sign-in recovery unavailable'));
            return this.cookieLock.run(() => {
                try {
                    if (this.host.isAdminHost() || this.pendingLogout || localStorage.getItem(pendingVerificationKey) !== expected) throw new Error('Sign-in state changed');
                    const policyRaw = localStorage.getItem(explicitOtpPolicyKey);
                    const policy = policyRaw ? this.parseExplicitPolicy(policyRaw) : null;
                    if ((policyRaw !== null && !policy) || policy?.pending_binding) throw new Error('Local sign-in state unavailable');
                    let bindingRaw = localStorage.getItem(intendedKey);
                    const binding = this.parseBinding(bindingRaw);
                    if (bindingRaw && !binding) throw new Error('Local sign-in state unavailable');
                    // The pending intent is the write-ahead record. Remove only
                    // its exact result before publishing the policy. This does
                    // not fence older clients that can write it again: rollout
                    // also requires coordinated upgrade and server enforcement.
                    if (binding && this.sameBinding(binding, intent.result_binding)) {
                        if (localStorage.getItem(pendingVerificationKey) !== expected || localStorage.getItem(intendedKey) !== bindingRaw) throw new Error('Sign-in state changed');
                        localStorage.removeItem(intendedKey);
                        bindingRaw = null;
                    }
                    this.setExplicitPolicy(null);
                    const explicitRaw = JSON.stringify({allowed_binding: null});
                    if (this.pendingLogout || localStorage.getItem(explicitOtpPolicyKey) !== explicitRaw || localStorage.getItem(pendingVerificationKey) !== expected ||
                        localStorage.getItem(intendedKey) !== bindingRaw) throw new Error('Sign-in state changed');
                    this.invalidateLocalSession();
                    if (this.pendingLogout || localStorage.getItem(pendingVerificationKey) !== expected || localStorage.getItem(explicitOtpPolicyKey) !== explicitRaw ||
                        localStorage.getItem(intendedKey) !== bindingRaw) throw new Error('Sign-in state changed');
                    localStorage.removeItem(pendingVerificationKey);
                    if (localStorage.getItem(pendingVerificationKey) !== null || localStorage.getItem(explicitOtpPolicyKey) !== explicitRaw) throw new Error('Sign-in state changed');
                    return of(void 0);
                } catch { return throwError(() => new Error('Could not safely continue to password sign-in')); }
            }).pipe(timeout({first: 35_000}));
        });
    }

    public recoverPendingVerification(): Observable<VerificationRecoveryOutcome> {
        if (this.selectedV3) return this.selectedV3.recoverOtp().pipe(catchError(error => {
            if (error instanceof HttpErrorResponse && error.status === 409 && error.error?.reason === 'challenge_not_expired') {
                const retry = Number(error.headers.get('Retry-After'));
                throw new VerificationRestartPendingError(Number.isInteger(retry) && retry >= 1 && retry <= 660 ? retry : undefined);
            }
            throw error;
        }));
        this.clearLoginCodeRetry();
        this.legacyVerificationForget = undefined;
        return this.cookieLock.run(() => {
            let raw: string | null;
            let intent: PendingVerification | null;
            let policyRaw: string | null;
            try {
                raw = localStorage.getItem(pendingVerificationKey);
                intent = this.parsePendingVerification(raw);
                policyRaw = localStorage.getItem(explicitOtpPolicyKey);
                if (policyRaw !== null && !this.parseExplicitPolicy(policyRaw)) throw new Error('Invalid sign-in policy');
            } catch { return throwError(() => new Error('Sign-in recovery storage unavailable')); }
            if (!raw || !intent) return throwError(() => new Error('Sign-in recovery unavailable'));
            const generation = this.generation;
            const revision = this.storageRevision;
            const fence = this.http.post<void>(this.host.browserSessionEndpoint('login/code/fence'), {challenge_id: intent.challenge_id, device_id: intent.device_id}, {withCredentials: true, observe: 'response'}).pipe(
                timeout({first: verificationTimeoutMs}),
                map(response => {
                    if (response.status !== 204) throw new Error('Sign-in recovery unconfirmed');
                    return 'fenced' as const;
                }),
                catchError(() => {
                    if (localStorage.getItem(pendingVerificationKey) !== raw) return throwError(() => new Error('Sign-in recovery changed'));
                    return this.http.post<void>(this.host.browserSessionEndpoint('login/code/restart'), {challenge_id: intent.challenge_id}, {withCredentials: true, observe: 'response'}).pipe(
                        timeout({first: verificationTimeoutMs}),
                        map(response => {
                            if (response.status !== 204) throw new Error('Sign-in restart unconfirmed');
                            return 'restart-safe' as const;
                        }),
                        catchError((error: unknown) => {
                            if (error instanceof HttpErrorResponse && error.status === 409) {
                                const value = Number(error.headers.get('Retry-After'));
                                return throwError(() => new VerificationRestartPendingError(Number.isInteger(value) && value > 0 && value <= 3600 ? value : undefined));
                            }
                            return throwError(() => error);
                        }),
                    );
                }),
            );
            return fence.pipe(
                map(outcome => {
                    try {
                        if (this.pendingLogout || generation !== this.generation || revision !== this.storageRevision || localStorage.getItem(explicitOtpPolicyKey) !== policyRaw || localStorage.getItem(pendingVerificationKey) !== raw) throw new Error('Sign-in recovery changed');
                        const bindingRaw = localStorage.getItem(intendedKey);
                        const binding = this.parseBinding(bindingRaw);
                        if (bindingRaw !== null && !binding) throw new Error('Browser session changed');
                        if (binding && !this.sameBinding(binding, intent.pre_binding) && !this.sameBinding(binding, intent.result_binding)) {
                            if (outcome === 'fenced' && !intent.result_binding && bindingRaw) {
                                this.legacyVerificationForget = {intentRaw: raw, bindingRaw, policyRaw};
                                throw new LegacyVerificationBindingConflictError('A different local sign-in requires explicit confirmation');
                            }
                            throw new Error('Browser session changed');
                        }
                        this.setExplicitPolicy(null);
                        if (localStorage.getItem(pendingVerificationKey) !== raw || localStorage.getItem(intendedKey) !== bindingRaw) throw new Error('Browser session changed');
                        if (binding && this.sameBinding(binding, intent.result_binding)) localStorage.removeItem(intendedKey);
                        if (localStorage.getItem(pendingVerificationKey) !== raw) throw new Error('Sign-in recovery changed');
                        localStorage.removeItem(pendingVerificationKey);
                        this.invalidateLocalSession();
                        return outcome;
                    } catch (error) {
                        if (error instanceof LegacyVerificationBindingConflictError) throw error;
                        throw new Error('Sign-in recovery could not be completed');
                    }
                }),
            );
        });
    }

    /** Only available after this page observed a successful fence for a legacy intent. */
    public forgetLegacyVerificationBinding(): Observable<void> {
        if (this.selectedV3) return throwError(() => new Error('Legacy verification recovery is disabled'));
        const confirmation = this.legacyVerificationForget;
        this.legacyVerificationForget = undefined;
        if (!confirmation) return throwError(() => new Error('Confirm sign-in recovery first'));
        return this.cookieLock.run(() => {
            try {
                const raw = localStorage.getItem(pendingVerificationKey);
                const intent = this.parsePendingVerification(raw);
                if (this.pendingLogout || raw !== confirmation.intentRaw || !intent || intent.result_binding ||
                    localStorage.getItem(intendedKey) !== confirmation.bindingRaw || localStorage.getItem(explicitOtpPolicyKey) !== confirmation.policyRaw || !this.parseBinding(confirmation.bindingRaw)) {
                    return throwError(() => new Error('Local sign-in changed; retry recovery'));
                }
                this.setExplicitPolicy(null);
                if (localStorage.getItem(pendingVerificationKey) !== raw || localStorage.getItem(intendedKey) !== confirmation.bindingRaw) return throwError(() => new Error('Local sign-in changed; retry recovery'));
                localStorage.removeItem(intendedKey);
                if (localStorage.getItem(pendingVerificationKey) !== raw) return throwError(() => new Error('Sign-in recovery changed'));
                localStorage.removeItem(pendingVerificationKey);
                this.invalidateLocalSession();
                return of(void 0);
            } catch { return throwError(() => new Error('Unable to forget local sign-in')); }
        });
    }

    public retryPendingLogout(): Observable<void> {
        if (this.selectedV3) return this.selectedV3.retryLogout();
        if (this.pendingVerification) return throwError(() => new Error(pendingVerificationMessage));
        return this.cookieLock.run(() => {
            if (this.pendingVerification) return throwError(() => new Error(pendingVerificationMessage));
            let binding: PendingLogout | null;
            try { binding = this.parsePendingLogout(localStorage.getItem(pendingLogoutKey)); }
            catch { return throwError(() => new Error('Browser session storage unavailable')); }
            if (!binding) return throwError(() => new Error('Pending sign out unavailable'));
            const intended = this.readBinding();
            if (intended && !this.sameBinding(intended, binding)) return throwError(() => new Error('Browser session changed'));
            return this.sendPendingLogout(binding);
        });
    }

    private sendPendingLogout(binding: PendingLogout): Observable<void> {
        return this.http.post<void>(this.host.browserSessionEndpoint('logout/retry'), binding, {withCredentials: true}).pipe(
            switchMap(() => this.samePending(this.parsePendingLogout(localStorage.getItem(pendingLogoutKey)), binding)
                ? this.removeOwnedBinding(binding) : throwError(() => new Error('Pending sign out changed'))),
            tap(() => this.clearPendingLogout(binding)),
        );
    }

    private clearPendingLogout(binding: PendingLogout | undefined): void {
        try {
            const current = this.parsePendingLogout(localStorage.getItem(pendingLogoutKey));
            if (!this.sameBinding(current, binding) || current?.receipt !== binding?.receipt) throw new Error('Pending sign out changed');
            localStorage.removeItem(pendingLogoutKey);
        } catch { throw new Error('Browser session storage unavailable'); }
    }

    // Explicitly abandon an unconfirmed operation, never claim that sessions were revoked.
    public abandonPendingLogout(): Observable<void> {
        if (this.selectedV3) return throwError(() => new Error('Confirm the interrupted sign out first'));
        if (this.pendingVerification) return throwError(() => new Error(pendingVerificationMessage));
        return this.cookieLock.run(() => {
            if (this.pendingVerification) return throwError(() => new Error(pendingVerificationMessage));
            try {
                const raw = localStorage.getItem(pendingLogoutKey);
                if (raw === null) return throwError(() => new Error('Pending sign out unavailable'));
                const binding = this.parsePendingLogout(raw);
                const intended = localStorage.getItem(intendedKey);
                if (localStorage.getItem(pendingLogoutKey) !== raw) return throwError(() => new Error('Pending sign out changed'));
                if (intended && binding && this.sameBinding(this.parseBinding(intended), binding)) localStorage.removeItem(intendedKey);
                localStorage.removeItem(pendingLogoutKey);
                this.invalidateLocalSession();
                return of(void 0);
            } catch { return throwError(() => new Error('Browser session storage unavailable')); }
        });
    }

    private parsePendingLogout(raw: string | null): PendingLogout | null {
        const binding = this.parseBinding(raw);
        if (!binding || !raw) return null;
        try {
            const value: unknown = JSON.parse(raw);
            if (typeof value !== 'object' || value === null || !('receipt' in value) || typeof value.receipt !== 'string' || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value.receipt)) return null;
            return {...binding, receipt: value.receipt};
        } catch { return null; }
    }

    private samePending(a: PendingLogout | null | undefined, b: PendingLogout | null | undefined): boolean {
        return this.sameBinding(a, b) && a?.receipt === b?.receipt;
    }

    public updateProfile(update: ProfileUpdate): Observable<Profile> {
        return this.http.patch<Profile>(this.host.authEndpoint('profile'), update);
    }

    public mediaPolicy(): Observable<{giphy_enabled: boolean}> {
        return this.http.get<{giphy_enabled: boolean}>(this.host.authEndpoint('media-policy'));
    }

    public activate(token: string): Observable<{status: string}> {
        return this.http.post<{status: string}>(this.host.authEndpoint('activate'), {}, {params: {token}});
    }

    public setupPassword(token: string, password: string): Observable<PasswordSetupOutcome> {
        if (this.selectedV3) {
            if (this.host.isAdminHost()) return throwError(() => new PasswordSetupHostError());
            return this.selectedV3.setup({setupToken: token, password, deviceId: getDeviceID(), deviceName: 'Browser'}).pipe(
                map(() => ({status: 'password_set' as const, sessionAccepted: true})),
            );
        }
        return new Observable<PasswordSetupOutcome>(subscriber => {
            if (this.host.isAdminHost()) {
                subscriber.error(new PasswordSetupHostError());
                return;
            }
            let interested = true;
            const request = {token, password, device_id: getDeviceID(), device_name: 'Browser'};
            const operation = this.cookieLock.run(() => {
                if (!interested) return throwError(() => new Error('Password setup cancelled'));
                if (this.pendingVerification) return throwError(() => new Error(pendingVerificationMessage));
                if (this.pendingLogout) return throwError(() => new Error('Complete the pending sign out first'));
                let policyRaw: string | null;
                let bindingRaw: string | null;
                let previous: IntendedSession | null;
                try {
                    this.repairIndependentPolicy();
                    policyRaw = localStorage.getItem(explicitOtpPolicyKey);
                    bindingRaw = localStorage.getItem(intendedKey);
                    previous = this.parseBinding(bindingRaw);
                    if ((policyRaw !== null && !this.parseExplicitPolicy(policyRaw)) || (bindingRaw !== null && !previous)) throw new Error('Invalid sign-in state');
                } catch { return throwError(() => new Error('Local sign-in state changed')); }
                const generation = this.generation;
                const revision = this.storageRevision;
                const current = () => interested && generation === this.generation && revision === this.storageRevision && !this.pendingVerification && !this.pendingLogout;
                return this.http.post<unknown>(this.host.activationSetupEndpoint(), request, {withCredentials: true}).pipe(
                    timeout({first: verificationTimeoutMs}),
                    map(parseActivationSetupSession),
                    map(session => {
                        let committing = false;
                        try {
                            if (!current() || localStorage.getItem(explicitOtpPolicyKey) !== policyRaw || localStorage.getItem(intendedKey) !== bindingRaw) throw new Error('Sign-in state changed');
                            committing = true;
                            this.commitIndependentToken(session, policyRaw, previous, current, true);
                            return {status: 'password_set' as const, sessionAccepted: true};
                        } catch {
                            if (committing && generation === this.generation && revision === this.storageRevision) this.invalidateLocalSession();
                            return {status: 'password_set' as const, sessionAccepted: false};
                        }
                    }),
                );
            }).pipe(shareReplay({bufferSize: 1, refCount: false}));
            const subscription = operation.subscribe(subscriber);
            return () => { interested = false; subscription.unsubscribe(); };
        });
    }

    public defaultAuthenticatedRoute(): string {
        return this.host.defaultAuthenticatedRoute();
    }

    private handleToken(token: Token): void {
        if (!token) {
            return;
        }

        const expirationDate = new Date(new Date().getTime() + (+token.expires_in * 1000));
        token.expires_in = expirationDate.getTime();

        this.tokenSubject.next(token);
    }

    private subjectOf(token: Token): string | null {
        try {
            const payload = token.access_token.split('.')[1];
            if (!payload) return null;
            const claims: unknown = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
            if (typeof claims !== 'object' || claims === null || !('sub' in claims)) return null;
            return typeof claims.sub === 'string' && claims.sub.length > 0 ? claims.sub : null;
        } catch {
            return null;
        }
    }

    private readBinding(): IntendedSession | null {
        try {
            return this.parseBinding(localStorage.getItem(intendedKey));
        } catch { return null; }
    }

    private parseBinding(raw: string | null): IntendedSession | null {
        try {
            if (!raw) return null;
            const value: unknown = JSON.parse(raw);
            if (typeof value !== 'object' || value === null || !('subject' in value) || !('browser_id' in value) || !('generation' in value)) return null;
            if (typeof value.subject !== 'string' || !value.subject || typeof value.browser_id !== 'string' || !value.browser_id || typeof value.generation !== 'string' || !value.generation) return null;
            return {subject: value.subject, browser_id: value.browser_id, generation: value.generation};
        } catch { return null; }
    }

    private sameBinding(a: IntendedSession | null | undefined, b: IntendedSession | null | undefined): boolean {
        return !!a && !!b && a.subject === b.subject && a.browser_id === b.browser_id && a.generation === b.generation;
    }

    private matchesStoredBinding(expected: IntendedSession | null): boolean {
        try {
            const raw = localStorage.getItem(intendedKey);
            if (raw === null) return expected === null;
            const current = this.parseBinding(raw);
            return !!current && this.sameBinding(current, expected);
        } catch { return false; }
    }

    private policyAllowsBinding(binding: IntendedSession | null | undefined): boolean {
        try {
            const raw = localStorage.getItem(explicitOtpPolicyKey);
            if (raw === null) return true;
            const policy = this.parseExplicitPolicy(raw);
            if (policy?.pending_binding) return false;
            const allowed = policy?.allowed_binding;
            return this.sameBinding(allowed, binding);
        } catch { return false; }
    }

    private setExplicitPolicy(binding: IntendedSession | null): void {
        localStorage.setItem(explicitOtpPolicyKey, JSON.stringify({allowed_binding: binding}));
    }

    private setPolicyBindingIfRequired(binding: IntendedSession): void {
        if (this.requiresExplicitSession) {
            const raw = localStorage.getItem(explicitOtpPolicyKey);
            if (raw === null) throw new Error('Explicit sign-in policy unavailable');
            const policy = this.parseExplicitPolicy(raw);
            if (!policy || policy.pending_binding) throw new Error('Explicit sign-in policy invalid');
            this.setExplicitPolicy(binding);
        }
    }

    private parseExplicitPolicy(raw: string | null): ExplicitOtpPolicy | null {
        if (!raw) return null;
        try {
            const value: unknown = JSON.parse(raw);
            if (typeof value !== 'object' || value === null || !('allowed_binding' in value)) return null;
            const allowed = value.allowed_binding === null ? null : this.parseBinding(JSON.stringify(value.allowed_binding));
            if (value.allowed_binding !== null && !allowed) return null;
            if (!('pending_binding' in value)) return {allowed_binding: allowed};
            const pending: unknown = value.pending_binding;
            if (typeof pending !== 'object' || pending === null || !('pre_binding' in pending) || !('result_binding' in pending)) return null;
            const prior = pending.pre_binding === null ? null : this.parseBinding(JSON.stringify(pending.pre_binding));
            const result = this.parseBinding(JSON.stringify(pending.result_binding));
            if ((pending.pre_binding !== null && !prior) || !result) return null;
            return {allowed_binding: allowed, pending_binding: {pre_binding: prior, result_binding: result}};
        } catch { return null; }
    }

    /** Called under the cookie lock only for an explicitly requested new action. */
    private repairIndependentPolicy(): void {
        const raw = localStorage.getItem(explicitOtpPolicyKey);
        if (raw === null) return;
        const policy = this.parseExplicitPolicy(raw);
        if (!policy) throw new Error('Local sign-in state unavailable');
        const pending = policy.pending_binding;
        if (!pending) return;
        const bindingRaw = localStorage.getItem(intendedKey);
        const binding = this.parseBinding(bindingRaw);
        if (bindingRaw && !binding) throw new Error('Local sign-in state changed');
        if (binding && !this.sameBinding(binding, pending.pre_binding) && !this.sameBinding(binding, pending.result_binding)) throw new Error('Local sign-in state changed');
        if (localStorage.getItem(explicitOtpPolicyKey) !== raw || localStorage.getItem(intendedKey) !== bindingRaw) throw new Error('Local sign-in state changed');
        if (binding && this.sameBinding(binding, pending.result_binding)) localStorage.removeItem(intendedKey);
        if (localStorage.getItem(explicitOtpPolicyKey) !== raw) throw new Error('Local sign-in state changed');
        this.setExplicitPolicy(policy.allowed_binding);
    }

    private commitIndependentToken(token: Token | ContinuedBrowserSession, policyRaw: string | null, previous: IntendedSession | null, current: () => boolean, stageWithoutPolicy = false): void {
        const binding = this.bindingFor(token);
        const policy = policyRaw ? this.parseExplicitPolicy(policyRaw) : null;
        if ((policyRaw !== null && (!policy || policy.pending_binding)) || binding.browser_id === previous?.browser_id || binding.browser_id === policy?.allowed_binding?.browser_id ||
            !current() || localStorage.getItem(explicitOtpPolicyKey) !== policyRaw || !this.matchesStoredBinding(previous)) throw new Error('Sign-in state changed');
        let expectedPolicy = policyRaw;
        if (policy || stageWithoutPolicy) {
            expectedPolicy = JSON.stringify({allowed_binding: policy ? policy.allowed_binding : previous, pending_binding: {pre_binding: previous, result_binding: binding}});
            localStorage.setItem(explicitOtpPolicyKey, expectedPolicy);
            if (!current() || localStorage.getItem(explicitOtpPolicyKey) !== expectedPolicy || !this.matchesStoredBinding(previous)) throw new Error('Sign-in state changed');
        }
        localStorage.setItem(intendedKey, JSON.stringify(binding));
        if (!current() || localStorage.getItem(explicitOtpPolicyKey) !== expectedPolicy || !this.matchesStoredBinding(binding)) throw new Error('Sign-in state changed');
        if (policy || stageWithoutPolicy) {
            this.setExplicitPolicy(binding);
            expectedPolicy = JSON.stringify({allowed_binding: binding});
            if (!current() || localStorage.getItem(explicitOtpPolicyKey) !== expectedPolicy || !this.matchesStoredBinding(binding)) throw new Error('Sign-in state changed');
        }
        this.publishToken(token, binding);
    }

    private parsePendingVerification(raw: string | null): PendingVerification | null {
        if (!raw) return null;
        try {
            const value: unknown = JSON.parse(raw);
            if (typeof value !== 'object' || value === null || !('challenge_id' in value) || typeof value.challenge_id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.challenge_id) ||
                !('device_id' in value) || typeof value.device_id !== 'string' || value.device_id.trim() !== value.device_id || value.device_id.length < 8 || value.device_id.length > 128 || !('pre_binding' in value)) return null;
            const preBinding = value.pre_binding === null ? null : this.parseBinding(JSON.stringify(value.pre_binding));
            if (value.pre_binding !== null && !preBinding) return null;
            const resultBinding = 'result_binding' in value ? this.parseBinding(JSON.stringify(value.result_binding)) : undefined;
            if ('result_binding' in value && !resultBinding) return null;
            return {challenge_id: value.challenge_id, device_id: value.device_id, pre_binding: preBinding, ...(resultBinding ? {result_binding: resultBinding} : {})};
        } catch { return null; }
    }

    private removeOwnedBinding(owned: IntendedSession | undefined): Observable<void> {
        try {
            // Read directly so storage failure is not confused with an absent binding.
            const raw = localStorage.getItem(intendedKey);
            if (raw && this.sameBinding(this.parseBinding(raw), owned)) localStorage.removeItem(intendedKey);
            return of(void 0);
        } catch { return throwError(() => new Error('Browser session storage unavailable')); }
    }

    private invalidateLocalSession(): void {
        this.clearLoginCodeRetry();
        this.generation++;
        this.ownedBinding = undefined;
        this.browserSelector = undefined;
        this.revokeToken = undefined;
        this.revokeBinding = undefined;
        this.restoreResult = of(null);
        this.tokenSubject.next(null);
    }

    private selectorOf(token: Token | ContinuedBrowserSession): BrowserSessionSelector | undefined {
        if (!('browser_id' in token) || !('generation' in token) ||
            typeof token.browser_id !== 'string' || !token.browser_id ||
            typeof token.generation !== 'string' || !token.generation) return undefined;
        return {browser_id: token.browser_id, generation: token.generation};
    }
}

export interface ActivationSetupSession extends ContinuedBrowserSession { status: 'password_set'; }
export interface PasswordSetupOutcome { status: 'password_set'; sessionAccepted: boolean; }

interface LoginCodeRequest { email: string; device_id: string; }
type LoginCodeVerification = {challenge_id: string; code: string; device_id: string; device_name: string; mode: 'independent'};
interface ExplicitOtpPolicy { allowed_binding: IntendedSession | null; pending_binding?: {pre_binding: IntendedSession | null; result_binding: IntendedSession}; }
interface IndependentPasswordLogin extends Login { mode: 'independent'; }

function isConfirmedWrongLoginCode(error: unknown): error is HttpErrorResponse {
    if (!(error instanceof HttpErrorResponse) || error.status !== 422) return false;
    const body: unknown = error.error;
    return typeof body === 'object' && body !== null && 'error' in body && body.error === 'invalid login code' && 'reason' in body && body.reason === 'wrong_code';
}

function parseLoginCodeChallenge(value: unknown): string {
    if (typeof value !== 'object' || value === null || !('challenge_id' in value) ||
        typeof value.challenge_id !== 'string' || !value.challenge_id.trim()) throw new Error('Invalid login code response');
    return value.challenge_id;
}

function parseLoginCodeSession(value: unknown): ContinuedBrowserSession {
    if (typeof value !== 'object' || value === null || !('browser_id' in value) || typeof value.browser_id !== 'string' || !value.browser_id.trim() ||
        !('generation' in value) || typeof value.generation !== 'string' || !value.generation.trim() ||
        !('access_token' in value) || typeof value.access_token !== 'string' || !value.access_token.trim() ||
        !('token_type' in value) || value.token_type !== 'Bearer' ||
        !('expires_in' in value) || typeof value.expires_in !== 'number' || !Number.isFinite(value.expires_in) || value.expires_in <= 0) {
        throw new Error('Invalid login code session');
    }
    return {browser_id: value.browser_id, generation: value.generation, access_token: value.access_token, token_type: value.token_type, expires_in: value.expires_in};
}

function parseActivationSetupSession(value: unknown): ActivationSetupSession {
    if (typeof value !== 'object' || value === null || !('status' in value) || value.status !== 'password_set' ||
        !('browser_id' in value) || typeof value.browser_id !== 'string' || !value.browser_id.trim() ||
        !('generation' in value) || typeof value.generation !== 'string' || !value.generation.trim() ||
        !('access_token' in value) || typeof value.access_token !== 'string' || !value.access_token.trim() ||
        !('token_type' in value) || typeof value.token_type !== 'string' || value.token_type !== 'Bearer' ||
        !('expires_in' in value) || typeof value.expires_in !== 'number' || !Number.isFinite(value.expires_in) || value.expires_in <= 0) {
        throw new Error('Invalid activation setup response');
    }
    return {status: 'password_set', browser_id: value.browser_id, generation: value.generation, access_token: value.access_token, token_type: value.token_type, expires_in: value.expires_in};
}
