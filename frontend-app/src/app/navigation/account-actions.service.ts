import {Injectable, signal} from '@angular/core';
import {Subject} from 'rxjs';

/** Profile and the shell share appearance; only the shell executes session teardown. */
@Injectable({providedIn: 'root'})
export class AccountActions {
    private readonly signOut = new Subject<void>();
    readonly signOutRequested = this.signOut.asObservable();
    private readonly dark = signal(localStorage.getItem('zwei_theme') !== 'light');
    readonly isDark = this.dark.asReadonly();

    constructor() { this.applyTheme(); }

    requestSignOut(): void { this.signOut.next(); }

    setDark(dark: boolean): void {
        this.dark.set(dark);
        localStorage.setItem('zwei_theme', dark ? 'dark' : 'light');
        this.applyTheme();
    }

    private applyTheme(): void {
        for (const element of [document.documentElement, document.body]) {
            element.classList.toggle('dark-theme', this.dark());
            element.classList.toggle('light-theme', !this.dark());
        }
    }
}
