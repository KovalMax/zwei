import {HttpClient} from '@angular/common/http';
import {TestBed} from '@angular/core/testing';
import {Subject, throwError} from 'rxjs';
import {HostService} from '../auth/host.service';
import {Identity, IdentityService} from './identity.service';

describe('IdentityService', () => {
    it('ignores stale errors, clears recovered load errors and retains failed saves across polling', () => {
        const requests: Subject<Identity>[] = [];
        const http = {
            get: () => {
                const request = new Subject<Identity>();
                requests.push(request);
                return request;
            },
            patch: () => throwError(() => new Error('save')),
        };
        TestBed.configureTestingModule({providers: [IdentityService, {provide: HttpClient, useValue: http},
            {provide: HostService, useValue: {authEndpoint: () => '/profile'}}]});
        const service = TestBed.inject(IdentityService);
        const value: Identity = {display_name: 'Ada', availability: 'online', bio: '', bubble: null, background: null, dnd_until: null};
        service.reload();
        service.reload();
        requests[0].error(new Error('stale'));
        expect(service.failed()).toBe(false);
        requests[1].error(new Error('load'));
        expect(service.failed()).toBe(true);
        service.reload();
        service.reload();
        requests[3].next(value);
        requests[2].next({...value, display_name: 'old'});
        expect(service.value()).toEqual(value);
        expect(service.failed()).toBe(false);
        service.save({bio: 'new'});
        service.reload();
        requests[4].next(value);
        expect(service.failed()).toBe(true);
    });
});
