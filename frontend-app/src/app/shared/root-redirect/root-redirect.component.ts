import {Component, OnInit} from '@angular/core';
import {Router} from '@angular/router';
import {AuthService} from '../../auth/auth.service';

@Component({
    standalone: false,
    selector: 'app-root-redirect',
    template: '<div class="workspace-loading" role="status" aria-live="polite" aria-atomic="true"><app-loading-spinner aria-hidden="true"></app-loading-spinner><span>Loading chats…</span></div>',
    styles: [`
        :host { display: grid; height: 100%; place-items: center; }
    `],
})
export class RootRedirectComponent implements OnInit {
    constructor(private auth: AuthService, private router: Router) {}

    public ngOnInit(): void {
        void this.router.navigate([this.auth.defaultAuthenticatedRoute()]);
    }
}
