import {HttpClient, HttpContext, HttpErrorResponse} from '@angular/common/http';
import {Injectable, inject} from '@angular/core';
import {Observable, catchError, defer, finalize, map, of, switchMap, throwError, timeout} from 'rxjs';
import {AuthCookieLockService} from './auth-cookie-lock.service';
import {SKIP_AUTH_INTERCEPTOR} from './auth-http-context';
import {
    deriveScopeId, field, isBootstrapId, isBrowserUuid, ledgerErrorReason, mapCookieRequestStatus, mapLedgerDeadline, mapLedgerStatus,
    mapBootstrapScope, mapObservation, proofFields, reservationFields,
} from './browser-cookie-ledger.mapper';
import {BrowserCookieIssuancePurpose, BrowserCookieLedgerDeadline, BrowserCookieLedgerError, BrowserCookieLedgerStatus, BrowserCookieRequestStatus, BrowserCookieReservation} from './browser-cookie-ledger.model';
import {HostService} from './host.service';

type LedgerRoute = 'bootstrap' | 'confirm' | 'observe' | 'reserve' | 'status' | 'retire' | 'retire/confirm' | 'retire/expired' | 'retire/recover' | 'scope/conflict' | 'request/status';
type SessionRoute = 'login' | 'refresh' | 'register/invitation' | 'activate/setup' | 'login/code/request' | 'login/code/verify' |
    'login/code/fence' | 'login/code/restart' | 'logout' | 'logout/retry' | 'logout/settle';

export interface BrowserV3Readiness {
    readonly ready: boolean;
}

interface CookieRequestSelector {
    readonly requestId: string;
    readonly browserId: string;
    readonly generation: string;
    readonly purpose: BrowserCookieIssuancePurpose;
}

/** Call only during the observable passed to runLocked; never retain it across operations. */
export interface SelectedBrowserCookieScope {
    readonly id: string;
    forgetUnconfirmed(): void;
    assertCurrent(): void;
    postSession(route: SessionRoute, fields: Record<string, string>, status: 200 | 202 | 204): Observable<unknown>;
    requestStatus(request: CookieRequestSelector): Observable<BrowserCookieRequestStatus>;
    reserve(reservation: BrowserCookieReservation): Observable<BrowserCookieLedgerDeadline>;
    observe(cookieName: string): Observable<{readonly newlyObserved: boolean}>;
    retire(cookieName: string): Observable<BrowserCookieLedgerDeadline>;
    confirmRetirement(cookieName: string): Observable<void>;
    recoverExpiredProof(cookieName: string): Observable<void>;
    recoverRetirement(): Observable<void>;
}

/** Credentialed v3 adapter; no v2 fallback or token/session adoption. */
@Injectable({providedIn: 'root'})
export class BrowserCookieLedgerService {
    private readonly http = inject(HttpClient);
    private readonly host = inject(HostService);
    private readonly cookieLock = inject(AuthCookieLockService);

    /** Read-only readiness probe; never bootstraps a scope or selects v2 on its own. */
    readiness(): Observable<boolean> {
        return this.capabilities().pipe(map(state => state.ready));
    }

    capabilities(): Observable<BrowserV3Readiness> {
        return this.unscopedPost('readiness', {}, 200).pipe(
            map(body => ({ready: field(body, 'ready') === true})),
            catchError(() => of({ready: false})),
        );
    }

    otpAvailability(): Observable<boolean> {
        return this.unscopedPost('login/code/availability', {}, 200).pipe(
            map(body => field(body, 'enabled') === true),
            catchError(() => of(false)),
        );
    }

    registerPending(fields: Record<string, string>): Observable<{status: 'pending'}> {
        return this.runLocked(() => this.unscopedPost('register', fields, 202).pipe(map(body => {
            if (field(body, 'status') !== 'pending') throw new BrowserCookieLedgerError('invalid-response');
            return {status: 'pending' as const};
        })));
    }

    private unscopedPost(route: 'readiness' | 'login/code/availability' | 'register', fields: Record<string, string>, status: number): Observable<unknown> {
        return defer(() => this.http.post<unknown>(new URL(`../${route}`, this.host.browserCookieLedgerEndpoint()).href, fields, {
            withCredentials: true,
            context: new HttpContext().set(SKIP_AUTH_INTERCEPTOR, true),
            observe: 'response',
        })).pipe(
            timeout({first: 30_000}),
            map(response => {
                if (response.status !== status) throw new BrowserCookieLedgerError('invalid-response');
                return response.body;
            }),
        );
    }

    /** Return the selected nonsecret scope after the separate cookie-echo confirmation. */
    selectScope(): Observable<string> {
        return this.runLocked(select => select().pipe(map(scope => scope.id)));
    }

    /** One Web Lock owns both durable intent and every step of its credentialed cookie transaction. */
    runLocked<T>(run: (select: (existingScope?: string) => Observable<SelectedBrowserCookieScope>) => Observable<T>): Observable<T> {
        return this.cookieLock.run(() => {
            let active = true;
            const assertLocked = () => {
                if (!active) throw new BrowserCookieLedgerError('scope-changed');
            };
            const select = (existing?: string) => defer(() => {
                assertLocked();
                return this.selectLocked(existing, assertLocked);
            });
            return defer(() => run(select)).pipe(finalize(() => active = false));
        });
    }

    private selectLocked(existingScope: string | undefined, assertLocked: () => void): Observable<SelectedBrowserCookieScope> {
        const endpoint = this.host.browserCookieLedgerEndpoint();
        const key = this.storageKey(endpoint);
        const existing = this.readAttempt(key);
        if (existingScope !== undefined && !existing) throw new BrowserCookieLedgerError('scope-changed');
        const recoveredScopeId = this.readRecoveredScope(key);
        const attempt = existing ?? crypto.randomUUID();
        if (!existing) this.writeAttempt(key, attempt);
        return defer(() => deriveScopeId(attempt)).pipe(switchMap(scopeId => {
            const selectedScopeId = recoveredScopeId ?? scopeId;
            if (existingScope !== undefined) {
                if (selectedScopeId !== existingScope) throw new BrowserCookieLedgerError('scope-changed');
                return of(this.scopeTransport(endpoint, key, attempt, selectedScopeId, assertLocked, recoveredScopeId ?? undefined));
            }
            const confirm = (selected: string, recovered = false) => this.selectedPost(
                endpoint, key, attempt, 'confirm', {scope_id: selected}, 204, selected,
            ).pipe(map(() => {
                if (recovered) this.writeRecoveredScope(key, selected);
                return this.scopeTransport(endpoint, key, attempt, selected, assertLocked, recovered ? selected : undefined);
            }));
            const bootstrap = () => this.selectedPost(endpoint, key, attempt, 'bootstrap', {bootstrap_id: attempt}, 200).pipe(
                catchError(error => {
                    if (error instanceof HttpErrorResponse && error.status === 409) {
                        this.assertCurrent(key, attempt);
                        switch (ledgerErrorReason(error.error)) {
                            case 'scope_bootstrap_expired':
                                this.writeAttempt(key, null);
                                throw new BrowserCookieLedgerError('scope-bootstrap-expired');
                            case 'scope_proof_required':
                                throw new BrowserCookieLedgerError('scope-proof-required');
                        }
                    }
                    throw error;
                }),
                switchMap(body => {
                    const selected = mapBootstrapScope(body, scopeId);
                    return confirm(selected.scopeId, selected.recovered);
                }),
            );
            if (recoveredScopeId) {
                return confirm(recoveredScopeId, true).pipe(catchError(error => {
                    if (!(error instanceof HttpErrorResponse) || error.status !== 401) throw error;
                    this.assertCurrent(key, attempt);
                    this.writeRecoveredScope(key, null);
                    this.writeAttempt(key, null);
                    return this.selectLocked(undefined, assertLocked);
                }));
            }
            // A lost confirm can leave the provisional echo available even
            // though the server won't bootstrap a confirmed scope again.
            return existing ? confirm(scopeId).pipe(catchError(error => {
                if (error instanceof HttpErrorResponse && error.status === 401) return bootstrap();
                throw error;
            })) : bootstrap();
        }));
    }

    observe(scopeId: string, cookieName: string): Observable<{readonly newlyObserved: boolean}> {
        return this.scopedPost(scopeId, 'observe', () => proofFields(scopeId, cookieName), 200).pipe(map(mapObservation));
    }

    /** A reservation is a pending debit, not an issued proof or permission to adopt a session. */
    reserve(scopeId: string, reservation: BrowserCookieReservation): Observable<BrowserCookieLedgerDeadline> {
        return this.scopedPost(scopeId, 'reserve', () => reservationFields(scopeId, reservation), 201).pipe(map(mapLedgerDeadline));
    }

    status(scopeId: string): Observable<BrowserCookieLedgerStatus> {
        return this.scopedPost(scopeId, 'status', () => ({scope_id: scopeId}), 200).pipe(map(mapLedgerStatus));
    }

    /** Sends deletion and an HttpOnly receipt; neither this response nor expiry refunds the debit. */
    retire(scopeId: string, cookieName: string): Observable<BrowserCookieLedgerDeadline> {
        return this.scopedPost(scopeId, 'retire', () => proofFields(scopeId, cookieName), 200).pipe(map(mapLedgerDeadline));
    }

    /** Separate echo: the server must see the receipt and verify the proof cookie is absent. */
    confirmRetirement(scopeId: string, cookieName: string): Observable<void> {
        return this.scopedPost(scopeId, 'retire/confirm', () => proofFields(scopeId, cookieName), 204).pipe(map(() => undefined));
    }

    /** Explicit discard only: both scopes must be echoed and the server alone decides dormancy. */
    discardDormantScope(scopeId: string, discardScopeId: string): Observable<void> {
        return this.scopedPost(scopeId, 'scope/conflict', () => {
            if (!isBrowserUuid(discardScopeId) || scopeId === discardScopeId) throw new BrowserCookieLedgerError('invalid-request');
            return {scope_id: scopeId, discard_scope_id: discardScopeId};
        }, 204).pipe(map(() => undefined));
    }

    private scopeTransport(
        endpoint: string, key: string, attempt: string, scopeId: string, assertLocked: () => void, recoveredScopeId?: string,
    ): SelectedBrowserCookieScope {
        const assertCurrent = () => {
            assertLocked();
            this.assertCurrent(key, attempt);
            if (this.readRecoveredScope(key) !== (recoveredScopeId ?? null)) {
                throw new BrowserCookieLedgerError('scope-changed');
            }
        };
        const post = (url: string, route: LedgerRoute | SessionRoute, fields: () => Record<string, string>, status: number) => defer(() => {
            assertCurrent();
            return this.selectedPost(url, key, attempt, route, fields(), status, scopeId);
        });
        const proof = (route: 'observe' | 'retire' | 'retire/confirm' | 'retire/expired', name: string, status: number) =>
            post(endpoint, route, () => proofFields(scopeId, name), status);
        return {
            id: scopeId,
            forgetUnconfirmed: () => {
                assertCurrent();
                this.writeRecoveredScope(key, null);
                this.writeAttempt(key, null);
            },
            assertCurrent,
            postSession: (route, fields, status) => post(new URL('../', endpoint).href, route, () => ({...fields, scope_id: scopeId}), status),
            requestStatus: request => post(endpoint, 'request/status', () => ({
                scope_id: scopeId, request_id: request.requestId, browser_id: request.browserId,
                generation: request.generation, purpose: request.purpose,
            }), 200).pipe(map(mapCookieRequestStatus)),
            reserve: reservation => post(endpoint, 'reserve', () => reservationFields(scopeId, reservation), 201).pipe(map(mapLedgerDeadline)),
            observe: name => proof('observe', name, 200).pipe(map(mapObservation)),
            retire: name => proof('retire', name, 200).pipe(map(mapLedgerDeadline)),
            confirmRetirement: name => proof('retire/confirm', name, 204).pipe(map(() => undefined)),
            recoverExpiredProof: name => proof('retire/expired', name, 204).pipe(map(() => undefined)),
            recoverRetirement: () => post(endpoint, 'retire/recover', () => ({scope_id: scopeId}), 204).pipe(map(() => undefined)),
        };
    }

    private scopedPost(scopeId: string, route: LedgerRoute, fields: () => Record<string, string>, status: number): Observable<unknown> {
        return this.cookieLock.run(() => {
            const endpoint = this.host.browserCookieLedgerEndpoint();
            const key = this.storageKey(endpoint);
            const attempt = this.readAttempt(key);
            if (!attempt) throw new BrowserCookieLedgerError('scope-changed');
            const recoveredScopeId = this.readRecoveredScope(key);
            return defer(() => deriveScopeId(attempt)).pipe(switchMap(derived => {
                const selected = recoveredScopeId ?? derived;
                if (selected !== scopeId) throw new BrowserCookieLedgerError('scope-changed');
                return this.selectedPost(endpoint, key, attempt, route, fields(), status, scopeId);
            }));
        });
    }

    private selectedPost(
        endpoint: string, key: string, attempt: string, route: LedgerRoute | SessionRoute, fields: Record<string, string>, status: number,
        scopeId?: string,
    ): Observable<unknown> {
        const assertCurrent = () => {
            this.assertCurrent(key, attempt);
            if (scopeId !== undefined) {
                const recovered = this.readRecoveredScope(key);
                if (recovered !== null && recovered !== scopeId) throw new BrowserCookieLedgerError('scope-changed');
            }
        };
        assertCurrent();
        return this.http.post<unknown>(endpoint + route, fields, {
            withCredentials: true,
            context: new HttpContext().set(SKIP_AUTH_INTERCEPTOR, true),
            observe: 'response',
        }).pipe(
            timeout({first: 30_000}),
            map(response => {
                assertCurrent();
                if (response.status !== status) throw new BrowserCookieLedgerError('invalid-response');
                return response.body;
            }),
            catchError(error => {
                assertCurrent();
                if (error instanceof HttpErrorResponse && error.status === 431 && ledgerErrorReason(error.error) === 'browser_cookie_capacity') {
                    const recovery = route === 'reserve' && field(error.error, 'recovery_available') === true;
                    return throwError(() => new BrowserCookieLedgerError('capacity', recovery, error.headers.get('X-Request-ID') ?? undefined));
                }
                return throwError(() => error);
            }),
        );
    }

    private storageKey(endpoint: string): string {
        return `zwei.auth.v3.bootstrap:${new URL(endpoint).origin}`;
    }

    private recoveredScopeKey(key: string): string { return `${key}:recovered`; }

    private readRecoveredScope(key: string): string | null {
        let value: string | null;
        try { value = localStorage.getItem(this.recoveredScopeKey(key)); }
        catch { throw new BrowserCookieLedgerError('storage-unavailable'); }
        if (value !== null && !isBrowserUuid(value)) throw new BrowserCookieLedgerError('storage-unavailable');
        return value;
    }

    private writeRecoveredScope(key: string, value: string | null): void {
        try {
            if (value === null) localStorage.removeItem(this.recoveredScopeKey(key));
            else localStorage.setItem(this.recoveredScopeKey(key), value);
        } catch { throw new BrowserCookieLedgerError('storage-unavailable'); }
        if (this.readRecoveredScope(key) !== value) throw new BrowserCookieLedgerError('scope-changed');
    }

    private readAttempt(key: string): string | null {
        let value: string | null;
        try { value = localStorage.getItem(key); }
        catch { throw new BrowserCookieLedgerError('storage-unavailable'); }
        if (value !== null && !isBootstrapId(value)) throw new BrowserCookieLedgerError('storage-unavailable');
        return value;
    }

    private writeAttempt(key: string, value: string | null): void {
        try {
            if (value === null) localStorage.removeItem(key);
            else localStorage.setItem(key, value);
        } catch { throw new BrowserCookieLedgerError('storage-unavailable'); }
        if (this.readAttempt(key) !== value) throw new BrowserCookieLedgerError('scope-changed');
    }

    private assertCurrent(key: string, attempt: string): void {
        if (this.readAttempt(key) !== attempt) throw new BrowserCookieLedgerError('scope-changed');
    }
}
