import {TestBed} from '@angular/core/testing';
import {HttpErrorResponse} from '@angular/common/http';
import {of, throwError} from 'rxjs';
import {AuthService} from '../auth/auth.service';
import {RegistrationModel} from './registration.model';
import {RegistrationService} from './registration.service';

describe('RegistrationService', () => {
    let service: RegistrationService;
    let auth: {
        registerInvitation: ReturnType<typeof vi.fn>;
        registerPending: ReturnType<typeof vi.fn>;
    };

    beforeEach(() => {
        auth = {
            registerInvitation: vi.fn(() => of({access_token: 'memory-only', token_type: 'Bearer', expires_in: 300})),
            registerPending: vi.fn(() => of({status: 'pending' as const})),
        };
        TestBed.configureTestingModule({
            providers: [
                RegistrationService,
                {provide: AuthService, useValue: auth},
            ],
        });
        service = TestBed.inject(RegistrationService);
    });

    it('uses v3 pending registration and does not send an ordinary password', () => {
        let result: unknown;
        service.registration(new RegistrationModel('user@example.test', undefined, 'User', 'browser-device'))
            .subscribe(value => result = value);
        expect(result).toEqual({status: 'pending'});
        expect(auth.registerPending).toHaveBeenCalledWith({
            email: 'user@example.test', displayName: 'User', deviceId: 'browser-device',
        });
        expect(auth.registerInvitation).not.toHaveBeenCalled();
    });

    it('uses v3 invitation registration and accepts its memory-held session', () => {
        let result: unknown;
        service.registration(new RegistrationModel('user@example.test', 'correct horse battery', 'User', 'browser-device', 'invite-code'))
            .subscribe(value => result = value);
        expect(result).toEqual({status: 'session-accepted'});
        expect(auth.registerInvitation).toHaveBeenCalledWith({
            email: 'user@example.test', displayName: 'User', deviceId: 'browser-device',
            password: 'correct horse battery', invitationCode: 'invite-code',
        });
        expect(auth.registerPending).not.toHaveBeenCalled();
    });

    it('does not send an invitation without its required password', () => {
        let failure: unknown;
        service.registration(new RegistrationModel('user@example.test', undefined, 'User', 'browser-device', 'invite-code'))
            .subscribe({error: error => failure = error});
        expect(failure).toMatchObject({status: 0, error: {error: 'Registration could not be confirmed. Try again shortly.'}});
        expect(auth.registerInvitation).not.toHaveBeenCalled();
    });

    it('converts v3 maintenance errors to the existing registration error contract', () => {
        auth.registerPending.mockReturnValue(throwError(() => new Error('maintenance')));
        let failure: unknown;
        service.registration(new RegistrationModel('user@example.test', undefined, 'User', 'browser-device'))
            .subscribe({error: error => failure = error});
        expect(failure).toEqual({status: 0, error: {error: 'Registration could not be confirmed. Try again shortly.'}});
    });

    it('preserves only recognized browser-session failure reasons for the registration UI', () => {
        auth.registerInvitation.mockReturnValue(throwError(() => new HttpErrorResponse({
            status: 409,
            error: {reason: 'client_upgrade_required', detail: 'untrusted server detail'},
        })));
        let failure: unknown;
        service.registration(new RegistrationModel('user@example.test', 'correct horse battery', 'User', 'browser-device', 'invite-code'))
            .subscribe({error: error => failure = error});
        expect(failure).toEqual({status: 409, error: {reason: 'client_upgrade_required'}});
    });
});
