import {ComponentFixture, TestBed} from '@angular/core/testing';
import {fakeAsync, tick} from '../../testing/vitest-timers';
import { ChangeDetectorRef } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { By } from '@angular/platform-browser';
import { MatTooltip } from '@angular/material/tooltip';
import { BehaviorSubject, EMPTY, NEVER, Observable, of, Subject, throwError, map } from 'rxjs';
import {PushClickIntent, PushClickService} from '../pwa/push-click.service';

import { HomeComponent, COMPOSER_EMOJIS } from './home.component';
import {unreadBoundary} from './timeline';
import { AppModule } from '../app.module';
import { HomeModule } from './home.module';
import { AuthService } from '../auth/auth.service';
import { ConversationService, GroupProjectionFailureError, InvalidConversationProjectionError, InvalidGroupProjectionError } from './conversation.service';
import { Conversation, GroupConversation, GroupMember } from './conversation.model';
import { isValidMessageMentions, Message, MessageHistory } from './message.model';
import { ClientSocketEvent, ConnectionState, MessagePayload, MessageSocketEvent, WEBSOCKET_PROTOCOL_VERSION } from './data-provider.service';
import { DataProviderService } from './data-provider.service';
import { CallFacade, CallState } from './call-facade.service';
import { GroupCallFacade, GroupCallPeer, GroupCallState } from './group-call-facade.service';
import { Profile } from '../auth/profile.model';
import { UserSearchResult } from './user.model';
import { HomeGroupAccessFacade } from './home-group-access-facade.service';
import { HomeNotificationService } from './home-notification.service';
import { GroupProjectionNotFoundError } from './conversation.service';
import { PwaService } from '../pwa/pwa.service';
import {GiphySearchPage, GiphySearchResult, GiphySearchService} from './giphy-search.service';

function giphyPage(results: GiphySearchResult[], offset = 0, count = results.length, totalCount = count): GiphySearchPage {
    return {results, offset, count, totalCount, hasMore: count > 0 && offset + count < totalCount && offset + count <= 4999};
}

describe('HomeComponent', () => {
    it('keeps device confirmation when a duplicate group membership event is replayed', () => {
        const fixture = TestBed.createComponent(HomeComponent);
        const home = fixture.componentInstance;
        const group = groupConversation('duplicate-receipts');
        home.selectedConversation = group;
        home.conversations.next([group]);
        home.receipts!.select(group.id);
        home.receipts!.delivered.set(new Set(['confirmed']));
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type:'group.membership.changed',
            payload:{conversation_id:group.id, membership_revision:group.membershipRevision, deleted:false}});
        expect(home.receipts!.delivered().has('confirmed')).toBe(true);
    });
    it('does not open a stale contact or launch video after the user changes search or section', () => {
        const late = new Subject<Conversation>();
        const start = vi.fn();
        const service = {create: () => late, searchUsers: () => of([])} as unknown as ConversationService;
        const home = createHomeComponent(service, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
            {} as DataProviderService, {state:{phase:'idle'}, start} as unknown as CallFacade);
        home.socketReady = true;
        home.changeSection('people');
        home.startConversation({id:'user-fern'}, true);
        expect(home.contactPending).toBe(true);
        home.searchQuery = 'Pine';
        home.searchUsers();
        expect(home.contactPending).toBe(false);
        late.next({...conversation('fern'), kind:'direct'});
        late.complete();
        expect(home.searchQuery).toBe('Pine');
        expect(home.selectedConversation).toBeUndefined();
        expect(start).not.toHaveBeenCalled();

        const second = new Subject<Conversation>();
        vi.spyOn(service, 'create').mockReturnValue(second);
        home.changeSection('chats');
        home.startConversation({id:'user-fern'});
        home.changeSection('people');
        second.next({...conversation('fern'),kind:'direct'});
        second.complete();
        expect(home.section).toBe('people');
        expect(home.selectedConversation).toBeUndefined();
    });
    let component: HomeComponent;
    let fixture: ComponentFixture<HomeComponent>;

    beforeEach(async () => {
        await TestBed.configureTestingModule({
            imports: [AppModule, HomeModule],
            providers: [{provide: AuthService, useValue: {profile: () => of({id: 'test-user', display_name: 'Fern'}), token: new BehaviorSubject(null), sessionChanges: NEVER, mediaPolicy: () => of({giphy_enabled: false})}}]
        }).compileComponents();
    });

    beforeEach(() => {
        fixture = TestBed.createComponent(HomeComponent);
        component = fixture.componentInstance;
    });

    it('should create', () => {
        expect(component).toBeTruthy();
    });

    it('opens one embedded Profile from the workspace avatar', () => {
        fixture.detectChanges();
        const root: HTMLElement = fixture.nativeElement;
        const profile = root.querySelector<HTMLButtonElement>('nav button[aria-label="Profile"]');
        expect(profile).not.toBeNull();
        profile?.click();
        fixture.detectChanges();
        expect(root.querySelectorAll('app-profile').length).toBe(1);
        expect(root.querySelector('.profile-tabs')?.textContent).toContain('Alerts');
    });

    it('reuses rendered history while typing and replaces it on message edits', () => {
        const message: Message = {id: 'm', conversationId: 'c', senderId: 's', clientMessageId: 'x', sequence: 1, body: 'Hello', createdAt: '2026-01-01T00:00:00Z'};
        component.messages = [message];
        const timeline = component.timeline;
        const parts = component.messageDisplaySegments(message);
        component.draft = 'typing';
        component.onDraftChange();
        expect(component.timeline).toBe(timeline);
        expect(component.messageDisplaySegments(message)).toBe(parts);
        const edited = {...message, body: '😀'};
        component.messages = [edited];
        expect(component.timeline[0].message).toBe(edited);
        expect(component.messageDisplaySegments(edited)[0].text).toBe('😀');
        expect(component.isSingleEmojiMessage(edited)).toBe(true);
    });

    it('renders only marked messages as formatting and keeps code links inert', () => {
        const base: Message = {id: 'm', conversationId: 'c', senderId: 's', clientMessageId: 'x', sequence: 1, body: '**hello** `https://example.test`', createdAt: '2026-01-01T00:00:00Z'};
        expect(component.messageDisplaySegments(base).map(segment => segment.text).join('')).toBe(base.body);
        const formatted = component.messageDisplaySegments({...base, bodyFormat: 'basic_v1'});
        expect(formatted.find(segment => segment.format === 'bold')?.text).toBe('hello');
        expect(formatted.find(segment => segment.format === 'code')?.text).toBe('https://example.test');
        expect(formatted.find(segment => segment.format === 'code')?.href).toBeUndefined();
    });

    it('expires copy confirmations but keeps manual recovery until dismissed', fakeAsync(async () => {
        vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValueOnce().mockRejectedValueOnce(new Error());
        await component.copyCode('first');
        expect(component.copyCodeStatus).toBe('Code copied.');
        await tick(4000);
        expect(component.copyCodeStatus).toBe('');
        await component.copyCode('second');
        await tick(5000);
        expect(component.copyFailed).toBe(true);
        expect(component.copyCodeStatus).toContain('Select and copy it manually.');
        component.dismissCopyFeedback();
        expect(component.copyCodeStatus).toBe('');
    }));

    it('reports clipboard failures without exposing the exception', async () => {
        vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('private clipboard error'));
        await component.copyCode('secret');
        expect(component.copyCodeStatus).toBe('Could not copy code. Select and copy it manually.');
    });

    it('keeps mention offsets relative to the original UTF-16 message', () => {
        const body = '😀 **@Alice** https://example.test';
        const message: Message = {id: 'm', conversationId: 'c', senderId: 's', clientMessageId: 'x', sequence: 1, body, bodyFormat: 'basic_v1', mentions: [{userId: 'alice', start: 5, end: 11}], createdAt: '2026-01-01T00:00:00Z'};
        const parts = component.messageDisplaySegments(message);
        expect(parts.find(part => part.mentioned)).toMatchObject({text: '@Alice', format: 'bold'});
        expect(parts.find(part => part.href)?.text).toBe('https://example.test');
    });

    it('links the full displayed URL across escaped markup without disturbing mentions or emoji', () => {
        const body = '😀 https://example.test/a\\*b **@Alice**';
        const start = body.indexOf('@Alice');
        const message: Message = {id: 'm', conversationId: 'c', senderId: 's', clientMessageId: 'x', sequence: 1, body, bodyFormat: 'basic_v1', mentions: [{userId: 'alice', start, end: start + 6}], createdAt: '2026-01-01T00:00:00Z'};
        const parts = component.messageDisplaySegments(message);
        expect(parts.find(part => part.href)).toMatchObject({text: 'https://example.test/a*b', href: 'https://example.test/a*b'});
        expect(parts.filter(part => part.href)).toHaveLength(1);
        expect(parts.find(part => part.mentioned)).toMatchObject({text: '@Alice', format: 'bold'});
        expect(parts.find(part => part.emoji)?.text).toBe('😀');
    });

    it('renders a single keyboard-focusable anchor when styling splits a displayed URL', async () => {
        fixture.detectChanges();
        component.selectedConversation = groupConversation('c');
        component.messages = [{id: 'm', conversationId: 'c', senderId: 's', clientMessageId: 'x', sequence: 1, body: 'https://example.test/a\\*b **note**', bodyFormat: 'basic_v1', createdAt: '2026-01-01T00:00:00Z'}];
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        await fixture.whenStable();
        const links = fixture.nativeElement.querySelectorAll('.message-bubble a.message-link') as NodeListOf<HTMLAnchorElement>;
        expect(links.length).toBe(1);
        expect(links[0].textContent).toBe('https://example.test/a*b');
        expect(links[0].href).toBe('https://example.test/a*b');
        links[0].focus();
        expect(document.activeElement).toBe(links[0]);
    });

    it('retains enlarged emoji presentation in formatted single-emoji messages', () => {
        const message: Message = {id: 'm', conversationId: 'c', senderId: 's', clientMessageId: 'x', sequence: 1, body: '**😀**', bodyFormat: 'basic_v1', createdAt: '2026-01-01T00:00:00Z'};
        expect(component.isSingleEmojiMessage(message)).toBe(true);
        expect(component.messageDisplaySegments(message)).toContainEqual(expect.objectContaining({text: '😀', emoji: true, format: 'bold'}));
    });

    it('does not split an emoji grapheme across escaped source fragments', () => {
        const message: Message = {id: 'm', conversationId: 'c', senderId: 's', clientMessageId: 'x', sequence: 1, body: '\\*️⃣', bodyFormat: 'basic_v1', createdAt: '2026-01-01T00:00:00Z'};
        expect(component.isSingleEmojiMessage(message)).toBe(true);
        expect(component.messageDisplaySegments(message)).toContainEqual(expect.objectContaining({text: '*️⃣', emoji: true}));
    });

    it('keeps links with mention overlap inert even across style and escape boundaries', () => {
        const body = 'https://example.test/a\\*b/@Alice';
        const start = body.indexOf('@Alice');
        const message: Message = {id: 'm', conversationId: 'c', senderId: 's', clientMessageId: 'x', sequence: 1, body, bodyFormat: 'basic_v1', mentions: [{userId: 'alice', start, end: start + 6}], createdAt: '2026-01-01T00:00:00Z'};
        const parts = component.messageDisplaySegments(message);
        expect(parts.some(part => part.href)).toBe(false);
        expect(parts.find(part => part.mentioned)?.text).toBe('@Alice');
    });

    it('copies inline and fenced code exactly including trailing backslashes', async () => {
        const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
        const base: Message = {id: 'm', conversationId: 'c', senderId: 's', clientMessageId: 'x', sequence: 1, body: '`inline\\` ```line\nend\\```', bodyFormat: 'basic_v1', createdAt: '2026-01-01T00:00:00Z'};
        const parts = component.messageDisplaySegments(base).filter(part => part.format === 'code' || part.format === 'code-block');
        for (const part of parts) await component.copyCode(part.text);
        expect(write.mock.calls).toEqual([['inline\\'], ['line\nend\\']]);
    });

    it('searches only loaded, authorized conversation names in the current scope independently of people', () => {
        fixture.detectChanges();
        const service = TestBed.inject(ConversationService);
        vi.spyOn(service, 'searchUsers').mockReturnValue(throwError(() => new Error('unavailable')));
        const page = vi.spyOn(service, 'listGroupPage').mockReturnValue(of({items: [groupConversation('Pine grove')], nextCursor: null}));
        component.isLoading = false;
        component.conversationsError = false;
        component.groupSnapshotLoading = false;
        component.conversations.next([conversation('Pine'), groupConversation('Spruce'),
            {...groupConversation('Pine secret'), accessNeedsVerification: true as const}]);
        component.groupNextCursor = 'more';
        component.searchQuery = '  pINe ';
        component.searchUsers();
        fixture.detectChanges();
        const host: HTMLElement = fixture.nativeElement;
        const names = () => Array.from(host.querySelectorAll('.person-option'), row => row.getAttribute('aria-label'));
        expect(names()).toEqual(['Pine']);
        expect(host.textContent).toContain('Could not search for people');
        expect(host.textContent).toContain('More groups may match');
        expect(page).not.toHaveBeenCalled();
        host.querySelector<HTMLButtonElement>('.load-more-groups')?.click();
        fixture.detectChanges();
        expect(names().sort()).toEqual(['Pine', 'Pine grove']);
        expect(host.textContent).not.toContain('More groups may match');
        component.archiveMode = 'archived';
        component.conversations.next([groupConversation('Archived Pine')]);
        fixture.detectChanges();
        expect(names()).toEqual(['Archived Pine']);
        component.searchQuery = 'example.test';
        component.searchUsers();
        fixture.detectChanges();
        expect(names()).toEqual([]);
        expect(host.textContent).toContain('No matching archived chats');
    });

    it('invalidates results and pending calls during IME input, searching once at commit without another input', () => {
        fixture.detectChanges();
        const service = TestBed.inject(ConversationService);
        const person = {id: 'user-Pine', display_name: 'Pine', email: 'pine@example.test'};
        const late = new Subject<UserSearchResult[]>();
        const created = new Subject<Conversation>();
        vi.spyOn(service, 'create').mockReturnValue(created);
        const search = vi.spyOn(service, 'searchUsers').mockReturnValueOnce(of([person])).mockReturnValueOnce(late).mockReturnValue(of([]));
        const start = vi.spyOn(component.call, 'start');
        component.socketReady = true;
        const host: HTMLElement = fixture.nativeElement;
        const field = host.querySelector<HTMLInputElement>('[name="userSearch"]');
        if (!field) throw new Error('Missing discovery field');
        field.value = 'Pine';
        field.dispatchEvent(new Event('input'));
        fixture.detectChanges();
        const video = host.querySelector<HTMLButtonElement>('[aria-label="Video call Pine"]');
        video?.click();
        expect(component.contactPending).toBe(true);
        field.dispatchEvent(new CompositionEvent('compositionstart'));
        field.value = '松';
        field.dispatchEvent(new InputEvent('input', {isComposing: true}));
        fixture.detectChanges();
        expect(host.querySelector('.search-results')).toBeNull();
        expect(component.contactPending).toBe(false);
        expect(search).toHaveBeenCalledTimes(1);
        created.next({...conversation('Pine'), kind: 'direct'});
        expect(start).not.toHaveBeenCalled();
        field.value = '松木';
        field.dispatchEvent(new CompositionEvent('compositionend'));
        expect(search).toHaveBeenLastCalledWith('松木');
        field.dispatchEvent(new InputEvent('input'));
        expect(search).toHaveBeenCalledTimes(2);
        field.dispatchEvent(new CompositionEvent('compositionstart'));
        field.value = '松林';
        field.dispatchEvent(new InputEvent('input', {isComposing: false}));
        late.next([person]);
        expect(component.searchResults).toEqual([]);
        expect(search).toHaveBeenCalledTimes(2);
        field.dispatchEvent(new CompositionEvent('compositionend'));
        expect(search).toHaveBeenLastCalledWith('松林');
        expect(component.searchState).toBe('empty');
        // Some mobile keyboards only flag composing input events.
        field.value = '杉';
        field.dispatchEvent(new InputEvent('input', {isComposing: true}));
        expect(search).toHaveBeenCalledTimes(3);
        field.value = '杉木';
        field.dispatchEvent(new InputEvent('input', {isComposing: false}));
        expect(search).toHaveBeenLastCalledWith('杉木');
    });

    it('distinguishes all duplicate People actions by visible email without changing unique labels', () => {
        fixture.detectChanges();
        const people = ['birch', 'pine', 'oak'].map((id, i) => ({id, display_name: i === 2 ? 'Oak' : 'Fern', email: `${id}@example.test`}));
        vi.spyOn(TestBed.inject(ConversationService), 'searchUsers').mockReturnValue(of(people));
        component.changeSection('people');
        component.searchQuery = 'example';
        component.searchUsers();
        fixture.detectChanges();
        const host: HTMLElement = fixture.nativeElement;
        const rows = host.querySelectorAll('.search-person');
        expect(rows).toHaveLength(3);
        rows.forEach((row, i) => {
            const label = i === 2 ? 'Oak' : `Fern, ${people[i].email}`;
            expect(row.querySelector('small')?.textContent).toBe(people[i].email);
            expect(Array.from(row.querySelectorAll('button'), button => button.getAttribute('aria-label')))
                .toEqual([`Message ${label}`, `Audio call ${label}`, `Video call ${label}`]);
        });
    });

    it('guards global People launches against duplicate clicks and a call arriving during creation', () => {
        fixture.detectChanges();
        const service = TestBed.inject(ConversationService);
        const created = new Subject<Conversation>();
        const create = vi.spyOn(service, 'create').mockReturnValue(created);
        vi.spyOn(service, 'searchUsers').mockReturnValue(of([{id: 'user-Pine', display_name: 'Pine', email: 'pine@example.test'}]));
        const start = vi.spyOn(component.call, 'start');
        const select = vi.spyOn(component, 'selectConversation');
        component.socketReady = true;
        component.changeSection('people');
        component.searchQuery = 'pine';
        component.searchUsers();
        fixture.detectChanges();
        const host: HTMLElement = fixture.nativeElement;
        const action = (name: string) => host.querySelector<HTMLButtonElement>(`.search-results [aria-label="${name} Pine"]`);
        expect(action('Message')).not.toBeNull();
        action('Video call')?.click();
        action('Audio call')?.click();
        expect(create).toHaveBeenCalledTimes(1);
        vi.spyOn(component.call, 'state', 'get').mockReturnValue({...component.call.state, phase: 'incoming'});
        created.next({...conversation('Pine'), kind: 'direct'});
        created.complete();
        expect(select).not.toHaveBeenCalled();
        expect(start).not.toHaveBeenCalled();
        expect(component.searchQuery).toBe('pine');
    });

    it('starts an audio-only call from People using the resolved direct conversation', () => {
        fixture.detectChanges();
        const service = TestBed.inject(ConversationService);
        const direct = {...conversation('Pine'), kind: 'direct' as const};
        component.conversations.next([direct]);
        vi.spyOn(service, 'create').mockReturnValue(of(direct));
        vi.spyOn(service, 'searchUsers').mockReturnValue(of([{id: 'user-Pine', display_name: 'Pine', email: 'pine@example.test'}]));
        const start = vi.spyOn(component.call, 'start').mockResolvedValue(undefined);
        component.socketReady = true;
        component.changeSection('people');
        component.searchQuery = 'pine';
        component.searchUsers();
        fixture.detectChanges();
        const host: HTMLElement = fixture.nativeElement;
        host.querySelector<HTMLButtonElement>('.search-results [aria-label="Audio call Pine"]')?.click();
        expect(start).toHaveBeenCalledExactlyOnceWith('Pine', 'user-Pine', false);
        expect(component.searchQuery).toBe('');
    });

    it('renders people-search failures as actionable shared notices', () => {
        fixture.detectChanges();
        const search = vi.spyOn(TestBed.inject(ConversationService), 'searchUsers').mockReturnValue(throwError(() => new Error('search unavailable')));
        component.searchQuery = 'al';
        component.searchUsers();
        fixture.detectChanges();

        const notices = Array.from(fixture.nativeElement.querySelectorAll('app-notice section.app-notice')) as HTMLElement[];
        const notice = notices.find(item => item.getAttribute('role') === 'alert' && item.querySelector('button')?.textContent?.trim() === 'Retry');
        if (!notice) throw new Error('People-search failure notice was not rendered.');
        expect(notice.getAttribute('role')).toBe('alert');
        expect(notice.textContent).toContain('Could not search for people. Try again.');
        const button = notice.querySelector('button') as HTMLButtonElement;
        expect(button.textContent).toContain('Retry');
        expect(search).toHaveBeenCalledTimes(1);
        button.click();
        expect(search).toHaveBeenCalledTimes(2);
    });

    it('renders GIPHY search failures as actionable shared notices', () => {
        fixture.detectChanges();
        component.selectedConversation = conversation('gif-notice');
        component.socketReady = true;
        component.giphyPickerOpen = true;
        component.giphyEnabled = true;
        component.giphyQuery = 'cats';
        const search = vi.spyOn(TestBed.inject(GiphySearchService), 'search').mockReturnValue(throwError(() => new Error('GIPHY unavailable')));
        component.searchGiphy();
        fixture.detectChanges();

        const searchNotice = (Array.from(fixture.nativeElement.querySelectorAll('app-notice section.app-notice')) as HTMLElement[])
            .find(item => item.getAttribute('role') === 'alert' && item.querySelector('button')?.textContent?.trim() === 'Retry');
        if (!searchNotice) throw new Error('GIPHY search failure notice was not rendered.');
        expect(searchNotice.getAttribute('role')).toBe('alert');
        const searchButton = searchNotice.querySelector('button') as HTMLButtonElement;
        expect(searchButton.textContent).toContain('Retry');
        expect(searchButton.disabled).toBe(true);
        searchButton.click();
        expect(search).toHaveBeenCalledTimes(1);
    });

    it('does not offer retry for invalid GIPHY search input', () => {
        fixture.detectChanges();
        component.selectedConversation = conversation('gif-invalid-notice');
        component.socketReady = true;
        component.giphyPickerOpen = true;
        component.giphyEnabled = true;
        component.giphyQuery = 'x'.repeat(51);
        component.searchGiphy();
        fixture.detectChanges();

        const invalidNotice = (Array.from(fixture.nativeElement.querySelectorAll('app-notice section.app-notice')) as HTMLElement[])
            .find(item => item.textContent?.includes('Enter a search term of 1 to 50 characters.'));
        if (!invalidNotice) throw new Error('Invalid GIPHY search notice was not rendered.');
        expect(invalidNotice.querySelector('button')).toBeNull();
    });

    it('renders GIPHY pagination failures as actionable shared notices', () => {
        fixture.detectChanges();
        component.selectedConversation = conversation('gif-page-notice');
        component.socketReady = true;
        component.giphyPickerOpen = true;
        component.giphyEnabled = true;
        component.giphyQuery = 'cats';
        const search = vi.spyOn(TestBed.inject(GiphySearchService), 'search')
            .mockReturnValueOnce(of(giphyPage([{id: 'gif-1', title: 'Cats', url: 'https://media1.giphy.com/media/1/200.gif'}], 0, 1, 2)))
            .mockReturnValue(throwError(() => new Error('GIPHY unavailable')));
        component.searchGiphy();
        component.loadMoreGiphy();
        fixture.detectChanges();
        const pageNotice = (Array.from(fixture.nativeElement.querySelectorAll('app-notice section.app-notice')) as HTMLElement[])
            .find(item => item.getAttribute('role') === 'alert' && item.querySelector('button')?.textContent?.trim() === 'Retry loading more');
        if (!pageNotice) throw new Error('GIPHY pagination failure notice was not rendered.');
        expect(pageNotice.textContent).toContain('Could not load more GIFs.');
        const pageButton = pageNotice.querySelector('button') as HTMLButtonElement;
        expect(pageButton.textContent).toContain('Retry loading more');
        pageButton.click();
        expect(search).toHaveBeenCalledTimes(3);
    });

    it('closes only an eligible selected chat on a mobile edge swipe', () => {
        const width = Object.getOwnPropertyDescriptor(window, 'innerWidth');
        Object.defineProperty(window, 'innerWidth', {configurable: true, value: 390});
        try {
            fixture.detectChanges();
            const panel = fixture.nativeElement.querySelector('.chat-panel') as Element;
            const swipe = () => {
                for (const [type, x] of [['touchstart', 25], ['touchmove', 100], ['touchend', 125]] as const) {
                    const event = new Event(type, {bubbles: true});
                    const point = {identifier: 1, clientX: x, clientY: 200};
                    Object.defineProperties(event, {touches: {value: type === 'touchend' ? [] : [point]}, changedTouches: {value: [point]}});
                    panel.dispatchEvent(event);
                }
            };
            const close = vi.spyOn(component, 'closeConversation');
            swipe();
            expect(close).not.toHaveBeenCalled();
            component.selectedConversation = conversation('swipe-chat');
            component.showGroupManager = true;
            fixture.changeDetectorRef.markForCheck(); fixture.detectChanges();
            swipe();
            expect(close).not.toHaveBeenCalled();
            component.showGroupManager = false;
            component.emojiPickerOpen = true;
            fixture.changeDetectorRef.markForCheck(); fixture.detectChanges();
            swipe();
            expect(close).not.toHaveBeenCalled();
            component.emojiPickerOpen = false;
            const callState = vi.spyOn(component.call, 'state', 'get').mockReturnValue({...component.call.state, phase: 'incoming'});
            fixture.changeDetectorRef.markForCheck(); fixture.detectChanges();
            swipe();
            expect(close).not.toHaveBeenCalled();
            callState.mockRestore();
            fixture.changeDetectorRef.markForCheck(); fixture.detectChanges();
            swipe();
            expect(close).toHaveBeenCalledTimes(1);
            expect(component.selectedConversation).toBeUndefined();
        } finally {
            if (width) Object.defineProperty(window, 'innerWidth', width);
        }
    });

    it('blocks swipes during direct and group calls, including minimized calls', async () => {
        const width = Object.getOwnPropertyDescriptor(window, 'innerWidth');
        Object.defineProperty(window, 'innerWidth', {configurable: true, value: 390});
        try {
            fixture.detectChanges();
            await fixture.whenStable();
            component.selectedConversation = conversation('active-chat');
            const panel = fixture.nativeElement.querySelector('.chat-panel') as Element;
            const swipe = () => {
                for (const [type, x] of [['touchstart', 25], ['touchmove', 100], ['touchend', 125]] as const) {
                    const event = new Event(type, {bubbles: true});
                    const point = {identifier: 1, clientX: x, clientY: 200};
                    Object.defineProperties(event, {touches: {value: type === 'touchend' ? [] : [point]}, changedTouches: {value: [point]}});
                    panel.dispatchEvent(event);
                }
            };
            const update = () => { component.cancelGroupCreation(); TestBed.tick(); };
            const close = vi.spyOn(component, 'closeConversation');
            const directEnd = vi.spyOn(component.call, 'end');
            const directState = vi.spyOn(component.call, 'state', 'get');
            const directIdle = component.call.state;
            for (const phase of ['requesting', 'outgoing', 'incoming', 'connecting', 'active'] as const) {
                directState.mockReturnValue({...directIdle, phase});
                update(); swipe();
                expect(component.selectedConversation?.id, phase).toBe('active-chat');
            }
            component.minimizeCall();
            TestBed.tick();
            expect(component.isCallMinimized()).toBe(true);
            swipe();
            expect(component.selectedConversation?.id, 'minimized direct').toBe('active-chat');
            expect(directEnd).not.toHaveBeenCalled();
            directState.mockRestore();

            const group = component.groupCall;
            if (!group) throw new Error('Group call facade missing');
            const groupState = vi.spyOn(group, 'state', 'get');
            const groupIdle = group.state;
            const groupEnd = vi.spyOn(group, 'end');
            const groupLeave = vi.spyOn(group, 'leave');
            for (const phase of ['requesting', 'ringing', 'joining', 'active'] as const) {
                groupState.mockReturnValue({...groupIdle, phase});
                component.groupCallMinimized = false;
                update(); swipe();
                expect(component.selectedConversation?.id, phase).toBe('active-chat');
            }
            component.minimizeGroupCall();
            TestBed.tick();
            expect(component.groupCallMinimized).toBe(true);
            swipe();
            expect(component.selectedConversation?.id, 'minimized group').toBe('active-chat');
            expect(groupEnd).not.toHaveBeenCalled();
            expect(groupLeave).not.toHaveBeenCalled();
            expect(close).not.toHaveBeenCalled();
            groupState.mockRestore();
        } finally {
            if (width) Object.defineProperty(window, 'innerWidth', width);
        }
    });

    it('keeps the group video stage after the last remote camera stops only for this room', () => {
        const group = component.groupCall;
        if (!group) throw new Error('Group call facade missing');
        const states = new BehaviorSubject(group.state);
        Object.defineProperty(group, 'state$', {value: states.asObservable()});
        vi.spyOn(group, 'state', 'get').mockImplementation(() => states.value);
        fixture.detectChanges();
        component.selectedConversation = groupConversation('group-active-call');
        const room = {room_id: 'room-1', conversation_id: 'group-active-call', generation: 1, membership_revision: 1,
            status: 'active' as const, expires_at: '2026-01-01T00:00:00Z', participants: []};
        const peer = {userID: 'member', deviceID: 'device'};
        const audio: GroupCallState = {...states.value, phase: 'active', room, peers: [peer]};
        states.next(audio);
        expect(component.groupCallCameras()).toHaveLength(0);
        states.next({...audio, peers: [{...peer, cameraStream: new MediaStream()}]});
        expect(component.videoStage).toBe(true);
        states.next(audio);
        expect(component.videoStage).toBe(true);
        expect(component.groupCallCameras().map(tile => tile.stream)).toEqual([undefined, undefined]);
        states.next({...audio, room: {...room, generation: 2}});
        expect(component.videoStage).toBe(false);
        states.next({...audio, cameraStream: new MediaStream()});
        states.next({...audio, phase: 'left'});
        states.next(audio);
        expect(component.groupCallCameras()).toHaveLength(0);
    });

    it('minimizes an ongoing group call and shows its restore action on the chats rail', async () => {
        fixture.detectChanges();
        await fixture.whenStable();
        component.selectedConversation = groupConversation('group-active-call');
        const groupCall = component.groupCall;
        if (!groupCall) throw new Error('Group call facade missing');
        const originalState = groupCall.state;
        vi.spyOn(groupCall, 'state', 'get').mockReturnValue({
            ...originalState,
            phase: 'active',
            room: {room_id: 'room-1', conversation_id: 'group-active-call', generation: 1, membership_revision: 1, state_revision: 1, status: 'active', expires_at: '2026-01-01T00:00:00Z', participants: []},
            statusLabel: 'In group call',
        } as GroupCallState);

        component.closeConversation();
        fixture.detectChanges();

        expect(component.selectedConversation).toBeUndefined();
        expect(component.groupCallMinimized).toBe(true);
        const banner = fixture.nativeElement.querySelector('.call-minimized-banner-rail') as HTMLElement | null;
        expect(banner).not.toBeNull();
        expect(banner?.querySelector('[aria-label="Return to group call"]')).not.toBeNull();
        expect(banner?.querySelector('[aria-label="Leave or end group call"]')).not.toBeNull();
    });

    it('cancels a swipe when a call begins before the touch ends', async () => {
        const width = Object.getOwnPropertyDescriptor(window, 'innerWidth');
        Object.defineProperty(window, 'innerWidth', {configurable: true, value: 390});
        try {
            fixture.detectChanges();
            await fixture.whenStable();
            component.selectedConversation = conversation('active-chat');
            component.cancelGroupCreation();
            TestBed.tick();
            const panel = fixture.nativeElement.querySelector('.chat-panel') as Element;
            const dispatch = (type: string, x: number) => {
                const event = new Event(type, {bubbles: true});
                const point = {identifier: 1, clientX: x, clientY: 200};
                Object.defineProperties(event, {touches: {value: type === 'touchend' ? [] : [point]}, changedTouches: {value: [point]}});
                panel.dispatchEvent(event);
            };
            const close = vi.spyOn(component, 'closeConversation');
            dispatch('touchstart', 25);
            const state = vi.spyOn(component.call, 'state', 'get').mockReturnValue({...component.call.state, phase: 'incoming'});
            component.cancelGroupCreation();
            TestBed.tick();
            dispatch('touchmove', 100);
            dispatch('touchend', 125);
            expect(component.selectedConversation?.id).toBe('active-chat');
            expect(close).not.toHaveBeenCalled();
            state.mockRestore();
        } finally {
            if (width) Object.defineProperty(window, 'innerWidth', width);
        }
    });

    it('renders only ordinary message URLs as anchors without changing surrounding text or losing focus', async () => {
        fixture.detectChanges();
        component.selectedConversation = groupConversation('links');
        const url = "https://links.example/it's(1)?x=1&y=2!";
        const bareURL = 'https://links.example/path!';
        const body = `😊 @Alice (${url}). <b>ftp://links.example</b> ${bareURL}`;
        const overlap = 'https://links.example/path?user=@Alice';
        const base = {conversationId: 'links', senderId: 'alice', clientMessageId: 'client-1', sequence: 1, createdAt: '2026-01-01T00:00:00Z'};
        component.messages = [
            {...base, id: 'ordinary', body, mentions: [{userId: 'alice', start: 3, end: 9}]},
            {...base, id: 'system', sequence: 2, kind: 'system', body: url},
            {...base, id: 'reply', sequence: 3, body: 'Reply', replyToMessageId: 'ordinary'},
            {...base, id: 'overlapping-mention', sequence: 4, body: overlap, mentions: [{userId: 'alice', start: overlap.indexOf('@'), end: overlap.length}]},
        ];
        component.replyQuotes.set('ordinary', {state: 'available', message: component.messages[0]});
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        await fixture.whenStable();

        const root: HTMLElement = fixture.nativeElement;
        const paragraph = root.querySelector('#message-ordinary p');
        const link = paragraph?.querySelector('a');
        expect(paragraph?.textContent).toBe(body);
        expect(paragraph?.querySelector('.message-mention')?.textContent).toBe('@Alice');
        expect(paragraph?.querySelector('.message-emoji')?.textContent).toBe('😊');
        expect(paragraph?.querySelector('b')).toBeNull();
        expect(root.querySelector('#message-system a')).toBeNull();
        expect(root.querySelector('#message-reply .reply-quote')?.textContent).toContain(body);
        expect(root.querySelector('#message-reply a')).toBeNull();
        const overlapping = root.querySelector('#message-overlapping-mention p');
        expect(overlapping?.textContent).toBe(overlap);
        expect(overlapping?.querySelector('.message-mention')?.textContent).toBe('@Alice');
        expect(overlapping?.querySelector('a')).toBeNull();
        if (!link) throw new Error('Expected an ordinary message link');
        expect(paragraph?.querySelectorAll('a')).toHaveLength(2);
        expect(link.textContent).toBe(url);
        expect(link.href).toBe(url);
        expect(paragraph?.querySelectorAll('a')[1]?.textContent).toBe(bareURL);
        expect(paragraph?.querySelectorAll('a')[1]?.href).toBe(bareURL);
        expect(link.target).toBe('_blank');
        expect(link.rel).toBe('noopener noreferrer');
        link.focus();
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        expect(document.activeElement).toBe(link);
        expect(paragraph?.querySelector('a')).toBe(link);
    });

    it('keeps rendered mention nodes connected across unrelated change detection', async () => {
        fixture.detectChanges();
        component.selectedConversation = groupConversation('mention-stability');
        component.messages = [{id: 'message-1', conversationId: 'mention-stability', senderId: 'alice', clientMessageId: 'client-1', sequence: 1, body: '@Alice hello', createdAt: '2026-01-01T00:00:00Z', mentions: [{userId: 'alice', start: 0, end: 6}]}];
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        await fixture.whenStable();
        const mention = fixture.nativeElement.querySelector('.message-mention') as HTMLElement;
        expect(mention.textContent).toBe('@Alice');
        const composer = fixture.nativeElement.querySelector('textarea') as HTMLTextAreaElement;
        component.socketReady = true;
        composer.value = 'draft';
        composer.dispatchEvent(new Event('input', {bubbles: true}));
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        await fixture.whenStable();
        expect(mention.isConnected).toBe(true);
        expect(fixture.nativeElement.querySelector('.message-mention')).toBe(mention);
    });

    it('routes a validated message intent only through the authorized Home conversation snapshot', () => {
        const intents = new Subject<PushClickIntent>();
        const {home, snapshot, history, send} = pushIntentHome(intents);
        home.conversations.next([snapshot]);
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';
        intents.next({kind: 'message', conversationID: snapshot.id, messageID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'});
        expect(home.selectedConversation?.id).toBe(snapshot.id);
        expect(history).toHaveBeenCalledWith(snapshot.id, undefined);
        expect(send).not.toHaveBeenCalled();
        home.ngOnDestroy();
    });

    it('refreshes selected history without replacing the conversation or draft', () => {
        const {home, snapshot, history} = pushIntentHome(new Subject<PushClickIntent>());
        home.selectedConversation = snapshot;
        home.draft = 'unsent draft';
        home.messages = [ownMessage(snapshot.id, 1)];

        home.refreshSelectedHistory();

        expect(history).toHaveBeenCalledWith(snapshot.id, undefined);
        expect(home.selectedConversation?.id).toBe(snapshot.id);
        expect(home.draft).toBe('unsent draft');
        expect(home.historyPullRefreshing).toBe(false);
        expect(home.historyPullError).toBe(false);
        home.ngOnDestroy();
    });

    it('keeps loaded history and exposes retry when a refresh fails', () => {
        const {home, snapshot, history} = pushIntentHome(new Subject<PushClickIntent>());
        const existing = ownMessage(snapshot.id, 1);
        history.mockReturnValue(throwError(() => new Error('offline')));
        home.selectedConversation = snapshot;
        home.messages = [existing];
        home.draft = 'unsent draft';

        home.refreshSelectedHistory();

        expect(home.messages).toEqual([existing]);
        expect(home.draft).toBe('unsent draft');
        expect(home.historyPullRefreshing).toBe(false);
        expect(home.historyPullError).toBe(true);
        home.ngOnDestroy();
    });

    it('shows a retry notice instead of an empty state when initial history loading fails', () => {
        fixture.detectChanges();
        const baseline = vi.spyOn(component.changes!, 'startFromHistory');
        const history = vi.spyOn(TestBed.inject(ConversationService), 'history')
            .mockReturnValueOnce(throwError(() => new Error('server error')))
            .mockReturnValueOnce(of({messages: [],changeWatermark:95000}));

        component.selectConversation(conversation('initial-history-failure'));
        fixture.detectChanges();

        const notice = fixture.nativeElement.querySelector('app-notice section[role="alert"]') as HTMLElement | null;
        expect(notice?.textContent).toContain('Could not load messages. Try again.');
        expect(notice?.querySelector('button')?.textContent).toContain('Retry');
        expect(fixture.nativeElement.querySelector('.empty-messages')).toBeNull();
        expect(baseline).not.toHaveBeenCalled();

        (notice?.querySelector('button') as HTMLButtonElement).click();
        fixture.detectChanges();

        expect(history).toHaveBeenCalledTimes(2);
        expect(baseline).toHaveBeenCalledWith(95000);
        expect(fixture.nativeElement.querySelector('app-notice section[role="alert"]')).toBeNull();
        expect(fixture.nativeElement.querySelector('.empty-messages p')?.textContent).toContain('No messages yet.');
    });

    it('keeps post-snapshot live messages without replaying historical changes from zero', () => {
        const pending = new Subject<MessageHistory>();
        vi.spyOn(TestBed.inject(ConversationService),'history').mockReturnValue(pending);
        const baseline = vi.spyOn(component.changes!, 'startFromHistory');
        const chat = conversation('watermark');
        component.selectConversation(chat);
        component.messages = [ownMessage(chat.id,1),ownMessage(chat.id,81)];
        pending.next({messages:[ownMessage(chat.id,80)],nextCursor:'80',changeWatermark:90000});
        pending.complete();
        expect(baseline).toHaveBeenCalledWith(90000);
        expect(component.messages.map(row=>row.sequence)).toEqual([80,81]);
        expect(component.historyCursor).toBe('80');
    });

    it('announces initial history loading until the first page succeeds', () => {
        const pendingHistory = new Subject<MessageHistory>();
        vi.spyOn(TestBed.inject(ConversationService), 'history').mockReturnValue(pendingHistory);
        fixture.detectChanges();

        component.selectConversation(conversation('initial-history-pending'));
        fixture.detectChanges();

        const loading = fixture.nativeElement.querySelector('.message-history .history-loading-state[role="status"]') as HTMLElement | null;
        expect(loading?.textContent).toContain('Loading messages…');
        expect(fixture.nativeElement.querySelector('.empty-messages')).toBeNull();

        pendingHistory.next({messages: []});
        pendingHistory.complete();
        fixture.detectChanges();

        expect(fixture.nativeElement.querySelector('.message-history .history-loading-state')).toBeNull();
        expect(fixture.nativeElement.querySelector('.empty-messages p')?.textContent).toContain('No messages yet.');
    });

    it('keeps the loaded conversation list and reports retry when refresh fails', fakeAsync(async () => {
        const snapshot = conversation('refresh-list');
        const service = {listHomeSnapshot: vi.fn().mockReturnValue(throwError(() => new Error('offline')))} as unknown as ConversationService;
        const home = createHomeComponent(service, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
            {send: vi.fn(), close: vi.fn()} as unknown as DataProviderService, {state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade);
        home.conversations.next([snapshot]);
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';
        home.refreshChats();
        expect(home.pullRefreshing).toBe(true);

        await tick(500);

        expect(home.conversations.getValue()).toEqual([snapshot]);
        expect(home.conversationsError).toBe(false);
        expect(home.pullRefreshing).toBe(false);
        expect(home.pullRefreshError).toBe(true);
        home.ngOnDestroy();
    }));

    it('loads cursor pages until a pushed message is found and highlights it', () => {
        const intents = new Subject<PushClickIntent>();
        const snapshot = {...conversation('22222222-2222-4222-8222-222222222222'), kind: 'direct' as const};
        const targetID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
        const firstPage = Array.from({length: 20}, (_, index) => ownMessage(snapshot.id, index + 21));
        const target = {...ownMessage(snapshot.id, 1), id: targetID};
        const history = vi.fn((conversationID: string, before?: string) => before === undefined
            ? of({messages: firstPage, nextCursor: 'older-page'})
            : of({messages: [target], nextCursor: undefined}));
        const service = {history, listHomeSnapshot: vi.fn().mockReturnValue(of({direct: [snapshot], groups: {items: [], nextCursor: null}}))} as unknown as ConversationService;
        const home = createHomeComponent(service, {profile: () => of({id: 'user'})} as unknown as AuthService,
            {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn(), close: vi.fn()} as unknown as DataProviderService,
            {state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade, undefined, undefined, undefined, undefined, {intents} as unknown as PushClickService);
        home.conversations.next([snapshot]);
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';

        intents.next({kind: 'message', conversationID: snapshot.id, messageID: targetID});

        expect(history.mock.calls).toEqual([[snapshot.id, undefined], [snapshot.id, 'older-page']]);
        expect(home.messages.map(message => message.id)).toContain(targetID);
        expect(home.highlightedMessageID).toBe(targetID);
        home.ngOnDestroy();
    });

    it('preserves push navigation beyond 100 pages', () => {
        const intents = new Subject<PushClickIntent>();
        const snapshot = conversation('22222222-2222-4222-8222-222222222222');
        const targetID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
        let page = 0;
        const history = vi.fn().mockImplementation(() => { page++; return of(page === 102 ? {messages: [{...ownMessage(snapshot.id, 1), id: targetID}]} : {messages: [], nextCursor: `cursor-${page}`}); });
        const home = createHomeComponent({history} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn(), close: vi.fn()} as unknown as DataProviderService, {state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade, undefined, undefined, undefined, undefined, {intents} as unknown as PushClickService);
        home.conversations.next([snapshot]);
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';
        intents.next({kind: 'message', conversationID: snapshot.id, messageID: targetID});
        expect(history).toHaveBeenCalledTimes(102);
        expect(home.highlightedMessageID).toBe(targetID);
        home.ngOnDestroy();
    });

    it('shows a safe unavailable notice when history is exhausted before a pushed message is found', () => {
        const intents = new Subject<PushClickIntent>();
        const snapshot = {...conversation('22222222-2222-4222-8222-222222222222'), kind: 'direct' as const};
        const targetID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
        const history = vi.fn().mockReturnValue(of({messages: [ownMessage(snapshot.id, 1)], nextCursor: undefined}));
        const service = {history, listHomeSnapshot: vi.fn().mockReturnValue(of({direct: [snapshot], groups: {items: [], nextCursor: null}}))} as unknown as ConversationService;
        const home = createHomeComponent(service, {profile: () => of({id: 'user'})} as unknown as AuthService,
            {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn(), close: vi.fn()} as unknown as DataProviderService,
            {state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade, undefined, undefined, undefined, undefined, {intents} as unknown as PushClickService);
        home.conversations.next([snapshot]);
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';

        intents.next({kind: 'message', conversationID: snapshot.id, messageID: targetID});

        expect(history).toHaveBeenCalledTimes(1);
        expect(home.pushCallNotice).toBe('This message is no longer available.');
        expect(home.highlightedMessageID).toBeUndefined();
        expect(home.pushCallNotice).not.toContain(targetID);
        home.ngOnDestroy();
    });

    it('stops push-history pagination when the service repeats a cursor', () => {
        const intents = new Subject<PushClickIntent>();
        const snapshot = {...conversation('22222222-2222-4222-8222-222222222222'), kind: 'direct' as const};
        const targetID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
        const history = vi.fn((_conversationID: string, before?: string) => before === undefined
            ? of({messages: [ownMessage(snapshot.id, 2)], nextCursor: 'same-cursor'})
            : of({messages: [ownMessage(snapshot.id, 1)], nextCursor: 'same-cursor'}));
        const service = {history, listHomeSnapshot: vi.fn().mockReturnValue(of({direct: [snapshot], groups: {items: [], nextCursor: null}}))} as unknown as ConversationService;
        const home = createHomeComponent(service, {profile: () => of({id: 'user'})} as unknown as AuthService,
            {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn(), close: vi.fn()} as unknown as DataProviderService,
            {state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade, undefined, undefined, undefined, undefined, {intents} as unknown as PushClickService);
        home.conversations.next([snapshot]);
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';

        intents.next({kind: 'message', conversationID: snapshot.id, messageID: targetID});

        expect(history).toHaveBeenCalledTimes(2);
        expect(home.pushCallNotice).toBe('This message is no longer available.');
        expect(home.pushCallNotice).not.toContain(targetID);
        home.ngOnDestroy();
    });

    it('stops push-history pagination and shows a safe notice when an older page fails', () => {
        const intents = new Subject<PushClickIntent>();
        const snapshot = {...conversation('22222222-2222-4222-8222-222222222222'), kind: 'direct' as const};
        const targetID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
        const history = vi.fn((_conversationID: string, before?: string) => before === undefined
            ? of({messages: [ownMessage(snapshot.id, 2)], nextCursor: 'older-page'})
            : throwError(() => new Error('history unavailable')));
        const service = {history, listHomeSnapshot: vi.fn().mockReturnValue(of({direct: [snapshot], groups: {items: [], nextCursor: null}}))} as unknown as ConversationService;
        const home = createHomeComponent(service, {profile: () => of({id: 'user'})} as unknown as AuthService,
            {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn(), close: vi.fn()} as unknown as DataProviderService,
            {state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade, undefined, undefined, undefined, undefined, {intents} as unknown as PushClickService);
        home.conversations.next([snapshot]);
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';

        intents.next({kind: 'message', conversationID: snapshot.id, messageID: targetID});

        expect(history.mock.calls).toEqual([[snapshot.id, undefined], [snapshot.id, 'older-page']]);
        expect(home.pushCallNotice).toBe('This message is no longer available.');
        expect(home.pushCallNotice).not.toContain(targetID);
        home.ngOnDestroy();
    });

    it('loads an absent group from the authorized group endpoint before selecting a push target', () => {
        const intents = new Subject<PushClickIntent>();
        const {home, history, getGroup} = pushIntentHome(intents);
        const group = groupConversation('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
        getGroup.mockReturnValue(of(group));
        home.conversations.next([]);
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';

        intents.next({kind: 'message', conversationID: group.id, messageID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'});

        expect(getGroup).toHaveBeenCalledWith(group.id);
        expect(home.selectedConversation?.id).toBe(group.id);
        expect(history).toHaveBeenCalledWith(group.id, undefined);
        home.ngOnDestroy();
    });

    it('routes an archived direct-message push into Archived without restoring it', () => {
        const intents = new Subject<PushClickIntent>();
        const snapshot = {...conversation('22222222-2222-4222-8222-222222222222'), kind: 'direct' as const};
        const history = vi.fn().mockReturnValue(of({messages: [{...ownMessage(snapshot.id, 1), id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'}]}));
        const listDirect = vi.fn().mockReturnValue(of([snapshot]));
        const getGroup = vi.fn().mockReturnValue(throwError(() => new GroupProjectionNotFoundError()));
        const listHomeSnapshot = vi.fn((archived: boolean) => of({direct: archived ? [snapshot] : [], groups: {items: [], nextCursor: null}}));
        const conversationService = {history, listDirect, getGroup, listHomeSnapshot} as unknown as ConversationService;
        const home = createHomeComponent(conversationService, {profile: () => of({id: 'user'})} as unknown as AuthService,
            {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn(), close: vi.fn()} as unknown as DataProviderService,
            {state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade, undefined, undefined, undefined, undefined, {intents} as unknown as PushClickService);
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';

        intents.next({kind: 'message', conversationID: snapshot.id, messageID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'});

        expect(getGroup).toHaveBeenCalledWith(snapshot.id);
        expect(listDirect).toHaveBeenCalledWith(true);
        expect(home.archiveMode).toBe('archived');
        expect(home.selectedConversation?.id).toBe(snapshot.id);
        expect(listHomeSnapshot).toHaveBeenCalledWith(true);
        expect(history).toHaveBeenCalledWith(snapshot.id, undefined);
        home.ngOnDestroy();
    });

    it('keeps an absent archived direct push unavailable without changing archive mode', () => {
        const intents = new Subject<PushClickIntent>();
        const getGroup = vi.fn().mockReturnValue(throwError(() => new GroupProjectionNotFoundError()));
        const listDirect = vi.fn().mockReturnValue(of([]));
        const conversationService = {getGroup, listDirect, history: vi.fn(), listHomeSnapshot: vi.fn().mockReturnValue(of({direct: [], groups: {items: [], nextCursor: null}}))} as unknown as ConversationService;
        const home = createHomeComponent(conversationService, {profile: () => of({id: 'user'})} as unknown as AuthService,
            {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn(), close: vi.fn()} as unknown as DataProviderService,
            {state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade, undefined, undefined, undefined, undefined, {intents} as unknown as PushClickService);
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';

        intents.next({kind: 'message', conversationID: '22222222-2222-4222-8222-222222222222', messageID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'});

        expect(listDirect).toHaveBeenCalledWith(true);
        expect(home.archiveMode).toBe('active');
        expect(home.selectedConversation).toBeUndefined();
        expect(home.pushCallNotice).toBe('This notification is no longer available.');
        home.ngOnDestroy();
    });

    it('keeps an archived direct push safely unavailable when the archive lookup fails', () => {
        const intents = new Subject<PushClickIntent>();
        const getGroup = vi.fn().mockReturnValue(throwError(() => new GroupProjectionNotFoundError()));
        const listDirect = vi.fn().mockReturnValue(throwError(() => new Error('archive lookup failed')));
        const conversationService = {getGroup, listDirect, history: vi.fn(), listHomeSnapshot: vi.fn().mockReturnValue(of({direct: [], groups: {items: [], nextCursor: null}}))} as unknown as ConversationService;
        const home = createHomeComponent(conversationService, {profile: () => of({id: 'user'})} as unknown as AuthService,
            {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn(), close: vi.fn()} as unknown as DataProviderService,
            {state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade, undefined, undefined, undefined, undefined, {intents} as unknown as PushClickService);
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';

        intents.next({kind: 'message', conversationID: '22222222-2222-4222-8222-222222222222', messageID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'});

        expect(listDirect).toHaveBeenCalledWith(true);
        expect(home.archiveMode).toBe('active');
        expect(home.selectedConversation).toBeUndefined();
        expect(home.pushCallNotice).toBe('This notification is no longer available.');
        home.ngOnDestroy();
    });

    it('releases pending profile, policy and paginated history on every Home teardown', () => {
        for (let cycle = 0; cycle < 3; cycle++) {
            const profile = new Subject<Profile>();
            const policy = new Subject<{giphy_enabled: boolean}>();
            const page = new Subject<{messages: Message[]; nextCursor: string}>();
            const history = vi.fn().mockReturnValueOnce(page).mockReturnValue(EMPTY);
            const intents = new Subject<PushClickIntent>();
            const current = conversation('current');
            const notifications = {setUserID: vi.fn(), setAlertMode: vi.fn()};
            const home = createHomeComponent({history, list: () => of([current])} as unknown as ConversationService,
                {profile: () => profile, mediaPolicy: () => policy} as unknown as AuthService,
                {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
                {getObservable: () => EMPTY, connectionStateChanges: EMPTY, close: vi.fn()} as unknown as DataProviderService,
                {state$: EMPTY, state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade,
                notifications as unknown as HomeNotificationService, undefined, undefined, undefined, {intents} as unknown as PushClickService);
            localStorage.removeItem('zwei_selected_conversation');
            home.ngOnInit();
            intents.next({kind: 'message', conversationID: current.id, messageID: 'older'});
            expect([profile.observed, policy.observed, page.observed]).toEqual([true, true, true]);
            home.ngOnDestroy();
            profile.next({id: 'late'} as Profile);
            policy.next({giphy_enabled: true});
            page.next({messages: [], nextCursor: 'next'});
            expect(notifications.setAlertMode).not.toHaveBeenCalled();
            expect(history).toHaveBeenCalledOnce();
            expect([profile.observed, policy.observed, page.observed, intents.observed]).toEqual([false, false, false, false]);
        }
    });

    it.each(['format', 'type', 'compose'])('keeps the original thread when a draft-only %s supersedes a push lookup', edit => {
        const intents = new Subject<PushClickIntent>();
        const {home, snapshot, getGroup} = pushIntentHome(intents);
        const group = new Subject<GroupConversation>();
        getGroup.mockReturnValue(group);
        home.conversations.next([snapshot]);
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';
        home.selectConversation(snapshot);
        home.socketReady = true;
        home.draft = 'keep this';
        home.onDraftChange();
        intents.next({kind: 'message', conversationID: 'late', messageID: 'target'});
        expect(group.observed).toBe(true);
        if (edit === 'format') {
            const input = document.createElement('textarea');
            input.value = home.draft;
            input.select();
            home.applyFormat('bold', input);
        } else if (edit === 'type') {
            home.draft += '!';
            home.onDraftChange();
        } else home.onDraftCompositionStart();
        group.next(groupConversation('late'));
        expect(home.selectedConversation?.id).toBe(snapshot.id);
        expect(home.draft).toBe(edit === 'format' ? '**keep this**' : edit === 'type' ? 'keep this!' : 'keep this');
        home.ngOnDestroy();
    });

    it.each(['group', 'direct'])('keeps manual selection and draft after a delayed %s push lookup', kind => {
        const intents = new Subject<PushClickIntent>();
        const group = new Subject<GroupConversation>();
        const direct = new Subject<Conversation[]>();
        const current = conversation('current');
        const service = {getGroup: () => group, listDirect: () => direct, list: () => of([current])} as unknown as ConversationService;
        const home = createHomeComponent(service, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
            {send: vi.fn(), close: vi.fn()} as unknown as DataProviderService,
            {state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade, undefined, undefined, undefined, undefined, {intents} as unknown as PushClickService);
        home.conversations.next([current]);
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';
        intents.next({kind: 'message', conversationID: 'late', messageID: 'target'});
        if (kind === 'direct') group.error(new GroupProjectionNotFoundError());
        expect(kind === 'direct' ? direct.observed : group.observed).toBe(true);
        home.selectConversation(current);
        home.draft = 'keep this';
        if (kind === 'direct') direct.next([conversation('late')]);
        else group.next(groupConversation('late'));
        expect(home.archiveMode).toBe('active');
        expect(home.selectedConversation?.id).toBe(current.id);
        expect(home.draft).toBe('keep this');
        home.ngOnDestroy();
    });

    it('ignores a late archived-direct fallback after a newer push intent', () => {
        const intents = new Subject<PushClickIntent>();
        const fallback = new Subject<Conversation[]>();
        const archived = {...conversation('22222222-2222-4222-8222-222222222222'), kind: 'direct' as const};
        const current = {...conversation('33333333-3333-4333-8333-333333333333'), kind: 'direct' as const};
        const group = groupConversation('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
        const getGroup = vi.fn().mockReturnValue(throwError(() => new GroupProjectionNotFoundError()));
        const listDirect = vi.fn().mockReturnValue(fallback);
        const history = vi.fn().mockReturnValue(of({messages: [{...ownMessage(current.id, 1), id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'}]}));
        const conversationService = {getGroup, listDirect, history, listHomeSnapshot: vi.fn().mockReturnValue(of({direct: [current], groups: {items: [group], nextCursor: null}}))} as unknown as ConversationService;
        const home = createHomeComponent(conversationService, {profile: () => of({id: 'user'})} as unknown as AuthService,
            {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn(), close: vi.fn()} as unknown as DataProviderService,
            {state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade, undefined, undefined, undefined, undefined, {intents} as unknown as PushClickService);
        home.conversations.next([current, group]);
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';

        intents.next({kind: 'message', conversationID: archived.id, messageID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'});
        expect(listDirect).toHaveBeenCalledWith(true);
        intents.next({kind: 'message', conversationID: current.id, messageID: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'});
        expect(home.selectedConversation?.id).toBe(current.id);

        fallback.next([archived]);

        expect(home.archiveMode).toBe('active');
        expect(home.selectedConversation?.id).toBe(current.id);
        expect(history).toHaveBeenCalledWith(current.id, undefined);
        expect(home.pushCallNotice).toBe('');
        home.ngOnDestroy();
    });

    it('expires only the latest pending call notification and cancels expiry on teardown', fakeAsync(async () => {
        const intents = new Subject<PushClickIntent>();
        const {home, snapshot} = pushIntentHome(intents);
        const click = () => intents.next({kind: 'direct-call', callID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', conversationID: snapshot.id});
        click();
        await tick(15_000);
        click();
        await tick(15_000);
        expect(home.pushCallNotice).toBe('');
        await tick(15_000);
        expect(home.pushCallNotice).toContain('expired');
        home.pushCallNotice = '';
        click();
        home.ngOnDestroy();
        await tick(30_000);
        expect(home.pushCallNotice).toBe('');
    }));

    it('recovers a direct call from the correlated ringing projection without auto-answer', () => {
        const intents = new Subject<PushClickIntent>();
        const {home, snapshot, send, showRecoveredRinging} = pushIntentHome(intents);
        home.profile = {id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'} as Profile;
        home.conversations.next([snapshot]);
        home.socketReady = true;
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';
        intents.next({kind: 'direct-call', callID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', conversationID: snapshot.id});
        const request = send.mock.calls.find(([event]) => event.type === 'call.recover')?.[0];
        expect(request?.type).toBe('call.recover');
        expect(send.mock.calls.some(([event]) => event.type === 'call.accept')).toBe(false);
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.recovered', request_id: request.request_id, payload: {status: 'ringing', call: {call_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', conversation_id: snapshot.id, caller_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', status: 'ringing', expires_at: '2099-01-01T00:00:00Z'}}});
        expect(showRecoveredRinging).toHaveBeenCalledWith('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', snapshot.id, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', false);
        expect(send.mock.calls.some(([event]) => event.type === 'call.accept')).toBe(false);
        home.ngOnDestroy();
    });

    it('ignores a late direct-call recovery after a newer push intent and continues the new group intent', () => {
        const intents = new Subject<PushClickIntent>();
        const group = groupConversation('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
        const {home, snapshot, send, showRecoveredRinging} = pushIntentHome(intents);
        home.profile = {id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'} as Profile;
        home.conversations.next([snapshot, group]);
        home.socketReady = true;
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';

        intents.next({kind: 'direct-call', callID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', conversationID: snapshot.id});
        const oldRecovery = send.mock.calls.map(([event]) => event).find(event => event.type === 'call.recover');
        expect(oldRecovery?.type).toBe('call.recover');

        intents.next({kind: 'group-call', conversationID: group.id});
        const discover = send.mock.calls.map(([event]) => event).find(event => event.type === 'group.call.discover');
        expect(discover?.type).toBe('group.call.discover');
        const noticeBeforeLateReply = home.pushCallNotice;
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.recovered', request_id: oldRecovery.request_id, payload: {status: 'ringing', call: {call_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', conversation_id: snapshot.id, caller_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', status: 'ringing', expires_at: '2099-01-01T00:00:00Z'}}});

        expect(home.pushCallNotice).toBe(noticeBeforeLateReply);
        expect(showRecoveredRinging).not.toHaveBeenCalled();
        expect(home.selectedConversation?.id).toBe(group.id);
        expect(discover?.type).toBe('group.call.discover');

        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.call.discovered', request_id: discover.request_id, payload: {conversation_id: group.id, room: {room_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', conversation_id: group.id, membership_revision: 1, generation: 2, state_revision: 3, status: 'ringing', expires_at: '2099-01-01T00:00:00Z', participants: []}}});
        expect(send.mock.calls.map(([event]) => event.type).filter(type => type === 'call.recover' || type === 'group.call.discover' || type === 'group.call.sync')).toEqual(['call.recover', 'group.call.discover']);
        expect(home.pushCallNotice).toBe('A group call is available. Join from the selected conversation if you choose.');
        expect(send.mock.calls.some(([event]) => event.type === 'group.call.join' || event.type === 'group.call.accept')).toBe(false);
        home.ngOnDestroy();
    });

    it('ignores a late group discovery after a newer direct-call push intent', () => {
        const intents = new Subject<PushClickIntent>();
        const group = groupConversation('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
        const {home, snapshot, send, showRecoveredRinging} = pushIntentHome(intents);
        home.profile = {id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'} as Profile;
        home.conversations.next([snapshot, group]);
        home.socketReady = true;
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';

        intents.next({kind: 'group-call', conversationID: group.id});
        const oldDiscover = send.mock.calls.map(([event]) => event).find(event => event.type === 'group.call.discover');
        expect(oldDiscover?.type).toBe('group.call.discover');
        intents.next({kind: 'direct-call', callID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', conversationID: snapshot.id});
        const recover = send.mock.calls.map(([event]) => event).find(event => event.type === 'call.recover');
        expect(recover?.type).toBe('call.recover');

        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.call.discovered', request_id: oldDiscover.request_id, payload: {conversation_id: group.id, room: {room_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', conversation_id: group.id, membership_revision: 1, generation: 2, state_revision: 3, status: 'ringing', expires_at: '2099-01-01T00:00:00Z', participants: []}}});

        expect(send.mock.calls.map(([event]) => event.type)).not.toContain('group.call.sync');
        expect(home.pushCallNotice).toBe('');
        expect(home.selectedConversation?.id).toBe(snapshot.id);
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'call.recovered', request_id: recover.request_id, payload: {status: 'ringing', call: {call_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', conversation_id: snapshot.id, caller_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', status: 'ringing', expires_at: '2099-01-01T00:00:00Z'}}});
        expect(showRecoveredRinging).toHaveBeenCalledOnce();
        home.ngOnDestroy();
    });

    it('retains call-click recovery until the socket is ready, then sends it once', () => {
        const intents = new Subject<PushClickIntent>();
        const {home, snapshot, send} = pushIntentHome(intents);
        home.conversations.next([snapshot]);
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';
        intents.next({kind: 'direct-call', callID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', conversationID: snapshot.id});
        expect(send).not.toHaveBeenCalled();
        expect(home.selectedConversation?.id).toBe(snapshot.id);
        home.socketReady = true;
        (home as unknown as {applyPushIntentIfReady: () => void}).applyPushIntentIfReady();
        (home as unknown as {applyPushIntentIfReady: () => void}).applyPushIntentIfReady();
        expect(send.mock.calls.filter(([event]) => event.type === 'call.recover')).toHaveLength(1);
        home.ngOnDestroy();
    });

    it('retains group-call discovery until the socket is ready without joining', () => {
        const intents = new Subject<PushClickIntent>();
        const {home, send} = pushIntentHome(intents);
        const group = groupConversation('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
        home.conversations.next([group]);
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';
        intents.next({kind: 'group-call', conversationID: group.id});
        expect(send).not.toHaveBeenCalled();
        home.socketReady = true;
        (home as unknown as {applyPushIntentIfReady: () => void}).applyPushIntentIfReady();
        (home as unknown as {applyPushIntentIfReady: () => void}).applyPushIntentIfReady();
        expect(send.mock.calls.filter(([event]) => event.type === 'group.call.discover')).toHaveLength(1);
        expect(send.mock.calls.some(([event]) => event.type === 'group.call.join' || event.type === 'group.call.accept')).toBe(false);
        home.ngOnDestroy();
    });

    it('discovers a live group-call click without joining or answering', () => {
        const intents = new Subject<PushClickIntent>();
        const group = groupConversation('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
        const {home, send} = pushIntentHome(intents);
        home.profile = {id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'} as Profile;
        home.conversations.next([group]);
        home.socketReady = true;
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';
        intents.next({kind: 'group-call', conversationID: group.id});
        const discover = send.mock.calls.map(([event]) => event).find(event => event.type === 'group.call.discover');
        expect(discover?.type).toBe('group.call.discover');
        expect(send.mock.calls.some(([event]) => event.type === 'group.call.join' || event.type === 'group.call.accept')).toBe(false);
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.call.discovered', request_id: discover.request_id, payload: {conversation_id: group.id, room: {room_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', conversation_id: group.id, membership_revision: 1, generation: 2, state_revision: 3, status: 'ringing', expires_at: '2099-01-01T00:00:00Z', participants: [{user_id: 'private-user', device_id: 'private-device'}]}}});
        expect(send.mock.calls.map(([event]) => event.type).filter(type => type.startsWith('group.call.'))).toEqual(['group.call.discover']);
        expect(home.pushCallNotice).toBe('A group call is available. Join from the selected conversation if you choose.');
        expect(send.mock.calls.some(([event]) => event.type === 'group.call.join')).toBe(false);
        home.ngOnDestroy();
    });

    it.each(['active', 'ended'] as const)('handles a discovered %s group room without syncing', status => {
        const intents = new Subject<PushClickIntent>();
        const group = groupConversation('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
        const {home, send} = pushIntentHome(intents);
        home.conversations.next([group]);
        home.socketReady = true;
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';
        intents.next({kind: 'group-call', conversationID: group.id});
        const discover = send.mock.calls.map(([event]) => event).find(event => event.type === 'group.call.discover');
        expect(discover?.type).toBe('group.call.discover');
        if (!discover || discover.type !== 'group.call.discover') throw new Error('Expected group call discovery');
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.call.discovered', request_id: discover.request_id, payload: {conversation_id: group.id, room: {room_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', conversation_id: group.id, membership_revision: 1, generation: 2, state_revision: 3, status, expires_at: '2099-01-01T00:00:00Z', participants: []}}});
        expect(home.pushCallNotice).toBe(status === 'ended' ? 'This group call is no longer available.' : 'A group call is available. Join from the selected conversation if you choose.');
        expect(send.mock.calls.map(([event]) => event.type).filter(type => type.startsWith('group.call.'))).toEqual(['group.call.discover']);
        expect(send.mock.calls.some(([event]) => event.type === 'group.call.join' || event.type === 'group.call.accept')).toBe(false);
        home.ngOnDestroy();
    });

    it.each([
        {description: 'no room', room: null, responseConversationID: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'},
        {description: 'wrong response conversation', roomConversationID: 'other-group', responseConversationID: 'other-group'},
        {description: 'wrong room conversation', roomConversationID: 'other-group', responseConversationID: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'},
    ])('shows unavailable for group-call discovery with $description', ({room, roomConversationID, responseConversationID}) => {
        const intents = new Subject<PushClickIntent>();
        const group = groupConversation('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
        const {home, send} = pushIntentHome(intents);
        home.conversations.next([group]);
        home.socketReady = true;
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';
        intents.next({kind: 'group-call', conversationID: group.id});
        const discover = send.mock.calls.map(([event]) => event).find(event => event.type === 'group.call.discover');
        expect(discover?.type).toBe('group.call.discover');
        if (!discover || discover.type !== 'group.call.discover') throw new Error('Expected group call discovery');
        const discoveredRoom = room === null ? null : {
            room_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', conversation_id: roomConversationID ?? group.id,
            membership_revision: 1, generation: 2, state_revision: 3, status: 'active' as const,
            expires_at: '2099-01-01T00:00:00Z', participants: [],
        };
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.call.discovered', request_id: discover.request_id, payload: {conversation_id: responseConversationID, room: discoveredRoom}});
        expect(home.pushCallNotice).toBe('This group call is no longer available.');
        expect(send.mock.calls.map(([event]) => event.type).filter(type => type.startsWith('group.call.'))).toEqual(['group.call.discover']);
        expect(send.mock.calls.some(([event]) => event.type === 'group.call.join' || event.type === 'group.call.accept')).toBe(false);
        home.ngOnDestroy();
    });

    it('forwards the aggregate conversation unread count to the PWA facade', () => {
        const pwa = TestBed.inject(PwaService);
        const setUnreadCount = vi.spyOn(pwa, 'setUnreadCount');
        component.conversations.next([conversation('one'), {...conversation('two'), unreadCount: 4}, {...groupConversation('three'), unreadCount: 2}]);
        expect(setUnreadCount).toHaveBeenLastCalledWith(6);
        component.ngOnDestroy();
    });

    it('keeps GIPHY disabled when the media-policy request fails', () => {
        const auth = TestBed.inject(AuthService) as unknown as {mediaPolicy: () => Observable<never>};
        auth.mediaPolicy = () => throwError(() => new Error('policy unavailable'));
        fixture.detectChanges();
        component.profile = {id: 'test-user', auto_load_approved_media: true} as Profile;
        component.selectedConversation = conversation('policy-failure'); component.socketReady = true;
        component.messages = [{
            id: 'giphy-policy-failure', conversationId: 'policy-failure', senderId: 'peer', clientMessageId: 'client', sequence: 1,
            body: 'https://media1.giphy.com/media/cZ7rmKfFYOvYI/200.gif', createdAt: '2026-01-01T00:00:00Z',
        }];
        expect(component.giphyEnabled).toBe(false);
        expect(component.shouldAutoLoadGiphy(component.messages[0])).toBe(false);
        const search = vi.spyOn(TestBed.inject(GiphySearchService), 'search');
        const send = vi.spyOn(fixture.debugElement.injector.get(DataProviderService), 'send');
        component.toggleGiphyPicker(); component.giphyQuery = 'cats'; component.searchGiphy(); component.sendSelectedGiphy();
        expect(component.giphyPickerOpen).toBe(false);
        expect(search).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        component.ngOnDestroy();
    });

    it('clears an in-flight GIPHY search when admin policy disables media and prevents staged sends', () => {
        const policy = new Subject<{giphy_enabled: boolean}>();
        const auth = TestBed.inject(AuthService) as unknown as {mediaPolicy: () => Observable<{giphy_enabled: boolean}>};
        auth.mediaPolicy = () => policy;
        fixture.detectChanges();
        policy.next({giphy_enabled: true});
        component.selectedConversation = conversation('policy-toggle'); component.socketReady = true; component.toggleGiphyPicker();
        const pending = new Subject<GiphySearchPage>();
        const search = fixture.debugElement.injector.get(GiphySearchService);
        vi.spyOn(search, 'search').mockReturnValue(pending);
        const send = vi.spyOn(fixture.debugElement.injector.get(DataProviderService), 'send').mockReturnValue(true);
        component.giphyQuery = 'cats'; component.searchGiphy();
        expect(component.giphySearchState).toBe('loading');
        policy.next({giphy_enabled: false});
        pending.next(giphyPage([{id:'stale', title:'Stale', url:'https://media1.giphy.com/media/stale123/200.gif'}]));
        component.selectGiphy({id:'stale', title:'Stale', url:'https://media1.giphy.com/media/stale123/200.gif'});
        component.sendSelectedGiphy();
        expect(component.giphyPickerOpen).toBe(false); expect(component.giphyResults).toEqual([]);
        expect(component.selectedGiphy).toBeUndefined();
        expect(send.mock.calls.some(([event]) => event.type === 'message.send')).toBe(false);
        component.ngOnDestroy();
    });

    it('places the unread boundary on a visible incoming message and waits for missing history', () => {
        const incoming = {...ownMessage('a', 3), senderId: 'peer'};
        const sticker = {...incoming, id: 'hidden', sequence: 1, contentType: 'sticker' as const};
        const history = [incoming, ownMessage('a', 2), sticker];
        expect(unreadBoundary(history, 2, 'user-me')).toBe(incoming.id);
        expect(unreadBoundary(history, 3, 'user-me')).toBeUndefined();
        expect(unreadBoundary(history, 0, 'user-me')).toBeUndefined();
    });

    it('leaves shifted and composing Enter to the editor', () => {
        const send = vi.spyOn(component, 'sendMessage');
        for (const options of [{shiftKey: true}, {isComposing: true}]) {
            const event = new KeyboardEvent('keydown', {key: 'Enter', cancelable: true, ...options});
            component.onComposerEnter(event);
            expect(event.defaultPrevented).toBe(false);
        }
        expect(send).not.toHaveBeenCalled();
    });

    it('offers only other members in the selected chat and creates an ID-backed keyboard mention', () => {
        component.profile = {id: 'user-1'} as Profile;
        component.selectedConversation = {...groupConversation('group-mention'), members: [
            {...groupMember('user-1', 1), displayName: 'Sender'},
            {...groupMember('alice-id', 1), displayName: 'Alice'},
            {...groupMember('alicia-id', 1), displayName: 'Alicia'},
            {...groupMember('bob-id', 1), displayName: 'Bob'},
        ]};
        component.draft = '@Ali';
        component.onDraftChange();
        expect(component.mentionSuggestions.map(member => member.userId)).toEqual(['alice-id', 'alicia-id']);
        component.handleMentionKeydown(new KeyboardEvent('keydown', {key: 'ArrowDown'}));
        component.onComposerEnter(new KeyboardEvent('keydown', {key: 'Enter'}));
        expect(component.draft).toBe('@Alicia ');
        expect(component.messageSegments({id: 'm', conversationId: 'group-mention', senderId: 'user-1', clientMessageId: 'c', sequence: 1, body: component.draft, createdAt: '', mentions: [{userId: 'alicia-id', start: 0, end: 7}]})).toEqual([
            {text: '@Alicia', mentioned: true}, {text: ' ', mentioned: false},
        ]);
        component.ngOnDestroy();
    });

    it('sends selected mention identity and UTF-16 offsets with the correlated message request', () => {
        const send = vi.fn().mockName('send').mockReturnValue(true);
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn().mockName('markForCheck')} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        historyComponent.selectedConversation = {...groupConversation('mention-group'), members: [groupMember('user-1', 1), {...groupMember('alice-id', 1), displayName: 'Alice'}]};
        historyComponent.profile = {id: 'user-1'} as Profile;
        historyComponent.socketReady = true;
        historyComponent.draft = '😀 @Ali';
        historyComponent.onDraftChange();
        historyComponent.selectMention();
        historyComponent.sendMessage();

        const request = vi.mocked(send).mock.calls.map(([event]) => event).find(event => event.type === 'message.send');
        expect(request?.type).toBe('message.send');
        if (request?.type !== 'message.send') throw new Error('Expected a message send command');
        expect(request.payload.body).toBe('😀 @Alice');
        expect(request.payload.mentions).toEqual([{user_id: 'alice-id', start: 3, end: 9}]);
        expect(historyComponent.messages[0].mentions).toEqual([{userId: 'alice-id', start: 3, end: 9}]);
        historyComponent.ngOnDestroy();
    });

    it('retains the selected mention when additional text is typed after it', () => {
        const send = vi.fn().mockReturnValue(true);
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('Bob');
        home.profile = {id: 'user-1'} as Profile;
        home.socketReady = true;
        const textarea = document.createElement('textarea');
        Object.assign(home as unknown as {messageDraft: {nativeElement: HTMLTextAreaElement}}, {messageDraft: {nativeElement: textarea}});
        home.draft = '@Bo';
        textarea.value = home.draft;
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        home.onDraftChange(undefined, textarea);
        home.selectMention();
        textarea.value = home.draft;
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);

        const beforeInput = new InputEvent('beforeinput', {inputType: 'insertText'});
        Object.defineProperty(beforeInput, 'target', {value: textarea});
        home.onDraftBeforeInput(beforeInput);
        textarea.value += 'hello';
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        const input = new InputEvent('input', {inputType: 'insertText'});
        Object.defineProperty(input, 'target', {value: textarea});
        home.onDraftInput(input);

        expect(home.messageSegments({id: 'm', conversationId: 'Bob', senderId: 'user-1', clientMessageId: 'c', sequence: 1, body: home.draft, createdAt: '', mentions: [{userId: 'user-Bob', start: 0, end: 4}]})).toEqual([
            {text: '@Bob', mentioned: true}, {text: ' hello', mentioned: false},
        ]);
        home.sendMessage();
        const request = send.mock.calls.map(([event]) => event).find(event => event.type === 'message.send');
        expect(request?.type === 'message.send' ? request.payload.mentions : undefined).toEqual([{user_id: 'user-Bob', start: 0, end: 4}]);
        home.ngOnDestroy();
    });

    it('sends selected formatting with its marker and retains it for uncertain retries', fakeAsync(async () => {
        const send = vi.fn().mockReturnValue(true);
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.profile = {id: 'user-1'} as Profile;
        home.socketReady = true;
        home.draft = 'literal *x* hello';
        home.onDraftChange();
        const input = document.createElement('textarea');
        input.value = home.draft;
        input.setSelectionRange(12, 17);
        home.applyFormat('bold', input);
        home.sendMessage();
        const sent = send.mock.calls.map(([event]) => event).find(event => event.type === 'message.formatted.send');
        expect(sent?.payload.body).toBe('literal \\*x\\* **hello**');
        expect(sent?.payload.body_format).toBe('basic_v1');
        expect(home.messages[0].bodyFormat).toBe('basic_v1');
        await tick(11_000);
        const retried = send.mock.calls.map(([event]) => event).filter(event => event.type === 'message.formatted.send');
        expect(retried).toHaveLength(2);
        expect(retried[1].payload.client_message_id).toBe(retried[0].payload.client_message_id);
        expect(retried[1].payload.body_format).toBe('basic_v1');
        expect(retried[1].request_id).not.toBe(retried[0].request_id);
        home.ngOnDestroy();
    }));

    it('reports multiline style rejection and rejects backtick edits without changing code', () => {
        const send = vi.fn().mockReturnValue(true);
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.socketReady = true;
        home.draft = 'one\ntwo';
        home.onDraftChange();
        const input = document.createElement('textarea');
        input.value = home.draft;
        input.setSelectionRange(0, input.value.length);
        home.applyFormat('bold', input);
        expect(home.sendStatus).toContain('cannot span multiple lines');
        expect(home.draft).toBe('one\ntwo');
        input.setSelectionRange(0, input.value.length);
        home.applyFormat('code', input);
        expect(home.draft).toBe('```one\ntwo```');
        home.draft = '```one\n`two```';
        home.onDraftChange();
        expect(home.draft).toBe('```one\ntwo```');
        expect(home.sendStatus).toContain('backticks cannot be edited');
        home.ngOnDestroy();
    });

    it('rejects newline paste in formatted inline text and sends the unchanged format', () => {
        const send = vi.fn().mockReturnValue(true);
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.socketReady = true;
        home.profile = {id: 'user-1'} as Profile;
        home.draft = 'inline';
        home.onDraftChange();
        const input = document.createElement('textarea');
        input.value = home.draft;
        input.select();
        home.applyFormat('bold', input);
        home.draft = '**in\nline**';
        home.onDraftChange();
        expect(home.draft).toBe('**inline**');
        expect(home.sendStatus).toContain('line breaks');
        home.sendMessage();
        const sent = send.mock.calls.map(([event]) => event).find(event => event.type === 'message.formatted.send');
        expect(sent?.payload.body).toBe('**inline**');
        expect(home.messages[0].bodyFormat).toBe('basic_v1');
        home.ngOnDestroy();
    });

    it('uses the pre-input selection for a whole-span paste sharing a delimiter prefix', () => {
        fixture.detectChanges();
        component.selectedConversation = groupConversation('selected');
        component.socketReady = true;
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        const input = fixture.nativeElement.querySelector('textarea[name="message"]') as HTMLTextAreaElement;
        component.draft = 'ab';
        component.onDraftChange();
        input.value = 'ab';
        input.select();
        component.applyFormat('italic', input);
        expect(component.draft).toBe('*ab*');
        input.setSelectionRange(0, input.value.length);
        input.dispatchEvent(new InputEvent('beforeinput', {bubbles: true, inputType: 'insertFromPaste', data: '*abc\nx'}));
        input.value = '*abc\nx';
        input.setSelectionRange(input.value.length, input.value.length);
        input.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertFromPaste', data: '*abc\nx'}));
        expect(component.draft).toBe('\\*abc\nx');
        expect(component.messageDisplaySegments({id: 'm', conversationId: 'selected', senderId: 's', clientMessageId: 'c', sequence: 1, body: component.draft, bodyFormat: 'basic_v1', createdAt: ''}).map(part => part.text).join('')).toBe('*abc\nx');
    });

    it('falls back safely when a before-input selection is stale or an undo provides no usable range', () => {
        fixture.detectChanges();
        component.selectedConversation = groupConversation('selected');
        component.socketReady = true;
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        const input = fixture.nativeElement.querySelector('textarea[name="message"]') as HTMLTextAreaElement;
        component.draft = 'ab';
        component.onDraftChange();
        input.value = 'ab';
        input.select();
        component.applyFormat('italic', input);
        input.setSelectionRange(0, input.value.length);
        input.dispatchEvent(new InputEvent('beforeinput', {bubbles: true, inputType: 'insertFromPaste', data: '*abc\nx'}));
        input.dispatchEvent(new InputEvent('beforeinput', {bubbles: true, inputType: 'historyUndo'}));
        input.value = '*abc\nx';
        input.setSelectionRange(input.value.length, input.value.length);
        input.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'historyUndo'}));
        expect(component.draft).toBe('*ab*');
        expect(input.value).toBe('*ab*');
    });

    it('does not reuse a selection from a cancelled before-input event', () => {
        fixture.detectChanges();
        component.selectedConversation = groupConversation('selected');
        component.socketReady = true;
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        const input = fixture.nativeElement.querySelector('textarea[name="message"]') as HTMLTextAreaElement;
        component.draft = 'ab';
        component.onDraftChange();
        input.value = 'ab';
        input.select();
        component.applyFormat('italic', input);
        input.setSelectionRange(0, input.value.length);
        input.addEventListener('beforeinput', event => event.preventDefault(), {once: true});
        input.dispatchEvent(new InputEvent('beforeinput', {bubbles: true, cancelable: true, inputType: 'insertFromPaste'}));
        input.value = '*abc\nx';
        input.setSelectionRange(input.value.length, input.value.length);
        input.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertFromPaste'}));
        expect(component.draft).toBe('*ab*');
        expect(input.value).toBe('*ab*');
    });

    it('reconciles IME commits conservatively and does not send while composition is pending', async () => {
        fixture.detectChanges();
        component.selectedConversation = groupConversation('selected');
        component.socketReady = true;
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        const input = fixture.nativeElement.querySelector('textarea[name="message"]') as HTMLTextAreaElement;
        component.draft = 'ab';
        component.onDraftChange();
        input.value = 'ab';
        input.select();
        component.applyFormat('italic', input);
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        await fixture.whenStable();
        input.dispatchEvent(new CompositionEvent('compositionstart', {bubbles: true}));
        input.value = '*a\nb*';
        input.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertCompositionText', isComposing: true}));
        component.sendMessage();
        expect(component.sendStatus).toContain('Finish composing');
        input.dispatchEvent(new CompositionEvent('compositionend', {bubbles: true}));
        await Promise.resolve();
        expect(component.draft).toBe('*ab*');
        expect(input.value).toBe('*ab*');
        expect(component.sendStatus).toContain('line breaks');

        input.dispatchEvent(new CompositionEvent('compositionstart', {bubbles: true}));
        input.value = '*a漢b*';
        input.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertCompositionText', isComposing: true}));
        input.dispatchEvent(new CompositionEvent('compositionend', {bubbles: true}));
        await Promise.resolve();
        expect(component.draft).toBe('*a漢b*');
    });

    it('fences a pending composition callback when the conversation closes', async () => {
        fixture.detectChanges();
        component.selectedConversation = groupConversation('selected');
        component.socketReady = true;
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        const input = fixture.nativeElement.querySelector('textarea[name="message"]') as HTMLTextAreaElement;
        input.dispatchEvent(new CompositionEvent('compositionstart', {bubbles: true}));
        input.value = 'uncommitted';
        input.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertCompositionText', isComposing: true}));
        input.dispatchEvent(new CompositionEvent('compositionend', {bubbles: true}));
        component.closeConversation();
        await Promise.resolve();
        expect(component.draft).toBe('');
        component.sendMessage();
        expect(component.sendStatus).toContain('Select a conversation');
    });

    it('safely reconciles a composition input on blur even without a composition-start event', async () => {
        fixture.detectChanges();
        component.selectedConversation = groupConversation('selected');
        component.socketReady = true;
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        const input = fixture.nativeElement.querySelector('textarea[name="message"]') as HTMLTextAreaElement;
        component.draft = 'ab';
        component.onDraftChange();
        input.value = 'ab';
        input.select();
        component.applyFormat('italic', input);
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
        await fixture.whenStable();
        input.value = '*a\nb*';
        input.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertCompositionText', isComposing: true}));
        component.sendMessage();
        expect(component.sendStatus).toContain('Finish composing');
        input.dispatchEvent(new FocusEvent('blur'));
        await Promise.resolve();
        expect(component.draft).toBe('*ab*');
        expect(input.value).toBe('*ab*');
    });

    it('rejects emoji replacement of a code delimiter without corrupting the draft', () => {
        const send = vi.fn().mockReturnValue(true);
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.socketReady = true;
        home.draft = 'code';
        home.onDraftChange();
        const input = document.createElement('textarea');
        input.value = home.draft;
        input.select();
        home.applyFormat('code', input);
        input.setSelectionRange(0, 1);
        home.insertEmoji('😊', input);
        expect(home.draft).toBe('`code`');
        expect(input.value).toBe('`code`');
        expect(home.sendStatus).toContain('cannot be edited');
        home.ngOnDestroy();
    });

    it('safely escapes an untrusted mention name inside formatted text and preserves UTF-16 metadata', () => {
        const send = vi.fn().mockReturnValue(true);
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = {...conversation('selected'), otherUserId: 'alice'};
        home.socketReady = true;
        home.profile = {id: 'user-1'} as Profile;
        home.draft = 'Hello @Ali';
        home.onDraftChange();
        const input = document.createElement('textarea');
        input.value = home.draft;
        input.select();
        home.applyFormat('italic', input);
        const start = home.draft.indexOf('@');
        Object.assign(home, {mentionQueryStart: start, mentionQueryEnd: start + 4});
        home.selectMention({userId: 'alice', displayName: 'Ali*`\\😀'});
        const sentMention = (home as unknown as {draftMentions: {userId: string; start: number; end: number}[]}).draftMentions;
        expect(home.draft).toBe('*Hello @Ali\\*\\`\\\\😀 *');
        expect(isValidMessageMentions(sentMention, home.draft)).toBe(true);
        expect(home.draft.slice(sentMention[0].start, sentMention[0].end)).toBe('@Ali\\*\\`\\\\😀');
        const message: Message = {id: 'm', conversationId: 'selected', senderId: 's', clientMessageId: 'x', sequence: 1, body: home.draft, bodyFormat: 'basic_v1', mentions: sentMention, createdAt: '2026-01-01T00:00:00Z'};
        expect(home.messageDisplaySegments(message).filter(part => part.mentioned).map(part => part.text).join('')).toBe('@Ali*`\\😀');
        const expectedMention = {...sentMention[0]};
        home.sendMessage();
        const command = send.mock.calls.map(([event]) => event).find(event => event.type === 'message.formatted.send');
        expect(command.payload.mentions).toEqual([{user_id: expectedMention.userId, start: expectedMention.start, end: expectedMention.end}]);
        home.ngOnDestroy();
    });

    it('rejects a mention containing backticks in code without changing draft or mention offsets', () => {
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn().mockReturnValue(true), close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.socketReady = true;
        home.draft = 'Hello @Ali';
        home.onDraftChange();
        const input = document.createElement('textarea');
        input.value = home.draft;
        input.select();
        home.applyFormat('code', input);
        const original = home.draft;
        const start = original.indexOf('@');
        Object.assign(home, {mentionQueryStart: start, mentionQueryEnd: start + 4});
        home.selectMention({userId: 'alice', displayName: 'Ali`bad'});
        expect(home.draft).toBe(original);
        expect((home as unknown as {draftMentions: unknown[]}).draftMentions).toEqual([]);
        expect(home.sendStatus).toContain('cannot be edited');
        home.ngOnDestroy();
    });

    it('allows a literal asterisk and surrogate pair in a code mention', () => {
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn().mockReturnValue(true), close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.socketReady = true;
        home.draft = 'Hello @Ali';
        home.onDraftChange();
        const input = document.createElement('textarea');
        input.value = home.draft;
        input.select();
        home.applyFormat('code', input);
        const start = home.draft.indexOf('@');
        Object.assign(home, {mentionQueryStart: start, mentionQueryEnd: start + 4});
        home.selectMention({userId: 'alice', displayName: 'Ali*😀'});
        const mentions = (home as unknown as {draftMentions: {userId: string; start: number; end: number}[]}).draftMentions;
        expect(home.draft).toBe('`Hello @Ali*😀 `');
        expect(isValidMessageMentions(mentions, home.draft)).toBe(true);
        expect(home.draft.slice(mentions[0].start, mentions[0].end)).toBe('@Ali*😀');
        home.ngOnDestroy();
    });

    it('shifts a following mention after inserting escaped UTF-16 mention text', () => {
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn().mockReturnValue(true), close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.socketReady = true;
        home.draft = 'hi @Ali @Bob';
        home.onDraftChange();
        const input = document.createElement('textarea');
        input.value = home.draft;
        input.select();
        home.applyFormat('bold', input);
        const mentions = (home as unknown as {draftMentions: {userId: string; start: number; end: number}[]}).draftMentions;
        const bob = home.draft.indexOf('@Bob');
        mentions.push({userId: 'bob', start: bob, end: bob + 4});
        const start = home.draft.indexOf('@Ali');
        Object.assign(home, {mentionQueryStart: start, mentionQueryEnd: start + 4});
        home.selectMention({userId: 'alice', displayName: 'Ali*😀'});
        expect(isValidMessageMentions(mentions, home.draft)).toBe(true);
        expect(mentions.map(item => home.draft.slice(item.start, item.end))).toEqual(['@Ali\\*😀', '@Bob']);
        home.ngOnDestroy();
    });

    it('rejects replacing an italic escape with emoji, while allowing whole-span multiline replacement', () => {
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn().mockReturnValue(true), close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.socketReady = true;
        home.draft = 'a*b';
        home.onDraftChange();
        const input = document.createElement('textarea');
        input.value = home.draft;
        input.select();
        home.applyFormat('italic', input);
        expect(home.draft).toBe('*a\\*b*');
        input.setSelectionRange(2, 3);
        home.insertEmoji('😊', input);
        expect(home.draft).toBe('*a\\*b*');
        expect(home.sendStatus).toContain('cannot be edited');
        home.draft = 'first\nsecond';
        home.onDraftChange();
        expect(home.draft).toBe('first\nsecond');
        home.ngOnDestroy();
    });

    it.each([
        {style: 'bold' as const, text: 'a*b', delimiter: '**'},
        {style: 'italic' as const, text: 'a*b', delimiter: '*'},
        {style: 'code' as const, text: 'inline', delimiter: '`'},
        {style: 'code' as const, text: 'line\nblock', delimiter: '```'},
    ])('protects both $style delimiters against emoji replacement', ({style, text, delimiter}) => {
        for (const end of [false, true]) {
            const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn().mockReturnValue(true), close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
            home.selectedConversation = conversation('selected');
            home.socketReady = true;
            home.draft = text;
            home.onDraftChange();
            const input = document.createElement('textarea');
            input.value = text;
            input.select();
            home.applyFormat(style, input);
            const original = home.draft;
            const index = end ? original.length - delimiter.length : 0;
            input.setSelectionRange(index, index + 1);
            home.insertEmoji('😊', input);
            expect(home.draft).toBe(original);
            expect(input.value).toBe(original);
            expect(home.sendStatus).toContain('cannot be edited');
            home.ngOnDestroy();
        }
    });

    it.each([
        {style: 'bold' as const, text: 'a*b', delimiterLength: 2},
        {style: 'italic' as const, text: 'a*b', delimiterLength: 1},
        {style: 'code' as const, text: 'inline', delimiterLength: 1},
        {style: 'code' as const, text: 'line\nblock', delimiterLength: 3},
    ])('allows emoji insertion into $style content', ({style, text, delimiterLength}) => {
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn().mockReturnValue(true), close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.socketReady = true;
        home.draft = text;
        home.onDraftChange();
        const input = document.createElement('textarea');
        input.value = text;
        input.select();
        home.applyFormat(style, input);
        const original = home.draft;
        input.setSelectionRange(delimiterLength + 1, delimiterLength + 1);
        home.insertEmoji('😊', input);
        expect(home.draft).toBe(original.slice(0, delimiterLength + 1) + '😊' + original.slice(delimiterLength + 1));
        expect(home.sendStatus).toBe('');
        home.ngOnDestroy();
    });

    it('correlates out-of-order formatted and ordinary acknowledgements independently', () => {
        const send = vi.fn().mockReturnValue(true);
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.profile = {id: 'user-1'} as Profile;
        home.socketReady = true;
        home.draft = 'first';
        home.onDraftChange();
        const input = document.createElement('textarea');
        input.value = home.draft;
        input.select();
        home.applyFormat('bold', input);
        home.sendMessage();
        home.draft = 'second';
        home.onDraftChange();
        home.sendMessage();
        const commands = send.mock.calls.map(([event]) => event).filter(event => event.type === 'message.formatted.send' || event.type === 'message.send');
        expect(commands).toHaveLength(2);
        const [first, second] = commands;
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.accepted', request_id: second.request_id, payload: socketMessage('second', second.payload.client_message_id, 'second')});
        expect(home.messages.find(message => message.clientMessageId === first.payload.client_message_id)?.pending).toBe(true);
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.accepted', request_id: first.request_id, payload: {...socketMessage('first', first.payload.client_message_id, '**first**'), body_format: 'basic_v1'}});
        expect(home.messages.find(message => message.id === 'first')).toMatchObject({body: '**first**', bodyFormat: 'basic_v1'});
        expect(home.messages.find(message => message.id === 'second')).toMatchObject({body: 'second'});
        expect(home.messages.some(message => message.pending)).toBe(false);
        home.ngOnDestroy();
    });

    it('rejects a UTF-16-valid draft above the server UTF-8 byte limit without consuming draft state', () => {
        const send = vi.fn().mockName('send').mockReturnValue(true);
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn().mockName('markForCheck')} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.profile = {id: 'user-1'} as Profile;
        home.socketReady = true;
        home.draft = '😀'.repeat(1025);
        home.onDraftChange();
        const draftMentions = (home as unknown as {draftMentions: unknown[]}).draftMentions;
        const mention = {userId: 'alice', start: 0, end: 2};
        draftMentions.push(mention);

        home.sendMessage();

        expect(send.mock.calls.some(([event]) => event.type === 'message.send')).toBe(false);
        expect(home.draft).toBe('😀'.repeat(1025));
        expect(draftMentions).toEqual([mention]);
        expect(home.sendStatus).toContain('4096 UTF-8 byte limit');
        home.ngOnDestroy();
    });

    it('renders the byte-limit error in the composer status area', () => {
        component.sendStatus = 'Message exceeds the 4096 UTF-8 byte limit. Shorten it before sending.';
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('.send-status')?.textContent).toContain('4096 UTF-8 byte limit');
        component.ngOnDestroy();
    });

    it('keeps the emoji picker alongside one named GIF trigger', () => {
        fixture.detectChanges();
        const buttons = Array.from(fixture.nativeElement.querySelectorAll('button')) as HTMLButtonElement[];
        expect(buttons.some(button => button.getAttribute('aria-label') === 'Open emoji picker')).toBe(true);
        expect(buttons.some(button => button.getAttribute('aria-label') === 'Open GIPHY picker')).toBe(true);
        expect(buttons.find(button => button.getAttribute('aria-label') === 'Open emoji picker')?.getAttribute('aria-controls')).toBe('emoji-picker');
        expect(buttons.find(button => button.getAttribute('aria-label') === 'Open GIPHY picker')?.getAttribute('aria-controls')).toBe('giphy-picker');
        expect(buttons.find(button => button.getAttribute('aria-label') === 'Open emoji picker')?.disabled).toBe(true);
        const giphyTrigger = buttons.find(button => button.getAttribute('aria-label') === 'Open GIPHY picker');
        expect(giphyTrigger?.disabled).toBe(true);
        expect(giphyTrigger?.textContent?.trim()).toBe('GIF');
        expect(fixture.nativeElement.querySelector('[aria-label="Open sticker picker"]')).toBeNull();
        expect(fixture.nativeElement.querySelector('#sticker-picker')).toBeNull();
        component.ngOnDestroy();
    });

    it('dismisses open pickers on outside clicks without stealing focus, while keeping picker interactions inside', () => {
        fixture.detectChanges();
        const emojiWrap = document.createElement('div');
        const giphyWrap = document.createElement('div');
        const inside = document.createElement('input');
        giphyWrap.appendChild(inside);
        document.body.append(emojiWrap, giphyWrap);
        const refs = component as unknown as {emojiPickerWrap: {nativeElement: HTMLElement}; giphyPickerWrap: {nativeElement: HTMLElement}};
        refs.emojiPickerWrap = {nativeElement: emojiWrap};
        refs.giphyPickerWrap = {nativeElement: giphyWrap};
        component.emojiPickerOpen = true;
        component.giphyPickerOpen = true;
        expect(component.emojiPickerOpen).toBe(true);
        expect(component.giphyPickerOpen).toBe(true);
        inside.click();
        expect(component.emojiPickerOpen).toBe(false);
        expect(component.giphyPickerOpen).toBe(true);
        component.giphyQuery = 'cats';
        const outside = document.createElement('button');
        document.body.appendChild(outside);
        outside.focus(); outside.click(); fixture.detectChanges();
        expect(component.emojiPickerOpen).toBe(false);
        expect(component.giphyPickerOpen).toBe(false);
        expect(component.giphyQuery).toBe('');
        expect(document.activeElement).toBe(outside);
        outside.remove();
        emojiWrap.remove(); giphyWrap.remove();
    });

    it('switches between picker triggers and cancels a pending GIF search without stealing focus', () => {
        fixture.detectChanges();
        const pending = new Subject<GiphySearchPage>();
        vi.spyOn(TestBed.inject(GiphySearchService), 'search').mockReturnValue(pending);
        component.selectedConversation = conversation('picker-switch');
        component.socketReady = true;
        component.giphyEnabled = true;
        const emojiWrap = document.createElement('div');
        const giphyWrap = document.createElement('div');
        const emoji = document.createElement('button');
        const giphy = document.createElement('button');
        emojiWrap.appendChild(emoji); giphyWrap.appendChild(giphy);
        document.body.append(emojiWrap, giphyWrap);
        const refs = component as unknown as {emojiPickerWrap: {nativeElement: HTMLElement}; giphyPickerWrap: {nativeElement: HTMLElement}};
        refs.emojiPickerWrap = {nativeElement: emojiWrap};
        refs.giphyPickerWrap = {nativeElement: giphyWrap};
        emoji.addEventListener('click', () => component.emojiPickerOpen = !component.emojiPickerOpen);
        giphy.addEventListener('click', () => component.toggleGiphyPicker());

        emoji.click();
        expect(component.emojiPickerOpen).toBe(true);
        giphy.focus(); giphy.click();
        expect(component.emojiPickerOpen).toBe(false);
        expect(component.giphyPickerOpen).toBe(true);
        expect(document.activeElement).toBe(giphy);

        component.giphyQuery = 'cats';
        component.searchGiphy();
        expect(component.giphySearchState).toBe('loading');
        emoji.focus(); emoji.click();
        expect(component.emojiPickerOpen).toBe(true);
        expect(component.giphyPickerOpen).toBe(false);
        expect(component.giphyQuery).toBe('');
        expect(document.activeElement).toBe(emoji);
        pending.next(giphyPage([{id: 'stale', title: 'Stale', url: 'https://media1.giphy.com/media/stale123/200.gif'}]));
        expect(component.giphyResults).toEqual([]);
        emojiWrap.remove(); giphyWrap.remove();
    });

    it('closes and clears the GIPHY picker on Escape and restores focus to its trigger', () => {
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn(), close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        const trigger = document.createElement('button');
        document.body.appendChild(trigger);
        (home as unknown as {giphyPickerTrigger?: {nativeElement: HTMLButtonElement}}).giphyPickerTrigger = {nativeElement: trigger};
        home.giphyPickerOpen = true;
        home.giphyQuery = 'cats';
        home.closeGiphyPicker();

        expect(home.giphyPickerOpen).toBe(false);
        expect(home.giphyQuery).toBe('');
        expect(document.activeElement).toBe(trigger);
        trigger.remove();
        home.ngOnDestroy();
    });

    it('does not open, search, or send GIFs while administrator policy is disabled', () => {
        const search = {search: vi.fn()} as unknown as GiphySearchService;
        const send = vi.fn().mockReturnValue(true);
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade, undefined, undefined, undefined, search);
        home.selectedConversation = conversation('giphy-disabled'); home.socketReady = true; home.giphyEnabled = false;
        home.toggleGiphyPicker(); home.giphyQuery = 'cats'; home.searchGiphy(); home.sendSelectedGiphy();
        expect(home.giphyPickerOpen).toBe(false);
        expect(search.search).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        home.ngOnDestroy();
    });

    it('does not request a key when opening the picker and begins search only after explicit Search', () => {
        const auth = TestBed.inject(AuthService) as unknown as {mediaPolicy: () => Observable<{giphy_enabled: boolean}>};
        auth.mediaPolicy = () => of({giphy_enabled: true});
        fixture.detectChanges();
        const search = vi.spyOn(TestBed.inject(GiphySearchService), 'search').mockReturnValue(of(giphyPage([])));
        component.selectedConversation = conversation('giphy-no-key'); component.socketReady = true;
        component.toggleGiphyPicker();
        expect(component.giphyPickerOpen).toBe(true);
        expect(search).not.toHaveBeenCalled();
        component.giphyQuery = 'cats';
        component.searchGiphy();
        expect(search).toHaveBeenCalledWith('cats', 0);
        component.ngOnDestroy();
    });

    it('uses GIF as the only GIPHY trigger and hides legacy stickers without blanking history', () => {
        const legacySticker: Message = {id: 'sticker-message', conversationId: 'sticker-assets', senderId: 'peer', clientMessageId: 'client', sequence: 1, body: 'heart', contentType: 'sticker', createdAt: '2026-01-01T00:00:00Z'};
        component.selectedConversation = conversation('sticker-assets'); component.socketReady = true;
        component.messages = [
            legacySticker,
            {id: 'text-message', conversationId: 'sticker-assets', senderId: 'peer', clientMessageId: 'text-client', sequence: 2, body: 'Visible text remains', createdAt: '2026-01-01T00:01:00Z'},
        ];
        fixture.detectChanges();
        component.selectedConversation = conversation('sticker-assets'); component.socketReady = true; component.giphyEnabled = true;
        fixture.detectChanges();

        const gifTrigger = fixture.nativeElement.querySelector('button[aria-label="Open GIPHY picker"]') as HTMLButtonElement;
        expect(gifTrigger.textContent.trim()).toBe('GIF');
        expect(fixture.nativeElement.querySelector('[aria-label="Open sticker picker"]')).toBeNull();
        expect(fixture.nativeElement.querySelector('.message-sticker')).toBeNull();
        expect(fixture.nativeElement.querySelector('.message-history').textContent).toContain('Visible text remains');
        expect(fixture.nativeElement.querySelector('.message-history').textContent).not.toContain('heart');
        component.selectedConversation = conversation('sticker-assets'); component.socketReady = true; component.giphyEnabled = true; component.giphyPickerOpen = false;
        gifTrigger.disabled = false;
        gifTrigger.dispatchEvent(new MouseEvent('click', {bubbles: true})); fixture.detectChanges();
        expect(component.giphyPickerOpen).toBe(true);
        expect(fixture.nativeElement.querySelector('#giphy-picker')).not.toBeNull();

        component.messages = [legacySticker];
        expect(component.visibleMessages).toEqual([]);
        expect(component.onlyLegacyStickersHidden).toBe(true);
        component.ngOnDestroy();
    });

    it('stages a GIPHY result and sends it as one correlated ordinary text message only after Send', () => {
        const result: GiphySearchResult = {id: 'gif-1', title: 'A GIF', url: 'https://media1.giphy.com/media/cZ7rmKfFYOvYI/200.gif'};
        const giphySearch = {search: vi.fn().mockReturnValue(of(giphyPage([result])))} as unknown as GiphySearchService;
        const send = vi.fn().mockReturnValue(true);
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade, undefined, undefined, undefined, giphySearch);
        home.selectedConversation = conversation('gif-chat'); home.socketReady = true; home.giphyEnabled = true; home.toggleGiphyPicker();
        home.draft = 'Keep this draft';
        home.giphyQuery = 'cats'; home.searchGiphy();
        home.selectGiphy(result);
        expect(home.selectedGiphy).toEqual(result);
        expect(send.mock.calls.filter(([event]) => event.type === 'message.send')).toHaveLength(0);
        home.sendSelectedGiphy();
        const commands = send.mock.calls.map(([event]) => event).filter(event => event.type === 'message.send');
        expect(commands).toHaveLength(1);
        expect(commands[0]).toMatchObject({type: 'message.send', request_id: expect.any(String), payload: {conversation_id: 'gif-chat', body: result.url, content_type: 'text'}});
        expect(home.draft).toBe('Keep this draft');
        expect(home.selectedGiphy).toBeUndefined();
        home.ngOnDestroy();
    });

    it('cancels a staged GIF without sending and exposes at least 24 emoji choices', () => {
        const result: GiphySearchResult = {id: 'gif-1', title: 'A GIF', url: 'https://media1.giphy.com/media/cZ7rmKfFYOvYI/200.gif'};
        const giphySearch = {search: vi.fn().mockReturnValue(of(giphyPage([result])))} as unknown as GiphySearchService;
        const send = vi.fn().mockReturnValue(true);
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade, undefined, undefined, undefined, giphySearch);
        home.selectedConversation = groupConversation('gif-group'); home.socketReady = true; home.giphyEnabled = true; home.toggleGiphyPicker(); home.giphyQuery = 'party'; home.searchGiphy(); home.selectGiphy(result);
        home.cancelGiphySelection(); home.sendSelectedGiphy();
        expect(send.mock.calls.filter(([event]) => event.type === 'message.send')).toHaveLength(0);
        expect(COMPOSER_EMOJIS.length).toBeGreaterThanOrEqual(24);
        expect(new Set(COMPOSER_EMOJIS.map(emoji => emoji.glyph)).size).toBe(COMPOSER_EMOJIS.length);
        home.ngOnDestroy();
    });

    it('exposes loading, empty, and retryable GIPHY search failure states', () => {
        const pending = new Subject<GiphySearchPage>();
        const giphySearch = {search: vi.fn().mockReturnValueOnce(pending).mockReturnValueOnce(throwError(() => new Error('GIPHY returned an invalid search response.')))} as unknown as GiphySearchService;
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn(), close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade, undefined, undefined, undefined, giphySearch);
        home.selectedConversation = conversation('gif-search'); home.socketReady = true; home.giphyEnabled = true; home.toggleGiphyPicker(); home.giphyQuery = 'cats';
        const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
        home.searchGiphy(); expect(home.giphySearchState).toBe('loading');
        pending.next(giphyPage([])); expect(home.giphySearchState).toBe('empty');
        now.mockReturnValue(1750);
        home.searchGiphy(); expect(home.giphySearchState).toBe('error');
        expect(home.giphySearchError).toBe('GIPHY search failed. Try again.');
        expect(home.giphySearchError).not.toContain('invalid search response');
        home.ngOnDestroy();
        now.mockRestore();
    });

    it('keeps only the newest GIPHY response and rejects stale selections for sending', () => {
        const older = new Subject<GiphySearchPage>();
        const newer = new Subject<GiphySearchPage>();
        const oldResult: GiphySearchResult = {id:'old', title:'Old', url:'https://media1.giphy.com/media/old123/200.gif'};
        const newResult: GiphySearchResult = {id:'new', title:'New', url:'https://media1.giphy.com/media/new123/200.gif'};
        const search = vi.fn().mockReturnValueOnce(older).mockReturnValueOnce(newer);
        const send = vi.fn().mockReturnValue(true);
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade, undefined, undefined, undefined, {search} as unknown as GiphySearchService);
        const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
        home.selectedConversation = conversation('gif-race'); home.socketReady = true; home.giphyEnabled = true; home.toggleGiphyPicker();
        home.giphyQuery = 'older'; home.searchGiphy();
        now.mockReturnValue(1750); home.giphyQuery = 'newer'; home.searchGiphy();
        newer.next(giphyPage([newResult])); older.next(giphyPage([oldResult]));
        expect(home.giphyResults).toEqual([newResult]);
        home.selectGiphy(oldResult); home.sendSelectedGiphy();
        expect(send.mock.calls.filter(([event]) => event.type === 'message.send')).toHaveLength(0);
        home.ngOnDestroy(); now.mockRestore();
    });

    it('appends unique GIF IDs, preserves prior results on page failure, and retries the same provider offset', () => {
        const first: GiphySearchResult = {id:'first', title:'First', url:'https://media1.giphy.com/media/first123/200.gif'};
        const duplicate: GiphySearchResult = {...first, title:'Duplicate'};
        const later: GiphySearchResult = {id:'later', title:'Later', url:'https://media1.giphy.com/media/later123/200.gif'};
        const pending = new Subject<GiphySearchPage>();
        const search = vi.fn().mockReturnValueOnce(of(giphyPage([first], 0, 50, 100)))
            .mockReturnValueOnce(pending).mockReturnValueOnce(throwError(() => new Error('offline')))
            .mockReturnValueOnce(of(giphyPage([duplicate, later], 50, 2, 100)));
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
            {send: vi.fn(), close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade,
            undefined, undefined, undefined, {search} as unknown as GiphySearchService);
        home.selectedConversation = conversation('gif-pages'); home.socketReady = true; home.giphyEnabled = true; home.toggleGiphyPicker();
        home.giphyQuery = 'cats'; home.searchGiphy();
        expect(search).toHaveBeenLastCalledWith('cats', 0);
        home.loadMoreGiphy(); home.loadMoreGiphy();
        expect(search).toHaveBeenCalledTimes(2);
        expect(search).toHaveBeenLastCalledWith('cats', 50);
        pending.next(giphyPage([duplicate, later], 50, 2, 100));
        expect(home.giphyResults).toEqual([first, later]);
        expect(home.giphyHasMore).toBe(true);
        home.loadMoreGiphy();
        expect(home.giphyPageError).toBe(true);
        expect(home.giphyResults).toEqual([first, later]);
        home.loadMoreGiphy();
        expect(search).toHaveBeenLastCalledWith('cats', 52);
        expect(home.giphyResults).toEqual([first, later]);
    });

    it('ends pagination from provider metadata and fences an in-flight page after picker close', () => {
        const result: GiphySearchResult = {id:'page-one', title:'First', url:'https://media1.giphy.com/media/pageone/200.gif'};
        const pending = new Subject<GiphySearchPage>();
        const search = vi.fn().mockReturnValueOnce(of(giphyPage([result], 0, 50, 100))).mockReturnValueOnce(pending);
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
            {send: vi.fn(), close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade,
            undefined, undefined, undefined, {search} as unknown as GiphySearchService);
        home.selectedConversation = conversation('gif-page-end'); home.socketReady = true; home.giphyEnabled = true; home.toggleGiphyPicker();
        home.giphyQuery = 'cats'; home.searchGiphy(); home.loadMoreGiphy(); home.closeGiphyPicker();
        pending.next(giphyPage([], 50, 0, 100));
        expect(home.giphyResults).toEqual([]);
        expect(home.giphyHasMore).toBe(false);
    });

    it('clearing the GIPHY picker on close or conversation change fences pending results', () => {
        const closedSearch = new Subject<GiphySearchPage>();
        const switchedSearch = new Subject<GiphySearchPage>();
        const oldResult: GiphySearchResult = {id:'stale', title:'Stale', url:'https://media1.giphy.com/media/stale123/200.gif'};
        const search = vi.fn().mockReturnValueOnce(closedSearch).mockReturnValueOnce(switchedSearch);
        const send = vi.fn().mockReturnValue(true);
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade, undefined, undefined, undefined, {search} as unknown as GiphySearchService);
        const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
        home.selectedConversation = conversation('gif-close'); home.socketReady = true; home.giphyEnabled = true; home.toggleGiphyPicker(); home.giphyQuery = 'close'; home.searchGiphy();
        home.toggleGiphyPicker(); closedSearch.next(giphyPage([oldResult]));
        expect(home.giphyResults).toEqual([]); expect(home.giphySearchState).toBe('idle');
        now.mockReturnValue(1750); home.toggleGiphyPicker(); home.giphyQuery = 'switch'; home.searchGiphy();
        now.mockRestore();
        home.selectConversation(conversation('gif-switched'));
        switchedSearch.next(giphyPage([oldResult])); home.selectGiphy(oldResult); home.sendSelectedGiphy();
        expect(home.selectedConversation?.id).toBe('gif-switched'); expect(home.giphyResults).toEqual([]);
        expect(send.mock.calls.filter(([event]) => event.type === 'message.send')).toHaveLength(0);
        home.ngOnDestroy();
    });

    it('does not discard the staged GIF or composer draft when the ordinary message send fails', () => {
        const result: GiphySearchResult = {id:'gif-failure', title:'GIF', url:'https://media1.giphy.com/media/failure123/200.gif'};
        const search = {search: vi.fn().mockReturnValue(of(giphyPage([result])))} as unknown as GiphySearchService;
        const send = vi.fn().mockReturnValue(false);
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade, undefined, undefined, undefined, search);
        home.selectedConversation = conversation('gif-send-failure'); home.socketReady = true; home.giphyEnabled = true; home.toggleGiphyPicker(); home.giphyQuery = 'cats'; home.searchGiphy(); home.selectGiphy(result); home.draft = 'draft stays';
        home.sendSelectedGiphy();
        expect(home.selectedGiphy).toEqual(result); expect(home.giphyPickerOpen).toBe(true);
        expect(home.draft).toBe('draft stays'); expect(home.messages).toEqual([]);
        expect(home.sendStatus).toContain('connection was lost');
        home.ngOnDestroy();
    });

    it('re-enables the rendered search after reopening when the cooldown timer fires early', () => {
        fixture.detectChanges();
        vi.spyOn(TestBed.inject(GiphySearchService), 'search').mockReturnValue(of(giphyPage([])));
        component.selectedConversation = conversation('gif-timer'); component.socketReady = true; component.giphyEnabled = true;
        fixture.changeDetectorRef.markForCheck(); fixture.detectChanges();
        const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
        const originalSetTimeout = window.setTimeout.bind(window);
        const callbacks: Array<() => void> = [];
        const timer = vi.spyOn(window, 'setTimeout').mockImplementation(((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
            if (delay === 750 || delay === 1) { callbacks.push(handler as () => void); return 999; }
            return originalSetTimeout(handler, delay, ...args);
        }) as typeof window.setTimeout);
        const trigger = fixture.nativeElement.querySelector('button[aria-label="Open GIPHY picker"]') as HTMLButtonElement;
        trigger.dispatchEvent(new MouseEvent('click', {bubbles: true})); fixture.detectChanges();
        const input = fixture.nativeElement.querySelector('#giphy-search-query') as HTMLInputElement;
        input.value = 'cats'; input.dispatchEvent(new Event('input', {bubbles: true})); fixture.detectChanges();
        let button = fixture.nativeElement.querySelector('.giphy-search-row button') as HTMLButtonElement;
        button.click(); fixture.detectChanges();
        trigger.dispatchEvent(new MouseEvent('click', {bubbles: true})); fixture.detectChanges();
        trigger.dispatchEvent(new MouseEvent('click', {bubbles: true})); fixture.detectChanges();
        const reopened = fixture.nativeElement.querySelector('#giphy-search-query') as HTMLInputElement;
        reopened.value = 'dogs'; reopened.dispatchEvent(new Event('input', {bubbles: true})); fixture.detectChanges();
        button = fixture.nativeElement.querySelector('.giphy-search-row button') as HTMLButtonElement;
        expect(button.disabled).toBe(true);
        now.mockReturnValue(1749); callbacks.shift()?.(); fixture.detectChanges();
        expect(button.disabled).toBe(true);
        now.mockReturnValue(1750); callbacks.shift()?.(); fixture.detectChanges();
        expect(button.disabled).toBe(false);
        timer.mockRestore(); now.mockRestore();
    });

    it('applies a modest local GIPHY search cooldown to the request method', () => {
        const search = {search: vi.fn().mockReturnValue(of(giphyPage([])))} as unknown as GiphySearchService;
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn(), close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade, undefined, undefined, undefined, search);
        const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
        home.selectedConversation = conversation('gif-cooldown'); home.socketReady = true; home.giphyEnabled = true; home.toggleGiphyPicker(); home.giphyQuery = 'cats';
        home.searchGiphy(); home.searchGiphy();
        expect(search.search).toHaveBeenCalledTimes(1); expect(home.giphySearchCoolingDown).toBe(true);
        now.mockReturnValue(1750); expect(home.giphySearchCoolingDown).toBe(false);
        home.searchGiphy(); expect(search.search).toHaveBeenCalledTimes(2);
        home.ngOnDestroy(); now.mockRestore();
    });

    it('recognizes emoji graphemes without enlarging ordinary keycap bases or mixed text', () => {
        const emojiSamples = ['😊', '❤️', '1️⃣', '👍🏽', '🇺🇸', '👨‍👩‍👧‍👦'];
        for (const [index, body] of emojiSamples.entries()) {
            const message = {id:`emoji-${index}`, conversationId:'c', senderId:'u', clientMessageId:'m', sequence:1, body, createdAt:''};
            expect(component.isSingleEmojiMessage(message), body).toBe(true);
            expect(component.messageDisplaySegments(message).every(segment => segment.emoji), body).toBe(true);
        }
        for (const [index, body] of ['#', '*', '1', 'hello 😊'].entries()) {
            const message = {id:`text-${index}`, conversationId:'c', senderId:'u', clientMessageId:'m', sequence:1, body, createdAt:''};
            expect(component.isSingleEmojiMessage(message), body).toBe(false);
            if (body !== 'hello 😊') expect(component.messageDisplaySegments(message).some(segment => segment.emoji), body).toBe(false);
        }
        component.ngOnDestroy();
    });

    it('limits automatic GIPHY loading to three approved messages in the current history', () => {
        component.giphyEnabled = true;
        component.profile = {id: 'user-1', auto_load_approved_media: true} as Profile;
        component.messages = Array.from({length: 5}, (_, index) => ({
            id: `giphy-${index}`,
            conversationId: 'giphy-history',
            senderId: 'peer',
            clientMessageId: `client-${index}`,
            sequence: index + 1,
            body: `https://media1.giphy.com/media/asset${index}/200.gif`,
            createdAt: '2026-01-01T00:00:00Z',
        }));
        expect(component.messages.map(message => component.shouldAutoLoadGiphy(message))).toEqual([true, true, true, true, true]);
        component.giphyEnabled = false;
        expect(component.shouldAutoLoadGiphy(component.messages[0])).toBe(false);
        component.ngOnDestroy();
    });

    it('inserts Unicode emoji at the caret, preserves mention offsets and draft, and does not send', async () => {
        const send = vi.fn().mockName('send').mockReturnValue(true);
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn().mockName('markForCheck')} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = {...groupConversation('emoji-chat'), members: [groupMember('user-1', 1), {...groupMember('alice-id', 1), displayName: 'Alice'}]};
        home.profile = {id: 'user-1'} as Profile;
        home.socketReady = true;
        home.draft = '@Ali';
        home.onDraftChange();
        home.selectMention({userId: 'alice-id', displayName: 'Alice'});
        home.draft += 'hello';
        home.onDraftChange();
        const textarea = {selectionStart: 7, selectionEnd: 7, focus: vi.fn(), setSelectionRange: vi.fn()} as unknown as HTMLTextAreaElement;

        home.insertEmoji('😊', textarea);
        await Promise.resolve();

        expect(home.draft).toBe('@Alice 😊hello');
        expect(home.draftMentionNames()).toEqual(['Alice']);
        expect(home.messageSegments({id: 'm', conversationId: 'emoji-chat', senderId: 'user-1', clientMessageId: 'c', sequence: 1, body: home.draft, createdAt: '', mentions: [{userId: 'alice-id', start: 0, end: 6}]})).toEqual([
            {text: '@Alice', mentioned: true}, {text: ' 😊hello', mentioned: false},
        ]);
        expect(textarea.setSelectionRange).toHaveBeenCalledWith(9, 9);
        expect(vi.mocked(send).mock.calls.map(([event]) => event).filter(event => event.type === 'message.send')).toEqual([]);
        home.ngOnDestroy();
    });


    it('replaces preserved mention ranges when selecting a second member', () => {
        const send = vi.fn().mockName('send').mockReturnValue(true);
        const mentionComponent = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn().mockName('markForCheck')} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        mentionComponent.selectedConversation = {...groupConversation('multi-mention-group'), members: [
            {...groupMember('user-1', 1), displayName: 'Sender'},
            {...groupMember('alice-id', 1), displayName: 'Alice'},
            {...groupMember('bob-id', 1), displayName: 'Bob'},
        ]};
        mentionComponent.profile = {id: 'user-1'} as Profile;
        mentionComponent.socketReady = true;

        mentionComponent.draft = '@Ali';
        mentionComponent.onDraftChange();
        mentionComponent.selectMention();
        mentionComponent.draft = `${mentionComponent.draft}@Bo`;
        mentionComponent.onDraftChange();
        mentionComponent.selectMention();

        expect(mentionComponent.draft).toBe('@Alice @Bob ');
        expect(mentionComponent.draftMentionNames()).toEqual(['Alice', 'Bob']);
        mentionComponent.sendMessage();

        const request = vi.mocked(send).mock.calls.map(([event]) => event).find(event => event.type === 'message.send');
        expect(request?.type).toBe('message.send');
        if (request?.type !== 'message.send') throw new Error('Expected a message send command');
        expect(request.payload.mentions).toEqual([
            {user_id: 'alice-id', start: 0, end: 6},
            {user_id: 'bob-id', start: 7, end: 11},
        ]);
        expect(mentionComponent.messages[0].mentions).toEqual([
            {userId: 'alice-id', start: 0, end: 6},
            {userId: 'bob-id', start: 7, end: 11},
        ]);
        mentionComponent.ngOnDestroy();
    });

    it('keeps separate mention ranges when the same member is selected twice', () => {
        const send = vi.fn().mockName('send').mockReturnValue(true);
        const mentionComponent = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn().mockName('markForCheck')} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        mentionComponent.selectedConversation = {...groupConversation('repeated-mention-group'), members: [
            {...groupMember('user-1', 1), displayName: 'Sender'},
            {...groupMember('alice-id', 1), displayName: 'Alice'},
        ]};
        mentionComponent.profile = {id: 'user-1'} as Profile;
        mentionComponent.socketReady = true;

        mentionComponent.draft = '@Ali';
        mentionComponent.onDraftChange();
        mentionComponent.selectMention();
        mentionComponent.draft = `${mentionComponent.draft}@Ali`;
        mentionComponent.onDraftChange();
        mentionComponent.selectMention();
        mentionComponent.sendMessage();

        const request = vi.mocked(send).mock.calls.map(([event]) => event).find(event => event.type === 'message.send');
        expect(request?.type).toBe('message.send');
        if (request?.type !== 'message.send') throw new Error('Expected a message send command');
        expect(request.payload.body).toBe('@Alice @Alice');
        expect(request.payload.mentions).toEqual([
            {user_id: 'alice-id', start: 0, end: 6},
            {user_id: 'alice-id', start: 7, end: 13},
        ]);
        expect(mentionComponent.messages[0].mentions).toEqual([
            {userId: 'alice-id', start: 0, end: 6},
            {userId: 'alice-id', start: 7, end: 13},
        ]);
        mentionComponent.ngOnDestroy();
    });

    it('renders singular result wording in the Home people-search template', () => {
        component.searchState = 'results';
        component.searchResults = [{ id: 'one', display_name: 'One Person', email: 'one@example.test' }];
        fixture.detectChanges();

        expect(fixture.nativeElement.querySelector('.conversation-rail .group-search-status[role="status"]')?.textContent?.trim()).toBe('1 person found.');
    });

    it('keeps exhausted group pagination announcement accessible without visible completion copy', () => {
        component.conversations.next([groupConversation('exhausted-group')]);
        component.groupPageLoaded = true;
        component.groupNextCursor = null;
        fixture.detectChanges();

        const surface = fixture.nativeElement as HTMLElement;
        const announcement = surface.querySelector<HTMLElement>('.people-list [role="status"]');
        expect(component.groupsExhausted).toBe(true);
        expect(component.canLoadMoreGroups()).toBe(false);
        expect(announcement?.textContent?.trim()).toBe('All groups loaded.');
        if (!announcement) throw new Error('Accessible group completion announcement is missing');
        expect(getComputedStyle(announcement).position).toBe('absolute');
        expect(getComputedStyle(announcement).clip).toBe('rect(0px, 0px, 0px, 0px)');
        expect(surface.querySelector('.groups-exhausted')).toBeNull();
    });

    it('routes group-call end through the same typed surface-intent dispatcher', () => {
        const end = vi.fn().mockName('end');
        const state = {phase: 'active', room: {room_id: 'a', generation: 1}};
        const groupCall = {state, end, close: () => undefined } as unknown as GroupCallFacade;
        const home = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { close: () => undefined } as DataProviderService, { close: () => undefined } as CallFacade, undefined, groupCall);

        home.onGroupCallSurfaceIntent({ type: 'end' });
        expect(home.confirmation?.title).toBe('End this call for everyone?');
        home.resolveConfirmation(false);
        home.onGroupCallSurfaceIntent({ type: 'end' });
        state.room.generation++;
        home.resolveConfirmation(true);
        expect(end).not.toHaveBeenCalled();
        home.onGroupCallSurfaceIntent({ type: 'end' });
        home.resolveConfirmation(true);
        expect(end).toHaveBeenCalledTimes(1);

        expect(end).toHaveBeenCalledWith();
        home.ngOnDestroy();
    });

    it('offers leave without ending and fences both steps of the group hangup choice', () => {
        const call = {state: {phase: 'active', room: {room_id: 'a', generation: 1}}, sessionGeneration: 1, end: vi.fn(), leave: vi.fn(), close: vi.fn()};
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
            {close: vi.fn()} as unknown as DataProviderService, {close: vi.fn()} as unknown as CallFacade, undefined, call as unknown as GroupCallFacade);
        home.onGroupCallSurfaceIntent({type: 'hangup'});
        expect(home.confirmation?.title).toBe('Leave or end group call?');
        home.resolveConfirmation(false);
        expect(call.leave).not.toHaveBeenCalled();
        home.onGroupCallSurfaceIntent({type: 'hangup'});
        home.resolveConfirmation(true);
        expect(home.confirmation?.title).toBe('End this call for everyone?');
        call.sessionGeneration++;
        home.resolveConfirmation(true);
        expect(call.end).not.toHaveBeenCalled();
        home.onGroupCallSurfaceIntent({type: 'hangup'});
        home.leaveConfirmedCall();
        expect(call.leave).toHaveBeenCalledOnce();
        expect(call.end).not.toHaveBeenCalled();
        home.ngOnDestroy();
    });

    it('only starts replacement from a fresh confirmation for the same presenter and session', () => {
        const startPresentation = vi.fn();
        const room = {room_id: 'a', generation: 1, presenter: {user_id: 'peer', device_id: 'one'}};
        const call = {state: {phase: 'active', room}, sessionGeneration: 1, presenterGeneration: 1, startPresentation, close: vi.fn()};
        const home = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
            {close: vi.fn()} as unknown as DataProviderService, {close: vi.fn()} as unknown as CallFacade, undefined, call as unknown as GroupCallFacade);
        home.startGroupPresentation();
        expect(home.confirmation?.action).toBe('Replace presenter');
        home.resolveConfirmation(false);
        home.startGroupPresentation();
        room.presenter.device_id = 'two';
        home.resolveConfirmation(true);
        home.startGroupPresentation();
        call.sessionGeneration++;
        home.resolveConfirmation(true);
        home.startGroupPresentation();
        call.presenterGeneration++;
        home.resolveConfirmation(true);
        expect(startPresentation).not.toHaveBeenCalled();
        home.startGroupPresentation();
        call.state.room = {...room, presenter: {...room.presenter}};
        home.resolveConfirmation(true);
        home.resolveConfirmation(true);
        expect(startPresentation).toHaveBeenCalledTimes(1);
        home.ngOnDestroy();
    });

    it('does not transfer after the target or ownership changes during confirmation', () => {
        const transferGroupOwnership = vi.fn();
        const home = createHomeComponent({transferGroupOwnership} as unknown as ConversationService, {} as AuthService,
            {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {close: vi.fn()} as unknown as DataProviderService, {close: vi.fn()} as unknown as CallFacade);
        const owner = groupMember('user-1', 1);
        const member = groupMember('member', 1);
        home.profile = {id: owner.userId} as Profile;
        const group = {...groupConversation('group'), members: [owner, member]};
        for (const members of [[owner], [{...owner, role: 'admin' as const}, member]]) {
            home.selectedConversation = group;
            home.transferOwnership(member.userId);
            expect(home.confirmation?.action).toBe('Transfer ownership');
            home.selectedConversation = {...group, members};
            home.resolveConfirmation(true);
        }
        expect(transferGroupOwnership).not.toHaveBeenCalled();
        home.ngOnDestroy();
    });

    it('shows terminal group-call notices only in their originating conversation', () => {
        const origin = groupConversation('origin-group');
        const home = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { close: () => undefined } as DataProviderService, { close: () => undefined } as CallFacade);
        home.selectedConversation = origin;
        (home as unknown as {
            groupCallNoticeConversationID?: string;
        }).groupCallNoticeConversationID = origin.id;
        const leftState: GroupCallState = {
            phase: 'left', peers: [], muted: false, sharing: false, screenShareAudioEnabled: false,
            screenShareAudioActive: false, shareTransitioning: false, inputDevices: [], outputDevices: [],
            audioPlaybackBlocked: false, statusLabel: 'You left the group call.',
        };
        const endedState: GroupCallState = { ...leftState, phase: 'ended', statusLabel: 'Group call ended.' };

        expect(home.showGroupCallTerminalNotice(leftState)).toBe(true);
        expect(home.showGroupCallTerminalNotice(endedState)).toBe(true);
        home.selectedConversation = conversation('another-conversation');
        expect(home.showGroupCallTerminalNotice(leftState)).toBe(false);
        expect(home.showGroupCallTerminalNotice(endedState)).toBe(false);
        home.selectedConversation = undefined;
        expect(home.showGroupCallTerminalNotice(endedState)).toBe(true);
        home.ngOnDestroy();
    });

    it('renders an ended group-call notice in the mobile chats rail without a duplicate in the hidden chat panel', async () => {
        const width = Object.getOwnPropertyDescriptor(window, 'innerWidth');
        Object.defineProperty(window, 'innerWidth', {configurable: true, value: 390});
        try {
            const state: GroupCallState = {
                phase: 'ended', conversationID: 'origin-group', peers: [], muted: false, sharing: false,
                screenShareAudioEnabled: false, screenShareAudioActive: false, shareTransitioning: false,
                inputDevices: [], outputDevices: [], audioPlaybackBlocked: false,
                statusLabel: 'Group call ended.', supportRef: 'support-123',
            };
            component.groupCall = {
                state,
                state$: new BehaviorSubject(state),
                isOngoing: false,
                close: () => undefined,
            } as unknown as GroupCallFacade;
            component.selectedConversation = undefined;
            fixture.detectChanges();
            await fixture.whenStable();
            fixture.detectChanges();

            const railNotice = fixture.nativeElement.querySelector('.conversation-rail app-call-terminal-notice') as HTMLElement | null;
            const chatPanel = fixture.nativeElement.querySelector('.chat-panel') as HTMLElement;
            expect(getComputedStyle(chatPanel).display).toBe('none');
            expect(component.selectedConversation).toBeUndefined();
            expect(component.showGroupCallTerminalNotice(state)).toBe(true);
            expect(railNotice).not.toBeNull();
            expect(railNotice?.textContent || '').toContain('Group call ended.');
            expect(railNotice?.querySelector('[aria-label="Copy support reference"]')).not.toBeNull();
            expect(fixture.nativeElement.querySelectorAll('app-call-terminal-notice').length).toBe(1);
            const noticeSurface = railNotice?.querySelector('.call-terminal-notice') as HTMLElement | null;
            if (!railNotice || !noticeSurface) throw new Error('Rail terminal notice surface is missing');
            const railRect = (fixture.nativeElement.querySelector('.conversation-rail') as HTMLElement).getBoundingClientRect();
            const noticeRect = noticeSurface.getBoundingClientRect();
            expect(noticeRect.width).toBeGreaterThan(0);
            expect(noticeRect.left).toBeGreaterThanOrEqual(railRect.left);
            expect(noticeRect.right).toBeLessThanOrEqual(railRect.right);
            expect(noticeRect.right).toBeLessThanOrEqual(window.innerWidth);
        } finally {
            if (width) Object.defineProperty(window, 'innerWidth', width);
        }
    });

    it('renders the direct-call surface only before terminal phases', () => {
        expect(component.shouldRenderDirectCallSurface('idle')).toBe(false);
        expect(component.shouldRenderDirectCallSurface('ended')).toBe(false);
        expect(component.shouldRenderDirectCallSurface('error')).toBe(false);
        for (const phase of ['requesting', 'outgoing', 'incoming', 'connecting', 'active'] as const) {
            expect(component.shouldRenderDirectCallSurface(phase), `${phase} call surface should remain visible`).toBe(true);
        }
    });

    it('renders the recipient-offline explanation from authoritative absence in presence', () => {
        const call = { state: { phase: 'error', statusLabel: 'Call unavailable.', errorLabel: 'Call unavailable.' }, close: () => undefined } as unknown as CallFacade;
        const home = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { close: () => undefined } as DataProviderService, call);
        const selected: Conversation = { ...conversation('offline-peer'), kind: 'direct' };
        home.selectedConversation = selected;
        home.presenceReady = true;
        home.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'presence.snapshot', payload: { user_ids: [] } });

        expect(home.directCallProfile().status).toBe('Call unavailable: recipient is offline');
        home.presenceReady = false;
        expect(home.directCallProfile().status).toBe('Call unavailable.');
        home.ngOnDestroy();
    });

    it('tracks refreshed Home list views by stable domain identity', () => {
        const member: GroupMember = { userId: 'user-1', displayName: 'Member', role: 'member', visibleFromSequence: 1, joinedAt: '2026-01-01T00:00:00Z' };
        const peer: GroupCallPeer = { userID: 'user-1', deviceID: 'device-1' };
        const user: UserSearchResult = { id: 'user-1', display_name: 'Member', email: 'member@example.test' };
        const message: Message = { id: 'message-1', conversationId: 'conversation-1', senderId: 'user-1', clientMessageId: 'client-1', sequence: 1, body: 'Hello', createdAt: '2026-01-01T00:00:00Z' };

        expect(component.trackConversation(0, conversation('conversation-1'))).toBe('conversation-1');
        expect(component.trackUserResult(0, user)).toBe('user-1');
        expect(component.trackGroupMember(0, member)).toBe('user-1');
        expect(component.trackGroupPeer(0, peer)).toBe('user-1:device-1');
        expect(component.trackMessage(0, message)).toBe('user-1:client-1');
        const optimisticMessage = { ...message, id: 'pending:client-1', pending: true };
        expect(component.trackMessage(0, optimisticMessage)).toBe(component.trackMessage(0, message));
    });

    it('projects member actions by actor and target role, hiding owner and self actions', () => {
        const owner = { ...groupMember('owner', 1), displayName: 'Owner', role: 'owner' as const };
        const admin = { ...groupMember('admin', 1), displayName: 'Admin', role: 'admin' as const };
        const anotherAdmin = { ...groupMember('another-admin', 1), displayName: 'Another admin', role: 'admin' as const };
        const member = { ...groupMember('member', 1), displayName: 'Member', role: 'member' as const };
        const group = { ...groupConversation('permissions'), ownerId: owner.userId, members: [owner, admin, anotherAdmin, member] };
        component.selectedConversation = group;

        component.profile = { id: owner.userId } as Profile;
        expect(component.groupMemberActions(owner)).toEqual([]);
        expect(component.groupMemberActions(admin).map(action => action.id)).toEqual(['make-member', 'transfer-owner', 'remove-member']);
        expect(component.groupMemberActions(member).map(action => action.id)).toEqual(['make-admin', 'transfer-owner', 'remove-member']);
        expect(component.groupMemberActions(admin)[0].ariaLabel).toBe('Make Admin a member');
        expect(component.groupMemberActions(member)[0].ariaLabel).toBe('Make Member an admin');
        expect(component.groupMemberActions(member)[1].label).toBe('Transfer owner');
        expect(component.groupMemberActions(member)[2].label).toBe('Remove');

        component.profile = { id: admin.userId } as Profile;
        expect(component.groupMemberActions(owner)).toEqual([]);
        expect(component.groupMemberActions(admin)).toEqual([]);
        expect(component.groupMemberActions(anotherAdmin).map(action => action.id)).toEqual(['make-member', 'remove-member']);
        expect(component.groupMemberActions(member).map(action => action.id)).toEqual(['make-admin', 'remove-member']);

        component.profile = { id: member.userId } as Profile;
        expect(component.groupMemberActions(owner)).toEqual([]);
        expect(component.groupMemberActions(admin)).toEqual([]);
        expect(component.groupMemberActions(member)).toEqual([]);

        const ownerOnly = { ...groupConversation('owner-only'), ownerId: owner.userId, members: [owner] };
        component.selectedConversation = ownerOnly;
        component.profile = { id: owner.userId } as Profile;
        expect(component.groupMemberActions(ownerOnly.members[0])).toEqual([]);
    });

    it('dispatches only currently permitted group member actions to existing handlers', () => {
        const owner = { ...groupMember('owner', 1), displayName: 'Owner', role: 'owner' as const };
        const admin = { ...groupMember('admin', 1), displayName: 'Admin', role: 'admin' as const };
        const member = { ...groupMember('member', 1), displayName: 'Member', role: 'member' as const };
        component.selectedConversation = { ...groupConversation('actions'), ownerId: owner.userId, members: [owner, admin, member] };
        component.profile = { id: owner.userId } as Profile;
        const changeRole = vi.spyOn(component, 'changeMemberRole').mockReturnValue(undefined);
        const transfer = vi.spyOn(component, 'transferOwnership').mockReturnValue(undefined);
        const remove = vi.spyOn(component, 'removeGroupMember').mockReturnValue(undefined);

        component.performGroupMemberAction(member, 'make-admin');
        component.performGroupMemberAction(admin, 'make-member');
        component.performGroupMemberAction(member, 'transfer-owner');
        component.performGroupMemberAction(member, 'remove-member');
        expect(vi.mocked(changeRole).mock.calls).toEqual([[member.userId, 'admin'], [admin.userId, 'member']]);
        expect(transfer).toHaveBeenCalledTimes(1);
        expect(transfer).toHaveBeenCalledWith(member.userId);
        expect(remove).toHaveBeenCalledTimes(1);
        expect(remove).toHaveBeenCalledWith(member.userId);

        component.profile = { id: admin.userId } as Profile;
        component.performGroupMemberAction(member, 'transfer-owner');
        component.performGroupMemberAction(owner, 'remove-member');
        expect(transfer).toHaveBeenCalledTimes(1);
        expect(remove).toHaveBeenCalledTimes(1);
    });

    it('blocks all group mutation entry points while a role mutation is pending and releases the lock on completion', () => {
        const pendingMutation = new Subject<GroupConversation>();
        const completedMutation = new Subject<GroupConversation>();
        const owner = { ...groupMember('owner', 1), displayName: 'Owner', role: 'owner' as const };
        const member = { ...groupMember('member', 1), displayName: 'Member', role: 'member' as const };
        const group = { ...groupConversation('pending-role-change'), ownerId: owner.userId, members: [owner, member] };
        const changeGroupRole = vi.fn().mockName('changeGroupRole').mockReturnValueOnce(pendingMutation.asObservable()).mockReturnValueOnce(completedMutation.asObservable());
        const renameGroup = vi.fn().mockName('renameGroup');
        const addGroupMember = vi.fn().mockName('addGroupMember');
        const removeGroupMember = vi.fn().mockName('removeGroupMember');
        const transferGroupOwnership = vi.fn().mockName('transferGroupOwnership');
        const leaveGroup = vi.fn().mockName('leaveGroup');
        const deleteGroup = vi.fn().mockName('deleteGroup');
        const createGroup = vi.fn().mockName('createGroup');
        const history = vi.fn().mockName('history').mockReturnValue(EMPTY);
        const historyComponent = createHomeComponent({ changeGroupRole, renameGroup, addGroupMember, removeGroupMember, transferGroupOwnership, leaveGroup, deleteGroup, createGroup, history } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { close: () => undefined, send: vi.fn().mockName('send') } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.selectedConversation = group;
        historyComponent.profile = { id: owner.userId } as Profile;
        historyComponent.groupName = 'Pending rename';
        historyComponent.isCreatingGroup = true;
        historyComponent.selectedGroupMember = { id: 'another-member', display_name: 'Another member', email: 'another@example.test' };

        historyComponent.performGroupMemberAction(member, 'make-admin');
        expect(changeGroupRole).toHaveBeenCalledTimes(1);
        expect(changeGroupRole).toHaveBeenCalledWith(group.id, member.userId, 'admin');
        expect(historyComponent.groupLoading).toBe(true);

        historyComponent.performGroupMemberAction(member, 'make-admin');
        historyComponent.changeMemberRole(member.userId, 'member');
        historyComponent.renameGroup();
        historyComponent.addGroupMember();
        historyComponent.removeGroupMember(member.userId);
        historyComponent.transferOwnership(member.userId);
        historyComponent.leaveGroup();
        historyComponent.deleteGroup();
        historyComponent.createGroup();
        historyComponent.openGroupCreation();
        historyComponent.cancelGroupCreation();

        expect(changeGroupRole).toHaveBeenCalledTimes(1);
        expect(renameGroup).not.toHaveBeenCalled();
        expect(addGroupMember).not.toHaveBeenCalled();
        expect(removeGroupMember).not.toHaveBeenCalled();
        expect(transferGroupOwnership).not.toHaveBeenCalled();
        expect(leaveGroup).not.toHaveBeenCalled();
        expect(deleteGroup).not.toHaveBeenCalled();
        expect(createGroup).not.toHaveBeenCalled();
        expect(historyComponent.confirmation).toBeUndefined();
        expect(historyComponent.groupLoading).toBe(true);
        expect(historyComponent.selectedConversation?.id).toBe(group.id);
        expect(historyComponent.isCreatingGroup).toBe(true);
        expect(historyComponent.groupName).toBe('Pending rename');

        pendingMutation.error(new Error('deterministic completion'));
        expect(historyComponent.groupLoading).toBe(false);
        expect(historyComponent.groupError).toBe('Group changes could not be saved.');

        historyComponent.changeMemberRole(member.userId, 'admin');
        expect(changeGroupRole).toHaveBeenCalledTimes(2);
        expect(historyComponent.groupLoading).toBe(true);
        completedMutation.next({ ...group, members: [owner, { ...member, role: 'admin' }] });
        completedMutation.complete();
        expect(historyComponent.groupLoading).toBe(false);
        expect(historyComponent.groupError).toBe('');
        historyComponent.ngOnDestroy();
    });

    it('disables group member, add, rename, leave, and delete controls while a mutation is busy', () => {
        const owner = { ...groupMember('owner', 1), displayName: 'Owner', role: 'owner' as const };
        const member = { ...groupMember('member', 1), displayName: 'Member', role: 'member' as const };
        const group = { ...groupConversation('busy-controls'), ownerId: owner.userId, members: [owner, member] };
        vi.spyOn(TestBed.inject(AuthService), 'profile').mockReturnValue(of({ id: owner.userId, display_name: 'Owner' } as Profile));
        vi.spyOn(TestBed.inject(ConversationService), 'listHomeSnapshot').mockReturnValue(of({direct: [], groups: {items: [group], nextCursor: null}}));
        vi.spyOn(fixture.debugElement.injector.get(DataProviderService), 'getObservable').mockReturnValue(NEVER);
        component.selectedConversation = group;
        component.profile = { id: owner.userId } as Profile;
        component.showGroupManager = true;
        component.groupLoading = true;
        component.groupName = 'Busy group';
        component.selectedGroupMember = { id: 'another-member', display_name: 'Another member', email: 'another@example.test' };

        fixture.detectChanges();

        expect(fixture.debugElement.query(By.css('.group-settings-panel')).attributes['aria-busy']).toBe('true');
        const mutationButtons = fixture.debugElement.queryAll(By.css('.group-manager button:not([aria-label="Close group settings"])'))
            .map(button => button.nativeElement as HTMLButtonElement)
            .filter(button => ['Make Member an admin', 'Transfer ownership to Member', 'Remove Member', 'Add member', 'Save name', 'Leave group', 'Delete group'].includes(button.getAttribute('aria-label') || button.textContent?.trim() || ''));
        expect(mutationButtons.length).toBeGreaterThanOrEqual(7);
        expect(mutationButtons.every(button => button.disabled)).toBe(true);
    });

    it('replaces a selected conversation with group creation and selects the created group', () => {
        const created = groupConversation('created-group');
        const historyComponent = createHomeComponent({ history: () => of({ messages: [] }), createGroup: vi.fn().mockName('createGroup').mockReturnValue(of(created)) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.selectConversation(conversation('selected'));

        historyComponent.openGroupCreation();

        expect(historyComponent.selectedConversation).toBeUndefined();
        expect(historyComponent.isCreatingGroup).toBe(true);

        historyComponent.groupName = 'Created group';
        historyComponent.createGroup();

        expect(historyComponent.selectedConversation?.id).toBe(created.id);
        expect(historyComponent.isCreatingGroup).toBe(false);
    });

    it('only submits selected current contacts, at most fifteen, and resets the selection on cancel', () => {
        const createGroup = vi.fn().mockReturnValue(throwError(() => new Error('unavailable')));
        const home = createHomeComponent({createGroup} as unknown as ConversationService, {} as AuthService,
            {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {} as DataProviderService, {} as CallFacade);
        const contacts = Array.from({length: 16}, (_, index) => ({id: `contact-${index}`, display_name: `Contact ${index}`}));
        Object.defineProperty(home, 'organization', {value: {contacts: () => contacts, failed: () => false}});
        home.openGroupCreation();
        home.groupName = 'Plan';
        home.toggleInitialMember('unknown');
        for (const contact of contacts) home.toggleInitialMember(contact.id);
        home.createGroup();
        expect(createGroup).toHaveBeenCalledWith('Plan', contacts.slice(0, 15).map(contact => contact.id));
        contacts.shift();
        home.createGroup();
        expect(createGroup).toHaveBeenCalledTimes(1);
        home.cancelGroupCreation();
        home.openGroupCreation();
        home.groupName = 'Solo';
        home.createGroup();
        expect(createGroup).toHaveBeenLastCalledWith('Solo', []);
    });

    it('keeps group creation open when creation fails and clears it on cancel', () => {
        const historyComponent = createHomeComponent({ createGroup: () => throwError(() => new Error('unavailable')) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.openGroupCreation();
        historyComponent.groupName = 'Team';

        historyComponent.createGroup();

        expect(historyComponent.isCreatingGroup).toBe(true);
        expect(historyComponent.groupError).toBe('Could not create the group.');

        historyComponent.cancelGroupCreation();

        expect(historyComponent.isCreatingGroup).toBe(false);
        expect(historyComponent.groupName).toBe('');
    });

    it('hides quarantined private group data and never restores selection or draft after a newer navigation intent', () => {
        const selected = groupConversation('private-group');
        const other = conversation('other-conversation');
        const lookup = new Subject<GroupConversation>();
        const service = { getGroup: () => lookup.asObservable(), history: () => of({ messages: [] }) } as unknown as ConversationService;
        const facade = new HomeGroupAccessFacade(service);
        const home = createHomeComponent(service, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send: vi.fn().mockName('send'), close: vi.fn().mockName('close') } as unknown as DataProviderService, { close: vi.fn().mockName('close') } as unknown as CallFacade, undefined, undefined, facade);
        home.selectedConversation = selected;
        home.conversations.next([selected]);
        home.messages = [{ id: 'private', conversationId: selected.id, senderId: 'user-1', clientMessageId: 'client', sequence: 1, body: 'private', createdAt: '2026-01-01T00:00:00Z' }];
        home.draft = 'private draft';

        home.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: selected.id, membership_revision: 2, deleted: false } });
        expect(home.selectedConversation).toBeUndefined();
        expect(home.conversations.getValue()).toEqual([]);
        expect(home.messages).toEqual([]);
        expect(home.draft).toBe('');

        home.selectConversation(other);
        home.draft = 'new conversation draft';
        lookup.next({ ...selected, membershipRevision: 2 });
        lookup.complete();

        expect(home.selectedConversation?.id).toBe(other.id);
        expect(home.draft).toBe('new conversation draft');
        expect(home.conversations.getValue().map(item => item.id)).toContain(selected.id);
        home.ngOnDestroy();
    });

    it('uses the compact group-call quality selection and exposes an explicit connection retry', () => {
        const retryNow = vi.fn().mockName('retryNow');
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { retryNow } as unknown as DataProviderService, { close: () => undefined } as CallFacade);

        historyComponent.onGroupScreenQualityChange('2k');
        historyComponent.onGroupScreenQualityChange('unsupported');
        historyComponent.retryConnection();

        expect(historyComponent.groupScreenQuality).toBe('2k');
        expect(retryNow).toHaveBeenCalledTimes(1);
    });

    it('delegates group speaker selection to the call facade without choosing a peer audio element', () => {
        const selectOutputDevice = vi.fn().mockName('selectOutputDevice').mockResolvedValue(undefined);
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade, undefined, { selectOutputDevice } as unknown as GroupCallFacade);

        historyComponent.onGroupOutputDeviceChange('speaker-2');

        expect(selectOutputDevice).toHaveBeenCalledTimes(1);

        expect(selectOutputDevice).toHaveBeenCalledWith('speaker-2');
    });

    it('removes only the matching ongoing group-call facade and clears group management selection', () => {
        const directEnd = vi.fn().mockName('directEnd');
        const groupAbort = vi.fn().mockName('groupAbort').mockReturnValue(true);
        const removed = groupConversation('removed');
        const retained = groupConversation('retained');
        const groupCall = { isOngoing: true, state: { room: { conversation_id: removed.id } }, abort: groupAbort } as unknown as GroupCallFacade;
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { end: directEnd, close: () => undefined } as unknown as CallFacade, undefined, groupCall);
        historyComponent.selectedConversation = removed;
        historyComponent.conversations.next([removed, retained]);
        historyComponent.showGroupManager = true;
        historyComponent.groupCallMinimized = true;

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: removed.id, membership_revision: 2, deleted: true } });

        expect(groupAbort).toHaveBeenCalledTimes(1);

        expect(groupAbort).toHaveBeenCalledWith(removed.id);
        expect(directEnd).not.toHaveBeenCalled();
        expect(historyComponent.conversations.getValue().map(item => item.id)).toEqual([retained.id]);
        expect(historyComponent.selectedConversation).toBeUndefined();
        expect(historyComponent.showGroupManager).toBe(false);
        expect(historyComponent.groupCallMinimized).toBe(false);
    });

    it('does not ask an unrelated group call to abort when another group is removed', () => {
        const groupAbort = vi.fn().mockName('groupAbort').mockReturnValue(false);
        const active = groupConversation('active');
        const removed = groupConversation('removed');
        const groupCall = { isOngoing: true, state: { room: { conversation_id: active.id } }, abort: groupAbort } as unknown as GroupCallFacade;
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade, undefined, groupCall);
        historyComponent.conversations.next([active, removed]);

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: removed.id, membership_revision: 2, deleted: true } });

        expect(groupAbort).not.toHaveBeenCalled();
        expect(historyComponent.conversations.getValue().map(item => item.id)).toEqual([active.id]);
    });

    for (const action of ['leave', 'delete'] as const) {
        it(`reconciles a non-deleted revision advance before ${action} success with an authorized 404`, () => {
            const initial = groupConversation(`advanced-${action}`);
            const response = new Subject<void>();
            const lookup = new Subject<GroupConversation>();
            const getGroup = vi.fn().mockName('getGroup').mockReturnValueOnce(NEVER).mockReturnValueOnce(lookup.asObservable());
            const historyComponent = createHomeComponent({ leaveGroup: () => response.asObservable(), deleteGroup: () => response.asObservable(), getGroup } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { close: () => undefined } as DataProviderService, { close: () => undefined } as CallFacade);
            const groupAccess = (historyComponent as unknown as {
                groupAccess: HomeGroupAccessFacade;
            }).groupAccess;
            historyComponent.selectedConversation = initial;
            historyComponent.conversations.next([initial]);

            confirmDeparture(historyComponent, action);
            historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: initial.id, membership_revision: 2, deleted: false } });
            response.next();
            response.complete();
            expect(historyComponent.conversations.getValue()).toEqual([]);
            expect(getGroup).toHaveBeenCalledTimes(2);
            lookup.error(new GroupProjectionNotFoundError());
            expect(historyComponent.conversations.getValue()).toEqual([]);
            expect(historyComponent.selectedConversation).toBeUndefined();
            historyComponent.ngOnDestroy();
        });

        it(`retains an equal-revision rejoin tombstone after ${action} completion`, () => {
            const initial = groupConversation(`equal-${action}`);
            const rejoined = { ...initial, membershipRevision: 3 };
            const response = new Subject<void>();
            const historyComponent = createHomeComponent({ leaveGroup: () => response.asObservable(), deleteGroup: () => response.asObservable(), getGroup: () => of(rejoined), history: () => of({ messages: [] }) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send: () => true, close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
            const groupAccess = (historyComponent as unknown as {
                groupAccess: HomeGroupAccessFacade;
            }).groupAccess;
            historyComponent.selectedConversation = initial;
            historyComponent.conversations.next([initial]);
            confirmDeparture(historyComponent, action);
            historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: initial.id, membership_revision: 2, deleted: true } });
            historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: initial.id, membership_revision: 3, deleted: false } });
            response.next();
            response.complete();
            historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: initial.id, membership_revision: 3, deleted: true } });
            expect(historyComponent.conversations.getValue()).toEqual([rejoined]);
            historyComponent.ngOnDestroy();
        });

        it(`does not apply a delayed ${action} reconciliation over a newer rejoin`, () => {
            const initial = groupConversation(`lookup-${action}`);
            const rejoined = { ...initial, membershipRevision: 3, name: 'Rejoined' };
            const response = new Subject<void>();
            const lookup = new Subject<GroupConversation>();
            const getGroup = vi.fn().mockName('getGroup').mockReturnValueOnce(NEVER).mockReturnValueOnce(lookup.asObservable()).mockReturnValueOnce(of(rejoined));
            const historyComponent = createHomeComponent({ leaveGroup: () => response.asObservable(), deleteGroup: () => response.asObservable(), getGroup, history: () => of({ messages: [] }) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send: () => true, close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
            historyComponent.selectedConversation = initial;
            historyComponent.conversations.next([initial]);
            confirmDeparture(historyComponent, action);
            historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: initial.id, membership_revision: 2, deleted: false } });
            response.next();
            response.complete();
            historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: initial.id, membership_revision: 3, deleted: false } });
            lookup.error(new Error('forbidden'));
            expect(historyComponent.conversations.getValue()).toEqual([rejoined]);
            expect(historyComponent.groupMembershipRefreshError).toBe('');
            historyComponent.ngOnDestroy();
        });

        it(`does not overwrite a newer rejoin with a delayed ${action} reconciliation 200`, () => {
            const initial = groupConversation(`lookup-200-${action}`);
            const stale = { ...initial, membershipRevision: 2, name: 'Stale' };
            const rejoined = { ...initial, membershipRevision: 3, name: 'Rejoined' };
            const response = new Subject<void>();
            const lookup = new Subject<GroupConversation>();
            const getGroup = vi.fn().mockName('getGroup').mockReturnValueOnce(NEVER).mockReturnValueOnce(lookup.asObservable()).mockReturnValueOnce(of(rejoined));
            const historyComponent = createHomeComponent({ leaveGroup: () => response.asObservable(), deleteGroup: () => response.asObservable(), getGroup, history: () => of({ messages: [] }) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send: () => true, close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
            historyComponent.selectedConversation = initial;
            historyComponent.conversations.next([initial]);
            confirmDeparture(historyComponent, action);
            historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: initial.id, membership_revision: 2, deleted: false } });
            response.next();
            response.complete();
            historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: initial.id, membership_revision: 3, deleted: false } });
            lookup.next(stale);
            lookup.complete();
            expect(historyComponent.conversations.getValue()).toEqual([rejoined]);
            historyComponent.ngOnDestroy();
        });

        it(`upserts a current authorized projection after ${action} success, without removing it on refresh failure`, () => {
            const initial = groupConversation(`refresh-${action}`);
            const refreshed = { ...initial, membershipRevision: 2, name: 'Current membership' };
            const response = new Subject<void>();
            const lookup = new Subject<GroupConversation>();
            const getGroup = vi.fn().mockName('getGroup').mockReturnValueOnce(NEVER).mockReturnValueOnce(lookup.asObservable());
            const historyComponent = createHomeComponent({ leaveGroup: () => response.asObservable(), deleteGroup: () => response.asObservable(), getGroup, history: () => of({ messages: [] }) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send: () => true, close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
            historyComponent.selectedConversation = initial;
            historyComponent.conversations.next([initial]);
            confirmDeparture(historyComponent, action);
            historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: initial.id, membership_revision: 2, deleted: false } });
            response.next();
            response.complete();
            lookup.next(refreshed);
            lookup.complete();
            expect(historyComponent.conversations.getValue()).toEqual([refreshed]);
            expect(historyComponent.selectedConversation).toEqual(refreshed);
            historyComponent.ngOnDestroy();
        });

        it(`quarantines selected private content and actions through pending and failed ${action} reconciliation, then restores an authorized equal-revision 200`, async () => {
            const initial = groupConversation(`error-${action}`);
            const response = new Subject<void>();
            const preDepartureLookup = new Subject<GroupConversation>();
            const lookup = new Subject<GroupConversation>();
            const retry = new Subject<GroupConversation>();
            const service = TestBed.inject(ConversationService);
            vi.spyOn(TestBed.inject(AuthService), 'profile').mockReturnValue(of({ id: 'user-1', display_name: 'Member' } as Profile));
            vi.spyOn(service, 'listHomeSnapshot').mockReturnValue(of({direct: [], groups: {items: [initial], nextCursor: null}}));
            vi.spyOn(service, 'history').mockReturnValue(of({ messages: [] }));
            vi.spyOn(service, 'getGroup').mockReturnValueOnce(preDepartureLookup.asObservable()).mockReturnValueOnce(lookup.asObservable()).mockReturnValueOnce(retry.asObservable());
            vi.spyOn(service, 'leaveGroup').mockReturnValue(response.asObservable());
            vi.spyOn(service, 'deleteGroup').mockReturnValue(response.asObservable());
            const dataProvider = fixture.debugElement.injector.get(DataProviderService);
            const connectionStates = new Subject<ConnectionState>();
            vi.spyOn(dataProvider, 'getObservable').mockReturnValue(NEVER);
            vi.spyOn(dataProvider, 'connectionStateChanges', 'get').mockReturnValue(connectionStates.asObservable());
            fixture.detectChanges();
            const historyComponent = component;
            historyComponent.selectConversation(initial);
            historyComponent.socketReady = true;
            historyComponent.draft = 'Private draft';
            historyComponent.messages = [{ id: 'private-message', conversationId: initial.id, senderId: 'user-1', clientMessageId: 'private-client', sequence: 1, body: 'Private content', createdAt: '2026-01-01T00:00:00Z' }];
            historyComponent.showGroupManager = true;
            confirmDeparture(historyComponent, action);
            historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: initial.id, membership_revision: 2, deleted: false } });
            response.next();
            response.complete();
            await Promise.resolve();
            await new Promise<void>(resolve => setTimeout(resolve, 0));
            fixture.detectChanges();
            fixture.detectChanges();
            expect(historyComponent.conversations.getValue()).toEqual([]);
            expect(historyComponent.selectedConversation).toBeUndefined();
            expect(historyComponent.messages).toEqual([]);
            expect(historyComponent.draft).toBe('');
            expect(historyComponent.showGroupManager).toBe(false);
            expect(fixture.debugElement.query(By.css('.person-option'))).toBeNull();
            expect(fixture.debugElement.query(By.css('.message-history'))).toBeNull();
            expect(fixture.debugElement.query(By.css('.group-manager'))).toBeNull();
            expect((fixture.debugElement.query(By.css('.composer textarea')).nativeElement as HTMLTextAreaElement).disabled).toBe(true);
            preDepartureLookup.next({ ...initial, membershipRevision: 2 });
            preDepartureLookup.complete();
            fixture.detectChanges();
            expect(historyComponent.conversations.getValue()).toEqual([]);
            lookup.error(new Error('unavailable'));
            fixture.detectChanges();
            fixture.detectChanges();
            expect(historyComponent.conversations.getValue()).toEqual([]);
            expect(historyComponent.selectedConversation).toBeUndefined();
            expect(historyComponent.departedGroupRefreshFailed).toBe(true);
            const alert = fixture.debugElement.query(By.css('app-notice [role="alert"]'));
            expect(alert.nativeElement.textContent).toContain('hidden until access is verified');
            expect(fixture.debugElement.query(By.css('.workspace.conversation-open'))).not.toBeNull();
            expect((fixture.debugElement.query(By.css('.composer textarea')).nativeElement as HTMLTextAreaElement).disabled).toBe(true);
            (alert.query(By.css('button')).nativeElement as HTMLButtonElement).click();
            retry.next({ ...initial, membershipRevision: 2, name: 'Authorized again' });
            retry.complete();
            await new Promise<void>(resolve => setTimeout(resolve, 0));
            connectionStates.next('ready');
            fixture.detectChanges();
            fixture.detectChanges();
            expect(historyComponent.conversations.getValue().map(item => item.id)).toEqual([initial.id]);
            expect(historyComponent.selectedConversation?.id).toBe(initial.id);
            expect(historyComponent.departedGroupRefreshFailed).toBe(false);
            expect(fixture.debugElement.query(By.css('.workspace.conversation-open'))).not.toBeNull();
            expect((fixture.debugElement.query(By.css('.composer textarea')).nativeElement as HTMLTextAreaElement).disabled).toBe(false);
        });

        it(`cancels an in-flight ${action} reconciliation on destroy`, () => {
            const initial = groupConversation(`cancel-${action}`);
            const response = new Subject<void>();
            const lookup = new Subject<GroupConversation>();
            const getGroup = vi.fn().mockName('getGroup').mockReturnValueOnce(NEVER).mockReturnValueOnce(lookup.asObservable());
            const historyComponent = createHomeComponent({ leaveGroup: () => response.asObservable(), deleteGroup: () => response.asObservable(), getGroup } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { close: () => undefined } as DataProviderService, { close: () => undefined } as CallFacade);
            const groupAccess = (historyComponent as unknown as {
                groupAccess: HomeGroupAccessFacade;
            }).groupAccess;
            historyComponent.selectedConversation = initial;
            historyComponent.conversations.next([initial]);
            confirmDeparture(historyComponent, action);
            historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: initial.id, membership_revision: 2, deleted: false } });
            response.next();
            response.complete();
            expect(lookup.observed).toBe(true);
            historyComponent.ngOnDestroy();
            groupAccess.ngOnDestroy();
            expect(lookup.observed).toBe(false);
        });

        it(`keeps a revision-3 rejoin after delayed ${action} success`, () => {
            const initial = groupConversation(`delayed-${action}`);
            const rejoined = { ...initial, membershipRevision: 3, name: 'Rejoined' };
            const response = new Subject<void>();
            const request = vi.fn().mockName(action).mockReturnValue(response.asObservable());
            const historyComponent = createHomeComponent({ leaveGroup: request, deleteGroup: request, getGroup: () => of(rejoined), history: () => of({ messages: [] }) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send: vi.fn().mockName('send').mockReturnValue(true), close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
            historyComponent.selectedConversation = initial;
            historyComponent.conversations.next([initial]);
            historyComponent.showGroupManager = true;

            confirmDeparture(historyComponent, action);
            expect(request).toHaveBeenCalledTimes(1);
            expect(request).toHaveBeenCalledWith(initial.id);
            expect(historyComponent.groupLoading).toBe(true);

            historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: initial.id, membership_revision: 2, deleted: true } });
            historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: initial.id, membership_revision: 3, deleted: false } });
            historyComponent.selectConversation(rejoined);
            historyComponent.showGroupManager = true;
            response.next();
            response.complete();

            expect(historyComponent.conversations.getValue()).toEqual([rejoined]);
            expect(historyComponent.selectedConversation).toEqual(rejoined);
            expect(historyComponent.showGroupManager).toBe(true);
            expect(historyComponent.groupLoading).toBe(false);
            historyComponent.ngOnDestroy();
        });

        it(`removes the group on ordinary ${action} success without a newer membership`, () => {
            const group = groupConversation(`ordinary-${action}`);
            const rejoined = { ...group, membershipRevision: 3 };
            const response = new Subject<void>();
            const request = vi.fn().mockName(action).mockReturnValue(response.asObservable());
            const historyComponent = createHomeComponent({ leaveGroup: request, deleteGroup: request, getGroup: () => of(rejoined) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { close: () => undefined } as DataProviderService, { close: () => undefined } as CallFacade);
            historyComponent.selectedConversation = group;
            historyComponent.conversations.next([group]);
            historyComponent.showGroupManager = true;

            confirmDeparture(historyComponent, action);
            expect(historyComponent.conversations.getValue()).toEqual([group]);
            response.next();
            response.complete();

            expect(historyComponent.conversations.getValue()).toEqual([]);
            expect(historyComponent.selectedConversation).toBeUndefined();
            expect(historyComponent.showGroupManager).toBe(false);
            expect(historyComponent.groupLoading).toBe(false);

            // The server's removal event may arrive after HTTP success; neither may mask a later rejoin.
            historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: group.id, membership_revision: 2, deleted: true } });
            expect(historyComponent.conversations.getValue()).toEqual([]);
            historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: group.id, membership_revision: 3, deleted: false } });
            expect(historyComponent.conversations.getValue()).toEqual([rejoined]);
            historyComponent.ngOnDestroy();
        });

        it(`does not close another group's settings when delayed ${action} succeeds`, () => {
            const departing = groupConversation(`departing-${action}`);
            const other = groupConversation(`other-${action}`);
            const response = new Subject<void>();
            const request = vi.fn().mockName(action).mockReturnValue(response.asObservable());
            const historyComponent = createHomeComponent({ leaveGroup: request, deleteGroup: request } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { close: () => undefined } as DataProviderService, { close: () => undefined } as CallFacade);
            historyComponent.selectedConversation = departing;
            historyComponent.conversations.next([departing, other]);
            confirmDeparture(historyComponent, action);

            historyComponent.selectedConversation = other;
            historyComponent.showGroupManager = true;
            historyComponent.groupError = 'Other group error';
            response.next();
            response.complete();

            expect(request).toHaveBeenCalledTimes(1);

            expect(request).toHaveBeenCalledWith(departing.id);
            expect(historyComponent.conversations.getValue()).toEqual([other]);
            expect(historyComponent.selectedConversation).toBe(other);
            expect(historyComponent.showGroupManager).toBe(true);
            expect(historyComponent.groupError).toBe('Other group error');
            historyComponent.ngOnDestroy();
        });

        it(`does not show ${action}'s delayed failure in another group's settings`, () => {
            const departing = groupConversation(`failed-departure-${action}`);
            const other = groupConversation(`unrelated-${action}`);
            const response = new Subject<void>();
            const historyComponent = createHomeComponent({ leaveGroup: () => response.asObservable(), deleteGroup: () => response.asObservable() } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { close: () => undefined } as DataProviderService, { close: () => undefined } as CallFacade);
            historyComponent.selectedConversation = departing;
            historyComponent.conversations.next([departing, other]);
            confirmDeparture(historyComponent, action);
            historyComponent.selectedConversation = other;
            historyComponent.showGroupManager = true;
            historyComponent.groupError = 'Other group error';
            response.error(new Error('Departure failed'));
            expect(historyComponent.selectedConversation).toBe(other);
            expect(historyComponent.showGroupManager).toBe(true);
            expect(historyComponent.groupError).toBe('Other group error');
            expect(historyComponent.groupLoading).toBe(false);
            historyComponent.ngOnDestroy();
        });
    }

    it('keeps retry visible until every failed departure has been reconciled', () => {
        const first = groupConversation('first-departure');
        const second = groupConversation('second-departure');
        const firstLeave = new Subject<void>();
        const secondLeave = new Subject<void>();
        const firstLookup = new Subject<GroupConversation>();
        const secondLookup = new Subject<GroupConversation>();
        const firstRetry = new Subject<GroupConversation>();
        const secondRetry = new Subject<GroupConversation>();
        const lookupCalls = new Map<string, number>();
        const historyComponent = createHomeComponent({
            leaveGroup: (id: string) => id === first.id ? firstLeave.asObservable() : secondLeave.asObservable(),
            getGroup: (id: string) => {
                const count = lookupCalls.get(id) || 0;
                lookupCalls.set(id, count + 1);
                if (count === 0)
                    return NEVER;
                return (id === first.id ? [firstLookup, firstRetry] : [secondLookup, secondRetry])[count - 1].asObservable();
            },
            list: () => EMPTY,
        } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { close: () => undefined } as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.selectedConversation = first;
        historyComponent.conversations.next([first, second]);
        confirmDeparture(historyComponent, 'leave');
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: first.id, membership_revision: 2, deleted: false } });
        firstLeave.next();
        firstLeave.complete();
        firstLookup.error(new HttpErrorResponse({ status: 500 }));
        expect(historyComponent.groupMembershipRefreshErrorConversationID).toBe(first.id);
        expect(historyComponent.groupRefreshStatusVisible()).toBe(true);

        historyComponent.selectedConversation = second;
        confirmDeparture(historyComponent, 'leave');
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: second.id, membership_revision: 2, deleted: false } });
        secondLeave.next();
        secondLeave.complete();
        secondLookup.error(new HttpErrorResponse({ status: 500 }));
        expect(historyComponent.departedGroupRefreshFailed).toBe(true);

        historyComponent.refreshChats();
        secondRetry.error(new GroupProjectionNotFoundError());
        expect(historyComponent.departedGroupRefreshFailed).toBe(true);
        expect(historyComponent.groupRefreshStatusVisible()).toBe(true);
        firstRetry.error(new GroupProjectionNotFoundError());
        expect(historyComponent.departedGroupRefreshFailed).toBe(false);
        expect(historyComponent.groupRefreshStatusVisible()).toBe(false);
        expect(historyComponent.conversations.getValue()).toEqual([]);
        historyComponent.ngOnDestroy();
    });

    it('keeps a retry visible when a newer membership event returns a stale projection during departure reconciliation', () => {
        const group = groupConversation('stale-departure-reconciliation');
        const departure = new Subject<void>();
        const earlierEventLookup = new Subject<GroupConversation>();
        const departureLookup = new Subject<GroupConversation>();
        const newerEventLookup = new Subject<GroupConversation>();
        const getGroup = vi.fn().mockName('getGroup').mockReturnValueOnce(earlierEventLookup).mockReturnValueOnce(departureLookup).mockReturnValueOnce(newerEventLookup);
        const historyComponent = createHomeComponent({ leaveGroup: () => departure.asObservable(), getGroup } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { close: () => undefined } as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.selectedConversation = group;
        historyComponent.conversations.next([group]);
        confirmDeparture(historyComponent, 'leave');
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: group.id, membership_revision: 2, deleted: false } });
        departure.next();
        departure.complete();
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: group.id, membership_revision: 3, deleted: false } });
        departureLookup.next({ ...group, membershipRevision: 2 });
        departureLookup.complete();
        newerEventLookup.next({ ...group, membershipRevision: 2 });
        newerEventLookup.complete();
        earlierEventLookup.next({ ...group, membershipRevision: 2 });
        earlierEventLookup.complete();

        expect(historyComponent.conversations.getValue()).toEqual([]);
        expect(historyComponent.selectedConversation).toBeUndefined();
        expect(historyComponent.departedGroupRefreshFailed).toBe(true);
        expect(historyComponent.groupRefreshStatusVisible()).toBe(true);
        historyComponent.ngOnDestroy();
    });

    it('cancels an in-flight membership-event projection lookup on Home destruction', () => {
        const group = groupConversation('event-lookup-teardown');
        const lookup = new Subject<GroupConversation>();
        const historyComponent = createHomeComponent({ getGroup: () => lookup.asObservable() } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { close: () => undefined } as DataProviderService, { close: () => undefined } as CallFacade);
        const groupAccess = (historyComponent as unknown as {
            groupAccess: HomeGroupAccessFacade;
        }).groupAccess;
        historyComponent.selectedConversation = group;
        historyComponent.conversations.next([group]);
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: group.id, membership_revision: 2, deleted: false } });
        expect(lookup.observed).toBe(true);
        historyComponent.ngOnDestroy();
        groupAccess.ngOnDestroy();
        expect(lookup.observed).toBe(false);
        lookup.next({ ...group, membershipRevision: 2 });
        expect(historyComponent.conversations.getValue()).toEqual([]);
    });

    it('times out an unresolved departure lookup while keeping private content hidden and retry visible', fakeAsync(async () => {
        const group = groupConversation('pending-departure');
        const departure = new Subject<void>();
        const historyComponent = createHomeComponent({ leaveGroup: () => departure.asObservable(), getGroup: () => NEVER } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { close: () => undefined } as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.selectedConversation = group;
        historyComponent.conversations.next([group]);
        confirmDeparture(historyComponent, 'leave');
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: group.id, membership_revision: 2, deleted: false } });
        departure.next();
        departure.complete();
        expect(historyComponent.departedGroupRefreshPending).toBe(true);
        expect(historyComponent.groupRefreshStatusVisible()).toBe(true);
        expect(historyComponent.selectedConversation).toBeUndefined();
        expect(historyComponent.conversations.getValue()).toEqual([]);
        await tick(10001);
        expect(historyComponent.departedGroupRefreshPending).toBe(false);
        expect(historyComponent.departedGroupRefreshFailed).toBe(true);
        expect(historyComponent.groupRefreshStatusVisible()).toBe(true);
        historyComponent.ngOnDestroy();
    }));

    for (const invalidProjection of ['wrong-id', 'stale-revision'] as const) {
        it(`quarantines a selected group when a membership event returns a ${invalidProjection} 200`, () => {
            const group = groupConversation(`invalid-${invalidProjection}`);
            const lookup = new Subject<GroupConversation>();
            const historyComponent = createHomeComponent({ getGroup: () => lookup.asObservable() } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { close: () => undefined } as DataProviderService, { close: () => undefined } as CallFacade);
            historyComponent.selectedConversation = group;
            historyComponent.conversations.next([group]);
            historyComponent.showGroupManager = true;
            historyComponent.messages = [{ id: 'private', conversationId: group.id, senderId: 'sender', clientMessageId: 'private', sequence: 1, body: 'Private', createdAt: '2026-01-01T00:00:00Z' }];
            historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: group.id, membership_revision: 2, deleted: false } });
            lookup.next(invalidProjection === 'wrong-id' ? { ...group, id: 'other-group', membershipRevision: 2 } : group);
            lookup.complete();
            expect(historyComponent.conversations.getValue()).toEqual([]);
            expect(historyComponent.selectedConversation).toBeUndefined();
            expect(historyComponent.messages).toEqual([]);
            expect(historyComponent.showGroupManager).toBe(false);
            expect(historyComponent.departedGroupRefreshFailed).toBe(true);
            historyComponent.ngOnDestroy();
        });
    }

    it('quarantines a selected group when an authorized 200 contains a malformed projection', () => {
        const group = groupConversation('malformed-group-projection');
        const lookup = new Subject<GroupConversation>();
        const historyComponent = createHomeComponent({ getGroup: () => lookup.asObservable() } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { close: () => undefined } as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.selectedConversation = group;
        historyComponent.conversations.next([group]);
        historyComponent.messages = [{ id: 'private', conversationId: group.id, senderId: 'sender', clientMessageId: 'private', sequence: 1, body: 'Private', createdAt: '2026-01-01T00:00:00Z' }];
        historyComponent.showGroupManager = true;
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: group.id, membership_revision: 2, deleted: false } });
        lookup.error(new InvalidGroupProjectionError());
        expect(historyComponent.selectedConversation).toBeUndefined();
        expect(historyComponent.conversations.getValue()).toEqual([]);
        expect(historyComponent.messages).toEqual([]);
        expect(historyComponent.showGroupManager).toBe(false);
        expect(historyComponent.departedGroupRefreshFailed).toBe(true);
        expect(historyComponent.groupRefreshStatusVisible()).toBe(true);
        historyComponent.ngOnDestroy();
    });

    it('preserves a known authorized group and its selection when Refresh chats receives a malformed group list', () => {
        const group = groupConversation('malformed-list-refresh');
        const list = vi.fn().mockName('list').mockReturnValue(throwError(() => new InvalidGroupProjectionError()));
        const home = createHomeComponent({ list } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { close: () => undefined } as DataProviderService, { close: () => undefined } as CallFacade);
        home.conversations.next([group]);
        home.selectedConversation = group;
        home.messages = [{ id: 'private-message', conversationId: group.id, senderId: 'user-1', clientMessageId: 'private-client', sequence: 1, body: 'Still authorized', createdAt: '2026-01-01T00:00:00Z' }];

        home.refreshChats();

        expect(list).toHaveBeenCalledTimes(1);
        expect(home.conversations.getValue()).toEqual([group]);
        expect(home.selectedConversation).toBe(group);
        expect(home.messages.map(message => message.body)).toEqual(['Still authorized']);
        home.ngOnDestroy();
    });

    it('fences delayed membership and conversation-created lookups, then permits a newer membership revision', () => {
        const initial = { ...groupConversation('projection-fence-get'), members: [groupMember('user-1', 1)] };
        const membershipLookup = new Subject<GroupConversation>();
        const createdLookup = new Subject<GroupConversation>();
        const rejoinLookup = new Subject<GroupConversation>();
        const getGroup = vi.fn().mockName('getGroup').mockReturnValueOnce(membershipLookup.asObservable()).mockReturnValueOnce(createdLookup.asObservable()).mockReturnValueOnce(rejoinLookup.asObservable());
        const historyComponent = createHomeComponent({ getGroup, list: () => EMPTY, history: () => of({ messages: [] }) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send: vi.fn().mockName('send').mockReturnValue(true), close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.profile = { id: 'user-1' } as Profile;
        historyComponent.selectedConversation = initial;
        historyComponent.conversations.next([initial]);
        historyComponent.showGroupManager = true;

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: initial.id, membership_revision: 2, deleted: false } });
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.created', payload: { conversation_id: initial.id } });
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: initial.id, membership_revision: 3, deleted: true } });

        membershipLookup.next({ ...initial, membershipRevision: 2, name: 'Old membership lookup' });
        membershipLookup.complete();
        createdLookup.next({ ...initial, membershipRevision: 2, name: 'Old conversation-created lookup' });
        createdLookup.complete();
        expect(historyComponent.conversations.getValue()).toEqual([]);
        expect(historyComponent.selectedConversation).toBeUndefined();
        expect(historyComponent.showGroupManager).toBe(false);
        expect(historyComponent.groupSelected).toBeUndefined();
        expect(historyComponent.canManageGroup()).toBe(false);

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: initial.id, membership_revision: 4, deleted: false } });
        expect(getGroup).toHaveBeenCalledTimes(2);
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: initial.id, membership_revision: 5, deleted: false } });
        rejoinLookup.next({ ...initial, name: 'Rejoined at a newer revision', membershipRevision: 5 });
        rejoinLookup.complete();

        expect(historyComponent.conversations.getValue().map(item => item.id)).toEqual([initial.id]);
        const rejoined = historyComponent.conversations.getValue()[0];
        expect(rejoined.kind === 'group' && rejoined.membershipRevision).toBe(5);
        historyComponent.selectConversation(rejoined);
        historyComponent.toggleGroupManager();
        expect(historyComponent.canManageGroup()).toBe(true);
        historyComponent.ngOnDestroy();
    });

    it('rejects stale mutation and conversation-list projections after a newer removal', () => {
        const owner = groupMember('user-1', 1);
        const selected = { ...groupConversation('projection-fence-mutation-list'), members: [owner] };
        const mutation = new Subject<GroupConversation>();
        const staleList = new Subject<Conversation[]>();
        const remaining = conversation('still-authorized');
        const list = vi.fn().mockName('list').mockReturnValueOnce(staleList.asObservable()).mockReturnValueOnce(of([selected, remaining]));
        const historyComponent = createHomeComponent({ renameGroup: () => mutation.asObservable(), list } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send: vi.fn().mockName('send').mockReturnValue(true), close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.profile = { id: owner.userId } as Profile;
        historyComponent.selectedConversation = selected;
        historyComponent.conversations.next([selected]);
        historyComponent.showGroupManager = true;
        historyComponent.groupName = 'Pending rename';

        historyComponent.renameGroup();
        historyComponent.refreshChats();
        expect(historyComponent.groupLoading).toBe(true);
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: selected.id, membership_revision: 2, deleted: true } });

        mutation.next({ ...selected, name: 'Late mutation response', membershipRevision: 1 });
        mutation.complete();
        staleList.next([selected, remaining]);
        staleList.complete();

        expect(list).toHaveBeenCalledTimes(2);
        expect(historyComponent.conversations.getValue().map(item => item.id)).toEqual([remaining.id]);
        expect(historyComponent.selectedConversation).toBeUndefined();
        expect(historyComponent.groupSelected).toBeUndefined();
        expect(historyComponent.showGroupManager).toBe(false);
        expect(historyComponent.canManageGroup()).toBe(false);
        expect(historyComponent.groupLoading).toBe(false);
        historyComponent.ngOnDestroy();
    });

    it('ignores history from a conversation that is no longer selected', () => {
        const firstHistory = new Subject<MessageHistory>();
        const secondHistory = new Subject<MessageHistory>();
        const history = vi.fn().mockName('history').mockReturnValueOnce(firstHistory.asObservable()).mockReturnValueOnce(secondHistory.asObservable());
        const historyComponent = createHomeComponent({ history } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade);
        const firstConversation = conversation('first');
        const secondConversation = conversation('second');

        historyComponent.selectConversation(firstConversation);
        historyComponent.selectConversation(secondConversation);
        firstHistory.next({ messages: [{ id: 'stale', conversationId: 'first', senderId: 'user-1', clientMessageId: 'stale', sequence: 1, body: 'stale message', createdAt: '2026-01-01T00:00:00Z' }] });
        firstHistory.complete();
        secondHistory.next({ messages: [{ id: 'current', conversationId: 'second', senderId: 'user-2', clientMessageId: 'current', sequence: 1, body: 'current message', createdAt: '2026-01-01T00:00:00Z' }] });
        secondHistory.complete();

        expect(historyComponent.selectedConversation?.id).toBe('second');
        expect(historyComponent.messages.map(message => message.id)).toEqual(['current']);
        expect(historyComponent.isHistoryLoading).toBe(false);
    });

    it('retains a realtime message received while selected history is loading', () => {
        const history = new Subject<MessageHistory>();
        const historyComponent = createHomeComponent({ history: () => history.asObservable() } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send: vi.fn().mockName('send').mockReturnValue(true), close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
        const selected = conversation('selected');

        historyComponent.selectConversation(selected);
        historyComponent.handleSocketEvent({
            version: WEBSOCKET_PROTOCOL_VERSION,
            type: 'message.created',
            payload: { id: 'live', conversation_id: selected.id, sender_id: 'user-2', client_message_id: 'live', sequence: 2, body: 'Live message', created_at: '2026-01-02T00:00:00Z' },
        });
        history.next({ messages: [{ id: 'history', conversationId: selected.id, senderId: 'user-1', clientMessageId: 'history', sequence: 1, body: 'Historic message', createdAt: '2026-01-01T00:00:00Z' }] });
        history.complete();

        expect(historyComponent.messages.map(message => message.id)).toEqual(['history', 'live']);
        historyComponent.ngOnDestroy();
    });

    it('reorders a background conversation and increments its unread count', () => {
        const historyComponent = createHomeComponent({ history: () => of({ messages: [{ id: 'background-message', conversationId: 'background', senderId: 'user-background', clientMessageId: 'background-message', sequence: 1, body: 'New message', createdAt: '2026-01-02T00:00:00Z' }] }) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send: vi.fn().mockName('send').mockReturnValue(true), close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
        const selected = conversation('selected');
        const background = conversation('background');
        historyComponent.selectedConversation = selected;
        historyComponent.conversations.next([selected, background]);
        historyComponent.socketReady = true;

        historyComponent.handleSocketEvent({
            version: WEBSOCKET_PROTOCOL_VERSION,
            type: 'message.created',
            payload: { id: 'message-1', conversation_id: 'background', sender_id: 'user-2', client_message_id: 'message-1', sequence: 1, body: 'New message', created_at: '2026-01-02T00:00:00Z' },
        });

        expect(historyComponent.conversations.getValue().map(item => item.id)).toEqual(['background', 'selected']);
        expect(historyComponent.conversations.getValue()[0].unreadCount).toBe(1);
        expect(historyComponent.conversations.getValue()[0].lastMessageAt).toBe('2026-01-02T00:00:00Z');

        historyComponent.profile = {id: 'user-me'} as Profile;
        historyComponent.selectConversation(historyComponent.conversations.getValue()[0]);

        expect(historyComponent.conversations.getValue()[0].unreadCount).toBe(0);
        expect(historyComponent.unreadMessageID).toBe('background-message');
        historyComponent.closeConversation();
        expect(historyComponent.unreadMessageID).toBeUndefined();
    });

    it('restores a saved conversation after the conversation list loads', () => {
        const savedConversation = conversation('saved');
        const historyComponent = createHomeComponent({ history: () => of({ messages: [] }) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade);
        window.localStorage.setItem('zwei_selected_conversation', savedConversation.id);

        (historyComponent as unknown as {
            restoreSelectedConversation(conversations: Conversation[]): void;
        }).restoreSelectedConversation([savedConversation]);

        expect(historyComponent.selectedConversation?.id).toBe(savedConversation.id);
        expect(window.localStorage.getItem('zwei_selected_conversation')).toBe(savedConversation.id);
    });

    it('restores a saved conversation without minimizing a call that became active while the initial list was pending', () => {
        const savedConversation = conversation('saved-during-call');
        const pendingConversations = new Subject<Conversation[]>();
        const callStates = new BehaviorSubject<CallState>({phase: 'idle'} as CallState);
        const call = {
            get state() { return callStates.value; },
            state$: callStates.asObservable(),
            close: () => undefined,
        } as unknown as CallFacade;
        const home = createHomeComponent(
            {list: () => pendingConversations.asObservable(), history: () => of({messages: []})} as unknown as ConversationService,
            {profile: () => of({id: 'user-me'} as Profile)} as AuthService,
            {markForCheck: vi.fn().mockName('markForCheck')} as unknown as ChangeDetectorRef,
            {getObservable: () => NEVER, connectionStateChanges: new BehaviorSubject<'offline' | 'connecting' | 'recovering' | 'ready' | 'failed'>('offline'), close: () => undefined} as unknown as DataProviderService,
            call,
        );
        window.localStorage.setItem('zwei_selected_conversation', savedConversation.id);
        home.ngOnInit();

        callStates.next({...callStates.value, phase: 'active', conversationID: savedConversation.id});
        pendingConversations.next([savedConversation]);

        expect(home.selectedConversation?.id).toBe(savedConversation.id);
        expect(home.isCallSurfaceVisible()).toBe(true);
        expect(home.isCallMinimized()).toBe(false);
        window.localStorage.removeItem('zwei_selected_conversation');
        home.ngOnDestroy();
    });

    it('removes a saved conversation that is no longer available', () => {
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade);
        window.localStorage.setItem('zwei_selected_conversation', 'missing');

        (historyComponent as unknown as {
            restoreSelectedConversation(conversations: Conversation[]): void;
        }).restoreSelectedConversation([]);

        expect(window.localStorage.getItem('zwei_selected_conversation')).toBeNull();
    });

    it('uses presence events to show the selected peer online or offline', () => {
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.selectedConversation = conversation('peer');
        historyComponent.socketReady = true;

        expect(historyComponent.peerPresenceLabel()).toBe('Checking presence…');
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'presence.snapshot', payload: { user_ids: ['user-peer'] } });
        expect(historyComponent.peerPresenceLabel()).toBe('Online');
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'presence.changed', payload: { user_id: 'user-peer', online: false } });
        expect(historyComponent.peerPresenceLabel()).toBe('Offline');
    });

    it('refreshes presence when selecting a group but preserves direct selection behavior', () => {
        const send = vi.fn().mockName('send').mockReturnValue(true);
        const historyComponent = createHomeComponent({ history: () => of({ messages: [] }) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send, close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.socketReady = true;

        historyComponent.selectConversation(conversation('direct'));
        expect(send).not.toHaveBeenCalled();

        historyComponent.selectConversation(groupConversation('group'));

        expect(send).toHaveBeenCalledTimes(1);

        expect(send).toHaveBeenCalledWith({ type: 'presence.refresh' });
        historyComponent.ngOnDestroy();
    });

    it('coalesces rapid group selections into one trailing presence refresh', fakeAsync(async () => {
        const send = vi.fn().mockName('send').mockReturnValue(true);
        const historyComponent = createHomeComponent({ history: () => of({ messages: [] }) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send, close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
        const group = groupConversation('group');
        historyComponent.socketReady = true;

        historyComponent.selectConversation(group);
        historyComponent.selectConversation(group);
        expect(send).toHaveBeenCalledTimes(1);

        await tick(4999);
        expect(send).toHaveBeenCalledTimes(1);
        await tick(1);
        expect(send).toHaveBeenCalledTimes(2);
        historyComponent.selectConversation(group);
        historyComponent.ngOnDestroy();
        await tick(5000);
        expect(send).toHaveBeenCalledTimes(2);
    }));

    it('refreshes selected group presence when the membership projection changes', () => {
        const existing = groupConversation('group');
        const updated = { ...existing, membershipRevision: existing.membershipRevision + 1 };
        const send = vi.fn().mockName('send').mockReturnValue(true);
        const historyComponent = createHomeComponent({ history: () => of({ messages: [] }), getGroup: () => of(updated) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send, close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.socketReady = true;
        historyComponent.selectedConversation = existing;
        historyComponent.conversations.next([existing]);

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: existing.id, membership_revision: updated.membershipRevision, deleted: false } });

        expect(historyComponent.selectedConversation?.kind === 'group' && historyComponent.selectedConversation.membershipRevision).toBe(updated.membershipRevision);
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith({ type: 'presence.refresh' });
        historyComponent.ngOnDestroy();
    });

    it('quarantines a selected group and its call after a transient membership projection error', () => {
        const selected = groupConversation('selected-group');
        const abort = vi.fn().mockName('abort').mockReturnValue(true);
        const groupCall = { isOngoing: true, state: { room: { conversation_id: selected.id } }, abort, cancelDeferredIntentForConversation: () => undefined } as unknown as GroupCallFacade;
        const historyComponent = createHomeComponent({ getGroup: () => throwError(() => new GroupProjectionFailureError('unavailable')) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade, undefined, groupCall);
        historyComponent.selectedConversation = selected;
        historyComponent.conversations.next([selected]);

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: selected.id, membership_revision: 2, deleted: false } });

        expect(historyComponent.selectedConversation).toBeUndefined();
        expect(historyComponent.conversations.getValue()).toEqual([]);
        expect(abort).not.toHaveBeenCalled();
        expect(historyComponent.departedGroupRefreshFailed).toBe(true);
        expect(historyComponent.groupMembershipRefreshError).toBe('Could not refresh group membership. Try refreshing chats.');
    });

    it('quarantines the selected group and call after an authentication failure', () => {
        const selected = groupConversation('auth-failure-group');
        const abort = vi.fn().mockName('abort').mockReturnValue(true);
        const groupCall = { isOngoing: true, state: { room: { conversation_id: selected.id } }, abort, cancelDeferredIntentForConversation: () => undefined } as unknown as GroupCallFacade;
        const historyComponent = createHomeComponent({ getGroup: () => throwError(() => new GroupProjectionFailureError('sessionExpired')) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade, undefined, groupCall);
        historyComponent.selectedConversation = selected;
        historyComponent.conversations.next([selected]);

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: selected.id, membership_revision: 2, deleted: false } });
        expect(historyComponent.selectedConversation).toBeUndefined();
        expect(historyComponent.conversations.getValue()).toEqual([]);
        expect(abort).not.toHaveBeenCalled();
        expect(historyComponent.departedGroupRefreshFailed).toBe(true);
        expect(historyComponent.groupMembershipRefreshError).toBe('Your session may have expired. Reconnect or sign in again to refresh group membership.');
    });

    it('quarantines forbidden projections for retry and removes only explicit not-found projections', () => {
        for (const status of [403, 404]) {
            const selected = groupConversation(`confirmed-removal-${status}`);
            const historyComponent = createHomeComponent({ getGroup: () => throwError(() => status === 404 ? new GroupProjectionNotFoundError() : new HttpErrorResponse({ status })) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade);
            historyComponent.selectedConversation = selected;
            historyComponent.conversations.next([selected]);

            historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: selected.id, membership_revision: 2, deleted: false } });

            expect(historyComponent.selectedConversation).toBeUndefined();
            expect(historyComponent.conversations.getValue()).toEqual([]);
            if (status === 403) {
                expect(historyComponent['groupAccess'].isQuarantined(selected.id)).toBe(true);
                expect(historyComponent.departedGroupRefreshFailed).toBe(true);
            }
            else {
                expect(historyComponent['groupAccess'].isQuarantined(selected.id)).toBe(false);
                expect(historyComponent.departedGroupRefreshFailed).toBe(false);
            }
        }
    });

    it('refreshes a failed selected group projection and revision from Refresh chats', () => {
        const selected = groupConversation('refresh-selected-group');
        const refreshed = { ...selected, name: 'Refreshed group', membershipRevision: selected.membershipRevision + 1 };
        const list = vi.fn().mockName('list').mockReturnValue(of([refreshed]));
        const historyComponent = createHomeComponent({ getGroup: () => throwError(() => new Error('unavailable')), list, history: () => of({ messages: [] }) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.selectedConversation = selected;
        historyComponent.conversations.next([selected]);

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: selected.id, membership_revision: refreshed.membershipRevision, deleted: false } });
        expect(historyComponent.groupMembershipRefreshErrorConversationID).toBe(selected.id);

        historyComponent.refreshChats();

        expect(list).toHaveBeenCalledTimes(1);
        expect(historyComponent.selectedConversation).toEqual(refreshed);
        expect(historyComponent.groupMembershipRefreshError).toBe('');
        expect(historyComponent.groupMembershipRefreshErrorConversationID).toBeUndefined();
    });

    it('recovers a transient HTTP 500 group projection lookup through Refresh chats', () => {
        const selected = groupConversation('refresh-after-server-error');
        const refreshed = { ...selected, name: 'Recovered group', membershipRevision: selected.membershipRevision + 1 };
        const list = vi.fn().mockName('list').mockReturnValue(of([refreshed]));
        const abort = vi.fn().mockName('abort').mockReturnValue(true);
        const groupCall = { isOngoing: true, state: { room: { conversation_id: selected.id } }, abort, cancelDeferredIntentForConversation: () => undefined } as unknown as GroupCallFacade;
        const historyComponent = createHomeComponent({ getGroup: () => throwError(() => new Error('unavailable')), list } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade, undefined, groupCall);
        historyComponent.selectedConversation = selected;
        historyComponent.conversations.next([selected]);

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: { conversation_id: selected.id, membership_revision: refreshed.membershipRevision, deleted: false } });

        expect(historyComponent.selectedConversation).toBeUndefined();
        expect(historyComponent.conversations.getValue()).toEqual([]);
        expect(abort).not.toHaveBeenCalled();
        expect(historyComponent.departedGroupRefreshFailed).toBe(true);

        historyComponent.refreshChats();

        expect(list).toHaveBeenCalledTimes(1);
        expect(historyComponent.selectedConversation?.id).toBe(selected.id);
        expect(historyComponent.conversations.getValue()).toEqual([refreshed]);
        expect(abort).not.toHaveBeenCalled();
        expect(historyComponent.groupMembershipRefreshError).toBe('');
        expect(historyComponent.groupMembershipRefreshErrorConversationID).toBeUndefined();
    });

    it('quarantines a selected group without aborting its call when a successful chat refresh omits it', () => {
        const selected = { ...groupConversation('removed-group'), unreadCount: 4 };
        const remaining = conversation('remaining-conversation');
        const list = vi.fn().mockName('list').mockReturnValue(of([remaining]));
        const abort = vi.fn().mockName('abort').mockReturnValue(true);
        const groupCall = { isOngoing: true, state: { room: { conversation_id: selected.id } }, abort, cancelDeferredIntentForConversation: () => undefined } as unknown as GroupCallFacade;
        const historyComponent = createHomeComponent({ list } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { finishRecovery: vi.fn().mockName('finishRecovery') } as unknown as DataProviderService, { close: () => undefined } as CallFacade, undefined, groupCall);
        historyComponent.selectedConversation = selected;
        historyComponent.conversations.next([selected, remaining]);
        historyComponent.messages = [{ id: 'old-message', conversationId: selected.id, senderId: 'peer', clientMessageId: 'old-client', sequence: 3, body: 'Private history', createdAt: '2026-01-01T00:00:00Z' }];
        historyComponent.historyCursor = '2';
        historyComponent.groupCallMinimized = true;
        historyComponent.groupMembershipRefreshError = 'Stale membership';
        historyComponent.groupMembershipRefreshErrorConversationID = selected.id;

        historyComponent.refreshChats();

        expect(list).toHaveBeenCalledTimes(1);
        expect(historyComponent.selectedConversation).toBeUndefined();
        expect(historyComponent.messages).toEqual([]);
        expect(historyComponent.historyCursor).toBeUndefined();
        expect(historyComponent.isHistoryLoading).toBe(false);
        expect(historyComponent.conversations.getValue().map(item => item.id).sort()).toEqual([remaining.id, selected.id].sort());
        expect(historyComponent.conversations.getValue().find(item => item.id === selected.id)).toEqual(expect.objectContaining({name: 'Group access needs verification', accessNeedsVerification: true, members: [], unreadCount: 0}));
        expect(historyComponent.groupCallMinimized).toBe(true);
        expect(abort).not.toHaveBeenCalled();
        expect(historyComponent.groupMembershipRefreshError).toBe('Could not refresh group membership. Try refreshing chats.');
        expect(historyComponent.groupMembershipRefreshErrorConversationID).toBe(selected.id);
    });

    it('clears an absent direct conversation and its chat state without ending an active call', () => {
        const selected = { ...conversation('removed-direct'), unreadCount: 3 };
        const remaining = conversation('remaining-direct');
        const list = vi.fn().mockName('list').mockReturnValue(of([remaining]));
        const callState = { phase: 'active' };
        const closeCall = vi.fn().mockName('close');
        const historyComponent = createHomeComponent({ list } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { finishRecovery: vi.fn().mockName('finishRecovery') } as unknown as DataProviderService, { state: callState, close: closeCall } as unknown as CallFacade);
        historyComponent.selectedConversation = selected;
        historyComponent.conversations.next([selected, remaining]);
        historyComponent.messages = [{ id: 'direct-message', conversationId: selected.id, senderId: 'peer', clientMessageId: 'direct-client', sequence: 4, body: 'Private history', createdAt: '2026-01-01T00:00:00Z' }];
        historyComponent.historyCursor = '3';
        historyComponent.profile = {id: 'user-me'} as Profile;
        historyComponent.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read', payload: {conversation_id: selected.id, user_id: 'user-me', sequence: 4}});
        historyComponent['peerReadSequences'].set(selected.id, 2);
        historyComponent['typingConversationID'] = selected.id;

        historyComponent.refreshChats();

        expect(list).toHaveBeenCalledTimes(1);
        expect(historyComponent.selectedConversation).toBeUndefined();
        expect(historyComponent.messages).toEqual([]);
        expect(historyComponent.historyCursor).toBeUndefined();
        expect(historyComponent.isHistoryLoading).toBe(false);
        expect(historyComponent.conversations.getValue()).toEqual([remaining]);
        expect(historyComponent['conversationReads'].has(selected.id)).toBe(false);
        expect(historyComponent['peerReadSequences'].has(selected.id)).toBe(false);
        expect(historyComponent['typingConversationID']).toBeUndefined();
        expect(historyComponent.isOngoingCall()).toBe(true);
        expect(closeCall).not.toHaveBeenCalled();
    });

    it('preserves a selected direct conversation when chat refresh fails transiently', fakeAsync(async () => {
        const selected = conversation('temporarily-unavailable-direct');
        const list = vi.fn().mockName('list').mockReturnValue(throwError(() => new HttpErrorResponse({ status: 503 })));
        const history: Message[] = [{ id: 'retained-direct-message', conversationId: selected.id, senderId: 'peer', clientMessageId: 'retained-direct-client', sequence: 1, body: 'Still authorized until confirmed', createdAt: '2026-01-01T00:00:00Z' }];
        const historyComponent = createHomeComponent({ list } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { state: { phase: 'active' }, close: vi.fn().mockName('close') } as unknown as CallFacade);
        historyComponent.selectedConversation = selected;
        historyComponent.conversations.next([selected]);
        historyComponent.messages = history;
        historyComponent.historyCursor = '1';
        historyComponent.profile = {id: 'user-me'} as Profile;
        historyComponent.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read', payload: {conversation_id: selected.id, user_id: 'user-me', sequence: 1}});

        historyComponent.refreshChats();
        await tick(500);

        expect(list).toHaveBeenCalledTimes(3);
        expect(historyComponent.selectedConversation).toEqual(selected);
        expect(historyComponent.messages).toEqual(history);
        expect(historyComponent.historyCursor).toBe('1');
        expect(historyComponent.conversations.getValue()).toEqual([selected]);
        expect(historyComponent['conversationReads'].get(selected.id)?.confirmedSequence).toBe(1);
    }));

    it('preserves the prior direct and group list when a Home snapshot is rejected', fakeAsync(async () => {
        const direct = conversation('retained-direct');
        const group = groupConversation('retained-group');
        const snapshotFailure = new InvalidConversationProjectionError();
        const listHomeSnapshot = vi.fn().mockName('listHomeSnapshot').mockReturnValue(throwError(() => snapshotFailure));
        const historyComponent = createHomeComponent({listHomeSnapshot} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn().mockName('markForCheck')} as unknown as ChangeDetectorRef, {} as DataProviderService, {close: vi.fn().mockName('close')} as unknown as CallFacade);
        historyComponent.selectedConversation = direct;
        historyComponent.conversations.next([direct, group]);

        historyComponent.refreshChats();
        await tick(500);

        expect(listHomeSnapshot).toHaveBeenCalledTimes(3);
        expect(historyComponent.conversations.getValue()).toEqual([direct, group]);
        expect(historyComponent.selectedConversation).toEqual(direct);
    }));

    it('preserves selected group, history, and call state when Refresh chats fails', fakeAsync(async () => {
        const selected = groupConversation('temporarily-unavailable-group');
        const abort = vi.fn().mockName('abort').mockReturnValue(true);
        const groupCall = { isOngoing: true, state: { room: { conversation_id: selected.id } }, abort, cancelDeferredIntentForConversation: () => undefined } as unknown as GroupCallFacade;
        const historyComponent = createHomeComponent({ list: () => throwError(() => new HttpErrorResponse({ status: 503 })) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade, undefined, groupCall);
        const history: Message[] = [{ id: 'retained-message', conversationId: selected.id, senderId: 'peer', clientMessageId: 'retained-client', sequence: 1, body: 'Still authorized until confirmed', createdAt: '2026-01-01T00:00:00Z' }];
        historyComponent.selectedConversation = selected;
        historyComponent.conversations.next([selected]);
        historyComponent.messages = history;
        historyComponent.historyCursor = '1';
        historyComponent.groupCallMinimized = true;

        historyComponent.refreshChats();
        await tick(500);

        expect(historyComponent.selectedConversation?.id).toBe(selected.id);
        expect(historyComponent.messages).toEqual(history);
        expect(historyComponent.historyCursor).toBe('1');
        expect(historyComponent.conversations.getValue()).toEqual([selected]);
        expect(historyComponent.groupCallMinimized).toBe(true);
        expect(abort).not.toHaveBeenCalled();
    }));

    it('preserves a selected group when conversation-created projection lookup fails transiently', () => {
        const selected = groupConversation('created-group');
        const list = vi.fn().mockName('list').mockReturnValue(of([selected]));
        const send = vi.fn().mockName('send').mockReturnValue(true);
        const historyComponent = createHomeComponent({ getGroup: () => throwError(() => new HttpErrorResponse({ status: 503 })), list } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send, close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.selectedConversation = selected;
        historyComponent.conversations.next([selected]);

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.created', payload: { conversation_id: selected.id } });

        expect(historyComponent.selectedConversation?.id).toBe(selected.id);
        expect(historyComponent.conversations.getValue().map(item => item.id)).toContain(selected.id);
        expect(historyComponent.groupMembershipRefreshErrorConversationID).toBe(selected.id);
    });

    it('clears a group typing indicator immediately on a peer stop and preserves direct stop behavior', fakeAsync(async () => {
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.profile = { id: 'self' } as Profile;
        const group = { ...groupConversation('group'), members: [groupMember('peer', 1)] };
        historyComponent.selectedConversation = group;
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'typing.started', payload: { conversation_id: group.id, user_id: 'peer' } });
        expect(historyComponent.isSelectedUserTyping()).toBe(true);

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'typing.stopped', payload: { conversation_id: group.id, user_id: 'peer' } });
        expect(historyComponent.isSelectedUserTyping()).toBe(false);

        const direct = conversation('direct');
        historyComponent.selectedConversation = direct;
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'typing.started', payload: { conversation_id: direct.id, user_id: direct.otherUserId } });
        expect(historyComponent.isSelectedUserTyping()).toBe(true);
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'typing.stopped', payload: { conversation_id: direct.id, user_id: direct.otherUserId } });
        expect(historyComponent.isSelectedUserTyping()).toBe(false);
        await tick(5001);
        historyComponent.ngOnDestroy();
    }));

    it('names authorized group typers independently and clears their state on stop, expiry, or conversation switch', fakeAsync(async () => {
        const firstGroup = { ...groupConversation('group-one'), members: [
                { ...groupMember('alice', 1), displayName: 'Alice' },
                { ...groupMember('bob', 1), displayName: 'Bob' },
                { ...groupMember('carol', 1), displayName: 'Carol' },
            ] };
        const historyComponent = createHomeComponent({ history: () => of({ messages: [] }) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send: vi.fn().mockName('send').mockReturnValue(true), close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.profile = { id: 'self' } as Profile;
        historyComponent.selectedConversation = firstGroup;
        historyComponent.conversations.next([firstGroup]);

        const typing = (type: 'typing.started' | 'typing.stopped', conversationID: string, userID: string): void => {
            historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type, payload: { conversation_id: conversationID, user_id: userID } });
        };
        typing('typing.started', firstGroup.id, 'self');
        typing('typing.started', firstGroup.id, 'unknown');
        typing('typing.started', 'unselected-conversation', 'alice');
        expect(historyComponent.typingIndicatorText()).toBeUndefined();

        typing('typing.started', firstGroup.id, 'alice');
        expect(historyComponent.typingIndicatorText()).toBe('Alice is typing…');
        typing('typing.started', firstGroup.id, 'bob');
        expect(historyComponent.typingIndicatorText()).toBe('Alice and Bob are typing…');
        typing('typing.started', firstGroup.id, 'carol');
        expect(historyComponent.typingIndicatorText()).toBe('Alice, Bob, and Carol are typing…');
        typing('typing.stopped', firstGroup.id, 'alice');
        expect(historyComponent.typingIndicatorText()).toBe('Bob and Carol are typing…');

        historyComponent.selectConversation({ ...groupConversation('group-two'), members: [
                { ...groupMember('alice', 1), displayName: 'Alice' },
                { ...groupMember('bob', 1), displayName: 'Bob' },
            ] });
        expect(historyComponent.isSelectedUserTyping()).toBe(false);
        expect(historyComponent.typingIndicatorText()).toBeUndefined();

        historyComponent.selectConversation(firstGroup);
        typing('typing.started', firstGroup.id, 'alice');
        await tick(2500);
        typing('typing.started', firstGroup.id, 'bob');
        await tick(2500);
        expect(historyComponent.typingIndicatorText()).toBe('Bob is typing…');
        await tick(2500);
        expect(historyComponent.isSelectedUserTyping()).toBe(false);

        historyComponent.selectConversation(firstGroup);
        typing('typing.started', firstGroup.id, 'alice');
        typing('typing.started', firstGroup.id, 'carol');
        expect(historyComponent.typingIndicatorText()).toBe('Alice and Carol are typing…');
        historyComponent.selectedConversation = {
            ...firstGroup,
            membershipRevision: 2,
            members: firstGroup.members.filter(member => member.userId !== 'carol'),
        };
        expect(historyComponent.typingIndicatorText()).toBe('Alice is typing…');
        historyComponent.ngOnDestroy();
    }));

    it('clears group typing timers on realtime recovery and component destruction', fakeAsync(async () => {
        const connectionStateChanges = new BehaviorSubject<'ready' | 'recovering'>('ready');
        const group = { ...groupConversation('recovering-group'), members: [
                { ...groupMember('alice', 1), displayName: 'Alice' },
                { ...groupMember('bob', 1), displayName: 'Bob' },
            ] };
        const historyComponent = createHomeComponent({ list: () => NEVER } as unknown as ConversationService, { profile: () => of({ id: 'self' } as Profile) } as unknown as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { getObservable: () => NEVER, connectionStateChanges, send: () => true, close: () => undefined } as unknown as DataProviderService, { state$: NEVER, close: () => undefined } as unknown as CallFacade);
        historyComponent.ngOnInit();
        historyComponent.profile = { id: 'self' } as Profile;
        historyComponent.selectedConversation = group;

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'typing.started', payload: { conversation_id: group.id, user_id: 'alice' } });
        expect(historyComponent.typingIndicatorText()).toBe('Alice is typing…');
        expect((historyComponent as unknown as {
            groupTypingTimeouts: Map<string, number>;
        }).groupTypingTimeouts.size).toBe(1);

        connectionStateChanges.next('recovering');
        expect(historyComponent.typingIndicatorText()).toBeUndefined();
        expect((historyComponent as unknown as {
            groupTypingTimeouts: Map<string, number>;
        }).groupTypingTimeouts.size).toBe(0);

        connectionStateChanges.next('ready');
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'typing.started', payload: { conversation_id: group.id, user_id: 'bob' } });
        expect(historyComponent.typingIndicatorText()).toBe('Bob is typing…');
        historyComponent.ngOnDestroy();
        expect((historyComponent as unknown as {
            groupTypingTimeouts: Map<string, number>;
        }).groupTypingTimeouts.size).toBe(0);
        await tick(5001);
        connectionStateChanges.complete();
    }));

    it('refreshes peer presence when a new conversation is delivered', () => {
        const send = vi.fn().mockName('send').mockReturnValue(true);
        const list = vi.fn().mockName('list').mockReturnValue(of([conversation('new')]));
        const historyComponent = createHomeComponent({ list } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.selectedConversation = conversation('new');
        historyComponent.socketReady = true;
        historyComponent.presenceReady = true;

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.created', payload: { conversation_id: 'new' } });
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'presence.snapshot', payload: { user_ids: ['user-new'] } });

        expect(send).toHaveBeenCalledWith({ type: 'presence.refresh' });
        expect(historyComponent.peerPresenceLabel()).toBe('Online');
    });

    for (const order of ['selected', 'listed', 'listed after lookup', 'unknown'] as const) {
        it(`does not mistake a direct chat for a revoked group on conversation.created (${order})`, () => {
            const chat = conversation('created');
            const refresh = new Subject<Conversation[]>();
            const lookup = new Subject<GroupConversation>();
            const getGroup = vi.fn().mockReturnValue(lookup);
            const list = vi.fn().mockReturnValue(refresh);
            const send = vi.fn();
            const organization = {invalidate: vi.fn(), reload: vi.fn(), missingGroups: () => []};
            const home = createHomeComponent({list, getGroup} as unknown as ConversationService, {} as AuthService,
                {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send, close: vi.fn()} as unknown as DataProviderService,
                {close: vi.fn()} as unknown as CallFacade);
            Object.assign(home, {organization});
            if (order === 'selected') home.selectedConversation = chat;
            if (order === 'listed') home.conversations.next([chat]);

            home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.created', payload: {conversation_id: chat.id}});
            expect(list).toHaveBeenCalledTimes(1);
            expect(send).toHaveBeenCalledWith({type: 'presence.refresh'});
            const pending = order === 'listed after lookup' || order === 'unknown';
            expect(getGroup).toHaveBeenCalledTimes(pending ? 1 : 0);
            if (pending) {
                expect(lookup.observed).toBe(true);
                refresh.next(order === 'unknown' ? [] : [chat]);
                refresh.complete();
                lookup.error(new GroupProjectionNotFoundError());
            }
            expect(organization.invalidate).toHaveBeenCalledTimes(order === 'unknown' ? 1 : 0);
            home.ngOnDestroy();
        });
    }

    it('retries a failed conversation refresh after a conversation-created event', fakeAsync(async () => {
        const list = vi.fn().mockName('list').mockReturnValueOnce(throwError(() => new Error('temporary failure'))).mockReturnValueOnce(of([conversation('new')]));
        const historyComponent = createHomeComponent({ list } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send: vi.fn().mockName('send').mockReturnValue(true), close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.created', payload: { conversation_id: 'new' } });
        await tick(250);

        expect(list).toHaveBeenCalledTimes(2);
        expect(historyComponent.conversations.getValue().map(item => item.id)).toEqual(['new']);
        historyComponent.ngOnDestroy();
    }));

    it('uses the initial conversation list to complete first realtime recovery', () => {
        const connectionStateChanges = new BehaviorSubject<'offline' | 'connecting' | 'recovering' | 'ready' | 'failed'>('offline');
        const list = vi.fn().mockName('list').mockReturnValue(of([conversation('recovered')]));
        const finishRecovery = vi.fn().mockName('finishRecovery');
        const historyComponent = createHomeComponent({ list } as unknown as ConversationService, { profile: () => of({ id: 'user-1' } as Profile) } as unknown as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { getObservable: () => EMPTY, connectionStateChanges, finishRecovery, close: () => undefined } as unknown as DataProviderService, { state$: of({ phase: 'idle' }), close: () => undefined } as unknown as CallFacade);

        historyComponent.ngOnInit();
        connectionStateChanges.next('recovering');
        connectionStateChanges.next('ready');

        expect(list).toHaveBeenCalledTimes(1);
        expect(historyComponent.conversations.getValue().map(item => item.id)).toEqual(['recovered']);
        expect(finishRecovery).toHaveBeenCalledTimes(1);
        historyComponent.ngOnDestroy();
    });

    describe('startup conversation recovery', () => {
        function startupHome(list: () => Observable<Conversation[]>) {
            const states = new BehaviorSubject<ConnectionState>('offline');
            const failRecovery = vi.fn(() => states.next('failed'));
            const finishRecovery = vi.fn(() => states.next('ready'));
            const send = vi.fn().mockReturnValue(true);
            const home = createHomeComponent(
                {list} as unknown as ConversationService,
                {profile: () => of({id: 'user-me'})} as unknown as AuthService,
                {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
                {getObservable: () => EMPTY, connectionStateChanges: states, finishRecovery, failRecovery, send, close: vi.fn()} as unknown as DataProviderService,
                {state: {phase: 'idle'}, state$: of({phase: 'idle'}), close: vi.fn()} as unknown as CallFacade,
            );
            home.ngOnInit();
            states.next('recovering');
            return {home, states, failRecovery, finishRecovery, send};
        }

        it.each(['manual before reconnect', 'automatic on reconnect', 'manual during reconnect'] as const)(
            'can send after a %s retry of the failed startup list', retry => fakeAsync(async () => {
                const list = vi.fn<() => Observable<Conversation[]>>().mockReturnValue(throwError(() => new Error('offline')));
                const {home, states, failRecovery, finishRecovery, send} = startupHome(list);
                await tick(500);
                expect(home.conversationsError).toBe(true);
                expect(home.connectionState).toBe('failed');

                const recovered = new Subject<Conversation[]>();
                const superseded = new Subject<Conversation[]>();
                list.mockReturnValue(recovered);
                if (retry === 'manual during reconnect') list.mockReturnValueOnce(superseded);
                if (retry === 'manual before reconnect') home.retryConversationList();
                states.next('recovering');
                if (retry === 'manual during reconnect') home.retryConversationList();

                expect(list).toHaveBeenCalledTimes(retry === 'manual during reconnect' ? 5 : 4);
                expect(failRecovery).toHaveBeenCalledTimes(1);
                expect(finishRecovery).not.toHaveBeenCalled();
                const chat = conversation('available-after-retry');
                recovered.next([chat]);
                recovered.complete();

                expect(home.connectionState).toBe('ready');
                expect(home.conversations.getValue()).toEqual([chat]);
                expect(home.conversationsError).toBe(false);
                expect(home.isLoading).toBe(false);
                expect(superseded.observed).toBe(false);
                home.selectConversation(chat);
                home.draft = 'Sent without reloading';
                home.sendMessage();
                expect(send).toHaveBeenCalledWith(expect.objectContaining({
                    type: 'message.send',
                    payload: expect.objectContaining({conversation_id: chat.id, body: 'Sent without reloading'}),
                }));
                home.closeConversation();
                home.ngOnDestroy();
            })(),
        );

        it('completes first recovery from the live refresh that supersedes startup', () => {
            const initial = new Subject<Conversation[]>();
            const refresh = new Subject<Conversation[]>();
            const list = vi.fn().mockReturnValueOnce(initial).mockReturnValue(refresh);
            const {home, finishRecovery} = startupHome(list);
            const chat = conversation('created-during-startup');
            home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.created', payload: {conversation_id: chat.id}});
            refresh.next([chat]);
            refresh.complete();
            initial.next([conversation('old-snapshot')]);

            expect(finishRecovery).toHaveBeenCalledTimes(1);
            expect(home.conversations.getValue()).toEqual([chat]);
            expect(initial.observed).toBe(false);
            home.ngOnDestroy();
        });

        it('keeps explicit navigation while the first conversation snapshot is pending', () => {
            const initial = new Subject<Conversation[]>();
            const {home, finishRecovery} = startupHome(() => initial);
            home.openGroupCreation();
            expect(finishRecovery).not.toHaveBeenCalled();

            const saved = conversation('saved-by-another-tab');
            window.localStorage.setItem('zwei_selected_conversation', saved.id);
            initial.next([saved]);
            initial.complete();

            expect(home.isCreatingGroup).toBe(true);
            expect(home.selectedConversation).toBeUndefined();
            expect(finishRecovery).toHaveBeenCalledTimes(1);
            window.localStorage.removeItem('zwei_selected_conversation');
            home.ngOnDestroy();
        });

        it('holds recovery through an archive switch until the current list arrives', () => {
            const active = conversation('active-in-recovery');
            const archived = conversation('archived-in-recovery');
            const activeSnapshot = new Subject<Conversation[]>();
            const archivedSnapshot = new Subject<Conversation[]>();
            const list = vi.fn().mockReturnValueOnce(of([active])).mockReturnValueOnce(activeSnapshot).mockReturnValue(archivedSnapshot);
            const {home, states, finishRecovery} = startupHome(list);
            finishRecovery.mockClear();
            home.selectConversation(active);
            states.next('failed');
            states.next('recovering');

            home.setArchiveMode('archived');
            expect(home.selectedConversation).toBeUndefined();
            expect(home.connectionState).toBe('recovering');
            expect(finishRecovery).not.toHaveBeenCalled();
            activeSnapshot.next([active]);
            expect(home.conversations.getValue()).toEqual([]);

            archivedSnapshot.next([archived]);
            archivedSnapshot.complete();
            expect(home.conversations.getValue()).toEqual([archived]);
            expect(home.connectionState).toBe('ready');
            expect(finishRecovery).toHaveBeenCalledTimes(1);
            home.ngOnDestroy();
        });

        it('cancels the startup and superseding list retry timers when leaving Home', fakeAsync(async () => {
            const list = vi.fn().mockReturnValue(throwError(() => new Error('offline')));
            const {home} = startupHome(list);
            home.refreshChats();
            home.ngOnDestroy();

            await tick(500);
            expect(list).toHaveBeenCalledTimes(2);
        }));
    });

    it('refreshes authorized presence when a group selected before readiness reaches ready', () => {
        const connectionStateChanges = new BehaviorSubject<'offline' | 'connecting' | 'recovering' | 'ready' | 'failed'>('offline');
        const send = vi.fn().mockName('send').mockReturnValue(true);
        const historyComponent = createHomeComponent({ list: () => of([]), history: () => of({ messages: [] }) } as unknown as ConversationService, { profile: () => of({ id: 'user-1' } as Profile) } as unknown as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { getObservable: () => EMPTY, connectionStateChanges, send, close: () => undefined } as unknown as DataProviderService, { state$: of({ phase: 'idle' }), close: () => undefined } as unknown as CallFacade);
        historyComponent.ngOnInit();
        historyComponent.selectConversation(groupConversation('selected-group'));

        expect(send).not.toHaveBeenCalled();

        connectionStateChanges.next('ready');

        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith({ type: 'presence.refresh' });
        historyComponent.ngOnDestroy();
    });

    it('retries an empty initial conversation projection before rendering the rail', fakeAsync(async () => {
        const connectionStateChanges = new BehaviorSubject<'offline' | 'connecting' | 'recovering' | 'ready' | 'failed'>('offline');
        const list = vi.fn().mockName('list').mockReturnValueOnce(of([])).mockReturnValueOnce(of([conversation('bob')]));
        const historyComponent = createHomeComponent({ list } as unknown as ConversationService, { profile: () => of({ id: 'user-1' } as Profile) } as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { getObservable: () => EMPTY, connectionStateChanges, close: () => undefined } as unknown as DataProviderService, { state$: of({ phase: 'idle' }), close: () => undefined } as unknown as CallFacade);

        historyComponent.ngOnInit();
        await tick(250);

        expect(list).toHaveBeenCalledTimes(2);
        expect(historyComponent.conversations.getValue().map(item => item.id)).toEqual(['bob']);
        historyComponent.ngOnDestroy();
    }));

    it('keeps the recovery conversation list when presence completes recovery first', () => {
        const connectionStateChanges = new BehaviorSubject<'offline' | 'connecting' | 'recovering' | 'ready' | 'failed'>('offline');
        const recoveryList = new Subject<Conversation[]>();
        const list = vi.fn().mockName('list').mockReturnValueOnce(of([])).mockReturnValueOnce(recoveryList.asObservable());
        const historyComponent = createHomeComponent({ list } as unknown as ConversationService, { profile: () => of({ id: 'user-1' } as Profile) } as unknown as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { getObservable: () => EMPTY, connectionStateChanges, finishRecovery: vi.fn().mockName('finishRecovery'), close: () => undefined } as unknown as DataProviderService, { state$: of({ phase: 'idle' }), close: () => undefined } as unknown as CallFacade);

        historyComponent.ngOnInit();
        connectionStateChanges.next('ready');
        connectionStateChanges.next('recovering');
        connectionStateChanges.next('ready');
        recoveryList.next([conversation('bob')]);
        recoveryList.complete();

        expect(historyComponent.conversations.getValue().map(item => item.id)).toEqual(['bob']);
        historyComponent.ngOnDestroy();
    });

    it('reconciles the selected conversation once the recovery list arrives', () => {
        const connectionStateChanges = new BehaviorSubject<'offline' | 'connecting' | 'recovering' | 'ready' | 'failed'>('offline');
        const recoveryList = new Subject<Conversation[]>();
        const selected = conversation('alice');
        const list = vi.fn().mockName('list').mockReturnValueOnce(of([selected])).mockReturnValueOnce(recoveryList.asObservable());
        const recover = vi.fn().mockName('recover').mockReturnValue(true);
        const historyComponent = createHomeComponent({ list, history: () => of({ messages: [] }) } as unknown as ConversationService, { profile: () => of({ id: 'user-1' } as Profile) } as unknown as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { getObservable: () => EMPTY, connectionStateChanges, recover, close: () => undefined } as unknown as DataProviderService, { state$: of({ phase: 'idle' }), close: () => undefined } as unknown as CallFacade);

        historyComponent.ngOnInit();
        connectionStateChanges.next('ready');
        connectionStateChanges.next('recovering');
        historyComponent.selectConversation(selected);
        expect(recover).not.toHaveBeenCalled();
        recoveryList.next([selected]);
        recoveryList.complete();

        expect(historyComponent.selectedConversation?.id).toBe(selected.id);
        expect(historyComponent.conversations.getValue().map(item => item.id)).toEqual([selected.id]);
        expect(recover).toHaveBeenCalledTimes(1);
        expect(recover).toHaveBeenCalledWith(selected.id, 0, expect.any(String));
        window.localStorage.removeItem('zwei_selected_conversation');
        historyComponent.ngOnDestroy();
    });

    it('falls back to HTTP history when the active reconciliation is rejected', () => {
        const selected = conversation('alice');
        const history = vi.fn().mockName('history').mockReturnValue(of({ messages: [] }));
        const connectionStateChanges = new BehaviorSubject<'offline' | 'connecting' | 'recovering' | 'ready' | 'failed'>('offline');
        let reconciliationRequestID = '';
        const historyComponent = createHomeComponent({ list: vi.fn().mockName('list').mockReturnValueOnce(of([])).mockReturnValueOnce(of([selected])), history } as unknown as ConversationService, { profile: () => of({ id: 'user-1' } as Profile) } as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { getObservable: () => EMPTY, connectionStateChanges, recover: (_conversationID: string, _afterSequence: number, requestID: string) => { reconciliationRequestID = requestID; return true; }, close: () => undefined } as unknown as DataProviderService, { state$: of({ phase: 'idle' }), close: () => undefined } as unknown as CallFacade);
        historyComponent.ngOnInit();
        historyComponent.selectConversation(selected);
        connectionStateChanges.next('ready');
        connectionStateChanges.next('recovering');
        const historyLoadsBeforeRejection = vi.mocked(history).mock.calls.length;

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.rejected', request_id: reconciliationRequestID, payload: { error: 'conversation not found' } });

        expect(vi.mocked(history).mock.calls.length).toBe(historyLoadsBeforeRejection + 1);
        historyComponent.ngOnDestroy();
    });

    it('uses the incoming call conversation when no chat is selected', () => {
        const incoming = conversation('incoming');
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { state: { phase: 'incoming', conversationID: incoming.id }, close: () => undefined } as unknown as CallFacade);
        historyComponent.conversations.next([incoming]);

        expect(historyComponent.callDisplayName()).toBe('incoming');
        expect(historyComponent.callInitials()).toBe('IN');
        expect(historyComponent.headerDisplayName()).toBe('incoming');
        expect(historyComponent.headerInitials()).toBe('IN');
    });

    it('renders the selected chat header while an active call is minimized', () => {
        const callConversation = conversation('call-peer');
        const selectedConversation = conversation('other-peer');
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { state: { phase: 'active', conversationID: callConversation.id }, close: () => undefined } as unknown as CallFacade);
        historyComponent.conversations.next([callConversation, selectedConversation]);
        historyComponent.selectedConversation = selectedConversation;

        expect(historyComponent.callDisplayName()).toBe('call-peer');
        expect(historyComponent.headerDisplayName()).toBe('other-peer');
        expect(historyComponent.headerInitials()).toBe('OT');
    });

    it('minimizes an active call when another conversation is selected and preserves it when restored', () => {
        const callConversation = conversation('call-peer');
        const selectedConversation = conversation('other-peer');
        const historyComponent = createHomeComponent({ history: () => of({ messages: [] }) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { state: { phase: 'active', conversationID: callConversation.id }, close: () => undefined } as unknown as CallFacade);
        historyComponent.conversations.next([callConversation, selectedConversation]);
        historyComponent.selectedConversation = callConversation;

        historyComponent.selectConversation(selectedConversation);

        expect(historyComponent.isCallMinimized()).toBe(true);
        expect(historyComponent.selectedConversation?.id).toBe(selectedConversation.id);

        historyComponent.restoreCall();

        expect(historyComponent.isCallSurfaceVisible()).toBe(true);
        expect(historyComponent.selectedConversation?.id).toBe(callConversation.id);
    });

    it('selects the caller conversation when an incoming call arrives', () => {
        const incoming = conversation('incoming');
        const historyComponent = createHomeComponent({ history: () => of({ messages: [] }) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.conversations.next([incoming]);

        historyComponent.handleSocketEvent({
            version: WEBSOCKET_PROTOCOL_VERSION,
            type: 'call.incoming',
            payload: { call_id: 'call-1', conversation_id: incoming.id, caller_id: incoming.otherUserId, recipient_id: 'user-me', caller_device_id: 'device-1', status: 'ringing', expires_at: '2026-01-01T00:00:30Z' },
        });

        expect(historyComponent.selectedConversation?.id).toBe(incoming.id);
    });

    it('keeps the active call surface visible when its incoming conversation arrives after the call becomes active', () => {
        const incoming = conversation('delayed-incoming');
        const pendingConversations = new Subject<Conversation[]>();
        const callStates = new BehaviorSubject<CallState>({phase: 'idle'} as CallState);
        const call = {
            get state() { return callStates.value; },
            state$: callStates.asObservable(),
            close: () => undefined,
        } as unknown as CallFacade;
        const home = createHomeComponent(
            {list: () => pendingConversations.asObservable(), history: () => of({messages: []})} as unknown as ConversationService,
            {profile: () => of({id: 'user-me'} as Profile)} as AuthService,
            {markForCheck: vi.fn().mockName('markForCheck')} as unknown as ChangeDetectorRef,
            {getObservable: () => NEVER, connectionStateChanges: new BehaviorSubject<'offline' | 'connecting' | 'recovering' | 'ready' | 'failed'>('offline'), close: () => undefined} as unknown as DataProviderService,
            call,
        );
        home.ngOnInit();

        home.handleSocketEvent({
            version: WEBSOCKET_PROTOCOL_VERSION,
            type: 'call.incoming',
            payload: {call_id: 'call-delayed', conversation_id: incoming.id, caller_id: incoming.otherUserId, recipient_id: 'user-me', caller_device_id: 'device-1', status: 'ringing', expires_at: '2026-01-01T00:00:30Z'},
        });
        callStates.next({...callStates.value, phase: 'active', conversationID: incoming.id});

        pendingConversations.next([incoming]);

        expect(home.selectedConversation?.id).toBe(incoming.id);
        expect(home.isCallSurfaceVisible()).toBe(true);
        expect(home.isCallMinimized()).toBe(false);
        home.ngOnDestroy();
    });

    it('does not override explicit navigation made while the incoming conversation list is pending', () => {
        const incoming = conversation('delayed-incoming');
        const other = conversation('explicitly-selected');
        const pendingConversations = new Subject<Conversation[]>();
        const callStates = new BehaviorSubject<CallState>({phase: 'idle'} as CallState);
        const call = {
            get state() { return callStates.value; },
            state$: callStates.asObservable(),
            close: () => undefined,
        } as unknown as CallFacade;
        const home = createHomeComponent(
            {list: () => pendingConversations.asObservable(), history: () => of({messages: []})} as unknown as ConversationService,
            {profile: () => of({id: 'user-me'} as Profile)} as AuthService,
            {markForCheck: vi.fn().mockName('markForCheck')} as unknown as ChangeDetectorRef,
            {getObservable: () => NEVER, connectionStateChanges: new BehaviorSubject<'offline' | 'connecting' | 'recovering' | 'ready' | 'failed'>('offline'), close: () => undefined} as unknown as DataProviderService,
            call,
        );
        home.ngOnInit();

        home.handleSocketEvent({
            version: WEBSOCKET_PROTOCOL_VERSION,
            type: 'call.incoming',
            payload: {call_id: 'call-delayed', conversation_id: incoming.id, caller_id: incoming.otherUserId, recipient_id: 'user-me', caller_device_id: 'device-1', status: 'ringing', expires_at: '2026-01-01T00:00:30Z'},
        });
        callStates.next({...callStates.value, phase: 'active', conversationID: incoming.id});
        home.selectConversation(other);

        pendingConversations.next([incoming, other]);

        expect(home.selectedConversation?.id).toBe(other.id);
        expect(home.isCallMinimized()).toBe(true);
        expect(home.isCallSurfaceVisible()).toBe(false);
        expect(home.isOngoingCall()).toBe(true);
        home.ngOnDestroy();
    });

    it('retires pending incoming selection when the call becomes terminal', () => {
        const incoming = conversation('terminal-incoming');
        const home = createHomeComponent(
            {history: () => of({messages: []})} as unknown as ConversationService,
            {} as AuthService,
            {markForCheck: vi.fn().mockName('markForCheck')} as unknown as ChangeDetectorRef,
            {} as DataProviderService,
            {state: {phase: 'incoming'}, close: () => undefined} as unknown as CallFacade,
        );
        home.handleSocketEvent({
            version: WEBSOCKET_PROTOCOL_VERSION,
            type: 'call.incoming',
            payload: {call_id: 'call-terminal', conversation_id: incoming.id, caller_id: incoming.otherUserId, recipient_id: 'user-me', caller_device_id: 'device-1', status: 'ringing', expires_at: '2026-01-01T00:00:30Z'},
        });
        (home as unknown as {handleCallState(state: CallState): void}).handleCallState({phase: 'ended'} as CallState);
        home.conversations.next([incoming]);

        const selectPending = (home as unknown as {selectPendingIncomingCallConversation(conversationListResolved?: boolean): void}).selectPendingIncomingCallConversation;
        selectPending.call(home, true);

        expect(home.selectedConversation).toBeUndefined();
    });

    for (const createdAt of ['2026-01-01T00:00:00Z', '2026-01-01T00:00:00.000001Z']) {
        it(`keeps the cleared app badge when a list started before acknowledgement arrives (${createdAt})`, () => {
            window.localStorage.removeItem('zwei_selected_conversation');
            const selected = conversation('selected');
            const incoming = {...ownMessage(selected.id, 1), id: 'incoming', senderId: selected.otherUserId, createdAt};
            const delayedList = new Subject<{direct: Conversation[]; groups: {items: GroupConversation[]; nextCursor: null}}>();
            const groups = {items: [], nextCursor: null};
            const listHomeSnapshot = vi.fn().mockReturnValueOnce(of({direct: [selected], groups})).mockReturnValueOnce(delayedList);
            const service = {listHomeSnapshot, history: () => of({messages: [incoming]})} as unknown as ConversationService;
            const send = vi.fn().mockReturnValue(true);
            const setUnreadCount = vi.fn();
            const home = new HomeComponent(service, {profile: () => of({id: 'user-me'})} as unknown as AuthService,
                {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
                {send, close: vi.fn(), connectionStateChanges: new BehaviorSubject<ConnectionState>('ready'), getObservable: () => EMPTY} as unknown as DataProviderService,
                {state$: of({phase: 'idle'}), state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade,
                new HomeGroupAccessFacade(service), undefined, undefined, {setUnreadCount} as unknown as PwaService);
            try {
                home.ngOnInit();
                home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: {
                    ...socketMessage('incoming', 'client-1', 'Message'), sender_id: selected.otherUserId, created_at: createdAt,
                }});
                expect(setUnreadCount.mock.lastCall?.[0]).toBe(1);
                home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.created', payload: {conversation_id: selected.id}});
                expect(listHomeSnapshot).toHaveBeenCalledTimes(2);
                home.selectConversation(home.conversations.value[0]);
                expect(send).toHaveBeenCalledWith({type: 'conversation.read', payload: {conversation_id: selected.id, sequence: 1}});
                home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read', payload: {conversation_id: selected.id, user_id: 'user-me', sequence: 1}});
                expect(setUnreadCount.mock.lastCall?.[0]).toBe(0);
                delayedList.next({direct: [{...selected, lastMessageAt: createdAt, unreadCount: 1}], groups});
                expect(setUnreadCount.mock.lastCall?.[0]).toBe(0);
            } finally {
                home.ngOnDestroy();
                window.localStorage.removeItem('zwei_selected_conversation');
            }
        });
    }

    for (const readFirst of [false, true]) {
        it(`keeps sequence 5 unread with a cursor through 4 (read first: ${readFirst})`, () => {
            const home = createHomeComponent({} as ConversationService, {} as AuthService,
                {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {close: vi.fn()} as unknown as DataProviderService,
                {state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade);
            home.profile = {id: 'user-me'} as Profile;
            home.conversations.next([conversation('selected')]);
            const message = {version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: {
                ...socketMessage('fifth', 'fifth', 'Message'), sequence: 5,
            }} as const;
            const read = {version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read', payload: {
                conversation_id: 'selected', user_id: 'user-me', sequence: 4,
            }} as const;
            try {
                for (const event of readFirst ? [read, message] : [message, read]) home.handleSocketEvent(event);
                expect(home.conversations.value[0].unreadCount).toBe(1);
                home.handleSocketEvent(message);
                home.handleSocketEvent(read);
                expect(home.conversations.value[0].unreadCount).toBe(1);
            } finally {
                home.ngOnDestroy();
            }
        });
    }

    it('keeps a read acknowledgement when a contact lookup returns an earlier unread count', () => {
        window.localStorage.removeItem('zwei_selected_conversation');
        const selected = {...conversation('contact'), lastMessageAt: '2026-01-01T00:00:00.000004Z', unreadCount: 1};
        const history = {...ownMessage(selected.id, 4), senderId: selected.otherUserId, createdAt: selected.lastMessageAt};
        const contactList = new Subject<Conversation[]>();
        const home = createHomeComponent({create: () => of(selected), listDirect: () => contactList, history: () => of({messages: [history]})} as unknown as ConversationService,
            {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
            {send: vi.fn().mockReturnValue(true), close: vi.fn()} as unknown as DataProviderService,
            {state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade);
        try {
            home.profile = {id: 'user-me'} as Profile;
            home.socketReady = true;
            home.startConversation({id: selected.otherUserId});
            home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read', payload: {conversation_id: selected.id, user_id: 'user-me', sequence: 4}});
            expect(home.selectedConversation?.unreadCount).toBe(0);
            contactList.next([selected]);
            contactList.complete();
            expect(home.conversations.value[0].unreadCount).toBe(0);
            expect(home.selectedConversation?.unreadCount).toBe(0);
        } finally {
            home.ngOnDestroy();
            window.localStorage.removeItem('zwei_selected_conversation');
        }
    });

    it('bounds a stuck unread recheck and its retry', fakeAsync(async () => {
        const row = {...conversation('slow-recheck'), unreadCount: 2};
        const first = new Subject<Conversation[]>();
        const retry = new Subject<Conversation[]>();
        const list = vi.fn().mockReturnValueOnce(of([row])).mockReturnValueOnce(first).mockReturnValueOnce(retry);
        const {home} = readHome(list);
        try {
            home.ngOnInit();
            home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read', payload: {conversation_id: row.id, user_id: 'user-me', sequence: 1}});
            await tick();
            expect(first.observed).toBe(true);
            await tick(10_000);
            expect(first.observed).toBe(false);
            expect(retry.observed).toBe(true);
            await tick(10_000);
            expect(retry.observed).toBe(false);
            expect(list).toHaveBeenCalledTimes(3);
            expect(home.conversations.value[0].unreadCount).toBe(2);
        } finally {
            home.ngOnDestroy();
        }
    }));

    for (const result of [0, 1, 'other-viewer-scope', 'removed', 'archive-switch'] as const) {
        it(`rechecks a loaded group beyond the first page after an account read (${result})`, async () => {
            const first = groupConversation('first-page');
            const later = {...groupConversation('later-page'), unreadCount: 3, members: [groupMember('user-me', 1)]};
            const lastPage = new Subject<{items: GroupConversation[]; nextCursor: null}>();
            const point = new Subject<GroupConversation>();
            const listGroupPage = vi.fn().mockReturnValueOnce(of({items: [later], nextCursor: 'third'})).mockReturnValueOnce(lastPage);
            const getGroup = vi.fn().mockReturnValue(point);
            const listHomeSnapshot = () => of({direct: [], groups: {items: [first], nextCursor: 'second'}});
            const {home} = readHome(() => of([]), undefined, {listHomeSnapshot, listGroupPage, getGroup});
            try {
                home.ngOnInit();
                home.loadMoreGroups();
                expect(listGroupPage).toHaveBeenCalledWith('second');
                home.loadMoreGroups();
                expect(listGroupPage).toHaveBeenCalledWith('third');
                home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read', payload: {conversation_id: later.id, user_id: 'user-me', sequence: 4}});
                await Promise.resolve();
                expect(getGroup).toHaveBeenCalledExactlyOnceWith(later.id);
                expect(lastPage.observed).toBe(true);
                if (result === 'removed') {
                    home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: {conversation_id: later.id, deleted: true, membership_revision: 2}});
                    expect(point.observed).toBe(false);
                }
                if (result === 'archive-switch') {
                    home.setArchiveMode('archived');
                    expect(point.observed).toBe(false);
                }
                const unreadCount = typeof result === 'number' ? result : 0;
                point.next({...later, unreadCount, members: result === 'other-viewer-scope' ? [groupMember('user-me', 5)] : later.members});
                point.complete();
                await Promise.resolve();
                expect(getGroup).toHaveBeenCalledTimes(1);
                lastPage.next({items: [later], nextCursor: null});
                lastPage.complete();
                const listed = home.conversations.value.find(item => item.id === later.id);
                if (result === 'removed' || result === 'archive-switch') expect(listed).toBeUndefined();
                else expect(listed?.unreadCount).toBe(result === 'other-viewer-scope' ? 3 : result);
                expect(getGroup).toHaveBeenCalledTimes(1);
            } finally {
                home.ngOnDestroy();
            }
        });
    }

    for (const phase of ['queued', 'snapshot', 'group point'] as const) {
        it(`keeps an unrelated unread recheck ${phase} after archiving a chat`, async () => {
            const other = {...conversation('remaining-direct'), unreadCount: 2};
            const archived = {...conversation('archived-direct'), unreadCount: 3};
            const later = {...groupConversation('remaining-group'), unreadCount: 2, members: [groupMember('user-me', 1)]};
            const row = phase === 'group point' ? later : other;
            const head = {direct: [archived, ...(phase === 'group point' ? [] : [other])], groups: {items: [], nextCursor: 'second'}};
            const recheck = new Subject<typeof head>();
            const point = new Subject<GroupConversation>();
            const listHomeSnapshot = vi.fn().mockReturnValueOnce(of(head)).mockReturnValueOnce(phase === 'group point' ? of(head) : recheck);
            const archiveConversation = vi.fn().mockReturnValue(of(undefined));
            const {home} = readHome(() => of([]), undefined, {
                listHomeSnapshot, archiveConversation, listGroupPage: () => of({items: [later], nextCursor: null}), getGroup: () => point,
            });
            try {
                home.ngOnInit();
                if (phase === 'group point') home.loadMoreGroups();
                for (const id of [row.id, archived.id]) {
                    home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read', payload: {conversation_id: id, user_id: 'user-me', sequence: 4}});
                }
                if (phase !== 'queued') await Promise.resolve();
                home.toggleArchive(archived);
                await Promise.resolve();
                expect(archiveConversation).toHaveBeenCalledExactlyOnceWith(archived.id);
                expect(home.archiveMode).toBe('active');
                if (phase === 'group point') {
                    expect(point.observed).toBe(true);
                    point.next({...later, unreadCount: 1});
                    point.complete();
                } else {
                    expect(recheck.observed).toBe(true);
                    recheck.next({...head, direct: [{...other, unreadCount: 1}, archived]});
                    recheck.complete();
                }
                expect(home.conversations.value.map(item => [item.id, item.unreadCount])).toEqual([[row.id, 1]]);
                expect(listHomeSnapshot).toHaveBeenCalledTimes(2);
            } finally {
                home.ngOnDestroy();
            }
        });
    }

    it('defers exactly one later-page recheck when a newer account read arrives during the first', async () => {
        const group = {...groupConversation('later-page-read'), unreadCount: 3, members: [groupMember('user-me', 1)]};
        const first = new Subject<GroupConversation>();
        const second = new Subject<GroupConversation>();
        const getGroup = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
        const {home} = readHome(() => of([]), undefined, {
            listHomeSnapshot: () => of({direct: [conversation('first-page')], groups: {items: [], nextCursor: 'later-page'}}),
            listGroupPage: () => of({items: [group], nextCursor: null}), getGroup,
        });
        const confirm = (sequence: number) => home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read',
            payload: {conversation_id: group.id, user_id: 'user-me', sequence}});
        try {
            home.ngOnInit();
            home.loadMoreGroups();
            confirm(4);
            await Promise.resolve();
            expect(first.observed).toBe(true);
            confirm(5);
            await Promise.resolve();
            expect(getGroup).toHaveBeenCalledTimes(1);
            first.next({...group, unreadCount: 2});
            first.complete();
            await Promise.resolve();
            expect(second.observed).toBe(true);
            expect(home.conversations.value.find(item => item.id === group.id)?.unreadCount).toBe(3);
            second.next({...group, unreadCount: 1});
            second.complete();
            await Promise.resolve();
            expect(home.conversations.value.find(item => item.id === group.id)?.unreadCount).toBe(1);
            expect(getGroup).toHaveBeenCalledTimes(2);
        } finally {
            home.ngOnDestroy();
        }
    });

    it('fences account read work when an old profile resolves after session loss', fakeAsync(async () => {
        window.localStorage.removeItem('zwei_selected_conversation');
        const selected = {...conversation('session-read'), unreadCount: 1};
        const profile = new Subject<Profile>();
        const history = {...ownMessage(selected.id, 4), senderId: selected.otherUserId};
        const {home, send, sessionChanges} = readHome(() => of([selected]), () => of({messages: [history]}), {}, () => profile);
        try {
            home.ngOnInit();
            sessionChanges.next();
            profile.next({id: 'user-me'} as Profile);
            home.selectConversation(selected);
            home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: {
                ...socketMessage('late-account', 'late-account', 'Message'), conversation_id: selected.id, sender_id: selected.otherUserId, sequence: 5,
            }});
            await tick(20_000);
            expect(send.mock.calls.filter(([event]) => event.type === 'conversation.read')).toHaveLength(0);
            expect(home.conversations.value[0].unreadCount).toBe(1);
        } finally {
            home.ngOnDestroy();
            window.localStorage.removeItem('zwei_selected_conversation');
        }
    }));

    it('coalesces ambiguous account reads and preserves a concurrent Home refresh', async () => {
        const first = {...conversation('first'), unreadCount: 3};
        const second = {...groupConversation('second'), unreadCount: 2};
        const regular = new Subject<Conversation[]>();
        const authoritative = new Subject<Conversation[]>();
        const list = vi.fn().mockReturnValueOnce(of([first, second])).mockReturnValueOnce(regular).mockReturnValueOnce(authoritative);
        const {home} = readHome(list);
        try {
            home.ngOnInit();
            home.refreshChats();
            for (const id of [first.id, second.id]) {
                home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read', payload: {conversation_id: id, user_id: 'user-me', sequence: 4}});
            }
            expect(home.conversations.value.map(item => item.unreadCount)).toEqual([2, 3]);
            await Promise.resolve();
            expect(list).toHaveBeenCalledTimes(3);
            expect(regular.observed).toBe(true);
            authoritative.next([{...first, unreadCount: 0}, {...second, unreadCount: 1}]);
            authoritative.complete();
            expect(home.conversations.value.map(item => item.unreadCount)).toEqual([1, 0]);
            regular.next([{...first, otherDisplayName: 'Updated peer'}, second]);
            regular.complete();
            expect(home.conversations.value.map(item => item.unreadCount)).toEqual([1, 0]);
            expect(home.conversations.value[1].otherDisplayName).toBe('Updated peer');
        } finally {
            home.ngOnDestroy();
        }
    });

    for (const archived of [false, true]) {
        it(`keeps live group activity across a delayed Home snapshot (archived: ${archived})`, () => {
            const group = {...groupConversation('unread-group'), unreadCount: 1};
            const liveAt = '2026-01-01T00:00:00.000005Z';
            const direct = {...conversation('newer-direct'), lastMessageAt: '2026-01-01T00:00:00.000004Z'};
            const delayed = new Subject<Conversation[]>();
            const list = vi.fn();
            if (archived) list.mockReturnValueOnce(of([direct]));
            list.mockReturnValueOnce(delayed).mockReturnValueOnce(of([direct, {...group, lastMessageAt: liveAt, unreadCount: 0}]));
            const {home} = readHome(list);
            try {
                home.ngOnInit();
                if (archived) home.setArchiveMode('archived');
                const live = {version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: {
                    ...socketMessage('live', 'live', 'Message'), conversation_id: group.id, sequence: 5, created_at: liveAt,
                }} as const;
                home.handleSocketEvent(live);
                delayed.next([direct, group]);
                delayed.complete();
                expect(home.conversations.value.map(item => item.id)).toEqual([group.id, direct.id]);
                expect(home.conversations.value[0]).toMatchObject({lastMessageAt: liveAt, unreadCount: 2});
                home.handleSocketEvent(live);
                expect(home.conversations.value[0].unreadCount).toBe(2);
                home.refreshChats();
                expect(home.conversations.value[0]).toMatchObject({lastMessageAt: liveAt, unreadCount: 0});
                home.handleSocketEvent(live);
                expect(home.conversations.value[0].unreadCount).toBe(0);
            } finally {
                home.ngOnDestroy();
            }
        });
    }

    for (const exit of ['visible', 'reopened', 'hidden', 'offline', 'session', 'destroyed'] as const) {
        it(`restores or cancels an unconfirmed read when ${exit}`, fakeAsync(async () => {
            window.localStorage.removeItem('zwei_selected_conversation');
            const selected = {...groupConversation('read-timeout'), unreadCount: 1, lastMessageAt: '2026-01-01T00:00:00.000004Z'};
            const incoming = {...ownMessage(selected.id, 4), senderId: 'peer', createdAt: selected.lastMessageAt};
            const {home, send, states, sessionChanges} = readHome(() => of([selected]), () => of({messages: [incoming]}));
            const reads = () => send.mock.calls.filter(([event]) => event.type === 'conversation.read');
            try {
                home.ngOnInit();
                home.selectConversation(selected);
                expect(reads()).toHaveLength(1);
                expect(home.conversations.value[0].unreadCount).toBe(0);
                if (exit === 'hidden') home.changeSection('people');
                if (exit === 'offline') states.next('offline');
                if (exit === 'session') sessionChanges.next();
                if (exit === 'destroyed') home.ngOnDestroy();
                if (exit === 'offline') expect(home.conversations.value[0].unreadCount).toBe(1);
                await tick(10_000);
                const retried = exit === 'visible' || exit === 'reopened';
                expect(reads()).toHaveLength(retried ? 2 : 1);
                if (retried || exit === 'hidden') expect(home.conversations.value[0].unreadCount).toBe(1);
                if (exit === 'hidden') {
                    home.changeSection('chats');
                    expect(reads()).toHaveLength(2);
                    expect(home.conversations.value[0].unreadCount).toBe(0);
                }
                if (exit === 'hidden' || exit === 'visible') {
                    home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read', payload: {conversation_id: selected.id, user_id: 'user-me', sequence: 4}});
                    expect(home.conversations.value[0].unreadCount).toBe(0);
                }
                await tick(10_000);
                expect(reads()).toHaveLength(retried || exit === 'hidden' ? 2 : 1);
                if (exit === 'reopened') {
                    home.changeSection('people');
                    home.changeSection('chats');
                    expect(reads()).toHaveLength(3);
                    expect(home.conversations.value[0].unreadCount).toBe(0);
                }
            } finally {
                if (exit !== 'destroyed') home.ngOnDestroy();
                window.localStorage.removeItem('zwei_selected_conversation');
            }
        }));
    }

    it('hydrates previously read messages without regressing a newer live read', () => {
        const page = new Subject<MessageHistory>();
        const home = createHomeComponent({history: () => page} as unknown as ConversationService, {} as AuthService,
            {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: vi.fn()} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.profile = {id:'user-me'} as Profile;
        const chat = conversation('old');
        home.conversations.next([chat]);
        home.selectConversation(chat);
        const messages = [ownMessage(chat.id, 4), ownMessage(chat.id, 2)];
        page.next({messages,peerReadCursors:[{userId:'user-old',sequence:2,visibleFromSequence:1}]});
        expect(home.hasBeenRead(messages[1])).toBe(true);
        expect(home.hasBeenRead(messages[0])).toBe(false);
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION,type:'conversation.read',payload:{conversation_id:chat.id,user_id:'user-old',sequence:4}});
        page.next({messages,peerReadCursors:[{userId:'user-old',sequence:2,visibleFromSequence:1}]});
        expect(home.hasBeenRead(messages[0])).toBe(true);
        page.complete();
    });

    it('excludes group members who joined after an outgoing message', () => {
        const group = groupConversation('group-read') as GroupConversation;
        group.members = [groupMember('user-me', 1), groupMember('later-member', 5)];
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: () => undefined } as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.profile = { id: 'user-me' } as Profile;
        historyComponent.selectedConversation = group;
        historyComponent.conversations.next([group]);
        historyComponent.messages = [ownMessage(group.id, 4)];
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read', payload: { conversation_id: group.id, user_id: 'later-member', sequence: 9, visible_from_sequence: 1 } });

        expect(historyComponent.isLatestReadMessage(historyComponent.messages[0])).toBe(false);
        expect(historyComponent.readReceiptLabel(historyComponent.messages[0])).toBe('Read by at least one member');
    });

    it('ignores inactive group members and marks only the latest qualifying outgoing message as cursors advance', () => {
        const group = groupConversation('group-read') as GroupConversation;
        group.members = [groupMember('user-me', 1), groupMember('member-a', 1), groupMember('member-b', 1)];
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: () => undefined } as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.profile = { id: 'user-me' } as Profile;
        historyComponent.selectedConversation = group;
        historyComponent.conversations.next([group]);
        historyComponent.messages = [ownMessage(group.id, 2), ownMessage(group.id, 4), ownMessage(group.id, 6)];
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read', payload: { conversation_id: group.id, user_id: 'member-a', sequence: 4, visible_from_sequence: 1 } });
        expect(historyComponent.isLatestReadMessage(historyComponent.messages[1])).toBe(true);
        expect(historyComponent.isLatestReadMessage(historyComponent.messages[0])).toBe(false);

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read', payload: { conversation_id: group.id, user_id: 'member-a', sequence: 6, visible_from_sequence: 1 } });
        expect(historyComponent.isLatestReadMessage(historyComponent.messages[2])).toBe(true);
        expect(historyComponent.isLatestReadMessage(historyComponent.messages[1])).toBe(false);

        group.members = group.members.filter(member => member.userId !== 'member-a');
        expect(historyComponent.isLatestReadMessage(historyComponent.messages[2])).toBe(false);
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read', payload: { conversation_id: group.id, user_id: 'member-b', sequence: 6, visible_from_sequence: 1 } });
        expect(historyComponent.isLatestReadMessage(historyComponent.messages[2])).toBe(true);
    });

    it('shows no group receipt without peer cursors while preserving direct peer receipts', () => {
        const group = groupConversation('group-read') as GroupConversation;
        group.members = [groupMember('user-me', 1), groupMember('member-a', 1)];
        const direct = conversation('direct-read');
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: () => undefined } as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.profile = { id: 'user-me' } as Profile;
        historyComponent.selectedConversation = group;
        historyComponent.conversations.next([group, direct]);
        const groupMessage = ownMessage(group.id, 3);
        const directMessage = ownMessage(direct.id, 3);
        historyComponent.messages = [groupMessage, directMessage];
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read', payload: { conversation_id: group.id, user_id: 'member-a', sequence: 3 } });
        expect(historyComponent.isLatestReadMessage(groupMessage)).toBe(false);
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read', payload: { conversation_id: direct.id, user_id: direct.otherUserId, sequence: 3 } });
        expect(historyComponent.isLatestReadMessage(directMessage)).toBe(true);
        expect(historyComponent.readReceiptLabel(directMessage)).toBe('Read by peer');
    });

    it('keeps the latest visible direct read marker when a newer legacy sticker is hidden', () => {
        const direct = conversation('direct-sticker-read');
        const visibleMessage = ownMessage(direct.id, 3);
        const hiddenSticker: Message = {...ownMessage(direct.id, 4), body: 'heart', contentType: 'sticker'};
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, {markForCheck: () => undefined} as ChangeDetectorRef, {} as DataProviderService, {close: () => undefined} as CallFacade);
        historyComponent.profile = {id: 'user-me'} as Profile;
        historyComponent.selectedConversation = direct;
        historyComponent.conversations.next([direct]);
        historyComponent.messages = [visibleMessage, hiddenSticker];
        historyComponent['peerReadSequences'].set(direct.id, hiddenSticker.sequence);

        expect(historyComponent.visibleMessages).toEqual([visibleMessage]);
        expect(historyComponent.isLatestReadMessage(visibleMessage)).toBe(true);
        expect(historyComponent.isLatestReadMessage(hiddenSticker)).toBe(false);
    });

    it('applies reconciliation account cursors monotonically without using the group scalar', () => {
        const group = groupConversation('group-read') as GroupConversation;
        group.members = [groupMember('user-me', 1), groupMember('member-a', 1), groupMember('member-b', 1)];
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: () => undefined } as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.profile = { id: 'user-me' } as Profile;
        historyComponent.selectedConversation = group;
        historyComponent.conversations.next([group]);
        historyComponent.messages = [ownMessage(group.id, 3)];
        (historyComponent as unknown as {
            recoveryGeneration: number;
            reconciliationRequest: unknown;
        }).recoveryGeneration = 2;
        (historyComponent as unknown as {
            reconciliationRequest: unknown;
        }).reconciliationRequest = { generation: 2, requestID: 'reconcile-group', conversationID: group.id };
        const payload = { ...reconciliationPayload(group.id, 3), messages: [], has_more: false, peer_read_sequence: 0, peer_read_cursors: [
                { user_id: 'member-a', sequence: 3, visible_from_sequence: 1 },
                { user_id: 'member-b', sequence: 2, visible_from_sequence: 1 },
            ] };

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.reconciled', request_id: 'reconcile-group', payload });

        expect(historyComponent.isLatestReadMessage(historyComponent.messages[0])).toBe(true);
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read', payload: { conversation_id: group.id, user_id: 'member-a', sequence: 1, visible_from_sequence: 1 } });
        expect(historyComponent.isLatestReadMessage(historyComponent.messages[0])).toBe(true);
    });

    it('previews formatted text without changing literal messages or code', () => {
        const selected = conversation('selected');
        const home = createHomeComponent({} as ConversationService, {} as AuthService,
            {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {} as DataProviderService,
            {state: {phase: 'idle'}} as unknown as CallFacade);
        home.selectedConversation = selected;
        const body = '**Bold** \\*literal\\* `a\\b`';
        const message = {id: 'latest', conversationId: selected.id, senderId: 'peer', clientMessageId: 'latest',
            sequence: 1, body, createdAt: selected.lastMessageAt};
        home.messages = [message];
        expect(home.conversationSubtitle(selected)).toBe(body);
        home.messages = [{...message, bodyFormat: 'basic_v1'}];
        expect(home.conversationSubtitle(selected)).toBe('Bold *literal* a\\b');
    });

    for (const section of ['people', 'calls', 'me'] as const) {
        it(`defers the read cursor until Chats replaces ${section}`, () => {
            const send = vi.fn().mockReturnValue(true);
            const selected = conversation('selected');
            const home = createHomeComponent({} as ConversationService, {} as AuthService,
                {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send} as unknown as DataProviderService,
                {state: {phase: 'idle'}} as unknown as CallFacade);
            home.profile = {id: 'user-me'} as Profile;
            home.selectedConversation = selected;
            home.conversations.next([selected]);
            home.socketReady = true;
            home.changeSection(section);
            home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: {
                id: 'hidden', conversation_id: selected.id, sender_id: selected.otherUserId, client_message_id: 'hidden',
                sequence: 2, body: 'While away', created_at: '2026-01-01T00:00:02Z',
            }});
            const read = {type: 'conversation.read', payload: {conversation_id: selected.id, sequence: 2}};
            expect(send).not.toHaveBeenCalledWith(read);
            expect(home.conversations.value[0].unreadCount).toBe(1);
            home.changeSection('chats');
            expect(send).toHaveBeenCalledWith(read);
            expect(home.conversations.value[0].unreadCount).toBe(0);
        });
    }

    for (const kind of ['direct', 'group'] as const) {
        for (const destination of ['another chat', 'chats rail'] as const) {
            it(`keeps late history unread when an active ${kind} call minimizes on navigation to ${destination}`, () => {
                const send = vi.fn<(event: ClientSocketEvent) => boolean>().mockReturnValue(true);
                const lateHistory = new Subject<MessageHistory>();
                const chat = {...(kind === 'group' ? groupConversation('hidden') : conversation('hidden')), unreadCount: 1};
                const other = conversation('other');
                const incoming = {...ownMessage(chat.id, 9), senderId: 'peer'};
                const call = {state: kind === 'direct' ? {phase: 'active', conversationID: chat.id} : {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade;
                const groupCall = kind === 'group' ? {isOngoing: true, state: {phase: 'active', peers: [], room: {conversation_id: chat.id}},
                    cancelDeferredIntentForConversation: vi.fn(), close: vi.fn()} as unknown as GroupCallFacade : undefined;
                const service = {history: (id: string) => id === chat.id ? lateHistory : of({messages: []})} as unknown as ConversationService;
                const home = createHomeComponent(service, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
                    {send, close: vi.fn()} as unknown as DataProviderService, call, undefined, groupCall);
                const reads = () => send.mock.calls.map(([event]) => event).filter(event => event.type === 'conversation.read');
                try {
                    home.profile = {id: 'user-me'} as Profile;
                    home.socketReady = true;
                    home.conversations.next([chat, other]);
                    home.selectConversation(chat, true);
                    expect(home.threadHidden).toBe(true);
                    lateHistory.next({messages: [incoming]});
                    lateHistory.complete();
                    expect(reads()).toHaveLength(0);
                    expect(home.conversations.value.find(item => item.id === chat.id)?.unreadCount).toBe(1);
                    if (destination === 'another chat') home.selectConversation(other);
                    else home.closeConversation();
                    expect(home.selectedConversation?.id).toBe(destination === 'another chat' ? other.id : undefined);
                    expect(kind === 'group' ? home.groupCallMinimized : home.isCallMinimized()).toBe(true);
                    expect(reads()).toHaveLength(0);
                    expect(home.conversations.value.find(item => item.id === chat.id)?.unreadCount).toBe(1);
                } finally {
                    home.ngOnDestroy();
                    window.localStorage.removeItem('zwei_selected_conversation');
                }
            });
        }
    }

    it('restores a minimized group from People without marking the previous chat read', () => {
        const send = vi.fn<(event: ClientSocketEvent) => boolean>().mockReturnValue(true);
        const chat = {...conversation('previous-chat'), unreadCount: 1};
        const group = {...groupConversation('room-chat'), unreadCount: 1};
        const groupCall = {isOngoing: true, state: {phase: 'active', peers: [], room: {conversation_id: group.id}},
            cancelDeferredIntentForConversation: vi.fn(), close: vi.fn()} as unknown as GroupCallFacade;
        const history = (id: string) => of({messages: [{...ownMessage(id, 9), senderId: 'peer'}]});
        const home = createHomeComponent({history} as unknown as ConversationService, {} as AuthService,
            {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send, close: vi.fn()} as unknown as DataProviderService,
            {state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade, undefined, groupCall);
        const reads = () => send.mock.calls.map(([event]) => event).filter(event => event.type === 'conversation.read');
        try {
            home.profile = {id: 'user-me'} as Profile;
            home.socketReady = true;
            home.conversations.next([chat, group]);
            home.selectedConversation = chat;
            home.messages = [{...ownMessage(chat.id, 4), senderId: 'peer'}];
            home.changeSection('people');
            expect(home.threadHidden).toBe(true);
            expect(home.groupCallMinimized).toBe(true);
            expect(reads()).toHaveLength(0);
            home.restoreGroupCall();
            expect(home.section).toBe('chats');
            expect(home.selectedConversation?.id).toBe(group.id);
            expect(home.threadHidden).toBe(true);
            expect(reads()).toHaveLength(0);
            expect(home.conversations.value.find(item => item.id === chat.id)?.unreadCount).toBe(1);
            home.minimizeGroupCall();
            expect(reads()).toEqual([{type: 'conversation.read', payload: {conversation_id: group.id, sequence: 9}}]);
            expect(home.conversations.value.find(item => item.id === group.id)?.unreadCount).toBe(0);
        } finally {
            home.ngOnDestroy();
            window.localStorage.removeItem('zwei_selected_conversation');
        }
    });

    it('defers read submission and timeout retry until the selected thread is visible in the document', fakeAsync(async () => {
        window.localStorage.removeItem('zwei_selected_conversation');
        let hidden = true;
        const visibility = vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
        const chat = {...conversation('background-tab'), unreadCount: 1};
        const {home, send} = readHome(() => of([chat]), () => of({messages: [{...ownMessage(chat.id, 4), senderId: 'peer'}]}));
        const reads = () => send.mock.calls.map(([event]) => event).filter(event => event.type === 'conversation.read');
        const changeVisibility = (next: boolean) => { hidden = next; document.dispatchEvent(new Event('visibilitychange')); };
        try {
            home.ngOnInit();
            home.selectConversation(chat);
            expect(reads()).toHaveLength(0);
            expect(home.conversations.value[0].unreadCount).toBe(1);
            changeVisibility(false);
            expect(reads()).toEqual([{type: 'conversation.read', payload: {conversation_id: chat.id, sequence: 4}}]);
            expect(home.conversations.value[0].unreadCount).toBe(0);
            changeVisibility(true);
            await tick(10_000);
            expect(reads()).toHaveLength(1);
            expect(home.conversations.value[0].unreadCount).toBe(1);
            changeVisibility(false);
            changeVisibility(false);
            expect(reads()).toHaveLength(2);
            home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.read', payload: {conversation_id: chat.id, user_id: 'user-me', sequence: 4}});
            await tick(10_000);
            expect(reads()).toHaveLength(2);
            expect(home.conversations.value[0].unreadCount).toBe(0);
        } finally {
            visibility.mockRestore();
            home.ngOnDestroy();
            window.localStorage.removeItem('zwei_selected_conversation');
        }
    }));

    it('keeps hidden group history and reconciliation unread until the stage reveals Messages', () => {
        window.localStorage.removeItem('zwei_selected_conversation');
        const group = {...groupConversation('recovered-call'), unreadCount: 1, lastMessageAt: '2026-01-01T00:00:00.000004Z'};
        const history = new Subject<MessageHistory>();
        const states = new BehaviorSubject<ConnectionState>('ready');
        const recover = vi.fn<(id: string, after: number, request: string) => boolean>().mockReturnValue(true);
        const send = vi.fn<(event: ClientSocketEvent) => boolean>().mockReturnValue(true);
        const groupCall = {isOngoing: true, state$: NEVER, state: {phase: 'active', peers: [], room: {conversation_id: group.id}},
            cancelDeferredIntentForConversation: vi.fn(), close: vi.fn()} as unknown as GroupCallFacade;
        const home = createHomeComponent({list: () => of([group]), history: () => history} as unknown as ConversationService,
            {profile: () => of({id: 'user-me'})} as unknown as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
            {send, recover, connectionStateChanges: states, getObservable: () => NEVER, close: vi.fn()} as unknown as DataProviderService,
            {state$: NEVER, state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade, undefined, groupCall);
        const reads = () => send.mock.calls.map(([event]) => event).filter(event => event.type === 'conversation.read');
        try {
            home.ngOnInit();
            home.selectConversation(group, true);
            expect(home.threadHidden).toBe(true);
            const loaded = {...ownMessage(group.id, 4), senderId: 'peer', createdAt: group.lastMessageAt};
            history.next({messages: [loaded]});
            history.complete();
            expect(home.messages).toEqual([loaded]);
            expect(reads()).toHaveLength(0);
            states.next('recovering');
            const request = recover.mock.lastCall;
            if (!request) throw new Error('Expected selected history to reconcile');
            expect(request[0]).toBe(group.id);
            const recovered = [
                {...socketMessage(loaded.id, loaded.clientMessageId, loaded.body), conversation_id: group.id, sender_id: loaded.senderId,
                    sequence: loaded.sequence, created_at: loaded.createdAt},
                {...socketMessage('recovered-peer', 'recovered-peer', 'New while offline'), conversation_id: group.id,
                    sequence: 5, created_at: '2026-01-01T00:00:00.000005Z'},
            ];
            home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.reconciled', request_id: request[2], payload: {
                ...reconciliationPayload(group.id, 5), messages: recovered.filter(message => message.sequence > request[1]),
                own_read_sequence: 0, peer_read_sequence: 0, high_watermark: 5, has_more: false,
            }});
            states.next('ready');
            expect(home.threadHidden).toBe(true);
            expect(reads()).toHaveLength(0);
            expect(home.conversations.value[0].unreadCount).toBe(2);
            home.toggleStageMessages();
            expect(home.threadHidden).toBe(false);
            expect(reads()).toEqual([{type: 'conversation.read', payload: {conversation_id: group.id, sequence: 5}}]);
            expect(home.conversations.value[0].unreadCount).toBe(0);
        } finally {
            home.ngOnDestroy();
            window.localStorage.removeItem('zwei_selected_conversation');
        }
    });

    for (const kind of ['direct', 'group'] as const) {
        it(`marks unread once on a desktop ${kind} camera transition that reveals the thread`, fakeAsync(async () => {
            window.localStorage.removeItem('zwei_selected_conversation');
            const chat = {...(kind === 'group' ? groupConversation('camera-chat') : conversation('camera-chat')), unreadCount: 1};
            const directState = new BehaviorSubject<CallState>((kind === 'direct' ? {phase: 'active', conversationID: chat.id} : {phase: 'idle'}) as CallState);
            const groupState = new BehaviorSubject<GroupCallState>({
                phase: 'active', peers: [], room: {room_id: 'camera-room', conversation_id: chat.id, generation: 1,
                    membership_revision: 1, status: 'active', expires_at: '2026-01-01T01:00:00Z', participants: []},
                muted: false, sharing: false, screenShareAudioEnabled: false, screenShareAudioActive: false, shareTransitioning: false,
                inputDevices: [], outputDevices: [], audioPlaybackBlocked: false, statusLabel: 'Connected',
            });
            const send = vi.fn<(event: ClientSocketEvent) => boolean>().mockReturnValue(true);
            const groupCall = kind === 'group' ? {get state() {return groupState.value;}, state$: groupState, isOngoing: true,
                cancelDeferredIntentForConversation: vi.fn(), close: vi.fn()} as unknown as GroupCallFacade : undefined;
            const home = createHomeComponent({list: () => of([chat]), history: () => of({messages: [{...ownMessage(chat.id, 5), senderId: 'peer'}]})} as unknown as ConversationService,
                {profile: () => of({id: 'user-me'})} as unknown as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
                {send, connectionStateChanges: of('ready'), getObservable: () => NEVER, close: vi.fn()} as unknown as DataProviderService,
                {get state() {return directState.value;}, state$: directState, close: vi.fn()} as unknown as CallFacade, undefined, groupCall);
            const cameraStream = new MediaStream();
            const reads = () => send.mock.calls.map(([event]) => event).filter(event => event.type === 'conversation.read');
            try {
                home.narrowStage = false;
                home.ngOnInit();
                home.selectConversation(chat, true);
                expect(home.threadHidden).toBe(true);
                expect(reads()).toHaveLength(0);
                if (kind === 'group') groupState.next({...groupState.value, cameraStream});
                else directState.next({...directState.value, cameraStream});
                expect(home.threadHidden).toBe(false);
                expect(reads()).toEqual([{type: 'conversation.read', payload: {conversation_id: chat.id, sequence: 5}}]);
                expect(home.conversations.value[0].unreadCount).toBe(0);
                await tick(20_000);
                expect(reads()).toHaveLength(2);
                if (kind === 'group') groupState.next({...groupState.value, muted: true});
                else directState.next({...directState.value, muted: true});
                await tick(1_000);
                expect(reads()).toHaveLength(2);
                expect(home.conversations.value[0].unreadCount).toBe(1);
            } finally {
                home.ngOnDestroy();
                window.localStorage.removeItem('zwei_selected_conversation');
            }
        }));
    }

    it('shows an unread badge for an incoming message while the call surface is open', () => {
        const send = vi.fn().mockName('send').mockReturnValue(true);
        const selected = conversation('selected');
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send } as unknown as DataProviderService, { state: { phase: 'active', conversationID: selected.id }, close: () => undefined } as unknown as CallFacade);
        historyComponent.profile = { id: 'user-me' } as Profile;
        historyComponent.selectedConversation = selected;
        historyComponent.conversations.next([selected]);
        historyComponent.socketReady = true;

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: { id: 'call-message', conversation_id: selected.id, sender_id: selected.otherUserId, client_message_id: 'call-message', sequence: 2, body: 'While calling', created_at: '2026-01-01T00:00:02Z' } });

        expect(historyComponent.conversations.getValue()[0].unreadCount).toBe(1);
        expect(send).not.toHaveBeenCalledWith({ type: 'conversation.read', payload: { conversation_id: selected.id, sequence: 2 } });
    });

    it('marks call-time messages read when the call is minimized', () => {
        const send = vi.fn().mockName('send').mockReturnValue(true);
        const selected = conversation('selected');
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send } as unknown as DataProviderService, { state: { phase: 'active', conversationID: selected.id }, close: () => undefined } as unknown as CallFacade);
        historyComponent.profile = { id: 'user-me' } as Profile;
        historyComponent.selectedConversation = selected;
        historyComponent.conversations.next([{ ...selected, unreadCount: 1 }]);
        historyComponent.messages = [{ id: 'call-message', conversationId: selected.id, senderId: selected.otherUserId, clientMessageId: 'call-message', sequence: 2, body: 'While calling', createdAt: '2026-01-01T00:00:02Z' }];
        historyComponent.socketReady = true;

        historyComponent.minimizeCall();

        expect(send).toHaveBeenCalledWith({ type: 'conversation.read', payload: { conversation_id: selected.id, sequence: 2 } });
        expect(historyComponent.conversations.getValue()[0].unreadCount).toBe(0);
    });

    it('refreshes typing while composing so the peer indicator does not expire', fakeAsync(async () => {
        const send = vi.fn().mockName('send').mockReturnValue(true);
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send, close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.selectedConversation = conversation('peer');
        historyComponent.socketReady = true;
        historyComponent.draft = 'First';

        historyComponent.onDraftChange();
        await tick(1200);
        historyComponent.draft = 'First continued';
        historyComponent.onDraftChange();

        expect(send).toHaveBeenCalledTimes(2);
        expect(vi.mocked(send).mock.calls).toEqual([
            [{ type: 'typing.start', payload: { conversation_id: 'peer' } }],
            [{ type: 'typing.start', payload: { conversation_id: 'peer' } }],
        ]);
        historyComponent.ngOnDestroy();
    }));

    it('sends typing.stop when a refresh attempt fails after a successful start', fakeAsync(async () => {
        const send = vi.fn().mockName('send').mockReturnValueOnce(true).mockReturnValueOnce(false).mockReturnValue(true);
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send, close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.selectedConversation = conversation('typing-refresh-failure');
        historyComponent.socketReady = true;
        historyComponent.draft = 'First';

        historyComponent.onDraftChange();
        await tick(1200);
        historyComponent.draft = 'First continued';
        historyComponent.onDraftChange();
        await tick(2000);

        expect(vi.mocked(send).mock.calls.filter(([event]) => event.type === 'typing.start' || event.type === 'typing.stop')).toEqual([
            [{ type: 'typing.start', payload: { conversation_id: 'typing-refresh-failure' } }],
            [{ type: 'typing.start', payload: { conversation_id: 'typing-refresh-failure' } }],
            [{ type: 'typing.stop', payload: { conversation_id: 'typing-refresh-failure' } }],
        ]);
        historyComponent.ngOnDestroy();
    }));

    it('stops typing in the old group before switching and cancels its delayed stop', fakeAsync(async () => {
        const send = vi.fn().mockName('send').mockReturnValue(true);
        const historyComponent = createHomeComponent({ history: () => of({ messages: [] }) } as unknown as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send, close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
        const oldGroup = groupConversation('old-group');
        const newGroup = groupConversation('new-group');
        historyComponent.selectedConversation = oldGroup;
        historyComponent.socketReady = true;
        historyComponent.draft = 'typing';
        historyComponent.onDraftChange();

        historyComponent.selectConversation(newGroup);
        await tick(2001);

        expect(vi.mocked(send).mock.calls.filter(([event]) => event.type === 'typing.start' || event.type === 'typing.stop')).toEqual([
            [{ type: 'typing.start', payload: { conversation_id: oldGroup.id } }],
            [{ type: 'typing.stop', payload: { conversation_id: oldGroup.id } }],
        ]);
        expect(historyComponent.selectedConversation?.id).toBe(newGroup.id);
        historyComponent.ngOnDestroy();
    }));

    it('sends typing.stop to the original conversation exactly once before closing realtime on destroy', () => {
        const send = vi.fn().mockName('send').mockReturnValue(true);
        const close = vi.fn().mockName('close');
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send, close } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.selectedConversation = groupConversation('typing-conversation');
        historyComponent.socketReady = true;
        historyComponent.draft = 'typing';
        historyComponent.onDraftChange();

        historyComponent.selectedConversation = groupConversation('different-conversation');
        historyComponent.ngOnDestroy();

        expect(vi.mocked(send).mock.calls.filter(([event]) => event.type === 'typing.stop')).toEqual([
            [{ type: 'typing.stop', payload: { conversation_id: 'typing-conversation' } }],
        ]);
        expect(close).toHaveBeenCalledTimes(1);
    });

    it('rejects expired or unavailable swipe and keyboard reply targets without disturbing a draft', () => {
        component.selectedConversation = conversation('active');
        component.draft = 'unsent';
        const row = ownMessage('active', 1);
        for (const invalid of [{expiresAt: new Date(Date.now() - 1).toISOString()}, {pending: true}, {uncertain: true},
            {deletedAt: row.createdAt}, {sequence: 0}, {conversationId: 'old'}, {kind: 'system' as const}, {contentType: 'sticker' as const}]) {
            component.startReply({...row, ...invalid});
            expect(component.replyTarget).toBeUndefined();
        }
        expect(component.draft).toBe('unsent');
    });

    it('opens message actions only for eligible rows and dismisses a deleted target', () => {
        fixture.detectChanges();
        const row = ownMessage('active', 1);
        component.selectedConversation = conversation('active');
        component.messages = [row];
        component.cancelGroupCreation();
        fixture.detectChanges();
        const host: HTMLElement = fixture.nativeElement;
        const bubble = host.querySelector('article.message-bubble');
        expect(bubble).not.toBeNull();
        const context = new MouseEvent('contextmenu', {bubbles: true, cancelable: true});
        bubble?.dispatchEvent(context);
        fixture.detectChanges();
        expect(context.defaultPrevented).toBe(true);
        expect(host.querySelector('dialog[open]')?.textContent).toContain('Reply');
        component.messages = [{...row, deletedAt: row.createdAt}];
        component.cancelGroupCreation();
        fixture.detectChanges();
        expect(host.querySelector('dialog[open]')).toBeNull();
        expect(host.querySelector('.reply-action')).toBeNull();
    });

    it('preserves the reply target and draft on enqueue failure, and sends a correlated reply on retry', () => {
        const send = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
        const target = {id: '00000000-0000-4000-8000-000000000001', conversationId: 'selected', senderId: 'peer', clientMessageId: 'target', sequence: 1, body: 'Original', createdAt: '2026-01-01T00:00:00Z'};
        const home = createHomeComponent({message: () => of(target)} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.profile = {id: 'user-1'} as Profile;
        home.socketReady = true;
        home.startReply(target);
        home.draft = 'Answer';
        home.sendMessage();
        expect(home.replyTarget).toEqual(target);
        expect(home.draft).toBe('Answer');
        home.socketReady = true;
        home.sendMessage();
        expect(send).toHaveBeenLastCalledWith(expect.objectContaining({type: 'message.reply.send', payload: expect.objectContaining({reply_to_message_id: target.id, body: 'Answer'})}));
        expect(home.messages[0].replyToMessageId).toBe(target.id);
        expect(home.replyTarget).toBeUndefined();
        home.ngOnDestroy();
    });

    it('keeps the target on an uncertain retry and cancels its timer after the original acknowledgement', fakeAsync(async () => {
        const target: Message = {id: '00000000-0000-4000-8000-000000000001', conversationId: 'selected', senderId: 'peer', clientMessageId: 'target', sequence: 1, body: 'Original', createdAt: '2026-01-01T00:00:00Z'};
        const send = vi.fn().mockReturnValue(true);
        const home = createHomeComponent({message: () => of(target)} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.profile = {id: 'user-1'} as Profile;
        home.socketReady = true;
        home.startReply(target);
        home.draft = 'Answer';
        home.sendMessage();
        const first = send.mock.calls[0][0];
        await tick(11_000);
        const retry = send.mock.calls[1][0];
        expect(retry).toMatchObject({type: 'message.reply.send', payload: {client_message_id: first.payload.client_message_id, reply_to_message_id: target.id}});
        expect(retry.request_id).not.toBe(first.request_id);
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.accepted', request_id: first.request_id, payload: {...socketMessage('durable', first.payload.client_message_id, 'Answer'), reply_to_message_id: target.id}});
        await tick(10000);
        expect(home.messages[0]).toMatchObject({id: 'durable', replyToMessageId: target.id});
        expect(home.messages[0].uncertain).toBeUndefined();
        home.ngOnDestroy();
    }));

    it('cancels quote lookups and clears reply state when navigating away', () => {
        const targetID = '00000000-0000-4000-8000-000000000001';
        const lookup = new Subject<Message>();
        const service = {message: () => lookup, history: () => of({messages: []})} as unknown as ConversationService;
        const home = createHomeComponent(service, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: () => true, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: {...socketMessage('reply', 'client', 'Answer'), conversation_id: 'selected', reply_to_message_id: targetID}});
        expect(home.replyQuotes.get(targetID)?.state).toBe('loading');
        home.selectConversation(conversation('other'));
        lookup.next({id: targetID, conversationId: 'selected', senderId: 'peer', clientMessageId: 'target', sequence: 1, body: 'Private', createdAt: '2026-01-01T00:00:00Z'});
        expect(home.replyQuotes.size).toBe(0);
        expect(home.replyTarget).toBeUndefined();
        home.ngOnDestroy();
    });

    it.each([[404, 'unavailable'], [503, 'error']] as const)('distinguishes reply lookup %s from loading', (status, expected) => {
        const targetID = '00000000-0000-4000-8000-000000000001';
        const lookup = new Subject<Message>();
        const home = createHomeComponent({message: () => lookup} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: () => true, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: {...socketMessage('reply', 'client', 'Answer'), conversation_id: 'selected', reply_to_message_id: targetID}});
        expect(home.replyQuotes.get(targetID)?.state).toBe('loading');
        lookup.error(new HttpErrorResponse({status}));
        expect(home.replyQuotes.get(targetID)?.state).toBe(expected);
        home.ngOnDestroy();
    });

    it('retries a rate-limited quote instead of retaining the error', fakeAsync(async () => {
        const targetID = '00000000-0000-4000-8000-000000000001';
        const target: Message = {id: targetID, conversationId: 'selected', senderId: 'peer', clientMessageId: 'target', sequence: 1, body: 'Original', createdAt: '2026-01-01T00:00:00Z'};
        const lookup = vi.fn().mockReturnValueOnce(throwError(() => new HttpErrorResponse({status: 429}))).mockReturnValueOnce(of(target));
        const home = createHomeComponent({message: lookup} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: () => true, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: {...socketMessage('reply', 'client', 'Answer'), conversation_id: 'selected', reply_to_message_id: targetID}});
        expect(home.replyQuotes.get(targetID)?.state).toBe('error');
        home.retryReplyQuote(targetID);
        await tick(60_000);
        expect(home.replyQuotes.get(targetID)?.message?.body).toBe('Original');
        home.ngOnDestroy();
    }));

    it('loads older pages for a quote jump and highlights the target', fakeAsync(async () => {
        const targetID = '00000000-0000-4000-8000-000000000001';
        const target: Message = {id: targetID, conversationId: 'selected', senderId: 'peer', clientMessageId: 'target', sequence: 1, body: 'Original', createdAt: '2026-01-01T00:00:00Z'};
        const history = vi.fn().mockReturnValueOnce(of({messages: [], nextCursor: 'older-2'})).mockReturnValueOnce(of({messages: [target]}));
        const home = createHomeComponent({message: () => of(target), history} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: () => true, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: {...socketMessage('reply', 'client', 'Answer'), conversation_id: 'selected', reply_to_message_id: targetID}});
        home.historyCursor = 'older-1';
        home.jumpToReply(targetID);
        await tick(1000);
        expect(history.mock.calls).toEqual([['selected', 'older-1'], ['selected', 'older-2']]);
        expect(home.highlightedMessageID).toBe(targetID);
        home.ngOnDestroy();
    }));

    it('revalidates a quote before jumping and removes expired text on 404', fakeAsync(async () => {
        const targetID = '00000000-0000-4000-8000-000000000001';
        const target: Message = {id: targetID, conversationId: 'selected', senderId: 'peer', clientMessageId: 'target', sequence: 1, body: 'Private', createdAt: '2026-01-01T00:00:00Z'};
        const lookup = vi.fn().mockReturnValueOnce(of(target)).mockReturnValueOnce(throwError(() => new HttpErrorResponse({status: 404})));
        const home = createHomeComponent({message: lookup} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: () => true, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: {...socketMessage('reply', 'client', 'Answer'), conversation_id: 'selected', reply_to_message_id: targetID}});
        home.startReply(target);
        home.jumpToReply(targetID);
        await tick(1000);
        expect(home.replyQuotes.get(targetID)).toEqual({state: 'unavailable'});
        expect(home.replyTarget).toBeUndefined();
        expect(home.highlightedMessageID).toBeUndefined();
        home.ngOnDestroy();
    }));

    it('does not let a deferred reply jump override a newer push intent', fakeAsync(async () => {
        const targetID = '00000000-0000-4000-8000-000000000001';
        const target: Message = {id: targetID, conversationId: 'selected', senderId: 'peer', clientMessageId: 'target', sequence: 1, body: 'Original', createdAt: '2026-01-01T00:00:00Z'};
        const deferred = new Subject<Message>();
        const lookup = vi.fn().mockReturnValueOnce(of(target)).mockReturnValueOnce(deferred);
        const intents = new Subject<PushClickIntent>();
        const home = createHomeComponent({message: lookup} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: () => true, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade, undefined, undefined, undefined, undefined, {intents} as unknown as PushClickService);
        home.selectedConversation = conversation('selected');
        home.messages = [target];
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: {...socketMessage('reply', 'client', 'Answer'), conversation_id: 'selected', reply_to_message_id: targetID}});
        home.jumpToReply(targetID);
        await tick(1000);
        intents.next({kind: 'message', conversationID: 'selected', messageID: '00000000-0000-4000-8000-000000000002'});
        deferred.next(target);
        deferred.complete();
        expect(home.highlightedMessageID).toBeUndefined();
        home.ngOnDestroy();
    }));

    it('keeps the selected timeline during refresh and resolves replies from the authorized page', () => {
        const target: Message = {id: 'target', conversationId: 'selected', senderId: 'peer', clientMessageId: 'original', sequence: 1, body: 'Original', createdAt: '2026-01-01T00:00:00Z'};
        const reply = {...target, id: 'reply', clientMessageId: 'answer', sequence: 2, body: 'Answer', replyToMessageId: target.id};
        const page = new Subject<{messages: Message[]}>();
        const lookup = vi.fn();
        const home = createHomeComponent({message: lookup, history: () => page} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: () => true, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.messages = [target];
        home.awayFromLatest = true;
        home.selectConversation(conversation('selected'));
        expect(home.messages).toEqual([target]);
        page.next({messages: [reply, target]});
        expect(home.replyQuotes.get(target.id)?.message?.body).toBe('Original');
        expect(lookup).not.toHaveBeenCalled();
        expect(home.awayFromLatest).toBe(true);
        home.ngOnDestroy();
    });

    it('revalidates cached quotes when history reloads', fakeAsync(async () => {
        const targetID = '00000000-0000-4000-8000-000000000001';
        const target: Message = {id: targetID, conversationId: 'selected', senderId: 'peer', clientMessageId: 'target', sequence: 1, body: 'Private', createdAt: '2026-01-01T00:00:00Z'};
        const reply: Message = {id: 'reply', conversationId: 'selected', senderId: 'peer', clientMessageId: 'reply-client', sequence: 2, body: 'Answer', createdAt: '2026-01-01T00:00:00Z', replyToMessageId: targetID};
        const lookup = vi.fn().mockReturnValueOnce(of(target)).mockReturnValueOnce(throwError(() => new HttpErrorResponse({status: 404})));
        const home = createHomeComponent({message: lookup, history: () => of({messages: [reply]})} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: () => true, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: {...socketMessage('reply', 'client', 'Answer'), conversation_id: 'selected', reply_to_message_id: targetID}});
        home.selectConversation(conversation('selected'));
        expect(home.replyQuotes.get(targetID)?.state).toBe('loading');
        await tick(1000);
        expect(home.replyQuotes.get(targetID)).toEqual({state: 'unavailable'});
        home.ngOnDestroy();
    }));

    it('revalidates cached quotes during reconciliation', fakeAsync(async () => {
        const targetID = '00000000-0000-4000-8000-000000000001';
        const target: Message = {id: targetID, conversationId: 'selected', senderId: 'peer', clientMessageId: 'target', sequence: 1, body: 'Private', createdAt: '2026-01-01T00:00:00Z'};
        const lookup = vi.fn().mockReturnValueOnce(of(target)).mockReturnValueOnce(throwError(() => new HttpErrorResponse({status: 404})));
        const home = createHomeComponent({message: lookup} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: () => true, close: () => undefined, finishRecovery: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: {...socketMessage('reply', 'client', 'Answer'), conversation_id: 'selected', reply_to_message_id: targetID}});
        (home as unknown as {recoveryGeneration: number; reconciliationRequest: unknown}).recoveryGeneration = 1;
        (home as unknown as {reconciliationRequest: unknown}).reconciliationRequest = {generation: 1, requestID: 'reconcile', conversationID: 'selected'};
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.reconciled', request_id: 'reconcile', payload: {...reconciliationPayload('selected', 2), messages: [{...socketMessage('reply', 'client', 'Answer'), reply_to_message_id: targetID}]}});
        expect(home.replyQuotes.get(targetID)?.state).toBe('loading');
        await tick(1000);
        expect(home.replyQuotes.get(targetID)).toEqual({state: 'unavailable'});
        home.ngOnDestroy();
    }));

    it('serializes many quote lookups and cancels queued work on navigation', fakeAsync(async () => {
        const lookup = vi.fn().mockReturnValue(NEVER);
        const home = createHomeComponent({message: lookup, history: () => of({messages: []})} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: () => true, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        for (let i = 1; i <= 130; i++) {
            const id = `00000000-0000-4000-8000-${i.toString().padStart(12, '0')}`;
            home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: {...socketMessage(`reply-${i}`, `client-${i}`, 'Answer'), conversation_id: 'selected', reply_to_message_id: id}});
        }
        expect(lookup).toHaveBeenCalledTimes(1);
        home.selectConversation(conversation('other'));
        await tick(2000);
        expect(lookup).toHaveBeenCalledTimes(1);
        expect(home.replyQuotes.size).toBe(0);
        home.ngOnDestroy();
    }));

    it('paces fast quote responses so a large history cannot exhaust the shared history limit', fakeAsync(async () => {
        const target: Message = {id: 'target', conversationId: 'selected', senderId: 'peer', clientMessageId: 'target', sequence: 1, body: 'Original', createdAt: '2026-01-01T00:00:00Z'};
        const lookup = vi.fn().mockReturnValue(of(target));
        const home = createHomeComponent({message: lookup} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: () => true, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        for (let i = 1; i <= 130; i++) {
            const id = `00000000-0000-4000-8000-${i.toString().padStart(12, '0')}`;
            home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: {...socketMessage(`reply-${i}`, `client-${i}`, 'Answer'), conversation_id: 'selected', reply_to_message_id: id}});
        }
        expect(lookup).toHaveBeenCalledTimes(1);
        await tick(10_000);
        expect(lookup).toHaveBeenCalledTimes(11);
        home.ngOnDestroy();
    }));

    it('continues a reply jump after the 10-page bound without reporting unavailable', fakeAsync(async () => {
        const targetID = '00000000-0000-4000-8000-000000000001';
        const target: Message = {id: targetID, conversationId: 'selected', senderId: 'peer', clientMessageId: 'target', sequence: 1, body: 'Original', createdAt: '2026-01-01T00:00:00Z'};
        let page = 0;
        const history = vi.fn().mockImplementation(() => { page++; return of(page === 12 ? {messages: [target]} : {messages: [], nextCursor: `cursor-${page}`}); });
        const home = createHomeComponent({message: () => of(target), history} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: () => true, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: {...socketMessage('reply', 'client', 'Answer'), conversation_id: 'selected', reply_to_message_id: targetID}});
        home.historyCursor = 'start';
        home.jumpToReply(targetID);
        await tick(1000);
        expect(history).toHaveBeenCalledTimes(10);
        expect(home.pushCallNotice).toContain('try again');
        home.jumpToReply(targetID);
        await tick(1000);
        expect(history).toHaveBeenCalledTimes(12);
        expect(home.highlightedMessageID).toBe(targetID);
        home.ngOnDestroy();
    }));

    it('stops a reply jump on a repeated cursor with a recoverable notice', fakeAsync(async () => {
        const targetID = '00000000-0000-4000-8000-000000000001';
        const target: Message = {id: targetID, conversationId: 'selected', senderId: 'peer', clientMessageId: 'target', sequence: 1, body: 'Original', createdAt: '2026-01-01T00:00:00Z'};
        const history = vi.fn().mockReturnValue(of({messages: [], nextCursor: 'same'}));
        const home = createHomeComponent({message: () => of(target), history} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: () => true, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: {...socketMessage('reply', 'client', 'Answer'), conversation_id: 'selected', reply_to_message_id: targetID}});
        home.historyCursor = 'same';
        home.jumpToReply(targetID);
        await tick(1000);
        expect(history).toHaveBeenCalledTimes(1);
        expect(home.pushCallNotice).toContain('try again');
        home.ngOnDestroy();
    }));

    it('allows retrying a reply jump after history returns 429', fakeAsync(async () => {
        const targetID = '00000000-0000-4000-8000-000000000001';
        const target: Message = {id: targetID, conversationId: 'selected', senderId: 'peer', clientMessageId: 'target', sequence: 1, body: 'Original', createdAt: '2026-01-01T00:00:00Z'};
        const history = vi.fn().mockReturnValueOnce(throwError(() => new HttpErrorResponse({status: 429}))).mockReturnValueOnce(of({messages: [target]}));
        const home = createHomeComponent({message: () => of(target), history} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: () => true, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.selectedConversation = conversation('selected');
        home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.created', payload: {...socketMessage('reply', 'client', 'Answer'), conversation_id: 'selected', reply_to_message_id: targetID}});
        home.historyCursor = 'older';
        home.jumpToReply(targetID);
        await tick(1000);
        expect(home.pushCallNotice).toContain('try again');
        expect(home.historyCursor).toBe('older');
        home.jumpToReply(targetID);
        await tick(1000);
        expect(history).toHaveBeenCalledTimes(2);
        expect(home.highlightedMessageID).toBe(targetID);
        home.ngOnDestroy();
    }));

    it('keeps multiple sent messages pending until their matching acknowledgements arrive', () => {
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade);
        const send = vi.fn().mockName('send').mockReturnValue(true);
        (historyComponent as unknown as {
            dataProvider: {
                send: typeof send;
                close(): void;
            };
        }).dataProvider = { send, close: () => undefined };
        historyComponent.selectedConversation = conversation('selected');
        historyComponent.profile = { id: 'user-1' } as any;
        historyComponent.socketReady = true;

        historyComponent.draft = 'First';
        historyComponent.sendMessage();
        historyComponent.draft = 'Second';
        historyComponent.sendMessage();
        expect(send).toHaveBeenCalledTimes(2);
        expect(historyComponent.messages.filter(message => message.pending)).toHaveLength(2);

        const firstRequest = vi.mocked(send).mock.calls[0][0] as {
            request_id: string;
            payload: {
                client_message_id: string;
            };
        };
        const secondRequest = vi.mocked(send).mock.calls[1][0] as {
            request_id: string;
            payload: {
                client_message_id: string;
            };
        };
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.accepted', request_id: secondRequest.request_id, payload: socketMessage('message-2', secondRequest.payload.client_message_id, 'Second') });
        expect(historyComponent.messages.find(message => message.clientMessageId === secondRequest.payload.client_message_id)?.pending).toBeUndefined();
        expect(historyComponent.messages.find(message => message.clientMessageId === firstRequest.payload.client_message_id)?.pending).toBe(true);

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.accepted', request_id: firstRequest.request_id, payload: socketMessage('message-1', firstRequest.payload.client_message_id, 'First') });
        expect(historyComponent.messages.some(message => message.pending)).toBe(false);
        historyComponent.ngOnDestroy();
    });

    it('retains the draft and avoids optimistic UI when message enqueue fails', () => {
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade);
        const send = vi.fn().mockName('send').mockReturnValue(false);
        (historyComponent as unknown as {
            dataProvider: {
                send: typeof send;
                close(): void;
            };
        }).dataProvider = { send, close: () => undefined };
        historyComponent.selectedConversation = conversation('selected');
        historyComponent.profile = { id: 'user-1' } as Profile;
        historyComponent.socketReady = true;
        historyComponent.draft = 'Retry this message';

        historyComponent.sendMessage();

        expect(historyComponent.draft).toBe('Retry this message');
        expect(historyComponent.messages).toEqual([]);
        expect(historyComponent.sendStatus).toBe('Secure connection was lost. Refresh to reconnect.');
        historyComponent.ngOnDestroy();
    });

    it('retains a timed-out send as uncertain until reconciliation returns its durable own message', fakeAsync(async () => {
        const send = vi.fn().mockName('send').mockReturnValue(true);
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { send, close: () => undefined } as unknown as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.selectedConversation = conversation('selected');
        historyComponent.profile = { id: 'user-1' } as Profile;
        historyComponent.socketReady = true;
        historyComponent.draft = 'Delayed';
        historyComponent.sendMessage();
        const lastSend = vi.mocked(send).mock.lastCall;
        if (!lastSend) throw new Error('Expected a send request.');
        const request = lastSend[0] as {
            request_id: string;
            payload: {
                client_message_id: string;
            };
        };

        await tick(10000);
        expect(historyComponent.messages[0]).toEqual(expect.objectContaining({ clientMessageId: request.payload.client_message_id, pending: false, uncertain: true }));

        (historyComponent as unknown as {
            recoveryGeneration: number;
            reconciliationRequest: unknown;
        }).recoveryGeneration = 1;
        (historyComponent as unknown as {
            reconciliationRequest: unknown;
        }).reconciliationRequest = { generation: 1, requestID: 'reconcile', conversationID: 'selected' };
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.reconciled', request_id: 'reconcile', payload: {
                ...reconciliationPayload('selected', 1),
                messages: [socketMessage('durable', request.payload.client_message_id, 'Delayed')],
            } });

        expect(historyComponent.messages.map(message => message.id)).toEqual(['durable']);
        expect(historyComponent.messages[0].pending).toBeUndefined();
        expect(historyComponent.messages[0].uncertain).toBeUndefined();
        historyComponent.ngOnDestroy();
    }));

    it('replays uncertain sends with fresh request IDs and resolves them independently out of order', fakeAsync(async () => {
        const connectionStateChanges = new BehaviorSubject<'offline' | 'connecting' | 'recovering' | 'ready' | 'failed'>('offline');
        const send = vi.fn().mockName('send').mockReturnValue(true);
        const historyComponent = createHomeComponent({ list: () => of([]) } as unknown as ConversationService, { profile: () => of({ id: 'user-1' } as Profile) } as unknown as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, { getObservable: () => EMPTY, connectionStateChanges, send, close: () => undefined } as unknown as DataProviderService, { state$: of({ phase: 'idle' }), close: () => undefined } as unknown as CallFacade);
        historyComponent.ngOnInit();
        historyComponent.selectedConversation = {...conversation('selected'), otherUserId: 'user-2', otherDisplayName: 'Alice'};
        historyComponent.profile = { id: 'user-1' } as Profile;
        historyComponent.socketReady = true;
        historyComponent.draft = '@Al';
        historyComponent.onDraftChange();
        expect(historyComponent.mentionSuggestions).toEqual([{userId: 'user-2', displayName: 'Alice'}]);
        historyComponent.selectMention();
        historyComponent.draft += 'First';
        historyComponent.onDraftChange();
        historyComponent.sendMessage();
        historyComponent.draft = 'Second';
        historyComponent.sendMessage();
        const messageRequests = () => vi.mocked(send).mock.calls
            .map(([event]) => event as {type?: string})
            .filter(event => event.type === 'message.send') as Array<{
            request_id: string;
            payload: {
                client_message_id: string;
                body: string;
                mentions?: {user_id: string; start: number; end: number}[];
            };
        }>;
        const [firstSend, secondSend] = messageRequests();
        expect(firstSend?.payload.mentions).toEqual([{user_id: 'user-2', start: 0, end: 6}]);

        await tick(11_000);
        connectionStateChanges.next('ready');
        const [, , firstReplay, secondReplay] = messageRequests();
        expect(firstSend).toBeDefined();
        expect(secondSend).toBeDefined();
        expect(firstReplay).toBeDefined();
        expect(secondReplay).toBeDefined();
        if (!firstSend || !secondSend || !firstReplay || !secondReplay) throw new Error('Expected both initial sends and retries.');
        expect(firstReplay.request_id).not.toBe(firstSend.request_id);
        expect(secondReplay.request_id).not.toBe(secondSend.request_id);
        expect(firstReplay.payload).toEqual(expect.objectContaining({ client_message_id: firstSend.payload.client_message_id, body: '@Alice First', content_type: 'text', mentions: [{user_id: 'user-2', start: 0, end: 6}] }));
        expect(secondReplay.payload).toEqual(expect.objectContaining({ client_message_id: secondSend.payload.client_message_id, body: 'Second', content_type: 'text' }));

        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.accepted', request_id: secondReplay.request_id, payload: socketMessage('second-durable', secondReplay.payload.client_message_id, 'Second') });
        historyComponent.handleSocketEvent({ version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.accepted', request_id: firstReplay.request_id, payload: socketMessage('first-durable', firstReplay.payload.client_message_id, '@Alice First') });
        expect(historyComponent.messages.map(message => message.id)).toEqual(['first-durable', 'second-durable']);
        expect(historyComponent.messages.some(message => message.pending || message.uncertain)).toBe(false);
        historyComponent.ngOnDestroy();
    }));

    describe('outgoing message recovery', () => {
        const selectedConversationKey = 'zwei_selected_conversation';

        beforeEach(() => window.localStorage.removeItem(selectedConversationKey));
        afterEach(() => window.localStorage.removeItem(selectedConversationKey));

        function startHome(selected: Conversation = {...conversation('selected'), otherUserId: 'user-2', otherDisplayName: 'Alice'}) {
            const other = conversation('other');
            const state = new BehaviorSubject<ConnectionState>('offline');
            const events = new Subject<MessageSocketEvent>();
            const sessionChanges = new Subject<void>();
            const send = vi.fn<(event: ClientSocketEvent) => boolean>().mockReturnValue(true);
            const recover = vi.fn<(conversationID: string, afterSequence: number, requestID: string) => boolean>().mockReturnValue(true);
            const history = vi.fn<() => Observable<MessageHistory>>().mockReturnValue(of({messages: []}));
            const list = vi.fn(() => of([selected, other]));
            const service = {history, list, message: () => EMPTY} as unknown as ConversationService;
            const auth = {profile: () => of({id: 'user-1'}), sessionChanges} as unknown as AuthService;
            const transport = {getObservable: () => events, connectionStateChanges: state, send, recover, finishRecovery: () => undefined, close: () => undefined} as unknown as DataProviderService;
            const home = createHomeComponent(service, auth, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, transport, {state$: of({phase: 'idle'}), close: () => undefined} as unknown as CallFacade);
            home.ngOnInit();
            state.next('ready');
            home.selectConversation(selected);
            const messageSends = () => send.mock.calls.map(([event]) => event).filter(event =>
                event.type === 'message.send' || event.type === 'message.reply.send' || event.type === 'message.formatted.send' || event.type === 'message.formatted.reply.send');
            const openRecovery = () => {
                state.next('failed');
                state.next('recovering');
                const request = recover.mock.lastCall;
                if (!request) throw new Error('Expected the selected conversation to reconcile before ready.');
                return request;
            };
            const reconnect = (messages: MessagePayload[] = []) => {
                const [conversationID, , requestID] = openRecovery();
                events.next({version: WEBSOCKET_PROTOCOL_VERSION, type: 'conversation.reconciled', request_id: requestID, payload: {
                    ...reconciliationPayload(conversationID, 1), messages, has_more: false,
                }});
                state.next('ready');
            };
            return {home, other, state, events, sessionChanges, history, messageSends, reconnect, openRecovery, list};
        }

        it.each([0, 10_000])('replays the original command after full recovery at %i ms', delay => fakeAsync(async () => {
            const {home, reconnect, messageSends} = startHome();
            const target = {...ownMessage('selected', 1), id: '00000000-0000-4000-8000-000000000001'};
            home.startReply(target);
            home.draft = '  @Al';
            home.onDraftChange();
            home.selectMention();
            home.draft += '**hello**';
            home.draftFormatted = true;
            home.sendMessage();
            const [original] = messageSends();
            expect(original).toMatchObject({type: 'message.formatted.reply.send', payload: {
                body: '@Alice **hello**', body_format: 'basic_v1', reply_to_message_id: target.id,
                mentions: [{user_id: 'user-2', start: 0, end: 6}],
            }});
            expect(home.draft).toBe('');

            await tick(delay);
            reconnect();

            expect(messageSends()).toHaveLength(2);
            const [, replay] = messageSends();
            expect(replay.payload).toEqual(original.payload);
            expect(replay.request_id).not.toBe(original.request_id);
            expect(home.messages).toEqual([expect.objectContaining({body: '@Alice **hello**', pending: true})]);
            home.ngOnDestroy();
        })());

        it.each(['history', 'reconciliation'])('settles a committed message from %s before replay', source => {
            const {home, history, reconnect, messageSends} = startHome();
            home.draft = 'Stored, but the reply was lost';
            home.sendMessage();
            const [original] = messageSends();
            const durable = socketMessage('durable', original.payload.client_message_id, original.payload.body);
            if (source === 'history') {
                history.mockReturnValueOnce(of({messages: [{...ownMessage('selected', 1), id: durable.id, senderId: durable.sender_id,
                    clientMessageId: durable.client_message_id, body: durable.body}]}));
            }
            reconnect(source === 'reconciliation' ? [durable] : []);

            expect(messageSends()).toHaveLength(1);
            expect(home.messages.map(message => message.id)).toEqual([durable.id]);
            home.ngOnDestroy();
        });

        it.each(['committed', 'failed', 'timed out'])('handles %s fallback history after rejected reconciliation', outcome => fakeAsync(async () => {
            const {home, other, state, events, history, messageSends, openRecovery} = startHome();
            home.draft = 'Message whose acknowledgement was lost';
            home.sendMessage();
            const [original] = messageSends();
            const [, , requestID] = openRecovery();
            const fallback = new Subject<MessageHistory>();
            history.mockReturnValueOnce(fallback);
            events.next({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.rejected', request_id: requestID, payload: {error: 'reconciliation rate limit exceeded'}});
            state.next('ready');
            expect(messageSends()).toHaveLength(1);

            home.selectConversation(other);
            home.draft = 'Other conversation remains usable';
            home.sendMessage();
            expect(messageSends().map(send => send.payload.conversation_id)).toEqual(['selected', 'other']);

            if (outcome === 'committed') {
                fallback.next({messages: [{...ownMessage('selected', 1), senderId: 'user-1', clientMessageId: original.payload.client_message_id, body: original.payload.body}]});
                fallback.complete();
                await tick(10_000);
                expect(messageSends()).toHaveLength(2);
            } else {
                if (outcome === 'failed') fallback.error(new Error('History unavailable'));
                else {
                    await tick(9_999);
                    expect(messageSends()).toHaveLength(2);
                    await tick(1);
                }
                expect(messageSends()).toHaveLength(3);
                expect(messageSends()[2].payload).toEqual(original.payload);
                expect(messageSends()[2].request_id).not.toBe(original.request_id);
            }
            home.ngOnDestroy();
        })());

        it('confirms only the matching outgoing row from fallback after returning to a chat', fakeAsync(async () => {
            const selected = conversation('selected');
            const {home, other, state, events, history, messageSends, openRecovery} = startHome(selected);
            home.draft = 'Stored during the interruption';
            home.sendMessage();
            const [original] = messageSends();
            const [, , requestID] = openRecovery();
            const fallback = new Subject<MessageHistory>();
            history.mockReturnValueOnce(fallback);
            events.next({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.rejected', request_id: requestID, payload: {error: 'reconciliation rate limit exceeded'}});
            state.next('ready');
            home.selectConversation(other);
            const currentHistory = new Subject<MessageHistory>();
            history.mockReturnValueOnce(currentHistory);
            home.selectConversation(selected);
            expect(home.messages).toEqual([expect.objectContaining({body: original.payload.body, uncertain: true})]);

            const durable = {...ownMessage(selected.id, 2), senderId: 'user-1', clientMessageId: original.payload.client_message_id, body: original.payload.body};
            const oldPeerMessage = {...ownMessage(selected.id, 1), senderId: selected.otherUserId};
            fallback.next({messages: [durable, oldPeerMessage], nextCursor: 'old-cursor'});
            fallback.complete();
            expect(home.messages).toEqual([durable]);
            expect(home.historyCursor).toBeUndefined();
            expect(home.isHistoryLoading).toBe(true);
            await tick(10_000);
            expect(messageSends()).toHaveLength(1);

            const newPeerMessage = {...ownMessage(selected.id, 3), senderId: selected.otherUserId};
            currentHistory.next({messages: [newPeerMessage], nextCursor: 'current-cursor'});
            currentHistory.complete();
            expect(home.messages).toEqual([durable, newPeerMessage]);
            expect(home.historyCursor).toBe('current-cursor');
            home.ngOnDestroy();
        }));

        it('isolates committed text, formatting and mentions across switch, Back, send and session change', () => {
            const first = {...conversation('first'), kind: 'direct' as const, otherUserId: 'user-2', otherDisplayName: 'Alice'};
            const {home, other, messageSends, sessionChanges} = startHome(first);
            home.draft = '@Al';
            home.onDraftChange();
            home.selectMention();
            const input = document.createElement('textarea');
            input.value = home.draft;
            input.select();
            home.applyFormat('bold', input);
            const formatted = home.draft;
            expect(home.draftFormatted).toBe(true);
            expect(home.draftMentionNames()).toEqual(['Alice']);
            home.selectConversation(other);
            expect(home.draft).toBe('');
            expect(home.draftFormatted).toBe(false);
            home.sendMessage();
            expect(messageSends()).toEqual([]);
            home.draft = 'Other only';
            home.onDraftChange();
            home.closeConversation();
            expect(home.draft).toBe('');
            home.selectConversation(first);
            expect(home.draft).toBe(formatted);
            expect(home.draftFormatted).toBe(true);
            expect(home.draftMentionNames()).toEqual(['Alice']);
            home.sendMessage();
            expect(messageSends()).toHaveLength(1);
            expect(messageSends()[0].payload).toMatchObject({conversation_id: first.id, body: formatted});
            home.selectConversation(other);
            expect(home.draft).toBe('Other only');
            home.selectConversation(first);
            expect(home.draft).toBe('');
            home.draft = 'New private text';
            sessionChanges.next();
            expect(home.draft).toBe('');
            home.selectConversation(other);
            expect(home.draft).toBe('');
            home.ngOnDestroy();
        });

        it.each([{joinedAt: '2026-02-01T00:00:00Z'}, {visibleFromSequence: 10}])('drops active group composer across rejoin without quarantine: %o', changed => {
            const self = groupMember('user-1', 1);
            const peer = groupMember('user-2', 1);
            const group = {...groupConversation('group'), members: [self, peer]};
            const {home, other, list, messageSends} = startHome(group);
            home.draft = '@';
            home.onDraftChange();
            home.selectMention();
            const input = document.createElement('textarea');
            input.value = home.draft;
            input.select();
            home.applyFormat('bold', input);
            const refresh = (membershipRevision: number, actor: GroupMember) => {
                const next = {...group, membershipRevision, members: [actor, {...peer, role: 'admin' as const}]};
                list.mockReturnValue(of([next, other]));
                home.refreshChats();
                expect(home.selectedConversation).toMatchObject({membershipRevision});
                return next;
            };
            refresh(2, {...self});
            expect(home.draft).toBe('**@user-2 **');
            expect(home.draftFormatted).toBe(true);
            expect(home.draftMentionNames()).toEqual(['user-2']);
            const rejoined = refresh(3, {...self, ...changed});
            const empty = () => {
                expect(home.draft).toBe('');
                expect(home.draftFormatted).toBe(false);
                expect(home.draftMentionNames()).toEqual([]);
                home.sendMessage();
                expect(messageSends()).toEqual([]);
            };
            empty();
            home.selectConversation(other);
            home.selectConversation(rejoined);
            empty();
            home.ngOnDestroy();
        });

        it('removes departed mention targets and discards parked drafts when group access becomes uncertain', () => {
            const group = {...groupConversation('group'), members: [groupMember('user-1', 1), groupMember('user-2', 1)]};
            const {home, other} = startHome(group);
            home.draft = '@';
            home.onDraftChange();
            home.selectMention();
            expect(home.draftMentionNames()).toEqual(['user-2']);
            home.selectConversation(other);
            home.selectConversation({...group, membershipRevision: 2, members: group.members.slice(0, 1)});
            expect(home.draft).toBe('@user-2 ');
            home.selectConversation({...group, membershipRevision: 3});
            expect(home.draftMentionNames()).toEqual([]);
            home.selectConversation(other);
            home.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed',
                payload: {conversation_id: group.id, membership_revision: 4, deleted: true}});
            home.selectConversation({...group, membershipRevision: 5});
            expect(home.draft).toBe('');
            home.ngOnDestroy();
        });

        it('recovers a send while a different conversation is selected', () => {
            const {home, other, reconnect, messageSends} = startHome();
            const selected = home.selectedConversation;
            if (!selected) throw new Error('Expected a selected conversation.');
            home.draft = 'Message for the first conversation';
            home.sendMessage();
            home.selectConversation(other);
            reconnect();

            expect(home.messages).toEqual([]);
            expect(messageSends()).toHaveLength(2);
            expect(messageSends()[1].payload).toEqual(messageSends()[0].payload);
            home.selectConversation(selected);
            expect(home.messages).toEqual([expect.objectContaining({conversationId: selected.id, body: 'Message for the first conversation', pending: true})]);
            home.ngOnDestroy();
        });

        it('backs off after a busy rejection across reconnect and ignores a stale rejection after replay', fakeAsync(async () => {
            const {home, events, reconnect, messageSends} = startHome();
            home.draft = 'Keep this';
            home.sendMessage();
            const [original] = messageSends();
            events.next({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.rejected', request_id: original.request_id, payload: {error: 'server busy; retry'}});
            reconnect();
            expect(messageSends()).toHaveLength(1);
            expect(home.messages).toEqual([expect.objectContaining({body: 'Keep this', uncertain: true})]);

            await tick(1_000);
            expect(messageSends()).toHaveLength(2);
            const [, replay] = messageSends();
            expect(replay.payload).toEqual(original.payload);
            expect(replay.request_id).not.toBe(original.request_id);
            events.next({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.rejected', request_id: original.request_id, payload: {error: 'invalid message'}});
            expect(home.messages[0]).toMatchObject({body: 'Keep this', pending: true});
            home.ngOnDestroy();
        }));

        it('discards a removed group send while another conversation is selected', fakeAsync(async () => {
            const group = groupConversation('group');
            const {home, other, events, reconnect, messageSends} = startHome(group);
            home.draft = 'Do not send on rejoin';
            home.sendMessage();
            home.selectConversation(other);
            events.next({version: WEBSOCKET_PROTOCOL_VERSION, type: 'group.membership.changed', payload: {
                conversation_id: group.id, membership_revision: 2, deleted: true,
            }});
            reconnect();
            await tick(20_000);
            expect(messageSends()).toHaveLength(1);
            expect(home.sendStatus).toContain('discarded');
            home.ngOnDestroy();
        }));

        it.each(['session change', 'teardown'])('cancels retries and clears optimistic rows on %s', outcome => fakeAsync(async () => {
            const {home, reconnect, sessionChanges, messageSends} = startHome();
            home.draft = 'Private text';
            home.sendMessage();
            await tick(10_000);
            if (outcome === 'session change') {
                sessionChanges.next();
                reconnect();
            } else home.ngOnDestroy();
            await tick(60_000);
            expect(home.messages).toEqual([]);
            expect(messageSends()).toHaveLength(1);
            if (outcome === 'session change') home.ngOnDestroy();
        })());

        it('bounds the queue and admits a waiting command when an acknowledgement arrives', () => {
            const {home, events, messageSends} = startHome();
            for (let index = 0; index < 51; index++) {
                home.draft = `Message ${index + 1}`;
                home.sendMessage();
            }
            expect(home.messages).toHaveLength(50);
            expect(home.draft).toBe('Message 51');
            expect(messageSends()).toHaveLength(4);
            const [first] = messageSends();
            events.next({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.accepted', request_id: first.request_id,
                payload: socketMessage('durable', first.payload.client_message_id, first.payload.body)});
            expect(messageSends().map(send => send.payload.body)).toEqual(['Message 1', 'Message 2', 'Message 3', 'Message 4', 'Message 5']);
            home.ngOnDestroy();
        });

        it.each(['reply', 'mentions'])('preserves a draft with invalid %s when all send slots are full', invalid => {
            const {home, events, messageSends} = startHome();
            for (let index = 0; index < 4; index++) {
                home.draft = `In flight ${index + 1}`;
                home.sendMessage();
            }
            const target = {...ownMessage('selected', 1), id: 'invalid-reply-id'};
            if (invalid === 'reply') home.startReply(target);
            else home['draftMentions'].push({userId: 'user-2', start: 0, end: 4});
            home.draft = 'Unsent draft';
            home.sendMessage();
            expect(home.draft).toBe('Unsent draft');
            expect(home.messages).toHaveLength(4);
            expect(home.socketReady).toBe(true);
            if (invalid === 'reply') expect(home.replyTarget).toEqual(target);

            home.replyTarget = undefined;
            home['draftMentions'].splice(0);
            home.sendMessage();
            const [first] = messageSends();
            events.next({version: WEBSOCKET_PROTOCOL_VERSION, type: 'message.accepted', request_id: first.request_id,
                payload: socketMessage('durable', first.payload.client_message_id, first.payload.body)});
            expect(messageSends()).toHaveLength(5);
            expect(messageSends()[4]).toMatchObject({type: 'message.send', payload: {body: 'Unsent draft'}});
            home.ngOnDestroy();
        });
    });

    it('applies only the current selected conversation reconciliation response', () => {
        const selected = conversation('selected');
        const historyComponent = createHomeComponent({} as ConversationService, {} as AuthService, { markForCheck: vi.fn().mockName('markForCheck') } as unknown as ChangeDetectorRef, {} as DataProviderService, { close: () => undefined } as CallFacade);
        historyComponent.selectedConversation = selected;
        historyComponent.messages = [{ id: 'existing', conversationId: selected.id, senderId: 'user-1', clientMessageId: 'existing', sequence: 2, body: 'Existing', createdAt: '2026-01-01T00:00:00Z' }];
        (historyComponent as unknown as {
            recoveryGeneration: number;
            reconciliationRequest: unknown;
        }).recoveryGeneration = 3;
        (historyComponent as unknown as {
            reconciliationRequest: unknown;
        }).reconciliationRequest = { generation: 3, requestID: 'current', conversationID: selected.id };

        historyComponent.handleSocketEvent({
            version: WEBSOCKET_PROTOCOL_VERSION,
            type: 'conversation.reconciled',
            request_id: 'stale',
            payload: reconciliationPayload(selected.id, 3),
        });
        expect(historyComponent.messages.map(message => message.id)).toEqual(['existing']);

        historyComponent.handleSocketEvent({
            version: WEBSOCKET_PROTOCOL_VERSION,
            type: 'conversation.reconciled',
            request_id: 'current',
            payload: reconciliationPayload(selected.id, 3),
        });
        expect(historyComponent.messages.map(message => message.id)).toEqual(['existing', 'reconciled']);
        expect(historyComponent.historyCursor).toBe('3');
    });

    it('loads later group pages once, merges by ID, and retries the same cursor after failure', () => {
        const request = new Subject<{items: GroupConversation[]; nextCursor: string | null}>();
        const retry = new Subject<{items: GroupConversation[]; nextCursor: string | null}>();
        const listGroupPage = vi.fn().mockName('listGroupPage').mockReturnValueOnce(request.asObservable()).mockReturnValueOnce(retry.asObservable());
        const home = createHomeComponent({listGroupPage} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {close: () => undefined} as DataProviderService, {close: () => undefined} as CallFacade);
        const first = groupConversation('page-first');
        const duplicate = {...first, name: 'Updated projection'};
        const second = groupConversation('page-second');
        home.conversations.next([first]);
        home.groupNextCursor = 'opaque-cursor';
        home.groupPageLoaded = true;

        home.loadMoreGroups();
        home.loadMoreGroups();
        expect(listGroupPage).toHaveBeenCalledTimes(1);
        expect(listGroupPage).toHaveBeenCalledWith('opaque-cursor');
        expect(home.groupPageLoading).toBe(true);
        request.error(new Error('temporary failure'));
        expect(home.groupPageError).toBe(true);
        expect(home.conversations.getValue()).toEqual([first]);

        home.loadMoreGroups();
        expect(listGroupPage).toHaveBeenCalledTimes(2);
        retry.next({items: [duplicate, second], nextCursor: null});
        retry.complete();
        expect(home.conversations.getValue().filter(item => item.kind === 'group').map(item => item.id).sort()).toEqual(['page-first', 'page-second']);
        const mergedFirst = home.conversations.getValue().find(item => item.id === first.id);
        expect(mergedFirst?.kind === 'group' ? mergedFirst.name : undefined).toBe('Updated projection');
        expect(home.canLoadMoreGroups()).toBe(false);
        expect(home.groupsExhausted).toBe(true);
        home.ngOnDestroy();
    });

    it('sorts activity instants across offsets and fractional precision before descending ID ties on refresh and page load', () => {
        const olderID = {...conversation('conversation-a'), lastMessageAt: '2026-01-02T00:00:00.100000000Z'};
        const newerID = {...conversation('conversation-z'), lastMessageAt: '2026-01-01T19:00:00.100-05:00'};
        const genuinelyNewer = {...conversation('conversation-m'), lastMessageAt: '2026-01-02T00:00:00.100000001Z'};
        const refreshing = createHomeComponent({listHomeSnapshot: () => of({direct: [olderID, newerID, genuinelyNewer], groups: {items: [], nextCursor: null}})} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {close: () => undefined} as DataProviderService, {close: () => undefined} as CallFacade);

        refreshing.refreshChats();

        expect(refreshing.conversations.getValue().map(item => item.id)).toEqual(['conversation-m', 'conversation-z', 'conversation-a']);
        refreshing.ngOnDestroy();

        const loadedGroupA = {...groupConversation('group-a'), lastMessageAt: '2026-01-02T00:00:00Z'};
        const loadedGroupZ = {...groupConversation('group-z'), lastMessageAt: '2026-01-01T19:00:00.000-05:00'};
        const newerGroup = {...groupConversation('group-m'), lastMessageAt: '2026-01-02T00:00:00.000000001Z'};
        const loading = createHomeComponent({listGroupPage: () => of({items: [loadedGroupA, loadedGroupZ, newerGroup], nextCursor: null})} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {close: () => undefined} as DataProviderService, {close: () => undefined} as CallFacade);
        loading.groupNextCursor = 'opaque-next-page';
        loading.loadMoreGroups();

        expect(loading.conversations.getValue().map(item => item.id)).toEqual(['group-m', 'group-z', 'group-a']);
        loading.ngOnDestroy();
    });

    it('hides all omitted group details while authorized revalidation is pending or fails', () => {
        const loaded = {...groupConversation('stale-on-refresh'), name: 'Secret group', unreadCount: 8, members: [groupMember('member', 1)]};
        const lookup = new Subject<GroupConversation>();
        const getGroup = vi.fn().mockName('getGroup').mockReturnValue(lookup.asObservable());
        const home = createHomeComponent({listHomeSnapshot: () => of({direct: [], groups: {items: [], nextCursor: null}}), getGroup} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {send: () => true, close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.conversations.next([loaded]);
        home.selectedConversation = loaded;
        home.messages = [{id: 'cached', conversationId: loaded.id, senderId: 'member', clientMessageId: 'cached', sequence: 1, body: 'Secret preview', createdAt: loaded.lastMessageAt}];

        home.refreshChats();

        expect(home.conversations.getValue()).toEqual([expect.objectContaining({id: loaded.id, name: 'Group access needs verification', accessNeedsVerification: true, members: [], unreadCount: 0})]);
        expect(home.selectedConversation).toBeUndefined();
        expect(home.messages).toEqual([]);
        expect(home.canManageGroup()).toBe(false);
        expect(getGroup).toHaveBeenCalledWith(loaded.id);
        lookup.error(new Error('temporary detail failure'));
        expect(home.conversations.getValue()).toEqual([expect.objectContaining({id: loaded.id, name: 'Group access needs verification', accessNeedsVerification: true, members: [], unreadCount: 0})]);
        expect(home.departedGroupRefreshFailed).toBe(true);
        home.ngOnDestroy();
    });

    it('restores selected history after an omitted later-page group is authorized, without disturbing call or navigation state', () => {
        const loaded = {...groupConversation('later-page-selected'), name: 'Private group'};
        const restored = {...loaded, name: 'Authorized group', membershipRevision: loaded.membershipRevision + 1};
        const failedLookup = new Subject<GroupConversation>();
        const authorizedLookup = new Subject<GroupConversation>();
        const laterPage = new Subject<{items: GroupConversation[]; nextCursor: string | null}>();
        const getGroup = vi.fn().mockName('getGroup').mockReturnValueOnce(failedLookup.asObservable()).mockReturnValueOnce(authorizedLookup.asObservable());
        const history = vi.fn().mockName('history').mockReturnValue(of({messages: [{id: 'restored-history', conversationId: loaded.id, senderId: 'peer', clientMessageId: 'history-client', sequence: 4, body: 'Authorized history', createdAt: loaded.lastMessageAt}]}));
        const callState: CallState = {phase: 'active', conversationID: 'ongoing-call'} as CallState;
        const closeCall = vi.fn().mockName('closeCall');
        const home = createHomeComponent(
            {listHomeSnapshot: () => of({direct: [], groups: {items: [], nextCursor: 'next-page'}}), listGroupPage: () => laterPage.asObservable(), getGroup, history} as unknown as ConversationService,
            {} as AuthService,
            {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
            {send: () => true, close: () => undefined} as unknown as DataProviderService,
            {state: callState, close: closeCall} as unknown as CallFacade,
        );
        home.groupNextCursor = 'next-page';
        home.loadMoreGroups();
        laterPage.next({items: [loaded], nextCursor: null});
        laterPage.complete();
        expect(home.conversations.getValue()).toContain(loaded);
        home.selectedConversation = loaded;
        home.messages = [{id: 'private-cache', conversationId: loaded.id, senderId: 'peer', clientMessageId: 'private-cache', sequence: 3, body: 'Must be hidden', createdAt: loaded.lastMessageAt}];
        home.minimizeCall();
        const navigationVersion = (home as unknown as {navigationIntentVersion: number}).navigationIntentVersion;

        home.refreshChats();

        expect(home.conversations.getValue()).toEqual([expect.objectContaining({id: loaded.id, name: 'Group access needs verification', accessNeedsVerification: true, members: [], unreadCount: 0})]);
        expect(home.selectedConversation).toBeUndefined();
        expect(home.messages).toEqual([]);
        expect(history).not.toHaveBeenCalled();
        expect(getGroup).toHaveBeenCalledTimes(1);

        failedLookup.error(new Error('temporary lookup failure'));
        expect(home.conversations.getValue()).toEqual([expect.objectContaining({id: loaded.id, name: 'Group access needs verification', accessNeedsVerification: true, members: [], unreadCount: 0})]);
        expect(home.selectedConversation).toBeUndefined();
        expect(home.messages).toEqual([]);
        expect(home.departedGroupRefreshFailed).toBe(true);

        home['groupAccess'].retryQuarantined();
        expect(getGroup).toHaveBeenCalledTimes(2);
        expect(home.selectedConversation).toBeUndefined();
        authorizedLookup.next(restored);
        authorizedLookup.complete();

        expect(home.selectedConversation).toEqual(restored);
        expect(home.conversations.getValue().find(item => item.id === loaded.id)).toEqual(restored);
        expect(home.messages.map(message => message.id)).toEqual(['restored-history']);
        expect(history).toHaveBeenCalledTimes(1);
        expect(history).toHaveBeenCalledWith(loaded.id, undefined);
        expect(home.isCallMinimized()).toBe(true);
        expect(home.call.state).toBe(callState);
        expect(closeCall).not.toHaveBeenCalled();
        expect((home as unknown as {navigationIntentVersion: number}).navigationIntentVersion).toBe(navigationVersion);
        home.ngOnDestroy();
    });

    it('refreshes from page one, upserts returned groups, and replaces omitted groups with data-free verification rows', () => {
        const previous = groupConversation('previously-loaded');
        const omitted = {...groupConversation('omitted-loaded'), name: 'Hidden name', unreadCount: 5};
        const fresh = {...previous, name: 'Fresh name', membershipRevision: 2};
        const service = {listHomeSnapshot: () => of({direct: [], groups: {items: [fresh], nextCursor: 'page-two'}})};
        const home = createHomeComponent(service as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {close: () => undefined} as DataProviderService, {close: () => undefined} as CallFacade);
        home.conversations.next([previous, omitted]);
        home.groupNextCursor = 'old-cursor';

        home.refreshChats();

        expect(home.groupNextCursor).toBe('page-two');
        expect(home.conversations.getValue().map(item => item.id).sort()).toEqual([previous.id, omitted.id].sort());
        expect(home.conversations.getValue().find(item => item.id === previous.id)).toMatchObject({name: 'Fresh name', membershipRevision: 2});
        expect(home.conversations.getValue().find(item => item.id === omitted.id)).toEqual(expect.objectContaining({
            id: omitted.id,
            kind: 'group',
            name: 'Group access needs verification',
            accessNeedsVerification: true,
            members: [],
            unreadCount: 0,
        }));
        home.ngOnDestroy();
    });

    it('keeps a data-free placeholder for an omitted group until a later authorized page restores it', () => {
        const group = groupConversation('restored-by-page');
        const page = new Subject<{items: GroupConversation[]; nextCursor: string | null}>();
        const service = {
            listHomeSnapshot: () => of({direct: [], groups: {items: [], nextCursor: 'cursor-one'}}),
            listGroupPage: () => page.asObservable(),
        };
        const home = createHomeComponent(service as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {close: () => undefined} as DataProviderService, {close: () => undefined} as CallFacade);
        home.conversations.next([group]);

        home.refreshChats();
        expect(home.conversations.getValue()).toEqual([expect.objectContaining({id: group.id, name: 'Group access needs verification', accessNeedsVerification: true, members: [], unreadCount: 0})]);
        home.loadMoreGroups();
        page.next({items: [group], nextCursor: null});
        page.complete();

        expect(home.conversations.getValue()).toEqual([group]);
        home.ngOnDestroy();
    });

    it('quarantines an omitted page-two group without aborting its rejoinable call and restores the same call after authorized GET', () => {
        const group = {...groupConversation('page-two-active'), name: 'Private group', members: [groupMember('secret-member', 1)]};
        const lookup = new Subject<GroupConversation>();
        const callState = {phase: 'active', room: {conversation_id: group.id}, localStream: {getTracks: () => []}};
        const abort = vi.fn().mockReturnValue(true);
        const canRejoin = vi.fn().mockReturnValue(true);
        const groupCall = {state: callState, abort, canRejoin, cancelDeferredIntentForConversation: () => undefined, get isOngoing() { return true; }} as unknown as GroupCallFacade;
        const history = vi.fn().mockReturnValue(of({messages: []}));
        const home = createHomeComponent(
            {listHomeSnapshot: () => of({direct: [], groups: {items: [], nextCursor: 'page-two'}}), getGroup: () => lookup.asObservable(), history} as unknown as ConversationService,
            {} as AuthService,
            {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
            {send: () => true, close: () => undefined} as unknown as DataProviderService,
            {close: () => undefined} as CallFacade,
            undefined,
            groupCall,
        );
        home.conversations.next([group]);
        home.selectedConversation = group;
        home.messages = [{id: 'private-message', conversationId: group.id, senderId: 'secret-member', clientMessageId: 'private', sequence: 1, body: 'Secret text', createdAt: group.lastMessageAt}];
        home.showGroupManager = true;

        home.refreshChats();

        expect(home.conversations.getValue()).toEqual([expect.objectContaining({id: group.id, name: 'Group access needs verification', accessNeedsVerification: true, members: [], unreadCount: 0})]);
        expect(home.selectedConversation).toBeUndefined();
        expect(home.messages).toEqual([]);
        expect(home.showGroupManager).toBe(false);
        expect(home.conversations.getValue()).toEqual([expect.objectContaining({id: group.id, name: 'Group access needs verification', accessNeedsVerification: true, members: [], unreadCount: 0})]);
        expect(abort).not.toHaveBeenCalled();
        expect(callState.room.conversation_id).toBe(group.id);

        lookup.next(group);
        lookup.complete();

        expect(home.selectedConversation).toEqual(group);
        expect(home.conversations.getValue()).toContainEqual(expect.objectContaining({id: group.id, name: group.name}));
        expect(history).toHaveBeenCalledWith(group.id, undefined);
        expect(abort).not.toHaveBeenCalled();
        home.ngOnDestroy();
    });

    it('aborts a rejoinable group call on recognized group-detail 404', () => {
        const group = groupConversation('missing-group');
        const lookup = new Subject<GroupConversation>();
        const abort = vi.fn().mockReturnValue(true);
        const groupCall = {state: {room: null}, canRejoin: (id: string) => id === group.id, abort} as unknown as GroupCallFacade;
        const home = createHomeComponent(
            {listHomeSnapshot: () => of({direct: [], groups: {items: [], nextCursor: null}}), getGroup: () => lookup.asObservable()} as unknown as ConversationService,
            {} as AuthService,
            {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
            {send: () => true, close: () => undefined} as unknown as DataProviderService,
            {close: () => undefined} as CallFacade,
            undefined,
            groupCall,
        );
        home.conversations.next([group]);
        home.selectedConversation = group;

        home.refreshChats();
        lookup.error(new GroupProjectionNotFoundError());

        expect(abort).toHaveBeenCalledOnce();
        expect(abort).toHaveBeenCalledWith(group.id);
        expect(home.conversations.getValue()).toEqual([]);
        home.ngOnDestroy();
    });

    it('fences group member search responses and exposes loading, empty, and error states distinctly', () => {
        const first = new Subject<UserSearchResult[]>();
        const second = new Subject<UserSearchResult[]>();
        const searchUsers = vi.fn().mockReturnValueOnce(first.asObservable()).mockReturnValueOnce(second.asObservable());
        const home = createHomeComponent({searchUsers} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.groupMemberQuery = 'al';
        home.searchGroupMembers();
        expect(home.groupMemberSearchState).toBe('loading');
        home.groupMemberQuery = 'alex';
        home.searchGroupMembers();
        const newerResult = {id: 'alex', display_name: 'Alex', email: 'alex@example.test'};
        second.next([newerResult]);
        expect(home.groupMemberResults).toEqual([newerResult]);
        expect(home.groupMemberSearchState).toBe('results');
        first.error(new Error('obsolete failure'));
        expect(home.groupMemberResults).toEqual([newerResult]);
        expect(home.groupMemberSearchState).toBe('results');

        const empty = new Subject<UserSearchResult[]>();
        searchUsers.mockReturnValueOnce(empty.asObservable());
        home.groupMemberQuery = 'nobody';
        home.searchGroupMembers();
        empty.next([]);
        expect(home.groupMemberSearchState).toBe('empty');
        expect(home.groupMemberResults).toEqual([]);

        const failed = new Subject<UserSearchResult[]>();
        searchUsers.mockReturnValueOnce(failed.asObservable());
        home.groupMemberQuery = 'failure';
        home.searchGroupMembers();
        failed.error(new Error('search failed'));
        expect(home.groupMemberSearchState).toBe('error');
        home.ngOnDestroy();
    });

    it('cancels superseded people searches and exposes visible main-search states', () => {
        const first = new Subject<UserSearchResult[]>();
        const second = new Subject<UserSearchResult[]>();
        const searchUsers = vi.fn().mockReturnValueOnce(first.asObservable()).mockReturnValueOnce(second.asObservable());
        const home = createHomeComponent({searchUsers} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {close: () => undefined} as unknown as DataProviderService, {close: () => undefined} as CallFacade);
        home.searchQuery = 'al';
        home.searchUsers();
        expect(home.searchState).toBe('loading');
        home.searchQuery = 'alex';
        home.searchUsers();
        expect(home.searchResults).toEqual([]);
        const result = {id: 'alex', display_name: 'Alex', email: 'alex@example.test'};
        second.next([result]);
        expect(home.searchResults).toEqual([result]);
        expect(home.searchState).toBe('results');
        first.next([{id: 'stale', display_name: 'Stale', email: 'stale@example.test'}]);
        expect(home.searchResults).toEqual([result]);

        const empty = new Subject<UserSearchResult[]>();
        searchUsers.mockReturnValueOnce(empty.asObservable());
        home.searchQuery = 'nobody';
        home.searchUsers();
        expect(home.searchResults).toEqual([]);
        empty.next([]);
        expect(home.searchState).toBe('empty');

        const failed = new Subject<UserSearchResult[]>();
        searchUsers.mockReturnValueOnce(failed.asObservable());
        home.searchQuery = 'failure';
        home.searchUsers();
        failed.error(new Error('invalid response'));
        expect(home.searchState).toBe('error');
        home.searchQuery = 'x';
        home.searchUsers();
        expect(home.searchState).toBe('idle');
        expect(home.searchResults).toEqual([]);
        home.ngOnDestroy();
    });

    it('does not let automatic pagination minimize a direct call or overwrite explicit navigation', () => {
        const page = new Subject<{items: GroupConversation[]; nextCursor: string | null}>();
        const direct = conversation('explicit-navigation');
        const minimizeCall = vi.fn().mockName('minimizeCall');
        const service = {listGroupPage: () => page.asObservable()};
        const home = createHomeComponent(service as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {close: () => undefined} as DataProviderService, {state: {phase: 'active'}, close: () => undefined} as unknown as CallFacade);
        vi.spyOn(home, 'minimizeCall').mockImplementation(minimizeCall);
        home.conversations.next([direct]);
        home.groupNextCursor = 'next';
        home.loadMoreGroups();
        home.selectConversation(direct);
        page.next({items: [groupConversation('automatically-loaded')], nextCursor: null});
        expect(home.selectedConversation?.id).toBe(direct.id);
        expect(minimizeCall).toHaveBeenCalledTimes(1);
        expect(home.conversations.getValue().map(item => item.id).sort()).toEqual([direct.id, 'automatically-loaded'].sort());
        home.ngOnDestroy();
    });

    it('keeps the row and selection when archive fails', () => {
        const archive = new Subject<void>();
        const item = conversation('keep-on-error');
        const home = createHomeComponent({archiveConversation: () => archive.asObservable()} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {close: () => undefined} as DataProviderService, {close: () => undefined} as CallFacade);
        home.conversations.next([item]);
        home.selectedConversation = item;

        home.toggleArchive(item);
        archive.error(new Error('network failure'));

        expect(home.conversations.getValue()).toEqual([item]);
        expect(home.selectedConversation?.id).toBe(item.id);
        expect(home.archiveActionError).toContain('still in your list');
        home.ngOnDestroy();
    });

    it('removes a successfully archived selection and ignores an older in-flight list response', () => {
        const staleList = new Subject<{direct: Conversation[]; groups: {items: GroupConversation[]; nextCursor: string | null}}>();
        const item = conversation('archive-success');
        const home = createHomeComponent({
            listHomeSnapshot: () => staleList.asObservable(),
            archiveConversation: () => of(undefined),
        } as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {close: () => undefined} as DataProviderService, {close: () => undefined} as CallFacade);
        home.conversations.next([item]);
        home.selectedConversation = item;

        home.refreshChats();
        home.toggleArchive(item);
        staleList.next({direct: [item], groups: {items: [], nextCursor: null}});

        expect(home.conversations.getValue()).toEqual([]);
        expect(home.selectedConversation).toBeUndefined();
        home.ngOnDestroy();
    });

    it('reloads Archived after an archive completes while switching into the destination mode', () => {
        const item = conversation('archive-while-switching');
        const requests: Array<{archived: boolean; response: Subject<{direct: Conversation[]; groups: {items: GroupConversation[]; nextCursor: string | null}}>}> = [];
        const archive = new Subject<void>();
        const listHomeSnapshot = vi.fn((archived: boolean) => {
            const response = new Subject<{direct: Conversation[]; groups: {items: GroupConversation[]; nextCursor: string | null}}>();
            requests.push({archived, response});
            return response.asObservable();
        });
        const home = createHomeComponent({listHomeSnapshot, archiveConversation: () => archive.asObservable()} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {close: () => undefined} as DataProviderService, {close: () => undefined} as CallFacade);
        home.conversations.next([item]);
        home.toggleArchive(item);
        home.setArchiveMode('archived');
        archive.next();

        expect(requests.map(request => request.archived)).toEqual([true, true]);
        requests[0]?.response.next({direct: [], groups: {items: [], nextCursor: null}});
        requests[1]?.response.next({direct: [item], groups: {items: [], nextCursor: null}});

        expect(home.conversations.getValue().map(conversation => conversation.id)).toEqual([item.id]);
        expect(home.isLoading).toBe(false);
        expect(home.groupSnapshotLoading).toBe(false);
        home.ngOnDestroy();
    });

    it('reloads All chats after a restore completes while switching into the destination mode', () => {
        const item = conversation('restore-while-switching');
        const requests: Array<{archived: boolean; response: Subject<{direct: Conversation[]; groups: {items: GroupConversation[]; nextCursor: string | null}}>}> = [];
        const restore = new Subject<void>();
        const listHomeSnapshot = vi.fn((archived: boolean) => {
            const response = new Subject<{direct: Conversation[]; groups: {items: GroupConversation[]; nextCursor: string | null}}>();
            requests.push({archived, response});
            return response.asObservable();
        });
        const home = createHomeComponent({listHomeSnapshot, restoreConversation: () => restore.asObservable()} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {close: () => undefined} as DataProviderService, {close: () => undefined} as CallFacade);
        home.archiveMode = 'archived';
        home.conversations.next([item]);
        home.toggleArchive(item);
        home.setArchiveMode('active');
        restore.next();

        expect(requests.map(request => request.archived)).toEqual([false, false]);
        requests[0]?.response.next({direct: [], groups: {items: [], nextCursor: null}});
        requests[1]?.response.next({direct: [item], groups: {items: [], nextCursor: null}});

        expect(home.conversations.getValue().map(conversation => conversation.id)).toEqual([item.id]);
        expect(home.isLoading).toBe(false);
        expect(home.groupSnapshotLoading).toBe(false);
        home.ngOnDestroy();
    });

    it('returns to All chats and reloads the source projection when archive fails after switching modes', () => {
        const item = conversation('archive-failure-after-switch');
        const requests: Array<{archived: boolean; response: Subject<{direct: Conversation[]; groups: {items: GroupConversation[]; nextCursor: string | null}}>}> = [];
        const archive = new Subject<void>();
        const listHomeSnapshot = vi.fn((archived: boolean) => {
            const response = new Subject<{direct: Conversation[]; groups: {items: GroupConversation[]; nextCursor: string | null}}>();
            requests.push({archived, response});
            return response.asObservable();
        });
        const home = createHomeComponent({listHomeSnapshot, archiveConversation: () => archive.asObservable()} as unknown as ConversationService, {} as AuthService, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, {close: () => undefined} as DataProviderService, {close: () => undefined} as CallFacade);
        home.conversations.next([item]);
        home.toggleArchive(item);
        home.setArchiveMode('archived');
        archive.error(new Error('archive rejected'));

        expect(home.archiveMode).toBe('active');
        expect(home.archiveActionError).toContain('still in your list');
        expect(requests.map(request => request.archived)).toEqual([true, false]);
        requests[0]?.response.next({direct: [], groups: {items: [], nextCursor: null}});
        expect(home.conversations.getValue()).toEqual([]);
        expect(home.isLoading).toBe(true);
        requests[1]?.response.next({direct: [item], groups: {items: [], nextCursor: null}});

        expect(home.conversations.getValue().map(conversation => conversation.id)).toEqual([item.id]);
        expect(home.isLoading).toBe(false);
        expect(home.archiveActionError).toContain('still in your list');
        home.ngOnDestroy();
    });

    it('switches lists with a single archive row that becomes the return action', () => {
        vi.spyOn(TestBed.inject(ConversationService), 'listHomeSnapshot').mockReturnValue(of({direct: [], groups: {items: [], nextCursor: null}}));
        fixture.detectChanges();
        component.conversations.next([conversation('archive-controls')]);
        fixture.detectChanges();
        const archive = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('.archive-navigation')!;
        expect(archive.textContent?.trim()).toBe('Archived');
        expect((fixture.nativeElement as HTMLElement).querySelector('.rail-label')).toBeNull();

        archive.click();
        fixture.detectChanges();

        expect(component.archiveMode).toBe('archived');
        expect(archive.textContent?.trim()).toBe('All chats');
        const emptyState = (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('.people-list .empty-rail');
        expect(emptyState?.textContent).toContain('No archived chats.');
        expect(emptyState?.textContent).toContain('Archive a conversation from All chats to find it here.');
    });

    for (const mode of ['active', 'archived'] as const) {
        it(`renders an accessible icon-only ${mode === 'active' ? 'archive' : 'restore'} action and its pending state`, () => {
            const mutation = new Subject<void>();
            const item = conversation(`icon-action-${mode}`);
            const otherItem = conversation(`other-icon-action-${mode}`);
            const service = TestBed.inject(ConversationService);
            vi.spyOn(service, 'listHomeSnapshot').mockReturnValue(of({direct: [], groups: {items: [], nextCursor: null}}));
            const archive = vi.spyOn(service, 'archiveConversation').mockReturnValue(mutation.asObservable());
            const restore = vi.spyOn(service, 'restoreConversation').mockReturnValue(mutation.asObservable());
            vi.spyOn(TestBed.inject(AuthService), 'profile').mockReturnValue(of({id: 'test-user', display_name: 'Test'} as Profile));
            vi.spyOn(fixture.debugElement.injector.get(DataProviderService), 'getObservable').mockReturnValue(NEVER);
            component.archiveMode = mode;
            component.conversations.next([item, otherItem]);
            fixture.detectChanges();

            const button = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('.archive-chat-button');
            expect(button).not.toBeNull();
            if (!button) throw new Error('Archive action is missing');
            const conversationName = component.conversationName(item);
            const tooltip = fixture.debugElement.queryAll(By.directive(MatTooltip)).find(element => element.nativeElement === button)?.injector.get(MatTooltip);
            expect(button.getAttribute('aria-label')).toBe(`${mode === 'active' ? 'Archive' : 'Restore'} ${conversationName}`);
            expect(tooltip?.message).toBe(mode === 'active' ? 'Archive chat' : 'Restore chat');
            expect(button.textContent?.trim()).toBe('');
            expect(button.querySelector('zwei-icon')).not.toBeNull();
            expect(button.querySelector('zwei-icon path')?.getAttribute('d')).toContain(mode === 'active' ? 'M10 12h4' : 'M12 17v-6');
            expect(tooltip?.disabled).toBe(false);

            button.click();
            fixture.detectChanges();
            expect(mode === 'active' ? archive : restore).toHaveBeenCalledTimes(1);
            expect(button.disabled).toBe(false);
            expect(button.getAttribute('aria-disabled')).toBe('true');
            expect(button.getAttribute('aria-busy')).toBe('true');
            expect(button.getAttribute('aria-label')).toBe(`${mode === 'active' ? 'Archiving' : 'Restoring'} ${conversationName}`);
            expect(tooltip?.message).toBe(`${mode === 'active' ? 'Archiving' : 'Restoring'} ${conversationName}…`);
            expect(tooltip?.disabled).toBe(true);
            expect(button.querySelector('zwei-icon path')?.getAttribute('d')).toBe('M5 3h14M5 21h14M7 3v5l10 8v5M17 3v5L7 16v5');
            expect(component.archiveActionIcon(item)).toBe('hourglass_top');
            const otherButton = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(`[aria-label="${mode === 'active' ? 'Archive' : 'Restore'} ${component.conversationName(otherItem)}"]`);
            expect(otherButton?.disabled).toBe(false);
            component.toggleArchive(item);
            expect(mode === 'active' ? archive : restore).toHaveBeenCalledTimes(1);

            mutation.next();
            mutation.complete();
            fixture.detectChanges();
            expect(component.archiveActionsPending.has(item.id)).toBe(false);
        });
    }

    it('consumes a pending cold-start push click intent on HomeComponent construction and opens the group', () => {
        const group = {
            ...groupConversation('11111111-1111-4111-8111-111111111111'),
            members: [groupMember('user-1', 1), groupMember('user-2', 1)],
        };
        const history = vi.fn().mockReturnValue(of({messages: []}));
        const conversationService = {
            history,
            getGroup: vi.fn(),
            listHomeSnapshot: vi.fn().mockReturnValue(of({direct: [], groups: {items: [group], nextCursor: null}})),
        } as unknown as ConversationService;
        const auth = {profile: () => of({id: 'user-1'})} as unknown as AuthService;
        const dataProvider = {send: vi.fn().mockReturnValue(true), close: vi.fn()} as unknown as DataProviderService;
        const call = {state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade;
        const consumePendingIntent = vi.fn().mockReturnValue({
            kind: 'message',
            conversationID: group.id,
            messageID: '22222222-2222-4222-8222-222222222222',
        } satisfies PushClickIntent);
        const home = createHomeComponent(
            conversationService,
            auth,
            {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
            dataProvider,
            call,
            undefined,
            undefined,
            undefined,
            undefined,
            {intents: new Subject<PushClickIntent>(), consumePendingIntent} as unknown as PushClickService,
        );
        expect(consumePendingIntent).toHaveBeenCalledOnce();
        home.conversations.next([group]);
        (home as unknown as {initialConversationLoadState: string}).initialConversationLoadState = 'ready';
        (home as unknown as {applyPushIntentIfReady: () => void}).applyPushIntentIfReady();
        expect(home.selectedConversation?.id).toBe(group.id);
    });

    it('dismisses group settings and members only on an outside click or their own control', () => {
        fixture.detectChanges();
        component.profile = {id: 'user-a', email: 'alice@example.test', display_name: 'Alice', retention_period: '30d', auto_load_approved_media: false, alert_mode: 'off'};
        const group: GroupConversation = {...groupConversation('group-dismissal'), members: [{...groupMember('user-a', 1), role: 'owner'}]};
        component.conversations.next([group]);
        component.selectedConversation = group;
        component.socketReady = true;
        fixture.detectChanges();

        const host = fixture.nativeElement as HTMLElement;
        const settings = host.querySelector<HTMLButtonElement>('.group-manage-trigger')!;
        const members = host.querySelector<HTMLButtonElement>('.group-presence-trigger')!;
        const composer = host.querySelector<HTMLTextAreaElement>('.composer textarea')!;

        for (const [trigger, panel] of [[settings, '.group-manager'], [members, '.group-presence-panel']] as const) {
            trigger.click();
            fixture.detectChanges();
            expect(trigger.getAttribute('aria-expanded')).toBe('true');

            host.querySelector<HTMLElement>(`${panel} strong`)!.click();
            fixture.detectChanges();
            expect(trigger.getAttribute('aria-expanded')).toBe('true');

            if (trigger === settings) {
                expect(composer.closest('[inert]')).not.toBeNull();
                host.querySelector<HTMLElement>('.settings-backdrop')!.click();
            } else {
                composer.focus();
                composer.click();
            }
            fixture.detectChanges();
            expect(host.querySelector(panel)).toBeNull();
            expect(trigger.getAttribute('aria-expanded')).toBe('false');
            expect(composer.closest('[inert]')).toBeNull();
            expect(document.activeElement).toBe(trigger === settings ? settings : composer);

            trigger.click();
            fixture.detectChanges();
            trigger.click();
            fixture.detectChanges();
            expect(host.querySelector(panel)).toBeNull();
        }
    });

    it('counts everyone marked online in the group panel, including the signed-in member', () => {
        const group: GroupConversation = {
            ...groupConversation('group-presence'),
            members: [
                {userId: 'user-z', displayName: 'Zoe', role: 'member', visibleFromSequence: 1, joinedAt: '2026-01-01T00:00:00Z'},
                {userId: 'user-a', displayName: 'Alice', role: 'owner', visibleFromSequence: 1, joinedAt: '2026-01-01T00:00:00Z'},
                {userId: 'user-b', displayName: 'Bob', role: 'member', visibleFromSequence: 1, joinedAt: '2026-01-01T00:00:00Z'},
            ],
        };
        const fixture = TestBed.createComponent(HomeComponent);
        const component = fixture.componentInstance;
        fixture.detectChanges();
        component.profile = {id: 'user-b', email: 'bob@example.test', display_name: 'Bob', retention_period: '30d', auto_load_approved_media: false, alert_mode: 'off'};
        component.socketReady = true;
        component.presenceReady = true;
        component.onlineUserIDs = new Set(['user-z']);
        component.conversations.next([group]);
        component.selectedConversation = group;
        fixture.detectChanges();

        const trigger = fixture.nativeElement.querySelector('.group-presence-trigger') as HTMLButtonElement | null;
        expect(trigger?.textContent?.trim()).toBe('2 members online');
        trigger?.click();
        fixture.detectChanges();

        expect(component.showGroupPresence).toBe(true);
        const summary = fixture.nativeElement.querySelector('.group-presence-heading small') as HTMLElement | null;
        expect(summary?.textContent?.trim()).toBe('2 members online');
        const rows = Array.from(fixture.nativeElement.querySelectorAll('.group-presence-list li')) as HTMLLIElement[];
        expect(rows.map(row => row.querySelector('.group-presence-name strong')?.textContent?.trim())).toEqual(['Bob', 'Zoe', 'Alice']);
        expect(rows.map(row => row.querySelector('.group-presence-state')?.textContent?.trim())).toEqual(['Online', 'Online', 'Offline']);

        component.handleSocketEvent({version: WEBSOCKET_PROTOCOL_VERSION, type: 'presence.changed', payload: {user_id: 'user-z', online: false}});
        fixture.detectChanges();

        expect(trigger?.textContent?.trim()).toBe('1 member online');
        expect(trigger?.classList.contains('offline')).toBe(false);
        expect(summary?.textContent?.trim()).toBe('1 member online');
        const updatedRows = Array.from(fixture.nativeElement.querySelectorAll('.group-presence-list .group-presence-state')) as HTMLElement[];
        expect(updatedRows.map(row => row.textContent?.trim())).toEqual(['Online', 'Offline', 'Offline']);
    });
});

function snapshotFrom(source: Observable<Conversation[]>): Observable<{direct: Conversation[]; groups: {items: GroupConversation[]; nextCursor: string | null}}> {
    return source.pipe(map(items => ({direct: items.filter(item => item.kind !== 'group'), groups: {items: items.filter((item): item is GroupConversation => item.kind === 'group'), nextCursor: null}})));
}

function createHomeComponent(conversationService: ConversationService, authService: AuthService, changeDetector: ChangeDetectorRef, dataProvider: DataProviderService, call: CallFacade, notifications?: HomeNotificationService, groupCall?: GroupCallFacade, groupAccess = new HomeGroupAccessFacade(conversationService), giphySearch?: GiphySearchService, pushClicks: PushClickService = {intents: new Subject<never>()} as unknown as PushClickService): HomeComponent {
    const legacyTestService = conversationService as ConversationService & {list?: () => Observable<Conversation[]>};
    const serviceWithHistory = Object.assign(conversationService, {
        history: conversationService.history ?? (() => of({ messages: [] })),
        listHomeSnapshot: conversationService.listHomeSnapshot ?? (() => snapshotFrom(legacyTestService.list?.() ?? of([]))),
    });
    return new HomeComponent(serviceWithHistory, authService, changeDetector, dataProvider, call, groupAccess, notifications, groupCall, undefined, giphySearch, pushClicks);
}

function readHome(list: () => Observable<Conversation[]>, history?: () => Observable<MessageHistory>,
                  api: Partial<ConversationService> = {}, profile = () => of({id: 'user-me'} as Profile)) {
    const states = new BehaviorSubject<ConnectionState>('ready');
    const sessionChanges = new Subject<void>();
    const send = vi.fn<(event: ClientSocketEvent) => boolean>().mockReturnValue(true);
    const home = createHomeComponent({list, history, ...api} as unknown as ConversationService,
        {profile, sessionChanges} as unknown as AuthService,
        {markForCheck: vi.fn()} as unknown as ChangeDetectorRef,
        {send, close: vi.fn(), connectionStateChanges: states, getObservable: () => EMPTY} as unknown as DataProviderService,
        {state$: of({phase: 'idle'}), state: {phase: 'idle'}, close: vi.fn()} as unknown as CallFacade);
    return {home, send, states, sessionChanges};
}

function pushIntentHome(intents: Subject<PushClickIntent>): {home: HomeComponent; snapshot: Conversation; history: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn>; showRecoveredRinging: ReturnType<typeof vi.fn>; getGroup: ReturnType<typeof vi.fn>} {
    const snapshot = {...conversation('22222222-2222-4222-8222-222222222222'), kind: 'direct' as const};
    const history = vi.fn().mockReturnValue(of({messages: []}));
    const send = vi.fn().mockReturnValue(true);
    const showRecoveredRinging = vi.fn();
    const getGroup = vi.fn();
    const conversationService = {history, getGroup, listHomeSnapshot: vi.fn().mockReturnValue(of({direct: [snapshot], groups: {items: [], nextCursor: null}}))} as unknown as ConversationService;
    const auth = {profile: () => of({id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'})} as unknown as AuthService;
    const dataProvider = {send, close: vi.fn()} as unknown as DataProviderService;
    const call = {state: {phase: 'idle'}, showRecoveredRinging, close: vi.fn()} as unknown as CallFacade;
    const home = createHomeComponent(conversationService, auth, {markForCheck: vi.fn()} as unknown as ChangeDetectorRef, dataProvider, call, undefined, undefined, undefined, undefined, {intents} as unknown as PushClickService);
    return {home, snapshot, history, send, showRecoveredRinging, getGroup};
}

function conversation(id: string): Conversation {
    return { id, otherUserId: `user-${id}`, otherDisplayName: id, otherEmail: `${id}@example.test`, createdAt: '2026-01-01T00:00:00Z', lastMessageAt: '2026-01-01T00:00:00Z', unreadCount: 0 };
}

function confirmDeparture(home: HomeComponent, action: 'leave' | 'delete'): void {
    const group = home.groupSelected;
    if (!group) throw new Error('Expected selected group');
    const actor = groupMember(action === 'delete' ? 'user-1' : 'user-2', 1);
    home.profile = {id: actor.userId} as Profile;
    home.selectedConversation = {...group, members: [actor]};
    if (action === 'leave') home.leaveGroup();
    else home.deleteGroup();
    expect(home.confirmation?.action).toBe(action === 'leave' ? 'Leave group' : 'Delete group');
    home.resolveConfirmation(true);
}

function groupConversation(id: string): GroupConversation {
    return { id, kind: 'group', name: id, avatarSeed: id, ownerId: 'user-1', membershipRevision: 1, members: [], otherUserId: '', otherDisplayName: id, otherEmail: '', createdAt: '2026-01-01T00:00:00Z', lastMessageAt: '2026-01-01T00:00:00Z', unreadCount: 0 };
}

function groupMember(userId: string, visibleFromSequence: number): GroupMember {
    return { userId, displayName: userId, role: userId === 'user-1' ? 'owner' : 'member', visibleFromSequence, joinedAt: '2026-01-01T00:00:00Z' };
}

function ownMessage(conversationId: string, sequence: number): Message {
    return { id: `message-${sequence}`, conversationId, senderId: 'user-me', clientMessageId: `client-${sequence}`, sequence, body: `Message ${sequence}`, createdAt: '2026-01-01T00:00:00Z' };
}

function socketMessage(id: string, clientMessageID: string, body: string) {
    return { id, conversation_id: 'selected', sender_id: 'user-1', client_message_id: clientMessageID, sequence: 1, body, created_at: '2026-01-01T00:00:00Z' };
}

function reconciliationPayload(conversationID: string, nextAfterSequence: number) {
    return {
        conversation_id: conversationID,
        messages: [{ id: 'reconciled', conversation_id: conversationID, sender_id: 'user-2', client_message_id: 'reconciled', sequence: 3, body: 'Recovered', created_at: '2026-01-01T00:00:03Z' }],
        next_after_sequence: nextAfterSequence,
        high_watermark: 3,
        has_more: true,
        own_read_sequence: 2,
        peer_read_sequence: 1,
    };
}
