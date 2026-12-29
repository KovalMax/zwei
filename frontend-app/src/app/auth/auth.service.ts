import {HttpClient, HttpErrorResponse} from '@angular/common/http';
import {Injectable} from '@angular/core';
import {BehaviorSubject, Observable, catchError, map, throwError} from 'rxjs';
import {Login} from '../login/login';
import {getDeviceID} from '../login/login';
import {HostService} from './host.service';
import {BrowserV3AuthFacade} from './browser-v3-auth.facade';
import {BrowserV3Invitation, BrowserV3PendingRegistration} from './browser-v3-session.mapper';
import type {BrowserV3PendingLogout} from './browser-v3-session.service';
import {Token} from './token';
import {Profile, ProfileUpdate} from './profile.model';

export class LogoutCookieUnclearedError extends Error {
    override name = 'LogoutCookieUnclearedError';
}

export class VerificationRestartPendingError extends Error {
    override name = 'VerificationRestartPendingError';
    constructor(public readonly retryAfterSeconds?: number) { super('Sign-in restart is still pending'); }
}

export class LoginCodeWrongError extends Error {
    override name = 'LoginCodeWrongError';
}

export class PasswordSetupHostError extends Error {
    override name = 'PasswordSetupHostError';
    constructor() { super('Open the original password setup link on the chat site'); }
}

export type VerificationRecoveryOutcome = 'fenced' | 'restart-safe';
export type RestoreFailure = 'lock-unavailable' | 'temporarily-unavailable';
export interface PasswordSetupOutcome { status: 'password_set'; sessionAccepted: boolean; }

@Injectable({providedIn: 'root'})
export class AuthService {
    constructor(
        private readonly http: HttpClient,
        private readonly host: HostService,
        private readonly browser: BrowserV3AuthFacade,
    ) {}

    get token(): BehaviorSubject<Token | null> { return this.browser.token; }
    get sessionChanges() { return this.browser.sessionChanges; }
    get restoreFailure(): RestoreFailure | null { return this.browser.restoreFailure; }
    set restoreFailure(value: RestoreFailure | null) { this.browser.restoreFailure = value; }
    get pendingLogout(): boolean { return this.browser.pendingPurpose === 'logout'; }
    get pendingLogoutOperation(): BrowserV3PendingLogout | null { return this.browser.pendingLogoutOperation; }
    get logoutSessionEnded(): boolean { return this.browser.logoutSessionEnded; }
    get pendingVerification(): boolean { return this.browser.pendingPurpose === 'otp'; }
    get pendingSession(): boolean { return !!this.browser.pendingPurpose && this.browser.pendingPurpose !== 'logout' && this.browser.pendingPurpose !== 'otp'; }
    get requiresExplicitSession(): boolean { return false; }
    get maintenance(): boolean { return this.browser.maintenance; }

    login(input: Login): Observable<Token> {
        return this.browser.login({
            email: input.email,
            password: input.password,
            deviceId: input.device_id ?? getDeviceID(),
            deviceName: input.device_name,
        });
    }

    registerInvitation(command: BrowserV3Invitation): Observable<Token> {
        return this.browser.invitation(command);
    }

    registerPending(command: BrowserV3PendingRegistration): Observable<{status: 'pending'}> {
        return this.browser.registerPending(command);
    }

    requestLoginCode(email: string, deviceId: string): Observable<string> {
        return this.browser.requestCode(email, deviceId);
    }

    loginCodeAvailability(force = false): Observable<boolean> {
        return this.browser.availableCode(force);
    }

    verifyLoginCode(challengeId: string, code: string, deviceId: string): Observable<Token> {
        return this.browser.verifyCode(challengeId, code, deviceId).pipe(catchError(error => {
            if (isConfirmedWrongLoginCode(error)) return throwError(() => new LoginCodeWrongError('The code is incorrect'));
            return throwError(() => error);
        }));
    }

    canRetryLoginCode(challengeId: string): boolean {
        return this.browser.canRetryLoginCode(challengeId);
    }

    clearLoginCodeRetry(): void { this.browser.forgetChallenge(); }
    sessionIsCurrent(): boolean { return this.browser.sessionIsCurrent(); }
    restore(): Observable<Token | null> { return this.browser.restore(); }
    logout(revoke = true): Observable<void> { return this.browser.logout(revoke); }
    retryPendingLogout(expected: BrowserV3PendingLogout): Observable<void> { return this.browser.retryLogout(expected); }
    finishLogoutHere(expected: BrowserV3PendingLogout): Observable<void> { return this.browser.finishLogoutHere(expected); }
    recoverPendingVerification(): Observable<VerificationRecoveryOutcome> { return this.browser.recoverOtp(); }
    recoverPendingSession(): Observable<Token | null> { return this.browser.recoverSession(); }
    get canRestartPassword(): boolean { return this.browser.canRestartPassword; }
    restartPassword(): Observable<boolean> { return this.browser.restartPassword(); }

    profile(): Observable<Profile> { return this.http.get<Profile>(this.host.authEndpoint('profile')); }
    updateProfile(update: ProfileUpdate): Observable<Profile> {
        return this.http.patch<Profile>(this.host.authEndpoint('profile'), update);
    }
    mediaPolicy(): Observable<{giphy_enabled: boolean}> {
        return this.http.get<{giphy_enabled: boolean}>(this.host.authEndpoint('media-policy'));
    }
    activate(token: string): Observable<{status: string}> {
        return this.http.post<{status: string}>(this.host.authEndpoint('activate'), {}, {params: {token}});
    }
    resetPassword(token: string, password: string): Observable<void> {
        if (this.host.isAdminHost()) return throwError(() => new PasswordSetupHostError());
        return this.http.post<void>(`${this.host.authEndpoint('activate')}/reset`, {token, password});
    }

    setupPassword(token: string, password: string): Observable<PasswordSetupOutcome> {
        if (this.host.isAdminHost()) return throwError(() => new PasswordSetupHostError());
        return this.browser.setup({setupToken: token, password, deviceId: getDeviceID(), deviceName: 'Browser'}).pipe(
            map(() => ({status: 'password_set' as const, sessionAccepted: true})),
        );
    }
    defaultAuthenticatedRoute(): string { return this.host.defaultAuthenticatedRoute(); }
}

function isConfirmedWrongLoginCode(error: unknown): error is HttpErrorResponse {
    if (!(error instanceof HttpErrorResponse) || error.status !== 422) return false;
    const body: unknown = error.error;
    return typeof body === 'object' && body !== null && 'error' in body && body.error === 'invalid login code' &&
        'reason' in body && body.reason === 'wrong_code';
}
