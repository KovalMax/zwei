import {TestBed} from '@angular/core/testing';
import {AppModule} from '../app.module';
import {PendingComponent} from './pending.component';

describe('PendingComponent', () => {
    beforeEach(async () => {
        await TestBed.configureTestingModule({
            imports: [AppModule],
        }).compileComponents();
    });

    it('confirms registration without revealing whether the address already exists', () => {
        const fixture = TestBed.createComponent(PendingComponent);
        fixture.detectChanges();

        const page = fixture.nativeElement as HTMLElement;
        const copy = page.querySelector('.auth-intro p')?.textContent ?? '';

        expect(copy).toContain('If this email address can be used to set up a Zwei account');
        expect(copy).toContain('If you already have an account, you can sign in instead.');
        expect(copy).not.toContain('single-use password setup link');
        expect(page.querySelector('a[routerLink="/login"]')?.textContent).toContain('Sign in');
        fixture.destroy();
    });
});
