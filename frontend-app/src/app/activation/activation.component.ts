import {ChangeDetectorRef, Component, inject, OnDestroy, OnInit} from '@angular/core';
import {CommonModule} from '@angular/common';
import {AppMaterialModule} from '../app-material.module';
import {SharedModule} from '../shared/shared.module';
import {ActivatedRoute, Router} from '@angular/router';
import {AuthService, PasswordSetupHostError} from '../auth/auth.service';
import {Subject} from 'rxjs';
import {finalize, takeUntil} from 'rxjs/operators';
import {FormControl, FormGroup, ReactiveFormsModule, ValidatorFn, Validators} from '@angular/forms';
import {AuthCookieLockUnavailableError} from '../auth/auth-cookie-lock.service';
import {HttpErrorResponse} from '@angular/common/http';
import {browserSessionErrorMessage} from '../auth/browser-session-error';
import {BrowserAuthMaintenanceError} from '../auth/browser-v3-auth.facade';
import {BrowserCookieLedgerError} from '../auth/browser-cookie-ledger.model';
import {ClientDiagnosticsService, diagnosticHTTPContext} from '../shared/client-diagnostics.service';

const resetPasswordLength: ValidatorFn = control => {
    const bytes = new TextEncoder().encode(control.value).length;
    return bytes >= 8 && bytes <= 64 ? null : {byteLength: true};
};

@Component({
    standalone: true,
    imports: [CommonModule, ReactiveFormsModule, AppMaterialModule, SharedModule],
    selector: 'app-activation',
    templateUrl: './activation.component.html',
    styleUrls: ['../auth/auth-surface.css', './activation.component.css'],
})
export class ActivationComponent implements OnInit, OnDestroy {
    private readonly report = inject(ClientDiagnosticsService).beginAttempt();
    public isLoading = true;
    public activated = false;
    public error = false;
    public setupMode = false;
    public resetMode = false;
    public missingLink = false;
    public passwordSet = false;
    public sessionAcceptanceFailed = false;
    public lockUnavailable = false;
    public setupHostUnavailable = false;
    public setupRetryMessage = '';
    public setupToken: string | null = null;
    private readonly destroyed = new Subject<void>();
    public readonly passwordForm = new FormGroup({
        password: new FormControl('', {nonNullable: true, validators: [Validators.required, Validators.minLength(8), Validators.maxLength(64)]}),
        confirmPassword: new FormControl('', {nonNullable: true, validators: [Validators.required, Validators.minLength(8), Validators.maxLength(64)]}),
    });

    constructor(private route: ActivatedRoute, private auth: AuthService, private router: Router, private changeDetector: ChangeDetectorRef) {}

    public ngOnDestroy(): void { this.destroyed.next(); this.destroyed.complete(); }

    public ngOnInit(): void {
        if (window.location.hash.startsWith('#reset=')) {
            for (const control of Object.values(this.passwordForm.controls)) {
                control.setValidators([Validators.required, resetPasswordLength]);
                control.updateValueAndValidity();
            }
            const match = /^#reset=([A-Za-z0-9_-]{43})$/.exec(window.location.hash);
            window.history.replaceState(null, '', window.location.pathname);
            this.resetMode = this.setupMode = true;
            this.setupToken = match?.[1] ?? null;
            this.error = !match;
            this.isLoading = false;
            this.report('password_reset', match ? 'form_ready' : 'link_invalid');
            return;
        }
        const legacyToken = this.route.snapshot.queryParamMap.get('token');
        if (legacyToken) {
            this.setupMode = false;
            this.report('activation', 'submit_started');
            this.auth.activate(legacyToken).pipe(finalize(() => { this.isLoading = false; this.changeDetector.markForCheck(); })).subscribe({
                next: () => { this.report('activation', 'submit_succeeded'); this.activated = true; this.changeDetector.markForCheck(); },
                error: error => { this.report('activation', 'submit_failed', ...diagnosticHTTPContext(error)); this.error = true; this.changeDetector.markForCheck(); },
            });
            return;
        }
        const setupFragment = window.location.hash;
        const match = /^#setup=([A-Za-z0-9_-]{43})$/.exec(setupFragment);
        if (setupFragment.startsWith('#setup=')) window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
        if (!match) {
            this.isLoading = false;
            this.error = true;
            this.missingLink = !setupFragment;
            this.setupMode = setupFragment.startsWith('#setup=');
            this.report(this.setupMode ? 'password_setup' : 'unknown', this.missingLink ? 'link_missing' : 'link_invalid');
            return;
        }
        this.setupMode = true;
        this.setupToken = match[1];
        this.isLoading = false;
        this.report('password_setup', 'form_ready');
    }

    public submitPassword(): void {
        this.passwordForm.markAllAsTouched();
        if (this.passwordForm.invalid || this.password !== this.confirmPassword || !this.setupToken || this.isLoading) return;
        this.isLoading = true;
        this.error = false;
        this.sessionAcceptanceFailed = false;
        this.lockUnavailable = false;
        this.setupHostUnavailable = false;
        this.setupRetryMessage = '';
        const flow = this.resetMode ? 'password_reset' : 'password_setup';
        this.report(flow, 'submit_started');
        if (this.resetMode) {
            this.auth.resetPassword(this.setupToken, this.password).pipe(
                takeUntil(this.destroyed),
                finalize(() => { this.isLoading = false; this.changeDetector.markForCheck(); }),
            ).subscribe({
                next: () => {
                    this.report(flow, 'submit_succeeded');
                    this.passwordForm.reset();
                    this.passwordSet = true;
                    this.setupToken = null;
                },
                error: error => {
                    this.report(flow, 'submit_failed', ...diagnosticHTTPContext(error));
                    this.error = true;
                    this.setupHostUnavailable = error instanceof PasswordSetupHostError;
                    if (error instanceof HttpErrorResponse && error.status !== 400) {
                        this.setupRetryMessage = 'Could not reach the password service. Try again.';
                    }
                },
            });
            return;
        }
        this.auth.setupPassword(this.setupToken, this.password).pipe(takeUntil(this.destroyed), finalize(() => { this.isLoading = false; this.changeDetector.markForCheck(); })).subscribe({
            next: result => {
                this.report(flow, 'submit_succeeded');
                this.passwordSet = true;
                this.setupToken = null;
                this.sessionAcceptanceFailed = !result.sessionAccepted;
                this.changeDetector.markForCheck();
                if (result.sessionAccepted) void this.router.navigate([this.auth.defaultAuthenticatedRoute()]);
            },
            error: error => {
                this.report(flow, 'submit_failed', ...diagnosticHTTPContext(error));
                this.lockUnavailable = error instanceof AuthCookieLockUnavailableError;
                this.setupHostUnavailable = error instanceof PasswordSetupHostError;
                this.setupRetryMessage = error instanceof BrowserAuthMaintenanceError ? error.message
                    : error instanceof BrowserCookieLedgerError && error.kind === 'capacity'
                        ? 'This browser has reached its sign-in cookie limit. Your password was not submitted. Open the original email link in another browser profile, or sign out of unused sessions and try again.'
                    : error instanceof HttpErrorResponse ? browserSessionErrorMessage(error.status, error.error) ?? '' : '';
                this.error = true;
                this.changeDetector.markForCheck();
            },
        });
    }

    public get password(): string { return this.passwordForm.controls.password.value; }
    public retrySetup(): void { this.error = false; this.setupRetryMessage = ''; }
    public get confirmPassword(): string { return this.passwordForm.controls.confirmPassword.value; }
    public get passwordsMatch(): boolean { return this.password.length > 0 && this.password === this.confirmPassword; }

    public get title(): string {
        if (this.resetMode) return this.isLoading ? 'Saving password…' : this.passwordSet ? 'Password changed' : this.error ? 'Password reset unavailable' : 'Reset your password';
        if (this.setupMode) return this.isLoading ? 'Setting your password…' : this.passwordSet ? 'Password setup complete' : this.error ? 'Password setup unavailable' : 'Set your password';
        return this.isLoading ? 'Activating your account…' : this.activated ? 'Your account is active' : 'Activation link unavailable';
    }

    public goToLogin(): void {
        void this.router.navigate(['/login']);
    }
}
