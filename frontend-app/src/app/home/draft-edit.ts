export interface DraftEditRange { start: number; oldEnd: number; }

/** Use a verified browser selection when available; otherwise infer a safe diff. */
export function draftChangeRange(previous: string, next: string, edit?: DraftEditRange): {start: number; oldEnd: number; inserted: string} {
    if (edit && edit.start >= 0 && edit.start <= edit.oldEnd && edit.oldEnd <= previous.length) {
        const suffix = previous.slice(edit.oldEnd);
        const insertedEnd = next.length - suffix.length;
        if (insertedEnd >= edit.start && next.startsWith(previous.slice(0, edit.start)) && next.endsWith(suffix)) {
            return {start: edit.start, oldEnd: edit.oldEnd, inserted: next.slice(edit.start, insertedEnd)};
        }
    }
    let start = 0;
    while (start < previous.length && start < next.length && previous[start] === next[start]) start++;
    let suffix = 0;
    while (suffix < previous.length - start && suffix < next.length - start && previous[previous.length - suffix - 1] === next[next.length - suffix - 1]) suffix++;
    return {start, oldEnd: previous.length - suffix, inserted: next.slice(start, next.length - suffix)};
}
