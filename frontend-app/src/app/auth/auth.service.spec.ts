import {HttpClientTestingModule, HttpTestingController} from '@angular/common/http/testing';
import {TestBed} from '@angular/core/testing';
import {BehaviorSubject, of} from 'rxjs';
import {backends} from '../../environments/environment';
import {BrowserV3AuthFacade} from './browser-v3-auth.facade';
import {AuthService} from './auth.service';
import type {Token} from './token';

describe('AuthService browser v3 client', () => {
    let service: AuthService;
    let http: HttpTestingController;
    let browser: {
        selected: true;
        token: {value: Token | null};
        login: ReturnType<typeof vi.fn>;
        restore: ReturnType<typeof vi.fn>;
        logout: ReturnType<typeof vi.fn>;
        sessionIsCurrent: ReturnType<typeof vi.fn>;
        setup: ReturnType<typeof vi.fn>;
    };

    beforeEach(() => {
        const token = {access_token: 'memory-only', token_type: 'Bearer', expires_in: 300};
        browser = {
            selected: true,
            token: new BehaviorSubject<Token | null>(token),
            login: vi.fn(() => of(token)),
            restore: vi.fn(() => of(token)),
            logout: vi.fn(() => of(undefined)),
            sessionIsCurrent: vi.fn(() => true),
            setup: vi.fn(() => of(token)),
        };
        TestBed.configureTestingModule({
            imports: [HttpClientTestingModule],
            providers: [{provide: BrowserV3AuthFacade, useValue: browser}],
        });
        service = TestBed.inject(AuthService);
        http = TestBed.inject(HttpTestingController);
    });

    afterEach(() => http.verify());

    it('uses the v3 facade for password sign-in and keeps the token in memory', () => {
        service.login({email: 'person@example.test', password: 'passphrase'}).subscribe();
        expect(browser.login).toHaveBeenCalledWith({
            email: 'person@example.test', password: 'passphrase',
            deviceId: expect.any(String), deviceName: undefined,
        });
        expect(service.token.value?.access_token).toBe('memory-only');
    });

    it('uses v3 restoration and sign-out without legacy browser-session requests', () => {
        service.restore().subscribe();
        service.logout().subscribe();
        expect(browser.restore).toHaveBeenCalledOnce();
        expect(browser.logout).toHaveBeenCalledWith(true);
        http.expectNone(request => request.url.includes('/api/auth/v2/'));
    });

    it('retains shared profile APIs outside the v3 browser-session adapter', () => {
        service.profile().subscribe();
        const request = http.expectOne(`${backends.auth}/api/auth/me`);
        expect(request.request.method).toBe('GET');
        request.flush({id: 'profile'});
    });

    it('updates profile and media preferences through shared authenticated APIs', () => {
        service.updateProfile({alert_mode: 'sounds'}).subscribe(profile => expect(profile.alert_mode).toBe('sounds'));
        const profile = http.expectOne(`${backends.auth}/api/auth/me`);
        expect(profile.request.method).toBe('PATCH');
        profile.flush({id: 'profile', alert_mode: 'sounds'});

        service.mediaPolicy().subscribe(policy => expect(policy.giphy_enabled).toBe(true));
        const media = http.expectOne(`${backends.auth}/api/auth/media-policy`);
        expect(media.request.method).toBe('GET');
        media.flush({giphy_enabled: true});
    });

    it('keeps activation on its shared route and completes password setup through the v3 facade', () => {
        service.activate('activation-token').subscribe(result => expect(result.status).toBe('activated'));
        const activation = http.expectOne(`${backends.activation}?token=activation-token`);
        expect(activation.request.method).toBe('POST');
        activation.flush({status: 'activated'});

        service.setupPassword('setup-token', 'passphrase').subscribe(result => {
            expect(result).toEqual({status: 'password_set', sessionAccepted: true});
        });
        expect(browser.setup).toHaveBeenCalledWith({
            setupToken: 'setup-token', password: 'passphrase',
            deviceId: expect.any(String), deviceName: 'Browser',
        });
    });
});
