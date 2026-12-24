import {ChangeDetectionStrategy, Component, ElementRef, EventEmitter, HostListener, Input, OnDestroy, Output, ViewChild} from '@angular/core';
import {GroupCallPeer, GroupCallState} from '../group-call-facade.service';
import {CallCameraTile, CallPresentationAction, CallPresentationActionID, CallPresentationControl, CallPresentationControlChange, CallPresentationParticipants, CallPresentationProfile} from '../call-presentation.model';

export type GroupCallSurfaceIntent =
    | {readonly type: 'hangup' | 'messages'}
    | {readonly type: 'members'; readonly opener: HTMLButtonElement}
    | {readonly type: 'collapse'}
    | {readonly type: 'join'; readonly video?: boolean}
    | {readonly type: 'stay'}
    | {readonly type: 'enable-sound'}
    | {readonly type: 'action'; readonly actionID: CallPresentationActionID}
    | {readonly type: 'control-change'; readonly change: CallPresentationControlChange}
    | {readonly type: 'screen-share-audio-change'; readonly enabled: boolean}
    | {readonly type: 'leave'}
    | {readonly type: 'end'}
    | {readonly type: 'presentation-ready'; readonly event: Event};

@Component({
    selector: 'app-group-call-surface',
    standalone: false,
    templateUrl: './group-call-surface.component.html',
    styleUrls: ['./group-call-surface.component.css'],
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class GroupCallSurfaceComponent implements OnDestroy {
    private currentState?: GroupCallState;
    protected cameraFocusID?: string;
    protected devicesExpanded = false;
    @ViewChild('devicesToggle') private devicesToggle?: ElementRef<HTMLButtonElement>;

    protected toggleDevices(content: HTMLElement): void {
        this.devicesExpanded = !this.devicesExpanded;
        content.scrollTop = 0;
        if (this.devicesExpanded) content.focus({preventScroll: true});
        else this.devicesToggle?.nativeElement.focus();
    }

    @HostListener('keydown.escape', ['$event'])
    protected closeDevices(event: Event): void {
        if (!this.devicesExpanded || event.defaultPrevented || document.fullscreenElement) return;
        event.stopPropagation();
        this.devicesExpanded = false;
        this.devicesToggle?.nativeElement.focus();
    }
    @Input({required: true})
    public set state(value: GroupCallState | undefined) {
        const previous = this.currentState?.room;
        if (!value?.localStream || previous?.room_id !== value.room?.room_id || previous?.generation !== value.room?.generation) this.devicesExpanded = false;
        if (value?.phase !== 'active' || !previous || previous.room_id !== value.room?.room_id ||
            previous.generation !== value.room.generation ||
            (this.cameraFocusID !== 'local' && !value.peers.some(peer => peer.userID === this.cameraFocusID))) {
            this.cameraFocusID = undefined;
        }
        this.currentState = value;
    }
    public get state(): GroupCallState | undefined { return this.currentState; }
    @Input() public minimized = false;
    @Input() public messages = false;
    @Input() public ongoing = false;
    @Input() public profile?: CallPresentationProfile;
    @Input() public participants: readonly CallPresentationParticipants[] = [];
    @Input() public cameras: readonly CallCameraTile[] = [];
    @Input() public memberIDs: readonly string[] = [];
    @Input() public controls: readonly CallPresentationControl[] = [];
    @Input() public actions: readonly CallPresentationAction[] = [];
    @Input() public panelClass = '';
    @Output() public readonly intent = new EventEmitter<GroupCallSurfaceIntent>();

    public presentationFullscreen = false;
    public fullscreenStatus = '';
    @ViewChild('presentationStage') private presentationStage?: ElementRef<HTMLElement>;

    public get invitationRinging(): boolean {
        if (!this.state?.invitationRinging) return false;
        if (!this.memberIDs.length || !this.state.room) return true;
        const joined = new Set(this.state.room.participants.map(participant => participant.user_id));
        return !this.memberIDs.every(id => joined.has(id));
    }

    public get fullscreenSupported(): boolean {
        return typeof document.createElement('section').requestFullscreen === 'function'
            && typeof document.exitFullscreen === 'function';
    }

    public async togglePresentationFullscreen(): Promise<void> {
        const stage = this.presentationStage?.nativeElement;
        if (!stage || !this.fullscreenSupported) return;

        this.fullscreenStatus = '';
        try {
            if (document.fullscreenElement === stage) await document.exitFullscreen();
            else await stage.requestFullscreen();
            this.syncFullscreenState();
        } catch {
            this.syncFullscreenState();
            this.fullscreenStatus = document.fullscreenElement === stage
                ? 'Could not exit fullscreen. Use Escape or your browser controls to exit.'
                : 'Fullscreen could not be opened. Your group call is still active.';
        }
    }

    @HostListener('document:fullscreenchange')
    public onFullscreenChange(): void {
        this.syncFullscreenState();
        if (this.presentationFullscreen) this.fullscreenStatus = '';
    }

    @HostListener('document:keydown', ['$event'])
    public async onDocumentKeydown(event: KeyboardEvent): Promise<void> {
        if (event.key !== 'Escape' || document.fullscreenElement !== this.presentationStage?.nativeElement) return;
        event.preventDefault();
        try {
            await document.exitFullscreen();
            this.syncFullscreenState();
        } catch {
            this.syncFullscreenState();
            this.fullscreenStatus = 'Could not exit fullscreen. Use your browser controls to exit.';
        }
    }

    public ngOnDestroy(): void {
        if (document.fullscreenElement === this.presentationStage?.nativeElement) void document.exitFullscreen().catch(() => undefined);
    }

    private syncFullscreenState(): void {
        this.presentationFullscreen = document.fullscreenElement === this.presentationStage?.nativeElement;
    }

    public trackPeer(_index: number, peer: GroupCallPeer): string { return `${peer.userID}:${peer.deviceID}`; }
    public emit(intent: GroupCallSurfaceIntent): void { this.intent.emit(intent); }
}
