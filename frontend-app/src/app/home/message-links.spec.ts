import {messageLinkRanges} from './message-links';

describe('message links', () => {
    it('returns half-open UTF-16 offsets, retaining balanced URL delimiters and leaving prose punctuation outside', () => {
        const first = 'https://example.test/a_(b)?x=1&y=2#part';
        const second = 'HTTP://example.test:8080/a!';
        const body = `😊 (${first}),\n“${second}”`;
        expect(messageLinkRanges(body)).toEqual([
            {start: 4, end: 4 + first.length, href: first},
            {start: body.indexOf(second), end: body.indexOf(second) + second.length, href: second.toLowerCase()},
        ]);
    });

    it('allows brackets in IPv6 hosts and balanced query values, but trims closing wrappers', () => {
        const url = 'http://[::1]:8080/path?tags=[one,two]';
        expect(messageLinkRanges(`{[${url}]}?`)).toEqual([{start: 2, end: 2 + url.length, href: url}]);
    });

    it('preserves escaped punctuation and safely canonicalizes a Unicode path for navigation', () => {
        const url = 'https://example.test/😊%21';
        expect(messageLinkRanges(url)).toEqual([{start: 0, end: url.length, href: 'https://example.test/%F0%9F%98%8A%21'}]);
    });

    it.each([
        "https://example.test/it's",
        "https://example.test/apostrophe'",
        'https://example.test/path!',
        'https://example.test/path).',
        'https://example.test/path.',
        'https://example.test/path?query=value,',
        'https://example.test/path#fragment?',
    ])('does not guess where a bare URL ends: %s', url => {
        expect(messageLinkRanges(url)).toEqual([{start: 0, end: url.length, href: url}]);
    });

    it('can exclude explicit prose wrappers and punctuation outside them without dropping URL punctuation', () => {
        const url = "https://example.test/it's!";
        const body = `['${url}'], next`;
        expect(messageLinkRanges(body)).toEqual([{start: 2, end: 2 + url.length, href: url}]);
    });

    it('does not cut through balanced URL punctuation to close a prose wrapper', () => {
        const url = 'https://example.test/path(])';
        expect(messageLinkRanges(`([${url}`)).toEqual([{start: 2, end: 2 + url.length, href: url}]);
    });

    it('keeps a long run of non-terminal closing delimiters without treating them as a wrapper', () => {
        const url = `https://example.test/${')'.repeat(65_536)}tail${'!'.repeat(65_536)}`;
        expect(messageLinkRanges(`(${url}`)).toEqual([{start: 1, end: 1 + url.length, href: url}]);
    });

    it('matches a long nest of wrappers and keeps the punctuation inside the URL', () => {
        const depth = 65_536;
        const url = 'https://example.test/path(a)!';
        const body = `${'('.repeat(depth)}${url}${')'.repeat(depth)}.`;
        expect(messageLinkRanges(body)).toEqual([{start: depth, end: depth + url.length, href: url}]);
    });

    it('preserves extra URL closers before a mixed wrapper suffix', () => {
        const url = 'https://example.test/path)';
        const body = `[((${url}))].`;
        expect(messageLinkRanges(body)).toEqual([{start: 3, end: 3 + url.length, href: url}]);
    });

    it.each([
        'ftp://example.test', 'javascript:alert(1)', 'data:text/html,test',
        'javascript:https://example.test', 'ftp://https://example.test',
        'www.example.test', 'person@example.test', '//example.test',
        'prefixhttps://example.test', 'https:///example.test', 'http:/example.test', 'https://',
        'https://user:pass@example.test', 'https://@example.test', 'https://user@example.test',
        "https://trusted.test'@example.test",
        String.raw`https://example.test\@other.test`, String.raw`https://\example.test`,
        'https://example.test/a\u0000b', 'https://example.test/a\u202eb',
        'https://[::1', 'https://example.test:70000/',
    ])('leaves %s inert', value => {
        expect(messageLinkRanges(value)).toEqual([]);
    });
});
