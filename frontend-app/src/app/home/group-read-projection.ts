import {GroupConversation, GroupPeerReadCursor} from './conversation.model';

export class GroupReadProjection {
    private readonly cursors = new Map<string, Map<string, GroupPeerReadCursor>>();

    public forget(groupID: string): void {
        this.cursors.delete(groupID);
    }

    public apply(group: GroupConversation, cursor: GroupPeerReadCursor, ownID: string | undefined, source: 'history' | 'realtime'): void {
        if (cursor.userId === ownID) return;
        const member = group.members.find(item => item.userId === cursor.userId);
        if (!member || (source === 'history' && member.visibleFromSequence !== cursor.visibleFromSequence)) return;

        const peers = this.cursors.get(group.id) ?? new Map<string, GroupPeerReadCursor>();
        const current = peers.get(cursor.userId);
        // A later membership window supersedes the old one even at a lower sequence.
        if (!current || cursor.visibleFromSequence > current.visibleFromSequence ||
            (cursor.visibleFromSequence === current.visibleFromSequence && cursor.sequence > current.sequence)) {
            peers.set(cursor.userId, cursor);
            this.cursors.set(group.id, peers);
        }
    }

    public readByMember(group: GroupConversation, sequence: number, ownID: string | undefined): boolean {
        const peers = this.cursors.get(group.id);
        return group.members.some(member => {
            const cursor = peers?.get(member.userId);
            return member.userId !== ownID && cursor !== undefined && cursor.sequence >= sequence &&
                cursor.visibleFromSequence <= sequence && member.visibleFromSequence <= sequence;
        });
    }
}
