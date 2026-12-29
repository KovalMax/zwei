import {enableProdMode} from '@angular/core';
import {platformBrowser} from '@angular/platform-browser';

import {AppModule} from './app/app.module';
import {environment} from './environments/environment';
import {ClientDiagnosticsService} from './app/shared/client-diagnostics.service';

if (environment.production) {
    enableProdMode();
}

const diagnostics = new ClientDiagnosticsService();
diagnostics.observeBrowserErrors();

platformBrowser([{provide: ClientDiagnosticsService, useValue: diagnostics}])
    .bootstrapModule(AppModule)
    .catch(err => {
        diagnostics.beginAttempt()('runtime', 'bootstrap_failed');
        console.error(err);
    });
