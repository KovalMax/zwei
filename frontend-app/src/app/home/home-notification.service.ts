import {DOCUMENT, Inject, Injectable, OnDestroy, Optional} from '@angular/core';
import {IdentityService} from '../shared/identity.service';
import {Subscription, timer, timeout} from 'rxjs';
import {CallFacade} from './call-facade.service';
import {DataProviderService, MessageSocketEvent} from './data-provider.service';
import {BrowserNotificationService} from '../notifications/notification.service';
import {AlertMode} from '../auth/profile.model';

@Injectable()
export class HomeNotificationService implements OnDestroy {
    private readonly subscriptions = new Subscription();
    private userID?: string;
    private selectedConversationID?: string;
    private ringing?: Subscription;
    private ringingSince?: string;
    private silenced = false;

    public constructor(
        dataProvider: DataProviderService,
        private readonly call: CallFacade,
        private readonly notifications: BrowserNotificationService,
        @Inject(DOCUMENT) private readonly document: Document,
        @Optional() private readonly identity?: IdentityService,
    ) {
        this.subscriptions.add(dataProvider.getObservable().subscribe(event => this.handleSocketEvent(event)));
        this.subscriptions.add(call.state$.subscribe(state => {
            if (state.phase === 'incoming') {
                if (!this.ringingSince) {
                    this.ringingSince = new Date().toISOString();
                    this.ring();
                }
            } else {
                this.ringing?.unsubscribe();
                this.ringingSince = undefined;
                this.silenced = false;
                this.notifications.stopCallRingtone();
            }
        }));
        this.subscriptions.add(this.notifications.permissionChanges.subscribe(() => {
            if (this.call.state.phase === 'incoming') this.ring();
        }));
    }

    public setUserID(userID: string | undefined): void { this.userID = userID; }
    public setAlertMode(mode: AlertMode): void { this.notifications.setMode(mode); }
    public setSelectedConversationID(conversationID: string | undefined): void { this.selectedConversationID = conversationID; }

    public ngOnDestroy(): void {
        this.subscriptions.unsubscribe();
        this.ringing?.unsubscribe();
        this.notifications.stopCallRingtone();
    }

    private handleSocketEvent(event: MessageSocketEvent): void {
        if (event.type === 'message.created') {
            this.handleMessage(event.payload);
            return;
        }
    }

    private ring(): void {
        if (this.silenced || !this.ringingSince) return;
        if (!this.identity) { this.notifications.startCallRingtone(); return; }
        if (!this.notifications.areSoundsEnabled) return;
        const at = this.ringingSince;
        this.ringing?.unsubscribe();
        const check = new Subscription();
        this.ringing = check;
        const silence = () => {
            this.silenced = true;
            this.notifications.stopCallRingtone();
            check.unsubscribe();
        };
        check.add(timer(0, 3000).subscribe(index => {
            if (!this.identity) return;
            check.add(this.identity.alertAllowed(at).pipe(timeout(2500)).subscribe({
                next: allowed => {
                    if (allowed !== true) silence();
                    else if (index === 0) this.notifications.startCallRingtone();
                },
                error: silence,
            }));
        }));
    }

    private whenAllowed(at: string, play: () => void): void {
        if (!this.identity) { play(); return; }
        if (!this.notifications.areSoundsEnabled) return;
        this.subscriptions.add(this.identity.alertAllowed(at).pipe(timeout(2500)).subscribe({
            next: allowed => { if (allowed === true) play(); },
            error: () => undefined,
        }));
    }

    private handleMessage(payload: {conversation_id: string; sender_id: string; created_at: string}): void {
        if (!this.userID || payload.sender_id === this.userID) return;
        const background = this.isBackgroundTab();
        if (background || payload.conversation_id !== this.selectedConversationID) this.whenAllowed(payload.created_at, () => this.notifications.playMessageSound());
    }

    private isBackgroundTab(): boolean {
        return this.document.visibilityState === 'hidden' || !this.document.hasFocus();
    }
}
