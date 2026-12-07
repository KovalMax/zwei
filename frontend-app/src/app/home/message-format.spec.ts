import {formattedSpans, parseMessageFormat} from './message-format';

describe('basic message formatting', () => {
    it('never interprets historic literal messages', () => {
        expect(parseMessageFormat('**old** `text`', undefined)).toEqual([
            {kind: 'text', text: '**old** `text`', start: 0, end: 14},
        ]);
    });

    it('parses explicit styles and preserves original UTF-16 content offsets', () => {
        expect(parseMessageFormat('😀 **bold** *hi* `x`', 'basic_v1')).toEqual([
            {kind: 'text', text: '😀 ', start: 0, end: 3},
            {kind: 'bold', text: 'bold', start: 5, end: 9},
            {kind: 'text', text: ' ', start: 11, end: 12},
            {kind: 'italic', text: 'hi', start: 13, end: 15},
            {kind: 'text', text: ' ', start: 16, end: 17},
            {kind: 'code', text: 'x', start: 18, end: 19},
        ]);
    });

    it('preserves fenced multiline code verbatim and gives code precedence', () => {
        expect(parseMessageFormat('```a\n**x** `y`\\*\n```', 'basic_v1')).toEqual([
            {kind: 'code-block', text: 'a\n**x** `y`\\*\n', start: 3, end: 17},
        ]);
    });

    it('treats a trailing backslash as verbatim code before the closing delimiter', () => {
        expect(parseMessageFormat('`a\\`', 'basic_v1')).toEqual([{kind: 'code', text: 'a\\', start: 1, end: 3}]);
        expect(parseMessageFormat('```a\nb\\```', 'basic_v1')).toEqual([{kind: 'code-block', text: 'a\nb\\', start: 3, end: 7}]);
    });

    it('renders escaped delimiters and unmatched markup literally', () => {
        expect(parseMessageFormat('\\*not italic\\* and **open', 'basic_v1').map(part => part.text).join('')).toBe('*not italic* and **open');
    });

    it('does not interpret nested formatting', () => {
        expect(parseMessageFormat('**a *b* c**', 'basic_v1')).toEqual([
            {kind: 'bold', text: 'a *b* c', start: 2, end: 9},
        ]);
    });

    it('unescapes delimiters inside formatted text without losing source offsets', () => {
        expect(parseMessageFormat('**a \\* b**', 'basic_v1')).toEqual([
            {kind: 'bold', text: 'a ', start: 2, end: 4},
            {kind: 'bold', text: '*', start: 5, end: 6},
            {kind: 'bold', text: ' b', start: 6, end: 8},
        ]);
    });

    it('reports the complete delimiter range even when escaped text has multiple segments', () => {
        expect(formattedSpans('**a\\*b**')).toEqual([{kind: 'bold', start: 0, contentStart: 2, contentEnd: 6, end: 8}]);
        expect(formattedSpans('```a\nb```')).toEqual([{kind: 'code-block', start: 0, contentStart: 3, contentEnd: 6, end: 9}]);
    });
});
