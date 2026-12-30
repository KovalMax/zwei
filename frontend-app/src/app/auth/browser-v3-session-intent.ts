import {field, isBrowserUuid, isV3ProofName} from './browser-cookie-ledger.mapper';
import {BrowserCookieLedgerError} from './browser-cookie-ledger.model';
import {BrowserV3Binding, BrowserV3RequestSelectors, BrowserV3RotationSource, isChallengeId, readV3Binding} from './browser-v3-session.mapper';

type IndependentPurpose = 'password' | 'invitation' | 'setup';

export type PendingIssuance = BrowserV3RequestSelectors & {readonly phase: 'reserving' | 'dispatched'} & (
    {readonly purpose: IndependentPurpose; readonly source?: never} |
    {readonly purpose: 'otp'; readonly challengeId: string; readonly deviceId: string; readonly source?: never} |
    {readonly purpose: 'rotation'; readonly source: BrowserV3RotationSource}
);

type PendingOperation = PendingIssuance | (BrowserV3RequestSelectors & {readonly purpose: 'logout'; readonly phase: 'dispatched'});

export interface BrowserV3Intent {
    readonly scopeId: string | null;
    readonly binding: BrowserV3Binding | null;
    readonly pending: PendingOperation | null;
    /** Deselect these proofs locally and let the server verify eligibility for retirement. */
    readonly retiring: readonly string[];
    readonly logoutSessionEnded?: true;
}

export class BrowserV3IntentTransaction {
    private raw: string | null;
    private intent: BrowserV3Intent;

    constructor(private readonly key: string) {
        this.raw = this.read();
        this.intent = parseIntent(this.raw);
    }

    get current(): BrowserV3Intent {
        return this.intent;
    }

    assertCurrent(): void {
        if (this.read() !== this.raw) throw new BrowserCookieLedgerError('scope-changed');
    }

    forgetUnconfirmedScope(): void {
        this.assertCurrent();
        if (this.intent.pending) throw new BrowserCookieLedgerError('operation-pending');
        try { localStorage.removeItem(this.key); }
        catch { throw new BrowserCookieLedgerError('storage-unavailable'); }
        if (this.read() !== null) throw new BrowserCookieLedgerError('scope-changed');
        this.raw = null;
        this.intent = parseIntent(null);
    }

    write(next: BrowserV3Intent): void {
        this.assertCurrent();
        const raw = JSON.stringify(next);
        try { localStorage.setItem(this.key, raw); }
        catch { throw new BrowserCookieLedgerError('storage-unavailable'); }
        if (this.read() !== raw) throw new BrowserCookieLedgerError('scope-changed');
        this.raw = raw;
        this.intent = next;
    }

    private read(): string | null {
        try { return localStorage.getItem(this.key); }
        catch { throw new BrowserCookieLedgerError('storage-unavailable'); }
    }
}

function parseIntent(raw: string | null): BrowserV3Intent {
    if (raw === null) return {scopeId: null, binding: null, pending: null, retiring: []};
    let value: unknown;
    try { value = JSON.parse(raw); }
    catch { throw new BrowserCookieLedgerError('storage-unavailable'); }
    const scopeId = field(value, 'scopeId'), rawBinding = field(value, 'binding'), rawPending = field(value, 'pending');
    const retiring = field(value, 'retiring');
    if (!isBrowserUuid(scopeId) || !Array.isArray(retiring) || !retiring.every(isV3ProofName) ||
        new Set(retiring).size !== retiring.length) throw new BrowserCookieLedgerError('storage-unavailable');
    const binding = rawBinding === null ? null : readV3Binding(rawBinding);
    if (binding && (binding.scopeId !== scopeId || retiring.includes(binding.cookieName))) {
        throw new BrowserCookieLedgerError('storage-unavailable');
    }
    const pending = parsePending(rawPending);
    if (pending?.purpose === 'logout' &&
        (!binding || pending.browserId !== binding.browserId || pending.generation !== binding.generation)) {
        throw new BrowserCookieLedgerError('storage-unavailable');
    }
    const intent = {scopeId, binding, pending, retiring};
    return !binding && field(value, 'logoutSessionEnded') === true
        ? {...intent, logoutSessionEnded: true} : intent;
}

function parsePending(value: unknown): PendingOperation | null {
    if (value === null) return null;
    const requestId = field(value, 'requestId'), browserId = field(value, 'browserId'), generation = field(value, 'generation');
    const purpose = field(value, 'purpose'), phase = field(value, 'phase');
    if (!isBrowserUuid(requestId) || !isBrowserUuid(browserId) || !isBrowserUuid(generation)) {
        throw new BrowserCookieLedgerError('storage-unavailable');
    }
    if (purpose === 'logout' && phase === 'dispatched') return {requestId, browserId, generation, purpose, phase};
    if (phase === 'reserving' || phase === 'dispatched') {
        if (purpose === 'password' || purpose === 'invitation' || purpose === 'setup') {
            return {requestId, browserId, generation, purpose, phase};
        }
        if (purpose === 'otp') {
            const challengeId = field(value, 'challengeId'), deviceId = field(value, 'deviceId');
            if (isChallengeId(challengeId) && typeof deviceId === 'string' && deviceId.length > 0) {
                return {requestId, browserId, generation, purpose, phase, challengeId, deviceId};
            }
        }
        if (purpose === 'rotation') {
            const source = field(value, 'source');
            const cookieName = field(source, 'cookieName'), subject = field(source, 'subject');
            if (isV3ProofName(cookieName) && (subject === null || isBrowserUuid(subject))) {
                return {requestId, browserId, generation, purpose, phase, source: {cookieName, subject}};
            }
        }
    }
    throw new BrowserCookieLedgerError('storage-unavailable');
}
