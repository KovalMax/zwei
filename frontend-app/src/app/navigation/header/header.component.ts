import {ChangeDetectorRef, Component, HostListener, OnDestroy, OnInit, ViewChild} from '@angular/core';
import {MatMenuTrigger} from '@angular/material/menu';
import {AccountActions} from '../account-actions.service';
import {HostService} from '../../auth/host.service';
import {AuthService, LogoutCookieUnclearedError} from '../../auth/auth.service';
import {NavigationEnd, Router} from '@angular/router';
import {catchError, EMPTY, finalize, Subscription, switchMap} from 'rxjs';
import {Profile} from '../../auth/profile.model';
import {PwaService} from '../../pwa/pwa.service';
import {PushEnrollmentService} from '../../pwa/push-enrollment.service';
import {AUTH_LOCK_RECOVERY, AuthCookieLockUnavailableError} from '../../auth/auth-cookie-lock.service';

@Component({
    standalone: false,
    selector: 'app-header',
    templateUrl: './header.component.html',
    styleUrls: ['./header.component.css']
})
export class HeaderComponent implements OnInit, OnDestroy {
    @ViewChild(MatMenuTrigger) private accountMenuTrigger?: MatMenuTrigger;
    public isAuthenticated = false;
    public profile?: Profile;
    public get isDarkTheme(): boolean { return this.actions.isDark(); }
    public logoutError = false;
    public logoutCookieUncleared = false;
    public logoutLockUnavailable = false;
    public readonly lockRecovery = AUTH_LOCK_RECOVERY;
    private readonly subscriptions = new Subscription();
    private sessionRevision = 0;
    private logoutInFlight = false;

    constructor(private authService: AuthService, private router: Router, private changeDetector: ChangeDetectorRef, public readonly pwa: PwaService, private readonly push: PushEnrollmentService, private readonly actions: AccountActions, private readonly host: HostService) {
    }

    public get brandName(): string {
        return this.host.isAdminHost() ? 'Zwei administration' : 'zwei';
    }

    public get workspace(): boolean {
        const path = this.router.url?.split(/[?#]/)[0];
        return !this.host.isAdminHost() && (path === '/home' || path === '/profile');
    }

    public ngOnInit(): void {
        this.subscriptions.add(this.router.events.subscribe(event => {
            if (event instanceof NavigationEnd) this.changeDetector.markForCheck();
        }));
        this.subscriptions.add(this.actions.signOutRequested.subscribe(() => this.onLogout()));
        this.subscriptions.add(this.authService.token.pipe(switchMap(token => {
            const lostSession = this.isAuthenticated && !token;
            this.profile = undefined;
            this.isAuthenticated = !!token;
            // Local sign-out owns its own settlement. Other tabs must not wait for a 401.
            if (lostSession && !this.logoutInFlight && this.workspace) void this.router.navigate(['login']);
            if (token) {
                this.sessionRevision++;
                this.logoutError = false;
            }
            this.pwa.setAuthenticated(this.isAuthenticated);
            this.changeDetector.markForCheck();
            return token ? this.authService.profile().pipe(catchError(() => EMPTY)) : EMPTY;
        })).subscribe(profile => {
            this.profile = profile;
            this.changeDetector.markForCheck();
        }));
    }

    public ngOnDestroy(): void {
        this.subscriptions.unsubscribe();
    }

    @HostListener('window:resize')
    public onWindowResize(): void {
        this.applyAccountMenuTheme();
    }

    public onLogout(): void {
        if (this.logoutInFlight) return;
        this.logoutInFlight = true;
        const revision = this.sessionRevision;
        this.logoutError = false;
        this.logoutCookieUncleared = false;
        this.logoutLockUnavailable = false;
        this.changeDetector.markForCheck();
        this.authService.logout().pipe(finalize(() => this.logoutInFlight = false)).subscribe({
            next: async () => {
                if (revision !== this.sessionRevision) return;
                await this.push.unsubscribeLocal();
                if (revision === this.sessionRevision) await this.router.navigate(['login']);
            },
            error: (error: unknown) => {
                if (revision !== this.sessionRevision) return;
                if (this.authService.pendingLogout) {
                    // The login page confirms this sign-out. Retrying from here would start another one.
                    void this.router.navigate(['login']);
                    return;
                }
                this.logoutError = true;
                this.logoutCookieUncleared = error instanceof LogoutCookieUnclearedError;
                this.logoutLockUnavailable = error instanceof AuthCookieLockUnavailableError;
                if (this.logoutCookieUncleared) void this.push.unsubscribeLocal();
                this.changeDetector.markForCheck();
            },
        });
    }

    public get logoutLabel(): string { return 'Sign out all sessions'; }

    public toggleTheme(): void {
        this.actions.setDark(!this.isDarkTheme);
    }

    public applyAccountMenuTheme(): void {
        if (this.workspace) return;
        const panel = document.querySelector<HTMLElement>('.cdk-overlay-container .mat-mdc-menu-panel');
        if (!panel) return;
        this.accountMenuTrigger?.updatePosition();
        const foreground = this.isDarkTheme ? '#edf2fa' : '#172033';
        panel.classList.toggle('account-menu-panel-dark', this.isDarkTheme);
        panel.classList.toggle('account-menu-panel-light', !this.isDarkTheme);
        panel.style.setProperty('background-color', this.isDarkTheme ? '#263546' : '#fff', 'important');
        panel.style.setProperty('color', foreground, 'important');
        panel.style.setProperty('--mat-menu-item-label-text-color', foreground, 'important');
        panel.style.setProperty('--mat-menu-item-icon-color', foreground, 'important');
        panel.querySelectorAll<HTMLElement>('.mat-mdc-menu-item, .mat-mdc-menu-item *').forEach(item => item.style.setProperty('color', foreground, 'important'));
        panel.querySelectorAll<HTMLElement>('.mat-mdc-menu-item[disabled]').forEach(item => item.style.setProperty('opacity', '1', 'important'));
        panel.querySelector<HTMLElement>('.account-menu-name')?.style.setProperty('color', this.isDarkTheme ? '#f1f5f9' : '#172033', 'important');
        panel.querySelector<HTMLElement>('.account-menu-email')?.style.setProperty('color', this.isDarkTheme ? '#aebdd0' : '#4c6077', 'important');
    }

    public install(): void {
        void this.pwa.install();
    }

    public refreshApp(): void {
        void this.pwa.refreshApp();
    }

}
