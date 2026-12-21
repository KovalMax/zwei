import {HttpClientTestingModule, HttpTestingController} from '@angular/common/http/testing';
import {TestBed} from '@angular/core/testing';
import {backends} from '../../environments/environment';
import {MessageReceipts} from './message-receipts.service';
import {Message} from './message.model';

describe('Device receipts', () => {
    const url = `${backends.chat}/api/chat/conversations/chat/receipts`;
    const message: Message = {id:'out',conversationId:'chat',clientMessageId:'client',senderId:'me',body:'Hello',createdAt:'now',sequence:1};
    let http: HttpTestingController;
    let receipts: MessageReceipts;
    beforeEach(() => {
        TestBed.configureTestingModule({imports:[HttpClientTestingModule], providers:[MessageReceipts]});
        http = TestBed.inject(HttpTestingController);
        receipts = TestBed.inject(MessageReceipts);
        receipts.select('chat');
    });
    afterEach(() => http.verify());

    it('only confirms applied incoming messages and ignores unsolicited delivery IDs', () => {
        const incoming = {...message, id:'in',senderId:'peer'};
        receipts.applied([message,incoming,incoming,{...incoming,id:'deleted',deletedAt:'2026-01-02T00:00:00Z'},{...message,id:'pending',pending:true},
            {...incoming,id:'system',kind:'system'},{...message,id:'unknown',uncertain:true}], 'me');
        window.dispatchEvent(new Event('online'));
        const request = http.expectOne(url);
        expect(request.request.body).toEqual({received:['in'],sent:['out']});
        expect(receipts.delivered().size).toBe(0);
        request.flush({delivered:['out','unexpected']});
        expect([...receipts.delivered()]).toEqual(['out']);
    });

    it('retries lost confirmation but fences the response after navigation', () => {
        const now = Date.now();
        const clock = vi.spyOn(Date,'now').mockReturnValue(now);
        receipts.applied([message],'me');
        window.dispatchEvent(new Event('online'));
        http.expectOne(url).flush(null,{status:503,statusText:'Offline'});
        clock.mockReturnValue(now + 1001);
        window.dispatchEvent(new Event('online'));
        clock.mockRestore();
        const retry = http.expectOne(url);
        receipts.select('elsewhere');
        retry.flush({delivered:['out']});
        expect(receipts.delivered().size).toBe(0);
    });

    it('drains retained overflow fairly without confirming unseen or deleted rows', () => {
        const rows = Array.from({length: 520}, (_, index) => ({...message,id:`out-${index}`}));
        const incoming = rows.map(row => ({...row,id:`in-${row.id}`,senderId:'peer'}));
        const retained = [...rows,...incoming];
        receipts.select('chat', () => retained);
        receipts.applied(retained,'me');
        const sent = new Set<string>();
        const received = new Set<string>();
        for (let i=0;i<6;i++) {
            window.dispatchEvent(new Event('online'));
            const request = http.expectOne(url);
            expect(request.request.body.sent.length).toBeLessThanOrEqual(100);
            expect(request.request.body.received.length).toBeLessThanOrEqual(100);
            for (const id of request.request.body.sent) sent.add(id);
            for (const id of request.request.body.received) received.add(id);
            request.flush({delivered:[]});
        }
        expect(sent.size).toBe(520);
        expect(received.size).toBe(520);
        expect(receipts.delivered().size).toBe(0);
    });

    it('serves a fourth conversation while three failed batches back off', () => {
        receipts.applied(['a','b','c','d'].map(id => ({...message, senderId:'peer', conversationId:id})), 'me');
        window.dispatchEvent(new Event('online'));
        for (const id of ['a','b','c']) {
            http.expectOne(url.replace('/chat/receipts',`/${id}/receipts`)).flush(null,{status:503,statusText:'Offline'});
        }
        window.dispatchEvent(new Event('online'));
        http.expectOne(url.replace('/chat/receipts','/d/receipts')).flush({delivered:[]});
    });

    it('keeps new membership work after an old membership request fails', () => {
        receipts.applied([{...message, id:'in',senderId:'peer'}], 'me');
        window.dispatchEvent(new Event('online'));
        const stale = http.expectOne(url);
        receipts.select('chat');
        receipts.applied([message], 'me');
        stale.flush(null,{status:403,statusText:'Forbidden'});
        window.dispatchEvent(new Event('online'));
        const fresh = http.expectOne(url);
        expect(fresh.request.body.sent).toEqual(['out']);
        fresh.flush({delivered:['out']});
        expect(receipts.delivered().has('out')).toBe(true);
    });

    it('drops delivery when a new membership projection excludes the confirming reader', () => {
        for (const delivered of [['out'],[] as string[]]) {
            receipts.select('chat');
            expect(receipts.delivered().size).toBe(0);
            receipts.applied([message],'me');
            window.dispatchEvent(new Event('online'));
            http.expectOne(url).flush({delivered});
            expect([...receipts.delivered()]).toEqual(delivered);
        }
    });
});
