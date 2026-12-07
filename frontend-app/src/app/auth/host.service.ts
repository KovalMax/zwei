import {Injectable} from '@angular/core';
import {backends} from '../../environments/environment';

@Injectable({providedIn: 'root'})
export class HostService {
    public browserSessionEndpoint(kind: 'login' | 'login/code/availability' | 'login/code/request' | 'login/code/verify' | 'login/code/fence' | 'login/code/restart' | 'refresh' | 'logout' | 'logout/retry' | 'register'): string {
        const origin = this.isAdminHost() ? backends.admin : backends.auth;
        return `${origin}/api/auth/v2/${kind}`;
    }
    public browserCookieLedgerEndpoint(): string {
        const origin = this.isAdminHost() ? backends.admin : backends.auth;
        return `${origin}/api/auth/v3/cookies/`;
    }
    public activationSetupEndpoint(): string { return `${backends.auth}/api/auth/v2/activate/setup`; }
    public isAdminHost(): boolean {
        return window.location.hostname === 'kyc.chat.false.tel' || window.location.hostname === 'kyc.localhost';
    }

    public authEndpoint(kind: 'login' | 'refresh' | 'logout' | 'profile' | 'media-policy' | 'giphy-key' | 'activate' | 'push-vapid-key' | 'push-subscription'): string {
        if (kind === 'push-vapid-key' || kind === 'push-subscription') return `${backends.auth}/api/auth/${kind === 'push-vapid-key' ? 'push/vapid-public-key' : 'push-subscription'}`;
        if (!this.isAdminHost()) {
            if (kind === 'profile') return `${backends.auth}/api/auth/me`;
            if (kind === 'media-policy') return `${backends.auth}/api/auth/media-policy`;
            if (kind === 'giphy-key') return `${backends.auth}/api/auth/giphy-key`;
            if (kind === 'activate') return backends.activation;
            return backends[kind];
        }
        if (kind === 'profile') return `${backends.admin}/api/auth/me`;
        if (kind === 'media-policy') return `${backends.admin}/api/auth/media-policy`;
        if (kind === 'giphy-key') return `${backends.admin}/api/auth/giphy-key`;
        if (kind === 'activate') return `${backends.activation}`;
        return backends.adminEndpoints[kind];
    }

    public adminEndpoint(path: string): string {
        return `${backends.admin}${path}`;
    }

    public defaultAuthenticatedRoute(): string {
        return this.isAdminHost() ? 'admin' : 'home';
    }
}
