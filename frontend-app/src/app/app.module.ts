import {BrowserModule} from '@angular/platform-browser';
import {ErrorHandler, NgModule} from '@angular/core';
import {AppRoutingModule} from './app-routing.module';
import {AppComponent} from './app.component';
import {AppMaterialModule} from './app-material.module';
import {FormsModule, ReactiveFormsModule} from '@angular/forms';
import {HeaderComponent} from './navigation/header/header.component';
import {LoginComponent} from './login/login.component';
import {RegistrationComponent} from './registration/registration.component';
import {HTTP_INTERCEPTORS, HttpClientModule} from '@angular/common/http';
import {AuthService} from './auth/auth.service';
import {AuthInterceptorService} from './auth/auth-interceptor.service';
import {RegistrationService} from './registration/registration.service';
import {PendingComponent} from './pending/pending.component';
import {RootRedirectComponent} from './shared/root-redirect/root-redirect.component';
import {ServiceWorkerModule} from '@angular/service-worker';
import {environment} from '../environments/environment';
import {SharedModule} from './shared/shared.module';
import {DiagnosticInterceptor} from './shared/diagnostic-interceptor.service';
import {DiagnosticErrorHandler} from './shared/diagnostic-error-handler';

@NgModule({
    declarations: [
        AppComponent,
        HeaderComponent,
        LoginComponent,
        RegistrationComponent,
        PendingComponent,
        RootRedirectComponent,
    ],
    imports: [
        BrowserModule,
        AppRoutingModule,
        AppMaterialModule,
        FormsModule,
        ReactiveFormsModule,
        HttpClientModule,
        SharedModule,
        ServiceWorkerModule.register(environment.serviceWorkerWorker ?? 'ngsw-worker.js', {
            enabled: environment.production || environment.serviceWorkerEnabled === true,
            registrationStrategy: environment.serviceWorkerRegistrationStrategy ?? 'registerWhenStable:30000',
        }),
    ],
    providers: [
        RegistrationService,
        {provide: ErrorHandler, useClass: DiagnosticErrorHandler},
        {provide: HTTP_INTERCEPTORS, useClass: DiagnosticInterceptor, multi: true},
        {
            provide: HTTP_INTERCEPTORS,
            useClass: AuthInterceptorService,
            multi: true,
        }
    ],
    bootstrap: [AppComponent]
})
export class AppModule {
}
