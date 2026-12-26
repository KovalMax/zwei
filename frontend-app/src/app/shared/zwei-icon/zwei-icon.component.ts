import {ChangeDetectionStrategy, Component, computed, input} from '@angular/core';

export type ZweiIconName =
    | 'sliders'
    | 'type'
    | 'smile'
    | 'at'
    | 'pencil'
    | 'compose'
    | 'send_outline'
    | 'chat_outline'
    | 'phone_outline'
    | 'people_outline'
    | 'person_outline'
    | 'person_add_outline'
    | 'video_outline'
    | 'archive_outline'
    | 'moon_outline'
    | 'arrow_back'
    | 'arrow_forward'
    | 'archive'
    | 'pin'
    | 'star'
    | 'star_outline'
    | 'badge'
    | 'audio_track'
    | 'block'
    | 'call'
    | 'call_end'
    | 'check'
    | 'clock'
    | 'content_copy'
    | 'cloud_off'
    | 'dark_mode'
    | 'done_all'
    | 'edit'
    | 'expand_more'
    | 'forum'
    | 'fullscreen'
    | 'fullscreen_exit'
    | 'group'
    | 'hourglass_top'
    | 'light_mode'
    | 'lock'
    | 'lock_confirm'
    | 'logout'
    | 'mail'
    | 'mark_chat_unread'
    | 'person'
    | 'person_remove'
    | 'search'
    | 'send'
    | 'screen_share'
    | 'videocam'
    | 'videocam_off'
    | 'stop_screen_share'
    | 'swap_horiz'
    | 'sync'
    | 'unarchive';

const ICON_PATHS: Record<ZweiIconName, string> = {
    sliders: 'M3 6h4V4h2v2h12v2H9v2H7V8H3zm0 10h12v-2h2v2h4v2h-4v2h-2v-2H3z',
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
    arrow_back: 'M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z',
    arrow_forward: 'm12 4-1.41 1.41L16.17 11H4v2h12.17l-5.58 5.59L12 20l8-8-8-8z',
    pin: 'M6 3h12v2h-2v7l3 3v2h-6v4l-1 2-1-2v-4H5v-2l3-3V5H6z',
    star: 'M12 2l3 6.5 7 .9-5.2 5 1.4 7-6.2-3.5-6.2 3.5 1.4-7-5.2-5 7-.9z',
    star_outline: 'M12 2l3 6.5 7 .9-5.2 5 1.4 7-6.2-3.5-6.2 3.5 1.4-7-5.2-5 7-.9zM12 7l-1.6 3.4-3.9.5 2.9 2.8-.8 4 3.4-2 3.4 2-.8-4 2.9-2.8-3.9-.5z',
    archive: 'M20.54 5.23 19.5 4H4.5L3.46 5.23 2 7v2h20V7l-1.46-1.77zM4 11v9h16v-9H4zm6 2h4v2h-4v-2z',
    badge: 'M20 5h-3.17L15 3H9L7.17 5H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm-8 2c1.1 0 2 .9 2 2s-.9 2-2 2-2-.9-2-2 .9-2 2-2zm4 10H8v-1c0-1.33 2.67-2 4-2s4 .67 4 2v1z',
    audio_track: 'M3 10v4h3l4 4V6l-4 4H3zm13.5 2a4.5 4.5 0 0 0-2.5-4.03v8.05a4.5 4.5 0 0 0 2.5-4.02zM14 3.23v2.06a7 7 0 0 1 0 13.42v2.06a9 9 0 0 0 0-17.54z',
    block: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm5.66 14.24L7.76 6.34A7.96 7.96 0 0 1 17.66 16.24zM6.34 7.76l9.9 9.9A7.96 7.96 0 0 1 6.34 7.76z',
    call: 'M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2c.27-.27.67-.36 1.02-.24 1.12.37 2.32.57 3.57.57.55 0 1 .45 1 1V20c0 .55-.45 1-1 1C10.61 21 3 13.39 3 4c0-.55.45-1 1-1h3.5c.55 0 1 .45 1 1 0 1.25.2 2.45.57 3.57.11.35.03.74-.25 1.02l-2.2 2.2z',
    call_end: 'M12 9c-2.4 0-4.7.4-6.8 1.2v3.1c0 .4-.2.8-.6 1l-3.2 2a1 1 0 0 1-1.4-.4L0 12.6c-.2-.4-.1-.9.3-1.2C3.5 8.9 7.6 7.5 12 7.5s8.5 1.4 11.7 3.9c.4.3.5.8.3 1.2l-1.9 3.3a1 1 0 0 1-1.4.4l-3.2-2c-.4-.2-.6-.6-.6-1v-3.1C14.8 9.4 13.4 9 12 9z',
    check: 'M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z',
    clock: 'M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20zm0 2a8 8 0 1 1 0 16 8 8 0 1 1 0-16zm-1 2v7l5 3 1-1.7-4-2.4V6z',
    content_copy: 'M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z',
    cloud_off: 'm21.9 20.49-3.58-3.58c.68-.58 1.17-1.37 1.35-2.29C21.07 14.22 22 13.03 22 11.5c0-1.69-1.14-3.14-2.77-3.57C18.73 5.08 16.14 3 13 3c-1.36 0-2.6.4-3.66 1.07L2.39 1.12 1.12 2.39 20.63 21.9l1.27-1.41zM3.27 5.15l1.55 1.55C3.74 7.33 3 8.58 3 10c0 1.86 1.28 3.41 3 3.86V14c0 2.21 1.79 4 4 4h4.14l-2-2H10c-1.1 0-2-.9-2-2v-2H7c-1.1 0-2-.9-2-2 0-.86.54-1.59 1.31-1.88L3.27 5.15z',
    dark_mode: 'M9.37 5.51A7.5 7.5 0 0 0 18.49 14.63 7.5 7.5 0 1 1 9.37 5.51z',
    done_all: 'M18 7l-1.41-1.41L10 12.17 7.41 9.59 6 11l4 4 8-8zm-5.5 8.5-1.41-1.41-1.42 1.41L12.5 17.32 22 7.82 20.59 6.41l-8.09 8.09z',
    edit: 'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z',
    expand_more: 'M16.59 8.59 12 13.17 7.41 8.59 6 10l6 6 6-6z',
    forum: 'M20 2H4c-1.1 0-1.99.9-1.99 2L2 22l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zM6 11H4V9h2v2zm4 0H8V9h2v2zm4 0h-2V9h2v2zm4 0h-2V9h2v2z',
    fullscreen: 'M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z',
    fullscreen_exit: 'M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z',
    group: 'M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5s-3 1.34-3 3 1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5C15 14.17 10.33 13 8 13zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z',
    hourglass_top: 'M6 2v6h.01L6 8.01 10 12l-4 4 .01.01H6V22h12v-5.99h-.01L14 12l4-3.99V2H6zm10 14.5V20H8v-3.5l4-4 4 4zM12 11.5l-4-4V4h8v3.5l-4 4z',
    light_mode: 'M12 4a1 1 0 0 1-1-1V1h2v2a1 1 0 0 1-1 1zm0 16a1 1 0 0 1 1 1v2h-2v-2a1 1 0 0 1 1-1zM4 12a1 1 0 0 1-1 1H1v-2h2a1 1 0 0 1 1 1zm16 0a1 1 0 0 1 1-1h2v2h-2a1 1 0 0 1-1-1zM6.34 7.76 4.93 6.34l1.41-1.41 1.42 1.41-1.42 1.42zm11.32 11.31-1.42-1.41 1.42-1.42 1.41 1.42-1.41 1.41zM17.66 7.76l-1.42-1.42 1.42-1.41 1.41 1.41-1.41 1.42zM7.76 19.07l-1.42-1.41-1.41 1.41 1.41 1.42 1.42-1.42zM12 6a6 6 0 1 1 0 12 6 6 0 0 1 0-12zm0 2a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
    lock: 'M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm-6 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm3.1-9H8.9V6c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2z',
    lock_confirm: 'M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm-6 9.5-3-3 1.41-1.41L12 14.67l3.59-3.58L17 12.5l-5 5zM15.1 8H8.9V6c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2z',
    logout: 'M10 17v-2h4V9h-4V7l-5 5 5 5zm9-14H9c-1.1 0-2 .9-2 2v4h2V5h10v14H9v-4H7v4c0 1.1.9 2 2 2h10c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2z',
    mail: 'M20 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4-8 5-8-5V6l8 5 8-5v2z',
    mark_chat_unread: 'M20 2H4c-1.1 0-1.99.9-1.99 2L2 22l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-2 14H6l-2 2V4h16v12zm-4-5c0 1.1-.9 2-2 2s-2-.9-2-2 .9-2 2-2 2 .9 2 2z',
    person: 'M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z',
    person_remove: 'M15 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h12v-2c0-2.66-1.33-4-4-4zM3 11h5v2H3z',
    search: 'M9.5 3a6.5 6.5 0 0 1 5.2 10.4L21 19.7 19.7 21l-6.3-6.3A6.5 6.5 0 1 1 9.5 3zm0 2a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9z',
    send: 'm2.01 21L23 12 2.01 3 2 10l15 2-15 2 .01 7z',
    screen_share: 'M21 3H3c-1.1 0-2 .9-2 2v12h2V5h18v12h2V5c0-1.1-.9-2-2-2zm-9 5-5 5h3v4h4v-4h3l-5-5zm-7 13h14v-2H5v2z',
    videocam: 'M17 10.5V6c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v12c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-4.5l4 4v-11z',
    videocam_off: 'm2.8 1.4 19.8 19.8-1.4 1.4L17 18.4c-.16.36-.52.6-.94.6H4c-.55 0-1-.45-1-1V6c0-.34.17-.64.43-.82L1.4 2.8zM21 6.5v11l-4-4v1.1L7.4 5H16c.55 0 1 .45 1 1v4.5z',
    stop_screen_share: 'M21 3H3c-1.1 0-2 .9-2 2v12h2V5h18v12h2V5c0-1.1-.9-2-2-2zM7 11h10v5H7v-5zm-2 8h14v2H5v-2z',
    swap_horiz: 'M16 17v-3H4v-2h12V9l5 4-5 4zM8 7v3L3 6l5-4v3h12v2H8z',
    sync: 'M12 4V1L8 5l4 4V6c3.31 0 6 2.69 6 6 0 1.01-.25 1.96-.7 2.8l1.46 1.46A7.93 7.93 0 0 0 20 12c0-4.42-3.58-8-8-8zm-6.76 3.74A7.93 7.93 0 0 0 4 12c0 4.42 3.58 8 8 8v3l4-4-4-4v3c-3.31 0-6-2.69-6-6 0-1.01.25-1.96.7-2.8L5.24 7.74z',
    unarchive: 'M20.54 5.23 19.5 4H4.5L3.46 5.23 2 7v2h20V7l-1.46-1.77zM4 11h16v9H4v-9zm7 6h2v-2h3l-4-4-4 4h3v2z',
};

@Component({
    selector: 'zwei-icon',
    standalone: false,
    template: `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path [attr.d]="path()" [attr.fill]="outline() ? 'none' : null" [attr.stroke]="outline() ? 'currentColor' : null"
            stroke-linecap="round" stroke-linejoin="round" stroke-width="1.7"/>
    </svg>`,
    styles: [':host { display: inline-flex; width: 24px; height: 24px; flex: 0 0 24px; align-items: center; justify-content: center; line-height: 1; } svg { width: 100%; height: 100%; fill: currentColor; }'],
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: {'aria-hidden': 'true', class: 'mat-icon'},
})
export class ZweiIconComponent {
    readonly name = input.required<ZweiIconName>();
    protected readonly outline = computed(() => (this.name().endsWith('_outline') && this.name() !== 'star_outline') ||
        ['type', 'smile', 'at', 'pencil', 'compose'].includes(this.name()));
    protected readonly path = computed(() => ICON_PATHS[this.name()]);
}
