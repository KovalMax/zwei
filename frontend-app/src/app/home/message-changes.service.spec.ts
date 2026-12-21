import {HttpClientTestingModule, HttpTestingController} from '@angular/common/http/testing';
import {TestBed} from '@angular/core/testing';
import {fakeAsync, tick} from '../../testing/vitest-timers';
import {backends} from '../../environments/environment';
import {MessageChanges, canChange} from './message-changes.service';
import {Message} from './message.model';
import {MessageWire, toMessage} from './wire.mapper';

describe('Message changes', () => {
    const url = `${backends.chat}/api/chat/conversations/chat`;
    const wire: MessageWire = {
        id:'first', conversation_id:'chat', sender_id:'me', client_message_id:'client', sequence:1,
        body:'original', created_at:'2026-01-01T00:00:00Z', revision:1,
    };
    const original: Message = {...toMessage(wire)!, createdAt:new Date().toISOString()};
    let changes: MessageChanges;
    let http: HttpTestingController;

    beforeEach(() => {
        TestBed.configureTestingModule({imports:[HttpClientTestingModule],providers:[MessageChanges]});
        http = TestBed.inject(HttpTestingController);
        changes = TestBed.inject(MessageChanges);
        changes.select('chat');
    });
    afterEach(() => http.verify());

    it('starts at the history snapshot and coalesces hints received during a read', fakeAsync(async () => {
        http.expectOne(`${url}/changes?after=0`).flush({changes:[],next:0,more:false});
        changes.select('chat',true);
        changes.refresh();
        http.expectNone(`${url}/changes?after=0`);
        changes.startFromHistory(42);
        const pending = http.expectOne(`${url}/changes?after=42`);
        changes.refresh();
        changes.refresh();
        pending.flush({changes:[],next:42,more:false});
        await tick(0);
        http.expectOne(`${url}/changes?after=42`).flush({changes:[],next:42,more:false});
        changes.select();
    }));

    it('never restores a deleted message from delayed history, replay or an older edit', () => {
        const applied: Message[] = [];
        changes.updates.subscribe(message => applied.push(message));
        http.expectOne(`${url}/changes?after=0`).flush({
            changes:[{...wire,revision:3,deleted_at:'2026-01-01T00:02:00Z'}],next:9,more:false,
        });
        changes.refresh();
        http.expectOne(`${url}/changes?after=9`).flush({
            changes:[{...wire,revision:2,body:'edited'}],next:10,more:false,
        });
        expect(applied.map(row => row.body)).toEqual(['Message deleted']);
        expect(changes.current(original).body).toBe('Message deleted');
    });

    it('publishes replayed deletion before the matching change page and closes the stale editor', () => {
        const applied: string[] = [];
        changes.updates.subscribe(row => applied.push(row.body));
        const deleted = {...wire, revision:2, deleted_at:'2026-01-01T00:02:00Z'};
        const dialog = document.createElement('dialog');
        document.body.append(dialog);
        try {
            changes.open(dialog, original);
            changes.current(toMessage(deleted)!);
            expect(dialog.open).toBe(false);
            expect(changes.body).toBe('');
            expect(applied).toEqual(['Message deleted']);
            http.expectOne(`${url}/changes?after=0`).flush({changes:[deleted],next:1,more:false});
            expect(applied).toHaveLength(1);
        } finally { changes.close(); dialog.remove(); }
    });

    it('cancels the old conversation lookup and rejects unrelated rows', () => {
        const old = http.expectOne(`${url}/changes?after=0`);
        changes.select('other');
        expect(old.cancelled).toBe(true);
        http.expectOne(`${backends.chat}/api/chat/conversations/other/changes?after=0`).flush({
            changes:[{...wire,revision:2}], next:1,more:false,
        });
        expect(changes.failed()).toBe(true);
    });

    it('keeps unsaved text on a concurrent edit conflict', () => {
        http.expectOne(`${url}/changes?after=0`).flush({changes:[],next:0,more:false});
        const dialog = document.createElement('dialog');
        document.body.append(dialog);
        try {
            changes.open(dialog, original);
            changes.update('new text');
            changes.save();
            const write = http.expectOne(`${url}/messages/first/edit`);
            expect(write.request.body.revision).toBe(1);
            write.flush(null,{status:409,statusText:'Conflict'});
            http.expectOne(`${url}/changes?after=0`).flush({changes:[{...wire,revision:2,body:'sibling'}],next:1,more:false});
            expect(changes.body).toBe('new text');
            expect(changes.error()).toContain('another device');
        } finally { changes.close(); dialog.remove(); }
    });

    it('uses the original creation time and caps both actions at expiry', () => {
        http.expectOne(`${url}/changes?after=0`).flush({changes:[],next:0,more:false});
        const at = Date.parse(original.createdAt);
        expect(canChange(original,'edit',at + 899999)).toBe(true);
        expect(canChange(original,'edit',at + 900000)).toBe(false);
        expect(canChange(original,'delete',at + 86400000)).toBe(false);
        const expired = {...original,expiresAt:new Date(at + 1000).toISOString()};
        expect(canChange(expired,'delete',at + 1000)).toBe(false);
        expect(canChange(expired,'edit',at + 1000)).toBe(false);
    });
});
