import {ChangeDetectorRef, Component, OnDestroy, OnInit} from '@angular/core';
import {ActivatedRoute, Router} from '@angular/router';
import {AuthService, PasswordSetupHostError} from '../auth/auth.service';
import {Subject} from 'rxjs';
import {finalize, takeUntil} from 'rxjs/operators';
import {FormControl, FormGroup, Validators} from '@angular/forms';
import {AuthCookieLockUnavailableError} from '../auth/auth-cookie-lock.service';
import {HttpErrorResponse} from '@angular/common/http';
import {browserSessionErrorMessage} from '../auth/browser-session-error';
import {BrowserAuthMaintenanceError} from '../auth/browser-v3-auth.facade';
import {BrowserCookieLedgerError} from '../auth/browser-cookie-ledger.model';

@Component({
    standalone: false,
    selector: 'app-activation',
    templateUrl: './activation.component.html',
    styleUrls: ['../auth/auth-surface.css', './activation.component.css'],
})
export class ActivationComponent implements OnInit, OnDestroy {
    public isLoading = true;
    public activated = false;
    public error = false;
    public setupMode = false;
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
        const legacyToken = this.route.snapshot.queryParamMap.get('token');
        if (legacyToken) {
            this.setupMode = false;
            this.auth.activate(legacyToken).pipe(finalize(() => { this.isLoading = false; this.changeDetector.markForCheck(); })).subscribe({
                next: () => { this.activated = true; this.changeDetector.markForCheck(); },
                error: () => { this.error = true; this.changeDetector.markForCheck(); },
            });
            return;
        }
        const setupFragment = window.location.hash;
        const match = /^#setup=([A-Za-z0-9_-]{43})$/.exec(setupFragment);
        if (setupFragment.startsWith('#setup=')) window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
        if (!match) {
            this.isLoading = false;
            this.error = true;
            this.setupMode = setupFragment.startsWith('#setup=');
            return;
        }
        this.setupMode = true;
        this.setupToken = match[1];
        this.isLoading = false;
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
        this.auth.setupPassword(this.setupToken, this.password).pipe(takeUntil(this.destroyed), finalize(() => { this.isLoading = false; this.changeDetector.markForCheck(); })).subscribe({
            next: result => {
                this.passwordSet = true;
                this.setupToken = null;
                this.sessionAcceptanceFailed = !result.sessionAccepted;
                this.changeDetector.markForCheck();
                if (result.sessionAccepted) void this.router.navigate([this.auth.defaultAuthenticatedRoute()]);
            },
            error: error => {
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
        if (this.setupMode) return this.isLoading ? 'Setting your password…' : this.passwordSet ? 'Password setup complete' : this.error ? 'Password setup unavailable' : 'Set your password';
        return this.isLoading ? 'Activating your account…' : this.activated ? 'Your account is active' : 'Activation link unavailable';
    }

    public goToLogin(): void {
        void this.router.navigate(['/login']);
    }
}
