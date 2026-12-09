import {ComponentFixture, TestBed} from '@angular/core/testing';

import {LoginComponent} from './login.component';
import {AppModule} from '../app.module';
import {AuthService, LoginCodeWrongError, VerificationRestartPendingError} from '../auth/auth.service';
import {of, Subject, throwError} from 'rxjs';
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

    afterEach(() => { vi.useRealTimers(); localStorage.removeItem('zwei.auth.v3.session:https://auth.localhost'); });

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
        expect(fixture.nativeElement.querySelector('.code-message')?.textContent).toContain('If an eligible account exists for person@example.com, we’ll try to email a code. If it doesn’t arrive, use your password or request another after the cooldown.');
        expect(component.resendCooldownSeconds).toBe(30);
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
        vi.useFakeTimers();
        const auth = TestBed.inject(AuthService);
        const request = vi.spyOn(auth, 'requestLoginCode').mockReturnValueOnce(of('first')).mockReturnValueOnce(of('second'));
        vi.spyOn(auth, 'verifyLoginCode').mockReturnValue(throwError(() => new HttpErrorResponse({status: 401})));
        component.email.setValue('person@example.com');
        component.onSubmit();
        component.codeForm.controls.code.setValue('01234567');
        component.onSubmit();
        expect(component.errorMessage).toContain('invalid or expired');
        vi.advanceTimersByTime(30_000);
        component.requestCode();
        expect(request).toHaveBeenCalledTimes(2);
        expect(component.codeForm.controls.code.value).toBe('');
        expect(component.errorMessage).toBe('');
        component.changeMode('email');
        expect(component.mode).toBe('email');
        expect(component.codeForm.controls.code.value).toBe('');
    });

    it('disables resend for 30 seconds, then enables it and honors server Retry-After', () => {
        vi.useFakeTimers();
        try {
            const auth = TestBed.inject(AuthService);
            vi.spyOn(auth, 'requestLoginCode')
                .mockReturnValueOnce(of('first'))
                .mockReturnValueOnce(throwError(() => new HttpErrorResponse({status: 429, headers: new HttpHeaders({'Retry-After': '60'})})));
            component.email.setValue('person@example.com');
            component.onSubmit();
            fixture.detectChanges();
            const resend = fixture.nativeElement.querySelector('button.auth-text-action') as HTMLButtonElement;
            expect(resend.disabled).toBe(true);
            expect(resend.textContent).toContain('30s');
            component.requestCode();
            expect(auth.requestLoginCode).toHaveBeenCalledTimes(1);

            vi.advanceTimersByTime(30_000);
            fixture.detectChanges();
            expect(component.resendCooldownSeconds).toBe(0);
            expect(resend.disabled).toBe(false);
            component.requestCode();
            fixture.detectChanges();
            expect(component.resendCooldownSeconds).toBe(60);
            expect(resend.disabled).toBe(true);
            expect(resend.textContent).toContain('60s');
        } finally {
            vi.useRealTimers();
        }
    });

    it('retains the active challenge and entered code after a rate-limited resend', () => {
        vi.useFakeTimers();
        const auth = TestBed.inject(AuthService);
        vi.spyOn(auth, 'requestLoginCode').mockReturnValueOnce(of('original')).mockReturnValueOnce(throwError(() => new HttpErrorResponse({status: 429, headers: new HttpHeaders({'Retry-After': '45'})})));
        const verify = vi.spyOn(auth, 'verifyLoginCode').mockReturnValue(throwError(() => new HttpErrorResponse({status: 401})));
        component.verificationRecovered = 'Prior sessions may still be active.';
        component.email.setValue('person@example.com');
        component.onSubmit();
        expect(component.verificationRecovered).toBe('');
        component.codeForm.controls.code.setValue('01234567');
        vi.advanceTimersByTime(30_000);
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

    it('retains the original challenge if a resend cannot queue an email', () => {
        vi.useFakeTimers();
        const auth = TestBed.inject(AuthService);
        vi.spyOn(auth, 'requestLoginCode').mockReturnValueOnce(of('original')).mockReturnValueOnce(throwError(() => new HttpErrorResponse({status: 503})));
        const verify = vi.spyOn(auth, 'verifyLoginCode').mockReturnValue(throwError(() => new HttpErrorResponse({status: 401})));
        component.email.setValue('person@example.com');
        component.onSubmit();
        component.codeForm.controls.code.setValue('01234567');
        vi.advanceTimersByTime(30_000);
        component.requestCode();
        expect(component.mode).toBe('code');
        expect(component.codeForm.controls.code.value).toBe('01234567');
        expect(component.errorMessage).toContain('current code may still work');
        component.onSubmit();
        expect(verify).toHaveBeenCalledWith('original', '01234567', expect.any(String));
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

    it('falls back to password with a retry notice when availability could not be checked', () => {
        vi.mocked(TestBed.inject(AuthService).loginCodeAvailability).mockReturnValue(throwError(() => new Error('offline')));
        component.checkCodeAvailability();
        fixture.detectChanges();
        expect(fixture.nativeElement.textContent).toContain('could not check email code availability');
        expect(fixture.nativeElement.querySelector('input[type="password"]')).toBeTruthy();
    });

    it('keeps failed sign-in feedback visible in the page as an accessible error notice', () => {
        component.errorMessage = 'Email or password is incorrect.';
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        const notice = fixture.nativeElement.querySelector('app-notice [role="alert"]') as HTMLElement;
        expect(notice.textContent).toContain('Email or password is incorrect.');
    });

    it('keeps simultaneous sign-in and session-restore errors in flow before the form', () => {
        TestBed.inject(AuthService).restoreFailure = 'temporarily-unavailable';
        component.changeMode('password');
        component.errorMessage = 'The app needs an update.';
        fixture.detectChanges();

        const card = fixture.nativeElement.querySelector('.auth-card') as HTMLElement;
        const requestNotice = card.querySelector('.auth-request-error') as HTMLElement;
        const restoreNotice = Array.from(card.querySelectorAll('app-notice'))
            .find(notice => notice.textContent?.includes("We couldn't restore your session")) as HTMLElement;
        const form = card.querySelector('form.auth-form') as HTMLElement;

        expect(requestNotice.parentElement).toBe(card);
        expect(restoreNotice.parentElement).toBe(card);
        expect(card.children.item(Array.from(card.children).indexOf(requestNotice))).toBe(requestNotice);
        expect(requestNotice.compareDocumentPosition(restoreNotice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(restoreNotice.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });
});
