import {ChangeDetectorRef, Component, OnDestroy, OnInit} from '@angular/core';
import {FormControl, FormGroup, Validators} from '@angular/forms';
import {AuthService, LegacyVerificationBindingConflictError, LoginCodeWrongError, VerificationRestartPendingError} from '../auth/auth.service';
import {BrowserCookieLedgerError} from '../auth/browser-cookie-ledger.model';
import {BrowserAuthMaintenanceError} from '../auth/browser-v3-auth.facade';
import {Router} from '@angular/router';
import {finalize, takeUntil} from 'rxjs/operators';
import {Subject, Subscription} from 'rxjs';
import {HttpErrorResponse} from '@angular/common/http';
import {ControlsOf} from '../shared/model/controlOf';
import {getDeviceID, Login} from './login';
import {HostService} from '../auth/host.service';
import {AUTH_LOCK_RECOVERY, AuthCookieLockUnavailableError} from '../auth/auth-cookie-lock.service';
import {browserSessionErrorMessage} from '../auth/browser-session-error';

@Component({
    standalone: false,
    selector: 'app-login',
    templateUrl: './login.component.html',
    styleUrls: ['./login.component.css']
})

export class LoginComponent implements OnInit, OnDestroy {
    public isLoading = false;
    public readonly isAdminHost: boolean;
    public readonly lockRecovery = typeof navigator === 'undefined' || typeof navigator.locks?.request !== 'function' ? AUTH_LOCK_RECOVERY : '';
    public get restoreFailure() { return this.client.restoreFailure; }
    public get pendingLogout() { return this.client.pendingLogout; }
    public get pendingVerification() { return this.client.pendingVerification; }
    public get canRetryCode() { return this.mode === 'code' && !!this.challengeId && this.client.canRetryLoginCode(this.challengeId); }
    public get requiresExplicitSession() { return this.client.requiresExplicitSession; }
    public get v3Selected(): boolean { return this.client.browserV3Selected === true; }
    public get maintenance(): boolean { return this.client.browserV3Maintenance === true; }
    public get pendingV3Session(): boolean { return this.client.pendingV3Session === true; }
    public get capacityRecoveryAvailable(): boolean { return this.client.browserV3CapacityRecovery === true; }
    public verificationRecoveryError = '';
    public verificationRecovered = '';
    public canForgetLegacyVerification = false;
    public logoutRecoveryError = false;
    public logoutUnconfirmed = false;
    public canAbandonLogout = false;
    public errorMessage = '';
    public loginForm: FormGroup<ControlsOf<Login>>;
    public readonly codeForm = new FormGroup({code: new FormControl('', {nonNullable: true, validators: [Validators.required, Validators.pattern(/^[0-9]{8}$/)]})});
    public mode: 'email' | 'code' | 'password';
    public codeAvailability: 'checking' | 'enabled' | 'disabled' | 'error';
    public verificationInFlight = false;
    public verificationRecoveryInFlight = false;
    private verificationSubscription?: Subscription;
    private verificationRecoverySubscription?: Subscription;
    private challengeId = '';
    private readonly destroyed = new Subject<void>();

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
        if ((!this.isAdminHost || this.v3Selected) && !this.availabilityRequested) this.checkCodeAvailability();
    }

    public checkCodeAvailability(retry = false): void {
        if ((this.isAdminHost && !this.v3Selected) || this.codeAvailability === 'checking' && this.availabilityRequested) return;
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
        if (this.maintenance || this.pendingV3Session || this.pendingLogout || (this.pendingVerification && !this.canRetryCode) || this.isLoading) return;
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
            const subscription = this.client.verifyLoginCode(this.challengeId, this.codeForm.controls.code.value, getDeviceID())
                .pipe(takeUntil(this.destroyed), finalize(() => { this.isLoading = false; this.verificationInFlight = false; this.verificationSubscription = undefined; this.changeDetector.markForCheck(); }))
                .subscribe({
                    next: () => { this.clearCode(); void this.router.navigate([this.client.defaultAuthenticatedRoute()]); },
                    error: (error: unknown) => {
                        if (error instanceof LoginCodeWrongError) { this.errorMessage = this.v3Selected ? 'The code is incorrect. Try again.' : ''; this.changeDetector.markForCheck(); }
                        else this.showError(this.codeErrorMessage(error, 'verify'));
                    },
                });
            if (!subscription.closed) this.verificationSubscription = subscription;
            return;
        }
        if (this.loginForm.invalid) {
            return;
        }

        this.errorMessage = '';
        this.isLoading = true;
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
                error: (error: string | HttpErrorResponse | AuthCookieLockUnavailableError) => this.showError(this.loginErrorMessage(error)),
            });
    }

    public requestCode(): void {
        if (this.maintenance || this.pendingV3Session || this.isLoading || this.pendingLogout || this.pendingVerification || this.codeAvailability !== 'enabled' || this.email.invalid) return;
        this.errorMessage = '';
        this.isLoading = true;
        this.client.requestLoginCode(this.email.value, getDeviceID())
            .pipe(takeUntil(this.destroyed), finalize(() => { this.isLoading = false; this.changeDetector.markForCheck(); }))
            .subscribe({
                next: challenge => {
                    this.challengeId = challenge;
                    this.codeForm.reset();
                    this.verificationRecovered = '';
                    this.mode = 'code';
                },
                error: (error: unknown) => this.showError(this.codeErrorMessage(error, 'request')),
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
        this.canForgetLegacyVerification = false;
        const subscription = this.client.recoverPendingVerification().pipe(finalize(() => {
            this.isLoading = false;
            this.verificationRecoveryInFlight = false;
            this.verificationRecoverySubscription = undefined;
            this.changeDetector.markForCheck();
        })).subscribe({
            next: outcome => this.finishVerificationRecovery(outcome === 'fenced'
                ? 'The interrupted verification was fenced. Prior sessions may still be active. Choose a sign-in method to continue.'
                : 'You can request a new code. The interrupted sign-in may still have created a session; this did not sign it out.'),
            error: (error: unknown) => {
                this.canForgetLegacyVerification = error instanceof LegacyVerificationBindingConflictError;
                this.verificationRecoveryError = this.canForgetLegacyVerification
                    ? 'The verification was fenced, but this browser has a different local sign-in. Review the option below before continuing.'
                    : error instanceof AuthCookieLockUnavailableError ? error.message
                    : error instanceof VerificationRestartPendingError
                        ? `The server is still checking the interrupted sign-in. Retry${error.retryAfterSeconds ? ` after ${error.retryAfterSeconds} ${error.retryAfterSeconds === 1 ? 'second' : 'seconds'}` : ' shortly'}.`
                    : error instanceof HttpErrorResponse && error.status === 401
                        ? 'Recovery could not be confirmed. Browser proof may be missing or expired; prior sessions may still be active.'
                        : 'Recovery could not be confirmed. Check your connection and retry; prior sessions may still be active.';
            },
        });
        if (!subscription.closed) this.verificationRecoverySubscription = subscription;
    }

    public confirmV3Session(): void {
        if (!this.pendingV3Session || this.isLoading || this.maintenance) return;
        this.isLoading = true;
        this.errorMessage = '';
        this.client.recoverV3Session().pipe(takeUntil(this.destroyed), finalize(() => {
            this.isLoading = false;
            this.changeDetector.markForCheck();
        })).subscribe({
            next: token => {
                if (token) void this.router.navigate([this.client.defaultAuthenticatedRoute()]);
                else this.showError('The earlier sign-in cannot be confirmed yet. No session was restored.');
            },
            error: error => this.showError(this.loginErrorMessage(error)),
        });
    }

    public reclaimCapacity(): void {
        if (!this.capacityRecoveryAvailable || this.maintenance || this.isLoading) return;
        this.isLoading = true;
        this.errorMessage = '';
        this.client.recoverV3Capacity().pipe(takeUntil(this.destroyed), finalize(() => {
            this.isLoading = false;
            this.changeDetector.markForCheck();
        })).subscribe({
            next: () => { this.verificationRecovered = 'Browser sign-in capacity was recovered. You can try again.'; },
            error: () => this.showError('Capacity recovery could not be confirmed. No new sign-in was attempted.'),
        });
    }

    public useIndependentPassword(): void {
        if (this.pendingLogout || !this.pendingVerification || (this.isLoading && !this.verificationInFlight && !this.verificationRecoveryInFlight)) return;
        this.verificationSubscription?.unsubscribe();
        this.verificationRecoverySubscription?.unsubscribe();
        this.isLoading = true;
        this.verificationRecoveryError = '';
        this.client.chooseIndependentPassword().pipe(finalize(() => {
            this.isLoading = false;
            this.changeDetector.markForCheck();
        })).subscribe({
            next: () => {
                this.clearCode();
                this.password.reset();
                this.mode = 'password';
                this.errorMessage = '';
                this.canForgetLegacyVerification = false;
                this.verificationRecovered = 'The earlier code sign-in may still have created a session. This did not sign it out.';
            },
            error: (error: unknown) => {
                this.verificationRecoveryError = error instanceof AuthCookieLockUnavailableError ? error.message
                    : 'Could not safely continue to password sign-in. The earlier code sign-in may still have created a session. Try again.';
            },
        });
    }

    public forgetLegacyVerification(): void {
        if (this.isLoading || !this.canForgetLegacyVerification) return;
        this.isLoading = true;
        this.client.forgetLegacyVerificationBinding().pipe(finalize(() => {
            this.isLoading = false;
            this.changeDetector.markForCheck();
        })).subscribe({
            next: () => this.finishVerificationRecovery('The local sign-in was forgotten. Server sessions may still be active. Choose a sign-in method to continue.'),
            error: () => {
                this.canForgetLegacyVerification = false;
                this.verificationRecoveryError = 'The local sign-in changed. Retry recovery before continuing; prior sessions may still be active.';
            },
        });
    }

    private finishVerificationRecovery(message: string): void {
        this.clearCode();
        this.mode = this.isAdminHost || this.codeAvailability !== 'enabled' ? 'password' : 'email';
        this.errorMessage = '';
        this.canForgetLegacyVerification = false;
        this.verificationRecovered = message;
    }

    private clearCode(): void {
        this.client.clearLoginCodeRetry();
        this.challengeId = '';
        this.codeForm.reset();
    }

    public ngOnDestroy(): void {
        this.destroyed.next();
        this.destroyed.complete();
        this.clearCode();
    }

    public retryLogout(): void {
        this.isLoading = true;
        this.logoutRecoveryError = false;
        this.client.retryPendingLogout().pipe(finalize(() => {
            this.isLoading = false;
            this.changeDetector.markForCheck();
        })).subscribe({error: (error: unknown) => {
            this.logoutRecoveryError = true;
            this.canAbandonLogout = (error instanceof HttpErrorResponse && error.status === 401) ||
                (error instanceof Error && error.message === 'Pending sign out unavailable');
        }});
    }

    public abandonLogout(): void {
        this.isLoading = true;
        this.client.abandonPendingLogout().pipe(finalize(() => {
            this.isLoading = false;
            this.changeDetector.markForCheck();
        })).subscribe({next: () => { this.logoutUnconfirmed = true; this.canAbandonLogout = false; }, error: () => this.logoutRecoveryError = true});
    }

    public retryRestore(): void {
        if (this.pendingVerification || this.pendingLogout || this.isLoading) return;
        this.isLoading = true;
        this.client.restore().pipe(finalize(() => {
            this.isLoading = false;
            this.changeDetector.markForCheck();
        })).subscribe(token => {
            if (token) void this.router.navigate([this.client.defaultAuthenticatedRoute()]);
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
            return 'This browser has no available sign-in capacity. Try another browser or review your browser’s cookie settings.';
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
