import {field, isBrowserUuid, isV3ProofName} from './browser-cookie-ledger.mapper';
import {BrowserCookieLedgerError} from './browser-cookie-ledger.model';
import type {Token} from './token';

export interface BrowserV3Binding {
    readonly scopeId: string;
    readonly browserId: string;
    readonly generation: string;
    readonly subject: string;
    readonly cookieName: string;
}

export interface BrowserV3Session {
    readonly binding: BrowserV3Binding;
    /** Memory only. Expiry is the wire duration in seconds. */
    readonly token: Token;
}

interface Device {
    readonly deviceId: string;
    readonly deviceName?: string;
}

export interface BrowserV3Login extends Device {
    readonly email: string;
    readonly password: string;
}

export interface BrowserV3Invitation extends BrowserV3Login {
    readonly displayName: string;
    readonly invitationCode: string;
}

export interface BrowserV3PendingRegistration extends Device {
    readonly email: string;
    readonly displayName: string;
}

export interface BrowserV3Setup extends Device {
    readonly setupToken: string;
    readonly password: string;
}

export interface BrowserV3OtpRequest {
    readonly email: string;
    readonly deviceId: string;
}

export interface BrowserV3OtpChallenge {
    readonly scopeId: string;
    readonly challengeId: string;
    readonly deviceId: string;
}

export interface BrowserV3OtpVerification extends BrowserV3OtpChallenge, Device {
    readonly code: string;
}

export interface BrowserV3RotationSource {
    readonly cookieName: string;
    readonly subject: string | null;
}

export interface BrowserV3RequestSelectors {
    readonly requestId: string;
    readonly browserId: string;
    readonly generation: string;
}

export function selectorsFields(selectors: BrowserV3RequestSelectors): Record<string, string> {
    return {request_id: selectors.requestId, browser_id: selectors.browserId, generation: selectors.generation};
}

export function loginFields(login: BrowserV3Login): Record<string, string> {
    return {...passwordDeviceFields(login), email: requestField(login.email, 180)};
}

export function invitationFields(invitation: BrowserV3Invitation): Record<string, string> {
    return {
        ...loginFields(invitation),
        display_name: requestField(invitation.displayName, 128),
        invitation_code: requestField(invitation.invitationCode, 128),
    };
}

export function pendingRegistrationFields(registration: BrowserV3PendingRegistration): Record<string, string> {
    return {...deviceFields(registration), email: requestField(registration.email, 180), display_name: requestField(registration.displayName, 128)};
}

export function setupFields(setup: BrowserV3Setup): Record<string, string> {
    return {...passwordDeviceFields(setup), token: requestField(setup.setupToken, 128)};
}

export function otpFields(otp: BrowserV3OtpVerification): Record<string, string> {
    return {...deviceFields(otp), ...otpRecoveryFields(otp), code: requestField(otp.code, 128)};
}

export function otpRecoveryFields(otp: BrowserV3OtpChallenge): Record<string, string> {
    if (!isChallengeId(otp.challengeId) || !isBrowserUuid(otp.scopeId)) throw new BrowserCookieLedgerError('invalid-request');
    return {challenge_id: otp.challengeId, device_id: requestField(otp.deviceId, 128)};
}

export function otpRequestFields(otp: BrowserV3OtpRequest): Record<string, string> {
    return {email: requestField(otp.email, 180), device_id: requestField(otp.deviceId, 128)};
}

export function mapBrowserV3OtpChallenge(body: unknown, scopeId: string, deviceId: string): BrowserV3OtpChallenge {
    const challengeId = field(body, 'challenge_id');
    if (!isChallengeId(challengeId)) throw new BrowserCookieLedgerError('invalid-response');
    return {scopeId, challengeId, deviceId};
}

export function isChallengeId(value: unknown): value is string {
    // Raw URL-safe base64 for 32 bytes, including zero unused bits.
    return typeof value === 'string' && value.length === 43 && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value) && !/^A+$/.test(value);
}

export function readV3Binding(value: unknown): BrowserV3Binding {
    const scopeId = field(value, 'scopeId'), browserId = field(value, 'browserId'), generation = field(value, 'generation');
    const subject = field(value, 'subject'), cookieName = field(value, 'cookieName');
    if (!isBrowserUuid(scopeId) || !isBrowserUuid(browserId) || !isBrowserUuid(generation) ||
        !isBrowserUuid(subject) || !isV3ProofName(cookieName)) throw new BrowserCookieLedgerError('storage-unavailable');
    return {scopeId, browserId, generation, subject, cookieName};
}

export function sameV3Binding(a: BrowserV3Binding | null, b: BrowserV3Binding): boolean {
    return sameV3Session(a, b) && a.cookieName === b.cookieName;
}

export function sameV3Session(a: BrowserV3Binding | null, b: BrowserV3Binding): a is BrowserV3Binding {
    return a !== null && a.scopeId === b.scopeId && a.browserId === b.browserId && a.generation === b.generation &&
        a.subject === b.subject;
}

export function mapBrowserV3Session(
    body: unknown, scopeId: string, request: BrowserV3RequestSelectors, prior?: BrowserV3RotationSource,
): BrowserV3Session {
    const browserId = field(body, 'browser_id'), generation = field(body, 'generation'), cookieName = field(body, 'cookie_name');
    const accessToken = field(body, 'access_token'), tokenType = field(body, 'token_type'), expiresIn = field(body, 'expires_in');
    if (browserId !== request.browserId || generation !== request.generation || !isV3ProofName(cookieName) ||
        typeof accessToken !== 'string' || tokenType !== 'Bearer' || typeof expiresIn !== 'number' ||
        !Number.isSafeInteger(expiresIn) || expiresIn <= 0 ||
        (prior && cookieName === prior.cookieName)) throw new BrowserCookieLedgerError('invalid-response');

    const claims = accessClaims(accessToken);
    const subject = field(claims, 'sub');
    // This is a consistency check, not JWT verification. Authorization stays server-side.
    if (!isBrowserUuid(subject) || field(claims, 'browser_epoch') !== 3 || field(claims, 'browser_id') !== browserId ||
        field(claims, 'browser_generation') !== generation || (prior?.subject != null && prior.subject !== subject)) {
        throw new BrowserCookieLedgerError('invalid-response');
    }
    return {binding: {scopeId, browserId, generation, subject, cookieName}, token: {access_token: accessToken, token_type: tokenType, expires_in: expiresIn}};
}

function accessClaims(token: string): unknown {
    const parts = token.split('.');
    try {
        if (parts.length === 3 && parts.every(part => part.length > 0)) {
            return JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
        }
    } catch { /* Invalid claims fail closed below. */ }
    throw new BrowserCookieLedgerError('invalid-response');
}

function passwordDeviceFields(value: Device & {password: string}): Record<string, string> {
    return {...deviceFields(value), password: requestField(value.password, 72)};
}

function deviceFields(value: Device): Record<string, string> {
    const fields = {device_id: requestField(value.deviceId, 128)};
    return value.deviceName === undefined || value.deviceName === '' ? fields : {...fields, device_name: requestField(value.deviceName, 128)};
}

function requestField(value: string, limit: number): string {
    if (typeof value !== 'string' || !value || new TextEncoder().encode(value).length > limit) {
        throw new BrowserCookieLedgerError('invalid-request');
    }
    return value;
}
