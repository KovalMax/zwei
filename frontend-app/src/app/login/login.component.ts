import {ChangeDetectorRef, Component, inject, OnDestroy, OnInit} from '@angular/core';
import {FormControl, FormGroup, Validators} from '@angular/forms';
import {AuthService, LoginCodeWrongError, VerificationRestartPendingError} from '../auth/auth.service';
import {BrowserCookieLedgerError} from '../auth/browser-cookie-ledger.model';
import {BrowserAuthMaintenanceError} from '../auth/browser-v3-auth.facade';
import {BrowserV3PendingLogout, sameV3PendingLogout} from '../auth/browser-v3-session.service';
import {Router} from '@angular/router';
import {finalize, take, takeUntil} from 'rxjs/operators';
import {interval, Observable, Subject, Subscription} from 'rxjs';
import {HttpErrorResponse} from '@angular/common/http';
import {ControlsOf} from '../shared/model/controlOf';
import {getDeviceID, Login} from './login';
import {HostService} from '../auth/host.service';
import {AUTH_LOCK_RECOVERY, AuthCookieLockUnavailableError} from '../auth/auth-cookie-lock.service';
import {browserCookieCapacityMessage, browserSessionErrorMessage} from '../auth/browser-session-error';
import {ClientDiagnosticsService, diagnosticHTTPContext} from '../shared/client-diagnostics.service';

@Component({
    standalone: false,
    selector: 'app-login',
    templateUrl: './login.component.html',
    styleUrls: ['./login.component.css']
})

export class LoginComponent implements OnInit, OnDestroy {
    private readonly diagnostics = inject(ClientDiagnosticsService);
    private static readonly resendCooldownSeconds = 30;
    public isLoading = false;
    public resendCooldownSeconds = 0;
    public readonly isAdminHost: boolean;
    public readonly lockRecovery = typeof navigator === 'undefined' || typeof navigator.locks?.request !== 'function' ? AUTH_LOCK_RECOVERY : '';
    public get restoreFailure() { return this.client.restoreFailure; }
    public get pendingLogout() { return this.client.pendingLogout; }
    public get pendingLogoutOperation() { return this.client.pendingLogoutOperation; }
    public get logoutSessionEnded(): boolean { return this.client.logoutSessionEnded; }
    public get retryLogoutMessage(): string {
        const state = this.logoutRecoveryState;
        if (state === 'retry_failed') return 'Could not confirm sign out. Try again.';
        if (state) return 'Sign out is not complete.';
        return 'Sign out is not complete. Retry before signing in or restoring a session.';
    }
    public get finishLogoutMessage(): string {
        const state = this.logoutRecoveryState;
        if (state !== 'receipt_unavailable' && state !== 'local_failed') return '';
        const explanation = 'The account-wide sign out could not be confirmed. Finish signing out here to end this session. Other sessions may remain active.';
        return state === 'local_failed' ? 'Could not confirm local sign out. ' + explanation : explanation;
    }
    private get logoutRecoveryState() {
        const recovery = this.logoutRecovery;
        return recovery && sameV3PendingLogout(this.pendingLogoutOperation, recovery.operation) ? recovery.state : undefined;
    }
    public get pendingVerification() { return this.client.pendingVerification; }
    public get canRetryCode() { return this.mode === 'code' && !!this.challengeId && this.client.canRetryLoginCode(this.challengeId); }
    public get requiresExplicitSession() { return this.client.requiresExplicitSession; }
    public get maintenance(): boolean { return this.client.maintenance; }
    public get pendingSession(): boolean { return this.client.pendingSession; }
    public get canRestartPassword(): boolean { return this.client.canRestartPassword; }
    public sessionNotice = '';
    public verificationRecoveryError = '';
    public verificationRecovered = '';
    public logoutRecoveryInFlight = false;
    private logoutRecovery?: {
        operation: BrowserV3PendingLogout;
        state: 'retry_failed' | 'receipt_unavailable' | 'local_failed';
    };
    public errorMessage = '';
    public loginForm: FormGroup<ControlsOf<Login>>;
    public readonly codeForm = new FormGroup({code: new FormControl('', {nonNullable: true, validators: [Validators.required, Validators.pattern(/^[0-9]{8}$/)]})});
    public mode: 'email' | 'code' | 'password';
    public codeAvailability: 'checking' | 'enabled' | 'disabled' | 'error';
    public verificationInFlight = false;
    public verificationRecoveryInFlight = false;
    private challengeId = '';
    private readonly destroyed = new Subject<void>();
    private resendCooldownSubscription?: Subscription;

    constructor(
        private client: AuthService,
        private router: Router,
        private changeDetector: ChangeDetectorRef,
        host: HostService,
    ) {
        this.isAdminHost = host.isAdminHost();
        this.mode = this.isAdminHost ? 'password' : 'email';
        this.codeAvailability = this.isAdminHost ? 'disabled' : 'checking';
        this.loginForm = new FormGroup<ControlsOf<Login>>({
            email: new FormControl(
                '',
                {
                    validators: [Validators.required, Validators.email],
                    nonNullable: true
                }
            ),
            password: new FormControl(
                '',
                {
                    validators: [Validators.required],
                    nonNullable: true
                }
            )
        });
    }

    public ngOnInit(): void {
        if (!this.isAdminHost && !this.availabilityRequested) this.checkCodeAvailability();
    }

    public checkCodeAvailability(retry = false): void {
        if (this.isAdminHost || this.codeAvailability === 'checking' && this.availabilityRequested) return;
        this.availabilityRequested = true;
        this.codeAvailability = 'checking';
        this.client.loginCodeAvailability(retry).pipe(takeUntil(this.destroyed), finalize(() => this.changeDetector.markForCheck())).subscribe({
            next: enabled => {
                this.codeAvailability = enabled ? 'enabled' : 'disabled';
                if (!enabled) this.mode = 'password';
            },
            error: () => { this.codeAvailability = 'error'; this.mode = 'password'; },
        });
    }

    private availabilityRequested = false;

    public onSubmit(): void {
        if (this.maintenance || this.pendingSession || this.pendingLogout || (this.pendingVerification && !this.canRetryCode) || this.isLoading) return;
        if (this.mode === 'email' && this.resendCooldownSeconds > 0) return;
        if (this.mode !== 'password' && this.codeAvailability !== 'enabled') return;
        if (this.mode === 'email') {
            this.requestCode();
            return;
        }
        if (this.mode === 'code') {
            if (this.codeForm.invalid || !this.challengeId) return;
            this.isLoading = true;
            this.verificationInFlight = true;
            this.errorMessage = '';
            const report = this.diagnostics.beginAttempt();
            const subscription = this.client.verifyLoginCode(this.challengeId, this.codeForm.controls.code.value, getDeviceID())
                .pipe(takeUntil(this.destroyed), finalize(() => { this.isLoading = false; this.verificationInFlight = false; this.changeDetector.markForCheck(); }))
                .subscribe({
                    next: () => { this.clearCode(); void this.router.navigate([this.client.defaultAuthenticatedRoute()]); },
                    error: (error: unknown) => {
                        report('email_code_verify', 'submit_failed', ...diagnosticHTTPContext(error));
                        if (error instanceof LoginCodeWrongError) { this.errorMessage = 'The code is incorrect. Try again.'; this.changeDetector.markForCheck(); }
                        else this.showError(this.codeErrorMessage(error, 'verify'));
                    },
                });
            return;
        }
        if (this.loginForm.invalid) {
            return;
        }

        this.errorMessage = '';
        this.isLoading = true;
        const report = this.diagnostics.beginAttempt();
        this.client
            .login({
                ...this.loginForm.getRawValue(),
                device_id: getDeviceID(),
                device_name: 'Browser',
            })
            .pipe(takeUntil(this.destroyed), finalize(() => {
                this.isLoading = false;
                this.changeDetector.markForCheck();
            }))
            .subscribe({
                next: () => {
                    this.errorMessage = '';
                    void this.router.navigate([this.client.defaultAuthenticatedRoute()]);
                },
                error: (error: unknown) => {
                    report('password_sign_in', 'submit_failed', ...diagnosticHTTPContext(error));
                    // The recovery notice already explains an interrupted submission.
                    // Keep specific server guidance (capacity, upgrade, maintenance).
                    if (this.pendingSession && error instanceof HttpErrorResponse && error.status === 0) return;
                    this.showError(this.loginErrorMessage(error));
                },
            });
    }

    public requestCode(): void {
        if (this.maintenance || this.pendingSession || this.isLoading || this.pendingLogout || this.pendingVerification || this.resendCooldownSeconds > 0 || this.codeAvailability !== 'enabled' || this.email.invalid) return;
        this.errorMessage = '';
        this.isLoading = true;
        const report = this.diagnostics.beginAttempt();
        this.client.requestLoginCode(this.email.value, getDeviceID())
            .pipe(takeUntil(this.destroyed), finalize(() => { this.isLoading = false; this.changeDetector.markForCheck(); }))
            .subscribe({
                next: challenge => {
                    this.startResendCooldown(LoginComponent.resendCooldownSeconds);
                    this.challengeId = challenge;
                    this.codeForm.reset();
                    this.verificationRecovered = '';
                    this.mode = 'code';
                },
                error: (error: unknown) => {
                    report('email_code_request', 'submit_failed', ...diagnosticHTTPContext(error));
                    if (error instanceof HttpErrorResponse && error.status === 429) {
                        const retryAfter = Number(error.headers.get('Retry-After'));
                        if (Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= 3600) this.startResendCooldown(retryAfter);
                    }
                    this.showError(this.codeErrorMessage(error, 'request'));
                },
            });
    }

    public changeMode(mode: 'email' | 'password'): void {
        if (this.isLoading || this.pendingVerification || (mode === 'email' && this.codeAvailability !== 'enabled')) return;
        this.clearCode();
        this.password.reset();
        this.errorMessage = '';
        this.mode = mode;
    }

    public recoverVerification(): void {
        if (this.isLoading) return;
        this.isLoading = true;
        this.verificationRecoveryInFlight = true;
        this.verificationRecoveryError = '';
        this.client.recoverPendingVerification().pipe(finalize(() => {
            this.isLoading = false;
            this.verificationRecoveryInFlight = false;
            this.changeDetector.markForCheck();
        })).subscribe({
            next: outcome => this.finishVerificationRecovery(outcome === 'fenced'
                ? 'The interrupted verification was fenced. Prior sessions may still be active. Choose a sign-in method to continue.'
                : 'You can request a new code. The interrupted sign-in may still have created a session; this did not sign it out.'),
            error: (error: unknown) => {
                this.verificationRecoveryError = error instanceof AuthCookieLockUnavailableError ? error.message
                    : error instanceof VerificationRestartPendingError
                        ? `The server is still checking the interrupted sign-in. Retry${error.retryAfterSeconds ? ` after ${error.retryAfterSeconds} ${error.retryAfterSeconds === 1 ? 'second' : 'seconds'}` : ' shortly'}.`
                    : error instanceof HttpErrorResponse && error.status === 401
                        ? 'Recovery could not be confirmed. Browser proof may be missing or expired; prior sessions may still be active.'
                        : 'Recovery could not be confirmed. Check your connection and retry; prior sessions may still be active.';
            },
        });
    }

    public restartPassword(): void {
        if (!this.pendingSession || !this.canRestartPassword || this.isLoading || this.maintenance) return;
        this.isLoading = true;
        this.errorMessage = this.sessionNotice = '';
        this.client.restartPassword().pipe(takeUntil(this.destroyed), finalize(() => {
            this.isLoading = false;
            this.changeDetector.markForCheck();
        })).subscribe({
            next: restarted => {
                if (restarted) this.changeModeAfterRestart();
                else this.sessionNotice = 'The earlier sign-in has changed. Check it again before continuing.';
            },
            error: error => this.sessionNotice = this.loginErrorMessage(error),
        });
    }

    private changeModeAfterRestart(): void {
        this.password.reset();
        this.mode = 'password';
    }

    public confirmPendingSession(): void {
        if (!this.pendingSession || this.isLoading || this.maintenance) return;
        this.isLoading = true;
        this.errorMessage = '';
        this.client.recoverPendingSession().pipe(takeUntil(this.destroyed), finalize(() => {
            this.isLoading = false;
            this.changeDetector.markForCheck();
        })).subscribe({
            next: token => {
                if (token) void this.router.navigate([this.client.defaultAuthenticatedRoute()]);
                else if (this.pendingSession) this.sessionNotice = 'The earlier sign-in cannot be confirmed yet. No session was restored.';
                else this.showError('The earlier sign-in cannot be confirmed yet. No session was restored.');
            },
            error: error => this.sessionNotice = this.loginErrorMessage(error),
        });
    }

    private finishVerificationRecovery(message: string): void {
        this.clearCode();
        this.mode = this.isAdminHost || this.codeAvailability !== 'enabled' ? 'password' : 'email';
        this.errorMessage = '';
        this.verificationRecovered = message;
    }

    private clearCode(): void {
        this.client.clearLoginCodeRetry();
        this.challengeId = '';
        this.codeForm.reset();
    }

    public ngOnDestroy(): void {
        this.resendCooldownSubscription?.unsubscribe();
        this.destroyed.next();
        this.destroyed.complete();
        this.clearCode();
    }

    private startResendCooldown(seconds: number): void {
        this.resendCooldownSubscription?.unsubscribe();
        this.resendCooldownSeconds = seconds;
        if (seconds <= 0) return;
        this.resendCooldownSubscription = interval(1000).pipe(take(seconds), takeUntil(this.destroyed)).subscribe(() => {
            this.resendCooldownSeconds = Math.max(0, this.resendCooldownSeconds - 1);
            this.changeDetector.markForCheck();
        });
    }

    public retryLogout(expected: BrowserV3PendingLogout): void {
        this.runLogoutRecovery(expected, () => this.client.retryPendingLogout(expected), false);
    }

    public finishLogoutHere(expected: BrowserV3PendingLogout): void {
        if (!this.finishLogoutMessage) return;
        this.runLogoutRecovery(expected, () => this.client.finishLogoutHere(expected), true);
    }

    private runLogoutRecovery(expected: BrowserV3PendingLogout, recover: () => Observable<void>, local: boolean): void {
        if (this.isLoading || this.logoutRecoveryInFlight || !sameV3PendingLogout(this.pendingLogoutOperation, expected)) return;
        this.logoutRecoveryInFlight = true;
        recover().pipe(takeUntil(this.destroyed), finalize(() => {
            this.logoutRecoveryInFlight = false;
            this.changeDetector.markForCheck();
        })).subscribe({
            next: () => { this.logoutRecovery = undefined; },
            error: (error: unknown) => {
                if (!sameV3PendingLogout(this.pendingLogoutOperation, expected)) return;
                const receiptUnavailable = error instanceof BrowserCookieLedgerError && error.kind === 'logout-receipt-unavailable';
                const current = this.logoutRecoveryState;
                let state = current ?? 'retry_failed';
                if (local) state = 'local_failed';
                else if (receiptUnavailable) state = 'receipt_unavailable';
                this.logoutRecovery = {operation: expected, state};
            },
        });
    }

    public get email() {
        return this.loginForm.controls.email;
    }

    public get password() {
        return this.loginForm.controls.password;
    }

    private loginErrorMessage(error: unknown): string {
        if (error instanceof AuthCookieLockUnavailableError) return error.message;
        if (error instanceof BrowserAuthMaintenanceError) return error.message;
        if (error instanceof BrowserCookieLedgerError && error.kind === 'capacity') {
            return browserCookieCapacityMessage;
        }
        if (typeof error === 'string') {
            return error;
        }
        if (!(error instanceof HttpErrorResponse)) return 'We could not confirm sign-in. Please try again.';
        const protocolMessage = browserSessionErrorMessage(error.status, error.error);
        if (protocolMessage) return protocolMessage;
        if (error.status === 401) {
            return 'Email or password is incorrect.';
        }
        if (error.status === 400) return 'This server cannot start a safe independent password session. Check your details or contact support.';
        if (typeof error.error?.error === 'string') {
            return error.error.error;
        }
        return 'We could not sign you in. Please try again.';
    }

    private codeErrorMessage(error: unknown, operation: 'request' | 'verify'): string {
        if (error instanceof AuthCookieLockUnavailableError) return error.message;
        if (error instanceof BrowserAuthMaintenanceError) return error.message;
        if (error instanceof BrowserCookieLedgerError && error.kind === 'capacity') {
            return browserCookieCapacityMessage;
        }
        if (error instanceof HttpErrorResponse) {
            const protocolMessage = browserSessionErrorMessage(error.status, error.error);
            if (protocolMessage) return protocolMessage;
        }
        if (error instanceof HttpErrorResponse && error.status === 429) {
            const delay = Number(error.headers.get('Retry-After'));
            const cooldown = Number.isInteger(delay) && delay > 0 && delay <= 3600
                ? `Too many attempts. Try again after ${delay} ${delay === 1 ? 'second' : 'seconds'}.`
                : 'Too many attempts. Please wait before trying again.';
            return `${cooldown} You can use your password instead.`;
        }
        if (operation === 'verify' && error instanceof HttpErrorResponse && error.status === 401) return 'The code is invalid or expired. Recover the sign-in before requesting a new code.';
        if (operation === 'verify') return 'The sign-in service is temporarily unavailable. You can use your password instead; the earlier code sign-in may still have created a session.';
        return this.mode === 'code'
            ? 'The email service is temporarily unavailable. Your current code may still work; you can also use your password.'
            : 'Email code sign-in is temporarily unavailable. Try again or use your password.';
    }

    private showError(message: string): void {
        this.isLoading = false;
        this.errorMessage = message;
        this.changeDetector.markForCheck();
    }
}
