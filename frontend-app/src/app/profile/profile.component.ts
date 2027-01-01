import {ChangeDetectionStrategy, ChangeDetectorRef, Component, EventEmitter, Inject, Input, OnDestroy, OnInit, Optional, Output, signal, ViewChild} from '@angular/core';
import {CommonModule} from '@angular/common';
import {Router, RouterLink} from '@angular/router';
import {WorkspaceNavigationComponent, WorkspaceSection} from '../home/workspace-navigation.component';
import {PwaService} from '../pwa/pwa.service';
import {MatTooltipModule} from '@angular/material/tooltip';
import {SharedModule} from '../shared/shared.module';
import {AuthService} from '../auth/auth.service';
import {Profile} from '../auth/profile.model';
import {HostService} from '../auth/host.service';
import {ClientDiagnosticsService} from '../shared/client-diagnostics.service';
import {HttpErrorResponse} from '@angular/common/http';
import {AlertMode, BrowserNotificationService} from '../notifications/notification.service';
import {firstValueFrom, Subscription, timer} from 'rxjs';
import {PushEnrollmentService} from '../pwa/push-enrollment.service';
import {BrowserSettingsComponent} from './browser-settings.component';
import {AvatarComponent} from '../shared/avatar.component';
import {AccountActions} from '../navigation/account-actions.service';

@Component({
    standalone: true,
    imports: [CommonModule, RouterLink, MatTooltipModule, SharedModule, BrowserSettingsComponent, AvatarComponent, WorkspaceNavigationComponent],
    changeDetection: ChangeDetectionStrategy.OnPush,
    selector: 'app-profile',
    templateUrl: './profile.component.html',
    styleUrls: ['./profile.component.css']
})
export class ProfileComponent implements OnInit, OnDestroy {
    private readonly browserSettings = signal<BrowserSettingsComponent | undefined>(undefined);
    @ViewChild(BrowserSettingsComponent)
    protected set settings(value: BrowserSettingsComponent | undefined) { this.browserSettings.set(value); }
    protected get settings(): BrowserSettingsComponent | undefined { return this.browserSettings(); }
    protected editIdentity(status = false): void {
        this.settings?.editIdentity(status);
    }
    protected readonly tabs = ['Account', 'Alerts', 'Calls'] as const;
    protected tab: typeof this.tabs[number] = 'Account';
    @Input() public embedded = false;
    @Input() public active = true;
    @Output() public readonly back = new EventEmitter<void>();
    @Output() public readonly profileChanged = new EventEmitter<Profile>();
    public profile?: Profile;
    public identitySaved(display_name: string): void {
        if (!this.profile) return;
        this.profile = {...this.profile, display_name};
        this.profileChanged.emit(this.profile);
    }
    public error = false;
    public refreshing = false;
    public readonly refreshCue = signal(false);
    private refreshCueTimer?: Subscription;
    public refreshError = false;
    public mediaSaving = false;
    public mediaSaveError = false;
    public alertMode?: AlertMode;
    public alertSaveError = false;
    public alertSaving = false;
    public readonly savedPreference = signal<'alerts' | 'media' | undefined>(undefined);
    private savedTimer?: Subscription;
    private destroyed = false;

    private showSaved(preference?: 'alerts' | 'media'): void {
        this.savedTimer?.unsubscribe();
        if (this.destroyed) return;
        this.savedPreference.set(preference);
        if (preference) this.savedTimer = timer(3500).subscribe(() => this.savedPreference.set(undefined));
    }
    public pushSaving = false;
    public pushError = '';
    public pushSuccess = false;
    public readonly backRoute: string;
    public readonly backLabel: string;

    constructor(private authService: AuthService, private changeDetector: ChangeDetectorRef, host: HostService,
                public readonly notifications: BrowserNotificationService,
                @Optional() @Inject(PushEnrollmentService) public readonly push?: PushEnrollmentService,
                @Inject(AccountActions) protected readonly actions?: AccountActions,
                @Optional() @Inject(Router) private readonly router?: Router,
                @Optional() @Inject(PwaService) protected readonly pwa?: PwaService,
                @Optional() private readonly diagnostics?: ClientDiagnosticsService) {
        this.backRoute = host.isAdminHost() ? '/admin' : '/home';
        this.backLabel = host.isAdminHost() ? 'Back to KYC admin' : 'Back to chats';
    }

    protected navigateWorkspace(section: WorkspaceSection): void {
        if (section === 'me') return;
        void this.router?.navigate(['/home'], {fragment: section === 'chats' ? undefined : section});
    }

    protected async install(): Promise<void> {
        await this.pwa?.install();
        this.changeDetector.markForCheck();
    }

    public async enablePush(): Promise<void> {
        if (this.refreshing || this.pushSaving || this.alertMode !== 'notifications' || !this.push) return;
        this.pushSaving = true;
        this.pushError = '';
        this.pushSuccess = false;
        this.changeDetector.markForCheck();
        const report = this.diagnostics?.beginAttempt();
        try {
            await this.push.enrollFromUserGesture();
            this.pushSuccess = true;
        } catch (error) {
            if (!(error instanceof HttpErrorResponse) &&
                !(error instanceof Error && ['denied', 'permission-required', 'unsupported', 'push-operation-cancelled'].includes(error.message))) {
                report?.('push', 'push_enrollment_failed');
            }
            this.pushError = error instanceof Error && error.message === 'denied'
                ? 'Notifications are blocked. Allow them in this browser’s site settings, then try again.'
                : error instanceof Error && error.message === 'push-service-timeout'
                    ? 'This browser’s push service did not respond. Try a supported browser such as Safari or Google Chrome, then retry.'
                : error instanceof Error && error.message === 'unsupported'
                    ? 'Web Push is not supported by this browser.'
                : error instanceof Error && error.message === 'subscription-key-mismatch'
                    ? 'This browser has a push subscription for a different server key. Remove this site’s browser data or use another browser, then try again. This may affect other accounts on this browser.'
                    : 'Could not enable notifications on this browser. Please try again.';
        } finally {
            this.pushSaving = false;
            this.changeDetector.markForCheck();
        }
    }

    public async setPushEnabled(enabled: boolean): Promise<void> {
        if (enabled) return this.enablePush();
        if (this.refreshing || this.pushSaving || !this.push) return;
        this.pushSaving = true;
        this.pushError = '';
        this.pushSuccess = false;
        try {
            await this.push.disable();
        } catch {
            this.pushError = 'Could not confirm that push is disabled for this account. Please try again.';
        } finally {
            this.pushSaving = false;
            this.changeDetector.markForCheck();
        }
    }

    public async changePush(event: Event): Promise<void> {
        const input = event.target;
        if (!(input instanceof HTMLInputElement)) return;
        await this.setPushEnabled(input.checked);
        input.checked = this.push?.state === 'enabled';
        this.changeDetector.markForCheck();
    }

    public async setAlertMode(mode: AlertMode): Promise<void> {
        if (this.refreshing || this.alertSaving || mode === this.alertMode) return;
        this.alertSaving = true;
        this.showSaved();
        this.alertSaveError = false;
        this.changeDetector.markForCheck();
        try {
            // Trigger permission prompts/audio unlock directly from the user's
            // gesture; these browser-local capabilities do not alter the saved
            // account preference.
            await this.notifications.prepareCapabilities(mode);
            const profile = await firstValueFrom(this.authService.updateProfile({alert_mode: mode}));
            this.profile = profile;
            this.profileChanged.emit(profile);
            const alertMode = profile.alert_mode ?? 'off';
            this.alertMode = alertMode;
            this.notifications.setMode(alertMode);
            this.showSaved('alerts');
        } catch {
            this.alertSaveError = true;
        } finally {
            this.alertSaving = false;
            this.changeDetector.markForCheck();
        }
    }

    public setMediaAutoLoad(enabled: boolean): void {
        if (!this.profile || this.refreshing || this.mediaSaving) return;
        const previous = this.profile.auto_load_approved_media;
        this.profile = {...this.profile, auto_load_approved_media: enabled};
        this.mediaSaving = true;
        this.showSaved();
        this.mediaSaveError = false;
        this.authService.updateProfile({auto_load_approved_media: enabled}).subscribe({
            next: profile => { this.profile = profile; this.profileChanged.emit(profile); this.mediaSaving = false; this.showSaved('media'); this.changeDetector.markForCheck(); },
            error: () => { if (this.profile) this.profile = {...this.profile, auto_load_approved_media: previous}; this.mediaSaving = false; this.mediaSaveError = true; this.changeDetector.markForCheck(); },
        });
    }

    public readChecked(event: Event): boolean {
        return event.target instanceof HTMLInputElement && event.target.checked;
    }

    public refreshProfile(showCue = false): void {
        if (this.refreshing || this.refreshCue() || this.alertSaving || this.mediaSaving || this.pushSaving) return;
        this.pwa?.checkForUpdate();
        if (showCue) {
            this.refreshCue.set(true);
            this.refreshCueTimer = timer(550).subscribe(() => this.refreshCue.set(false));
        }
        this.refreshing = true;
        this.refreshError = false;
        this.authService.profile().subscribe({
            next: profile => {
                this.profile = profile;
                this.profileChanged.emit(profile);
                this.error = false;
                this.alertMode = profile.alert_mode ?? 'off';
                this.notifications.setMode(this.alertMode);
                this.refreshing = false;
                this.changeDetector.markForCheck();
            },
            error: () => {
                if (!this.profile) this.error = true;
                else this.refreshError = true;
                this.refreshing = false;
                this.changeDetector.markForCheck();
            },
        });
    }

    public ngOnInit(): void {
        this.refreshProfile();
        void this.push?.reconcile().finally(() => this.changeDetector.markForCheck());
    }

    public ngOnDestroy(): void {
        this.destroyed = true;
        this.savedTimer?.unsubscribe();
        this.refreshCueTimer?.unsubscribe();
    }
}
