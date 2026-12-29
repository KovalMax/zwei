import {ErrorHandler, inject, Injectable} from '@angular/core';
import {ClientDiagnosticsService} from './client-diagnostics.service';

@Injectable()
export class DiagnosticErrorHandler extends ErrorHandler {
    private readonly diagnostics = inject(ClientDiagnosticsService);

    public override handleError(error: unknown): void {
        this.diagnostics.reportRuntimeFailure(error);
        super.handleError(error);
    }
}
