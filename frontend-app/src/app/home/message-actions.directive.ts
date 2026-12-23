import {Directive, ElementRef, EventEmitter, HostListener, Input, OnChanges, OnDestroy, Output, signal} from '@angular/core';
import {SwipeBackDirective} from '../shared/swipe-back.directive';
import {Message} from './message.model';

export function actionableMessage(message: Message): boolean {
    return message.kind !== 'system' && message.contentType !== 'sticker' && !message.deletedAt &&
        !message.pending && !message.uncertain && message.sequence > 0 &&
        (!message.expiresAt || Date.now() < Date.parse(message.expiresAt));
}

@Directive({selector: '[zweiMessageActions]', exportAs: 'messageActions'})
export class MessageActionsDirective implements OnChanges, OnDestroy {
    @Input() zweiMessageActions?: Message;
    @Output() readonly swipeReply = new EventEmitter<void>();
    readonly opened = signal(false);
    private touch?: {id: number; x: number; y: number; time: number};
    private holdTimer?: number;
    private touchTimeout?: number;
    private expiryTimer?: number;
    private listeners?: AbortController;

    constructor(private readonly host: ElementRef<HTMLElement>) {}

    ngOnChanges(): void {
        this.cancelTouch();
        this.close();
    }

    ngOnDestroy(): void {
        this.cancelTouch();
        window.clearTimeout(this.expiryTimer);
    }

    open(): void {
        const message = this.zweiMessageActions;
        if (!message || !actionableMessage(message) || this.opened()) return;
        this.cancelTouch();
        const article = this.host.nativeElement;
        if (!article.contains(document.activeElement)) article.focus({preventScroll: true});
        this.opened.set(true);
        if (message.expiresAt) {
            const remaining = Date.parse(message.expiresAt) - Date.now();
            if (remaining <= 2147483647) this.expiryTimer = window.setTimeout(() => this.close(), remaining);
        }
    }

    close(): void {
        window.clearTimeout(this.expiryTimer);
        this.opened.set(false);
    }

    @HostListener('click', ['$event'])
    activate(event: MouseEvent): void {
        if (!event.defaultPrevented && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
            !event.altKey && event.target instanceof Element && !event.target.closest('dialog') &&
            this.available(event.target)) this.open();
    }

    @HostListener('contextmenu', ['$event'])
    context(event: MouseEvent): void {
        if (this.touch || (event instanceof PointerEvent && event.pointerType === 'touch') || !this.available(event.target)) return;
        event.preventDefault();
        this.open();
    }

    @HostListener('touchstart', ['$event'])
    start(event: TouchEvent): void {
        this.cancelTouch();
        if (event.touches.length !== 1 || !this.available(event.target)) return;
        const point = event.touches[0];
        if (point.clientX <= SwipeBackDirective.MAX_START_X) return;
        this.touch = {id: point.identifier, x: point.clientX, y: point.clientY, time: Date.now()};
        this.listeners = new AbortController();
        const options = {capture: true, passive: true, signal: this.listeners.signal};
        document.addEventListener('touchstart', this.cancelTouch, options);
        document.addEventListener('touchmove', event => this.move(event), options);
        document.addEventListener('touchend', event => this.end(event), options);
        document.addEventListener('touchcancel', this.cancelTouch, options);
        document.addEventListener('scroll', this.cancelTouch, options);
        window.addEventListener('blur', this.cancelTouch, options);
        this.touchTimeout = window.setTimeout(this.cancelTouch, 801);
        // Native selection gets first refusal. Never suppress the platform's touch events.
        this.holdTimer = window.setTimeout(() => {
            if (this.available(event.target)) this.open();
            else this.cancelTouch();
        }, 600);
    }

    private move(event: TouchEvent): void {
        const start = this.touch;
        if (!start) return;
        const point = event.touches[0];
        if (event.touches.length !== 1 || point.identifier !== start.id) return this.cancelTouch();
        const dx = point.clientX - start.x;
        const dy = Math.abs(point.clientY - start.y);
        if (dx < -10 || dy > 32 || (dy > 12 && dy > dx)) return this.cancelTouch();
        if (dx > 10 || dy > 10) window.clearTimeout(this.holdTimer);
    }

    private end(event: TouchEvent): void {
        const start = this.touch;
        this.cancelTouch();
        if (!start || event.touches.length || event.changedTouches.length !== 1 || !this.available(event.target)) return;
        const point = event.changedTouches[0];
        const dx = point.clientX - start.x;
        const dy = Math.abs(point.clientY - start.y);
        if (point.identifier === start.id && dx >= 64 && dy <= 32 && dx >= 2 * dy && Date.now() - start.time <= 800) {
            this.swipeReply.emit();
        }
    }

    private readonly cancelTouch = (): void => {
        this.listeners?.abort();
        this.listeners = undefined;
        window.clearTimeout(this.holdTimer);
        window.clearTimeout(this.touchTimeout);
        this.touch = undefined;
    };

    private available(target: EventTarget | null): boolean {
        return !!this.zweiMessageActions && actionableMessage(this.zweiMessageActions) && !this.opened() &&
            target instanceof Element && this.host.nativeElement.contains(target) &&
            !target.closest('a, button, input, textarea, select, [contenteditable], [role="button"], .message-code, app-inline-giphy') &&
            !window.getSelection()?.toString() && !document.querySelector('dialog[open], .cdk-overlay-pane');
    }
}
