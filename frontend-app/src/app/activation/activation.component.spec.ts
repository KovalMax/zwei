import {ComponentFixture, TestBed} from '@angular/core/testing';
import {ActivatedRoute, Router} from '@angular/router';
import {of, Subject, throwError} from 'rxjs';
import {AppModule} from '../app.module';
import {AuthService, PasswordSetupHostError} from '../auth/auth.service';
import {ActivationComponent} from './activation.component';
import {BrowserCookieLedgerError} from '../auth/browser-cookie-ledger.model';
import {PasswordSetupOutcome} from '../auth/auth.service';
import {AuthCookieLockUnavailableError} from '../auth/auth-cookie-lock.service';
import {HttpErrorResponse} from '@angular/common/http';
import {ClientDiagnosticsService} from '../shared/client-diagnostics.service';

describe('ActivationComponent', () => {
    let fixture: ComponentFixture<ActivationComponent>;
    let component: ActivationComponent;
    const report = vi.fn();
    const token = 'A'.repeat(43);

    beforeEach(async () => {
        report.mockClear();
        localStorage.removeItem('zwei.auth.v3.session:https://auth.localhost');
        await TestBed.configureTestingModule({
            imports: [AppModule],
            providers: [
                {provide: ActivatedRoute, useValue: {snapshot: {queryParamMap: {get: () => null}}}},
                {provide: ClientDiagnosticsService, useValue: {beginAttempt: () => report}},
            ],
        }).compileComponents();
        history.replaceState(null, '', `/activate#setup=${token}`);
        fixture = TestBed.createComponent(ActivationComponent);
        component = fixture.componentInstance;
    });

    afterEach(() => { localStorage.removeItem('zwei.auth.v3.session:https://auth.localhost'); history.replaceState(null, '', '/'); });

    it('explains how to recover if the password page is refreshed without its link', () => {
        history.replaceState(null, '', '/activate');
        fixture.detectChanges();
        expect(fixture.nativeElement.textContent).toContain('The link is missing from this page');
        expect(fixture.nativeElement.textContent).not.toContain('invalid or expired');
        expect(report.mock.calls).toEqual([['unknown', 'link_missing']]);
    });

    it('keeps the reset link usable after correcting a multibyte password', () => {
        history.replaceState(null, '', `/activate#reset=${token}`);
        const reset = vi.spyOn(TestBed.inject(AuthService), 'resetPassword').mockReturnValue(of(undefined));
        fixture.detectChanges();
        for (const count of [3, 33]) {
            const password = 'é'.repeat(count);
            component.passwordForm.setValue({password, confirmPassword: password});
            component.submitPassword();
            expect(reset).not.toHaveBeenCalled();
            expect(component.setupToken).toBe(token);
            expect(component.passwordForm.controls.password.hasError('byteLength')).toBe(true);
        }
        for (const count of [4, 32]) {
            const password = 'é'.repeat(count);
            component.passwordForm.setValue({password, confirmPassword: password});
            expect(component.passwordForm.valid).toBe(true);
        }
        component.submitPassword();
        expect(reset).toHaveBeenCalledWith(token, 'é'.repeat(32));
        expect(component.passwordSet).toBe(true);
    });

    it('clears reset fragments and returns to normal login without accepting a setup session', () => {
        history.replaceState(null, '', `/activate#reset=${token}`);
        const auth = TestBed.inject(AuthService);
        const reset = vi.spyOn(auth, 'resetPassword').mockReturnValue(of(undefined));
        const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
        fixture.detectChanges();
        expect(window.location.hash).toBe('');
        component.passwordForm.setValue({password: 'password123', confirmPassword: 'password123'});
        component.submitPassword();
        expect(reset).toHaveBeenCalledWith(token, 'password123');
        expect(component.setupToken).toBeNull();
        expect(navigate).not.toHaveBeenCalled();
        expect(component.title).toBe('Password changed');
        expect(report.mock.calls).toEqual([
            ['password_reset', 'form_ready'],
            ['password_reset', 'submit_started'],
            ['password_reset', 'submit_succeeded'],
        ]);
    });

    it('submits the fragment token and accepts the returned session before navigating home', () => {
        const auth = TestBed.inject(AuthService);
        const request = new Subject<PasswordSetupOutcome>();
        const setup = vi.spyOn(auth, 'setupPassword').mockReturnValue(request);
        const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
        fixture.detectChanges();
        expect(component.setupToken).toBe(token);
        expect(window.location.hash).toBe('');
        component.passwordForm.setValue({password: 'password123', confirmPassword: 'password123'});
        component.submitPassword();
        expect(component.isLoading).toBe(true);
        fixture.detectChanges();
        expect(fixture.nativeElement.textContent).toContain('Saving your password');
        expect(setup).toHaveBeenCalledWith(token, 'password123');
        request.next({status: 'password_set', sessionAccepted: true});
        request.complete();
        fixture.detectChanges();
        expect(component.passwordSet).toBe(true);
        expect(component.setupToken).toBeNull();
        expect(window.location.hash).toBe('');
        expect(navigate).toHaveBeenCalledWith(['home']);
    });

    it('distinguishes committed password setup from failure to accept its browser session', () => {
        const auth = TestBed.inject(AuthService);
        const request = new Subject<PasswordSetupOutcome>();
        vi.spyOn(auth, 'setupPassword').mockReturnValue(request);
        const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
        fixture.detectChanges();
        component.passwordForm.setValue({password: 'password123', confirmPassword: 'password123'});
        component.submitPassword();
        request.next({status: 'password_set', sessionAccepted: false});
        request.complete();
        fixture.detectChanges();

        expect(component.passwordSet).toBe(true);
        expect(component.sessionAcceptanceFailed).toBe(true);
        expect(component.error).toBe(false);
        expect(component.setupToken).toBeNull();
        expect(component.title).toBe('Password setup complete');
        expect(fixture.nativeElement.textContent).toContain('Your password is set, but we could not sign you in automatically.');
        expect(fixture.nativeElement.querySelector('form')).toBeNull();
        expect(fixture.nativeElement.querySelector('button')?.textContent).toContain('Continue to sign in');
        expect(navigate).not.toHaveBeenCalled();
    });

    it('accepts the v3 session returned after password setup', () => {
        const auth = TestBed.inject(AuthService);
        const request = new Subject<PasswordSetupOutcome>();
        vi.spyOn(auth, 'setupPassword').mockReturnValue(request);
        const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
        fixture.detectChanges();
        component.passwordForm.setValue({password: 'password123', confirmPassword: 'password123'});
        component.submitPassword();
        request.next({status: 'password_set', sessionAccepted: true});
        request.complete();
        expect(component.passwordSet).toBe(true);
        expect(component.sessionAcceptanceFailed).toBe(false);
        expect(navigate).toHaveBeenCalledWith(['home']);
    });

    it('does not accept a session or navigate when the API or cookie lock fails', () => {
        const auth = TestBed.inject(AuthService);
        const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
        const setup = vi.spyOn(auth, 'setupPassword').mockReturnValue(throwError(() => new AuthCookieLockUnavailableError()));
        fixture.detectChanges();
        component.passwordForm.setValue({password: 'password123', confirmPassword: 'password123'});
        component.submitPassword();
        fixture.detectChanges();
        expect(component.error).toBe(true);
        expect(component.lockUnavailable).toBe(true);
        expect(fixture.nativeElement.querySelector('app-notice [role="alert"]')?.textContent).toContain('cannot safely manage sign-in cookies');
        expect(navigate).not.toHaveBeenCalled();
        expect(localStorage.getItem('zwei.auth.v3.session:https://auth.localhost')).toBeNull();
        setup.mockReturnValue(throwError(() => new Error('setup failed')));
        component.error = false;
        component.submitPassword();
        expect(component.error).toBe(true);
        expect(component.lockUnavailable).toBe(false);
        expect(navigate).not.toHaveBeenCalled();
    });

    it('does not navigate on a setup response after the component is destroyed', () => {
        const request = new Subject<PasswordSetupOutcome>();
        vi.spyOn(TestBed.inject(AuthService), 'setupPassword').mockReturnValue(request);
        const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
        fixture.detectChanges();
        component.passwordForm.setValue({password: 'password123', confirmPassword: 'password123'});
        component.submitPassword();
        fixture.destroy();
        request.next({status: 'password_set', sessionAccepted: true});
        expect(navigate).not.toHaveBeenCalled();
    });

    it('explains that admin-host setup must be opened from the original chat-site link', () => {
        vi.spyOn(TestBed.inject(AuthService), 'setupPassword').mockReturnValue(throwError(() => new PasswordSetupHostError()));
        const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
        fixture.detectChanges();
        component.passwordForm.setValue({password: 'password123', confirmPassword: 'password123'});
        component.submitPassword();
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('[role="alert"]')?.textContent).toContain('original password setup link from your email on the chat site');
        expect(fixture.nativeElement.textContent).not.toContain('This link may be invalid');
        expect(navigate).not.toHaveBeenCalled();
    });

    it.each([{status: 409, reason: 'client_upgrade_required', expected: 'update'}, {status: 431, reason: 'browser_cookie_capacity', expected: 'sign-in cookie limit'}])('shows actionable $status setup failure and retains the link for retry', ({status, reason, expected}) => {
        vi.spyOn(TestBed.inject(AuthService), 'setupPassword').mockReturnValue(throwError(() => new HttpErrorResponse({status, error: {reason}})));
        fixture.detectChanges();
        component.passwordForm.setValue({password: 'password123', confirmPassword: 'password123'});
        component.submitPassword();
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('[role="alert"]')?.textContent?.toLowerCase()).toContain(expected);
        expect(component.setupToken).toBe(token);
        expect(fixture.nativeElement.textContent).toContain('Try again');
    });

    it('retains the setup link when the cookie ledger rejects the reservation', () => {
        vi.spyOn(TestBed.inject(AuthService), 'setupPassword').mockReturnValue(throwError(() => new BrowserCookieLedgerError('capacity')));
        fixture.detectChanges();
        component.passwordForm.setValue({password: 'password123', confirmPassword: 'password123'});
        component.submitPassword();
        fixture.detectChanges();
        expect(fixture.nativeElement.textContent).toContain('sign-in cookie limit');
        fixture.nativeElement.querySelector('.submit-button').click();
        fixture.detectChanges();
        expect(component.setupToken).toBe(token);
        expect(fixture.nativeElement.querySelector('form')).toBeTruthy();
    });

    it('shows an unavailable state when setup fails and rejects fragment values of the wrong shape', () => {
        const auth = TestBed.inject(AuthService);
        vi.spyOn(auth, 'setupPassword').mockReturnValue(throwError(() => new Error('invalid token')));
        fixture.detectChanges();
        component.passwordForm.setValue({password: 'password123', confirmPassword: 'password123'});
        component.submitPassword();
        fixture.detectChanges();
        expect(component.error).toBe(true);
        expect(component.title).toBe('Password setup unavailable');

        history.replaceState(null, '', '/activate#setup=short');
        const invalidFixture = TestBed.createComponent(ActivationComponent);
        invalidFixture.detectChanges();
        expect(invalidFixture.componentInstance.error).toBe(true);
        expect(window.location.hash).toBe('');
        expect(invalidFixture.nativeElement.textContent).toContain('Password setup unavailable');
        expect(invalidFixture.nativeElement.querySelector('form')).toBeNull();
        invalidFixture.destroy();
    });

    it('continues to expose the legacy query-token activation route', () => {
        const auth = TestBed.inject(AuthService);
        const route = TestBed.inject(ActivatedRoute);
        vi.spyOn(route.snapshot.queryParamMap, 'get').mockReturnValue('legacy-token');
        const activate = vi.spyOn(auth, 'activate').mockReturnValue(of({status: 'activated'}));
        fixture.detectChanges();
        expect(activate).toHaveBeenCalledWith('legacy-token');
        expect(component.activated).toBe(true);
        expect(component.setupMode).toBe(false);
    });
});
