import {ChangeDetectionStrategy, Component, computed, input} from '@angular/core';

const OUTLINES = {
    resume_call: 'M6 4H4Q2 4 3 8q3 10 13 13 5 1 5-1v-3l-5-2-2 2q-4-2-6-6l2-2-2-5zM14 4h6v6m0-6-7 7',
    info: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 11v5m0-9v.25',
    success: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6',
    warning: 'M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3zM12 9v5m0 3v.25',
    error: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v6m0 3v.25',
    reply: 'M10 5 3 12l7 7v-4q8-1 11 5 0-11-11-11z',
    type: 'M4 7V4h16v3M12 4v16M8 20h8',
    smile: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M8 14q4 5 8 0M9 9h.01M15 9h.01',
    at: 'M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-5 8.66',
    pencil: 'M3 21l1-5L17 3a2.83 2.83 0 0 1 4 4L8 20zM15 5l4 4',
    compose: 'M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7M9 15l1-4L19 2a2.12 2.12 0 0 1 3 3l-9 9z',
    send_outline: 'M3 3l18 9-18 9 3-9zM6 12h15',
    chat_outline: 'M3 16V5q0-2 2-2h9q2 0 2 2v6q0 2-2 2H7zM10 16v1q0 2 2 2h5l4 3V10q0-2-2-2',
    phone_outline: 'M7 3H4Q2 3 3 7q3 11 14 14 4 1 4-1v-3q0-1-2-2l-3-1-2 2q-4-2-6-6l2-2-1-3Q8 3 7 3z',
    people_outline: 'M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 21v-2q0-4 5-4h4q5 0 5 4v2M17 4q6 4 0 8M19 15q3 1 3 4v2',
    person_outline: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M5 21v-2q0-4 5-4h4q5 0 5 4v2',
    person_add_outline: 'M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 21v-2q0-4 5-4h4q5 0 5 4v2M20 6v8M17 10h6',
    video_outline: 'M4 5h10q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2zM16 10l6-4v12l-6-4',
    archive_outline: 'M2 4h20v4H2zM4 8v12h16V8M10 12h4',
    moon_outline: 'M20 15A9 9 0 0 1 9 4a9 9 0 1 0 11 11z',
    more: 'M5 12h.2M12 12h.2M19 12h.2',
    close: 'M6 6l12 12M18 6 6 18',
    status: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
    sliders: 'M3 7h5m0-3v6m4-3h9M3 17h10m3-3v6m0-3h5',
    arrow_back: 'M20 12H4m7-7-7 7 7 7',
    arrow_forward: 'M4 12h16m-7-7 7 7-7 7',
    pin: 'M6 3h12M8 3v8l-3 4v1h14v-1l-3-4V3M12 16v6',
    star: 'M12 2l3 6.5 7 1-5 5 1 7-6-3.5-6 3.5 1-7-5-5 7-1z',
    badge: 'M3 6h18v14H3zM9 3h6M10 11a2 2 0 1 1-4 0 2 2 0 1 1 4 0M5 17q3-5 6 0M14 11h4m-4 4h3',
    audio_track: 'M9 17V6l12-3v12M9 17a3 3 0 1 1-6 0 3 3 0 1 1 6 0M21 15a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
    block: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M6 6l12 12',
    call_end: 'M2 14q10-11 20 0l-3 4-4-3v-3H9v3l-4 3z',
    check: 'M4 12l5 5L20 6',
    clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l4 2',
    content_copy: 'M8 8h13v13H8zM4 16H3V3h13v1',
    cloud_off: 'M3 3l18 18M6 9a5 5 0 0 0 1 10h8M10 5q7-2 8 6 5 0 3 6',
    done_all: 'M2 12l5 5L17 7M11 15l2 2L22 7',
    expand_more: 'M6 9l6 6 6-6',
    fullscreen: 'M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6',
    fullscreen_exit: 'M9 3v6H3m12-6v6h6M3 15h6v6m12-6h-6v6',
    hourglass_top: 'M5 3h14M5 21h14M7 3v5l10 8v5M17 3v5L7 16v5',
    light_mode: 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
    lock: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3',
    lock_confirm: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M9 15l2 2 4-4',
    logout: 'M10 3H4v18h6M9 12h12m-5-5 5 5-5 5',
    mail: 'M3 5h18v14H3zM3 6l9 7 9-7',
    mark_chat_unread: 'M13 4H3v17l5-4h13v-6M21 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
    person_remove: 'M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 21v-2q0-4 5-4h4q5 0 5 4v2M16 10h6',
    search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
    screen_share: 'M2 4h20v13H2zM8 21h8M12 14V7m-3 3 3-3 3 3',
    videocam_off: 'M2 2l20 20M5 5H2v14h15M10 5h6v5l6-4v12l-3-2',
    stop_screen_share: 'M2 4h20v13H2zM8 21h8M8 10h8',
    swap_horiz: 'M3 8h17l-4-4M21 16H4l4 4',
    sync: 'M20 10a8 8 0 0 0-14-3L4 9m0-5v5h5M4 14a8 8 0 0 0 14 3l2-2m0 5v-5h-5',
    unarchive: 'M2 4h20v4H2zM4 8v12h16V8M12 17v-6m-3 3 3-3 3 3',
};
const ICON_PATHS = {
    ...OUTLINES,
    archive: OUTLINES.archive_outline, star_outline: OUTLINES.star, call: OUTLINES.phone_outline,
    dark_mode: OUTLINES.moon_outline, edit: OUTLINES.pencil, forum: OUTLINES.chat_outline,
    group: OUTLINES.people_outline, person: OUTLINES.person_outline, send: OUTLINES.send_outline,
    videocam: OUTLINES.video_outline,
};
export type ZweiIconName = keyof typeof ICON_PATHS;

@Component({
    selector: 'zwei-icon',
    standalone: false,
    template: `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path [attr.d]="path()" fill="none" stroke="currentColor"
            stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5"/>
    </svg>`,
    styles: [':host { display: inline-flex; width: 24px; height: 24px; flex: 0 0 24px; align-items: center; justify-content: center; line-height: 1; } svg { width: 100%; height: 100%; fill: currentColor; }'],
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: {'aria-hidden': 'true', class: 'mat-icon'},
})
export class ZweiIconComponent {
    readonly name = input.required<ZweiIconName>();
    protected readonly path = computed(() => ICON_PATHS[this.name()]);
}
