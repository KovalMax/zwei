import {MessageMention} from './message.model';
import {formattedSpans, parseMessageFormat} from './message-format';
import {DraftEditRange, draftChangeRange} from './draft-edit';

export type ComposerFormat = 'bold' | 'italic' | 'code';
export interface FormattedDraft {
    body: string;
    mentions: MessageMention[];
    start: number;
    end: number;
}

/** Preserve every complete delimiter pair; code backticks remain verbatim. */
export function isUnsafeFormatEdit(previous: string, next: string, edit?: DraftEditRange): boolean {
    if (!next) return false;
    const {start: prefix, oldEnd, inserted} = draftChangeRange(previous, next, edit);
    const spans = formattedSpans(previous);
    if (spans.some(span => {
        // Replacing an entire formatted span is an intentional removal, not a
        // broken delimiter. Partial edits must leave the pair intact.
        if (prefix <= span.start && oldEnd >= span.end) return false;
        const modifiesDelimiter = prefix < span.contentStart && oldEnd > span.start || prefix < span.end && oldEnd > span.contentEnd;
        // A run of identical backticks makes prefix/suffix differencing
        // ambiguous at a closing boundary. Fail closed there as well.
        const code = span.kind === 'code' || span.kind === 'code-block';
        const insertsBacktickInCode = code && inserted.includes('`') && prefix <= span.end && oldEnd >= span.contentStart;
        const removesAllContent = prefix <= span.contentStart && oldEnd >= span.contentEnd && inserted.length === 0;
        return modifiesDelimiter || insertsBacktickInCode || removesAllContent;
    })) return true;

    // Removing an escape can expose an inner delimiter without directly
    // touching either outer marker. Check the actual escaped result against
    // the same parser that renders messages before accepting the edit.
    const candidate = escapeInsertedMarkup(previous, next, edit);
    const change = draftChangeRange(previous, candidate, edit);
    const delta = candidate.length - previous.length;
    const keys = new Set(formattedSpans(candidate).map(span => `${span.kind}:${span.start}:${span.contentStart}:${span.contentEnd}:${span.end}`));
    return spans.some(span => {
        if (change.start <= span.start && change.oldEnd >= span.end) return false;
        let {start, contentStart, contentEnd, end} = span;
        if (change.oldEnd <= span.start) {
            start += delta; contentStart += delta; contentEnd += delta; end += delta;
        } else if (change.start < span.end) {
            contentEnd += delta; end += delta;
        }
        return !keys.has(`${span.kind}:${start}:${contentStart}:${contentEnd}:${end}`);
    });
}

/** Inline styles cannot represent line breaks; fenced code can. */
export function hasUnsafeInlineLineBreak(previous: string, next: string, edit?: DraftEditRange): boolean {
    const {start, oldEnd, inserted} = draftChangeRange(previous, next, edit);
    if (!/[\r\n]/u.test(inserted)) return false;
    return formattedSpans(previous).some(span =>
        span.kind !== 'code-block' && !(start <= span.start && oldEnd >= span.end) && start <= span.contentEnd && oldEnd >= span.contentStart);
}

export function escapeInsertedMarkup(previous: string, next: string, edit?: DraftEditRange): string {
    const {start, oldEnd, inserted} = draftChangeRange(previous, next, edit);
    const inCode = parseMessageFormat(previous, 'basic_v1').some(part => (part.kind === 'code' || part.kind === 'code-block') && start >= part.start && oldEnd <= part.end);
    if (inCode) return next;
    return previous.slice(0, start) + inserted.replace(/[\\*`]/gu, '\\$&') + previous.slice(oldEnd);
}

/** Adds formatting around a selection without ever interpreting pre-existing literal markup. */
export function applyComposerFormat(body: string, mentions: readonly MessageMention[], start: number, end: number, format: ComposerFormat, alreadyFormatted: boolean): FormattedDraft | null {
    if (start < 0 || end > body.length || start >= end ||
        mentions.some(mention => mention.start < end && mention.end > start && (mention.start < start || mention.end > end))) return null;
    const selection = body.slice(start, end);
    if (format !== 'code' && /[\r\n]/u.test(selection)) return null;
    if (format === 'code' && selection.includes('`')) return null;
    // Applying a style across existing markup would create ambiguous nesting.
    if (alreadyFormatted && (/[*`\\]/u.test(selection) || parseMessageFormat(body, 'basic_v1').some(part => part.kind !== 'text' && part.start < end && part.end > start))) return null;
    const delimiter = format === 'bold' ? '**' : format === 'italic' ? '*' : selection.includes('\n') ? '```' : '`';
    const offsets: number[] = [0];
    let escaped = '';
    for (let i = 0; i < body.length; i++) {
        const insideCode = format === 'code' && i >= start && i < end;
        if (!alreadyFormatted && !insideCode && '\\*`'.includes(body[i])) escaped += '\\';
        escaped += body[i];
        offsets.push(escaped.length);
    }
    const escapedStart = offsets[start];
    const escapedEnd = offsets[end];
    const updatedMentions = mentions.map(mention => ({
        ...mention,
        start: offsets[mention.start] + (mention.start >= start ? delimiter.length : 0) + (mention.start >= end ? delimiter.length : 0),
        end: offsets[mention.end] + (mention.end > start ? delimiter.length : 0) + (mention.end > end ? delimiter.length : 0),
    }));
    return {
        body: escaped.slice(0, escapedStart) + delimiter + escaped.slice(escapedStart, escapedEnd) + delimiter + escaped.slice(escapedEnd),
        mentions: updatedMentions,
        start: escapedStart + delimiter.length,
        end: escapedEnd + delimiter.length,
    };
}
