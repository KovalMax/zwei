export const browserCookieCapacityMessage = 'This browser has reached its sign-in cookie limit. Use another browser, or clear this site’s cookies in browser settings; clearing cookies may sign out other sessions in this browser.';

/** Maps only the versioned browser-session failures; never display server text here. */
export function browserSessionErrorMessage(status: number, body: unknown): string | null {
    if (status === 431) {
        return browserCookieCapacityMessage;
    }
    if (status === 409 && typeof body === 'object' && body !== null && 'reason' in body && body.reason === 'client_upgrade_required') {
        return 'This app needs an update. Reload the page and try again. If the problem continues, contact support.';
    }
    if (status === 409 && typeof body === 'object' && body !== null && 'reason' in body && body.reason === 'browser_cookie_ledger_capacity') {
        return 'This sign-in service has reached its configured browser-session capacity. Clearing cookies or using another browser will not resolve it. Your existing sessions were not changed. Please contact support.';
    }
    if (status === 409 && typeof body === 'object' && body !== null && 'reason' in body && body.reason === 'browser_cookie_scope_conflict') {
        return 'This browser has conflicting sign-in data, so Zwei could not safely start sign-in. Your existing sessions were not changed. Try the browser you used for this app, or contact support for recovery steps.';
    }
    return null;
}
