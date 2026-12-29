import {ComponentFixture, TestBed} from '@angular/core/testing';
import {OverlayContainer} from '@angular/cdk/overlay';

import {HeaderComponent} from './header.component';
import {AccountActions} from '../account-actions.service';
import {Profile} from '../../auth/profile.model';
import {AppModule} from '../../app.module';
import {AuthService} from '../../auth/auth.service';
import {HostService} from '../../auth/host.service';
import {Router} from '@angular/router';
import {EMPTY, Subject} from 'rxjs';
import {PushEnrollmentService} from '../../pwa/push-enrollment.service';
import {LogoutCookieUnclearedError} from '../../auth/auth.service';
import {throwError} from 'rxjs';
import {AuthCookieLockUnavailableError} from '../../auth/auth-cookie-lock.service';

describe('HeaderComponent', () => {
    let component: HeaderComponent;
    let fixture: ComponentFixture<HeaderComponent>;

    beforeEach(async () => {
        await TestBed.configureTestingModule({
            imports: [AppModule]
        })
            .compileComponents();
    });

    beforeEach(() => {
        fixture = TestBed.createComponent(HeaderComponent);
        component = fixture.componentInstance;
    });

    it.each([true, false])('uses host-specific toolbar branding (KYC: %s)', admin => {
        vi.spyOn(TestBed.inject(HostService), 'isAdminHost').mockReturnValue(admin);
        fixture.detectChanges();
        const brand: HTMLAnchorElement = fixture.nativeElement.querySelector('.topbar .brand');
        expect(brand.textContent?.trim()).toBe(admin ? 'Zwei administration' : 'zwei');
        expect(brand.getAttribute('aria-label')).toBe(admin ? 'Zwei administration home' : 'zwei home');
        expect(brand.querySelectorAll('img')).toHaveLength(1);
    });

    it.each(['/home#calls', '/profile?tab=Account', '/admin'])('keeps logout recovery and scopes the toolbar on %s', route => {
        vi.spyOn(TestBed.inject(Router), 'url', 'get').mockReturnValue(route);
        component.logoutError = true;
        fixture.detectChanges();
        expect(!!fixture.nativeElement.querySelector('.topbar')).toBe(route === '/admin');
        expect(fixture.nativeElement.querySelector('.header-logout-notice').textContent).toContain('Sign out could not be completed.');
        expect(fixture.nativeElement.querySelector('.header-logout-notice button')).toBeNull();
    });

    it('drops previous profiles on account change and ignores late responses after logout', () => {
        const auth = TestBed.inject(AuthService);
        const token = {access_token: 'a', token_type: 'Bearer', expires_in: 60};
        const first = new Subject<Profile>();
        const second = new Subject<Profile>();
        vi.spyOn(auth, 'profile').mockReturnValueOnce(first).mockReturnValue(second);
        fixture.detectChanges();
        auth.token.next(token);
        const profile = {id: 'a', email: 'a@example.test', display_name: 'A', retention_period: '', auto_load_approved_media: false};
        first.next(profile);
        expect(component.profile?.id).toBe('a');
        auth.token.next({...token, access_token: 'b'});
        expect(component.profile).toBeUndefined();
        second.next({...profile, id: 'b'});
        first.next(profile);
        expect(component.profile?.id).toBe('b');
        auth.token.next(null);
        second.next(profile);
        expect(component.profile).toBeUndefined();
        expect(first.observed || second.observed).toBe(false);
    });

    it('leaves the workspace when another tab ends the session without starting a second logout', () => {
        const router = TestBed.inject(Router);
        vi.spyOn(router, 'url', 'get').mockReturnValue('/home');
        const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
        const auth = TestBed.inject(AuthService);
        vi.spyOn(auth, 'profile').mockReturnValue(EMPTY);
        const logout = vi.spyOn(auth, 'logout');
        fixture.detectChanges();
        auth.token.next({access_token: 'a', token_type: 'Bearer', expires_in: 60});
        auth.token.next({access_token: 'b', token_type: 'Bearer', expires_in: 60});
        expect(navigate).not.toHaveBeenCalled();
        auth.token.next(null);
        auth.token.next(null);
        expect(navigate).toHaveBeenCalledExactlyOnceWith(['login']);
        expect(logout).not.toHaveBeenCalled();
    });

    it('should create', () => {
        expect(component).toBeTruthy();
    });

    it('uses the chat-bubble brand icon instead of a lettermark', () => {
        fixture.detectChanges();

        const brand = fixture.nativeElement.querySelector('.brand') as HTMLAnchorElement;
        const icon = brand.querySelector('.brand-mark') as HTMLImageElement;

        expect(icon.getAttribute('src')).toBe('assets/zwei-app-icon.svg');
        expect(icon.getAttribute('alt')).toBe('');
        expect(brand.textContent?.trim()).toBe('zwei');
    });

    it('waits for server logout before best-effort local push unsubscribe and login navigation', async () => {
        const auth = TestBed.inject(AuthService);
        const push = TestBed.inject(PushEnrollmentService);
        const router = TestBed.inject(Router);
        const revoke = new Subject<void>();
        vi.spyOn(auth, 'logout').mockReturnValue(revoke.asObservable());
        const unsubscribe = vi.spyOn(push, 'unsubscribeLocal').mockResolvedValue();
        const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);

        component.onLogout();
        expect(unsubscribe).not.toHaveBeenCalled();
        expect(navigate).not.toHaveBeenCalled();
        revoke.next();
        revoke.complete();
        await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith(['login']));
        expect(unsubscribe).toHaveBeenCalledOnce();
    });

    it('requires a new Profile request to retry a failed sign-out without a workspace toolbar', () => {
        vi.spyOn(TestBed.inject(Router), 'url', 'get').mockReturnValue('/home');
        const logout = vi.spyOn(TestBed.inject(AuthService), 'logout')
            .mockReturnValueOnce(throwError(() => new Error('offline')))
            .mockReturnValueOnce(EMPTY);
        fixture.detectChanges();
        TestBed.inject(AccountActions).requestSignOut();
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('.topbar')).toBeNull();
        expect(fixture.nativeElement.querySelector('.header-logout-notice').textContent).toContain('Sign out could not be completed.');
        expect(fixture.nativeElement.querySelector('.header-logout-notice button')).toBeNull();
        expect(logout).toHaveBeenCalledOnce();
        TestBed.inject(AccountActions).requestSignOut();
        fixture.detectChanges();
        expect(logout).toHaveBeenCalledTimes(2);
        expect(fixture.nativeElement.querySelector('.header-logout-notice')).toBeNull();
    });

    it('reports an uncleared cookie without offering a revoked-bearer retry', () => {
        vi.spyOn(TestBed.inject(AuthService), 'logout').mockReturnValue(throwError(() => new LogoutCookieUnclearedError()));
        const push = vi.spyOn(TestBed.inject(PushEnrollmentService), 'unsubscribeLocal').mockResolvedValue();
        fixture.detectChanges();
        component.onLogout();
        fixture.detectChanges();
        const alert = fixture.nativeElement.querySelector('[role="alert"]') as HTMLElement;
        expect(alert.textContent).toContain('sessions were revoked');
        expect(alert.querySelector('button')).toBeNull();
        expect(push).toHaveBeenCalledOnce();
    });

    it('does not claim revocation when safe logout is unavailable', () => {
        vi.spyOn(TestBed.inject(AuthService), 'logout').mockReturnValue(throwError(() => new AuthCookieLockUnavailableError()));
        const navigate = vi.spyOn(TestBed.inject(Router), 'navigate');
        fixture.detectChanges();
        component.onLogout();
        fixture.detectChanges();
        const alert = fixture.nativeElement.querySelector('[role="alert"]') as HTMLElement;
        expect(alert.textContent).toContain('server session may still be active');
        expect(alert.textContent).toContain('Web Locks');
        expect(navigate).not.toHaveBeenCalled();
    });

    it('leaves an unconfirmed sign-out to the login page, which can confirm it without repeating it', () => {
        const auth = TestBed.inject(AuthService);
        vi.spyOn(auth, 'pendingLogout', 'get').mockReturnValue(true);
        vi.spyOn(auth, 'logout').mockReturnValue(throwError(() => new Error('lost response')));
        const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
        fixture.detectChanges();
        component.onLogout();
        fixture.detectChanges();
        expect(navigate).toHaveBeenCalledExactlyOnceWith(['login']);
        expect(fixture.nativeElement.querySelector('.header-logout-notice')).toBeNull();
    });

    it('drops the notice of an earlier sign-out when a new session starts', () => {
        const auth = TestBed.inject(AuthService);
        vi.spyOn(auth, 'profile').mockReturnValue(EMPTY);
        vi.spyOn(auth, 'logout').mockReturnValue(throwError(() => new Error('not dispatched')));
        fixture.detectChanges();
        component.onLogout();
        auth.token.next(null);
        fixture.detectChanges();
        const notice = fixture.nativeElement.querySelector('.header-logout-notice');
        expect(notice?.textContent).toContain('Sign out could not be completed.');
        expect(notice?.querySelector('button')).toBeNull();

        auth.token.next({token_type: 'Bearer', access_token: 'new-session', expires_in: 0});
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('.header-logout-notice')).toBeNull();
    });

    it('ignores an earlier sign-out failure after a new session starts', () => {
        const auth = TestBed.inject(AuthService);
        const revoke = new Subject<void>();
        const logout = vi.spyOn(auth, 'logout').mockReturnValue(revoke);
        vi.spyOn(auth, 'profile').mockReturnValue(EMPTY);
        const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
        fixture.detectChanges();
        component.onLogout();
        component.onLogout();
        expect(logout).toHaveBeenCalledOnce();

        auth.token.next({token_type: 'Bearer', access_token: 'new-session', expires_in: 0});
        revoke.error(new Error('late response'));
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('.header-logout-notice')).toBeNull();
        expect(navigate).not.toHaveBeenCalled();
    });

    it('leaves account menu placement to the Material trigger in mobile and desktop viewports', () => {
        const overlay = document.createElement('div');
        overlay.className = 'cdk-overlay-container';
        const panel = document.createElement('div');
        panel.className = 'mat-mdc-menu-panel';
        panel.style.setProperty('background-color', 'rgb(38, 53, 70)', 'important');
        overlay.append(panel);
        document.body.append(overlay);
        try {
            component.applyAccountMenuTheme();
            for (const property of ['position', 'top', 'right', 'bottom', 'left', 'transform']) {
                expect(panel.style.getPropertyValue(property), `${property} should remain controlled by Material`).toBe('');
            }

            component.onWindowResize();

            for (const property of ['position', 'top', 'right', 'bottom', 'left', 'transform']) {
                expect(panel.style.getPropertyValue(property), `${property} override should be cleared`).toBe('');
            }
            expect(panel.style.getPropertyValue('background-color')).toBe('rgb(38, 53, 70)');
        } finally {
            overlay.remove();
        }
    });

    it('dismisses the account menu and restores trigger focus when its backdrop is clicked', async () => {
        const auth = TestBed.inject(AuthService);
        vi.spyOn(auth, 'profile').mockReturnValue(EMPTY);
        fixture.detectChanges();
        auth.token.next({token_type: 'Bearer', access_token: 'test-token', expires_in: 0});
        fixture.detectChanges();
        const trigger = fixture.nativeElement.querySelector('.account-button') as HTMLButtonElement;
        trigger.click();
        fixture.detectChanges();

        const overlay = TestBed.inject(OverlayContainer).getContainerElement();
        expect(overlay.querySelector('[role="menu"]')).not.toBeNull();
        // The Playwright flow checks viewport hit testing on the complete page.
        // Here the fixture verifies the component's Material dismissal contract.
        const backdrop = overlay.querySelector<HTMLElement>('.cdk-overlay-backdrop');
        expect(backdrop).not.toBeNull();
        backdrop?.click();

        await vi.waitFor(() => {
            fixture.detectChanges();
            expect(trigger.getAttribute('aria-expanded')).toBe('false');
            expect(document.activeElement).toBe(trigger);
        });
    });
});
