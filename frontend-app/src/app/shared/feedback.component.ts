import {ChangeDetectionStrategy, Component, input} from '@angular/core';

@Component({
    selector: 'app-toast',
    standalone: false,
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: {role: 'status', 'aria-atomic': 'true'},
    template: `<zwei-icon name="success"></zwei-icon><ng-content/>`,
    styles: [`
        :host {
            position: absolute;
            inset: auto 0 var(--space-2);
            margin-inline: auto;
            width: fit-content;
            max-width: calc(100% - var(--space-4));
            box-sizing: border-box;
            display: flex;
            align-items: center;
            gap: var(--space-1);
            padding: var(--space-1) var(--space-2);
            background: var(--glass, var(--grove-panel));
            backdrop-filter: var(--refraction);
            -webkit-backdrop-filter: var(--refraction);
            border: 1px solid var(--border);
            border-top-color: var(--specular);
            border-radius: 24px;
            color: var(--text-primary);
            font: var(--type-caption);
            pointer-events: none;
            z-index: 1;
        }
        zwei-icon { color: var(--accent); }
    `],
})
export class AppToastComponent {}

@Component({
    selector: 'app-field-feedback',
    standalone: false,
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: {'[attr.role]': "kind() === 'error' ? 'alert' : 'status'", '[attr.data-kind]': 'kind()'},
    template: `
        @if (kind() === 'pending') {
            <app-loading-spinner aria-hidden="true"></app-loading-spinner>
        } @else {
            <zwei-icon [name]="kind() === 'error' ? 'error' : 'success'"></zwei-icon>
        }
        <ng-content/>
    `,
    styles: [`
        :host { display: flex; align-items: center; gap: var(--space-1); padding-block: var(--space-1);
            font: var(--type-caption); color: var(--text-secondary); overflow-wrap: anywhere; }
        :host([data-kind=error]) { color: var(--feedback-error); }
        :host([data-kind=success]) zwei-icon { color: var(--accent); }
        app-loading-spinner { flex: 0 0 24px; width: 24px; height: 24px; }
    `],
})
export class AppFieldFeedbackComponent {
    readonly kind = input<'pending' | 'success' | 'error'>('pending');
}
