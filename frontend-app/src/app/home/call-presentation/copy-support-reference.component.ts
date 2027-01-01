import {ChangeDetectionStrategy, ChangeDetectorRef, Component, EventEmitter, Input, OnDestroy, Output, inject} from '@angular/core';
import {SupportReferenceClipboardService} from './support-reference-clipboard.service';

@Component({
    standalone: false,
    selector: 'app-copy-support-reference',
    templateUrl: './copy-support-reference.component.html',
    styleUrls: ['./copy-support-reference.component.css'],
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CopySupportReferenceComponent implements OnDestroy {
    private readonly detector = inject(ChangeDetectorRef);
    private expiry?: number;
    private currentReference = '';
    private copyGeneration = 0;
    @Input({required: true})
    public set reference(value: string) {
        if (this.currentReference === value) return;
        this.currentReference = value;
        window.clearTimeout(this.expiry);
        this.copyGeneration++;
        this.feedback = '';
        this.copyFailed = false;
    }
    public get reference(): string { return this.currentReference; }
    @Input() public compact = false;
    @Output() public readonly copyFailedChange = new EventEmitter<boolean>();
    public feedback = '';
    public copyFailed = false;

    public constructor(private readonly clipboard: SupportReferenceClipboardService) {}

    public async copy(): Promise<void> {
        window.clearTimeout(this.expiry);
        const generation = ++this.copyGeneration;
        try {
            await this.clipboard.copy(this.reference);
            if (generation !== this.copyGeneration) return;
            this.copyFailed = false;
            this.feedback = 'Support reference copied.';
            this.expiry = window.setTimeout(() => {
                this.feedback = '';
                this.detector.markForCheck();
            }, 4000);
            this.copyFailedChange.emit(false);
        } catch {
            if (generation !== this.copyGeneration) return;
            this.copyFailed = true;
            this.feedback = 'Could not copy support reference. Copy it manually if needed.';
            this.copyFailedChange.emit(true);
        }
        this.detector.markForCheck();
    }

    public ngOnDestroy(): void {
        this.copyGeneration++;
        window.clearTimeout(this.expiry);
    }
}
