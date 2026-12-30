import {AfterViewInit, Component, DestroyRef, ElementRef, inject, input, output, signal, viewChild} from '@angular/core';

@Component({
    selector: 'app-avatar-editor',
    standalone: true,
    template: `
        <dialog #sheet aria-label="Adjust picture" (cancel)="$event.stopPropagation(); dismiss()">
            <strong>Adjust picture</strong>
            <div class="frame">
                <canvas #preview width="512" height="512" tabindex="0" autofocus
                    aria-label="Move picture with arrow keys"
                    (keydown)="move($event)" (wheel)="wheel($event)"
                    (pointerdown)="start($event)" (pointermove)="drag($event)"
                    (lostpointercapture)="points.delete($event.pointerId)"></canvas>
            </div>
            <small>Drag to reposition or use the arrow keys.</small>
            <section>
                <label>Zoom
                    <input type="range" min="1" max="4" step="0.01" [value]="zoom()"
                        (input)="scale(slider.valueAsNumber)" #slider>
                </label>
                <button type="button" (click)="reset()">Reset</button>
            </section>
            @if (failed()) { <small role="alert">Could not prepare picture. Reset or choose another picture.</small> }
            <footer>
                <button type="button" (click)="dismiss()">Cancel</button>
                <button type="button" class="apply" [disabled]="encoding() || failed()" (click)="apply()">Use picture</button>
            </footer>
        </dialog>`,
    styles: `
        :host { display: contents; }
        dialog { box-sizing: border-box; width: min(380px, 100vw - 24px); max-height: calc(100dvh - 32px);
            margin: auto; padding: 20px; border: 0; border-radius: 24px; background: var(--grove-panel);
            color: var(--chat-text-strong); text-align: center; overflow: auto; overscroll-behavior: contain; }
        dialog::backdrop { background: rgb(5 18 15 / 65%); }
        .frame { position: relative; margin: 16px auto 8px; width: min(100%, 48dvh); overflow: hidden; border-radius: 12px; }
        .frame::after { content: ''; position: absolute; inset: 0; border-radius: 50%; pointer-events: none;
            border: 2px solid white; box-shadow: 0 0 0 400px rgb(0 0 0 / 60%), inset 0 0 0 1px #0009; }
        canvas { display: block; width: 100%; touch-action: none; cursor: grab; }
        canvas:active { cursor: grabbing; }
        .frame:focus-within, button:focus-visible, input:focus-visible { outline: 2px solid var(--zwei-focus); outline-offset: 3px; }
        section, footer, label { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
        section, footer { margin-top: 12px; }
        label { flex: 1; min-width: 0; }
        input { min-width: 0; flex: 1; height: 44px; accent-color: var(--zwei-brand-edge); }
        button { font: inherit; background: var(--zwei-brand-surface); color: var(--zwei-brand-text);
            border: none; border-radius: 22px; min-height: 44px; padding-inline: 14px; cursor: pointer; }
        .apply { background: var(--zwei-mint); color: var(--zwei-mint-ink); }
    `,
})
export class AvatarEditorComponent implements AfterViewInit {
    readonly image = input.required<HTMLImageElement>();
    readonly finished = output<File | null>();
    private readonly sheet = viewChild.required<ElementRef<HTMLDialogElement>>('sheet');
    private readonly preview = viewChild.required<ElementRef<HTMLCanvasElement>>('preview');
    private readonly destroyRef = inject(DestroyRef);
    protected readonly points = new Map<number, PointerEvent>();
    protected readonly zoom = signal(1);
    protected readonly encoding = signal(false);
    protected readonly failed = signal(false);
    private x = 0;
    private y = 0;

    ngAfterViewInit(): void {
        this.sheet().nativeElement.showModal();
        this.reset();
    }

    protected reset(): void {
        this.zoom.set(1);
        this.x = this.image().naturalWidth / 2;
        this.y = this.image().naturalHeight / 2;
        this.draw();
    }

    private get side(): number {
        return Math.min(this.image().naturalWidth, this.image().naturalHeight) / this.zoom();
    }

    private draw(): void {
        const canvas = this.preview().nativeElement;
        const ctx = canvas.getContext('2d');
        if (!ctx) { this.failed.set(true); return; }
        const image = this.image();
        const side = this.side;
        const half = side / 2;
        this.x = Math.max(half, Math.min(image.naturalWidth - half, this.x));
        this.y = Math.max(half, Math.min(image.naturalHeight - half, this.y));
        ctx.fillStyle = 'white';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(image, this.x - half, this.y - half, side, side, 0, 0, canvas.width, canvas.height);
        this.failed.set(false);
    }

    protected scale(value: number): void {
        this.zoom.set(Math.min(4, Math.max(1, value)));
        this.draw();
    }

    protected wheel(event: WheelEvent): void {
        event.preventDefault();
        this.scale(this.zoom() - Math.sign(event.deltaY) * .1);
    }

    protected start(event: PointerEvent): void {
        if (event.button !== 0 || this.points.size >= 2) return;
        this.preview().nativeElement.setPointerCapture(event.pointerId);
        this.points.set(event.pointerId, event);
    }

    protected drag(event: PointerEvent): void {
        const last = this.points.get(event.pointerId);
        if (!last) return;
        this.points.set(event.pointerId, event);
        const other = [...this.points.values()].find(point => point.pointerId !== event.pointerId);
        if (other) {
            const distance = (p: PointerEvent) => Math.hypot(p.clientX - other.clientX, p.clientY - other.clientY);
            this.scale(this.zoom() * distance(event) / Math.max(1, distance(last)));
            return;
        }
        const ratio = this.side / this.preview().nativeElement.getBoundingClientRect().width;
        this.x -= (event.clientX - last.clientX) * ratio;
        this.y -= (event.clientY - last.clientY) * ratio;
        this.draw();
    }

    protected move(event: KeyboardEvent): void {
        const step = this.side / 40;
        switch (event.key) {
            case 'ArrowLeft': this.x += step; break;
            case 'ArrowRight': this.x -= step; break;
            case 'ArrowUp': this.y += step; break;
            case 'ArrowDown': this.y -= step; break;
            default: return;
        }
        event.preventDefault();
        this.draw();
    }

    protected dismiss(file: File | null = null): void {
        this.sheet().nativeElement.close();
        this.finished.emit(file);
    }

    protected apply(): void {
        this.encoding.set(true);
        this.preview().nativeElement.toBlob(blob => {
            if (this.destroyRef.destroyed) return;
            this.encoding.set(false);
            if (blob) this.dismiss(new File([blob], 'avatar.png', {type: 'image/png'}));
            else this.failed.set(true);
        });
    }
}
