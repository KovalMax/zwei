import {Injectable} from '@angular/core';
import {HttpClient, HttpErrorResponse} from '@angular/common/http';
import {IndependentInvitationRequest, PendingRegistrationResponse, RegistrationForm, RegistrationModel, RegistrationResponse} from './registration.model';
import {ContinuedBrowserSession} from '../auth/browser-session.model';
import {Observable, fromEvent, throwError} from 'rxjs';
import {catchError, map, shareReplay, takeUntil, timeout} from 'rxjs/operators';
import {FormControl, FormGroup, Validators} from '@angular/forms';
import {ApplicationValidators} from '../shared/validator/ApplicationValidators';
import {ControlsOf} from '../shared/model/controlOf';
import {AuthCookieLockService, AuthCookieLockUnavailableError} from '../auth/auth-cookie-lock.service';
import {HostService} from '../auth/host.service';
import {AuthService} from '../auth/auth.service';
import {BrowserAuthMaintenanceError} from '../auth/browser-v3-auth.facade';

@Injectable()
export class RegistrationService {
    constructor(
        private client: HttpClient,
        private cookieLock: AuthCookieLockService,
        private host: HostService,
        private auth: AuthService
    ) {
    }

    public registration(model: RegistrationModel, signal?: AbortSignal): Observable<RegistrationResponse> {
        if (this.auth.browserV3Selected) {
            const invitationCode = model.invitation_code?.trim();
            if (signal?.aborted) return throwError(() => new Error('Registration cancelled'));
            const fields = {email: model.email, displayName: model.display_name, deviceId: model.device_id};
            const operation: Observable<RegistrationResponse> = invitationCode
                ? typeof model.password === 'string'
                    ? this.auth.registerV3Invitation({...fields, password: model.password, invitationCode}).pipe(map(() => ({status: 'session-accepted' as const})))
                    : throwError(() => new Error('Invalid invitation request'))
                : this.auth.registerV3Pending(fields);
            const registration = operation.pipe(
                catchError(error => {
                    if (error instanceof AuthCookieLockUnavailableError) throw error;
                    throw {status: error instanceof HttpErrorResponse ? error.status : 0,
                        error: {error: error instanceof BrowserAuthMaintenanceError ? error.message : 'Registration could not be confirmed. Try again shortly.'}};
                }),
            );
            return signal ? registration.pipe(takeUntil(fromEvent(signal, 'abort'))) : registration;
        }
        return new Observable<RegistrationResponse>(subscriber => {
            let interested = true;
            let independentDispatched = false;
            const current = () => interested && !signal?.aborted;
            const operation = this.cookieLock.run<RegistrationResponse>(() => {
                if (!current()) return throwError(() => new Error('Registration cancelled'));
                if (this.auth.pendingVerification) return throwError(() => new HttpErrorResponse({error: {error: 'Recover the interrupted sign-in first'}}));
                if (this.auth.pendingLogout) return throwError(() => new HttpErrorResponse({error: {error: 'Complete the pending sign out first'}}));
                const endpoint = this.host.browserSessionEndpoint('register');
                const invited = !!model.invitation_code?.trim();
                if (invited) {
                    const payload = this.independentInvitationPayload(model);
                    const commit = this.auth.prepareIndependentRegistration(current);
                    independentDispatched = true;
                    return this.client.post<unknown>(endpoint, payload, {withCredentials: true}).pipe(
                        timeout({first: 30_000}),
                        map(response => {
                            const session = this.parseV2Response(response, true);
                            if ('status' in session) throw new Error('Invalid invitation session');
                            if (session.token_type !== 'Bearer') throw new Error('Invalid invitation session');
                            if (!current()) throw new Error('Registration cancelled');
                            commit(session);
                            return {status: 'session-accepted' as const};
                        }),
                    );
                }
                return this.client.post<unknown>(endpoint, this.registrationPayload(model), {withCredentials: true}).pipe(
                    map(response => this.parseV2Response(response, invited)),
                );
            }).pipe(
                catchError((error: unknown) => {
                    if (error instanceof AuthCookieLockUnavailableError) return throwError(() => error);
                    if (independentDispatched && error instanceof HttpErrorResponse && error.status === 400 && error.error?.error === 'invalid request') {
                        return throwError(() => ({status: 400, invalidParams: [], error: {error: 'Safe independent invitation registration is unavailable. Try again later.'}}));
                    }
                    if (independentDispatched && (!(error instanceof HttpErrorResponse) || error.status === 0 || error.status >= 500)) {
                        return throwError(() => ({status: 0, invalidParams: [], error: {error: 'Invitation registration could not be confirmed. It may have completed; try signing in with your password.'}}));
                    }
                    if (error instanceof HttpErrorResponse) return throwError(() => ({status: error.status, invalidParams: error.error?.invalidParams ?? [], error: error.error}));
                    return throwError(() => ({status: 0, invalidParams: [], error: undefined}));
                }),
                shareReplay({bufferSize: 1, refCount: false}),
            );
            const subscription = operation.subscribe(subscriber);
            return () => { interested = false; subscription.unsubscribe(); };
        });
    }

    private registrationPayload(model: RegistrationModel): Omit<RegistrationModel, 'password'> {
        const {password: _password, ...ordinaryRegistration} = model;
        return ordinaryRegistration;
    }

    private independentInvitationPayload(model: RegistrationModel): IndependentInvitationRequest {
        const invitation = model.invitation_code?.trim();
        if (!invitation || typeof model.password !== 'string') throw new Error('Invalid invitation request');
        return {email: model.email, password: model.password, display_name: model.display_name, device_id: model.device_id, invitation_code: invitation, mode: 'independent'};
    }

    private parseV2Response(response: unknown, invited: boolean): PendingRegistrationResponse | ContinuedBrowserSession {
        if (typeof response !== 'object' || response === null) throw new Error('Invalid registration response');
        if ('status' in response && response.status === 'pending') return {status: 'pending'};
        if (!invited || !('browser_id' in response) || typeof response.browser_id !== 'string' || !response.browser_id.trim() ||
            !('generation' in response) || typeof response.generation !== 'string' || !response.generation.trim() ||
            !('access_token' in response) || typeof response.access_token !== 'string' || !response.access_token ||
            !('token_type' in response) || typeof response.token_type !== 'string' || !response.token_type ||
            !('expires_in' in response) || typeof response.expires_in !== 'number' || !Number.isFinite(response.expires_in) || response.expires_in <= 0) {
            throw new Error('Invalid registration response');
        }
        return {browser_id: response.browser_id, generation: response.generation, access_token: response.access_token, token_type: response.token_type, expires_in: response.expires_in};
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
