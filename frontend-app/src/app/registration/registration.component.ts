import {ChangeDetectorRef, Component, OnDestroy} from '@angular/core';
import {ActivatedRoute, Router} from '@angular/router';
import {FormGroup} from '@angular/forms';
import {RegistrationForm, RegistrationModel, PendingRegistrationResponse} from './registration.model';
import {RegistrationService} from './registration.service';
import {RegistrationErrorResponse} from './registration.error.model';
import {finalize} from 'rxjs/operators';
import {ControlsOf} from '../shared/model/controlOf';
import {AuthService} from '../auth/auth.service';
import {AuthCookieLockUnavailableError} from '../auth/auth-cookie-lock.service';
import {browserSessionErrorMessage} from '../auth/browser-session-error';

@Component({
    standalone: false,
    selector: 'app-registration',
    templateUrl: './registration.component.html',
    styleUrls: ['./registration.component.css']
})
export class RegistrationComponent implements OnDestroy {
    public isLoading = false;
    public readonly isInvitation: boolean;
    public errorMessage = '';
    public registrationForm: FormGroup<ControlsOf<RegistrationForm>>;
    private readonly operationAbort = new AbortController();

    constructor(
        private service: RegistrationService,
        private authService: AuthService,
        private router: Router,
        private changeDetector: ChangeDetectorRef,
        private route: ActivatedRoute,
    ) {
        this.isInvitation = route.snapshot.queryParamMap.get('invite') === '1';
        this.registrationForm = service.buildForm(this.isInvitation);
    }

    public onSubmit(): void {
        if (this.isLoading || this.registrationForm.invalid) {
            this.registrationForm.updateValueAndValidity();

            return;
        }

        this.errorMessage = '';
        let model: RegistrationModel;
        try {
            const invitationCode = this.isInvitation
                ? this.route.snapshot.queryParamMap.get('code') || undefined
                : undefined;
            model = RegistrationModel.createFrom(this.registrationForm.getRawValue(), invitationCode) as RegistrationModel;
        } catch {
            this.showError('Please check the registration details and try again.');
            return;
        }

        this.isLoading = true;
        this.service.registration(model, this.operationAbort.signal)
            .pipe(finalize(() => this.isLoading = false))
            .subscribe({
                 next: token => {
                      if (this.operationAbort.signal.aborted) return;
                      this.errorMessage = '';
                      if (this.isPendingResponse(token)) {
                          void this.router.navigate(['pending']);
                          return;
                      }
                      if (!('status' in token && token.status === 'session-accepted')) this.authService.acceptToken(token);
                      void this.router.navigate([this.authService.defaultAuthenticatedRoute()]);
                 },
                error: (error: RegistrationErrorResponse | AuthCookieLockUnavailableError) => { if (!this.operationAbort.signal.aborted) this.showError(error instanceof AuthCookieLockUnavailableError ? error.message : this.registrationErrorMessage(error)); },
            });
    }

    public ngOnDestroy(): void { this.operationAbort.abort(); }

    public get email() {
        return this.registrationForm.controls.email;
    }

    public get password() {
        return this.registrationForm.controls.password;
    }

    public get firstName() {
        return this.registrationForm.controls.firstName;
    }

    public get lastName() {
        return this.registrationForm.controls.lastName;
    }

    public get nickName() {
        return this.registrationForm.controls.nickName;
    }

    public get confirmPassword() {
        return this.registrationForm.controls.confirmPassword;
    }

    public get passwordsMatch(): boolean {
        return this.password.value.length > 0
            && this.confirmPassword.value.length > 0
            && this.password.value === this.confirmPassword.value;
    }

    private registrationErrorMessage(error: RegistrationErrorResponse): string {
        const protocolMessage = browserSessionErrorMessage(error?.status, error?.error);
        if (protocolMessage) return protocolMessage;
        if (error?.status === 409) {
            return 'An account with this email already exists. Try signing in instead.';
        }
        if (error?.status === 400 && error.invalidParams?.length) {
            return error.invalidParams.map(param => param.reason).join('\n');
        }
        if (typeof error?.error?.error === 'string') {
            return error.error.error;
        }
        return 'We could not create your account. Please try again.';
    }

    private showError(message: string): void {
        this.isLoading = false;
        this.errorMessage = message;
        this.changeDetector.markForCheck();
    }

    private isPendingResponse(response: unknown): response is PendingRegistrationResponse {
        return typeof response === 'object' && response !== null && 'status' in response && response.status === 'pending';
    }
}
