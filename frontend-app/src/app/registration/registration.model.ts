import {getDeviceID} from '../login/login';
import {Token} from '../auth/token';
import type {ContinuedBrowserSession} from '../auth/browser-session.model';

export interface RegistrationForm {
    email: string;
    password: string;
    confirmPassword: string;
    firstName: string;
    lastName: string;
    nickName: string;
}

export interface Registration {
    email: string;
    password?: string;
    display_name: string;
    device_id: string;
    device_name?: string;
    invitation_code?: string;
}

export interface PendingRegistrationResponse {
    status: 'pending';
}

/** Local result: AuthService has already committed the independent session. */
export interface AcceptedRegistrationResponse { status: 'session-accepted'; }

export type RegistrationResponse = Token | ContinuedBrowserSession | PendingRegistrationResponse | AcceptedRegistrationResponse;

export type IndependentInvitationRequest = Registration & {password: string; invitation_code: string; mode: 'independent'};

export class RegistrationModel implements Registration {
    constructor(
        public email: string,
        public password: string | undefined,
        public display_name: string,
        public device_id: string,
        public invitation_code?: string,
    ) {
    }

    static createFrom(values: RegistrationForm, invitationCode?: string): Registration {
        if (!('email' in values)) {
            throw new Error('email key not found');
        }
        if (!('firstName' in values)) {
            throw new Error('firstName key not found');
        }
        if (!('lastName' in values)) {
            throw new Error('lastName key not found');
        }
        if (!('nickName' in values)) {
            throw new Error('nickName key not found');
        }
        if (!('password' in values)) {
            throw new Error('password key not found');
        }

        return new RegistrationModel(
            values.email,
            invitationCode ? values.password : undefined,
            values.nickName,
            getDeviceID(),
            invitationCode,
        );
    }
}
