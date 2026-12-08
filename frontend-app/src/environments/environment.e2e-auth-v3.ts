export const environment = {
    production: false,
    serviceWorkerEnabled: true,
    serviceWorkerWorker: 'ngsw-worker-e2e.js',
    serviceWorkerRegistrationStrategy: 'registerImmediately',
};

export const backends = {
    auth: 'https://auth.localhost',
    admin: 'https://kyc.localhost',
    chat: 'https://api.chat.localhost',
    websocket: 'wss://ws.chat.localhost/ws/v4',
    login: 'https://auth.localhost/api/auth/login',
    registration: 'https://auth.localhost/api/auth/register',
    websocketTicket: 'https://auth.localhost/api/auth/ws-ticket',
    refresh: 'https://auth.localhost/api/auth/refresh',
    logout: 'https://auth.localhost/api/auth/logout',
    activation: 'https://auth.localhost/api/auth/activate',
    adminEndpoints: {
        login: 'https://kyc.localhost/api/auth/login',
        refresh: 'https://kyc.localhost/api/auth/refresh',
        logout: 'https://kyc.localhost/api/auth/logout',
    },
};
