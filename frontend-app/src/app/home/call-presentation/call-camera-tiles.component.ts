import {ChangeDetectionStrategy, Component, Input, model} from '@angular/core';
import {CallCameraTile} from '../call-presentation.model';

@Component({
    selector: 'app-call-camera-tiles',
    standalone: false,
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `
        <section *ngIf="tiles.length" class="camera-tiles" [class.compact]="compact" [class.focused]="focused" aria-label="Participant cameras">
            @for (tile of tiles; track tile.id) {
                <figure [class.primary]="focused === tile.id">
                    <video *ngIf="tile.stream; else cameraOff" autoplay playsinline [muted]="true"
                           [srcObject]="tile.stream" [attr.aria-label]="tile.name + ' camera'"></video>
                    <ng-template #cameraOff><div class="camera-off"><app-avatar [id]="tile.userID" [initials]="tile.name.slice(0,1)"></app-avatar>Camera off</div></ng-template>
                    <figcaption>
                        <span class="overlay-name" *ngIf="!compact && tiles.length > 1" aria-hidden="true">{{ tile.name }}</span>
                        <button *ngIf="!compact && tiles.length > 1; else name" type="button"
                            [attr.aria-pressed]="focused === tile.id" [attr.aria-label]="'Focus ' + tile.name"
                            (click)="focusID.set(focused === tile.id ? undefined : tile.id)">
                            <span>{{ tile.name }}</span><zwei-icon [name]="focused === tile.id ? 'fullscreen_exit' : 'fullscreen'"></zwei-icon>
                        </button>
                        <ng-template #name>{{ tile.name }}</ng-template>
                    </figcaption>
                </figure>
            }
        </section>`,
    styles: `
        .camera-tiles { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
        .overlay-name { display: none; }
        .camera-tiles.compact { grid-template-columns: repeat(auto-fit, minmax(min(100%, 68px), 1fr)); }
        .camera-tiles:not(.compact) figure:only-child, .primary { grid-column: 1 / -1; }
        .camera-tiles.focused { grid-template-columns: minmax(0, 1fr); }
        .camera-tiles.focused figure:not(.primary) { display: none; }
        figure { min-width: 0; margin: 0; overflow: hidden; border: 1px solid var(--chat-call-control-border); border-radius: 12px; background: var(--chat-surface-control); color: var(--chat-call-control-text); }
        video, .camera-off { display: block; width: 100%; aspect-ratio: 16 / 9; max-height: var(--call-camera-max-height, 240px); background: var(--chat-surface-control); }
        video { object-fit: contain; }
        .compact video, .compact .camera-off { max-height: 96px; }
        .camera-off { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; text-align: center; font-size: .75rem; }
        .camera-off app-avatar { flex: none; width: min(36%, 40px); height: auto; aspect-ratio: 1; border-radius: 50%;
            font: 800 17px var(--zwei-font); color: var(--zwei-brand-text); background: var(--zwei-brand-surface); }
        figcaption { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: .875rem; }
        .compact figcaption, figure:only-child figcaption { padding: 4px 8px; }
        button { display: flex; align-items: center; gap: 4px; min-height: 44px; width: 100%; padding: 0 8px; color: inherit; background: transparent; border: 0; cursor: pointer; font: 700 13px var(--zwei-font); }
        button span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-right: auto; }
        button:focus-visible { outline: 2px solid currentColor; outline-offset: -3px; }
        .primary button, button:hover { color: var(--zwei-mint-ink); background: var(--zwei-mint); }`,
})
export class CallCameraTilesComponent {
    @Input({required: true}) public tiles: readonly CallCameraTile[] = [];
    @Input() public compact = false;
    public readonly focusID = model<string>();
    protected get focused(): string | undefined {
        const id = this.focusID();
        return !this.compact && this.tiles.length > 1 && this.tiles.some(tile => tile.id === id) ? id : undefined;
    }
}
