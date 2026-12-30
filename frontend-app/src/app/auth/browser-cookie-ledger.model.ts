interface ReservationSelectors {
    readonly requestId: string;
    readonly browserId: string;
    readonly generation: string;
}

export type BrowserCookieReservation = ReservationSelectors & (
    {readonly purpose: 'password' | 'invitation' | 'setup' | 'otp'; readonly cookieName?: never} |
    {readonly purpose: 'rotation'; readonly cookieName: string}
);

/** Server aggregates only. Every category occupies a slot; none identifies a cookie or session. */
export interface BrowserCookieLedgerStatus {
    readonly pending: number;
    readonly unseen: number;
    readonly observed: number;
    readonly deleting: number;
}

export interface BrowserCookieLedgerDeadline {
    readonly deadline: string;
}

export type BrowserCookieIssuancePurpose = BrowserCookieReservation['purpose'];

export type BrowserCookieRequestStatus =
    {readonly state: 'pending' | 'unavailable' | 'committed_unconfirmed'} |
    {readonly state: 'committed_present'; readonly cookieName: string};

type BrowserCookieLedgerErrorKind = 'invalid-request' | 'invalid-response' | 'scope-changed' | 'operation-pending' |
    'storage-unavailable' | 'scope-proof-required' | 'scope-bootstrap-expired' | 'capacity' | 'logout-receipt-unavailable';

export class BrowserCookieLedgerError extends Error {
    override name = 'BrowserCookieLedgerError';

    constructor(readonly kind: BrowserCookieLedgerErrorKind, readonly recoveryAvailable = false, readonly requestRef?: string) {
        super(kind);
    }
}
