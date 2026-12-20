import {HttpClientTestingModule, HttpTestingController} from '@angular/common/http/testing';
import {TestBed} from '@angular/core/testing';
import {backends} from '../../environments/environment';
import {Conversation, GroupConversation} from './conversation.model';
import {Subject, of, throwError} from 'rxjs';
import {ConversationService} from './conversation.service';
import {OrganizationService, chatSections} from './organization.service';
import {HomeGroupAccessFacade} from './home-group-access-facade.service';

describe('Private chat organization', () => {
    const url = `${backends.chat}/api/chat/organization`;
    const state = {contacts: [{id:'willow',display_name:'Willow'}], pins:['direct'], favorites:[], pinned_group_ids:[]};
    let service: OrganizationService;
    let http: HttpTestingController;

    beforeEach(() => {
        TestBed.configureTestingModule({imports:[HttpClientTestingModule], providers:[OrganizationService, ConversationService, HomeGroupAccessFacade]});
        service = TestBed.inject(OrganizationService);
        http = TestBed.inject(HttpTestingController);
        service.reload();
        http.expectOne(url).flush(state);
    });
    afterEach(() => http.verify());

    it('supersedes a stale read when saving a favorite without changing pins', () => {
        service.reload();
        const stale = http.expectOne(url);
        service.toggle('favorites', 'willow');
        http.expectOne({method:'PUT', url:`${url}/favorites/willow`}).flush(null);
        expect(stale.cancelled).toBe(true);
        expect(service.favorites().map(person => person.id)).toEqual(['willow']);
        expect(service.pins().has('direct')).toBe(true);
        http.expectOne(url).flush({...state, contacts:[], pins:[]});
        expect(service.favorites()).toEqual([]);
        expect(service.pins().size).toBe(0);
    });

    it('reconciles an uncertain unpin with the server and surfaces the failure', () => {
        service.toggle('pins','direct');
        http.expectOne({method:'DELETE',url:`${url}/pins/direct`}).flush(null,{status:503,statusText:'Unavailable'});
        http.expectOne(url).flush(state);
        expect(service.error()).toContain('pinned');
        expect(service.pins().has('direct')).toBe(true);
        expect(service.pending()).toBe('');
    });

    const group: GroupConversation = {
        id:'pine', kind:'group', name:'Pine', membershipRevision:2, members:[], avatarSeed:'pine', ownerId:'owner',
        otherUserId:'', otherDisplayName:'', otherEmail:'', unreadCount:0, createdAt:'', lastMessageAt:'',
    };
    const pinned = {...state, pins:['pine'], pinned_group_ids:['pine']};

    it('rejects a delayed off-page group projection after removal', () => {
        const late = new Subject<GroupConversation>();
        vi.spyOn(TestBed.inject(ConversationService),'getGroup').mockReturnValue(late);
        service.reload();
        http.expectOne(url).flush(pinned);
        TestBed.inject(HomeGroupAccessFacade).definitiveRemoval(group.id, 3);
        late.next(group);
        expect(service.missingGroups()).toEqual([]);
    });

    it('retains an authorized pin during transient lookup failure but drops it immediately on archive', () => {
        vi.spyOn(TestBed.inject(ConversationService),'getGroup').mockReturnValueOnce(of(group))
            .mockReturnValueOnce(throwError(() => new Error('offline')));
        service.reload();
        http.expectOne(url).flush(pinned);
        service.reload();
        http.expectOne(url).flush(pinned);
        expect(service.failed()).toBe(true);
        expect(service.missingGroups()).toEqual([group]);
        service.archived(group.id);
        expect(service.missingGroups()).toEqual([]);
        expect(service.pins().has(group.id)).toBe(false);
        http.expectOne(url).flush(state);
    });

    it('keeps pin order independent of activity and filters without duplicate rows', () => {
        const direct = (id: string, unreadCount: number): Conversation => ({
            kind:'direct', id, unreadCount, otherUserId:id, otherEmail:'', otherDisplayName:id, createdAt:'', lastMessageAt:'',
        });
        const items = [direct('new',1),direct('second',0),direct('first',2)];
        const pins = new Set(['first','second','removed']);
        expect(chatSections(items,pins,'All').rows.map(item => item.id)).toEqual(['first','second','new']);
        expect(chatSections(items,pins,'Unread')).toEqual({rows:[items[2],items[0]],count:1});
        expect(chatSections(items,pins,'Groups').rows).toEqual([]);
    });
});
