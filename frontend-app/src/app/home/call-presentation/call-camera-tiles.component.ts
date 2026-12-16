import {ChangeDetectionStrategy, Component, Input} from '@angular/core';
import {CallCameraTile} from '../call-presentation.model';

@Component({
    selector: 'app-call-camera-tiles',
    standalone: false,
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `
        <section *ngIf="tiles.length" class="camera-tiles" [class.compact]="compact" aria-label="Participant cameras">
            @for (tile of tiles; track tile.id) {
                <figure>
                    <video *ngIf="tile.stream; else cameraOff" autoplay playsinline [muted]="true"
                           [srcObject]="tile.stream" [attr.aria-label]="tile.name + ' camera'"></video>
                    <ng-template #cameraOff><div class="camera-off"><zwei-icon name="videocam_off"></zwei-icon>Camera off</div></ng-template>
                    <figcaption>{{ tile.name }}</figcaption>
                </figure>
            }
        </section>`,
    styles: `
        .camera-tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 128px), 1fr)); gap: 8px; }
        .camera-tiles.compact { grid-template-columns: repeat(auto-fit, minmax(min(100%, 96px), 1fr)); }
        figure { min-width: 0; margin: 0; overflow: hidden; border: 1px solid var(--chat-call-control-border); border-radius: 12px; background: var(--chat-surface-control); color: var(--chat-call-control-text); }
        video, .camera-off { display: block; width: 100%; aspect-ratio: 16 / 9; max-height: var(--call-camera-max-height, 240px); background: var(--chat-surface-control); }
        video { object-fit: contain; }
        .compact video, .compact .camera-off { max-height: 96px; }
        .camera-off { display: flex; align-items: center; justify-content: center; gap: 4px; font-size: .75rem; }
        .camera-off zwei-icon { width: 18px; height: 18px; }
        figcaption { padding: 4px 8px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: .875rem; }`,
})
export class CallCameraTilesComponent {
    @Input({required: true}) public tiles: readonly CallCameraTile[] = [];
    @Input() public compact = false;
}
