import {Component} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {fakeAsync, tick} from '../../testing/vitest-timers';
import {MessageActionsDirective} from './message-actions.directive';
import {Message} from './message.model';

@Component({
    imports: [MessageActionsDirective],
    template: `
        <article [zweiMessageActions]="row" #actions="messageActions" (swipeReply)="replies = replies + 1">
            <p>Body</p><a href="/">Link</a><button type="button">Copy</button><span class="message-code">Code</span>
            @if (actions.opened()) { <aside>Actions</aside> }
        </article>`,
})
class GestureHost {
    replies = 0;
    row: Message = {id: 'one', conversationId: 'chat', senderId: 'user', clientMessageId: 'client', sequence: 1,
        createdAt: new Date().toISOString(), body: 'Body'};
}

function touch(target: Element, type: string, x: number, y = 100): void {
    const point = {identifier: 1, clientX: x, clientY: y};
    const event = new Event(type, {bubbles: true, cancelable: true});
    Object.defineProperties(event, {
        touches: {value: type === 'touchend' ? [] : [point]},
        changedTouches: {value: [point]},
    });
    expect(target.dispatchEvent(event)).toBe(true);
}

describe('message gestures', () => {
    it('never claims links, code, buttons, edge swipes, cancelled, reversed, or multi-touch gestures', () => {
        const fixture = TestBed.createComponent(GestureHost);
        fixture.detectChanges();
        const host: HTMLElement = fixture.nativeElement;
        for (const element of host.querySelectorAll('a, button, .message-code')) {
            expect(element.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true}))).toBe(true);
            touch(element, 'touchstart', 100);
            touch(element, 'touchend', 200);
        }
        const body = host.querySelector('p');
        if (!body) throw new Error('Missing message body');
        touch(body, 'touchstart', 72);
        touch(body, 'touchend', 200);
        for (const cancel of [
            () => touch(document.body, 'touchstart', 250),
            () => touch(body, 'touchcancel', 110),
            () => touch(body, 'touchmove', 70),
            () => touch(body, 'touchmove', 110, 150),
            () => body.dispatchEvent(new Event('scroll')),
        ]) {
            touch(body, 'touchstart', 100);
            cancel();
            touch(body, 'touchend', 200);
        }
        expect(fixture.componentInstance.replies).toBe(0);
        touch(body, 'touchstart', 100);
        touch(body, 'touchend', 200);
        expect(fixture.componentInstance.replies).toBe(1);
    });

    it('cancels a hold after moving, outside release, expiry or teardown', fakeAsync(async () => {
        const fixture = TestBed.createComponent(GestureHost);
        fixture.componentInstance.row.expiresAt = new Date(Date.now() + 2000).toISOString();
        fixture.detectChanges();
        const host: HTMLElement = fixture.nativeElement;
        const article = host.querySelector('article');
        if (!article) throw new Error('Missing message');
        touch(article, 'touchstart', 110);
        touch(article, 'touchmove', 132);
        await tick(650);
        fixture.detectChanges();
        expect(host.querySelector('aside')).toBeNull();
        touch(article, 'touchstart', 110);
        touch(document.body, 'touchend', 110);
        await tick(650);
        fixture.detectChanges();
        expect(host.querySelector('aside')).toBeNull();
        touch(article, 'touchstart', 110);
        await tick(610);
        fixture.detectChanges();
        expect(host.querySelector('aside')).not.toBeNull();
        await tick(100);
        fixture.detectChanges();
        expect(host.querySelector('aside')).toBeNull();
        fixture.destroy();
    }));
});
