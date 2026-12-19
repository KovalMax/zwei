import {Message} from './message.model';

// The server counts other senders. Hidden stickers consume an unread
// position but cannot host a divider. Wait for older pages if necessary.
export function unreadBoundary(newestFirst: readonly Message[], unread: number, userID: string): string | undefined {
    if (!userID || unread <= 0) return undefined;
    let firstVisible: string | undefined;
    for (const message of newestFirst) {
        if (message.senderId === userID || message.sequence <= 0) continue;
        if (message.contentType !== 'sticker') firstVisible = message.id;
        if (--unread === 0) return firstVisible;
    }
    return undefined;
}
