import {ChangeDetectionStrategy, Component, EventEmitter, Input, Output, signal} from '@angular/core';
import {readPreference, savePreference} from '../../shared/browser-preferences';
import {CallPresentationAction, CallPresentationActionID} from '../call-presentation.model';

@Component({
    selector: 'app-minimized-call-banner',
    standalone: false,
    templateUrl: './minimized-call-banner.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MinimizedCallBannerComponent {
    protected readonly cameras = signal<MediaDeviceInfo[]>([]);
    protected readonly preferred = signal('');
    protected readonly error = signal('');

    protected async openControls(dialog: HTMLDialogElement): Promise<void> {
        this.error.set('');
        this.cameras.set([]);
        this.preferred.set(readPreference('videoinput'));
        dialog.showModal();
        try {
            const devices = await navigator.mediaDevices.enumerateDevices();
            if (dialog.open) this.cameras.set(devices.filter(device =>
                device.kind === 'videoinput' && !!device.label && !!device.deviceId && device.deviceId !== 'default'));
        } catch {
            this.error.set('Camera choices are unavailable in this browser.');
        }
    }

    protected preferCamera(select: HTMLSelectElement): void {
        if (savePreference('videoinput', select.value)) {
            this.preferred.set(select.value);
            this.error.set('');
        } else {
            select.value = this.preferred();
            this.error.set('Could not save your camera preference.');
        }
    }
    @Input() public title = 'Call in progress';
    @Input() public detail = '';
    @Input() public restoreLabel = 'Return to call';
    @Input() public endLabel = 'End ongoing call';
    @Input() public endText = 'End';
    @Input() public canEnd = true;
    @Input() public group = false;
    @Input() public solo = false;
    @Input() public duration = '';
    @Output() public readonly stay = new EventEmitter<void>();
    @Input() public supportReference = '';
    @Input() public sharing = false;
    @Input() public cameraOn = false;
    @Input() public actions: readonly CallPresentationAction[] = [];
    @Output() public readonly action = new EventEmitter<CallPresentationActionID>();
    @Input() public variant: 'rail' | 'chat' | 'group' = 'group';
    @Output() public readonly restore = new EventEmitter<void>();
    @Output() public readonly end = new EventEmitter<void>();
}
