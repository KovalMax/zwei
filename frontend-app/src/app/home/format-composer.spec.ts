import {applyComposerFormat, escapeInsertedMarkup, hasUnsafeInlineLineBreak, isUnsafeFormatEdit} from './format-composer';
import {parseMessageFormat} from './message-format';

describe('format composer', () => {
    it('escapes existing literal markup and preserves UTF-16 mention offsets on first formatting', () => {
        expect(applyComposerFormat('😀 *raw* @Alice', [{userId: 'a', start: 9, end: 15}], 9, 15, 'bold', false)).toEqual({
            body: '😀 \\*raw\\* **@Alice**',
            mentions: [{userId: 'a', start: 13, end: 19}],
            start: 13, end: 19,
        });
    });

    it('keeps mention offsets after escaping punctuation in a URL outside the selection', () => {
        const body = '😀 https://example.test/a*b note @Alice';
        const mention = body.indexOf('@Alice');
        const start = body.indexOf('note');
        const result = applyComposerFormat(body, [{userId: 'alice', start: mention, end: mention + 6}], start, start + 4, 'bold', false);
        expect(result?.body).toBe('😀 https://example.test/a\\*b **note** @Alice');
        expect(result?.mentions).toEqual([{userId: 'alice', start: 38, end: 44}]);
        expect(result?.body.slice(result.mentions[0].start, result.mentions[0].end)).toBe('@Alice');
    });

    it('wraps multiline code verbatim and shifts following mentions', () => {
        expect(applyComposerFormat('a\nb @Alice', [{userId: 'a', start: 4, end: 10}], 0, 3, 'code', false)).toEqual({
            body: '```a\nb``` @Alice', mentions: [{userId: 'a', start: 10, end: 16}], start: 3, end: 6,
        });
    });

    it('refuses partial mentions and delimiter collisions', () => {
        expect(applyComposerFormat('@Alice', [{userId: 'a', start: 0, end: 6}], 1, 4, 'bold', false)).toBeNull();
        expect(applyComposerFormat('a`b', [], 0, 3, 'code', false)).toBeNull();
        expect(applyComposerFormat('**hello**', [], 2, 7, 'italic', true)).toBeNull();
    });

    it('keeps subsequently typed markup literal outside code', () => {
        expect(escapeInsertedMarkup('**hello** ', '**hello** *raw*')).toBe('**hello** \\*raw\\*');
        expect(escapeInsertedMarkup('`ab`', '`a*b`')).toBe('`a*b`');
    });

    it('rejects multiline bold and italic rather than silently rendering raw markup', () => {
        expect(applyComposerFormat('one\ntwo', [], 0, 7, 'bold', false)).toBeNull();
        expect(applyComposerFormat('one\ntwo', [], 0, 7, 'italic', false)).toBeNull();
    });

    it('detects unsafe delimiter insertions or edits while allowing literal backslashes in code', () => {
        expect(isUnsafeFormatEdit('`ab`', '`a`b`')).toBe(true);
        expect(isUnsafeFormatEdit('`ab`', '`ab``')).toBe(true);
        expect(isUnsafeFormatEdit('```a\nb```', '```a\n`b```')).toBe(true);
        expect(isUnsafeFormatEdit('```a\nb```', '```a\nb````')).toBe(true);
        expect(isUnsafeFormatEdit('`ab`', '`a\\b`')).toBe(false);
        expect(isUnsafeFormatEdit('`ab`', 'ab`')).toBe(true);
    });

    it.each([
        ['**ab**', '😊*ab**'], ['**ab**', '**ab*😊'],
        ['*ab*', '😊ab*'], ['*ab*', '*ab😊'],
        ['`ab`', '😊ab`'], ['`ab`', '`ab😊'],
        ['```a\nb```', '😊``a\nb```'], ['```a\nb```', '```a\nb``😊'],
        ['**a\\*b**', '😊*a\\*b**'], ['**a\\*b**', '**a\\*b*😊'],
    ])('protects the real delimiters in %s', (previous, next) => {
        expect(isUnsafeFormatEdit(previous, next)).toBe(true);
    });

    it('allows valid content edits, plain-text edits and clearing the draft', () => {
        expect(isUnsafeFormatEdit('**ab**', '**a😊b**')).toBe(false);
        expect(isUnsafeFormatEdit('*ab*', '*a😊b*')).toBe(false);
        expect(isUnsafeFormatEdit('`ab`', '`a😊b`')).toBe(false);
        expect(isUnsafeFormatEdit('```a\nb```', '```a\n😊b```')).toBe(false);
        expect(isUnsafeFormatEdit('**a\\*b**', '**a\\*😊b**')).toBe(false);
        expect(isUnsafeFormatEdit('**ab** tail', '**ab** tail😊')).toBe(false);
        expect(isUnsafeFormatEdit('**ab**', '')).toBe(false);
        expect(isUnsafeFormatEdit('before **ab** after', 'before 😊 after')).toBe(false);
        expect(isUnsafeFormatEdit('before `ab` after', 'before 😊 after')).toBe(false);
    });

    it('rejects edits that expose an escaped italic delimiter, including emoji replacement', () => {
        expect(isUnsafeFormatEdit('*a\\*b*', '*a*b*')).toBe(true);
        expect(isUnsafeFormatEdit('*a\\*b*', '*a😊*b*')).toBe(true);
        expect(isUnsafeFormatEdit('**a\\*b**', '**a*b**')).toBe(false);
        const before = '**a\\*\\*b**';
        const after = '**a**b**';
        expect(isUnsafeFormatEdit(before, after)).toBe(false);
        const parts = parseMessageFormat(escapeInsertedMarkup(before, after), 'basic_v1');
        expect(parts.map(part => part.text).join('')).toBe('a**b');
        expect(parts.every(part => part.kind === 'bold')).toBe(true);
    });

    it('rejects pasted line breaks in inline code and styles, including split escaped spans', () => {
        expect(hasUnsafeInlineLineBreak('`ab`', '`a\nb`')).toBe(true);
        expect(hasUnsafeInlineLineBreak('**ab**', '**a\nb**')).toBe(true);
        expect(hasUnsafeInlineLineBreak('*ab*', '*a\r\nb*')).toBe(true);
        expect(hasUnsafeInlineLineBreak('**a\\*b**', '**a\\*\nb**')).toBe(true);
        expect(hasUnsafeInlineLineBreak('```a\nb```', '```a\nextra\nb```')).toBe(false);
        expect(hasUnsafeInlineLineBreak('before **ab** after', 'before first\nsecond after')).toBe(false);
        expect(hasUnsafeInlineLineBreak('before `ab` after', 'before first\nsecond after')).toBe(false);
    });
});
