import {Component, signal} from '@angular/core';
import {ActivatedRoute} from '@angular/router';
import {FormControl, Validators} from '@angular/forms';
import {finalize} from 'rxjs';
import {AdminService, AdminUser} from '../auth/admin.service';

@Component({
    standalone: false,
    selector: 'app-account',
    templateUrl: './account.component.html',
    styles: [`
        main {height:100%; overflow:auto; background:var(--grove-paper); color:var(--auth-title)}
        article {max-width:34rem; margin:clamp(12px,4vw,48px) auto; padding:clamp(18px,4vw,36px);
            background:var(--grove-panel); border:1px solid var(--chat-line); border-radius:var(--zwei-radius-card);
            overflow-wrap:anywhere; line-height:1.5}
        a {color:inherit}
        form {border-block:1px solid var(--chat-line); padding:0 0 24px; margin:24px 0}
        input,button {border:1px solid currentColor; border-radius:12px; color:inherit; font:inherit;
            background:var(--grove-paper); min-height:44px; padding:10px 16px; box-sizing:border-box}
        input {display:block; width:100%; margin:6px 0 16px}
        h1 {font-size:1.6rem; margin-bottom:0}
        h2 {font-size:1.15rem}
        button {font-weight:700; cursor:pointer}
        button:enabled:hover {text-decoration:underline}
        button:disabled {opacity:.65; cursor:default; border-style:dashed}
    `],
})
export class AccountComponent {
    readonly account = signal<AdminUser | null>(null);
    readonly busy = signal(true);
    readonly feedback = signal('');
    readonly email = new FormControl('', {nonNullable: true, validators: [Validators.required, Validators.email, Validators.maxLength(180)]});

    constructor(private admins: AdminService, route: ActivatedRoute) {
        const id = route.snapshot.paramMap.get('id');
        this.admins.users().pipe(finalize(() => this.busy.set(false))).subscribe({
            next: users => {
                const user = users.find(u => u.id === id && u.can_manage_access);
                if (!user) return this.feedback.set('This account is unavailable.');
                this.account.set(user);
                this.email.setValue(user.email);
            },
            error: () => this.feedback.set('Could not load this account.'),
        });
    }

    get changed(): boolean {
        return this.email.value.trim().toLowerCase() !== this.account()?.email;
    }

    submit(action: 'save' | 'send'): void {
        const user = this.account();
        const save = action === 'save';
        if (!user || this.busy() || (save ? this.email.invalid || !this.changed : this.changed)) return;
        const email = this.email.value.trim().toLowerCase();
        this.busy.set(true);
        this.feedback.set('');
        const request = save ? this.admins.changeEmail(user.id, user.email, email) : this.admins.sendReset(user.id, user.email);
        request.pipe(finalize(() => this.busy.set(false))).subscribe({
            next: () => {
                if (save) {
                    this.account.set({...user, email, email_verified: true});
                    this.email.setValue(email);
                }
                this.feedback.set(save ? 'Login email saved.' : `Reset link sent to ${user.email}.`);
            },
            error: ({status}) => {
                if (status === 412) this.account.set(null);
                this.feedback.set(status === 409 ? 'That email is already in use.' :
                    status === 412 ? 'Account changed. Reopen it from Accounts.' :
                    status === 429 ? 'Wait one minute before sending another link.' :
                    save ? 'Could not save this email.' : 'Could not send the email. Try again in a minute.');
            },
        });
    }
}
