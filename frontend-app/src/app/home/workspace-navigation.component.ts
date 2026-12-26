import {ChangeDetectionStrategy, Component, HostListener, inject, input, output} from '@angular/core';
import {AccountActions} from '../navigation/account-actions.service';
import {SharedModule} from '../shared/shared.module';

export type WorkspaceSection = 'chats' | 'calls' | 'people' | 'me';

@Component({
    selector: 'app-workspace-navigation',
    standalone: true,
    imports: [SharedModule],
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `
        <nav aria-label="Workspace">
            <button type="button" class="workspace-home" aria-label="Zwei home" (click)="navigate.emit('chats')">
                <img src="assets/zwei-app-icon.svg" width="36" height="36" alt="">
            </button>
            @for (item of items; track item.id) {
                @if (item.id === 'me') {
                    <button class="theme" type="button" aria-label="Toggle theme" aria-keyshortcuts="Alt+Shift+T" title="Toggle theme (Alt+Shift+T)" (click)="toggleTheme()">
                        <zwei-icon [name]="actions.isDark() ? 'light_mode' : 'moon_outline'"></zwei-icon>
                    </button>
                }
                <button type="button" [attr.aria-current]="section() === item.id ? 'page' : null"
                        [attr.aria-label]="item.id === 'me' ? 'Profile' : null"
                        (click)="navigate.emit(item.id)">
                    <zwei-icon [name]="section() === item.id ? item.activeIcon : item.icon"></zwei-icon>
                    {{ item.label }}
                    @if (item.id === 'calls' && pending()) {
                        <span class="missed-count" [attr.aria-label]="pending() + ' missed calls'">{{ pending() > 99 ? '99+' : pending() }}</span>
                    }
                </button>
                @if (item.id === 'chats' && minimized()) {
                    <button type="button" aria-label="Resume active call" (click)="resume.emit()">
                        <zwei-icon name="call"></zwei-icon>Resume
                    </button>
                }
            }
        </nav>`,
    styles: [`
        :host { display: block; min-width: 0; min-height: 0; background: var(--grove-panel); }
        nav { display: flex; flex-direction: column; gap: 8px; padding: 14px 8px; height: 100%; box-sizing: border-box; overflow: auto; }
        button.workspace-home { min-height: 48px; margin-bottom: 8px; }
        @media (min-width: 761px) {
            button.theme { margin-top: auto; min-height: 44px; }
            :host { border-right: 1px solid var(--chat-line); box-sizing: border-box; }
        }
        button { display: grid; place-items: center; gap: 4px; min-height: 60px; padding: 6px;
            --nav-ink: var(--zwei-brand-text); background: transparent; color: var(--nav-ink); border: none; border-radius: 16px;
            font: 700 11px/1.2 var(--zwei-font); cursor: pointer; }
        @media (hover: hover) {
            button:hover { background: color-mix(in srgb, var(--chat-text) 6%, transparent); }
        }
        button { position: relative; }
        .missed-count { position: absolute; right: 0; top: 0; padding: 3px 5px; border-radius: 12px;
            background: var(--zwei-brand-text); color: var(--zwei-brand-surface); }
        button zwei-icon { color: inherit; transition: none; }
        button[aria-current] { --nav-ink: var(--chat-text-strong); }
        button:focus-visible { outline: 2px solid currentColor; outline-offset: -3px; }
        @media (max-width: 760px) {
            nav { flex-direction: row; height: auto; gap: 2px; border-top: 1px solid var(--chat-line);
                padding: 6px 6px calc(5px + var(--workspace-safe-bottom, env(safe-area-inset-bottom, 0px))); }
            button { flex: 1; min-width: 0; min-height: 52px; padding: 4px 0 8px; }
            button.theme, button.workspace-home { display: none; }
        }
    `],
})
export class WorkspaceNavigationComponent {
    @HostListener('window:keydown.alt.shift.t', ['$event'])
    toggleTheme(event?: Event): void {
        if (event?.defaultPrevented || (event instanceof KeyboardEvent && event.repeat)) return;
        this.actions.setDark(!this.actions.isDark());
    }
    protected readonly actions = inject(AccountActions);
    public readonly section = input.required<WorkspaceSection>();
    public readonly minimized = input(false);
    public readonly pending = input(0);
    public readonly navigate = output<WorkspaceSection>();
    public readonly resume = output<void>();
    protected readonly items = [
        {id: 'chats', label: 'Chats', icon: 'chat_outline', activeIcon: 'forum'},
        {id: 'calls', label: 'Calls', icon: 'phone_outline', activeIcon: 'call'},
        {id: 'people', label: 'People', icon: 'people_outline', activeIcon: 'group'},
        {id: 'me', label: 'Profile', icon: 'person_outline', activeIcon: 'person'},
    ] as const;
}
