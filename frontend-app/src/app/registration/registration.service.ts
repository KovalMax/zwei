import {Injectable} from '@angular/core';
import {HttpErrorResponse} from '@angular/common/http';
import {IndependentInvitationRequest, PendingRegistrationResponse, RegistrationForm, RegistrationModel, RegistrationResponse} from './registration.model';
import {Observable, fromEvent, throwError} from 'rxjs';
import {catchError, map, takeUntil} from 'rxjs/operators';
import {FormControl, FormGroup, Validators} from '@angular/forms';
import {ApplicationValidators} from '../shared/validator/ApplicationValidators';
import {ControlsOf} from '../shared/model/controlOf';
import {AuthService} from '../auth/auth.service';
import {BrowserAuthMaintenanceError} from '../auth/browser-v3-auth.facade';

@Injectable()
export class RegistrationService {
    constructor(
        private auth: AuthService
    ) {
    }

    public registration(model: RegistrationModel, signal?: AbortSignal): Observable<RegistrationResponse> {
        const invitationCode = model.invitation_code?.trim();
        if (signal?.aborted) return throwError(() => new Error('Registration cancelled'));
        const fields = {email: model.email, displayName: model.display_name, deviceId: model.device_id};
        const operation: Observable<RegistrationResponse> = invitationCode
            ? typeof model.password === 'string'
                ? this.auth.registerInvitation({...fields, password: model.password, invitationCode}).pipe(map(() => ({status: 'session-accepted' as const})))
                : throwError(() => new Error('Invalid invitation request'))
            : this.auth.registerPending(fields);
        const registration = operation.pipe(
            catchError(error => {
                const response = error instanceof HttpErrorResponse ? error : undefined;
                const reason = response?.error && typeof response.error === 'object'
                    ? response.error.reason
                    : undefined;
                const safeReason = reason === 'client_upgrade_required' || reason === 'browser_cookie_ledger_capacity'
                    ? reason
                    : undefined;
                throw {
                    status: response?.status ?? 0,
                    error: safeReason ? {reason: safeReason} : {
                        error: error instanceof BrowserAuthMaintenanceError
                            ? error.message
                            : 'Registration could not be confirmed. Try again shortly.',
                    },
                };
            }),
        );
        return signal ? registration.pipe(takeUntil(fromEvent(signal, 'abort'))) : registration;
    }

    public buildForm(invitation = true): FormGroup<ControlsOf<RegistrationForm>> {
        const passwordValidators = invitation ? [Validators.required, Validators.minLength(8), Validators.maxLength(64)] : [];
        return new FormGroup<ControlsOf<RegistrationForm>>({
            email: new FormControl('', {validators: [Validators.required, Validators.email, Validators.maxLength(180)], nonNullable: true}),
            password: new FormControl('', {validators: passwordValidators, nonNullable: true}),
            confirmPassword: new FormControl('', {validators: passwordValidators, nonNullable: true}),
            firstName: new FormControl('', {validators: [Validators.required, Validators.minLength(2), Validators.maxLength(60)], nonNullable: true}),
            lastName: new FormControl('', {validators: [Validators.required, Validators.minLength(2), Validators.maxLength(60)], nonNullable: true}),
            nickName: new FormControl('', {validators: [Validators.required, Validators.minLength(2), Validators.maxLength(60)], nonNullable: true}),
        }, {
            validators: invitation ? ApplicationValidators.valuesAreEqual('password', 'confirmPassword') : [],
        });
    }
}
