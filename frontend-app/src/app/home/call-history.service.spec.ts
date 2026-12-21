import {HttpClient} from '@angular/common/http';
import {HttpClientTestingModule, HttpTestingController} from '@angular/common/http/testing';
import {TestBed} from '@angular/core/testing';
import {fakeAsync, tick} from '../../testing/vitest-timers';
import {CallHistoryService, CallPage, mergeTimeline} from './call-history.service';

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

    it('retries only the failed scope without reloading history or losing a newer failure', fakeAsync(() => {
        const history = new CallHistoryService(TestBed.inject(HttpClient));
        const {recent, thread} = history;
        const open = (surface: CallPage, scope: string) => {
            history.open(surface, scope);
            http.expectOne(request => request.method === 'GET' && request.url.includes('prepare_ack=true'))
                .flush({items: [{...row, conversation_id: scope === 'all' ? conversation : scope}], next: 'older', acknowledgement:{operation_id:row.id}});
            return http.expectOne(request => request.method === 'POST');
        };
        const stale = open(thread, row.id);
        const all = open(recent, 'all');
        const first = open(thread, conversation);
        first.error(new ProgressEvent('offline'));
        expect(stale.cancelled).toBe(true);
        all.flush(null);
        const badge = http.expectOne(request => request.url.includes('badge'));
        expect(thread.ackFailed()).toBe(true);
        expect(recent.ackFailed()).toBe(false);
        const timeline = thread.items();
        history.retryAcknowledgement(thread);
        history.retryAcknowledgement(thread);
        const retry = http.expectOne(request => request.url.endsWith(`/acknowledge?conversation=${conversation}`));
        expect(first.request.body.operation_id).toBeTruthy();
        expect(retry.request.body).toEqual(first.request.body);
        retry.flush(null);
        expect(badge.cancelled).toBe(true);
        http.expectOne(request => request.url.includes('badge')).flush({pending: 1});
        expect(thread.items()).toBe(timeline);
        expect(thread.next()).toBe('older');
        expect(thread.ackFailed()).toBe(false);
        expect(history.pending()).toBe(1);
        history.ngOnDestroy();
    }));

    it('retires older thread attempts only after a covering Calls retry succeeds', fakeAsync(() => {
        const history = new CallHistoryService(TestBed.inject(HttpClient));
        history.open(history.thread, conversation);
        http.expectOne(request => request.method === 'GET').flush({items:[row],next:'',acknowledgement:{operation_id:conversation}});
        history.open(history.recent, 'all');
        for (const get of http.match(request => request.method === 'GET')) get.flush({items: [row], next: '',acknowledgement:{operation_id:row.id}});
        const thread = http.expectOne(request => request.url.includes(conversation));
        const all = () => http.expectOne(request => request.url.endsWith('/acknowledge?all=true'));
        all().error(new ProgressEvent('offline'));
        expect(history.recent.ackFailed()).toBe(true);
        expect(thread.cancelled).toBe(false);
        history.retryAcknowledgement(history.recent);
        all().flush(null);
        expect(thread.cancelled).toBe(true);
        expect(history.recent.items().length).toBe(1);
        expect(history.recent.ackFailed()).toBe(false);
        http.expectOne(request => request.url.includes('badge')).flush({pending: 0});
        history.ngOnDestroy();
    }));

    it('does not erase a later thread snapshot when global preparation finishes first', fakeAsync(() => {
        const history = new CallHistoryService(TestBed.inject(HttpClient));
        history.open(history.thread, conversation);
        const pending = http.expectOne(request => request.method === 'GET');
        history.open(history.recent,'all');
        http.expectOne(request => request.method === 'GET').flush({items:[],next:'',acknowledgement:{operation_id:row.id}});
        const global = http.expectOne(request => request.method === 'POST');
        pending.flush({items:[row],next:'',acknowledgement:{operation_id:conversation}});
        http.expectOne(request => request.method === 'POST').error(new ProgressEvent('offline'));
        global.flush(null);
        http.expectOne(request => request.url.includes('badge')).flush({pending:1});
        expect(history.thread.ackFailed()).toBe(true);
        history.ngOnDestroy();
    }));

    it('keeps only unexpired history on network failure and clears revoked history', () => {
        page.reset(conversation);
        http.expectOne(() => true).flush({items: [row], next: 'older'});
        page.load();
        http.expectOne(() => true).error(new ProgressEvent('offline'));
        expect(page.items().length).toBe(1);
        expect(page.next()).toBe('older');
        page.load();
        http.expectOne(() => true).flush(null, {status: 403, statusText: 'Forbidden'});
        expect(page.items()).toEqual([]);
    });

    it('expires deep calls on both surfaces offline and prunes immediately on resume', fakeAsync(async () => {
        const history = new CallHistoryService(TestBed.inject(HttpClient));
        const start = Date.now();
        for (const surface of [history.thread, history.recent]) {
            surface.reset(surface === history.thread ? conversation : 'all');
            http.expectOne(() => true).flush({items: Array.from({length: 51}, (_, i) =>
                ({...row, id: `${row.id.slice(0, -2)}${String(i).padStart(2, '0')}`})), next: 'older'});
            surface.load(true);
            http.expectOne(() => true).flush({items: [
                {...row, id: conversation, expires_at: new Date(start + 6000).toISOString()},
                {...row, id: '33333333-3333-4333-8333-333333333333', expires_at: new Date(start + 9000).toISOString()},
            ], next: ''});
        }
        await tick(0);
        http.expectOne(request => request.url.includes('badge')).flush({pending: 3});
        await tick(6000);
        http.expectOne(request => request.url.includes('badge')).error(new ProgressEvent('offline'));
        expect(history.pending()).toBe(3);
        expect(history.recent.items().length).toBe(52);
        expect(history.thread.items().length).toBe(52);
        vi.setSystemTime(start + 9000);
        document.dispatchEvent(new Event('visibilitychange'));
        http.expectOne(request => request.url.includes('badge')).flush({pending: -1});
        expect(history.pending()).toBe(3);
        expect(history.recent.items().length).toBe(51);
        expect(history.thread.items().length).toBe(51);
        history.ngOnDestroy();
    }));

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
