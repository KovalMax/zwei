import {ChangeDetectionStrategy, Component, input, output} from '@angular/core';
import {SharedModule} from '../shared/shared.module';

export type WorkspaceSection = 'chats' | 'people' | 'me';

@Component({
    selector: 'app-workspace-navigation',
    standalone: true,
    imports: [SharedModule],
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `
        <nav aria-label="Workspace">
            @for (item of items; track item.id) {
                <button type="button" [attr.aria-current]="section() === item.id ? 'page' : null"
                        (click)="navigate.emit(item.id)">
                    <zwei-icon [name]="item.icon"></zwei-icon>{{ item.label }}
                </button>
                @if (item.id === 'chats' && minimized()) {
                    <button type="button" aria-label="Resume active call" (click)="resume.emit()">
                        <zwei-icon name="call"></zwei-icon>Calls
                    </button>
                }
            }
        </nav>`,
    styles: [`
        :host { display: block; min-width: 0; background: var(--zwei-brand-surface); }
        nav { display: flex; flex-direction: column; gap: 8px; padding: 16px 8px; }
        button { display: grid; place-items: center; gap: 4px; min-height: 60px; padding: 6px;
            --nav-ink: var(--zwei-brand-text); background: transparent; color: var(--nav-ink); border: none; border-radius: 16px;
            font: 700 12px/1.2 var(--zwei-font); cursor: pointer; }
        button:hover { box-shadow: inset 0 0 0 1px var(--zwei-brand-edge); }
        button zwei-icon { color: inherit; transition: none; }
        button[aria-current] { background: var(--zwei-mint); --nav-ink: var(--zwei-mint-ink); }
        button:focus-visible { outline: 2px solid currentColor; outline-offset: -3px; }
        @media (max-width: 760px) {
            nav { flex-direction: row; padding: 6px 10px max(6px, env(safe-area-inset-bottom)); }
            button { flex: 1; min-height: 52px; }
        }
    `],
})
export class WorkspaceNavigationComponent {
    public readonly section = input.required<WorkspaceSection>();
    public readonly minimized = input(false);
    public readonly navigate = output<WorkspaceSection>();
    public readonly resume = output<void>();
    protected readonly items = [
        {id: 'chats', label: 'Chats', icon: 'forum'},
        {id: 'people', label: 'People', icon: 'group'},
        {id: 'me', label: 'Me', icon: 'person'},
    ] as const;
}
