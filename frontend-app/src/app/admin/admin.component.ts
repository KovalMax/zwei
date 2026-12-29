import {ChangeDetectorRef, Component, OnInit} from '@angular/core';
import {AdminService, AdminUser, GiphyMediaSource, Invitation, KYCStatus} from '../auth/admin.service';
import {FormControl, Validators} from '@angular/forms';
import {finalize} from 'rxjs/operators';

@Component({
    standalone: false,
    selector: 'app-admin',
    templateUrl: './admin.component.html',
    styleUrls: ['./admin.component.css', './grove-admin.css'],
})
export class AdminComponent implements OnInit {
    public activeView: 'approvals' | 'accounts' | 'invitations' | 'media' = 'accounts';
    public pendingUsers: AdminUser[] = [];
    public accountsFailed = false;
    public giphyMediaSource?: GiphyMediaSource;
    public mediaLoading = false;
    public mediaSaving = false;
    public mediaError = '';
    public nonPendingUsers: AdminUser[] = [];
    public invitations: Invitation[] = [];
    public invitationEmail = new FormControl('', {nonNullable: true, validators: [Validators.required, Validators.email]});
    public isLoading = true;
    public isCreatingInvitation = false;
    public resendingActivationID: string | null = null;
    public activationFeedback: {message: string; kind: 'success' | 'error'} | null = null;
    public createdCode = '';
    private reloadGeneration = 0;
    private mediaSaveRetryValue: boolean | null = null;

    constructor(private admins: AdminService, private changeDetector: ChangeDetectorRef) {}

    public ngOnInit(): void {
        this.reload();
    }

    public selectView(view: AdminComponent['activeView']): void {
        this.activeView = view;
    }

    public readChecked(event: Event): boolean {
        return event.target instanceof HTMLInputElement && event.target.checked;
    }

    public selectMediaView(): void {
        this.activeView = 'media';
        if (this.giphyMediaSource || this.mediaLoading) return;
        this.mediaLoading = true;
        this.admins.giphyMediaSource().pipe(finalize(() => { this.mediaLoading = false; this.changeDetector.markForCheck(); })).subscribe({
            next: source => { this.giphyMediaSource = source; this.mediaError = ''; },
            error: () => { this.mediaError = 'Could not load media source settings.'; },
        });
    }

    public setGiphyEnabled(enabled: boolean): void {
        if (!this.giphyMediaSource || this.mediaSaving) return;
        const previous = this.giphyMediaSource.enabled;
        this.mediaSaveRetryValue = enabled;
        this.mediaSaving = true;
        this.mediaError = '';
        this.admins.updateGiphyMediaSource(enabled).pipe(finalize(() => { this.mediaSaving = false; this.changeDetector.markForCheck(); })).subscribe({
            next: source => { this.giphyMediaSource = source; this.mediaSaveRetryValue = null; },
            error: () => { if (this.giphyMediaSource) this.giphyMediaSource = {...this.giphyMediaSource, enabled: previous}; this.mediaError = 'Could not save media source settings.'; },
        });
    }

    public retryMediaSettings(): void {
        if (this.mediaSaveRetryValue !== null) {
            this.setGiphyEnabled(this.mediaSaveRetryValue);
            return;
        }
        this.selectMediaView();
    }

    public reload(): void {
        const generation = ++this.reloadGeneration;
        this.isLoading = true;
        this.admins.users().pipe(finalize(() => {
            if (generation !== this.reloadGeneration) return;
            this.isLoading = false;
            this.changeDetector.markForCheck();
        })).subscribe({
            next: users => {
                if (generation !== this.reloadGeneration) return;
                this.nonPendingUsers = users.filter(user => user.kyc_status !== 2);
                this.pendingUsers = users.filter(user => user.kyc_status === 2);
                this.accountsFailed = false;
                this.changeDetector.markForCheck();
            },
            error: () => {
                if (generation !== this.reloadGeneration) return;
                this.accountsFailed = true;
                this.changeDetector.markForCheck();
            },
        });
        this.admins.invitations().subscribe({next: invitations => {
            if (generation !== this.reloadGeneration) return;
            this.invitations = invitations;
            this.changeDetector.markForCheck();
        }});
    }

    public activate(user: AdminUser): void {
        this.admins.activateUser(user.id).subscribe({
            next: () => { this.showMessage('Account activated.'); this.reload(); },
            error: () => this.showError('Could not activate this account.'),
        });
    }

    public resendActivation(user: AdminUser): void {
        if (this.resendingActivationID === user.id) return;
        this.resendingActivationID = user.id;
        this.activationFeedback = null;
        this.admins.resendActivationLink(user.id).pipe(finalize(() => {
            if (this.resendingActivationID === user.id) this.resendingActivationID = null;
            this.changeDetector.markForCheck();
        })).subscribe({
            next: () => { this.activationFeedback = {message: 'Activation link sent.', kind: 'success'}; this.reload(); },
            error: () => { this.activationFeedback = {message: 'Could not resend the activation link.', kind: 'error'}; this.changeDetector.markForCheck(); },
        });
    }

    public isResendingActivation(user: AdminUser): boolean {
        return this.resendingActivationID === user.id;
    }

    public block(user: AdminUser): void {
        this.admins.blockUser(user.id).subscribe({
            next: () => { this.showMessage('Account blocked.'); this.reload(); },
            error: () => this.showError('Could not block this account.'),
        });
    }

    public createInvitation(): void {
        if (this.invitationEmail.invalid) return;
        this.isCreatingInvitation = true;
        this.createdCode = '';
        this.admins.createInvitation(this.invitationEmail.value).pipe(finalize(() => this.isCreatingInvitation = false)).subscribe({
            next: result => {
                this.createdCode = result.code;
                this.invitationEmail.reset();
                this.invitations = [result.invitation, ...this.invitations.filter(invitation => invitation.id !== result.invitation.id)];
                this.changeDetector.markForCheck();
                this.reload();
            },
            error: () => this.showError('Could not create the invitation.'),
        });
    }

    public revoke(invitation: Invitation): void {
        this.admins.revokeInvitation(invitation.id).subscribe({
            next: () => { this.showMessage('Invitation expired.'); this.reload(); },
            error: () => this.showError('Could not revoke the invitation.'),
        });
    }

    public statusLabel(status: KYCStatus): string {
        return status === 1 ? 'Active' : status === 2 ? 'Pending' : 'Blocked';
    }

    public canActivate(user: AdminUser): boolean {
        return user.kyc_status === 2 || user.kyc_status === 3;
    }

    public canResendActivation(user: AdminUser): boolean {
        return user.kyc_status === 1 && !user.email_verified;
    }

    private showMessage(message: string): void { this.activationFeedback = {message, kind: 'success'}; }
    private showError(message: string): void { this.activationFeedback = {message, kind: 'error'}; this.changeDetector.markForCheck(); }
}
