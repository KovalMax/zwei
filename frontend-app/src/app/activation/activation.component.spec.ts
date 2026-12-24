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

describe('ActivationComponent', () => {
    let fixture: ComponentFixture<ActivationComponent>;
    let component: ActivationComponent;
    const token = 'A'.repeat(43);

    beforeEach(async () => {
        localStorage.removeItem('zwei.auth.v3.session:https://auth.localhost');
        await TestBed.configureTestingModule({
            imports: [AppModule],
            providers: [{provide: ActivatedRoute, useValue: {snapshot: {queryParamMap: {get: () => null}}}}],
        }).compileComponents();
        history.replaceState(null, '', `/activate#setup=${token}`);
        fixture = TestBed.createComponent(ActivationComponent);
        component = fixture.componentInstance;
    });

    afterEach(() => { localStorage.removeItem('zwei.auth.v3.session:https://auth.localhost'); history.replaceState(null, '', '/'); });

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
