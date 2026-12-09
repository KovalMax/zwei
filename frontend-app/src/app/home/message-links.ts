interface MessageLinkRange {
    start: number;
    end: number;
    href: string;
}

/** Match explicit URLs in the original text so offsets agree with mention metadata. */
export function messageLinkRanges(body: string): MessageLinkRange[] {
    const links: MessageLinkRange[] = [];
    for (const match of body.matchAll(/(?:^|[\s([{<"'“‘])(https?:\/\/[^\s<>"]*)/giu)) {
        const candidate = match[1];
        const start = match.index + match[0].length - candidate.length;
        const text = withoutProseWrapper(body, start, candidate);
        const href = httpHref(text);
        if (!href) continue;
        links.push({start, end: start + text.length, href});
    }
    return links;
}

const openingBracket = new Map([[')', '('], [']', '['], ['}', '{']]);
const closingWrapper = new Map([['(', ')'], ['[', ']'], ['{', '}'], ["'", "'"], ['‘', '’'], ['“', '”']]);

function withoutProseWrapper(body: string, start: number, candidate: string): string {
    if (!closingWrapper.has(body[start - 1])) return candidate;
    // Scan back from the end so we never retry a non-terminal run of closers.
    let closerEnd = candidate.length;
    while (closerEnd > 0 && '.,!?;:…'.includes(candidate[closerEnd - 1])) closerEnd--;
    let closerStart = closerEnd;
    while (closerStart > 0 && ")]}'’”".includes(candidate[closerStart - 1])) closerStart--;
    if (closerStart === closerEnd) return candidate;

    // Keep delimiters balanced inside the URL (including IPv6 brackets).
    const stack: string[] = [];
    let lastBalancedCloser = -1;
    for (let index = 0; index < candidate.length; index++) {
        const character = candidate[index];
        const opener = openingBracket.get(character);
        if (character === '(' || character === '[' || character === '{') {
            stack.push(character);
        } else if (opener !== undefined && stack.at(-1) === opener) {
            stack.pop();
            lastBalancedCloser = index;
        }
    }

    // Trim only a matching wrapper; punctuation without one may be part
    // of the destination. Prefer the longest matching nest of wrappers.
    const matched = matchingWrapperLength(body, start, candidate, Math.max(closerStart, lastBalancedCloser + 1), closerEnd);
    return matched ? candidate.slice(0, closerEnd - matched) : candidate;
}

function matchingWrapperLength(body: string, start: number, candidate: string, closerStart: number, closerEnd: number): number {
    const expected: string[] = [];
    const fallback: number[] = [];
    const limit = Math.min(start, closerEnd - closerStart);
    // Build the prefix table for the expected closers (innermost first).
    for (let index = 0; index < limit; index++) {
        const closer = closingWrapper.get(body[start - index - 1]);
        if (!closer) break;
        let shared = index > 0 ? fallback[index - 1] : 0;
        while (shared > 0 && expected[shared] !== closer) shared = fallback[shared - 1];
        fallback.push(expected[shared] === closer ? shared + 1 : shared);
        expected.push(closer);
    }

    // Incremental prefix matching leaves the longest match ending at
    // closerEnd, without rescanning nested or repeated delimiters.
    let matched = 0;
    for (let index = closerStart; index < closerEnd; index++) {
        const closer = candidate[index];
        while (matched > 0 && expected[matched] !== closer) matched = fallback[matched - 1];
        if (expected[matched] === closer) matched++;
    }
    return matched;
}

function httpHref(text: string): string | undefined {
    // URL() tolerates extra slashes, backslashes, controls, and empty
    // userinfo. Refuse these before letting it normalize the destination.
    const authority = /^https?:\/\/([^/?#]+)/iu.exec(text)?.[1];
    if (!authority || authority.includes('@') || /[\\\p{Cc}\p{Cf}]/u.test(text)) return undefined;
    try {
        const url = new URL(text);
        return (url.protocol === 'https:' || url.protocol === 'http:') && url.hostname && !url.username && !url.password
            ? url.href : undefined;
    } catch {
        return undefined;
    }
}
