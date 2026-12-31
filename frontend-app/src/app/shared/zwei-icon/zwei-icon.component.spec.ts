import {ComponentFixture, TestBed} from '@angular/core/testing';
import {ZweiIconComponent} from './zwei-icon.component';

describe('ZweiIconComponent', () => {
    let fixture: ComponentFixture<ZweiIconComponent>;

    beforeEach(() => {
        TestBed.configureTestingModule({declarations: [ZweiIconComponent]});
        fixture = TestBed.createComponent(ZweiIconComponent);
    });

    it('renders the named inline SVG as decorative content', () => {
        fixture.componentRef.setInput('name', 'send');
        fixture.detectChanges();

        const svg = fixture.nativeElement.querySelector('svg') as SVGElement;
        expect(svg.getAttribute('aria-hidden')).toBe('true');
        expect(svg.getAttribute('viewBox')).toBe('0 0 24 24');
        const path = svg.querySelector('path');
        expect(path?.getAttribute('fill')).toBe('none');
        expect(path?.getAttribute('stroke')).toBe('currentColor');
        expect(path?.getAttribute('stroke-width')).toBe('1.5');
        expect(path?.getAttribute('stroke-linecap')).toBe('round');
        expect(svg.querySelector('path')?.getAttribute('d')).toContain('M3 3l18 9');
    });

    it('renders the compact read-state icon', () => {
        fixture.componentRef.setInput('name', 'done_all');
        fixture.detectChanges();

        expect(fixture.nativeElement.querySelector('path')?.getAttribute('d')).toContain('M2 12l5 5L17 7M11 15l2 2L22 7');
    });

    it('renders the admin action icons', () => {
        fixture.componentRef.setInput('name', 'check');
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('path')?.getAttribute('d')).toContain('M4 12l5 5L20 6');

        fixture.componentRef.setInput('name', 'block');
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('path')?.getAttribute('d')).toContain('M6 6l12 12');
    });

    it('renders the inline archive and restore action paths', () => {
        fixture.componentRef.setInput('name', 'archive');
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('path')?.getAttribute('d')).toContain('M2 4h20v4H2zM4 8v12h16V8');

        fixture.componentRef.setInput('name', 'unarchive');
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('path')?.getAttribute('d')).toContain('M2 4h20v4H2zM4 8v12h16V8');
        expect(fixture.nativeElement.querySelector('path')?.getAttribute('d')).toContain('M12 17v-6');
    });
});
