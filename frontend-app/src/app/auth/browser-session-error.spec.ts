import {browserSessionErrorMessage} from './browser-session-error';

describe('browserSessionErrorMessage', () => {
    it('distinguishes durable server ledger capacity from browser cookie-slot capacity', () => {
        const message = browserSessionErrorMessage(409, {reason: 'browser_cookie_ledger_capacity'});

        expect(message).toContain('configured browser-session capacity');
        expect(message).toContain('Clearing cookies or using another browser will not resolve it');
        expect(message).toContain('Your existing sessions were not changed');
    });

    it('keeps browser cookie-slot capacity mapped to browser recovery guidance', () => {
        expect(browserSessionErrorMessage(431, {reason: 'browser_cookie_capacity'}))
            .toContain('clear this site’s cookies');
        expect(browserSessionErrorMessage(409, {reason: 'unrecognized'})).toBeNull();
    });
});
