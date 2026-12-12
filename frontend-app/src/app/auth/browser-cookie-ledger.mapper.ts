import {BrowserCookieLedgerDeadline, BrowserCookieLedgerError, BrowserCookieLedgerStatus, BrowserCookieRequestStatus, BrowserCookieReservation} from './browser-cookie-ledger.model';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const bootstrapUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const v3ProofName = /^__Host-zwei_v3_refresh_[0-9a-f]{32}(?![\s\S])/;
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z(?![\s\S])/;

export function isBootstrapId(value: string): boolean {
    return value.length === 36 && bootstrapUuid.test(value);
}

export function isBrowserUuid(value: unknown): value is string {
    return typeof value === 'string' && value.length === 36 && uuid.test(value) && value !== '00000000-0000-0000-0000-000000000000';
}

export function isV3ProofName(value: unknown): value is string {
    return typeof value === 'string' && v3ProofName.test(value);
}

/** Match BrowserCookieBootstrapSelector; the resulting UUID has no version constraint. */
export async function deriveScopeId(bootstrapId: string): Promise<string> {
    const domain = new TextEncoder().encode('zwei/browser-cookie-bootstrap\0');
    const input = new Uint8Array(domain.length + 16);
    input.set(domain);
    const hex = bootstrapId.replaceAll('-', '');
    for (let i = 0; i < 16; i++) input[domain.length + i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', input), 0, 16);
    const encoded = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
    return `${encoded.slice(0, 8)}-${encoded.slice(8, 12)}-${encoded.slice(12, 16)}-${encoded.slice(16, 20)}-${encoded.slice(20)}`;
}

export function reservationFields(scopeId: string, reservation: BrowserCookieReservation) {
    for (const id of [reservation.requestId, reservation.browserId, reservation.generation]) {
        if (!isBrowserUuid(id)) throw new BrowserCookieLedgerError('invalid-request');
    }
    const fields = {
        scope_id: scopeId,
        request_id: reservation.requestId,
        purpose: reservation.purpose,
        browser_id: reservation.browserId,
        generation: reservation.generation,
    };
    switch (reservation.purpose) {
        case 'rotation': return {...fields, ...proofFields(scopeId, reservation.cookieName)};
        case 'password':
        case 'invitation':
        case 'otp':
        case 'setup': return fields;
        default: throw new BrowserCookieLedgerError('invalid-request');
    }
}

export function proofFields(scopeId: string, cookieName: string) {
    if (!isV3ProofName(cookieName)) throw new BrowserCookieLedgerError('invalid-request');
    return {scope_id: scopeId, cookie_name: cookieName};
}

export function mapBootstrapScope(body: unknown, expectedScopeId: string): {readonly scopeId: string; readonly recovered: boolean} {
    const scopeId = field(body, 'scope_id');
    const recovered = field(body, 'recovered');
    if (scopeId === expectedScopeId && recovered === undefined) return {scopeId, recovered: false};
    if (scopeId === expectedScopeId && recovered === false) return {scopeId, recovered: false};
    if (isBrowserUuid(scopeId) && scopeId !== expectedScopeId && recovered === true) return {scopeId, recovered: true};
    throw new BrowserCookieLedgerError('invalid-response');
}

export function mapObservation(body: unknown): {readonly newlyObserved: boolean} {
    const newlyObserved = field(body, 'newly_observed');
    if (typeof newlyObserved !== 'boolean') throw new BrowserCookieLedgerError('invalid-response');
    return {newlyObserved};
}

export function mapLedgerStatus(body: unknown): BrowserCookieLedgerStatus {
    return {
        pending: readCount(body, 'pending'),
        unseen: readCount(body, 'unseen'),
        observed: readCount(body, 'observed'),
        deleting: readCount(body, 'deleting'),
    };
}

export function mapCookieRequestStatus(body: unknown): BrowserCookieRequestStatus {
    const state = field(body, 'state'), cookieName = field(body, 'cookie_name');
    if (state === 'committed_present' && isV3ProofName(cookieName)) return {state, cookieName};
    if ((state === 'pending' || state === 'unavailable' || state === 'committed_unconfirmed') && cookieName === undefined) return {state};
    throw new BrowserCookieLedgerError('invalid-response');
}

export function mapLedgerDeadline(body: unknown): BrowserCookieLedgerDeadline {
    const deadline = field(body, 'deadline');
    if (typeof deadline !== 'string' || !utcTimestamp.test(deadline) || !Number.isFinite(Date.parse(deadline))) {
        throw new BrowserCookieLedgerError('invalid-response');
    }
    return {deadline};
}

export function ledgerErrorReason(body: unknown): unknown {
    return field(body, 'reason');
}

function readCount(body: unknown, key: string): number {
    const value = field(body, key);
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new BrowserCookieLedgerError('invalid-response');
    return value;
}

export function field(body: unknown, key: string): unknown {
    if (typeof body !== 'object' || body === null || Array.isArray(body) || !Object.hasOwn(body, key)) return undefined;
    return (body as Record<string, unknown>)[key];
}
