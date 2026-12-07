import {ComponentFixture, TestBed} from '@angular/core/testing';

import {LoginComponent} from './login.component';
import {AppModule} from '../app.module';
import {AuthService, LegacyVerificationBindingConflictError, LoginCodeWrongError, VerificationRestartPendingError} from '../auth/auth.service';
import {finalize, of, Subject, throwError} from 'rxjs';
import {Token} from '../auth/token';
import {HostService} from '../auth/host.service';
import {HttpErrorResponse, HttpHeaders} from '@angular/common/http';

describe('LoginComponent', () => {
    let component: LoginComponent;
    let fixture: ComponentFixture<LoginComponent>;

    beforeEach(async () => {
        await TestBed.configureTestingModule({
            imports: [AppModule]
        })
            .compileComponents();
    });

    beforeEach(() => {
        vi.spyOn(TestBed.inject(AuthService), 'loginCodeAvailability').mockReturnValue(of(true));
        fixture = TestBed.createComponent(LoginComponent);
        component = fixture.componentInstance;
        component.checkCodeAvailability();
    });

    afterEach(() => { localStorage.removeItem('zwei.pending-verification'); localStorage.removeItem('zwei.explicit-otp-policy'); });

    it('should create', () => {
        expect(component).toBeTruthy();
    });

    it.each([
        {status: 409, reason: 'client_upgrade_required', expected: 'update'},
        {status: 409, reason: 'browser_cookie_ledger_capacity', expected: 'clearing cookies or using another browser will not resolve it'},
        {status: 431, reason: 'browser_cookie_capacity', expected: 'sign-in cookie limit'},
    ])('shows an actionable $status password error in an alert', ({status, reason, expected}) => {
        vi.spyOn(TestBed.inject(AuthService), 'login').mockReturnValue(throwError(() => new HttpErrorResponse({status, error: {reason}})));
        component.changeMode('password');
        component.email.setValue('person@example.com');
        component.password.setValue('password123');
        component.onSubmit();
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('.auth-request-error [role="alert"]')?.textContent?.toLowerCase()).toContain(expected);
    });

    it('shows cookie capacity after verification without clearing its pending intent', () => {
        const auth = TestBed.inject(AuthService);
        vi.spyOn(auth, 'requestLoginCode').mockReturnValue(of('challenge'));
        vi.spyOn(auth, 'verifyLoginCode').mockImplementation(() => {
            localStorage.setItem('zwei.pending-verification', '{}');
            return throwError(() => new HttpErrorResponse({status: 431, error: {reason: 'browser_cookie_capacity'}}));
        });
        component.email.setValue('person@example.com');
        component.onSubmit();
        component.codeForm.controls.code.setValue('01234567');
        component.onSubmit();
        fixture.detectChanges();
        expect(component.pendingVerification).toBe(true);
        expect(fixture.nativeElement.querySelector('.auth-request-error [role="alert"]')?.textContent).toContain('sign-in cookie limit');
    });

    it('shows durable ledger capacity after verification without clearing its pending intent', () => {
        const auth = TestBed.inject(AuthService);
        vi.spyOn(auth, 'requestLoginCode').mockReturnValue(of('challenge'));
        vi.spyOn(auth, 'verifyLoginCode').mockImplementation(() => {
            localStorage.setItem('zwei.pending-verification', '{}');
            return throwError(() => new HttpErrorResponse({status: 409, error: {reason: 'browser_cookie_ledger_capacity'}}));
        });
        component.email.setValue('person@example.com');
        component.onSubmit();
        component.codeForm.controls.code.setValue('01234567');
        component.onSubmit();
        fixture.detectChanges();
        expect(component.pendingVerification).toBe(true);
        expect(fixture.nativeElement.querySelector('.auth-request-error [role="alert"]')?.textContent)
            .toContain('Your existing sessions were not changed');
    });

    it('uses email code by default, accepts pasted numeric codes, and offers password fallback', () => {
        const auth = TestBed.inject(AuthService);
        vi.spyOn(auth, 'requestLoginCode').mockReturnValue(of('challenge'));
        const verify = vi.spyOn(auth, 'verifyLoginCode').mockReturnValue(of({access_token: 'token', token_type: 'Bearer', expires_in: 900}));
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('input[type="password"]')).toBeNull();
        component.email.setValue('person@example.com');
        fixture.nativeElement.querySelector('form').dispatchEvent(new Event('submit'));
        fixture.detectChanges();
        const code = fixture.nativeElement.querySelector('input[autocomplete="one-time-code"]') as HTMLInputElement;
        expect(code.inputMode).toBe('numeric');
        expect(fixture.nativeElement.querySelector('.code-message')?.textContent).toContain('If an eligible account exists for person@example.com, we’ll try to email a code. If it doesn’t arrive, use your password or try again after 10 minutes.');
        code.value = '01234567';
        code.dispatchEvent(new Event('input'));
        fixture.nativeElement.querySelector('form').dispatchEvent(new Event('submit'));
        expect(verify).toHaveBeenCalledWith('challenge', '01234567', expect.any(String));
        const fallback = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(button => button.textContent?.includes('Use password'));
        fallback?.click();
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('input[type="password"]')).toBeTruthy();
    });

    it('resends a fresh challenge, clears the code, reports errors and allows changing email', () => {
        const auth = TestBed.inject(AuthService);
        const request = vi.spyOn(auth, 'requestLoginCode').mockReturnValueOnce(of('first')).mockReturnValueOnce(of('second'));
        vi.spyOn(auth, 'verifyLoginCode').mockReturnValue(throwError(() => new HttpErrorResponse({status: 401})));
        component.email.setValue('person@example.com');
        component.onSubmit();
        component.codeForm.controls.code.setValue('01234567');
        component.onSubmit();
        expect(component.errorMessage).toContain('invalid or expired');
        component.requestCode();
        expect(request).toHaveBeenCalledTimes(2);
        expect(component.codeForm.controls.code.value).toBe('');
        expect(component.errorMessage).toBe('');
        component.changeMode('email');
        expect(component.mode).toBe('email');
        expect(component.codeForm.controls.code.value).toBe('');
    });

    it('retains the active challenge and entered code after a rate-limited resend', () => {
        const auth = TestBed.inject(AuthService);
        vi.spyOn(auth, 'requestLoginCode').mockReturnValueOnce(of('original')).mockReturnValueOnce(throwError(() => new HttpErrorResponse({status: 429, headers: new HttpHeaders({'Retry-After': '45'})})));
        const verify = vi.spyOn(auth, 'verifyLoginCode').mockReturnValue(throwError(() => new HttpErrorResponse({status: 401})));
        component.verificationRecovered = 'Prior sessions may still be active.';
        component.email.setValue('person@example.com');
        component.onSubmit();
        expect(component.verificationRecovered).toBe('');
        component.codeForm.controls.code.setValue('01234567');
        component.requestCode();
        expect(component.mode).toBe('code');
        expect(component.codeForm.controls.code.value).toBe('01234567');
        expect(component.errorMessage).toContain('45 seconds');
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('.auth-request-error [role="alert"]')?.textContent).toContain('45 seconds');
        const fallback = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(button => button.textContent?.includes('Use password'));
        expect(fallback?.disabled).toBe(false);
        component.onSubmit();
        expect(verify).toHaveBeenCalledWith('original', '01234567', expect.any(String));
    });

    it('shows an hourly request cooldown and keeps password sign-in available', () => {
        vi.spyOn(TestBed.inject(AuthService), 'requestLoginCode').mockReturnValue(throwError(() => new HttpErrorResponse({status: 429, headers: new HttpHeaders({'Retry-After': '3600'})})));
        component.email.setValue('person@example.com');
        component.onSubmit();
        fixture.detectChanges();
        expect(component.errorMessage).toContain('3600 seconds');
        expect(fixture.nativeElement.querySelector('app-notice [role="alert"]')?.textContent).toContain('password');
        const fallback = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(button => button.textContent?.includes('Use password'));
        expect(fallback?.disabled).toBe(false);
        fallback?.click();
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('input[type="password"]')).toBeTruthy();
    });

    it.each([429, 503])('explains that verification %s requires recovery before password fallback', status => {
        const auth = TestBed.inject(AuthService);
        vi.spyOn(auth, 'requestLoginCode').mockReturnValue(of('challenge'));
        vi.spyOn(auth, 'verifyLoginCode').mockImplementation(() => {
            localStorage.setItem('zwei.pending-verification', '{}');
            return throwError(() => new HttpErrorResponse({status, headers: new HttpHeaders({'Retry-After': '3600'})}));
        });
        component.email.setValue('person@example.com');
        component.onSubmit();
        component.codeForm.controls.code.setValue('01234567');
        component.onSubmit();
        fixture.detectChanges();
        expect(component.pendingVerification).toBe(true);
        expect(component.errorMessage).toContain('use your password');
        const fallback = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(button => button.textContent?.includes('Use password instead'));
        expect(fallback?.disabled).toBe(false);
        expect(fixture.nativeElement.textContent).toContain('Restart sign-in');
    });

    it('requires an explicit safe transition before using password after an unconfirmed verification', () => {
        localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null}));
        const auth = TestBed.inject(AuthService);
        const choose = vi.spyOn(auth, 'chooseIndependentPassword').mockImplementation(() => {
            localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
            localStorage.removeItem('zwei.pending-verification');
            return of(void 0);
        });
        fixture.detectChanges();
        const button = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(item => item.textContent?.includes('Use password instead'));
        expect(button).toBeTruthy();
        button?.click();
        fixture.detectChanges();
        expect(choose).toHaveBeenCalledOnce();
        expect(component.pendingVerification).toBe(false);
        expect(fixture.nativeElement.textContent).toContain('may still have created a session');
        expect(fixture.nativeElement.textContent).toContain('did not sign it out');
        expect(fixture.nativeElement.textContent).toContain('Start new password session');
    });

    it('can choose password while verification is in flight without waiting for the UI subscription', () => {
        const auth = TestBed.inject(AuthService);
        const response = new Subject<Token>();
        let detached = false;
        vi.spyOn(auth, 'requestLoginCode').mockReturnValue(of('challenge'));
        vi.spyOn(auth, 'verifyLoginCode').mockImplementation(() => {
            localStorage.setItem('zwei.pending-verification', '{}');
            return response.pipe(finalize(() => detached = true));
        });
        const choose = vi.spyOn(auth, 'chooseIndependentPassword').mockImplementation(() => {
            localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
            localStorage.removeItem('zwei.pending-verification');
            return of(void 0);
        });
        component.email.setValue('person@example.com');
        component.onSubmit();
        component.codeForm.controls.code.setValue('01234567');
        component.onSubmit();
        fixture.detectChanges();
        expect(component.verificationInFlight).toBe(true);
        const button = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(item => item.textContent?.includes('Use password instead'));
        expect(button?.disabled).toBe(false);
        button?.click();
        fixture.detectChanges();
        expect(detached).toBe(true);
        expect(choose).toHaveBeenCalledOnce();
        expect(component.mode).toBe('password');
        expect(fixture.nativeElement.textContent).toContain('did not sign it out');
    });

    it('can choose password while an optional recovery request is stalled', () => {
        localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null}));
        const auth = TestBed.inject(AuthService);
        const recovery = new Subject<'fenced' | 'restart-safe'>();
        let detached = false;
        vi.spyOn(auth, 'recoverPendingVerification').mockReturnValue(recovery.pipe(finalize(() => detached = true)));
        const choose = vi.spyOn(auth, 'chooseIndependentPassword').mockImplementation(() => {
            localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
            localStorage.removeItem('zwei.pending-verification');
            return of(void 0);
        });
        fixture.detectChanges();
        component.recoverVerification();
        fixture.detectChanges();
        expect(component.verificationRecoveryInFlight).toBe(true);
        const button = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(item => item.textContent?.includes('Use password instead'));
        expect(button?.disabled).toBe(false);
        button?.click();
        fixture.detectChanges();
        expect(detached).toBe(true);
        expect(choose).toHaveBeenCalledOnce();
        expect(component.mode).toBe('password');
    });

    it('keeps recovery blocked if the explicit password transition fails', () => {
        localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null}));
        vi.spyOn(TestBed.inject(AuthService), 'chooseIndependentPassword').mockReturnValue(throwError(() => new Error('storage unavailable')));
        fixture.detectChanges();
        const button = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(item => item.textContent?.includes('Use password instead'));
        button?.click();
        fixture.detectChanges();
        expect(component.pendingVerification).toBe(true);
        expect(fixture.nativeElement.textContent).toContain('Could not safely continue to password sign-in');
        expect(component.mode).not.toBe('password');
    });

    it('retains the original challenge if a resend cannot queue an email', () => {
        const auth = TestBed.inject(AuthService);
        vi.spyOn(auth, 'requestLoginCode').mockReturnValueOnce(of('original')).mockReturnValueOnce(throwError(() => new HttpErrorResponse({status: 503})));
        const verify = vi.spyOn(auth, 'verifyLoginCode').mockReturnValue(throwError(() => new HttpErrorResponse({status: 401})));
        component.email.setValue('person@example.com');
        component.onSubmit();
        component.codeForm.controls.code.setValue('01234567');
        component.requestCode();
        expect(component.mode).toBe('code');
        expect(component.codeForm.controls.code.value).toBe('01234567');
        expect(component.errorMessage).toContain('current code may still work');
        component.onSubmit();
        expect(verify).toHaveBeenCalledWith('original', '01234567', expect.any(String));
    });

    it('allows the same code challenge to be corrected after a confirmed wrong-code response', () => {
        const auth = TestBed.inject(AuthService);
        vi.spyOn(auth, 'requestLoginCode').mockReturnValue(of('challenge'));
        vi.spyOn(auth, 'canRetryLoginCode').mockReturnValue(true);
        const verify = vi.spyOn(auth, 'verifyLoginCode')
            .mockImplementationOnce(() => {
                localStorage.setItem('zwei.pending-verification', '{}');
                return throwError(() => new LoginCodeWrongError());
            })
            .mockImplementationOnce(() => {
                localStorage.removeItem('zwei.pending-verification');
                return of({access_token: 'token', token_type: 'Bearer', expires_in: 900});
            });
        component.email.setValue('person@example.com');
        component.onSubmit();
        component.codeForm.controls.code.setValue('00000000');
        component.onSubmit();
        fixture.detectChanges();
        expect(component.pendingVerification).toBe(true);
        expect(fixture.nativeElement.textContent).toContain('The code was incorrect');
        const submit = fixture.nativeElement.querySelector('button[type="submit"]') as HTMLButtonElement;
        expect(submit.disabled).toBe(false);
        component.codeForm.controls.code.setValue('01234567');
        component.onSubmit();
        expect(verify).toHaveBeenCalledTimes(2);
        expect(verify.mock.calls[1][0]).toBe('challenge');
    });

    it('distinguishes invalid codes, rate limits and temporary errors', () => {
        const auth = TestBed.inject(AuthService);
        vi.spyOn(auth, 'requestLoginCode').mockReturnValue(of('challenge'));
        const verify = vi.spyOn(auth, 'verifyLoginCode');
        component.email.setValue('person@example.com');
        component.onSubmit();
        component.codeForm.controls.code.setValue('01234567');
        for (const [status, message] of [[401, 'invalid or expired'], [429, 'Too many attempts'], [503, 'temporarily unavailable'], [0, 'temporarily unavailable']] as const) {
            verify.mockReturnValueOnce(throwError(() => new HttpErrorResponse({status})));
            component.onSubmit();
            expect(component.errorMessage).toContain(message);
        }
    });

    it('blocks duplicate requests and recovery controls while a request is pending', () => {
        const pending = new Subject<string>();
        const request = vi.spyOn(TestBed.inject(AuthService), 'requestLoginCode').mockReturnValue(pending);
        component.email.setValue('person@example.com');
        component.onSubmit();
        component.onSubmit();
        component.changeMode('password');
        expect(component.mode).toBe('email');
        expect(request).toHaveBeenCalledTimes(1);
        pending.next('challenge');
        pending.complete();
        expect(component.mode).toBe('code');
    });

    it('uses password only on the admin host', () => {
        vi.spyOn(TestBed.inject(HostService), 'isAdminHost').mockReturnValue(true);
        const availability = vi.mocked(TestBed.inject(AuthService).loginCodeAvailability);
        availability.mockClear();
        const admin = TestBed.createComponent(LoginComponent);
        admin.detectChanges();
        expect(admin.nativeElement.querySelector('input[type="password"]')).toBeTruthy();
        expect(admin.nativeElement.textContent).not.toContain('Use email code');
        expect(admin.nativeElement.textContent).not.toContain('Use password');
        expect(availability).not.toHaveBeenCalled();
    });

    it('defaults to password when OTP is explicitly unavailable', () => {
        vi.mocked(TestBed.inject(AuthService).loginCodeAvailability).mockReturnValue(of(false));
        component.checkCodeAvailability();
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('input[type="password"]')).toBeTruthy();
        expect(fixture.nativeElement.textContent).toContain('Email code sign-in is unavailable');
        expect(fixture.nativeElement.textContent).not.toContain('Use email code');
    });

    it('offers an explicitly independent password session when OTP is unavailable after recovery', () => {
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
        vi.mocked(TestBed.inject(AuthService).loginCodeAvailability).mockReturnValue(of(false));
        component.checkCodeAvailability();
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('input[type="password"]')).toBeTruthy();
        expect(fixture.nativeElement.textContent).toContain('Start new password session');
        expect(fixture.nativeElement.textContent).toContain('Existing sessions may still be active');
    });

    it('falls back to password with a retry notice when availability could not be checked', () => {
        vi.mocked(TestBed.inject(AuthService).loginCodeAvailability).mockReturnValue(throwError(() => new Error('offline')));
        component.checkCodeAvailability();
        fixture.detectChanges();
        expect(fixture.nativeElement.textContent).toContain('could not check email code availability');
        expect(fixture.nativeElement.querySelector('input[type="password"]')).toBeTruthy();
    });

    it('blocks sign-in until explicit recovery is confirmed and retains retry after failure', () => {
        localStorage.setItem('zwei.pending-verification', JSON.stringify({challenge_id: 'A'.repeat(43), device_id: 'device-123', pre_binding: null}));
        const auth = TestBed.inject(AuthService);
        const recover = vi.spyOn(auth, 'recoverPendingVerification')
            .mockReturnValueOnce(throwError(() => new Error('proof missing')))
            .mockImplementationOnce(() => { localStorage.removeItem('zwei.pending-verification'); return of('fenced' as const); });
        component.email.setValue('person@example.com');
        fixture.detectChanges();
        const submit = fixture.nativeElement.querySelector('button[type="submit"]') as HTMLButtonElement;
        expect(submit.disabled).toBe(true);
        const button = () => Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(item => item.textContent?.includes('Restart sign-in'));
        button()?.click();
        fixture.detectChanges();
        expect(fixture.nativeElement.textContent).toContain('Recovery could not be confirmed');
        expect(fixture.nativeElement.textContent).toContain('prior sessions may still be active');
        expect(component.pendingVerification).toBe(true);
        button()?.click();
        fixture.detectChanges();
        expect(recover).toHaveBeenCalledTimes(2);
        expect(component.pendingVerification).toBe(false);
        expect(fixture.nativeElement.textContent).toContain('Choose a sign-in method');
        expect(submit.disabled).toBe(false);
    });

    it('requires a separate warned local-forget action after a legacy fence conflict', () => {
        localStorage.setItem('zwei.pending-verification', '{}');
        const auth = TestBed.inject(AuthService);
        vi.spyOn(auth, 'recoverPendingVerification').mockReturnValue(throwError(() => new LegacyVerificationBindingConflictError()));
        const forget = vi.spyOn(auth, 'forgetLegacyVerificationBinding').mockImplementation(() => { localStorage.removeItem('zwei.pending-verification'); return of(void 0); });
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        expect(fixture.nativeElement.textContent).not.toContain('Forget local sign-in');
        const click = (name: string) => Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(item => item.textContent?.includes(name))?.click();
        click('Restart sign-in');
        fixture.detectChanges();
        expect(fixture.nativeElement.textContent).toContain('does not sign out or revoke any server session');
        expect(forget).not.toHaveBeenCalled();
        click('Forget local sign-in');
        fixture.detectChanges();
        expect(forget).toHaveBeenCalledOnce();
        expect(component.pendingVerification).toBe(false);
        expect(fixture.nativeElement.textContent).toContain('Server sessions may still be active');
    });

    it('shows actionable retry timing without claiming recovery success', () => {
        localStorage.setItem('zwei.pending-verification', '{}');
        vi.spyOn(TestBed.inject(AuthService), 'recoverPendingVerification').mockReturnValue(throwError(() => new VerificationRestartPendingError(7)));
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(item => item.textContent?.includes('Restart sign-in'))?.click();
        fixture.detectChanges();
        expect(fixture.nativeElement.textContent).toContain('Retry after 7 seconds');
        expect(component.pendingVerification).toBe(true);
        expect(component.verificationRecovered).toBe('');
    });

    it('uses singular wording for a one-second restart retry', () => {
        localStorage.setItem('zwei.pending-verification', '{}');
        vi.spyOn(TestBed.inject(AuthService), 'recoverPendingVerification').mockReturnValue(throwError(() => new VerificationRestartPendingError(1)));
        fixture.detectChanges();
        Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(item => item.textContent?.includes('Restart sign-in'))?.click();
        fixture.detectChanges();
        expect(fixture.nativeElement.textContent).toContain('Retry after 1 second.');
    });

    it('explains that password sign-in starts a separate session after recovery', () => {
        localStorage.setItem('zwei.explicit-otp-policy', JSON.stringify({allowed_binding: null}));
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        const button = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(item => item.textContent?.includes('Use password'));
        expect(button?.disabled).toBe(false);
        button?.click();
        fixture.detectChanges();
        expect(fixture.nativeElement.textContent).toContain('Password sign-in starts a new independent browser session');
        expect(fixture.nativeElement.textContent).toContain('Start new password session');
    });

    it('shows session recovery and retries without submitting credentials', () => {
        const auth = TestBed.inject(AuthService);
        auth.restoreFailure = 'temporarily-unavailable';
        const restore = vi.spyOn(auth, 'restore').mockReturnValue(of(null));
        const login = vi.spyOn(auth, 'login');
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        expect(fixture.nativeElement.textContent).toContain('temporarily unavailable');
        const button = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
            .find(item => item.textContent?.includes('Retry session'));
        expect(button).toBeTruthy();
        button?.click();
        expect(restore).toHaveBeenCalled();
        expect(login).not.toHaveBeenCalled();
    });

    it('keeps failed sign-in feedback visible in the page as an accessible error notice', () => {
        component.errorMessage = 'Email or password is incorrect.';
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        const notice = fixture.nativeElement.querySelector('app-notice [role="alert"]') as HTMLElement;
        expect(notice.textContent).toContain('Email or password is incorrect.');
    });
});
