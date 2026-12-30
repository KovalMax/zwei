import {ClientDiagnosticsService} from '../shared/client-diagnostics.service';
import {MediaDiagnostics} from './media-diagnostics';

describe('MediaDiagnostics', () => {
    it('reports a continuous stall once, correlates recovery and cancels abandoned calls', () => {
        vi.useFakeTimers();
        const diagnostics = new ClientDiagnosticsService();
        const report = vi.fn();
        vi.spyOn(diagnostics, 'beginAttempt').mockReturnValue(report);
        const media = new MediaDiagnostics('group_call');
        try {
            media.update(diagnostics, 'joining', true);
            vi.advanceTimersByTime(15_000);
            media.update(diagnostics, 'active', true, 'support');
            vi.advanceTimersByTime(5000);
            expect(report).toHaveBeenCalledWith('group_call', 'media_stalled', 0, undefined, 'support');
            media.update(diagnostics, 'active', false, 'support');
            expect(report).toHaveBeenCalledWith('group_call', 'recovered', 0, undefined, 'support');
            media.update(diagnostics, 'joining', true);
            media.clear();
            vi.advanceTimersByTime(25_000);
            expect(report).toHaveBeenCalledTimes(2);
        } finally {
            media.clear();
            vi.useRealTimers();
        }
    });
});
