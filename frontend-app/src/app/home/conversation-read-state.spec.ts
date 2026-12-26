import {ConversationReadState} from './conversation-read-state';
import type {Conversation} from './conversation.model';

const createdAt = '2026-01-01T00:00:00Z';
const fourthAt = '2026-01-01T00:00:00.000004Z';
const fifthAt = '2026-01-01T00:00:00.000005Z';
const sixthAt = '2026-01-01T00:00:00.000006Z';

function snapshot(lastMessageAt: string, unreadCount: number): Conversation {
    return {id: 'chat', otherUserId: 'peer', otherDisplayName: 'Peer', otherEmail: '', createdAt, lastMessageAt, unreadCount};
}

describe('ConversationReadState', () => {
    it('counts unique arrivals beyond the aggregate and preserves their activity across an older list', () => {
        const baseline = snapshot(fourthAt, 2);
        const state = new ConversationReadState(baseline);
        state.observe({sequence: 5, createdAt: fifthAt}, true, 2);
        state.observe({sequence: 5, createdAt: fifthAt}, true, 3);
        state.observe({sequence: 6, createdAt: sixthAt}, false, 4);
        state.merge(baseline, 1);
        expect(state.project(baseline)).toEqual(snapshot(sixthAt, 3));
        const overlap = snapshot(sixthAt, 3);
        state.merge(overlap, 5);
        expect(state.project(overlap)).toEqual(overlap);
    });

    it('counts an equal-time arrival on an empty row without counting an equal-time snapshot replay twice', () => {
        const empty = snapshot(createdAt, 0);
        const state = new ConversationReadState(empty);
        state.observe({sequence: 1, createdAt}, true, 2);
        state.merge(empty, 1);
        expect(state.project(empty).unreadCount).toBe(1);
        const overlap = snapshot(createdAt, 1);
        state.merge(overlap, 3);
        state.observe({sequence: 1, createdAt}, true, 4);
        expect(state.project(overlap).unreadCount).toBe(1);
        const fromSnapshot = new ConversationReadState(overlap);
        fromSnapshot.observe({sequence: 1, createdAt}, true, 1);
        expect(fromSnapshot.project(overlap).unreadCount).toBe(1);
    });

    it('keeps unread above the confirmed cursor and accepts a fresh drop at the same activity', () => {
        const baseline = snapshot(fourthAt, 2);
        const state = new ConversationReadState(baseline);
        state.observe({sequence: 5, createdAt: fifthAt}, true, 2);
        expect(state.confirm(4, 3, fourthAt)).toBe(false);
        expect(state.project(baseline)).toEqual(snapshot(fifthAt, 1));
        expect(state.confirm(3, 4)).toBe(false);
        expect(state.confirmedSequence).toBe(4);
        expect(state.merge(snapshot(fifthAt, 3), 1)).toBe(true);
        expect(state.project(baseline)).toEqual(snapshot(fifthAt, 1));
        state.merge(snapshot(fifthAt, 0), 5);
        expect(state.project(baseline)).toEqual(snapshot(fifthAt, 0));
        state.merge(snapshot(fifthAt, 3), 2);
        expect(state.project(baseline)).toEqual(snapshot(fifthAt, 0));
    });

    it('keeps an ambiguous aggregate until an authoritative result supplies the count', () => {
        const baseline = snapshot(sixthAt, 3);
        const state = new ConversationReadState(baseline);
        expect(state.confirm(4, 1, fourthAt)).toBe(true);
        expect(state.project(baseline).unreadCount).toBe(3);
        state.merge(snapshot(sixthAt, 1), 2);
        expect(state.project(baseline).unreadCount).toBe(1);
    });

    it('restores the latest confirmed count when optimism ends and leaves newer unread visible', () => {
        const baseline = snapshot(fourthAt, 3);
        const state = new ConversationReadState(baseline);
        const pending = {sequence: 4, createdAt: fourthAt};
        state.observe({sequence: 5, createdAt: fifthAt}, true, 1);
        expect(state.project(baseline, pending)).toEqual(snapshot(fifthAt, 1));
        expect(state.project(baseline)).toEqual(snapshot(fifthAt, 4));
        state.merge(snapshot(fifthAt, 0), 2);
        expect(state.project(baseline)).toEqual(snapshot(fifthAt, 0));
    });
});
