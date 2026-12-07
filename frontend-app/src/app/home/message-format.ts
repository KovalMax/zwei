export type MessageBodyFormat = 'basic_v1';
export type FormattedSegmentKind = 'text' | 'bold' | 'italic' | 'code' | 'code-block';

/** Offsets are half-open UTF-16 indices into the original, unmodified body. */
export interface FormattedSegment {
    kind: FormattedSegmentKind;
    text: string;
    start: number;
    end: number;
}

/** Raw source positions of one complete pair of formatting delimiters. */
export interface FormattedSpan {
    kind: Exclude<FormattedSegmentKind, 'text'>;
    start: number;
    contentStart: number;
    contentEnd: number;
    end: number;
}

/**
 * Parses only explicitly marked messages. Never produces HTML; consumers must
 * render text through Angular interpolation. Code contents are always verbatim.
 */
export function parseMessageFormat(body: string, format: MessageBodyFormat | undefined): FormattedSegment[] {
    return parseFormat(body, format).segments;
}

export function formattedSpans(body: string): FormattedSpan[] {
    return parseFormat(body, 'basic_v1').spans;
}

function parseFormat(body: string, format: MessageBodyFormat | undefined): {segments: FormattedSegment[]; spans: FormattedSpan[]} {
    if (format !== 'basic_v1') return {segments: body ? [{kind: 'text', text: body, start: 0, end: body.length}] : [], spans: []};
    const result: FormattedSegment[] = [];
    const spans: FormattedSpan[] = [];
    let plainStart = 0;
    let index = 0;
    const append = (kind: FormattedSegmentKind, start: number, end: number, text = body.slice(start, end)) => {
        if (text) result.push({kind, text, start, end});
    };
    while (index < body.length) {
        if (body[index] === '\\' && index + 1 < body.length && '\\*`'.includes(body[index + 1])) {
            append('text', plainStart, index);
            append('text', index + 1, index + 2);
            index += 2;
            plainStart = index;
            continue;
        }
        const delimiter = body.startsWith('```', index) ? '```' : body[index] === '`' ? '`' : body.startsWith('**', index) ? '**' : body[index] === '*' ? '*' : '';
        if (!delimiter) { index++; continue; }
        let close = index + delimiter.length;
        while (close < body.length) {
            // Code contents are verbatim: a trailing backslash must not hide
            // the closing delimiter. Backticks are not representable inside
            // code in basic_v1 and are rejected by the composer.
            if (delimiter !== '`' && delimiter !== '```' && body[close] === '\\') { close += 2; continue; }
            if (body.startsWith(delimiter, close) && (delimiter !== '*' || body[close + 1] !== '*')) break;
            if (delimiter !== '```' && body[close] === '\n') break;
            close++;
        }
        if (close >= body.length || !body.startsWith(delimiter, close) || close === index + delimiter.length) {
            index += delimiter.length;
            continue;
        }
        append('text', plainStart, index);
        const kind: FormattedSpan['kind'] = delimiter === '```' ? 'code-block' : delimiter === '`' ? 'code' : delimiter === '**' ? 'bold' : 'italic';
        const contentStart = index + delimiter.length;
        spans.push({kind, start: index, contentStart, contentEnd: close, end: close + delimiter.length});
        if (kind === 'bold' || kind === 'italic') {
            let start = contentStart;
            for (let cursor = contentStart; cursor < close; cursor++) {
                if (body[cursor] !== '\\' || cursor + 1 >= close || !'\\*`'.includes(body[cursor + 1])) continue;
                append(kind, start, cursor);
                append(kind, cursor + 1, cursor + 2);
                cursor++;
                start = cursor + 1;
            }
            append(kind, start, close);
        } else append(kind, contentStart, close);
        index = close + delimiter.length;
        plainStart = index;
    }
    append('text', plainStart, body.length);
    return {segments: result, spans};
}
