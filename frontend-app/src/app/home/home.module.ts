import {CommonModule} from '@angular/common';
import {OverlayModule} from '@angular/cdk/overlay';
import {A11yModule} from '@angular/cdk/a11y';
import {NgModule} from '@angular/core';
import {FormsModule} from '@angular/forms';
import {RouterModule, Routes} from '@angular/router';
import {AppMaterialModule} from '../app-material.module';
import {SharedModule} from '../shared/shared.module';
import {ProfileComponent} from '../profile/profile.component';
import {WorkspaceNavigationComponent} from './workspace-navigation.component';
import {AvatarComponent} from '../shared/avatar.component';
import {CallDeviceControlsComponent} from './call-presentation/call-device-controls.component';
import {CallCameraTilesComponent} from './call-presentation/call-camera-tiles.component';
import {CallVideoDirective} from './call-presentation/call-video.directive';
import {CallIconActionsComponent} from './call-presentation/call-icon-actions.component';
import {CallParticipantsComponent} from './call-presentation/call-participants.component';
import {CallProfileComponent} from './call-presentation/call-profile.component';
import {CallTerminalNoticeComponent} from './call-presentation/call-terminal-notice.component';
import {CallSurfaceFrameComponent} from './call-presentation/call-surface-frame.component';
import {MinimizedCallBannerComponent} from './call-presentation/minimized-call-banner.component';
import {CopySupportReferenceComponent} from './call-presentation/copy-support-reference.component';
import {DirectCallSurfaceComponent} from './call-presentation/direct-call-surface.component';
import {GroupCallSurfaceComponent} from './call-presentation/group-call-surface.component';
import {GroupMemberListComponent} from './group-member-list.component';
import {GroupRemoteAudioDirective} from './group-remote-audio.directive';
import {HomeComponent} from './home.component';
import {InlineGiphyComponent} from './inline-giphy.component';
import {MessageActionsDirective} from './message-actions.directive';
import {MessageActionSheetComponent} from './message-action-sheet.component';

const routes: Routes = [{path: '', component: HomeComponent}];

@NgModule({
    declarations: [
        HomeComponent,
        InlineGiphyComponent,
        CallProfileComponent,
        CallParticipantsComponent,
        CallTerminalNoticeComponent,
        CallSurfaceFrameComponent,
        MinimizedCallBannerComponent,
        CopySupportReferenceComponent,
        CallDeviceControlsComponent,
        CallCameraTilesComponent,
        CallVideoDirective,
        CallIconActionsComponent,
        DirectCallSurfaceComponent,
        GroupCallSurfaceComponent,
        GroupRemoteAudioDirective,
        GroupMemberListComponent,
    ],
    exports: [CallSurfaceFrameComponent],
    imports: [
        CommonModule,
        MessageActionsDirective,
        MessageActionSheetComponent,
        ProfileComponent,
        WorkspaceNavigationComponent,
        AvatarComponent,
        FormsModule,
        OverlayModule,
        A11yModule,
        RouterModule.forChild(routes),
        AppMaterialModule,
        SharedModule,
    ],
})
export class HomeModule {}
