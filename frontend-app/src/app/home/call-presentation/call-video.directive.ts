import {Directive, ElementRef, OnDestroy} from '@angular/core';

@Directive({
    selector: 'video[srcObject]',
    standalone: false,
})
export class CallVideoDirective implements OnDestroy {
    public constructor(private readonly element: ElementRef<HTMLVideoElement>) {}

    public ngOnDestroy(): void {
        // Native srcObject assignment replaces an old binding on reuse. A removed
        // view gets no further assignments; detach it without stopping shared tracks.
        this.element.nativeElement.srcObject = null;
    }
}
