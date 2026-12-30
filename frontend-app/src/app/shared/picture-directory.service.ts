import {HttpClient} from '@angular/common/http';
import {Injectable, OnDestroy, inject} from '@angular/core';
import {Observable, ReplaySubject, Subscription, catchError, of} from 'rxjs';
import {backends} from '../../environments/environment';

interface Lookup {
    id: string;
    group: boolean;
    result: ReplaySubject<boolean>;
}

// Batch the visible list into one authorization check. Download image bytes
// only for entries that have a picture. No persistent or cross-account cache.
@Injectable()
export class PictureDirectory implements OnDestroy {
    private readonly http = inject(HttpClient);
    private pending: Lookup[] = [];
    private timeout?: number;
    private readonly requests = new Subscription();
    readonly changes = new ReplaySubject<string>(1);

    lookup(id: string, group: boolean): Observable<boolean> {
        const queued = this.pending.find(item => item.id === id && item.group === group);
        if (queued) return queued.result;
        const result = new ReplaySubject<boolean>(1);
        this.pending.push({id, group, result});
        this.timeout ??= window.setTimeout(() => this.flush(), 40);
        return result;
    }

    private flush(): void {
        this.timeout = undefined;
        while (this.pending.length) {
            const batch = this.pending.splice(0, 64);
            const ids = (group: boolean) => [...new Set(batch.filter(item => item.group === group).map(item => item.id))];
            this.requests.add(this.http.post<string[]>(`${backends.chat}/api/chat/pictures`, {users: ids(false), groups: ids(true)})
                .pipe(catchError(() => of([] as string[]))).subscribe(visible => {
                    for (const item of batch) {
                        item.result.next(Array.isArray(visible) && visible.includes(item.id));
                        item.result.complete();
                    }
                }));
        }
    }

    ngOnDestroy(): void {
        window.clearTimeout(this.timeout);
        this.requests.unsubscribe();
        this.changes.complete();
    }
}
