import {AfterViewInit, ChangeDetectionStrategy, Component, ElementRef, EventEmitter, Input, OnDestroy, Output} from '@angular/core';

@Component({
    selector: 'dialog[zweiActionSheet]',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: {
        'aria-label': 'Message actions',
        '(cancel)': 'dismiss()',
        '(click)': 'outside($event)',
    },
    template: `
        <h2>Message actions</h2>
        <button type="button" autofocus (click)="dismiss(); reply.emit()">Reply</button>
        <button type="button" (click)="dismiss(); copyMessage.emit()">Copy message</button>
        @if (manageable) {
            <button type="button" (click)="dismiss(); manage.emit()">Edit or delete message</button>
        }
        <button type="button" (click)="dismiss()">Cancel</button>
    `,
    styles: `
        :host { width: min(320px, calc(100vw - 32px)); max-height: calc(100dvh - 32px); overflow-y: auto; }
        h2 { font-size: 18px; margin: 0; }
        button {
            display: block; width: 100%; min-height: 44px; margin-top: 8px; font: inherit;
            border: 0; border-radius: 12px; cursor: pointer; color: var(--chat-text-strong); background: var(--grove-paper);
        }
        button:last-child { background: transparent; color: var(--chat-muted); }
        button:not(:last-child):is(:hover, :focus) { background: var(--zwei-brand-surface); color: var(--zwei-brand-text); }
        button:last-child:hover { text-decoration: underline; }
        button:focus-visible { outline: 3px solid var(--zwei-focus); outline-offset: 2px; }
    `,
})
export class MessageActionSheetComponent implements AfterViewInit, OnDestroy {
    @Input() manageable = false;
    @Output() readonly dismissed = new EventEmitter<void>();
    @Output() readonly reply = new EventEmitter<void>();
    @Output() readonly copyMessage = new EventEmitter<void>();
    @Output() readonly manage = new EventEmitter<void>();

    constructor(private readonly host: ElementRef<HTMLDialogElement>) {}

    ngAfterViewInit(): void { this.host.nativeElement.showModal(); }
    ngOnDestroy(): void { this.host.nativeElement.close(); }

    protected outside(event: MouseEvent): void {
        if (event.target !== this.host.nativeElement) return;
        const box = this.host.nativeElement.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) this.dismiss();
    }

    protected dismiss(): void {
        this.host.nativeElement.close();
        this.dismissed.emit();
    }
}
