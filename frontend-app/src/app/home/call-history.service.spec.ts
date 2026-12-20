import {HttpClient} from '@angular/common/http';
import {HttpClientTestingModule, HttpTestingController} from '@angular/common/http/testing';
import {TestBed} from '@angular/core/testing';
import {CallPage, mergeTimeline} from './call-history.service';

describe('Call history', () => {
    const conversation = '11111111-1111-4111-8111-111111111111';
    const row = {
        id: '22222222-2222-4222-8222-222222222222', conversation_id: conversation, group: false,
        name: 'Peer', missed: true, outgoing: false, outcome: 'unanswered', duration_ms: null,
        started_at: '2026-01-02T00:00:00Z', expires_at: null,
    };
    let page: CallPage;
    let http: HttpTestingController;
    beforeEach(() => {
        TestBed.configureTestingModule({imports: [HttpClientTestingModule]});
        page = new CallPage(TestBed.inject(HttpClient));
        http = TestBed.inject(HttpTestingController);
    });
    afterEach(() => http.verify());

    it('cancels the previous conversation and rejects out-of-scope results', () => {
        page.reset(conversation);
        const stale = http.expectOne(request => request.url.includes(conversation));
        page.reset(row.id);
        expect(stale.cancelled).toBe(true);
        http.expectOne(request => request.url.includes(row.id)).flush({items: [row], next: ''});
        expect(page.items()).toEqual([]);
        expect(page.failed()).toBe(true);
    });

    it('paginates independently and interleaves calls without reordering message sequences', () => {
        page.reset(conversation);
        http.expectOne(request => request.url.includes(conversation)).flush({items: [row], next: 'older'});
        page.load(true);
        http.expectOne(request => request.url.includes('before=older')).flush({items: [
            {...row, id: conversation, started_at: '2025-12-31T00:00:00Z', missed: false, outcome: 'declined'},
        ], next: ''});
        const message = {id: 'one', clientMessageId: 'one', conversationId: conversation, senderId: 'peer',
            sequence: 1, body: 'Hello', createdAt: '2026-01-01T00:00:00Z'};
        const timeline = mergeTimeline([message, {...message, clientMessageId: 'two', sequence: 2, createdAt: '2026-01-03T00:00:00Z'}], page.items());
        expect(timeline.map(entry => entry.call?.label ?? entry.message?.sequence)).toEqual(['Incoming call · Declined', 1, 'Missed call', 2]);
    });
});
