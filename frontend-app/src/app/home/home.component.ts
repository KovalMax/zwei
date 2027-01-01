import {AfterViewChecked, ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, HostListener, Inject, OnDestroy, OnInit, Optional, QueryList, ViewChild, ViewChildren} from '@angular/core';
import {MatTooltip} from '@angular/material/tooltip';
import {ActivatedRoute} from '@angular/router';
import {audioDeviceLabel} from './audio-devices';
import {ClientDiagnosticsService} from '../shared/client-diagnostics.service';
import {WorkspaceSection} from './workspace-navigation.component';
import {IdentityService} from '../shared/identity.service';
import {PictureDirectory} from '../shared/picture-directory.service';
import {ChatFilter, OrganizationService, chatSections} from './organization.service';
import {MessageReceipts} from './message-receipts.service';
import {MessageChanges} from './message-changes.service';
import {actionableMessage} from './message-actions.directive';
import {CallHistoryService, CallRecord, mergeTimeline} from './call-history.service';
import {unreadBoundary} from './timeline';
import {applyChatAppearance} from '../shared/browser-preferences';
import {BehaviorSubject, catchError, EMPTY, finalize, from, fromEvent, map, merge, mergeMap, Observable, Subject, Subscription, switchMap, takeUntil, tap, timeout, timer} from 'rxjs';
import {Conversation, GroupConversation, GroupMember, GroupRole} from './conversation.model';
import {compareConversationActivityDescending} from './conversation-activity';
import {ConversationReadState, ReadPosition} from './conversation-read-state';
import {ConversationService, GroupProjectionNotFoundError} from './conversation.service';
import {HomeGroupAccessContext, HomeGroupAccessFacade, HomeGroupAccessOutcome} from './home-group-access-facade.service';
import {Message, messageDateLabel, messageDateTimeLabel, messageTextSegments, MessageMention, updateMentionRanges} from './message.model';
import {messageLinkRanges} from './message-links';
import {FormattedSegment, FormattedSegmentKind, parseMessageFormat} from './message-format';
import {applyComposerFormat, ComposerFormat, escapeInsertedMarkup, hasUnsafeInlineLineBreak, isUnsafeFormatEdit} from './format-composer';
import {DraftEditRange} from './draft-edit';
import {UserSearchResult} from './user.model';
import {ConnectionState, DataProviderService, isValidMessageSendEvent, MessageSocketEvent} from './data-provider.service';
import {createRandomID} from '../login/login';
import {AuthService} from '../auth/auth.service';
import {Profile} from '../auth/profile.model';
import {messageSenderDisplayName, toGroupPeerReadCursor, toMessage, toMessageSendEvent} from './wire.mapper';
import {CallFacade, CallState} from './call-facade.service';
import {GroupCallFacade, GroupCallPeer, GroupCallState} from './group-call-facade.service';
import {HomeNotificationService} from './home-notification.service';
import {CallCameraTile, CallPresentationAction, CallPresentationActionID, CallPresentationControl, CallPresentationControlChange, CallPresentationDevice, CallPresentationParticipants, CallPresentationProfile} from './call-presentation.model';
import {GroupMemberAction, GroupMemberActionID, GroupMemberActionIntent} from './group-member-actions.model';
import {GroupMemberListComponent} from './group-member-list.component';
import {ZweiIconName} from '../shared/zwei-icon/zwei-icon.component';
import {DirectCallSurfaceIntent} from './call-presentation/direct-call-surface.component';
import {GroupCallSurfaceIntent} from './call-presentation/group-call-surface.component';
import {parseGiphyMedia} from './giphy-media';
import {GiphySearchPage, GiphySearchResult, GiphySearchService} from './giphy-search.service';
import {PwaService} from '../pwa/pwa.service';
import {PushClickIntent, PushClickService} from '../pwa/push-click.service';
import {GroupReadProjection} from './group-read-projection';
import {PushNavigation} from './push-navigation';
import {ReplyQuoteQueue} from './reply-quote-queue';

const GIPHY_SEARCH_COOLDOWN_MS = 750;
const REPLY_JUMP_PAGE_LIMIT = 10;
const MAX_OUTGOING_MESSAGES = 50;
const MAX_OUTGOING_IN_FLIGHT = 4;
const OUTGOING_ACK_TIMEOUT_MS = 10_000;
const READ_CONFIRMATION_TIMEOUT_MS = 10_000;
const UNREAD_REFRESH_TIMEOUT_MS = 10_000;
const UNREAD_GROUP_RECHECK_CONCURRENCY = 2;
const OUTGOING_FALLBACK_HISTORY_WAIT_MS = 10_000;
const MAX_UNANSWERED_ATTEMPTS = 4;
const TRANSIENT_SEND_REJECTIONS = new Set(['server busy; retry', 'message rate limit exceeded', 'message store unavailable', 'could not persist message']);

interface ReadSubmission {
    position: ReadPosition;
    timeout: number;
    optimistic: boolean;
}

interface UnreadRefreshTarget {
    state: ConversationReadState;
    retries: number;
    cancelPoint?: Subject<void>;
}

interface UnreadRefresh {
    subscription: Subscription;
    targets: Map<string, UnreadRefreshTarget>;
}

interface OutgoingMessage {
    delayedReport?: ReturnType<ClientDiagnosticsService['beginAttempt']>;
    readonly message: Readonly<Message>;
    readonly command: ReturnType<typeof toMessageSendEvent>;
    readonly group: boolean;
    attempt?: {requestID: string; timeout: number};
    historyWait?: {loadID: number; until: number};
    uncertain: boolean;
    retryAt: number;
    unansweredAttempts: number;
}

interface MessageDisplaySegment {
    text: string;
    mentioned: boolean;
    emoji: boolean;
    href?: string;
    format?: FormattedSegmentKind;
    fragments?: MessageDisplaySegment[];
}

export const COMPOSER_EMOJIS = [
    {label: 'Smiling face', glyph: '😊'}, {label: 'Laughing face', glyph: '😂'},
    {label: 'Heart', glyph: '❤️'}, {label: 'Thumbs up', glyph: '👍'},
    {label: 'Waving hand', glyph: '👋'}, {label: 'Party popper', glyph: '🎉'},
    {label: 'Thinking face', glyph: '🤔'}, {label: 'Crying face', glyph: '😢'},
    {label: 'Fire', glyph: '🔥'}, {label: 'Clapping hands', glyph: '👏'}, {label: 'Folded hands', glyph: '🙏'}, {label: 'Sparkles', glyph: '✨'},
    {label: 'Green heart', glyph: '💚'}, {label: 'Heart eyes', glyph: '😍'}, {label: 'Kissing face', glyph: '😘'}, {label: 'Winking face', glyph: '😉'},
    {label: 'Confetti ball', glyph: '🎊'}, {label: 'Rocket', glyph: '🚀'}, {label: 'Star', glyph: '⭐'}, {label: 'Hundred points', glyph: '💯'},
    {label: 'Raised hands', glyph: '🙌'}, {label: 'Thinking', glyph: '🧐'}, {label: 'Grinning face', glyph: '😁'}, {label: 'Rolling on floor laughing', glyph: '🤣'},
    {label: 'Blue heart', glyph: '💙'}, {label: 'Smiling face with hearts', glyph: '🥰'}, {label: 'High five', glyph: '🖐️'}, {label: 'Thumbs down', glyph: '👎'},
] as const;

@Component({
    standalone: false,
    changeDetection: ChangeDetectionStrategy.OnPush,
    selector: 'app-home',
    templateUrl: './home.component.html',
    styleUrls: ['./home.component.css', './call-history.css', './organization.css', './message-receipts.css'],
    providers: [DataProviderService, CallFacade, GroupCallFacade, HomeNotificationService, HomeGroupAccessFacade, CallHistoryService, IdentityService, PictureDirectory, OrganizationService, MessageReceipts, MessageChanges],
})
export class HomeComponent implements OnInit, AfterViewChecked, OnDestroy {
    public giphyEnabled = false;
    private readonly selectedConversationKey = 'zwei_selected_conversation';
    public conversations = new BehaviorSubject<Conversation[]>([]);
    public isLoading = true;
    public conversationsError = false;
    public archiveMode: 'active' | 'archived' = 'active';
    public chatFilter: ChatFilter = 'All';
    public readonly filters: ChatFilter[] = ['All', 'Unread', 'Groups'];
    protected readonly callFilters = ['All', 'Missed', 'Groups'] as const;
    protected callFilter: typeof this.callFilters[number] = 'All';

    protected callerInitials(name: string): string {
        const words = name.trim().split(/\s+/u);
        const first = Array.from(words[0])[0] ?? '';
        const last = words.length > 1 ? Array.from(words[words.length - 1])[0] : '';
        return (first + last).toUpperCase();
    }

    protected filteredCalls(rows: CallRecord[]): CallRecord[] {
        if (this.callFilter === 'All') return rows;
        return rows.filter(row => this.callFilter === 'Missed' ? row.missed : row.group);
    }
    public contactPending = false;
    public contactError = false;
    private contactRequest?: Subscription;

    public railItems(items: Conversation[]) {
        const query = this.searchQuery.trim().toLowerCase();
        const rail = this.scopedChats(items, query ? 'All' : this.chatFilter);
        if (!query) return rail;
        const rows = rail.rows.filter(item => {
            if (item.kind === 'group' && (item.accessNeedsVerification || this.groupAccess.isQuarantined(item.id) ||
                this.staleGroupIDs.has(item.id) || this.clearedGroupProjections.has(item.id))) return false;
            return this.conversationName(item).toLowerCase().includes(query);
        });
        return {rows, count: 0};
    }

    private scopedChats(items: Conversation[], filter: ChatFilter) {
        if (this.archiveMode === 'archived' || !this.organization) return {rows: items, count: 0};
        const ids = new Set(items.map(item => item.id));
        const pins = this.organization.pins();
        const extra = this.organization.missingGroups().filter(group => pins.has(group.id) && !ids.has(group.id) &&
            !this.clearedGroupProjections.has(group.id) && !this.groupAccess.isQuarantined(group.id) && !this.staleGroupIDs.has(group.id));
        return chatSections([...items, ...extra], pins, filter);
    }

    public recentContacts(items: Conversation[]): UserSearchResult[] {
        if (this.archiveMode === 'archived') return [];
        return items.filter(item => item.kind !== 'group').slice(0, 5).map(item =>
            ({id: item.otherUserId, display_name: item.otherDisplayName, email: item.otherEmail}));
    }
    public archiveActionError = '';
    public readonly archiveActionsPending = new Map<string, 'archive' | 'restore'>();
    public groupPageLoading = false;
    public groupPageError = false;
    public groupPageLoaded = false;
    public groupSnapshotLoading = false;
    public groupNextCursor: string | null = null;
    private selectedProjection?: Conversation;
    public get selectedConversation(): Conversation | undefined { return this.selectedProjection; }
    public set selectedConversation(next: Conversation | undefined) {
        const previous = this.selectedProjection;
        // Recovery, activity and authorization updates also replace the selected
        // projection without going through conversation navigation.
        if (previous?.kind === 'group' && previous.id === next?.id) {
            const before = previous.members.find(member => member.userId === this.profile?.id);
            const after = next.kind === 'group' && next.members.find(member => member.userId === this.profile?.id);
            if (!before || !after || next.kind !== 'group' || next.accessNeedsVerification ||
                previous.accessNeedsVerification || before.joinedAt !== after.joinedAt ||
                before.visibleFromSequence !== after.visibleFromSequence) {
                this.parkedDrafts.delete(previous.id);
                this.stopTyping();
                this.discardComposer();
            } else {
                this.filterDraftMentions(next);
            }
        }
        this.selectedProjection = next;
    }
    public messages: Message[] = [];
    public historyCursor?: string;
    public isHistoryLoading = false;
    public historyLoadError = false;
    public historyRateLimited = false;
    public olderHistoryError = false;
    public historyPullRefreshing = false;
    public historyPullError = false;
    public pullRefreshing = false;
    public refreshCue = false;
    public pullRefreshError = false;
    public draft = '';
    public draftFormatted = false;
    // Only inactive, authorized conversations have a parked draft. Taking it
    // out on selection prevents a successful send from reviving old text.
    private readonly parkedDrafts = new Map<string, {
        account: string; recipient: string; body: string; formatted: boolean; mentions: MessageMention[];
    }>();
    public composerGeneration = 0;
    public replyTarget?: Message;
    public replyQuotes = new Map<string, {state: 'loading' | 'available' | 'unavailable' | 'error'; message?: Message}>();
    private replyJumpID?: string;
    private readonly replyLookups = new ReplyQuoteQueue(
        () => this.selectedConversation?.id,
        (conversationID, targetID) => this.conversationService.message(conversationID, targetID),
        (targetID, target, missing) => {
            const current = target && (this.changes?.current(target) ?? target);
            if (current && !current.deletedAt) {
                this.replyQuotes.set(targetID, {state: 'available', message: current});
                if (this.replyJumpID === targetID) this.beginReplyJump(targetID);
            } else {
                this.replyQuotes.set(targetID, {state: missing || current?.deletedAt ? 'unavailable' : 'error'});
                if (missing && this.replyTarget?.id === targetID) this.replyTarget = undefined;
                if (this.replyJumpID === targetID) this.replyJumpID = undefined;
            }
            this.changeDetector.markForCheck();
        },
    );
    public emojiPickerOpen = false;
    public formatPickerOpen = false;
    public giphyPickerOpen = false;
    public giphyQuery = '';
    public giphyResults: GiphySearchResult[] = [];
    public giphyThumbnailFailures: Record<string, true> = {};
    public selectedGiphy?: GiphySearchResult;
    public giphyPreviewFailed = false;
    public giphySearchState: 'idle' | 'loading' | 'results' | 'empty' | 'error' = 'idle';
    public giphySearchError = '';
    public giphySearchRetryable = false;
    public giphyPageLoading = false;
    public giphyPageError = false;
    public giphyHasMore = false;
    private giphyNextOffset = 0;
    private giphyActiveQuery = '';
    public readonly composerEmojis = COMPOSER_EMOJIS;
    public mentionSuggestions: {userId: string; displayName: string}[] = [];
    public activeMentionIndex = 0;
    private draftSnapshot = '';
    private pendingDraftEdit?: {snapshot: string; inputType: string; range: DraftEditRange; event: InputEvent};
    private draftComposing = false;
    private draftCompositionGeneration = 0;
    private mentionQueryStart = -1;
    private mentionQueryEnd = -1;
    private readonly draftMentions: MessageMention[] = [];
    public searchQuery = '';
    public searchComposing?: 'explicit' | 'input';
    private readonly duplicateSearchNames = new Set<string>();
    public section: WorkspaceSection = 'chats';
    public profileOpened = false;

    public backdropClick(event: MouseEvent, dialog: HTMLDialogElement): boolean {
        if (event.target !== dialog) return false;
        const bounds = dialog.getBoundingClientRect();
        return event.clientX < bounds.left || event.clientX > bounds.right ||
            event.clientY < bounds.top || event.clientY > bounds.bottom;
    }

    public changeSection(section: WorkspaceSection, preservePush = false): void {
        if (section === this.section) return;
        const hidden = this.threadHidden;
        if (!preservePush) this.cancelPushNavigation();
        if (this.contactPending || this.section === 'calls' || this.section === 'people') this.navigationIntentVersion++;
        this.contactError = false;
        if (section === 'people') this.organization?.reload();
        if (section === 'calls') this.callFilter = 'All';
        this.section = section;
        if (section !== 'chats' && this.groupCall?.isOngoing && !this.groupCallMinimized) this.minimizeGroupCall(false);
        if (section === 'chats' && hidden && !preservePush) this.resumeVisibleThread();
        if (this.callHistory) this.callHistory.open(this.callHistory.recent, section === 'calls' ? 'all' : undefined);
        if (section === 'me') this.profileOpened = true;
        if (this.searchQuery || this.searchComposing) {
            this.searchComposing = undefined;
            this.searchQuery = '';
            this.searchUsers();
        }
    }
    public searchResults: UserSearchResult[] = [];
    public searchState: 'idle' | 'loading' | 'results' | 'empty' | 'error' = 'idle';
    public groupName = '';
    public groupMemberQuery = '';
    public groupMemberResults: UserSearchResult[] = [];
    public groupMemberSearchState: 'idle' | 'loading' | 'results' | 'empty' | 'error' = 'idle';
    public selectedGroupMember?: UserSearchResult;
    public groupError = '';
    public groupMembershipRefreshError = '';
    public groupMembershipRefreshErrorConversationID?: string;
    public groupLoading = false;
    public isCreatingGroup = false;
    public readonly initialMembers = new Set<string>();
    @ViewChild('confirmationDialog') private confirmationDialog?: ElementRef<HTMLDialogElement>;
    public confirmation?: {title: string; detail: string; action: string; accept: () => void; leave?: () => void};

    private ask(title: string, detail: string, action: string, accept: () => void): void {
        if (this.confirmation) return;
        this.confirmation = {title, detail, action, accept};
        this.confirmationDialog?.nativeElement.showModal();
    }

    public resolveConfirmation(accepted: boolean): void {
        const pending = this.confirmation;
        if (accepted && pending?.leave) {
            this.confirmation = {
                title: 'End this call for everyone?', detail: 'Everyone will be disconnected.',
                action: 'End for everyone', accept: pending.accept,
            };
            this.confirmationDialog?.nativeElement.querySelector<HTMLButtonElement>('[autofocus]')?.focus();
            return;
        }
        this.confirmation = undefined;
        this.confirmationDialog?.nativeElement.close();
        if (accepted) pending?.accept();
    }

    public leaveConfirmedCall(): void {
        const leave = this.confirmation?.leave;
        this.resolveConfirmation(false);
        leave?.();
    }

    @ViewChild('startSheet') private startSheet?: ElementRef<HTMLDialogElement>;

    public get availableContacts(): readonly Pick<UserSearchResult, 'id' | 'display_name'>[] {
        if (!this.organization || this.organization.failed()) return [];
        return this.organization.contacts().filter(person => person.id && person.id !== this.profile?.id);
    }

    public openStartSheet(): void {
        if (this.groupLoading || this.contactPending) return;
        this.contactError = false;
        this.organization?.reload();
        this.startSheet?.nativeElement.showModal();
    }

    public toggleInitialMember(id: string): void {
        if (this.groupLoading) return;
        if (this.initialMembers.delete(id)) return;
        if (this.initialMembers.size < 15 && this.availableContacts.some(person => person.id === id)) {
            this.initialMembers.add(id);
        }
    }
    public showGroupManager = false;
    public showGroupPresence = false;
    public socketError = false;
    public socketReady = false;
    public connectionState: ConnectionState = 'offline';
    public presenceReady = false;
    public sendStatus = '';
    public profile?: Profile;
    public callElapsedSeconds = 0;
    private callMinimized = false;
    public groupCallMinimized = false;
    private groupVideoRoom?: Pick<NonNullable<GroupCallState['room']>, 'room_id' | 'generation'>;
    public narrowStage = window.innerWidth <= 760;
    public inboxCollapsed = false;
    private stageMessages?: boolean;
    public keyboardHeight?: number;
    public keyboardTop = 0;
    private beforeTypingHeight = 0;

    public get compactStage(): boolean {
        return this.showingStageMessages && this.narrowStage && !!this.keyboardHeight;
    }

    @HostListener('focusin')
    public updateTypingViewport(): void {
        const viewport = window.visualViewport;
        const typing = document.activeElement?.matches('.call-thread textarea, .call-thread input');
        if (!this.keyboardHeight && (!this.narrowStage || !this.showingStageMessages || !typing)) {
            this.beforeTypingHeight = 0;
            return;
        }
        if (!this.beforeTypingHeight) this.beforeTypingHeight = window.innerHeight;
        // Compare both heights: some browsers shrink the layout viewport too.
        const height = viewport?.height ?? window.innerHeight;
        const obscured = Math.max(this.beforeTypingHeight, window.innerHeight) - height;
        this.keyboardHeight = obscured > 120 && (!viewport || viewport.scale === 1) ? height : undefined;
        if (!this.keyboardHeight && !typing) this.beforeTypingHeight = 0;
        this.keyboardTop = viewport?.offsetTop ?? 0;
        this.changeDetector.markForCheck();
    }

    @HostListener('window:resize')
    public updateStageWidth(): void {
        const narrow = window.innerWidth <= 760;
        if (narrow === this.narrowStage) return;
        const hidden = this.threadHidden;
        this.narrowStage = narrow;
        this.beforeTypingHeight = 0;
        this.keyboardHeight = undefined;
        this.stageMessages = undefined;
        this.inboxCollapsed = false;
        if (hidden) this.resumeVisibleThread();
    }

    public get videoStage(): boolean {
        const chat = this.selectedConversation;
        if (!chat || this.isCreatingGroup) return false;
        if (chat.kind === 'group') {
            const state = this.groupCall?.state;
            return !chat.accessNeedsVerification && !this.groupCallMinimized && state?.phase === 'active' &&
                state.room?.conversation_id === chat.id && (!!this.groupVideoRoom || this.stageMessages === true);
        }
        return this.showsDirectStage(this.call.state);
    }

    private showsDirectStage(state: CallState): boolean {
        return !this.callMinimized && state?.phase === 'active' && state.conversationID === this.selectedConversation?.id &&
            !!(state.cameraStream || state.remoteCameraStream || state.screenShareStream || state.remoteScreenStream);
    }

    public get directCameraStage(): boolean {
        const state = this.call.state;
        return this.videoStage && this.selectedConversation?.kind === 'direct' &&
            !!(state.cameraStream || state.remoteCameraStream) && !state.screenShareStream && !state.remoteScreenStream;
    }

    public get showingStageMessages(): boolean {
        return this.videoStage && this.stageAllowsMessages(this.call.state);
    }

    private stageAllowsMessages(state: CallState): boolean {
        const sharing = this.selectedConversation?.kind === 'direct' && (state?.screenShareStream || state?.remoteScreenStream);
        return this.stageMessages ?? (!sharing && !this.narrowStage);
    }

    public get hubOpen(): boolean {
        return this.section !== 'chats' && !this.isCreatingGroup &&
            !this.shouldRenderDirectCallSurface(this.call.state?.phase ?? 'idle') &&
            (!this.groupCall?.isOngoing || this.groupCallMinimized) && this.groupCall?.state?.phase !== 'requesting';
    }

    public get threadHidden(): boolean {
        return this.hubOpen || this.isCreatingGroup ||
            (!this.showingStageMessages && (this.isCallSurfaceVisible() || !!(this.groupCall?.isOngoing && !this.groupCallMinimized)));
    }

    private resumeVisibleThread(): void {
        if (!this.selectedConversation || this.threadHidden) return;
        this.markSelectedConversationRead();
        if (!this.awayFromLatest) this.scrollToLatest();
    }

    public toggleStageMessages(): void {
        this.stageMessages = !this.showingStageMessages;
        if (this.stageMessages) {
            if (!this.awayFromLatest) this.scrollToLatest();
            this.markSelectedConversationRead();
        }
    }

    private resetStage(): void {
        this.stageMessages = undefined;
        this.inboxCollapsed = false;
    }
    private groupCallNoticeConversationID?: string;
    public groupScreenQuality: '360p' | '720p' | '1080p' | '2k' = '720p';
    private typingTimeout?: number;
    private typingTargetConversationID?: string;
    private remoteTypingTimeout?: number;
    private lastTypingStartAt = 0;
    private readonly outgoingMessages = new Map<string, OutgoingMessage>();
    private outgoingWakeTimer?: number;
    private outgoingResumeAt = 0;
    private outgoingRejectionBackoff = 0;
    private historyLoadID = 0;
    private scrollCheck?: number;
    private resumeCheck?: number;
    private preserveHistoryScroll?: {conversationID: string; scrollTop: number; scrollHeight: number};
    public onlineUserIDs = new Set<string>();
    public peerStates: Record<string, 'away' | 'dnd'> = {};
    public contactOpen = false;
    public availabilityLabel(id: string): string {
        if (id === this.profile?.id) {
            const manual = this.identity?.value()?.availability;
            if (manual === 'invisible') return 'Invisible';
            if (manual === 'away') return 'Away';
            if (manual === 'dnd') return 'Do not disturb';
        }
        return this.peerStates[id] === 'away' ? 'Away' : this.peerStates[id] === 'dnd' ? 'Do not disturb' : 'Online';
    }
    private typingConversationID?: string;
    private readonly groupTypingTimeouts = new Map<string, number>();
    private pendingIncomingCallConversation?: {conversationID: string; navigationIntentVersion: number};
    private isTyping = false;
    private callStartedAt?: number;
    private callTimer?: number;
    private conversationRefreshGeneration = 0;
    private conversationSnapshot = new Subscription();
    private presenceRefreshTimer?: number;
    private lastPresenceRefreshAt?: number;
    private presenceActivity?: boolean;
    private initialConversationLoadState: 'pending' | 'ready' | 'failed' = 'pending';
    private hasEstablishedConnection = false;
    private recoveryWaitingForConversationSnapshot = false;
    public readonly groupMemberActionsFor = (member: GroupMember): readonly GroupMemberAction[] => this.groupMemberActions(member);
    private callStateSubscription?: Subscription;
    private groupCallStateSubscription?: Subscription;
    private readonly peerReadSequences = new Map<string, number>();
    private readonly groupReads = new GroupReadProjection();
    private readonly conversationReads = new Map<string, ConversationReadState>();
    private readonly readSubmissions = new Map<string, ReadSubmission>();
    private readVersion = 0;
    private readSessionEnded = false;
    private readonly unreadRefreshIDs = new Map<string, number>();
    private unreadRefreshScheduled = false;
    private unreadRefreshRequest?: UnreadRefresh;
    public showDepartedGroupStatus = false;
    public pushCallNotice = '';
    public highlightedMessageID?: string;
    private readonly pushNavigation = new PushNavigation();
    private pendingPushMessageID?: string;
    private pendingPushRecoveryRequest?: string;
    private pendingPushRecoveryCallID?: string;
    private pendingPushRecoveryConversationID?: string;
    private pendingPushGroupDiscover?: string;
    private pendingPushGroupConversationID?: string;
    private pendingPushRequestGeneration?: number;
    private pushIntentGeneration = 0;
    private pushMessageScrollTimer?: number;
    private pushMessageClearTimer?: number;
    private readonly groupAccess: HomeGroupAccessFacade;
    private readonly groupMutationSubscriptions = new Subscription();
    private readonly unreadBadgeSubscription = new Subscription();
    private readonly abortedGroupCallConversations = new Set<string>();
    private readonly clearedGroupProjections = new Set<string>();
    private readonly staleGroupIDs = new Set<string>();
    private readonly groupAccessSubscription = new Subscription();
    private readonly listRequests = new Subscription();
    private groupPageRequest?: Subscription;
    private groupMemberSearchRequest?: Subscription;
    private groupMemberSearchGeneration = 0;
    private userSearchRequest?: Subscription;
    private userSearchGeneration = 0;
    private giphySearchGeneration = 0;
    private giphySearchRequest?: Subscription;
    private giphySearchCooldownUntil = 0;
    private giphySearchCooldownTimer?: number;
    private recoveryGeneration = 0;
    private navigationIntentVersion = 0;
    private readonly socketSubscriptions = new Subscription();
    @ViewChild('messageHistory') private messageHistory?: ElementRef<HTMLElement>;
    private timelineResize?: ResizeObserver;
    @ViewChild('timelineList') private set timelineList(list: ElementRef<HTMLElement> | undefined) {
        this.timelineResize?.disconnect();
        const history = list?.nativeElement.parentElement;
        if (!history || !list) return;
        // Media decoding, call rows and keyboard resizing can all happen after
        // Angular's initial scroll. Never pull a reader away from older rows.
        const observer = new ResizeObserver(() => {
            if (observer !== this.timelineResize || !history.isConnected || !history.clientHeight ||
                this.awayFromLatest || this.threadHidden || this.preserveHistoryScroll ||
                this.pendingPushMessageID || this.highlightedMessageID || this.replyJumpID) return;
            history.scrollTop = history.scrollHeight;
        });
        this.timelineResize = observer;
        observer.observe(list.nativeElement);
        observer.observe(history);
    }
    @ViewChild('messageDraft') private messageDraft?: ElementRef<HTMLTextAreaElement>;
    @ViewChild('giphyPickerTrigger') private giphyPickerTrigger?: ElementRef<HTMLButtonElement>;
    @ViewChild('giphySearchInput') private set giphySearchInput(input: ElementRef<HTMLInputElement> | undefined) { input?.nativeElement.focus(); }
    @ViewChild('archiveModeControl') private archiveModeControl?: ElementRef<HTMLButtonElement>;
    @ViewChildren('archiveActionTooltipRef') private archiveActionTooltips?: QueryList<MatTooltip>;
    @ViewChild(GroupMemberListComponent) private groupMemberList?: GroupMemberListComponent;

    constructor(private conversationService: ConversationService, private authService: AuthService, private changeDetector: ChangeDetectorRef, private dataProvider: DataProviderService, public call: CallFacade, groupAccess: HomeGroupAccessFacade, @Optional() @Inject(HomeNotificationService) private readonly notifications?: HomeNotificationService, @Optional() @Inject(GroupCallFacade) public groupCall?: GroupCallFacade, @Optional() @Inject(PwaService) private readonly pwa?: PwaService, @Optional() private readonly giphySearch?: GiphySearchService, @Optional() @Inject(PushClickService) private readonly pushClicks?: PushClickService, @Optional() public readonly callHistory?: CallHistoryService, @Optional() public readonly identity?: IdentityService, @Optional() public readonly organization?: OrganizationService, @Optional() public readonly receipts?: MessageReceipts, @Optional() public readonly changes?: MessageChanges,
                @Optional() @Inject(ActivatedRoute) private readonly workspaceRoute?: ActivatedRoute,
                @Optional() private readonly diagnostics?: ClientDiagnosticsService) {
        this.groupAccess = groupAccess;
        this.groupAccessSubscription.add(this.groupAccess.outcomes$.subscribe(outcome => this.handleGroupAccessOutcome(outcome)));
        this.unreadBadgeSubscription.add(this.conversations.subscribe(conversations => this.pwa?.setUnreadCount(conversations.reduce((total, conversation) => total + conversation.unreadCount, 0))));
        if (this.pushClicks) {
            this.groupAccessSubscription.add(this.pushClicks.intents.subscribe(intent => this.handlePushClickIntent(intent)));
            const pending = this.pushClicks.consumePendingIntent?.();
            if (pending) this.handlePushClickIntent(pending);
        }
    }

    private cancelPushNavigation(): void {
        this.pushIntentGeneration++;
        this.replyJumpID = undefined;
        this.pendingPushMessageID = undefined;
        this.clearPendingPushCallRequests();
        this.pushNavigation.finish();
        window.clearTimeout(this.pushMessageScrollTimer);
        window.clearTimeout(this.pushMessageClearTimer);
        this.highlightedMessageID = undefined;
    }

    private handlePushClickIntent(intent: PushClickIntent): void {
        this.cancelPushNavigation();
        this.pushNavigation.start(intent, () => {
            this.pushCallNotice = 'This call notification has expired. Open Zwei to check again.';
            this.changeDetector.markForCheck();
        });
        this.applyPushIntentIfReady();
    }

    public ngOnInit(): void {
        const section = this.workspaceRoute?.snapshot.fragment;
        if (section === 'people' || section === 'calls') this.changeSection(section);
        if (this.changes) this.socketSubscriptions.add(this.changes.updates.subscribe(row => this.applyChange(row)));
        this.organization?.connect(() => this.conversations.value);
        if (this.identity) {
            let active = false;
            this.socketSubscriptions.add(merge(fromEvent(document, 'pointerdown'), fromEvent(document, 'keydown'), fromEvent(document, 'wheel'))
                .subscribe(() => active = true));
            this.socketSubscriptions.add(timer(10000, 10000).subscribe(() => {
                if (!this.socketReady || document.hidden) return;
                this.requestPresenceRefresh(active);
                active = false;
            }));
        }
        applyChatAppearance();
        this.socketSubscriptions.add(this.authService.sessionChanges?.subscribe(() => {
            this.clearSessionDrafts();
            this.clearOutgoingMessages();
            // This Home belongs to the session that opened it. A late profile response cannot reopen read ownership.
            this.readSessionEnded = true;
            this.resetConversationReads();
            this.beginConversationSnapshot();
            this.changeDetector.markForCheck();
        }));
        const viewport = window.visualViewport;
        if (viewport) {
            this.socketSubscriptions.add(merge(fromEvent(viewport, 'resize'), fromEvent(viewport, 'scroll'))
                .subscribe(() => this.updateTypingViewport()));
        }
        this.socketSubscriptions.add(fromEvent(document, 'visibilitychange').subscribe(() => {
            window.clearTimeout(this.resumeCheck);
            if (!document.hidden && this.diagnostics) {
                const report = this.diagnostics.beginAttempt();
                this.resumeCheck = window.setTimeout(() => {
                    if (document.hidden || !navigator.onLine || this.readSessionEnded) return;
                    if (!this.socketReady) report('realtime', 'resume_stalled');
                    else if (this.selectedConversation && !this.threadHidden && this.messageDraft?.nativeElement.disabled) {
                        report('chat_history', 'composer_stalled');
                    }
                }, 20_000);
            }
            if (!document.hidden) this.resumeVisibleThread();
        }));
        this.socketSubscriptions.add(this.authService.profile().subscribe({next: profile => {
            if (this.profile && this.profile.id !== profile.id) {
                this.clearSessionDrafts();
                this.resetConversationReads();
                this.beginConversationSnapshot();
            }
            this.profile = profile;
            this.receipts?.applied(this.messages, profile.id);
            this.resolveUnreadBoundary();
            this.notifications?.setUserID(profile.id);
            this.notifications?.setAlertMode(profile.alert_mode ?? 'off');
            this.changeDetector.markForCheck();
        }, error: () => { this.clearSessionDrafts(); this.profile = undefined; this.changeDetector.markForCheck(); }}));
        if (typeof this.authService.mediaPolicy === 'function') this.socketSubscriptions.add(this.authService.mediaPolicy().subscribe({next: policy => {
            this.giphyEnabled = policy.giphy_enabled === true;
            if (!this.giphyEnabled) { this.giphyPickerOpen = false; this.clearGiphyPicker(); }
            this.changeDetector.markForCheck();
        }, error: () => { this.giphyEnabled = false; this.giphyPickerOpen = false; this.clearGiphyPicker(); this.changeDetector.markForCheck(); }}));
        this.startInitialConversationLoad(2);
        this.socketSubscriptions.add(this.dataProvider.getObservable().subscribe({
            next: event => this.handleSocketEvent(event),
            error: () => { this.socketError = true; this.changeDetector.markForCheck(); },
        }));
        this.socketSubscriptions.add(this.dataProvider.connectionStateChanges.subscribe(state => {
            this.connectionState = state;
            this.socketReady = state === 'ready';
            this.recoveryWaitingForConversationSnapshot = state === 'recovering';
            if (!this.socketReady) {
                this.cancelPresenceRefresh();
                this.pauseOutgoingMessages();
                this.cancelReadSubmissions();
            }
            if (state === 'recovering') {
                this.dataProvider.beginRecovery?.();
                this.clearEphemeralRecoveryState();
                if (this.hasEstablishedConnection) this.refreshConversationsForRecovery();
                else if (this.initialConversationLoadState === 'failed') this.startInitialConversationLoad(2);
                else this.completeRecoveryAfterConversationLoad();
            }
            if (state === 'ready') {
                this.hasEstablishedConnection = true;
                this.pumpOutgoingMessages();
                if (this.selectedConversation?.kind === 'group') this.requestGroupPresenceRefresh();
                this.markSelectedConversationRead();
                this.applyPushIntentIfReady();
            }
            this.changeDetector.markForCheck();
        }));
        let previousDirectState: CallState | undefined;
        this.callStateSubscription = this.call.state$.subscribe(state => {
            const previous = previousDirectState;
            previousDirectState = state;
            this.handleCallState(state, previous);
        });
        this.groupCallStateSubscription = this.groupCall?.state$.subscribe(state => {
            const selectedGroup = this.selectedConversation?.kind === 'group';
            const showedMessages = selectedGroup && this.showingStageMessages;
            const room = state.phase === 'active' ? state.room : undefined;
            if (room && !this.callStartedAt) {
                this.callStartedAt = Date.now();
                this.callElapsedSeconds = 0;
                this.startCallTimer();
            } else if (!room && !this.isOngoingCall()) {
                this.callStartedAt = undefined;
                this.callElapsedSeconds = 0;
                this.stopCallTimer();
            }
            if (!room || this.groupVideoRoom?.room_id !== room.room_id || this.groupVideoRoom.generation !== room.generation) {
                this.groupVideoRoom = undefined;
            }
            if (room && !this.groupVideoRoom && (state.cameraStream || state.peers.some(peer => peer.cameraStream))) {
                this.groupVideoRoom = {room_id: room.room_id, generation: room.generation};
            }
            if (state.room?.conversation_id || state.conversationID) this.groupCallNoticeConversationID = state.room?.conversation_id ?? state.conversationID;
            else if (state.phase === 'idle') this.groupCallNoticeConversationID = undefined;
            if (state.room && ['requesting', 'joining', 'ringing', 'active'].includes(state.phase)) this.abortedGroupCallConversations.delete(state.room.conversation_id);
            if (state.room && ['requesting', 'joining'].includes(state.phase)) this.clearedGroupProjections.delete(state.room.conversation_id);
            if (state.phase === 'idle' || state.phase === 'left' || state.phase === 'ended' || state.phase === 'error') {
                this.groupCallMinimized = false;
                if (!this.isOngoingCall()) this.resetStage();
                if (state.phase !== 'idle') this.resumeVisibleThread();
            } else if (selectedGroup && !showedMessages && this.showingStageMessages) {
                this.resumeVisibleThread();
            }
            this.changeDetector.markForCheck();
        });
    }

    public ngOnDestroy(): void {
        this.dismissCopyFeedback();
        this.timelineResize?.disconnect();
        window.clearTimeout(this.resumeCheck);
        if (this.scrollCheck !== undefined) window.cancelAnimationFrame(this.scrollCheck);
        if (this.confirmation) this.resolveConfirmation(false);
        this.clearSessionDrafts();
        this.historyLoadID++;
        this.cancelPushNavigation();
        this.resetTimeline(0);
        this.cancelDraftComposition();
        this.replyLookups.reset();
        this.clearGiphyPicker();
        window.clearTimeout(this.giphySearchCooldownTimer);
        this.conversationRefreshGeneration++;
        this.recoveryGeneration++;
        this.conversationSnapshot.unsubscribe();
        this.listRequests.unsubscribe();
        this.groupPageRequest?.unsubscribe();
        this.groupMemberSearchGeneration++;
        this.groupMemberSearchRequest?.unsubscribe();
        this.userSearchGeneration++;
        this.userSearchRequest?.unsubscribe();
        this.groupMutationSubscriptions.unsubscribe();
        this.groupAccessSubscription.unsubscribe();
        this.unreadBadgeSubscription.unsubscribe();
        this.readSessionEnded = true;
        this.resetConversationReads();
        this.groupAccess.ngOnDestroy();
        this.clearOutgoingMessages();
        this.stopTyping();
        this.clearRemoteTypingState();
        this.cancelPresenceRefresh();
        this.callStateSubscription?.unsubscribe();
        this.groupCallStateSubscription?.unsubscribe();
        this.stopCallTimer();
        this.socketSubscriptions.unsubscribe();
        this.call.close();
        this.groupCall?.close?.();
        this.dataProvider.close();
    }

    public get callEntryDisabled(): boolean {
        return !this.socketReady || this.shouldRenderDirectCallSurface(this.call.state.phase) ||
            !!this.groupCall?.isOngoing || this.groupCall?.state.phase === 'requesting';
    }

    public startCall(video = false): void {
        if (this.selectedConversation?.kind === 'direct') void this.call.start(this.selectedConversation.id, this.selectedConversation.otherUserId, video);
    }

    public startGroupCall(video = false): void {
        if (this.selectedConversation?.kind !== 'group' || !this.profile?.id || !this.groupCall) return;
        this.groupCallNoticeConversationID = this.selectedConversation.id;
        // The facade publishes requesting state before awaiting microphone access.
        // Schedule this OnPush view in the same click turn so the initiator sees
        // the call card before a room event can arrive from the socket.
        this.groupCall.discoverAndStart(this.selectedConversation.id, this.profile.id, video);
        this.changeDetector.markForCheck();
    }

    public joinGroupCall(video = false): void {
        const room = this.groupCall?.state.room;
        if (room && this.profile?.id) {
            this.groupCallNoticeConversationID = room.conversation_id;
            void this.groupCall?.join(room, this.profile.id, video);
        }
    }

    public rejoinGroupCall(): void {
        if (this.selectedConversation?.kind !== 'group' || !this.profile?.id || !this.socketReady || !this.groupCall?.canRejoin(this.selectedConversation.id)) return;
        this.groupCall.rejoin(this.profile.id);
        this.changeDetector.markForCheck();
    }

    public showGroupCallTerminalNotice(state: GroupCallState): boolean {
        if (state.phase !== 'left' && state.phase !== 'ended' && state.phase !== 'error') return false;
        const originConversationID = state.conversationID ?? this.groupCallNoticeConversationID;
        return this.selectedConversation ? originConversationID === this.selectedConversation.id : Boolean(originConversationID);
    }

    public minimizeGroupCall(revealThread = true): void {
        if (!this.groupCall?.isOngoing) return;
        this.groupCallMinimized = true;
        if (revealThread) this.resumeVisibleThread();
        this.changeDetector.markForCheck();
    }

    public restoreGroupCall(): void {
        if (!this.groupCall?.isOngoing) return;
        this.cancelPushNavigation();
        this.groupCallMinimized = false;
        this.changeSection('chats', true);
        const conversationID = this.groupCall.state.room?.conversation_id;
        const conversation = this.conversations.getValue().find(item => item.id === conversationID);
        if (conversation && this.selectedConversation?.id !== conversation.id) this.selectConversation(conversation, true);
        if (conversationID && this.selectedConversation?.id === conversationID) this.resumeVisibleThread();
        this.changeDetector.markForCheck();
    }

    public startGroupPresentation(): void {
        const room = this.groupCall?.state.room;
        if (!this.groupCall || !room) return;
        const presenter = room.presenter;
        if (presenter && presenter.user_id !== this.profile?.id) {
            const call = this.groupCall;
            const session = call.sessionGeneration;
            const presentation = call.presenterGeneration;
            const {room_id, generation} = room;
            const {user_id, device_id} = presenter;
            this.ask('Replace the current presenter?', 'Their presentation will stop.', 'Replace presenter', () => {
                const current = call.state.room;
                if (call.sessionGeneration !== session || call.state.phase !== 'active' || call.state.shareTransitioning ||
                    current?.room_id !== room_id || current.generation !== generation || call.presenterGeneration !== presentation ||
                    current.presenter?.user_id !== user_id || current.presenter.device_id !== device_id) return;
                void call.startPresentation(this.groupScreenQuality);
            });
            return;
        }
        void this.groupCall.startPresentation(this.groupScreenQuality);
    }

    public onGroupInputDeviceChange(deviceID: string): void { if (deviceID) void this.groupCall?.selectInputDevice(deviceID); }
    public onGroupOutputDeviceChange(deviceID: string): void {
        void this.groupCall?.selectOutputDevice(deviceID);
    }

    public onGroupScreenQualityChange(quality: string): void {
        if (quality === '360p' || quality === '720p' || quality === '1080p' || quality === '2k') this.groupScreenQuality = quality;
    }

    public groupCallControls(): readonly CallPresentationControl[] {
        const state = this.groupCall?.state;
        const option = (device: MediaDeviceInfo) => ({id: device.deviceId, label: audioDeviceLabel(device)});
        const inputDevices = state?.inputDevices.map(option) || [];
        const outputDevices = state?.outputDevices.map(option) || [];
        return [
            this.deviceControl('microphone', 'Microphone input', state?.selectedInputID || '', [{id: '', label: 'Current microphone'}, ...inputDevices], !state?.localStream),
            this.deviceControl('speaker', 'Speaker output', state?.selectedOutputID || '', [{id: '', label: 'System default'}, ...outputDevices], !state?.localStream || !state.outputDevices.length),
            this.deviceControl('quality', 'Presentation quality', this.groupScreenQuality, this.qualityOptions(), Boolean(state?.sharing || state?.shareTransitioning)),
        ];
    }

    public groupCallActions(): readonly CallPresentationAction[] {
        const state = this.groupCall?.state;
        if (!state?.localStream) return [];
        return [
            {id: 'mute', label: state.muted ? 'Unmute microphone' : 'Mute microphone', active: state.muted, disabled: false},
            {id: 'camera', label: state.cameraStream ? 'Turn camera off' : 'Turn camera on', active: Boolean(state.cameraStream), disabled: state.phase !== 'active' || !!state.cameraPending},
            {id: 'screen-share', label: state.presentation ? 'Stop presenting' : 'Present screen', active: Boolean(state.presentation), disabled: state.shareTransitioning},
        ];
    }

    public onGroupCallControlChange(change: CallPresentationControlChange): void {
        if (change.id === 'microphone') this.onGroupInputDeviceChange(change.value);
        if (change.id === 'speaker') this.onGroupOutputDeviceChange(change.value);
        if (change.id === 'quality') this.onGroupScreenQualityChange(change.value);
    }

    public onGroupCallAction(action: CallPresentationActionID): void {
        if (action === 'mute') this.groupCall?.toggleMute();
        if (action === 'camera') void this.groupCall?.toggleCamera();
        if (action === 'screen-share') {
            if (this.groupCall?.state.presentation) this.groupCall.stopPresentation();
            else this.startGroupPresentation();
        }
    }

    public onGroupCallSurfaceIntent(intent: GroupCallSurfaceIntent): void {
        switch (intent.type) {
            case 'collapse': this.minimizeGroupCall(); break;
            case 'messages': this.toggleStageMessages(); break;
            case 'members': this.toggleGroupPresence(intent.opener); break;
            case 'join': this.joinGroupCall(intent.video); break;
            case 'stay': this.groupCall?.stayInSoloCall(); break;
            case 'enable-sound': this.groupCall?.enableRemoteAudio(); break;
            case 'action': this.onGroupCallAction(intent.actionID); break;
            case 'control-change': this.onGroupCallControlChange(intent.change); break;
            case 'screen-share-audio-change': this.groupCall?.setScreenShareAudioEnabled(intent.enabled); break;
            case 'leave': this.groupCall?.leave(); break;
            case 'hangup':
            case 'end': {
                const call = this.groupCall;
                if (!call) return;
                if (call.state.phase !== 'active') return call.end();
                if (!call.state.room) return;
                const {room_id, generation} = call.state.room;
                const session = call.sessionGeneration;
                if (this.confirmation) return;
                const current = () => call.sessionGeneration === session && call.state.phase === 'active' &&
                    call.state.room?.room_id === room_id && call.state.room.generation === generation;
                const accept = () => { if (current()) call.end(); };
                if (intent.type === 'end') {
                    this.ask('End this call for everyone?', 'Everyone will be disconnected.', 'End for everyone', accept);
                } else {
                    this.confirmation = {
                        title: 'Leave or end group call?', detail: 'Leave to disconnect only yourself.',
                        action: 'End for everyone', accept, leave: () => { if (current()) call.leave(); },
                    };
                    this.confirmationDialog?.nativeElement.showModal();
                }
                break;
            }
            case 'presentation-ready': this.playGroupPresentation(intent.event); break;
        }
    }

    public trackConversation(_index: number, conversation: Conversation): string { return conversation.id; }

    public trackUserResult(_index: number, user: UserSearchResult): string { return user.id; }
    public trackGroupMember(_index: number, member: GroupConversation['members'][number]): string { return member.userId; }
    public trackGroupPeer(_index: number, peer: GroupCallPeer): string { return `${peer.userID}:${peer.deviceID}`; }
    public trackMessage(_index: number, message: Message): string { return `${message.senderId}:${message.clientMessageId}`; }
    public trackSegment(index: number): number { return index; }

    public playGroupPresentation(event: Event): void {
        if (event.target instanceof HTMLVideoElement) void event.target.play().catch(() => undefined);
    }

    public groupCallConversation(): GroupConversation | undefined {
        const conversationID = this.groupCall?.state.room?.conversation_id;
        const conversation = this.conversations.getValue().find(item => item.id === conversationID);
        return conversation?.kind === 'group' ? conversation : undefined;
    }

    public groupParticipantName(userID: string): string {
        return this.groupCallConversation()?.members.find(member => member.userId === userID)?.displayName || 'Group participant';
    }

    public groupCallMemberIDs(): readonly string[] {
        const group = this.groupCallConversation();
        return group && !group.accessNeedsVerification ? group.members.map(member => member.userId) : [];
    }

    public directCallProfile(): CallPresentationProfile {
        const state = this.call.state;
        const status = state.phase === 'error' && state.statusLabel === 'Call unavailable.' && this.isSelectedUserOffline()
            ? 'Call unavailable: recipient is offline'
            : state.statusLabel;
        return {
            name: this.callDisplayName(),
            status,
            initials: this.callInitials(),
            userID: this.call.state.peerID,
            duration: state.phase === 'active' ? this.callDurationLabel() : undefined,
            error: Boolean(state.errorLabel),
        };
    }

    public groupCallProfile(): CallPresentationProfile {
        const state = this.groupCall?.state;
        return {
            name: this.conversationName(this.groupCallConversation()) || 'Group audio call',
            status: state?.statusLabel || 'Group call',
            duration: state?.phase === 'active' ? this.callDurationLabel() : undefined,
            isGroup: true,
            error: Boolean(state?.errorLabel),
        };
    }

    public groupCallParticipants(): readonly CallPresentationParticipants[] {
        return (this.groupCall?.state.room?.participants || []).map(participant => ({id: participant.user_id, name: this.groupParticipantName(participant.user_id)}));
    }

    public groupCallCameras(): readonly CallCameraTile[] {
        const state = this.groupCall?.state;
        if (!state || !this.groupVideoRoom) return [];
        return [
            {id: 'local', userID: this.profile?.id, name: 'You', stream: state.cameraStream},
            ...state.peers.map(peer => ({id: peer.userID, userID: peer.userID, name: this.groupParticipantName(peer.userID), stream: peer.cameraStream})),
        ];
    }

    public minimizeCall(revealThread = true): void {
        if (!this.isOngoingCall()) return;
        this.callMinimized = true;
        if (revealThread) this.markSelectedConversationRead();
        this.changeDetector.markForCheck();
    }

    public restoreCall(): void {
        if (!this.isOngoingCall()) return;
        this.cancelPushNavigation();
        this.callMinimized = false;
        const conversation = this.callConversation();
        if (conversation && this.selectedConversation?.id !== conversation.id) this.selectConversation(conversation, true);
        this.changeDetector.markForCheck();
    }

    public onCallInputDeviceChange(deviceID: string): void {
        if (deviceID) void this.call.selectInputDevice(deviceID);
    }

    public directCallControls(): readonly CallPresentationControl[] {
        const inputDevices = this.call.inputDevices.map(device => ({id: device.deviceID, label: device.label}));
        const outputDevices = this.call.outputDevices.map(device => ({id: device.deviceID, label: device.label}));
        return [
            this.deviceControl('microphone', 'Microphone input', this.call.selectedInputDeviceID, [{id: '', label: 'Current microphone'}, ...inputDevices], false),
            this.deviceControl('speaker', 'Speaker output', this.call.selectedOutputDeviceID, [{id: '', label: 'System default'}, ...outputDevices], !this.call.outputSelectionSupported || !this.call.outputDevices.length),
            this.deviceControl('quality', 'Screen share quality', this.call.screenShareQuality, this.qualityOptions(), this.call.state.screenShareTransition),
        ];
    }

    public directCallActions(): readonly CallPresentationAction[] {
        return [
            {id: 'mute', label: this.call.state.muted ? 'Unmute microphone' : 'Mute microphone', active: this.call.state.muted, disabled: false},
            {id: 'screen-share', label: this.call.state.screenShareStream ? 'Stop sharing' : 'Share screen', active: Boolean(this.call.state.screenShareStream), disabled: !this.call.screenShareSupported() || this.call.state.screenShareTransition},
            {id: 'camera', label: this.call.state.cameraStream ? 'Turn camera off' : 'Turn camera on', active: Boolean(this.call.state.cameraStream), disabled: this.call.state.phase !== 'active' || !this.call.state.cameraReady || !!this.call.state.cameraPending},
        ];
    }

    public onDirectCallControlChange(change: CallPresentationControlChange): void {
        if (change.id === 'microphone') this.onCallInputDeviceChange(change.value);
        if (change.id === 'speaker') void this.call.selectOutputDevice(change.value);
        if (change.id === 'quality') this.onScreenQualityChange(change.value);
    }

    public onDirectCallAction(action: CallPresentationActionID): void {
        if (action === 'mute') this.call.toggleMute();
        if (action === 'screen-share') this.call.toggleScreenShare();
        if (action === 'camera') void this.call.toggleCamera();
    }

    public onDirectCallSurfaceIntent(intent: DirectCallSurfaceIntent): void {
        switch (intent.type) {
            case 'accept': this.call.accept(); break;
            case 'decline': this.call.decline(); break;
            case 'cancel': this.call.cancel(); break;
            case 'enable-sound': this.call.enableRemoteAudio(); break;
            case 'end': this.call.end(); break;
            case 'collapse': this.minimizeCall(); break;
            case 'action': this.onDirectCallAction(intent.actionID); break;
            case 'control-change': this.onDirectCallControlChange(intent.change); break;
            case 'remote-audio-ready': this.call.playRemoteAudio(intent.event); break;
            case 'remote-screen-ready': this.call.playRemoteScreen(intent.event); break;
            case 'screen-share-audio-change': this.call.setScreenShareAudioEnabled(intent.enabled); break;
        }
    }

    public callSelectPanelClass(): string {
        return document.documentElement.classList.contains('light-theme') ? 'call-select-panel call-select-panel-light' : 'call-select-panel call-select-panel-dark';
    }

    private qualityOptions(): readonly CallPresentationDevice[] {
        return [
            {id: '360p', label: '360p · economy'}, {id: '720p', label: '720p · balanced'},
            {id: '1080p', label: '1080p · detail'}, {id: '2k', label: '2K · ultra'},
        ];
    }

    private deviceControl(id: CallPresentationControl['id'], label: string, value: string, options: readonly CallPresentationDevice[], disabled: boolean): CallPresentationControl {
        // A captured track may be available before its device is enumerated.
        const selected = options.some(option => option.id === value) ? value : '';
        return {id, label, value: selected, options, disabled};
    }

    public onCallOutputDeviceChange(deviceID: string): void {
        void this.call.selectOutputDevice(deviceID);
    }

    public onScreenQualityChange(quality: string): void {
        switch (quality) {
            case '360p':
                void this.call.selectScreenShareQuality('360p');
                break;
            case '720p':
                void this.call.selectScreenShareQuality('720p');
                break;
            case '1080p':
                void this.call.selectScreenShareQuality('1080p');
                break;
            case '2k':
                void this.call.selectScreenShareQuality('2k');
                break;
        }
    }

    public isCallSurfaceVisible(): boolean {
        return this.isOngoingCall() && !this.callMinimized;
    }

    public shouldRenderDirectCallSurface(phase: CallState['phase']): boolean {
        return phase !== 'idle' && phase !== 'ended' && phase !== 'error';
    }

    public isCallMinimized(): boolean {
        return this.isOngoingCall() && this.callMinimized;
    }

    public isOngoingCall(): boolean {
        return this.call.state?.phase === 'connecting' || this.call.state?.phase === 'active';
    }

    public callDurationLabel(): string {
        const totalSeconds = this.callElapsedSeconds;
        const hours = Math.floor(totalSeconds / 3_600);
        const minutes = Math.floor((totalSeconds % 3_600) / 60);
        const seconds = totalSeconds % 60;
        const formatted = `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
        return hours ? `${hours.toString().padStart(2, '0')}:${formatted}` : formatted;
    }

    private handleCallState(state: CallState, previous?: CallState): void {
        if (state.phase === 'idle' || state.phase === 'ended' || state.phase === 'error') this.pendingIncomingCallConversation = undefined;
        if (state.phase === 'active') {
            if (!this.callStartedAt) {
                this.callStartedAt = Date.now();
                this.callElapsedSeconds = 0;
                this.startCallTimer();
            }
            this.updateCallElapsed();
            if (previous && this.selectedConversation?.kind !== 'group' && this.showingStageMessages &&
                !(this.showsDirectStage(previous) && this.stageAllowsMessages(previous))) this.resumeVisibleThread();
            this.changeDetector.markForCheck();
            return;
        }
        if (state.phase !== 'connecting') this.callMinimized = false;
        if (state.phase !== 'connecting' && this.groupCall?.state.phase !== 'active') {
            if (!this.groupCall?.isOngoing) this.resetStage();
            this.callStartedAt = undefined;
            this.callElapsedSeconds = 0;
            this.stopCallTimer();
            this.markSelectedConversationRead();
        }
        this.changeDetector.markForCheck();
    }

    private startCallTimer(): void {
        this.stopCallTimer();
        this.callTimer = window.setInterval(() => {
            this.updateCallElapsed();
            this.changeDetector.markForCheck();
        }, 1_000);
    }

    private stopCallTimer(): void {
        window.clearInterval(this.callTimer);
        this.callTimer = undefined;
    }

    private updateCallElapsed(): void {
        if (this.callStartedAt) this.callElapsedSeconds = Math.max(0, Math.floor((Date.now() - this.callStartedAt) / 1_000));
    }

    public callConversation(): Conversation | undefined {
        const conversationID = this.call.state.conversationID;
        if (conversationID) return this.conversations.getValue().find(item => item.id === conversationID);
        return this.selectedConversation;
    }

    public callDisplayName(): string {
        return this.conversationName(this.callConversation()) || (this.call.state.phase === 'incoming' ? 'Incoming caller' : 'Audio call');
    }

    public callInitials(): string {
        const conversation = this.callConversation();
        return conversation ? this.initials(conversation) : '??';
    }

    public headerDisplayName(): string {
        return this.conversationName(this.selectedConversation) || this.conversationName(this.callConversation()) || 'Choose a conversation';
    }

    public headerInitials(): string {
        return this.selectedConversation ? this.initials(this.selectedConversation) : this.callConversation() ? this.callInitials() : 'L';
    }

    public initials(conversation: Conversation): string {
        return this.conversationName(conversation).slice(0, 2).toUpperCase();
    }

    public conversationName(conversation?: Conversation): string { return conversation?.kind === 'group' ? conversation.name : conversation?.otherDisplayName || ''; }
    public conversationSubtitle(conversation: Conversation): string {
        if (!this.searchQuery.trim() && conversation.id === this.selectedConversation?.id &&
            !(conversation.kind === 'group' && conversation.accessNeedsVerification)) {
            const last = this.messages.at(-1);
            if (last?.conversationId === conversation.id && !last.deletedAt && last.kind !== 'system' &&
                last.contentType !== 'sticker' && !last.pending && last.createdAt === conversation.lastMessageAt) {
                if (this.isGiphyMessage(last)) return 'GIF';
                return parseMessageFormat(last.body, last.bodyFormat).map(part => part.text).join('').slice(0, 100);
            }
        }
        if (conversation.kind === 'group') {
            if (conversation.accessNeedsVerification) return 'Access verification required';
            const count = conversation.members.length;
            return `${count} ${count === 1 ? 'member' : 'members'}`;
        }
        return this.searchQuery.trim() ? 'Direct chat' : conversation.otherEmail;
    }
    public isGroup(conversation = this.selectedConversation): conversation is GroupConversation { return conversation?.kind === 'group'; }
    public get groupSelected(): GroupConversation | undefined { return this.selectedConversation?.kind === 'group' && !this.selectedConversation.accessNeedsVerification ? this.selectedConversation : undefined; }
    public currentRole(): GroupRole | undefined { return this.selectedConversation?.kind === 'group' ? this.selectedConversation.members.find(member => member.userId === this.profile?.id)?.role : undefined; }
    public canManageGroup(): boolean { const role = this.currentRole(); return role === 'owner' || role === 'admin'; }
    public canTransferOwnership(): boolean { return this.currentRole() === 'owner'; }
    public canDeleteGroup(): boolean { return this.currentRole() === 'owner'; }

    public groupMemberActions(member: GroupMember): readonly GroupMemberAction[] {
        const group = this.groupSelected;
        const actorRole = this.currentRole();
        if (!group || (actorRole !== 'owner' && actorRole !== 'admin') || member.userId === this.profile?.id || member.userId === group.ownerId || member.role === 'owner') return [];

        const actions: GroupMemberAction[] = member.role === 'admin'
            ? [{id: 'make-member', label: 'Make member', ariaLabel: `Make ${member.displayName} a member`, icon: 'person'}]
            : [{id: 'make-admin', label: 'Make admin', ariaLabel: `Make ${member.displayName} an admin`, icon: 'badge'}];
        if (actorRole === 'owner') actions.push({id: 'transfer-owner', label: 'Transfer owner', ariaLabel: `Transfer ownership to ${member.displayName}`, icon: 'swap_horiz'});
        actions.push({id: 'remove-member', label: 'Remove', ariaLabel: `Remove ${member.displayName}`, icon: 'person_remove'});
        return actions;
    }

    public performGroupMemberAction(member: GroupMember, actionID: GroupMemberActionID): void {
        if (this.groupLoading || !this.groupMemberActions(member).some(action => action.id === actionID)) return;
        switch (actionID) {
            case 'make-admin': this.changeMemberRole(member.userId, 'admin'); break;
            case 'make-member': this.changeMemberRole(member.userId, 'member'); break;
            case 'transfer-owner': this.transferOwnership(member.userId); break;
            case 'remove-member': this.removeGroupMember(member.userId); break;
        }
    }

    public handleGroupMemberAction(intent: GroupMemberActionIntent): void {
        const member = this.groupSelected?.members.find(candidate => candidate.userId === intent.memberUserID);
        if (member) this.performGroupMemberAction(member, intent.actionID);
    }

    public dismissGroupMemberTooltips(): void { this.groupMemberList?.hideTooltips(); }

    public conversationTime(conversation: Conversation): string {
        const createdAt = new Date(conversation.lastMessageAt);
        if (Number.isNaN(createdAt.getTime())) return '';
        const now = new Date();
        if (createdAt.toDateString() === now.toDateString()) {
            return createdAt.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
        }
        const yesterday = new Date(now);
        yesterday.setDate(now.getDate() - 1);
        if (createdAt.toDateString() === yesterday.toDateString()) return 'Yesterday';
        return createdAt.toLocaleDateString([], {month: 'short', day: 'numeric'});
    }

    public isOwnMessage(message: Message): boolean {
        return message.senderId === this.profile?.id;
    }

    public isLatestReadMessage(message: Message): boolean {
        return this.hasBeenRead(message) && !this.messages.some(item => item.conversationId === message.conversationId &&
            item.sequence > message.sequence && this.hasBeenRead(item));
    }

    public hasBeenRead(message: Message): boolean {
        if (message.pending || message.uncertain || !this.isOwnMessage(message)) return false;
        if (message.kind === 'system' || message.contentType === 'sticker') return false;
        const conversation = this.conversations.getValue().find(item => item.id === message.conversationId) || (this.selectedConversation?.id === message.conversationId ? this.selectedConversation : undefined);
        if (conversation?.kind === 'group') {
            return this.groupReads.readByMember(conversation, message.sequence, this.profile?.id);
        }
        const readSequence = this.peerReadSequences.get(message.conversationId) || 0;
        return message.sequence > 0 && message.sequence <= readSequence;
    }

    public readReceiptLabel(message: Message): string {
        const conversation = this.conversations.getValue().find(item => item.id === message.conversationId) || (this.selectedConversation?.id === message.conversationId ? this.selectedConversation : undefined);
        return conversation?.kind === 'group' ? 'Read by at least one member' : 'Read by peer';
    }

    public senderName(message: Message): string {
        return messageSenderDisplayName(message, this.selectedConversation, this.profile?.id, this.profile?.display_name);
    }

    public messageDateLabel(message: Message): string { return messageDateLabel(message.createdAt); }
    // History edits replace message objects. Weak keys let discarded pages and
    // previous conversations leave memory without retaining their rendered text.
    private readonly displaySegments = new WeakMap<Message, MessageDisplaySegment[]>();
    private readonly singleEmoji = new WeakMap<Message, boolean>();
    private readonly timestamps = new WeakMap<Message, string>();
    private readonly graphemes = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
    private timelineCache?: {messages: Message[]; calls?: CallRecord[]; rows: ReturnType<typeof mergeTimeline>};

    public messageDateTimeLabel(message: Message): string {
        const label = this.timestamps.get(message) ?? messageDateTimeLabel(message.createdAt);
        this.timestamps.set(message, label);
        return label;
    }
    public get visibleMessages(): Message[] { return this.messages.filter(message => message.contentType !== 'sticker'); }
    public get timeline() {
        const calls = this.callHistory?.thread.items();
        if (this.timelineCache?.messages !== this.messages || this.timelineCache.calls !== calls) {
            this.timelineCache = {messages: this.messages, calls, rows: mergeTimeline(this.visibleMessages, calls ?? [])};
        }
        return this.timelineCache.rows;
    }

    public openPastCall(row: CallRecord, video?: boolean, fromThread = false): void {
        const history = this.callHistory;
        if (!history || (video !== undefined && this.callEntryDisabled)) return;
        const recipient = fromThread && this.selectedConversation && this.draftRecipient(this.selectedConversation);
        const matchesThread = () => {
            const chat = this.selectedConversation;
            return this.section === 'chats' && chat?.id === row.conversationID && (chat.kind === 'group') === row.group &&
                !!recipient && this.draftRecipient(chat) === recipient;
        };
        if (fromThread && (!matchesThread() || row.expiry <= Date.now())) return;
        this.cancelPushNavigation();
        const intent = ++this.navigationIntentVersion;
        const current = () => intent === this.navigationIntentVersion && (fromThread ? matchesThread() : this.section === 'calls');
        history.unavailable.set(false);
        this.socketSubscriptions.add(this.conversationService.callTarget(row.conversationID, row.group).subscribe({
            next: conversation => {
                if (!current()) return;
                if (conversation.id !== row.conversationID || (conversation.kind === 'group') !== row.group || row.expiry <= Date.now() ||
                    (conversation.kind === 'group' && conversation.accessNeedsVerification) ||
                    (fromThread && this.draftRecipient(conversation) !== recipient)) {
                    history.unavailable.set(true);
                    return;
                }
                if (!fromThread) this.selectConversation(conversation);
                if (video === undefined || this.callEntryDisabled) return;
                if (row.group) this.startGroupCall(video);
                else this.startCall(video);
            },
            error: () => { if (current()) history.unavailable.set(true); },
        }));
    }
    public get onlyLegacyStickersHidden(): boolean { return this.messages.length > 0 && this.visibleMessages.length === 0; }
    public messageSegments(message: Message) { return messageTextSegments(message.body, message.mentions); }
    public messageDisplaySegments(message: Message): MessageDisplaySegment[] {
        const cached = this.displaySegments.get(message);
        if (cached) return cached;
        const segments = this.buildDisplaySegments(message);
        this.displaySegments.set(message, segments);
        return segments;
    }
    private buildDisplaySegments(message: Message): MessageDisplaySegment[] {
        if (message.bodyFormat === 'basic_v1' && message.kind !== 'system') return this.formattedMessageSegments(message);
        const output: MessageDisplaySegment[] = [];
        const links = message.kind !== 'system' && message.contentType !== 'sticker' ? messageLinkRanges(message.body) : [];
        const graphemes = this.graphemes;
        const appendText = (text: string, mentioned: boolean) => {
            for (const {segment: grapheme} of graphemes.segment(text)) {
                const emoji = this.isEmojiGrapheme(grapheme);
                const previous = output.at(-1);
                if (previous && !previous.href && previous.mentioned === mentioned && previous.emoji === emoji) previous.text += grapheme;
                else output.push({text: grapheme, mentioned, emoji});
            }
        };
        let offset = 0;
        let linkIndex = 0;
        for (const segment of this.messageSegments(message)) {
            let cursor = offset;
            const end = offset + segment.text.length;
            while (linkIndex < links.length && links[linkIndex].start < end) {
                const link = links[linkIndex++];
                // A verified mention takes precedence over any intersecting URL.
                if (segment.mentioned || link.end > end) continue;
                appendText(message.body.slice(cursor, link.start), false);
                output.push({text: message.body.slice(link.start, link.end), mentioned: false, emoji: false, href: link.href});
                cursor = link.end;
            }
            appendText(message.body.slice(cursor, end), segment.mentioned);
            offset = end;
        }
        return output;
    }
    private formattedMessageSegments(message: Message): MessageDisplaySegment[] {
        const output: MessageDisplaySegment[] = [];
        const group: {part: FormattedSegment; start: number}[] = [];
        let text = '';
        const graphemes = this.graphemes;
        const flush = () => {
            if (!group.length) return;
            const fragments = (start: number, end: number): MessageDisplaySegment[] => {
                const result: MessageDisplaySegment[] = [];
                let groupIndex = 0;
                for (const item of graphemes.segment(text.slice(start, end))) {
                    const itemStart = start + item.index;
                    const itemEnd = itemStart + item.segment.length;
                    while (groupIndex < group.length && group[groupIndex].start + group[groupIndex].part.text.length <= itemStart) groupIndex++;
                    let mentioned = false;
                    for (let index = groupIndex; index < group.length && group[index].start < itemEnd; index++) {
                        const entry = group[index];
                        const sourceStart = entry.part.start + Math.max(itemStart - entry.start, 0);
                        const sourceEnd = entry.part.start + Math.min(itemEnd - entry.start, entry.part.text.length);
                        if ((message.mentions ?? []).some(mention => mention.start < sourceEnd && mention.end > sourceStart)) mentioned = true;
                    }
                    const format = group[groupIndex]?.part.kind;
                    const emoji = this.isEmojiGrapheme(item.segment);
                    const previous = result.at(-1);
                    if (previous && previous.mentioned === mentioned && previous.emoji === emoji && previous.format === format) previous.text += item.segment;
                    else result.push({text: item.segment, mentioned, emoji, format});
                }
                return result;
            };
            let cursor = 0;
            // Linkify the displayed text once, not each parser fragment: escaped
            // punctuation may split one URL into several source ranges.
            for (const link of messageLinkRanges(text)) {
                const children = fragments(link.start, link.end);
                if (children.some(child => child.mentioned)) continue;
                output.push(...fragments(cursor, link.start));
                output.push({text: text.slice(link.start, link.end), mentioned: false, emoji: false, href: link.href, fragments: children});
                cursor = link.end;
            }
            output.push(...fragments(cursor, text.length));
            group.length = 0;
            text = '';
        };
        for (const part of parseMessageFormat(message.body, message.bodyFormat)) {
            if (part.kind === 'code' || part.kind === 'code-block') {
                flush();
                output.push({text: part.text, mentioned: false, emoji: false, format: part.kind});
            } else {
                group.push({part, start: text.length});
                text += part.text;
            }
        }
        flush();
        return output;
    }
    public copyCodeStatus = '';
    public copyFailed = false;
    private copyGeneration = 0;
    private copyNoticeTimer?: number;
    public applyFormat(format: ComposerFormat, textarea = this.messageDraft?.nativeElement): void {
        this.formatPickerOpen = false;
        if (!textarea || !this.selectedConversation || !this.socketReady) return;
        const result = applyComposerFormat(this.draft, this.draftMentions, textarea.selectionStart, textarea.selectionEnd, format, this.draftFormatted);
        if (!result || result.body.length > 4096) {
            this.sendStatus = format !== 'code' && /[\r\n]/u.test(this.draft.slice(textarea.selectionStart, textarea.selectionEnd))
                ? 'Bold and italic cannot span multiple lines. Select text on one line.'
                : 'Select text without partial mentions, backticks, or existing formatting to apply this style.';
            return;
        }
        if (this.pushNavigation.intent) this.cancelPushNavigation();
        this.draft = result.body;
        this.draftSnapshot = result.body;
        this.draftMentions.splice(0, this.draftMentions.length, ...result.mentions);
        this.draftFormatted = true;
        this.sendStatus = '';
        textarea.value = this.draft;
        textarea.focus();
        textarea.setSelectionRange(result.start, result.end);
        this.updateMentionSuggestions();
    }
    public async copyCode(text: string, subject: 'Code' | 'Message' = 'Code'): Promise<void> {
        this.dismissCopyFeedback();
        const generation = this.copyGeneration;
        try {
            if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
            await navigator.clipboard.writeText(text);
        } catch {
            if (generation !== this.copyGeneration) return;
            this.copyFailed = true;
            this.copyCodeStatus = `Could not copy ${subject.toLowerCase()}. Select and copy it manually.`;
            this.changeDetector.markForCheck();
            return;
        }
        if (generation !== this.copyGeneration) return;
        this.copyCodeStatus = `${subject} copied.`;
        this.copyNoticeTimer = window.setTimeout(() => {
            this.copyCodeStatus = '';
            this.changeDetector.markForCheck();
        }, 4000);
        this.changeDetector.markForCheck();
    }
    public dismissCopyFeedback(): void {
        this.copyGeneration++;
        window.clearTimeout(this.copyNoticeTimer);
        this.copyCodeStatus = '';
        this.copyFailed = false;
    }
    public isGiphyMessage(message: Message): boolean { return parseGiphyMedia(message.body) !== null; }
    public isSingleEmojiMessage(message: Message): boolean {
        const cached = this.singleEmoji.get(message);
        if (cached !== undefined) return cached;
        const result = this.detectSingleEmoji(message);
        this.singleEmoji.set(message, result);
        return result;
    }
    private detectSingleEmoji(message: Message): boolean {
        const parts = parseMessageFormat(message.body, message.bodyFormat);
        if (parts.some(part => part.kind === 'code' || part.kind === 'code-block')) return false;
        const text = parts.map(part => part.text).join('');
        const iterator = this.graphemes.segment(text.trim())[Symbol.iterator]();
        const first = iterator.next();
        return !first.done && !!iterator.next().done && this.isEmojiGrapheme(first.value.segment);
    }
    private isEmojiGrapheme(value: string): boolean {
        if (/\uFE0E/u.test(value)) return false;
        if (/^[#*0-9]\uFE0F?\u20E3$/u.test(value) || /^\p{Regional_Indicator}{2}$/u.test(value)) return true;
        if (!/\p{Extended_Pictographic}/u.test(value)) return false;
        return /\uFE0F/u.test(value) || /\p{Emoji_Presentation}/u.test(value);
    }
    public shouldAutoLoadGiphy(message: Message): boolean {
        return this.giphyEnabled && this.profile?.auto_load_approved_media === true
            && parseGiphyMedia(message.body)?.kind === 'image';
    }
    public draftMentionNames(): string[] {
        const members = this.selectedConversation?.kind === 'group' ? this.selectedConversation.members : this.selectedConversation?.kind === 'direct' ? [{userId: this.selectedConversation.otherUserId, displayName: this.selectedConversation.otherDisplayName}] : [];
        return this.draftMentions.map(mention => members.find(member => member.userId === mention.userId)?.displayName).filter((name): name is string => Boolean(name));
    }

    public insertEmoji(glyph: string, textarea = this.messageDraft?.nativeElement): void {
        if (!COMPOSER_EMOJIS.some(emoji => emoji.glyph === glyph) || !textarea) return;
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        const previous = this.draft;
        this.draft = `${previous.slice(0, start)}${glyph}${previous.slice(end)}`;
        this.onDraftChange({start, oldEnd: end});
        const cursor = this.draft === previous ? start : start + glyph.length;
        textarea.value = this.draft;
        queueMicrotask(() => { textarea.focus(); textarea.setSelectionRange(cursor, cursor); });
    }

    public toggleGiphyPicker(): void {
        if (this.giphyPickerOpen) { this.closeGiphyPicker(); return; }
        if (!this.giphyEnabled || !this.selectedConversation || !this.socketReady) return;
        this.giphyPickerOpen = true;
    }

    @ViewChild('emojiPickerWrap') private emojiPickerWrap?: ElementRef<HTMLElement>;
    @ViewChild('formatPickerWrap') private formatPickerWrap?: ElementRef<HTMLElement>;
    @ViewChild('giphyPickerWrap') private giphyPickerWrap?: ElementRef<HTMLElement>;
    @ViewChild('groupManagerTrigger') private groupManagerTrigger?: ElementRef<HTMLButtonElement>;
    @ViewChild('groupManagerPanel') private groupManagerPanel?: ElementRef<HTMLElement>;
    @ViewChild('groupPresenceTrigger') private groupPresenceTrigger?: ElementRef<HTMLButtonElement>;
    @ViewChild('groupPresencePanel') private groupPresencePanel?: ElementRef<HTMLElement>;

    @HostListener('document:keydown.escape')
    public dismissPickers(): void {
        if (this.contactOpen) {
            this.contactOpen = false;
            this.contactTrigger?.nativeElement.focus();
        }
        if (this.formatPickerOpen || this.emojiPickerOpen) this.messageDraft?.nativeElement.focus();
        if (this.showGroupPresence) this.toggleGroupPresence();
        if (this.showGroupManager && this.groupSelected) this.toggleGroupManager();
        this.formatPickerOpen = this.emojiPickerOpen = false;
        this.mentionSuggestions = [];
        if (this.giphyPickerOpen) this.closeGiphyPicker();
    }

    @ViewChild('contactTrigger') private contactTrigger?: ElementRef<HTMLButtonElement>;
    @ViewChild('contactDetails') private contactDetails?: ElementRef<HTMLElement>;

    @HostListener('document:focusin', ['$event'])
    @HostListener('document:click', ['$event'])
    public dismissTransientPanelsOnOutsideClick(event: MouseEvent | FocusEvent): void {
        const path = event.composedPath();
        const includes = (ref?: ElementRef<HTMLElement>) => !!ref && path.includes(ref.nativeElement);
        if (includes(this.confirmationDialog)) return;
        if (event.type === 'click' && !includes(this.contactTrigger) && !includes(this.contactDetails)) this.contactOpen = false;
        if (event.type === 'click' && includes(this.messageDraft)) this.mentionSuggestions = [];
        if (!includes(this.messageDraft) && !path.some(element => element instanceof HTMLElement && element.matches('#mention-picker, .mention-trigger'))) {
            this.mentionSuggestions = [];
        }
        if (!includes(this.emojiPickerWrap)) this.emojiPickerOpen = false;
        if (!includes(this.formatPickerWrap)) this.formatPickerOpen = false;
        if (this.giphyPickerOpen && !includes(this.giphyPickerWrap)) this.closeGiphyPicker(false);
        if (event.type === 'focusin') return;
        if (this.showGroupManager && !includes(this.groupManagerPanel) && !includes(this.groupManagerTrigger) && !includes(this.groupPresencePanel)) this.showGroupManager = false;
        if (this.showGroupPresence && !includes(this.groupPresencePanel) && !includes(this.groupPresenceTrigger) &&
            !(this.membersOpener && path.includes(this.membersOpener))) this.showGroupPresence = false;
    }

    public closeGiphyPicker(restoreFocus = true): void {
        this.giphyPickerOpen = false;
        this.clearGiphyPicker();
        if (restoreFocus) this.giphyPickerTrigger?.nativeElement.focus();
    }

    public get giphySearchCoolingDown(): boolean { return Date.now() < this.giphySearchCooldownUntil; }

    public searchGiphy(): void {
        const term = this.giphyQuery.trim();
        if (!this.giphyEnabled || !this.giphyPickerOpen || !this.selectedConversation || !this.socketReady) return;
        if (!term || term.length > 50) { this.giphySearchState = 'error'; this.giphySearchError = 'Enter a search term of 1 to 50 characters.'; this.giphySearchRetryable = false; this.changeDetector.markForCheck(); return; }
        if (!this.giphySearch) { this.giphySearchState = 'error'; this.giphySearchError = 'GIPHY search is unavailable.'; this.giphySearchRetryable = false; this.changeDetector.markForCheck(); return; }
        if (this.giphySearchCoolingDown) return;
        // UX/quota hygiene only—not a security boundary. Public production keys still require provider-side origin restrictions and quota monitoring.
        this.giphySearchCooldownUntil = Date.now() + GIPHY_SEARCH_COOLDOWN_MS;
        window.clearTimeout(this.giphySearchCooldownTimer);
        this.scheduleGiphyCooldownUpdate();
        this.giphySearchRequest?.unsubscribe();
        const generation = ++this.giphySearchGeneration;
        this.giphyActiveQuery = term;
        this.giphySearchState = 'loading'; this.giphySearchError = ''; this.giphySearchRetryable = false; this.giphyResults = []; this.giphyThumbnailFailures = {}; this.selectedGiphy = undefined;
        this.giphyPageError = false; this.giphyPageLoading = false; this.giphyHasMore = false; this.giphyNextOffset = 0;
        this.giphySearchRequest = this.giphySearch.search(term, 0).subscribe({
            next: page => { if (generation !== this.giphySearchGeneration || !this.giphyEnabled || !this.giphyPickerOpen) return; this.acceptGiphyPage(page, false); },
            error: () => { if (generation !== this.giphySearchGeneration) return; this.diagnostics?.beginAttempt()('media_search', 'request_failed'); this.giphySearchState = 'error'; this.giphySearchError = 'GIPHY search failed. Try again.'; this.giphySearchRetryable = true; this.changeDetector.markForCheck(); },
        });
    }

    private scheduleGiphyCooldownUpdate(): void {
        const remaining = this.giphySearchCooldownUntil - Date.now();
        if (remaining <= 0) { this.changeDetector.markForCheck(); return; }
        this.giphySearchCooldownTimer = window.setTimeout(() => this.scheduleGiphyCooldownUpdate(), remaining);
    }

    public loadMoreGiphy(): void {
        if (!this.giphyHasMore || this.giphyPageLoading || !this.giphyEnabled || !this.giphyPickerOpen || !this.giphyActiveQuery || !this.giphySearch) return;
        const offset = this.giphyNextOffset;
        if (offset > 4999) { this.giphyHasMore = false; return; }
        const generation = this.giphySearchGeneration;
        this.giphyPageLoading = true; this.giphyPageError = false;
        this.giphySearchRequest = this.giphySearch.search(this.giphyActiveQuery, offset).subscribe({
            next: page => { if (generation !== this.giphySearchGeneration || !this.giphyEnabled || !this.giphyPickerOpen) return; this.giphyPageLoading = false; this.acceptGiphyPage(page, true); },
            error: () => { if (generation !== this.giphySearchGeneration) return; this.diagnostics?.beginAttempt()('media_search', 'request_failed'); this.giphyPageLoading = false; this.giphyPageError = true; this.changeDetector.markForCheck(); },
        });
    }

    public onGiphyResultsScroll(event: Event): void {
        const region = event.currentTarget;
        if (region instanceof HTMLElement && region.scrollHeight - region.scrollTop - region.clientHeight <= 80) this.loadMoreGiphy();
    }

    private acceptGiphyPage(page: GiphySearchPage, append: boolean): void {
        const knownIDs = new Set(append ? this.giphyResults.map(result => result.id) : []);
        const unique: GiphySearchResult[] = [];
        for (const result of page.results) {
            if (knownIDs.has(result.id)) continue;
            knownIDs.add(result.id);
            unique.push(result);
        }
        this.giphyResults = append ? [...this.giphyResults, ...unique] : unique;
        this.giphyNextOffset = page.offset + page.count;
        this.giphyHasMore = page.hasMore && this.giphyNextOffset <= 4999;
        this.giphyPageError = false;
        this.giphySearchState = this.giphyResults.length ? 'results' : 'empty';
        this.giphySearchRetryable = false;
        this.changeDetector.markForCheck();
    }

    public selectGiphy(result: GiphySearchResult): void {
        if (this.giphyEnabled && this.giphyPickerOpen && this.giphyResults.includes(result)) { this.selectedGiphy = result; this.giphyPreviewFailed = false; }
    }

    public markGiphyThumbnailFailed(result: GiphySearchResult): void {
        this.giphyThumbnailFailures = {...this.giphyThumbnailFailures, [result.id]: true};
    }

    public cancelGiphySelection(): void { this.selectedGiphy = undefined; this.giphyPreviewFailed = false; }

    public sendSelectedGiphy(): void {
        if (!this.giphyEnabled || !this.selectedGiphy || !this.selectedConversation || !this.socketReady) return;
        const previousCount = this.messages.length;
        const composerDraft = this.draft;
        const composerFormatted = this.draftFormatted;
        const composerMentions = this.draftMentions.map(mention => ({...mention}));
        this.draft = this.selectedGiphy.url;
        this.draftFormatted = false;
        this.draftMentions.splice(0);
        this.draftSnapshot = this.draft;
        this.sendMessage();
        const sent = this.messages.length > previousCount;
        this.draft = composerDraft;
        this.draftFormatted = composerFormatted;
        this.draftSnapshot = composerDraft;
        this.draftMentions.splice(0, this.draftMentions.length, ...composerMentions);
        this.updateMentionSuggestions();
        if (sent) { this.selectedGiphy = undefined; this.giphyPickerOpen = false; this.clearGiphyPicker(); }
        this.changeDetector.markForCheck();
    }

    private clearGiphyPicker(): void {
        this.giphySearchGeneration++;
        this.giphySearchRequest?.unsubscribe(); this.giphySearchRequest = undefined;
        this.giphyResults = []; this.giphyThumbnailFailures = {}; this.selectedGiphy = undefined; this.giphyQuery = ''; this.giphySearchState = 'idle'; this.giphySearchError = ''; this.giphySearchRetryable = false;
        this.giphyPageLoading = false; this.giphyPageError = false; this.giphyHasMore = false; this.giphyNextOffset = 0; this.giphyActiveQuery = '';
    }

    public onDraftBeforeInput(event: Event): void {
        this.pendingDraftEdit = undefined;
        if (!(event instanceof InputEvent) || !(event.target instanceof HTMLTextAreaElement) || this.draftComposing || event.isComposing ||
            !event.inputType || event.inputType.startsWith('history') || event.inputType.toLowerCase().includes('composition')) return;
        const textarea = event.target;
        const start = textarea.selectionStart;
        const oldEnd = textarea.selectionEnd;
        if (textarea.value !== this.draftSnapshot || (event.inputType.startsWith('delete') && start === oldEnd)) return;
        this.pendingDraftEdit = {snapshot: this.draftSnapshot, inputType: event.inputType, range: {start, oldEnd}, event};
    }

    public onDraftInput(event: Event): void {
        if (this.messageDraft && event.target !== this.messageDraft.nativeElement) return;
        const pending = this.pendingDraftEdit;
        this.pendingDraftEdit = undefined;
        if (!(event.target instanceof HTMLTextAreaElement)) return;
        if (event instanceof InputEvent && (event.isComposing || event.inputType.toLowerCase().includes('composition'))) {
            this.draftComposing = true;
            return;
        }
        if (this.draftComposing) return;
        const inputType = event instanceof InputEvent ? event.inputType : '';
        const edit = pending && !pending.event.defaultPrevented && pending.snapshot === this.draftSnapshot && pending.inputType === inputType ? pending.range : undefined;
        this.draft = event.target.value;
        this.onDraftChange(edit, event.target);
    }

    public onDraftCompositionStart(): void {
        if (this.pushNavigation.intent) this.cancelPushNavigation();
        this.pendingDraftEdit = undefined;
        this.draftComposing = true;
        this.draftCompositionGeneration++;
    }

    public onDraftCompositionEnd(event: Event): void {
        this.pendingDraftEdit = undefined;
        if (!(event.target instanceof HTMLTextAreaElement)) { this.draftComposing = false; return; }
        const textarea = event.target;
        const snapshot = this.draftSnapshot;
        const generation = ++this.draftCompositionGeneration;
        // Angular buffers IME updates until compositionend. Reconcile only the
        // committed value and infer conservatively rather than using a stale selection.
        queueMicrotask(() => {
            if (generation !== this.draftCompositionGeneration) return;
            this.draftComposing = false;
            if (snapshot !== this.draftSnapshot || (this.messageDraft && this.messageDraft.nativeElement !== textarea)) return;
            this.draft = textarea.value;
            this.onDraftChange(undefined, textarea);
            this.changeDetector.markForCheck();
        });
    }

    public onDraftBlur(event: Event): void {
        if (this.draftComposing) this.onDraftCompositionEnd(event);
    }

    private cancelDraftComposition(): void {
        this.pendingDraftEdit = undefined;
        this.draftCompositionGeneration++;
        if (this.draftComposing) {
            this.draft = this.draftSnapshot;
            if (this.messageDraft) this.messageDraft.nativeElement.value = this.draftSnapshot;
        }
        this.draftComposing = false;
    }

    public onDraftChange(edit?: DraftEditRange, textarea = this.messageDraft?.nativeElement): void {
        if (this.pushNavigation.intent) this.cancelPushNavigation();
        this.pendingDraftEdit = undefined;
        const previous = this.draftSnapshot;
        const inlineLineBreak = this.draftFormatted && hasUnsafeInlineLineBreak(previous, this.draft, edit);
        if (inlineLineBreak || (this.draftFormatted && isUnsafeFormatEdit(previous, this.draft, edit))) {
            const cursor = Math.min(textarea?.selectionStart ?? previous.length, previous.length);
            this.draft = previous;
            if (textarea) { textarea.value = previous; textarea.setSelectionRange(cursor, cursor); }
            this.sendStatus = inlineLineBreak
                ? 'Inline formatting cannot contain line breaks. Use code formatting for multiple lines.'
                : 'Formatting delimiters, required escapes, and code backticks cannot be edited. Clear the draft to start over.';
            return;
        }
        const next = this.draftFormatted ? escapeInsertedMarkup(previous, this.draft, edit) : this.draft;
        if (next !== this.draft) {
            const selectionStart = textarea?.selectionStart ?? this.draft.length;
            const selectionEnd = textarea?.selectionEnd ?? selectionStart;
            const delta = next.length - this.draft.length;
            this.draft = next;
            if (textarea) {
                textarea.value = next;
                textarea.setSelectionRange(selectionStart + delta, selectionEnd + delta);
            }
        }
        if (previous !== next || (edit && edit.start < edit.oldEnd)) {
            const preserved = updateMentionRanges(previous, next, this.draftMentions, edit);
            this.draftMentions.splice(0, this.draftMentions.length, ...preserved);
            this.draftSnapshot = next;
        }
        if (!this.draft) this.draftFormatted = false;
        this.updateMentionSuggestions();
        if (!this.selectedConversation || !this.socketReady) return;
        if (!this.draft.trim()) { this.stopTyping(); return; }
        if (!this.isTyping || Date.now() - this.lastTypingStartAt >= 1_200) {
            const sent = this.dataProvider.send({type: 'typing.start', payload: {conversation_id: this.selectedConversation.id}});
            if (sent) {
                this.isTyping = true;
                this.typingTargetConversationID = this.selectedConversation.id;
                this.lastTypingStartAt = Date.now();
            }
        }
        window.clearTimeout(this.typingTimeout);
        this.typingTimeout = window.setTimeout(() => this.stopTyping(), 2_000);
    }

    public handleMentionKeydown(event: KeyboardEvent): void {
        if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && !event.isComposing && !this.draftComposing) {
            const key = event.key.toLowerCase();
            if (key === 'b' || key === 'i') {
                event.preventDefault();
                this.applyFormat(key === 'b' ? 'bold' : 'italic');
                return;
            }
        }
        if (!this.mentionSuggestions.length) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const delta = event.key === 'ArrowDown' ? 1 : -1;
            this.activeMentionIndex = (this.activeMentionIndex + delta + this.mentionSuggestions.length) % this.mentionSuggestions.length;
        } else if (event.key === 'Escape') {
            event.preventDefault();
            this.mentionSuggestions = [];
        }
    }

    public onComposerEnter(event: Event): void {
        if (!(event instanceof KeyboardEvent)) return;
        if (event.shiftKey || event.isComposing || this.draftComposing || event.keyCode === 229) return;
        if (this.mentionSuggestions.length) {
            event.preventDefault();
            this.selectMention(this.mentionSuggestions[this.activeMentionIndex]);
        }
        else this.sendMessage(event);
    }

    public selectMention(candidate = this.mentionSuggestions[this.activeMentionIndex]): void {
        if (!candidate || this.mentionQueryStart < 0 || this.draftMentions.length >= 16) return;
        const start = this.mentionQueryStart;
        const replacement = `@${candidate.displayName}`;
        const oldDraft = this.draft;
        const oldEnd = this.mentionQueryEnd;
        const suffix = oldDraft.slice(oldEnd);
        this.draft = `${oldDraft.slice(0, start)}${replacement} ${suffix}`;
        this.onDraftChange({start, oldEnd});
        if (this.draft === oldDraft) { this.changeDetector.markForCheck(); return; }
        const range = {userId: candidate.userId, start, end: this.draft.length - suffix.length - 1};
        this.draftMentions.push(range);
        this.draftMentions.sort((first, second) => first.start - second.start);
        this.mentionSuggestions = [];
        this.mentionQueryStart = -1;
        this.changeDetector.markForCheck();
        queueMicrotask(() => {
            const textarea = this.messageDraft?.nativeElement;
            const cursor = range.end + 1;
            textarea?.focus();
            textarea?.setSelectionRange(cursor, cursor);
        });
    }

    public mentionOptionID(index: number): string { return `mention-option-${index}`; }

    protected toggleMentions(): void {
        if (this.mentionSuggestions.length) {
            this.mentionSuggestions = [];
            return;
        }
        this.messageDraft?.nativeElement.focus();
        this.updateMentionSuggestions(true);
    }

    private updateMentionSuggestions(explicit = false): void {
        const textarea = this.messageDraft?.nativeElement;
        const cursor = textarea?.selectionStart ?? this.draft.length;
        const before = this.draft.slice(0, cursor);
        const match = /(?:^|\s)@([\p{L}\p{N}_-]{0,32})$/u.exec(before);
        if ((!match && !explicit) || !this.selectedConversation || !this.profile?.id || this.draftMentions.length >= 16) {
            this.mentionSuggestions = []; this.mentionQueryStart = -1; return;
        }
        const query = match?.[1].toLocaleLowerCase() ?? '';
        this.mentionQueryStart = match ? cursor - query.length - 1 : cursor;
        this.mentionQueryEnd = explicit ? textarea?.selectionEnd ?? cursor : cursor;
        const members = this.selectedConversation.kind === 'group'
            ? this.selectedConversation.members.filter(member => member.userId !== this.profile?.id).map(member => ({userId: member.userId, displayName: member.displayName}))
            : [{userId: this.selectedConversation.otherUserId, displayName: this.selectedConversation.otherDisplayName}].filter(member => member.userId !== this.profile?.id);
        this.mentionSuggestions = members.filter(member => member.displayName.toLocaleLowerCase().includes(query));
        this.activeMentionIndex = Math.min(this.activeMentionIndex, Math.max(0, this.mentionSuggestions.length - 1));
    }

    public peerPresenceLabel(): string {
        if (!this.selectedConversation) return this.socketReady ? 'Live connection' : 'Connecting…';
        if (this.selectedConversation.kind === 'group' && this.selectedConversation.accessNeedsVerification) return 'Group access needs verification';
        if (!this.socketReady) return 'Connection unavailable';
        if (!this.presenceReady) return 'Checking presence…';
        if (this.selectedConversation.kind === 'group') {
            const count = this.selectedConversation.members.filter(member => this.isGroupMemberOnline(member)).length;
            return `${count} ${count === 1 ? 'member' : 'members'} online`;
        }
        return this.onlineUserIDs.has(this.selectedConversation.otherUserId) ? this.availabilityLabel(this.selectedConversation.otherUserId) : 'Offline';
    }

    public isSelectedUserOffline(): boolean {
        return !!this.selectedConversation && this.selectedConversation.kind === 'direct' && this.presenceReady && !this.onlineUserIDs.has(this.selectedConversation.otherUserId);
    }

    public isSelectedPresenceNeutral(): boolean {
        if (!this.selectedConversation || !this.presenceReady) return false;
        if (this.selectedConversation.kind === 'direct') return this.isSelectedUserOffline();
        if (this.selectedConversation.kind === 'group') return !this.selectedConversation.members.some(member => this.isGroupMemberOnline(member));
        return false;
    }

    public isSelectedUserTyping(): boolean {
        const selected = this.selectedConversation;
        if (!selected) return false;
        if (selected.kind !== 'group') return this.typingConversationID === selected.id;
        return selected.members.some(member => this.groupTypingTimeouts.has(member.userId));
    }

    public typingIndicatorText(): string | undefined {
        const selected = this.selectedConversation;
        if (!selected || !this.isSelectedUserTyping()) return undefined;
        if (selected.kind !== 'group') return `${selected.otherDisplayName} is typing…`;
        const names = selected.members
            .filter(member => member.userId !== this.profile?.id && this.groupTypingTimeouts.has(member.userId))
            .map(member => member.displayName.trim())
            .filter(Boolean)
            .sort((first, second) => first.localeCompare(second));
        if (names.length === 1) return `${names[0]} is typing…`;
        if (names.length === 2) return `${names[0]} and ${names[1]} are typing…`;
        if (names.length > 2) return `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]} are typing…`;
        return undefined;
    }

    public beginSearchComposition(source: 'explicit' | 'input' = 'explicit'): void {
        if (this.searchComposing) return;
        this.searchComposing = source;
        this.searchUsers();
    }

    public onSearchInput(event: Event, value: string): void {
        // An explicit session owns its commit even when an Android input reports isComposing=false.
        if (this.searchComposing === 'explicit') return;
        if (event instanceof InputEvent && event.isComposing) this.beginSearchComposition('input');
        else this.commitSearch(value);
    }

    public commitSearch(value: string): void {
        if (!this.searchComposing && value === this.searchQuery) return;
        this.searchComposing = undefined;
        this.searchQuery = value;
        this.searchUsers();
    }

    public isContact(id: string): boolean {
        return !!this.organization?.contacts().some(person => person.id === id);
    }

    public searchPersonLabel(user: UserSearchResult): string {
        return this.duplicateSearchNames.has(user.display_name.trim().toLowerCase())
            ? `${user.display_name}, ${user.email}` : user.display_name;
    }

    public searchUsers(): void {
        if (this.contactPending) {
            this.navigationIntentVersion++;
            this.contactRequest?.unsubscribe();
        }
        this.contactError = false;
        const query = this.searchQuery.trim();
        const generation = ++this.userSearchGeneration;
        this.userSearchRequest?.unsubscribe();
        this.userSearchRequest = undefined;
        this.searchResults = [];
        this.duplicateSearchNames.clear();
        if (this.searchComposing || query.length < 2) { this.searchState = 'idle'; this.changeDetector.markForCheck(); return; }
        this.searchState = 'loading';
        this.changeDetector.markForCheck();
        this.userSearchRequest = this.conversationService.searchUsers(query).subscribe({
            next: results => {
                if (generation !== this.userSearchGeneration) return;
                const seen = new Set<string>();
                for (const result of results) {
                    const name = result.display_name.trim().toLowerCase();
                    if (seen.has(name)) this.duplicateSearchNames.add(name);
                    seen.add(name);
                }
                this.searchResults = results;
                this.searchState = results.length ? 'results' : 'empty';
                this.changeDetector.markForCheck();
            },
            error: () => {
                if (generation !== this.userSearchGeneration) return;
                this.searchResults = [];
                this.searchState = 'error';
                this.changeDetector.markForCheck();
            },
        });
    }

    public startConversation(user: Pick<UserSearchResult, 'id'>, video?: boolean): void {
        if (this.searchComposing || this.contactPending || (video !== undefined && this.callEntryDisabled)) return;
        this.cancelPushNavigation();
        const intent = ++this.navigationIntentVersion;
        this.contactPending = true;
        this.contactError = false;
        this.contactRequest = this.conversationService.create(user.id).pipe(finalize(() => {
            this.contactPending = false;
            this.changeDetector.markForCheck();
        })).subscribe({next: conversation => {
            if (intent !== this.navigationIntentVersion || (video !== undefined && this.callEntryDisabled)) return;
            if (conversation.kind === 'group' || conversation.otherUserId !== user.id) {
                this.contactError = true;
                return;
            }
            const items = this.conversations.getValue();
            // Opening an existing direct conversation must not implicitly restore it.
            if (this.archiveMode === 'active' && !items.some(item => item.id === conversation.id)) this.loadActiveContact(conversation.id);
            this.organization?.reload();
            this.searchResults = [];
            this.searchQuery = '';
            this.searchState = 'idle';
            this.userSearchGeneration++;
            this.userSearchRequest?.unsubscribe();
            this.selectConversation(this.readConversation(conversation.id) ?? conversation);
            if (video !== undefined && !this.callEntryDisabled) this.startCall(video);
            this.requestPresenceRefresh();
        }, error: () => { if (intent === this.navigationIntentVersion) this.contactError = true; }});
        this.socketSubscriptions.add(this.contactRequest);
    }

    private loadActiveContact(id: string): void {
        const generation = this.conversationRefreshGeneration;
        const readVersion = ++this.readVersion;
        this.socketSubscriptions.add(this.conversationService.listDirect().subscribe({
            next: rows => {
                if (this.archiveMode !== 'active' || generation !== this.conversationRefreshGeneration) return;
                const match = rows.find(row => row.id === id);
                const current = this.conversations.value;
                if (match && !current.some(row => row.id === id)) {
                    const projected = this.mergeConversationRead(match, readVersion);
                    if (this.selectedConversation?.id === id) this.selectedConversation = projected;
                    this.conversations.next([...current, projected].sort(compareConversationActivityDescending));
                }
            },
            error: () => { /* The next chat refresh reconciles the list. */ },
        }));
    }

    public createGroup(): void {
        if (this.groupLoading) return;
        const name = this.groupName.trim();
        if (!name) { this.groupError = 'Enter a group name.'; return; }
        const eligible = new Set(this.availableContacts.map(person => person.id));
        if (this.initialMembers.size > 15 || [...this.initialMembers].some(id => !eligible.has(id))) {
            this.initialMembers.clear();
            this.groupError = 'Contacts changed. Review your selection and try again.';
            return;
        }
        this.navigationIntentVersion++;
        this.runGroupMutation(this.conversationService.createGroup(name, [...this.initialMembers]), group => {
            if (!this.upsertGroup(group)) return;
            this.groupName = '';
            this.isCreatingGroup = false;
            this.showGroupManager = true;
            this.selectConversation(group);
        }, 'Could not create the group.');
    }

    public clearGroupNameValidationError(name: string): void {
        if (name.trim() && this.groupError === 'Enter a group name.') this.groupError = '';
    }

    public openGroupCreation(): void {
        if (this.groupLoading) return;
        this.startSheet?.nativeElement.close();
        this.initialMembers.clear();
        this.closeConversation();
        this.changeSection('chats');
        this.navigationIntentVersion++;
        this.groupName = '';
        this.groupError = '';
        this.isCreatingGroup = true;
        this.changeDetector.markForCheck();
    }

    public cancelGroupCreation(): void {
        if (this.groupLoading) return;
        this.initialMembers.clear();
        this.navigationIntentVersion++;
        this.groupName = '';
        this.groupError = '';
        this.isCreatingGroup = false;
        this.changeDetector.markForCheck();
    }

    public toggleGroupManager(): void {
        this.showGroupManager = !this.showGroupManager;
        if (!this.showGroupManager) this.groupManagerTrigger?.nativeElement.focus();
        if (this.showGroupManager) {
            this.showGroupPresence = false;
            if (this.selectedConversation?.kind === 'group') this.groupName = this.selectedConversation.name;
        }
    }

    private membersOpener?: HTMLButtonElement;

    public directForMember(member: GroupMember): Conversation | undefined {
        if (!this.currentRole() || member.userId === this.profile?.id) return;
        return this.conversations.getValue().find(chat => chat.kind === 'direct' && chat.otherUserId === member.userId);
    }

    public toggleGroupPresence(opener?: HTMLButtonElement): void {
        if (this.selectedConversation?.kind !== 'group' || this.selectedConversation.accessNeedsVerification) {
            this.showGroupPresence = false;
            return;
        }
        this.showGroupPresence = !this.showGroupPresence;
        if (!this.showGroupPresence) this.membersOpener?.focus();
        if (this.showGroupPresence) {
            this.membersOpener = opener;
            queueMicrotask(() => {
                if (this.showGroupPresence) this.groupPresencePanel?.nativeElement.querySelector('button')?.focus();
            });
            this.showGroupManager = false;
            this.requestGroupPresenceRefresh();
        }
    }

    public groupPresenceMembers(): readonly GroupMember[] {
        const selected = this.selectedConversation;
        if (!selected || selected.kind !== 'group') return [];
        return [...selected.members].sort((first, second) => {
            const firstOnline = this.isGroupMemberOnline(first) ? 1 : 0;
            const secondOnline = this.isGroupMemberOnline(second) ? 1 : 0;
            if (firstOnline !== secondOnline) return secondOnline - firstOnline;
            return first.displayName.localeCompare(second.displayName);
        });
    }

    public isGroupMemberOnline(member: GroupMember): boolean {
        if (!this.presenceReady) return false;
        if (this.socketReady && this.profile?.id && member.userId === this.profile.id) return true;
        return this.onlineUserIDs.has(member.userId);
    }

    public searchGroupMembers(): void {
        const query = this.groupMemberQuery.trim();
        const generation = ++this.groupMemberSearchGeneration;
        this.groupMemberSearchRequest?.unsubscribe();
        this.groupMemberSearchRequest = undefined;
        this.selectedGroupMember = undefined;
        this.groupMemberResults = [];
        if (query.length < 2) { this.groupMemberSearchState = 'idle'; this.changeDetector.markForCheck(); return; }
        this.groupMemberSearchState = 'loading';
        this.groupMemberSearchRequest = this.conversationService.searchUsers(query).subscribe({
            next: results => {
                if (generation !== this.groupMemberSearchGeneration) return;
                this.groupMemberResults = results;
                this.groupMemberSearchState = results.length ? 'results' : 'empty';
                this.changeDetector.markForCheck();
            },
            error: () => {
                if (generation !== this.groupMemberSearchGeneration) return;
                this.groupMemberResults = [];
                this.groupMemberSearchState = 'error';
                this.changeDetector.markForCheck();
            },
        });
    }

    public selectGroupMember(user: UserSearchResult): void {
        this.selectedGroupMember = user;
        this.groupMemberQuery = user.display_name;
        this.groupMemberResults = [];
        this.groupMemberSearchState = 'idle';
        this.groupMemberSearchGeneration++;
        this.groupMemberSearchRequest?.unsubscribe();
    }

    public resetGroupMemberSearch(): void {
        this.groupMemberQuery = '';
        this.selectedGroupMember = undefined;
        this.groupMemberResults = [];
        this.groupMemberSearchState = 'idle';
        this.groupMemberSearchGeneration++;
        this.groupMemberSearchRequest?.unsubscribe();
    }

    public addGroupMember(dialog?: HTMLDialogElement): void {
        if (this.groupLoading) return;
        const group = this.selectedConversation; const user = this.selectedGroupMember;
        if (!group || group.kind !== 'group' || !user) { this.groupError = 'Choose a person from search results.'; return; }
        this.mutateGroup(this.conversationService.addGroupMember(group.id, user.id), () => {
            this.resetGroupMemberSearch();
            dialog?.close();
        });
    }
    public renameGroup(): void {
        if (this.groupLoading) return;
        const group = this.selectedConversation;
        const name = this.groupName.trim();
        if (group?.kind === 'group' && name) this.mutateGroup(this.conversationService.renameGroup(group.id, name));
    }
    private confirmGroupChange(title: string, label: string, run: (id: string) => void,
        target: 'leave' | 'delete' | {id: string; action: GroupMemberActionID}): void {
        const group = this.groupSelected;
        const actor = this.profile?.id;
        const revision = group?.membershipRevision;
        const permitted = () => {
            const current = this.groupSelected;
            if (!actor || this.profile?.id !== actor || !current || current.id !== group?.id ||
                current.membershipRevision !== revision || current.accessNeedsVerification || this.groupLoading || !this.currentRole()) return false;
            if (typeof target === 'string') return target === 'leave' || this.canDeleteGroup();
            const member = current.members.find(item => item.userId === target.id);
            return !!member && this.groupMemberActions(member).some(item => item.id === target.action);
        };
        if (!group || !permitted()) return;
        const member = typeof target === 'string' ? undefined : group.members.find(item => item.userId === target.id);
        this.ask(title, member ? `${member.displayName} · ${group.name}` : group.name, label, () => {
            if (permitted()) run(group.id);
        });
    }

    public removeGroupMember(userID: string): void {
        this.confirmGroupChange('Remove this member?', 'Remove member', id =>
            this.mutateGroup(this.conversationService.removeGroupMember(id, userID)), {id: userID, action: 'remove-member'});
    }
    public changeMemberRole(userID: string, role: GroupRole): void {
        if (this.groupLoading) return;
        const group = this.selectedConversation;
        if (group?.kind === 'group') this.mutateGroup(this.conversationService.changeGroupRole(group.id, userID, role));
    }
    public transferOwnership(userID: string): void {
        this.confirmGroupChange('Transfer ownership?', 'Transfer ownership', id =>
            this.mutateGroup(this.conversationService.transferGroupOwnership(id, userID)), {id: userID, action: 'transfer-owner'});
    }
    public leaveGroup(): void {
        this.confirmGroupChange('Leave this group?', 'Leave group', id => this.runGroupDeparture(id, this.conversationService.leaveGroup(id)), 'leave');
    }
    public deleteGroup(): void {
        this.confirmGroupChange('Delete this group for all members?', 'Delete group', id => this.runGroupDeparture(id, this.conversationService.deleteGroup(id)), 'delete');
    }

    public selectConversation(conversation: Conversation, preserveCallSurface = false): void {
        this.startSheet?.nativeElement.close();
        this.initialMembers.clear();
        if (!preserveCallSurface) this.cancelPushNavigation();
        this.changeSection('chats', true);
        this.navigationIntentVersion++;
        this.selectConversationInternal(conversation, preserveCallSurface);
    }

    private draftRecipient(chat: Conversation): string | undefined {
        if (chat.kind !== 'group') return `direct:${chat.otherUserId}`;
        if (chat.accessNeedsVerification || this.outgoingGroupNeedsVerification(chat.id) || this.clearedGroupProjections.has(chat.id)) return;
        const self = chat.members.find(member => member.userId === this.profile?.id);
        return self ? `group:${self.joinedAt}:${self.visibleFromSequence}` : undefined;
    }

    private switchDraft(next?: Conversation, discard = false): void {
        const previous = this.selectedConversation;
        const account = this.profile?.id;
        const recipient = previous && this.draftRecipient(previous);
        const target = next && this.draftRecipient(next);
        if (!discard && previous && next && previous.id === next.id && target && target === recipient) return;
        this.cancelDraftComposition();
        if (!discard && previous && account && recipient && this.draft) {
            this.parkedDrafts.set(previous.id, {
                account, recipient, body: this.draft, formatted: this.draftFormatted,
                mentions: this.draftMentions.map(mention => ({...mention})),
            });
        }
        const stored = next && this.parkedDrafts.get(next.id);
        if (next) this.parkedDrafts.delete(next.id);
        const restored = stored && stored.account === account && stored.recipient === target ? stored : undefined;
        this.draft = this.draftSnapshot = restored?.body ?? '';
        this.draftFormatted = restored?.formatted ?? false;
        this.draftMentions.splice(0, this.draftMentions.length, ...restored?.mentions ?? []);
        this.mentionQueryStart = -1;
        this.mentionSuggestions = [];
        this.formatPickerOpen = this.emojiPickerOpen = false;
        this.composerGeneration++;
        if (this.messageDraft) this.messageDraft.nativeElement.value = '';
    }

    private clearSessionDrafts(): void {
        this.parkedDrafts.clear();
        this.discardComposer();
    }

    private discardComposer(): void {
        this.switchDraft(undefined, true);
        this.clearReplies();
        this.giphyPickerOpen = false;
        this.clearGiphyPicker();
    }

    private filterDraftMentions(conversation: Conversation): void {
        const eligible = new Set(conversation.kind === 'group'
            ? conversation.members.map(member => member.userId) : [conversation.otherUserId]);
        this.draftMentions.splice(0, this.draftMentions.length, ...this.draftMentions.filter(mention =>
            mention.userId !== this.profile?.id && eligible.has(mention.userId)));
    }

    private selectConversationInternal(conversation: Conversation, preserveCallSurface: boolean, acknowledgeMisses = true): void {
        this.diagnostics?.note('chat_open');
        const authorized = conversation.kind !== 'group' || !conversation.accessNeedsVerification;
        this.receipts?.select(authorized ? conversation.id : undefined, () => this.messages);
        this.changes?.select(authorized ? conversation.id : undefined, authorized);
        const refreshing = authorized && this.selectedConversation?.id === conversation.id &&
            (this.selectedConversation.kind !== 'group' || !this.selectedConversation.accessNeedsVerification) &&
            this.messages.length > 0;
        if (!refreshing) this.resetTimeline(conversation.unreadCount);
        this.switchDraft(conversation);
        this.groupCall?.cancelDeferredIntentForConversation(conversation.id);
        this.stopTyping();
        this.clearRemoteTypingState();
        if (!preserveCallSurface) {
            this.minimizeCall(false);
            this.minimizeGroupCall(false);
        }
        const selectedConversation = {...conversation};
        if (this.selectedConversation?.id !== selectedConversation.id) { this.giphyPickerOpen = false; this.clearGiphyPicker(); this.clearReplies(); this.showGroupPresence = false; }
        this.mentionSuggestions = [];
        this.isCreatingGroup = false;
        if (selectedConversation.kind === 'group') this.groupName = selectedConversation.name;
        this.selectedConversation = selectedConversation;
        this.contactOpen = false;
        if (this.callHistory) {
            if (!authorized || !acknowledgeMisses) this.callHistory.thread.reset(authorized ? conversation.id : undefined);
            else this.callHistory.open(this.callHistory.thread, conversation.id);
        }
        this.preserveHistoryScroll = undefined;
        this.historyLoadError = false;
        this.historyPullRefreshing = false;
        this.historyPullError = false;
        this.filterDraftMentions(selectedConversation);
        this.showDepartedGroupStatus = false;
        if (selectedConversation.kind === 'group' && selectedConversation.accessNeedsVerification) {
            this.clearReplies();
            this.messages = [];
            this.showDepartedGroupStatus = true;
            this.groupAccess.verifyQuarantined(selectedConversation.id, this.groupAccessContext(selectedConversation.id));
            this.changeDetector.markForCheck();
            return;
        }
        if (selectedConversation.kind === 'group') this.groupAccess.markAuthorized(selectedConversation.id, selectedConversation.membershipRevision);
        if (selectedConversation.kind === 'group') this.requestGroupPresenceRefresh();
        this.notifications?.setSelectedConversationID?.(conversation.id);
        window.localStorage.setItem(this.selectedConversationKey, conversation.id);
        this.conversations.next(this.conversations.getValue().map(item => item.id === conversation.id ? selectedConversation : item));
        if (!refreshing) {
            this.messages = [...this.outgoingMessages.values()]
                .filter(outgoing => outgoing.message.conversationId === conversation.id)
                .map(outgoing => this.outgoingRow(outgoing));
            this.historyCursor = undefined;
        }
        this.loadHistory();
        if (this.connectionState === 'recovering' && !this.recoveryWaitingForConversationSnapshot) this.reconcileSelectedConversation();
    }

    public closeConversation(trackNavigationIntent = true, discardDraft = false): void {
        this.receipts?.select();
        this.changes?.select();
        this.resetTimeline(0);
        this.switchDraft(undefined, discardDraft);
        this.minimizeGroupCall(false);
        this.minimizeCall(false);
        this.clearReplies();
        this.giphyPickerOpen = false;
        this.clearGiphyPicker();
        if (trackNavigationIntent) {
            this.cancelPushNavigation();
            this.navigationIntentVersion++;
        }
        this.showDepartedGroupStatus = false;
        this.showGroupPresence = false;
        this.stopTyping();
        this.clearRemoteTypingState();
        this.historyLoadID++;
        this.preserveHistoryScroll = undefined;
        this.historyPullRefreshing = false;
        this.historyLoadError = false;
        this.historyPullError = false;
        this.selectedConversation = undefined;
        this.callHistory?.thread.reset();
        this.notifications?.setSelectedConversationID?.(undefined);
        this.messages = [];
        this.historyCursor = undefined;
        this.isHistoryLoading = false;
        this.recoveryGeneration += 1;
        window.localStorage.removeItem(this.selectedConversationKey);
        if (this.connectionState === 'recovering' && !this.recoveryWaitingForConversationSnapshot) this.dataProvider.finishRecovery();
    }

    public sendMessage(event?: Event): void {
        event?.preventDefault();
        if (this.draftComposing) { this.sendStatus = 'Finish composing text before sending.'; return; }
        const conversation = this.selectedConversation;
        const originalDraft = this.draft;
        const body = originalDraft.trim();
        if (!conversation) {
            this.sendStatus = 'Select a conversation before sending.';
            return;
        }
        if (!body) {
            this.sendStatus = 'Write a message before sending.';
            return;
        }
        if (new TextEncoder().encode(body).length > 4096) {
            this.sendStatus = 'Message exceeds the 4096 UTF-8 byte limit. Shorten it before sending.';
            return;
        }
        if (!this.socketReady) {
            this.sendStatus = 'Secure connection is not ready. Wait a moment and try again.';
            return;
        }
        if (conversation.kind === 'group' && (conversation.accessNeedsVerification || this.outgoingGroupNeedsVerification(conversation.id))) {
            this.sendStatus = 'Verify your group membership before sending.';
            return;
        }
        if (this.outgoingMessages.size >= MAX_OUTGOING_MESSAGES) {
            this.sendStatus = 'Earlier messages are still waiting for delivery. Try again after they are confirmed.';
            return;
        }
        const clientMessageId = createRandomID();
        this.filterDraftMentions(conversation);
        const trimOffset = /^\s*/u.exec(originalDraft)?.[0].length || 0;
        const mentions = this.draftMentions.filter(mention => mention.start >= trimOffset && mention.end <= trimOffset + body.length).map(mention => ({...mention, start: mention.start - trimOffset, end: mention.end - trimOffset}));
        if (this.replyTarget && !this.canActOnMessage(this.replyTarget)) {
            this.replyTarget = undefined;
            this.sendStatus = 'The original message is unavailable. Review your draft before sending.';
            return;
        }
        const targetID = this.replyTarget?.id;
        const bodyFormat = this.draftFormatted ? 'basic_v1' as const : undefined;
        const command = toMessageSendEvent(createRandomID(), conversation.id, clientMessageId, body, mentions, targetID, bodyFormat);
        if (!isValidMessageSendEvent(command)) {
            this.sendStatus = 'Check the reply target and mentions before sending.';
            return;
        }
        this.stopTyping();
        const message: Message = {id: `pending:${clientMessageId}`, conversationId: conversation.id, senderId: this.profile?.id || '', clientMessageId,
            sequence: 0, body, contentType: 'text', ...(bodyFormat ? {bodyFormat} : {}), ...(targetID ? {replyToMessageId: targetID} : {}),
            ...(mentions.length ? {mentions} : {}), createdAt: new Date().toISOString()};
        const outgoing: OutgoingMessage = {message, command, group: conversation.kind === 'group', uncertain: false, retryAt: 0, unansweredAttempts: 0};
        this.outgoingMessages.set(clientMessageId, outgoing);
        this.diagnostics?.note('send');
        if (!this.pumpOutgoingMessages()) {
            this.outgoingMessages.delete(clientMessageId);
            this.socketReady = false;
            this.sendStatus = 'Secure connection was lost. Refresh to reconnect.';
            this.changeDetector.markForCheck();
            return;
        }
        this.messages = [...this.messages, this.outgoingRow(outgoing)];
        this.replyTarget = undefined;
        this.loadReplyQuotes();
        this.sendStatus = this.outgoingResumeAt > Date.now() ? 'Message delivery delayed. It will retry automatically.' : '';
        this.draft = '';
        this.draftFormatted = false;
        this.draftSnapshot = '';
        this.draftMentions.splice(0);
        this.mentionSuggestions = [];
        this.scrollToLatest();
        this.changeDetector.markForCheck();
    }

    public handleSocketEvent(event: MessageSocketEvent): void {
        if (event.type === 'call.recovered') {
            if (!this.pendingPushRecoveryRequest || event.request_id !== this.pendingPushRecoveryRequest || this.pendingPushRequestGeneration !== this.pushIntentGeneration) return;
            this.pendingPushRecoveryRequest = undefined;
            this.pendingPushRequestGeneration = undefined;
            if ('call' in event.payload && event.payload.status === 'ringing') {
                const recoveredCall = event.payload.call;
                const callMatchesIntent = recoveredCall.call_id === this.pendingPushRecoveryCallID && recoveredCall.conversation_id === this.pendingPushRecoveryConversationID;
                this.pendingPushRecoveryCallID = undefined;
                this.pendingPushRecoveryConversationID = undefined;
                const conversation = callMatchesIntent ? this.conversations.getValue().find(item => item.id === recoveredCall.conversation_id && item.kind === 'direct') : undefined;
                if (conversation && (!this.profile?.id || recoveredCall.caller_id !== this.profile.id) && Date.parse(recoveredCall.expires_at) > Date.now()) {
                    this.call.showRecoveredRinging(recoveredCall.call_id, conversation.id, recoveredCall.caller_id, recoveredCall.video === true);
                    this.selectConversation(conversation, true);
                    this.pushCallNotice = 'A call is still ringing. Choose Accept if you want to answer.';
                } else this.pushCallNotice = 'This call is no longer available.';
            } else this.pushCallNotice = 'This call has ended or is no longer available.';
            this.pendingPushRecoveryCallID = undefined;
            this.pendingPushRecoveryConversationID = undefined;
            this.changeDetector.markForCheck();
            return;
        }
        if (event.type === 'call.rejected' && this.pendingPushRecoveryRequest === event.request_id && this.pendingPushRequestGeneration === this.pushIntentGeneration) {
            this.pendingPushRecoveryRequest = undefined;
            this.pendingPushRequestGeneration = undefined;
            this.pendingPushRecoveryCallID = undefined;
            this.pendingPushRecoveryConversationID = undefined;
            this.pushCallNotice = 'This call is no longer available.';
            this.changeDetector.markForCheck();
            return;
        }
        if (event.type === 'group.call.discovered' && this.pendingPushGroupDiscover === event.request_id && this.pendingPushRequestGeneration === this.pushIntentGeneration) {
            this.pendingPushGroupDiscover = undefined;
            this.pendingPushRequestGeneration = undefined;
            const room = event.payload.room;
            const expectedConversationID = this.pendingPushGroupConversationID;
            this.pendingPushGroupConversationID = undefined;
            const matchingConversation = expectedConversationID !== undefined && this.conversations.getValue().some(item => item.id === expectedConversationID && item.kind === 'group');
            const discoveredRoomMatches = room !== null && expectedConversationID !== undefined &&
                event.payload.conversation_id === expectedConversationID && room.conversation_id === expectedConversationID;
            this.pushCallNotice = matchingConversation && discoveredRoomMatches && (room.status === 'ringing' || room.status === 'active')
                ? 'A group call is available. Join from the selected conversation if you choose.'
                : 'This group call is no longer available.';
            this.changeDetector.markForCheck();
            return;
        }
        if (event.type === 'call.incoming') {
            this.receipts?.close();
            this.changes?.close();
            this.selectIncomingCallConversation(event.payload.conversation_id);
            this.changeDetector.markForCheck();
            return;
        }
        if (event.type === 'message.changed') {
            if (event.payload.conversation_id === this.selectedConversation?.id) this.changes?.refresh();
            return;
        }
        if (event.type === 'conversation.created') {
            const id = event.payload.conversation_id;
            this.refreshConversations();
            if (!this.isKnownDirectConversation(id)) this.groupAccess.conversationCreated(id, this.groupAccessContext(id));
            this.requestPresenceRefresh();
            return;
        }
        if (event.type === 'group.membership.changed') {
            const groupID = event.payload.conversation_id;
            // Only accepted revisions produce quarantine/removal outcomes.
            // A replayed event must not reset the current receipt projection.
            this.groupAccess.membershipChanged(groupID, event.payload.membership_revision, event.payload.deleted, this.groupAccessContext(groupID));
            return;
        }
        if (event.type === 'conversation.read') {
            if (event.payload.user_id === this.profile?.id) {
                this.confirmConversationRead(event.payload.conversation_id, event.payload.sequence);
            } else if (this.conversations.getValue().some(item => item.id === event.payload.conversation_id && item.kind !== 'group' && item.otherUserId === event.payload.user_id)) {
                const sequence = this.peerReadSequences.get(event.payload.conversation_id) || 0;
                if (event.payload.sequence > sequence) this.peerReadSequences.set(event.payload.conversation_id, event.payload.sequence);
            } else if (event.payload.visible_from_sequence !== undefined) {
                const wireCursor = {user_id: event.payload.user_id, sequence: event.payload.sequence, visible_from_sequence: event.payload.visible_from_sequence};
                const cursor = toGroupPeerReadCursor(wireCursor);
                const candidate = this.conversations.getValue().find(item => item.id === event.payload.conversation_id) || (this.selectedConversation?.id === event.payload.conversation_id ? this.selectedConversation : undefined);
                const group = candidate?.kind === 'group' ? candidate : undefined;
                if (cursor && group) this.groupReads.apply(group, cursor, this.profile?.id, 'realtime');
            }
            this.changeDetector.markForCheck();
            return;
        }
        if (event.type === 'conversation.reconciled') {
            this.applyReconciliation(event);
            return;
        }
        if (event.type === 'presence.snapshot') {
            this.peerStates = {...event.payload.states};
            this.onlineUserIDs = new Set(event.payload.user_ids);
            this.presenceReady = true;
            this.changeDetector.markForCheck();
            return;
        }
        if (event.type === 'presence.changed') {
            if (event.payload.state) this.peerStates[event.payload.user_id] = event.payload.state;
            else delete this.peerStates[event.payload.user_id];
            const next = new Set(this.onlineUserIDs);
            if (event.payload.online) next.add(event.payload.user_id);
            else next.delete(event.payload.user_id);
            this.onlineUserIDs = next;
            this.changeDetector.markForCheck();
            return;
        }
        if (event.type === 'typing.started') {
            const selected = this.selectedConversation;
            if (!selected || event.payload.conversation_id !== selected.id) return;
            if (selected.kind === 'group') {
                const member = selected.members.find(candidate => candidate.userId === event.payload.user_id);
                if (!member || member.userId === this.profile?.id) return;
                window.clearTimeout(this.groupTypingTimeouts.get(member.userId));
                const timeout = window.setTimeout(() => {
                    if (this.selectedConversation?.id !== selected.id) return;
                    this.groupTypingTimeouts.delete(member.userId);
                    this.changeDetector.markForCheck();
                }, 5_000);
                this.groupTypingTimeouts.set(member.userId, timeout);
            } else if (event.payload.user_id === selected.otherUserId) {
                this.typingConversationID = selected.id;
                window.clearTimeout(this.remoteTypingTimeout);
                this.remoteTypingTimeout = window.setTimeout(() => {
                    this.typingConversationID = undefined;
                    this.changeDetector.markForCheck();
                }, 5_000);
            }
            this.changeDetector.markForCheck();
            return;
        }
        if (event.type === 'typing.stopped') {
            const selected = this.selectedConversation;
            if (!selected || event.payload.conversation_id !== selected.id) return;
            if (selected.kind === 'group') {
                const member = selected.members.find(candidate => candidate.userId === event.payload.user_id);
                if (member && member.userId !== this.profile?.id) {
                    const timeout = this.groupTypingTimeouts.get(member.userId);
                    if (timeout === undefined) return;
                    window.clearTimeout(timeout);
                    this.groupTypingTimeouts.delete(member.userId);
                    this.changeDetector.markForCheck();
                }
                return;
            }
            if (event.payload.user_id === selected.otherUserId && this.typingConversationID === selected.id) {
                this.typingConversationID = undefined;
                window.clearTimeout(this.remoteTypingTimeout);
                this.changeDetector.markForCheck();
            }
            return;
        }
        if (event.type === 'message.rejected') {
            const reconciliation = this.reconciliationRequest;
            if (reconciliation && event.request_id === reconciliation.requestID) {
                this.reconciliationRequest = undefined;
                const recoveryConversationID = reconciliation.generation === this.recoveryGeneration ? reconciliation.conversationID : undefined;
                this.loadHistory(undefined, false, undefined, recoveryConversationID);
                this.changeDetector.markForCheck();
                return;
            }
            if (event.request_id) this.rejectOutgoingMessage(event.request_id, event.payload.error);
            return;
        }
        if (event.type !== 'message.accepted' && event.type !== 'message.created') return;
        const received = toMessage(event.payload);
        if (!received) return;
        const message = this.changes?.current(received) ?? received;
        // An acknowledgement may arrive after its attempt timed out. The original client message ID
        // and conversation still identify the stored command, even when a newer attempt is in flight.
        const settledRow = event.type === 'message.accepted' || this.isOwnMessage(message) ? this.settleOutgoingMessage(message) : undefined;
        if (settledRow) this.pumpOutgoingMessages();
        const incoming = event.type === 'message.created' && !this.isOwnMessage(message);
        if (!this.selectedConversation || message.conversationId !== this.selectedConversation.id) {
            this.observeConversationMessage(message, incoming);
            this.projectConversationRead(message.conversationId);
            this.receipts?.applied([message], this.profile?.id);
            this.changeDetector.markForCheck();
            return;
        }
        if (this.selectedConversation.kind === 'group' && this.selectedConversation.accessNeedsVerification) return;
        const pendingIndex = settledRow === undefined ? -1 : this.messages.findIndex(item => item.id === settledRow);
        const alreadyDisplayed = this.messages.some(item => item.id === message.id);
        if (pendingIndex >= 0) {
            this.messages = alreadyDisplayed
                ? this.messages.filter((_, index) => index !== pendingIndex)
                : this.messages.map((item, index) => index === pendingIndex ? message : item);
        } else if (!alreadyDisplayed) {
            this.messages = [...this.messages, message];
        }
        if (settledRow && this.messages.some(row => row.id === settledRow && row.pending)) {
            this.diagnostics?.beginAttempt()('message_send', 'pending_after_ack');
        }
        this.loadReplyQuotes();
        this.observeConversationMessage(message, incoming);
        this.receipts?.applied([message], this.profile?.id);
        if (incoming && !alreadyDisplayed) this.markSelectedConversationRead(false);
        this.projectConversationRead(message.conversationId, true);
        this.changeDetector.markForCheck();
        if (!this.awayFromLatest) this.scrollToLatest();
    }

    private beginConversationSnapshot(): number {
        const generation = ++this.conversationRefreshGeneration;
        this.conversationSnapshot.unsubscribe();
        this.conversationSnapshot = new Subscription();
        return generation;
    }

    private retryConversationSnapshot(retry: () => void): void {
        this.conversationSnapshot.add(timer(250).subscribe(retry));
    }

    private refreshConversations(): void {
        const generation = this.beginConversationSnapshot();
        if (this.initialConversationLoadState !== 'ready') this.initialConversationLoadState = 'pending';
        this.cancelGroupPageRequest();
        this.groupPageLoading = false;
        this.groupSnapshotLoading = true;
        this.refreshConversationsAttempt(generation, 2);
    }

    public retryConnection(): void {
        this.dataProvider.retryNow();
    }

    public refreshChats(): void {
        this.pwa?.checkForUpdate?.();
        if (!this.refreshCue) {
            this.refreshCue = true;
            this.socketSubscriptions.add(timer(550).subscribe(() => {
                this.refreshCue = false;
                this.changeDetector.markForCheck();
            }));
        }
        this.pullRefreshing = true;
        this.pullRefreshError = false;
        this.groupAccess.retryQuarantined();
        this.refreshConversations();
    }

    public refreshSelectedHistory(): void {
        if (!this.selectedConversation || this.isHistoryLoading || (this.selectedConversation.kind === 'group' && this.selectedConversation.accessNeedsVerification)) return;
        const historyElement = this.messageHistory?.nativeElement;
        this.preserveHistoryScroll = historyElement ? {conversationID: this.selectedConversation.id, scrollTop: historyElement.scrollTop, scrollHeight: historyElement.scrollHeight} : undefined;
        this.historyLoadError = false;
        this.historyPullRefreshing = true;
        this.historyPullError = false;
        this.loadHistory();
    }

    public retrySelectedHistoryLoad(): void {
        if (!this.selectedConversation || this.isHistoryLoading || (this.selectedConversation.kind === 'group' && this.selectedConversation.accessNeedsVerification)) return;
        this.historyLoadError = false;
        this.loadHistory();
    }

    public retryConversationUpdates(): void {
        if (this.changes?.failed()) this.changes.refresh();
        const calls = this.callHistory?.thread;
        if (calls?.failed()) calls.load();
    }

    public retryConversationList(): void {
        this.isLoading = true;
        this.conversationsError = false;
        if (this.initialConversationLoadState === 'ready') this.refreshConversations();
        else this.startInitialConversationLoad(2);
    }

    public canLoadMoreGroups(): boolean { return this.groupNextCursor !== null; }
    public get groupsExhausted(): boolean { return this.groupPageLoaded && this.groupNextCursor === null && this.conversations.getValue().some(item => item.kind === 'group'); }

    public groupRefreshStatusVisible(): boolean {
        const groupID = this.groupMembershipRefreshErrorConversationID;
        return this.groupAccess.hasQuarantinedGroups || (!!groupID && this.selectedConversation?.id === groupID && this.selectedConversation.kind === 'group');
    }

    public get departedGroupRefreshFailed(): boolean {
        return this.groupAccess.hasFailedQuarantines;
    }

    public get departedGroupRefreshPending(): boolean {
        return this.groupAccess.hasQuarantinedGroups && !this.departedGroupRefreshFailed;
    }

    private currentGroupProjection(groupID: string): GroupConversation | undefined {
        const listed = this.conversations.getValue().find(item => item.id === groupID);
        if (listed?.kind === 'group') return listed;
        if (this.selectedConversation?.id === groupID && this.selectedConversation.kind === 'group') return this.selectedConversation;
        return this.organization?.missingGroups().find(group => group.id === groupID);
    }

    private completeRecoveryAfterConversationLoad(): void {
        if (!this.recoveryWaitingForConversationSnapshot || this.initialConversationLoadState !== 'ready') return;
        this.recoveryWaitingForConversationSnapshot = false;
        if (this.selectedConversation) this.reconcileSelectedConversation();
        else this.dataProvider.finishRecovery();
    }

    private completeInitialConversationLoad(conversations: Conversation[]): void {
        if (!this.selectedConversation && this.navigationIntentVersion === 0) this.restoreSelectedConversation(conversations);
        this.selectPendingIncomingCallConversation(true);
        this.initialConversationLoadState = 'ready';
        this.applyPushIntentIfReady();
    }

    private failConversationLoadRecovery(): void {
        if (this.initialConversationLoadState !== 'ready') {
            this.initialConversationLoadState = 'failed';
            this.conversationsError = true;
        }
        if (this.recoveryWaitingForConversationSnapshot) this.dataProvider.failRecovery();
    }

    private startInitialConversationLoad(retriesRemaining: number): void {
        if (this.initialConversationLoadState !== 'ready') this.initialConversationLoadState = 'pending';
        this.cancelGroupPageRequest();
        this.groupSnapshotLoading = false;
        this.pullRefreshing = false;
        this.loadInitialConversations(this.beginConversationSnapshot(), retriesRemaining);
    }

    private loadInitialConversations(generation: number, retriesRemaining: number, projectionGeneration = this.groupAccess.projectionGeneration): void {
        const readVersion = ++this.readVersion;
        this.conversationSnapshot.add(this.homeSnapshot().subscribe({
            next: snapshot => {
                const conversations = [...snapshot.direct, ...snapshot.groups.items];
                if (generation !== this.conversationRefreshGeneration) return;
                if (projectionGeneration !== this.groupAccess.projectionGeneration) {
                    this.loadInitialConversations(generation, retriesRemaining);
                    return;
                }
                if (conversations.length === 0 && retriesRemaining > 0) {
                    this.retryConversationSnapshot(() => this.loadInitialConversations(generation, retriesRemaining - 1));
                    return;
                }
                this.groupNextCursor = snapshot.groups.nextCursor;
                this.groupPageError = false;
                this.groupPageLoaded = true;
                const projectedConversations = this.mergeConversationSnapshot(conversations, false, readVersion);
                this.isLoading = false;
                this.conversationsError = false;
                this.conversations.next(projectedConversations);
                this.completeInitialConversationLoad(projectedConversations);
                if (generation === this.conversationRefreshGeneration) this.completeRecoveryAfterConversationLoad();
                this.changeDetector.markForCheck();
            },
            error: () => {
                if (generation !== this.conversationRefreshGeneration) return;
                if (retriesRemaining > 0) {
                    this.retryConversationSnapshot(() => this.loadInitialConversations(generation, retriesRemaining - 1));
                    return;
                }
                this.isLoading = false;
                this.conversationsError = true;
                this.failConversationLoadRecovery();
                this.changeDetector.markForCheck();
            },
        }));
    }

    private applyPushIntentIfReady(): void {
        const intent = this.pushNavigation.intent;
        if (!intent || this.initialConversationLoadState !== 'ready') return;
        const conversation = this.conversations.getValue().find(item => item.id === intent.conversationID);
        if (!conversation) {
            const loadGeneration = this.pushNavigation.beginLookup(intent);
            if (loadGeneration === undefined) return;
            const request = this.conversationService.getGroup(intent.conversationID).subscribe({
                next: group => {
                    if (!this.pushNavigation.isCurrent(intent, loadGeneration)) return;
                    this.pushNavigation.lookupComplete();
                    if (group.id !== intent.conversationID) {
                        this.pushNavigation.finish();
                        this.pushCallNotice = 'This notification is no longer available.';
                        this.changeDetector.markForCheck();
                        return;
                    }
                    this.conversations.next([...this.conversations.getValue().filter(item => item.id !== group.id), group]);
                    this.applyPushIntentIfReady();
                },
                error: (error: unknown) => {
                    if (!this.pushNavigation.isCurrent(intent, loadGeneration)) return;
                    // A group-detail 404 is not proof that an authorized direct
                    // conversation is unavailable: direct conversations may be archived.
                    if (intent.kind === 'message' && error instanceof GroupProjectionNotFoundError) {
                        this.recoverArchivedDirectPushIntent(intent, loadGeneration);
                        return;
                    }
                    this.pushNavigation.finish();
                    this.pushCallNotice = 'This notification is no longer available.';
                    this.changeDetector.markForCheck();
                },
            });
            this.listRequests.add(request);
            return;
        }
        if (intent.kind !== 'message' && !this.socketReady) {
            this.selectConversation(conversation, true);
            return;
        }
        this.pushNavigation.finish();
        if (conversation.kind === 'group' && conversation.accessNeedsVerification) {
            this.pushCallNotice = 'This notification is no longer available.';
            this.changeDetector.markForCheck();
            return;
        }
        this.pendingPushMessageID = intent.kind === 'message' ? intent.messageID : undefined;
        this.selectConversation(conversation, true);
        if (intent.kind === 'message') return;
        if (intent.kind === 'direct-call') {
            if (conversation.kind !== 'direct') {
                this.pushCallNotice = 'This call is no longer available.';
                this.changeDetector.markForCheck();
                return;
            }
            const requestID = createRandomID();
            this.pendingPushRecoveryRequest = requestID;
            this.pendingPushRequestGeneration = this.pushIntentGeneration;
            this.pendingPushRecoveryCallID = intent.callID;
            this.pendingPushRecoveryConversationID = intent.conversationID;
            if (!this.dataProvider.send({type: 'call.recover', request_id: requestID, payload: {call_id: intent.callID, supports_video: true}})) {
                this.pendingPushRecoveryRequest = undefined;
                this.pendingPushRequestGeneration = undefined;
                this.pendingPushRecoveryCallID = undefined;
                this.pendingPushRecoveryConversationID = undefined;
                this.pushCallNotice = 'Could not check this call. Try again from Zwei.';
            }
            this.changeDetector.markForCheck();
            return;
        }
        if (conversation.kind !== 'group') {
            this.pushCallNotice = 'This group call is no longer available.';
            this.changeDetector.markForCheck();
            return;
        }
        const requestID = createRandomID();
        this.pendingPushGroupDiscover = requestID;
        this.pendingPushRequestGeneration = this.pushIntentGeneration;
        this.pendingPushGroupConversationID = conversation.id;
        if (!this.dataProvider.send({type: 'group.call.discover', request_id: requestID, payload: {conversation_id: conversation.id}})) {
            this.pendingPushGroupDiscover = undefined;
            this.pendingPushRequestGeneration = undefined;
            this.pendingPushGroupConversationID = undefined;
            this.pushCallNotice = 'Could not check this group call. Try again from Zwei.';
        }
        this.changeDetector.markForCheck();
    }

    private recoverArchivedDirectPushIntent(intent: PushClickIntent, loadGeneration: number): void {
        const request = this.conversationService.listDirect(true).subscribe({
            next: archivedDirect => {
                if (!this.pushNavigation.isCurrent(intent, loadGeneration)) return;
                const conversation = archivedDirect.find(item => item.id === intent.conversationID && item.kind !== 'group');
                if (!conversation) {
                    this.pushNavigation.finish();
                    this.pushCallNotice = 'This notification is no longer available.';
                    this.changeDetector.markForCheck();
                    return;
                }
                this.pushNavigation.lookupComplete();
                if (this.archiveMode !== 'archived') this.changeArchiveMode('archived', false, true);
                else this.startInitialConversationLoad(0);
            },
            error: () => {
                if (!this.pushNavigation.isCurrent(intent, loadGeneration)) return;
                this.pushNavigation.finish();
                this.pushCallNotice = 'This notification is no longer available.';
                this.changeDetector.markForCheck();
            },
        });
        this.listRequests.add(request);
    }

    private clearPendingPushCallRequests(): void {
        this.pendingPushRecoveryRequest = undefined;
        this.pendingPushRecoveryCallID = undefined;
        this.pendingPushRecoveryConversationID = undefined;
        this.pendingPushGroupDiscover = undefined;
        this.pendingPushGroupConversationID = undefined;
        this.pendingPushRequestGeneration = undefined;
    }

    private refreshConversationsForRecovery(): void {
        this.recoveryGeneration++;
        this.cancelGroupPageRequest();
        this.groupSnapshotLoading = true;
        this.refreshConversationsForRecoveryAttempt(this.beginConversationSnapshot(), 2);
    }

    private refreshConversationsForRecoveryAttempt(generation: number, retriesRemaining: number, projectionGeneration = this.groupAccess.projectionGeneration): void {
        if (this.connectionState !== 'recovering' && this.connectionState !== 'ready') return;
        const readVersion = ++this.readVersion;
        this.conversationSnapshot.add(this.homeSnapshot().subscribe({
            next: snapshot => {
                const conversations = [...snapshot.direct, ...snapshot.groups.items];
                if (generation !== this.conversationRefreshGeneration || (this.connectionState !== 'recovering' && this.connectionState !== 'ready')) return;
                if (projectionGeneration !== this.groupAccess.projectionGeneration) {
                    this.refreshConversationsForRecoveryAttempt(generation, retriesRemaining);
                    return;
                }
                if (conversations.length === 0 && retriesRemaining > 0) {
                    this.retryConversationSnapshot(() => this.refreshConversationsForRecoveryAttempt(generation, retriesRemaining - 1));
                    return;
                }
                this.groupNextCursor = snapshot.groups.nextCursor;
                this.groupSnapshotLoading = false;
                this.isLoading = false;
                this.pullRefreshing = false;
                this.pullRefreshError = false;
                this.groupPageError = false;
                this.groupPageLoaded = true;
                this.conversationsError = false;
                const projectedConversations = this.mergeConversationSnapshot(conversations, true, readVersion);
                this.conversations.next(projectedConversations);
                const completesStartup = this.initialConversationLoadState !== 'ready';
                if (!completesStartup) {
                    this.restoreSelectedConversation(projectedConversations);
                    this.selectPendingIncomingCallConversation(true);
                }
                if (this.selectedConversation) {
                    const selected = projectedConversations.find(item => item.id === this.selectedConversation?.id);
                    if (selected) this.selectedConversation = selected;
                    else this.closeConversation(true, true);
                }
                if (completesStartup) this.completeInitialConversationLoad(projectedConversations);
                if (generation === this.conversationRefreshGeneration) this.completeRecoveryAfterConversationLoad();
                this.changeDetector.markForCheck();
            },
            error: () => {
                if (generation !== this.conversationRefreshGeneration) return;
                this.groupSnapshotLoading = false;
                this.isLoading = false;
                this.pullRefreshing = false;
                this.failConversationLoadRecovery();
                this.changeDetector.markForCheck();
            },
        }));
    }

    private reconcileSelectedConversation(generation = this.recoveryGeneration, afterSequence?: number): void {
        const conversation = this.selectedConversation;
        if (!conversation || this.connectionState !== 'recovering') return;
        if (conversation.kind === 'group' && conversation.accessNeedsVerification) {
            this.dataProvider.finishRecovery();
            return;
        }
        const cursor = afterSequence ?? Math.max(0, ...this.messages.filter(message => !message.pending && message.conversationId === conversation.id).map(message => message.sequence));
        const requestID = createRandomID();
        this.recoveryGeneration = generation;
        this.reconciliationRequest = {generation, requestID, conversationID: conversation.id};
        if (!this.dataProvider.recover(conversation.id, cursor, requestID)) {
            this.reconciliationRequest = undefined;
            this.dataProvider.failRecovery();
            return;
        }
    }

    private reconciliationRequest?: {generation: number; requestID: string; conversationID: string};

    private applyReconciliation(event: Extract<MessageSocketEvent, {type: 'conversation.reconciled'}>): void {
        const request = this.reconciliationRequest;
        if (!request || request.requestID !== event.request_id || request.generation !== this.recoveryGeneration || request.conversationID !== this.selectedConversation?.id || event.payload.conversation_id !== request.conversationID) return;
        if (this.selectedConversation?.kind === 'group' && this.selectedConversation.accessNeedsVerification) {
            this.reconciliationRequest = undefined;
            return;
        }
        this.reconciliationRequest = undefined;
        const messages = event.payload.messages.map(toMessage).filter((message): message is Message => message !== null);
        this.messages = this.mergeHistoryMessages(messages);
        this.changes?.refresh();
        this.receipts?.applied(messages, this.profile?.id);
        this.loadReplyQuotes(true, messages);
        this.historyCursor = event.payload.has_more ? String(event.payload.next_after_sequence) : undefined;
        this.confirmConversationRead(request.conversationID, event.payload.own_read_sequence, false);
        for (const message of messages) this.observeConversationMessage(message, !this.isOwnMessage(message));
        this.projectConversationRead(request.conversationID);
        const reconciledConversation = this.conversations.getValue().find(item => item.id === request.conversationID) || this.selectedConversation;
        if (reconciledConversation?.kind === 'group') {
            for (const wireCursor of event.payload.peer_read_cursors || []) {
                const cursor = toGroupPeerReadCursor(wireCursor);
                if (cursor) this.groupReads.apply(reconciledConversation, cursor, this.profile?.id, 'realtime');
            }
        } else {
            this.peerReadSequences.set(request.conversationID, Math.max(this.peerReadSequences.get(request.conversationID) ?? 0, event.payload.peer_read_sequence));
        }
        this.changeDetector.markForCheck();
        if (!this.awayFromLatest) this.scrollToLatest();
        if (event.payload.has_more) {
            this.reconcileSelectedConversation(request.generation, event.payload.next_after_sequence);
        }
    }

    private clearRemoteTypingState(): void {
        this.typingConversationID = undefined;
        window.clearTimeout(this.remoteTypingTimeout);
        this.remoteTypingTimeout = undefined;
        for (const timeout of this.groupTypingTimeouts.values()) window.clearTimeout(timeout);
        this.groupTypingTimeouts.clear();
    }

    private pruneGroupTypingUsers(group: GroupConversation): void {
        const memberIDs = new Set(group.members.map(member => member.userId));
        for (const [userID, timeout] of this.groupTypingTimeouts) {
            if (memberIDs.has(userID) && userID !== this.profile?.id) continue;
            window.clearTimeout(timeout);
            this.groupTypingTimeouts.delete(userID);
        }
    }

    private clearEphemeralRecoveryState(): void {
        this.socketError = false;
        this.socketReady = false;
        this.presenceReady = false;
        this.onlineUserIDs = new Set<string>();
        this.clearRemoteTypingState();
    }

    private refreshConversationsAttempt(generation: number, retriesRemaining: number, projectionGeneration = this.groupAccess.projectionGeneration): void {
        const readVersion = ++this.readVersion;
        this.conversationSnapshot.add(this.homeSnapshot().subscribe({
            next: snapshot => {
                const conversations = [...snapshot.direct, ...snapshot.groups.items];
                if (generation !== this.conversationRefreshGeneration) return;
                if (projectionGeneration !== this.groupAccess.projectionGeneration) {
                    this.refreshConversationsAttempt(generation, retriesRemaining, this.groupAccess.projectionGeneration);
                    return;
                }
                this.groupNextCursor = snapshot.groups.nextCursor;
                this.groupSnapshotLoading = false;
                this.isLoading = false;
                this.pullRefreshing = false;
                this.pullRefreshError = false;
                this.groupPageError = false;
                this.groupPageLoaded = true;
                this.conversationsError = false;
                const projectedConversations = this.mergeConversationSnapshot(conversations, true, readVersion);
                this.conversations.next(projectedConversations);
                const selected = this.selectedConversation;
                const refreshedSelected = selected
                    ? projectedConversations.find(conversation => conversation.id === selected.id && conversation.kind === selected.kind)
                    : undefined;
                if (refreshedSelected) {
                    if (refreshedSelected.kind === 'group' && selected?.kind === 'group' &&
                        refreshedSelected.membershipRevision !== selected.membershipRevision) this.recheckReceipts(refreshedSelected);
                    this.selectedConversation = refreshedSelected;
                    if (refreshedSelected.kind === 'group' && refreshedSelected.accessNeedsVerification) {
                        this.messages = [];
                        this.historyCursor = undefined;
                        this.showGroupManager = false;
                    } else if (refreshedSelected.kind === 'group') this.pruneGroupTypingUsers(refreshedSelected);
                } else if (selected?.kind === 'group') {
                    // A successful authorized list is authoritative: this group is no longer
                    // available to the current user. A failed list request never reaches here.
                    const removalRevision = this.groupAccess.revisionFor(selected.id, selected.membershipRevision);
                    this.groupAccess.definitiveRemoval(selected.id, removalRevision);
                } else if (selected) {
                    // Preserve active call ownership, but discard selected-chat state that is
                    // no longer authorized by the successful conversation list.
                    this.forgetConversationRead(selected.id);
                    this.peerReadSequences.delete(selected.id);
                    if (this.typingConversationID === selected.id) {
                        this.typingConversationID = undefined;
                        window.clearTimeout(this.remoteTypingTimeout);
                    }
                    this.closeConversation(true, true);
                }
                if (this.groupMembershipRefreshErrorConversationID && projectedConversations.some(conversation => conversation.id === this.groupMembershipRefreshErrorConversationID && !(conversation.kind === 'group' && conversation.accessNeedsVerification))) {
                    this.groupMembershipRefreshError = '';
                    this.groupMembershipRefreshErrorConversationID = undefined;
                }
                if (this.initialConversationLoadState !== 'ready') this.completeInitialConversationLoad(projectedConversations);
                else this.selectPendingIncomingCallConversation();
                if (generation === this.conversationRefreshGeneration) this.completeRecoveryAfterConversationLoad();
                this.changeDetector.markForCheck();
            },
            error: () => {
                if (generation !== this.conversationRefreshGeneration) return;
                if (retriesRemaining === 0) {
                    const wasPullRefreshing = this.pullRefreshing;
                    if (wasPullRefreshing && this.initialConversationLoadState === 'ready') this.pullRefreshError = true;
                    else if (this.isLoading) this.conversationsError = true;
                    this.groupSnapshotLoading = false;
                    this.isLoading = false;
                    this.pullRefreshing = false;
                    this.failConversationLoadRecovery();
                    this.changeDetector.markForCheck();
                    return;
                }
                this.retryConversationSnapshot(() => this.refreshConversationsAttempt(generation, retriesRemaining - 1));
            },
        }));
    }

    private mergeConversationSnapshot(incoming: readonly Conversation[], refresh: boolean, readVersion: number): Conversation[] {
        const currentGroups = this.currentGroupProjections();
        const incomingGroups = incoming.filter((item): item is GroupConversation => item.kind === 'group');
        const authorizedGroups = this.groupAccess.projectConversationList(incomingGroups, currentGroups, false);
        const groupByID = new Map<string, GroupConversation>();
        for (const conversation of currentGroups) {
            if (refresh && !incomingGroups.some(group => group.id === conversation.id)) {
                const groupID = conversation.id;
                const context = this.groupAccessContext(groupID);
                this.staleGroupIDs.add(groupID);
                this.clearGroupProjectionLocally(groupID);
                this.groupAccess.quarantineForVerification(groupID, context);
                if (context.selected || [...this.outgoingMessages.values()].some(outgoing => outgoing.message.conversationId === groupID)) {
                    this.groupAccess.verifyQuarantined(groupID, context);
                }
                if (this.groupAccess.isQuarantined(groupID)) groupByID.set(groupID, this.groupVerificationPlaceholder(groupID));
            } else groupByID.set(conversation.id, conversation);
        }
        for (const group of authorizedGroups) {
            if (group.kind === 'group') groupByID.set(group.id, group);
        }
        const direct = incoming.filter(item => item.kind !== 'group');
        const snapshotItems = new Set(incoming);
        return [...direct, ...groupByID.values()].map(item => snapshotItems.has(item) && this.canTrackConversationRead(item.id, item)
            ? this.mergeConversationRead(item, readVersion) : item).sort(compareConversationActivityDescending);
    }

    private homeSnapshot(): Observable<{direct: Conversation[]; groups: {items: GroupConversation[]; nextCursor: string | null}}> {
        return this.conversationService.listHomeSnapshot(this.archiveMode === 'archived');
    }

    public setArchiveMode(mode: 'active' | 'archived'): void {
        if (this.archiveMode === mode) return;
        this.changeArchiveMode(mode, true);
    }

    private changeArchiveMode(mode: 'active' | 'archived', clearActionError: boolean, fromPush = false): void {
        if (this.archiveMode === mode) return;
        this.cancelUnreadRefresh();
        this.archiveMode = mode;
        this.chatFilter = 'All';
        this.organization?.reload();
        if (clearActionError) this.archiveActionError = '';
        if (fromPush) this.navigationIntentVersion++;
        this.closeConversation(!fromPush);
        this.showGroupManager = false;
        this.conversations.next([]);
        this.groupNextCursor = null;
        this.groupPageLoaded = false;
        this.groupPageError = false;
        this.groupPageLoading = false;
        this.isLoading = true;
        this.conversationsError = false;
        this.startInitialConversationLoad(0);
        this.changeDetector.markForCheck();
    }

    public toggleArchive(conversation: Conversation): void {
        if (this.archiveActionsPending.has(conversation.id)) return;
        this.archiveActionTooltips?.forEach(tooltip => tooltip.hide(0));
        const sourceMode = this.archiveMode;
        const archiving = sourceMode === 'active';
        const destinationMode = archiving ? 'archived' : 'active';
        this.archiveActionError = '';
        this.archiveActionsPending.set(conversation.id, archiving ? 'archive' : 'restore');
        this.changeDetector.markForCheck();
        const mutation = archiving ? this.conversationService.archiveConversation(conversation.id) : this.conversationService.restoreConversation(conversation.id);
        const subscription = mutation.pipe(finalize(() => {
            this.archiveActionsPending.delete(conversation.id);
            this.changeDetector.markForCheck();
        })).subscribe({
            next: () => {
                this.invalidateUnreadRefresh(conversation.id);
                if (this.selectedConversation?.id === conversation.id) this.closeConversation();
                if (archiving) this.organization?.archived(conversation.id);
                else this.organization?.reload();
                this.archiveModeControl?.nativeElement.focus();
                if (this.archiveMode === destinationMode) {
                    // A destination-mode snapshot may have completed before the mutation did.
                    // Supersede it and fetch the now-authoritative destination projection.
                    this.refreshConversations();
                } else if (this.archiveMode === sourceMode) {
                    // Stay in source mode: remove locally and settle any list state invalidated
                    // by the generation bump so the UI cannot remain stuck loading.
                    const needsRecoveryList = this.recoveryWaitingForConversationSnapshot ||
                        (this.connectionState !== 'offline' && this.initialConversationLoadState === 'pending');
                    this.beginConversationSnapshot();
                    this.cancelGroupPageRequest();
                    this.conversations.next(this.conversations.getValue().filter(item => item.id !== conversation.id));
                    this.groupPageLoading = false;
                    this.groupSnapshotLoading = false;
                    this.isLoading = false;
                    this.pullRefreshing = false;
                    if (needsRecoveryList) this.refreshConversations();
                    this.changeDetector.markForCheck();
                }
            },
            error: () => {
                this.archiveActionError = archiving ? 'Could not archive this chat. It is still in your list.' : 'Could not restore this chat. It is still in your list.';
                if (this.archiveMode !== sourceMode) this.changeArchiveMode(sourceMode, false);
                this.changeDetector.markForCheck();
            },
        });
        this.listRequests.add(subscription);
    }

    public archiveActionIcon(conversation: Conversation): ZweiIconName {
        if (this.archiveActionsPending.has(conversation.id)) return 'hourglass_top';
        return this.archiveMode === 'active' ? 'archive' : 'unarchive';
    }

    public archiveActionLabel(conversation: Conversation): string {
        const name = this.conversationName(conversation);
        const pendingAction = this.archiveActionsPending.get(conversation.id);
        if (pendingAction) return `${pendingAction === 'archive' ? 'Archiving' : 'Restoring'} ${name}`;
        return `${this.archiveMode === 'active' ? 'Archive' : 'Restore'} ${name}`;
    }

    public archiveActionTooltip(conversation: Conversation): string {
        const pendingAction = this.archiveActionsPending.get(conversation.id);
        if (pendingAction) return `${pendingAction === 'archive' ? 'Archiving' : 'Restoring'} ${this.conversationName(conversation)}…`;
        return this.archiveMode === 'active' ? 'Archive chat' : 'Restore chat';
    }

    private groupVerificationPlaceholder(groupID: string): GroupConversation {
        return {
            kind: 'group',
            id: groupID,
            name: 'Group access needs verification',
            avatarSeed: '',
            ownerId: '',
            membershipRevision: this.groupAccess.revisionFor(groupID),
            createdAt: '',
            lastMessageAt: '',
            unreadCount: 0,
            members: [],
            otherUserId: '',
            otherDisplayName: '',
            otherEmail: '',
            accessNeedsVerification: true,
        };
    }

    public loadMoreGroups(): void {
        if (this.groupPageLoading || this.groupSnapshotLoading || this.groupPageRequest || this.groupNextCursor === null) return;
        this.groupPageLoading = true;
        this.groupPageError = false;
        const generation = this.conversationRefreshGeneration;
        const cursor = this.groupNextCursor;
        const projectionGeneration = this.groupAccess.projectionGeneration;
        const readVersion = ++this.readVersion;
        const pageRequest = this.archiveMode === 'archived'
            ? this.conversationService.listGroupPage(cursor, true)
            : this.conversationService.listGroupPage(cursor);
        const request = pageRequest.pipe(finalize(() => {
            this.groupPageLoading = false;
            this.groupPageRequest = undefined;
        })).subscribe({
            next: page => {
                if (generation !== this.conversationRefreshGeneration) return;
                if (projectionGeneration !== this.groupAccess.projectionGeneration) {
                    this.groupPageLoading = false;
                    this.loadMoreGroups();
                    return;
                }
                this.groupNextCursor = page.nextCursor;
                const projected = this.groupAccess.projectConversationList(page.items, this.currentGroupProjections(), false);
                const accepted = new Set<Conversation>(page.items);
                this.mergeGroupPage(projected.map(group => accepted.has(group) && this.canTrackConversationRead(group.id, group)
                    ? this.mergeConversationRead(group, readVersion) : group));
                this.groupPageLoading = false;
                this.changeDetector.markForCheck();
            },
            error: () => {
                if (generation !== this.conversationRefreshGeneration) return;
                this.groupPageLoading = false;
                this.groupPageError = true;
                this.changeDetector.markForCheck();
            },
        });
        this.groupPageRequest = request.closed ? undefined : request;
        this.listRequests.add(request);
    }

    private cancelGroupPageRequest(): void {
        this.groupPageRequest?.unsubscribe();
        this.groupPageRequest = undefined;
    }

    private mergeGroupPage(groups: readonly Conversation[]): void {
        const byID = new Map(this.conversations.getValue().map(item => [item.id, item]));
        for (const group of groups) byID.set(group.id, group);
        const selected = this.selectedConversation;
        if (selected && groups.some(group => group.id === selected.id) && this.canTrackConversationRead(selected.id, selected)) {
            this.selectedConversation = this.conversationReads.get(selected.id)?.project(selected, this.optimisticRead(selected.id)) ?? selected;
        }
        this.conversations.next([...byID.values()].sort(compareConversationActivityDescending));
    }

    private mutateGroup(request: Observable<GroupConversation>, onSuccess?: () => void): void {
        if (this.groupLoading) return;
        this.runGroupMutation(request, group => {
            if (!this.upsertGroup(group)) return;
            onSuccess?.();
        }, 'Group changes could not be saved.');
    }

    private runGroupDeparture(groupID: string, request: Observable<void>): void {
        if (this.groupLoading) return;
        this.groupError = '';
        this.groupLoading = true;
        this.changeDetector.markForCheck();
        this.groupAccess.depart(groupID, request, this.currentGroupProjection(groupID)?.membershipRevision || 0, this.groupAccessContext(groupID));
    }

    private runGroupMutation<T>(request: Observable<T>, onSuccess: (value: T) => void, errorMessage: string, onFinished?: () => void, errorGroupID?: string): Subscription | undefined {
        if (this.groupLoading) return;
        this.groupLoading = true;
        this.groupError = '';
        this.changeDetector.markForCheck();
        const subscription = request.pipe(finalize(() => {
            this.groupLoading = false;
            onFinished?.();
            this.changeDetector.markForCheck();
        })).subscribe({
            next: value => {
                onSuccess(value);
                this.changeDetector.markForCheck();
            },
            error: () => {
                if (!errorGroupID || this.selectedConversation?.id === errorGroupID) this.groupError = errorMessage;
                this.changeDetector.markForCheck();
            },
        });
        this.groupMutationSubscriptions.add(subscription);
        return subscription;
    }
    private recheckReceipts(group: GroupConversation): void {
        this.receipts?.select(group.accessNeedsVerification ? undefined : group.id, () => this.messages);
        if (!group.accessNeedsVerification) this.receipts?.applied(this.messages, this.profile?.id);
    }

    private upsertGroup(group: GroupConversation): boolean {
        if (this.groupAccess.isQuarantined(group.id)) return false;
        if (!this.groupAccess.acceptProjection(group.id, group.membershipRevision)) {
            const current = this.currentGroupProjection(group.id);
            if (!current || current.membershipRevision < group.membershipRevision) return false;
        }
        this.clearedGroupProjections.delete(group.id);
        const previous = this.conversations.getValue().find(item => item.id === group.id);
        const membershipChanged = previous?.kind === 'group' && previous.membershipRevision !== group.membershipRevision;
        const selected = this.selectedConversation?.id === group.id;
        if (selected) {
            if (membershipChanged) this.recheckReceipts(group);
            this.selectedConversation = group;
            this.pruneGroupTypingUsers(group);
        }
        this.conversations.next([group, ...this.conversations.getValue().filter(item => item.id !== group.id)]);
        if (selected) this.loadHistory();
        if (selected && membershipChanged) this.requestGroupPresenceRefresh();
        this.changeDetector.markForCheck();
        return true;
    }

    private requestGroupPresenceRefresh(): void {
        if (this.selectedConversation?.kind !== 'group' || !this.socketReady) return;
        this.requestPresenceRefresh();
    }

    private cancelPresenceRefresh(): void {
        window.clearTimeout(this.presenceRefreshTimer);
        this.presenceRefreshTimer = undefined;
        this.presenceActivity = undefined;
    }

    private requestPresenceRefresh(activity?: boolean): void {
        // The server shares 60 refreshes/minute across every device on the account.
        // Keep one trailing snapshot and merge activity into it rather than losing it.
        if (activity !== undefined) this.presenceActivity ||= activity;
        if (this.presenceRefreshTimer !== undefined) return;
        const now = performance.now();
        const wait = this.lastPresenceRefreshAt === undefined ? 0 : 5000 - (now - this.lastPresenceRefreshAt);
        if (wait > 0) {
            this.presenceRefreshTimer = window.setTimeout(() => {
                this.presenceRefreshTimer = undefined;
                if (this.socketReady) this.requestPresenceRefresh();
            }, Math.ceil(wait));
            return;
        }
        const pending = this.presenceActivity;
        this.lastPresenceRefreshAt = now;
        if (this.dataProvider.send(pending === undefined ? {type: 'presence.refresh'} :
            {type: 'presence.refresh', payload: {activity: pending}})) this.presenceActivity = undefined;
    }


    private removeGroupLocally(groupID: string, membershipRevision = this.groupAccess.revisionFor(groupID, this.currentGroupProjection(groupID)?.membershipRevision || 0)): void {
        this.groupAccess.definitiveRemoval(groupID, membershipRevision);
    }

    private clearGroupProjectionLocally(groupID: string): void {
        this.parkedDrafts.delete(groupID);
        if (this.selectedConversation?.id === groupID) {
            this.receipts?.select();
            this.changes?.select();
        }
        this.organization?.invalidate();
        if (this.clearedGroupProjections.has(groupID)) {
            this.conversations.next(this.conversations.getValue().filter(item => item.id !== groupID));
            this.changeDetector.markForCheck();
            return;
        }
        this.clearedGroupProjections.add(groupID);
        this.groupAccess.markProjectionChanged();
        this.groupReads.forget(groupID);
        this.forgetConversationRead(groupID);
        this.peerReadSequences.delete(groupID);
        if (this.groupMembershipRefreshErrorConversationID === groupID) {
            this.groupMembershipRefreshError = '';
            this.groupMembershipRefreshErrorConversationID = undefined;
        }
        this.conversations.next(this.conversations.getValue().filter(item => item.id !== groupID));
        if (this.selectedConversation?.id === groupID) {
            this.showGroupManager = false;
            this.stopTyping();
            this.closeConversation(false, true);
            this.groupError = '';
        }
        this.changeDetector.markForCheck();
    }

    private currentGroupProjections(): GroupConversation[] {
        const groups = new Map<string, GroupConversation>();
        for (const conversation of this.conversations.getValue()) if (conversation.kind === 'group') groups.set(conversation.id, conversation);
        if (this.selectedConversation?.kind === 'group') groups.set(this.selectedConversation.id, this.selectedConversation);
        return [...groups.values()];
    }

    private isKnownDirectConversation(id: string): boolean {
        const chat = this.selectedConversation?.id === id ? this.selectedConversation : this.conversations.value.find(item => item.id === id);
        return !!chat && chat.kind !== 'group';
    }

    private groupAccessContext(groupID: string): HomeGroupAccessContext {
        return {
            selected: this.selectedConversation?.id === groupID && this.selectedConversation.kind === 'group',
            navigationIntentVersion: this.navigationIntentVersion,
            projectionRevision: this.currentGroupProjection(groupID)?.membershipRevision || 0,
        };
    }

    private handleGroupAccessOutcome(outcome: HomeGroupAccessOutcome): void {
        switch (outcome.type) {
            case 'quarantined':
                this.forgetConversationRead(outcome.groupID);
                this.parkedDrafts.delete(outcome.groupID);
                if (!this.staleGroupIDs.has(outcome.groupID) && this.currentGroupProjection(outcome.groupID)) this.clearGroupProjectionLocally(outcome.groupID);
                else this.organization?.invalidate();
                if (outcome.selected) this.showDepartedGroupStatus = true;
                break;
            case 'authorized': {
                this.staleGroupIDs.delete(outcome.group.id);
                this.clearedGroupProjections.delete(outcome.group.id);
                if (outcome.navigationIntentVersion === undefined && outcome.group.id === this.selectedConversation?.id && this.selectedConversation.kind === 'group') {
                    const wasQuarantined = this.selectedConversation.accessNeedsVerification === true;
                    if (wasQuarantined) {
                        this.groupMembershipRefreshError = '';
                        this.groupMembershipRefreshErrorConversationID = undefined;
                        this.showDepartedGroupStatus = false;
                        this.selectConversationInternal(outcome.group, true);
                        break;
                    }
                    this.recheckReceipts(outcome.group);
                    this.selectedConversation = outcome.group;
                    this.conversations.next(this.conversations.getValue().map(item => item.id === outcome.group.id ? outcome.group : item));
                    this.groupMembershipRefreshError = '';
                    this.groupMembershipRefreshErrorConversationID = undefined;
                    break;
                }
                if (outcome.navigationIntentVersion === undefined && outcome.restoreSelected && !this.selectedConversation && !this.isCreatingGroup && this.showDepartedGroupStatus) {
                    this.conversations.next([outcome.group, ...this.conversations.getValue().filter(item => item.id !== outcome.group.id)]);
                    this.showDepartedGroupStatus = false;
                    this.selectConversationInternal(outcome.group, true);
                    break;
                }
                if (outcome.restoreSelected && outcome.navigationIntentVersion === this.navigationIntentVersion && !this.selectedConversation && !this.isCreatingGroup && (outcome.navigationIntentVersion !== undefined || this.showDepartedGroupStatus)) {
                    this.conversations.next([outcome.group, ...this.conversations.getValue().filter(item => item.id !== outcome.group.id)]);
                    this.showDepartedGroupStatus = false;
                    this.groupAccess.markAuthorized(outcome.group.id, outcome.group.membershipRevision);
                    this.selectConversationInternal(outcome.group, true);
                    break;
                }
                if (!this.upsertGroup(outcome.group)) break;
                if (outcome.restoreSelected) this.showDepartedGroupStatus = false;
                if (outcome.group.id === this.selectedConversation?.id && this.selectedConversation.kind === 'group') this.selectedConversation = outcome.group;
                if (outcome.restoreSelected) this.groupAccess.markAuthorized(outcome.group.id, outcome.group.membershipRevision);
                this.groupMembershipRefreshError = '';
                this.groupMembershipRefreshErrorConversationID = undefined;
                this.showDepartedGroupStatus = this.groupAccess.hasQuarantinedGroups && outcome.restoreSelected;
                break;
            }
            case 'removed':
                // A direct chat can become known while the speculative group lookup is in flight.
                if (this.isKnownDirectConversation(outcome.groupID)) return;
                this.forgetConversationRead(outcome.groupID);
                this.parkedDrafts.delete(outcome.groupID);
                this.discardOutgoingMessagesFor(outcome.groupID);
                this.staleGroupIDs.delete(outcome.groupID);
                const removedCallMatches = this.groupCall?.state.room?.conversation_id === outcome.groupID || this.groupCall?.canRejoin?.(outcome.groupID) === true;
                if (this.currentGroupProjection(outcome.groupID) || removedCallMatches) this.clearGroupProjectionLocally(outcome.groupID);
                else this.organization?.invalidate();
                if (removedCallMatches && !this.abortedGroupCallConversations.has(outcome.groupID) && this.groupCall?.abort(outcome.groupID)) {
                    this.abortedGroupCallConversations.add(outcome.groupID);
                    this.groupCallMinimized = false;
                }
                if (!this.groupAccess.hasQuarantinedGroups) this.showDepartedGroupStatus = false;
                break;
            case 'retryable':
                if (outcome.quarantined) {
                    this.groupMembershipRefreshError = outcome.reason === 'sessionExpired'
                        ? 'Your session may have expired. Reconnect or sign in again to refresh group membership.'
                        : 'Could not refresh group membership. Try refreshing chats.';
                    this.groupMembershipRefreshErrorConversationID = outcome.groupID;
                    if (this.currentGroupProjection(outcome.groupID) && !this.currentGroupProjection(outcome.groupID)?.accessNeedsVerification) this.clearGroupProjectionLocally(outcome.groupID);
                    else if (this.groupCall?.isOngoing && this.groupCall.state.room?.conversation_id === outcome.groupID) this.clearGroupProjectionLocally(outcome.groupID);
                    this.showDepartedGroupStatus = this.groupAccess.hasQuarantinedGroups;
                }
                else if (outcome.reason === 'sessionExpired') {
                    this.groupMembershipRefreshError = 'Your session may have expired. Reconnect or sign in again to refresh group membership.';
                    this.groupMembershipRefreshErrorConversationID = outcome.groupID;
                } else {
                    this.groupMembershipRefreshError = 'Could not refresh group membership. Try refreshing chats.';
                    this.groupMembershipRefreshErrorConversationID = outcome.groupID;
                }
                break;
            case 'departure-pending':
                break;
            case 'departure-finished':
                this.groupLoading = false;
                if (outcome.failed && this.selectedConversation?.id === outcome.groupID) this.groupError = 'Could not complete group departure.';
                break;
        }
        if (outcome.type === 'authorized' || outcome.type === 'removed') this.pumpOutgoingMessages();
        this.changeDetector.markForCheck();
    }

    private selectIncomingCallConversation(conversationID: string): void {
        this.pendingIncomingCallConversation = {conversationID, navigationIntentVersion: this.navigationIntentVersion};
        this.selectPendingIncomingCallConversation();
    }

    private selectPendingIncomingCallConversation(conversationListResolved = false): void {
        const pending = this.pendingIncomingCallConversation;
        if (!pending) return;
        if (pending.navigationIntentVersion !== this.navigationIntentVersion) {
            this.pendingIncomingCallConversation = undefined;
            return;
        }
        const conversation = this.conversations.getValue().find(item => item.id === pending.conversationID);
        if (!conversation) {
            if (conversationListResolved) this.pendingIncomingCallConversation = undefined;
            return;
        }
        this.pendingIncomingCallConversation = undefined;
        // Incoming-call presentation is automatic, not a user opening the
        // conversation. A delayed projection must not clear its own miss.
        if (this.selectedConversation?.id !== conversation.id) this.selectConversationInternal(conversation, true, false);
    }

    private stopTyping(): void {
        window.clearTimeout(this.typingTimeout);
        this.typingTimeout = undefined;
        const conversationID = this.typingTargetConversationID;
        if (this.isTyping && conversationID) this.dataProvider.send({type: 'typing.stop', payload: {conversation_id: conversationID}});
        this.isTyping = false;
        this.typingTargetConversationID = undefined;
        this.lastTypingStartAt = 0;
    }

    public loadOlderMessages(): void {
        if (this.historyCursor && !this.isHistoryLoading) {
            this.loadHistory(this.historyCursor, true);
        }
    }

    private applyChange(row: Message): void {
        if (row.conversationId !== this.selectedConversation?.id) return;
        if (row.deletedAt) this.receipts?.deleted(row.id);
        if (this.messages.some(message => message.id === row.id)) {
            this.messages = this.messages.map(message => message.id === row.id ? row : message);
        }
        if (this.replyTarget?.id === row.id) this.replyTarget = row.deletedAt ? undefined : row;
        if (this.replyQuotes.has(row.id)) {
            this.replyQuotes.set(row.id, row.deletedAt ? {state:'unavailable'} : {state:'available',message:row});
        }
        this.changeDetector.markForCheck();
    }

    public canActOnMessage(message: Message): boolean {
        return message.conversationId === this.selectedConversation?.id && actionableMessage(message) &&
            !(this.selectedConversation.kind === 'group' && this.selectedConversation.accessNeedsVerification);
    }

    public startReply(message: Message): void {
        if (!this.canActOnMessage(message)) return;
        this.replyTarget = message;
        this.messageDraft?.nativeElement.focus({preventScroll: true});
    }

    public jumpToReply(messageID: string): void {
        if (!this.selectedConversation || this.replyQuotes.get(messageID)?.state !== 'available') return;
        this.pushCallNotice = '';
        this.cancelPushNavigation();
        this.replyJumpID = messageID;
        this.enqueueReplyQuote(messageID, true);
    }

    private beginReplyJump(messageID: string): void {
        if (this.replyJumpID !== messageID) return;
        this.pendingPushMessageID = messageID;
        if (this.messages.some(message => message.id === messageID)) {
            this.pendingPushMessageID = undefined;
            this.replyJumpID = undefined;
            this.highlightPushMessage(messageID);
        } else if (this.historyCursor) {
            this.loadHistory(this.historyCursor, true);
        } else {
            this.pendingPushMessageID = undefined;
            this.replyJumpID = undefined;
            this.pushCallNotice = 'Message not found in loaded history. Try loading older messages.';
        }
    }

    private clearReplies(): void {
        this.replyLookups.reset();
        this.replyQuotes.clear();
        this.replyTarget = undefined;
        if (this.replyJumpID && this.pendingPushMessageID === this.replyJumpID) {
            this.pendingPushMessageID = undefined;
            this.pushIntentGeneration++;
        }
        this.replyJumpID = undefined;
    }

    private loadReplyQuotes(revalidate = false, fresh: Message[] = []): void {
        const conversationID = this.selectedConversation?.id;
        if (!conversationID) return;
        if (revalidate) {
            this.replyLookups.reset();
            this.replyQuotes.clear();
        }
        // Only use targets returned by this authorized page, not rows left over
        // from before reconciliation. Off-page targets still require a lookup.
        const targets = new Map(fresh.filter(row => row.conversationId === conversationID && !row.pending && !row.uncertain)
            .map(row => [row.id, this.changes?.current(row) ?? row]));
        for (const message of [...this.messages].reverse()) {
            const targetID = message.replyToMessageId;
            if (!targetID || this.replyQuotes.has(targetID)) continue;
            const target = targets.get(targetID);
            if (target && this.replyJumpID !== targetID) {
                this.replyQuotes.set(targetID, target.deletedAt || target.kind === 'system' || target.contentType === 'sticker' ||
                    (target.expiresAt && !(Date.parse(target.expiresAt) > Date.now()))
                    ? {state: 'unavailable'} : {state: 'available', message: target});
                continue;
            }
            this.enqueueReplyQuote(targetID);
        }
    }

    public retryReplyQuote(targetID: string): void {
        if (this.replyQuotes.get(targetID)?.state === 'error') this.enqueueReplyQuote(targetID, true);
    }

    private enqueueReplyQuote(targetID: string, priority = false): void {
        this.replyQuotes.set(targetID, {state: 'loading'});
        this.replyLookups.enqueue(targetID, priority);
    }

    private loadHistory(before?: string, prepend = false, pushPagination?: {messageID: string; generation: number; requestedCursors: Set<string>}, recoveryConversationID?: string): void {
        if (!this.selectedConversation || (this.selectedConversation.kind === 'group' && this.selectedConversation.accessNeedsVerification)) {
            return;
        }
        const conversationID = this.selectedConversation.id;
        const historyLoadID = ++this.historyLoadID;
        const recoveryFallback = recoveryConversationID === conversationID;
        if (recoveryFallback) {
            // The socket can become ready as soon as it receives the reconciliation rejection.
            const historyWait = {loadID: historyLoadID, until: Date.now() + OUTGOING_FALLBACK_HISTORY_WAIT_MS};
            for (const outgoing of this.outgoingMessages.values()) {
                if (outgoing.uncertain && outgoing.message.conversationId === conversationID) outgoing.historyWait = historyWait;
            }
        }
        const pendingPush = pushPagination ?? (this.pendingPushMessageID ? {messageID: this.pendingPushMessageID, generation: this.pushIntentGeneration, requestedCursors: new Set<string>()} : undefined);
        if (before && pendingPush) pendingPush.requestedCursors.add(before);
        this.olderHistoryError = false;
        this.isHistoryLoading = true;
        const historyReport = this.diagnostics?.beginAttempt();
        const watchdog = historyReport && window.setTimeout(() => {
            if (this.isCurrentHistoryLoad(historyLoadID, conversationID) && this.isHistoryLoading && !document.hidden) {
                historyReport('chat_history', 'history_stalled');
            }
        }, 15_000);
        this.socketSubscriptions.add(this.conversationService.history(conversationID, before).pipe(finalize(() => {
            window.clearTimeout(watchdog);
            if (recoveryFallback) this.releaseOutgoingHistoryWait(historyLoadID);
        })).subscribe({
            next: history => {
                if (!this.isCurrentHistoryLoad(historyLoadID, conversationID)) {
                    if (recoveryFallback) this.applyFallbackConfirmations(conversationID, historyLoadID, history.messages);
                    return;
                }
                this.diagnostics?.note('history_loaded');
                if (new Set(history.messages.map(row => row.id)).size !== history.messages.length) {
                    historyReport?.('chat_history', 'duplicate_message');
                }
                this.historyLoadError = false;
                this.historyPullRefreshing = false;
                this.historyPullError = false;
                if (!before) {
                    if (this.changes?.startFromHistory(history.changeWatermark) && history.changeWatermark !== undefined) {
                        // Pre-snapshot replay outside the first page belongs to
                        // older pagination. Do not retain stale plaintext from
                        // before the watermark. Keep newer live and pending rows.
                        const newest = history.messages[0]?.sequence ?? 0;
                        this.messages = this.messages.filter(row => row.pending || row.uncertain ||
                            row.sequence <= 0 || row.sequence > newest);
                    }
                    const selected = this.selectedConversation;
                    for (const cursor of history.peerReadCursors ?? []) {
                        if (selected?.kind === 'group') {
                            this.groupReads.apply(selected, cursor, this.profile?.id, 'history');
                        } else if (selected?.otherUserId === cursor.userId) {
                            this.peerReadSequences.set(conversationID, Math.max(this.peerReadSequences.get(conversationID) ?? 0, cursor.sequence));
                        }
                    }
                }
                this.messages = this.mergeHistoryMessages([...history.messages].reverse());
                this.receipts?.applied(history.messages, this.profile?.id);
                if (!prepend) this.openingSequence ??= history.messages[0]?.sequence ?? 0;
                this.resolveUnreadBoundary();
                this.loadReplyQuotes(!prepend, history.messages);
                this.historyCursor = history.nextCursor;
                const pushIsCurrent = pendingPush && pendingPush.generation === this.pushIntentGeneration && this.pendingPushMessageID === pendingPush.messageID;
                const target = pushIsCurrent ? this.messages.find(message => message.id === pendingPush.messageID) : undefined;
                if (target) {
                    this.pendingPushMessageID = undefined;
                    if (this.replyJumpID === target.id) this.replyJumpID = undefined;
                    this.highlightPushMessage(target.id);
                } else if (pushIsCurrent) {
                    const nextCursor = history.nextCursor;
                    const replyJump = this.replyJumpID === pendingPush.messageID;
                    if (nextCursor && (!replyJump || pendingPush.requestedCursors.size < REPLY_JUMP_PAGE_LIMIT) && !pendingPush.requestedCursors.has(nextCursor)) {
                        this.loadHistory(nextCursor, true, pendingPush);
                    } else {
                        this.pendingPushMessageID = undefined;
                        if (this.replyJumpID === pendingPush.messageID) this.replyJumpID = undefined;
                        this.pushCallNotice = replyJump ? 'Could not reach this message yet. Load older messages or try again.' : 'This message is no longer available.';
                    }
                }
                if (!prepend) this.markSelectedConversationRead();
                this.changeDetector.markForCheck();
                const preserveScroll = this.preserveHistoryScroll;
                if (preserveScroll?.conversationID === conversationID) {
                    window.setTimeout(() => {
                        const element = this.messageHistory?.nativeElement;
                        if (element && this.selectedConversation?.id === conversationID) element.scrollTop = preserveScroll.scrollTop + (element.scrollHeight - preserveScroll.scrollHeight);
                        if (this.preserveHistoryScroll === preserveScroll) this.preserveHistoryScroll = undefined;
                    }, 0);
                } else if (!prepend && !pushIsCurrent && !this.awayFromLatest && !this.highlightedMessageID) {
                    this.scrollToLatest();
                    if (this.scrollCheck !== undefined) window.cancelAnimationFrame(this.scrollCheck);
                    if (historyReport) this.scrollCheck = window.requestAnimationFrame(() => {
                        this.scrollCheck = undefined;
                        const el = this.messageHistory?.nativeElement;
                        if (!el?.clientHeight || this.threadHidden || this.awayFromLatest || document.hidden ||
                            !this.isCurrentHistoryLoad(historyLoadID, conversationID) || this.latestScrollFor ||
                            this.highlightedMessageID || this.preserveHistoryScroll) return;
                        if (el.scrollHeight - el.scrollTop - el.clientHeight > 80) historyReport('chat_history', 'scroll_mismatch');
                    });
                }
            },
            error: error => {
                if (!this.isCurrentHistoryLoad(historyLoadID, conversationID)) return;
                this.historyRateLimited = error?.status === 429;
                if (this.historyPullRefreshing) this.historyPullError = true;
                else if (!before) this.historyLoadError = true;
                else if (!pendingPush) this.olderHistoryError = true;
                this.historyPullRefreshing = false;
                if (this.preserveHistoryScroll?.conversationID === conversationID) this.preserveHistoryScroll = undefined;
                if (pendingPush && pendingPush.generation === this.pushIntentGeneration && this.pendingPushMessageID === pendingPush.messageID) {
                    this.pendingPushMessageID = undefined;
                    const replyJump = this.replyJumpID === pendingPush.messageID;
                    if (this.replyJumpID === pendingPush.messageID) this.replyJumpID = undefined;
                    this.pushCallNotice = replyJump ? 'Could not reach this message yet. Load older messages or try again.' : 'This message is no longer available.';
                }
                this.isHistoryLoading = false;
                this.changeDetector.markForCheck();
            },
            complete: () => {
                if (this.isCurrentHistoryLoad(historyLoadID, conversationID)) this.isHistoryLoading = false;
            },
        }));
    }

    private highlightPushMessage(messageID: string): void {
        this.latestScrollFor = undefined;
        this.highlightedMessageID = messageID;
        this.pushMessageScrollTimer = window.setTimeout(() => {
            this.pushMessageScrollTimer = undefined;
            document.getElementById(`message-${messageID}`)?.scrollIntoView({block: 'center'});
        }, 0);
        this.pushMessageClearTimer = window.setTimeout(() => {
            this.pushMessageClearTimer = undefined;
            if (this.highlightedMessageID === messageID) { this.highlightedMessageID = undefined; this.changeDetector.markForCheck(); }
        }, 4_000);
    }

    private isCurrentHistoryLoad(historyLoadID: number, conversationID: string): boolean {
        return this.historyLoadID === historyLoadID && this.selectedConversation?.id === conversationID;
    }

    private mergeHistoryMessages(historyMessages: Message[]): Message[] {
        historyMessages = historyMessages.map(message => this.changes?.current(message) ?? message);
        const historyMessageIDs = new Set(historyMessages.map(message => message.id));
        const settledRows = this.settleOutgoingFromHistory(historyMessages);
        // Resolve the entire page before sending again. Multiple waiting commands may be in this page.
        if (settledRows.size) this.pumpOutgoingMessages();
        const liveMessages = this.messages.filter(message => !historyMessageIDs.has(message.id) && !settledRows.has(message.id));
        return [...historyMessages, ...liveMessages].sort((left, right) => {
            if (left.sequence > 0 && right.sequence > 0) return left.sequence - right.sequence;
            if (left.sequence > 0) return -1;
            if (right.sequence > 0) return 1;
            return left.createdAt.localeCompare(right.createdAt);
        });
    }

    private markSelectedConversationRead(project = true): void {
        const conversation = this.selectedConversation;
        if (!conversation || !this.canSubmitConversationRead(conversation.id)) return;
        const position = this.loadedReadPosition(conversation.id);
        if (!position) return;
        const state = this.conversationReadState(conversation.id, this.readConversation(conversation.id));
        const id = conversation.id;
        if (position.sequence <= state.confirmedSequence) {
            state.confirm(position.sequence, this.readVersion, position.createdAt);
            if (project) this.projectConversationRead(id);
            return;
        }
        if (position.sequence <= (this.readSubmissions.get(id)?.position.sequence ?? 0) || !this.sendConversationRead(id, position.sequence)) return;
        this.clearReadSubmission(id);
        const submission: ReadSubmission = {position, optimistic: true, timeout: window.setTimeout(() => {
            if (this.readSubmissions.get(id) !== submission) return;
            submission.optimistic = false;
            this.projectConversationRead(id);
            if (this.canSubmitConversationRead(id) && this.sendConversationRead(id, position.sequence)) {
                submission.timeout = window.setTimeout(() => this.clearReadSubmission(id), READ_CONFIRMATION_TIMEOUT_MS);
            } else this.clearReadSubmission(id);
        }, READ_CONFIRMATION_TIMEOUT_MS)};
        this.readSubmissions.set(id, submission);
        if (project) this.projectConversationRead(conversation.id);
    }

    private canSubmitConversationRead(id: string): boolean {
        return this.socketReady && this.selectedConversation?.id === id && !this.threadHidden && !document.hidden &&
            this.canTrackConversationRead(id, this.selectedConversation);
    }

    private sendConversationRead(conversationID: string, sequence: number): boolean {
        return this.dataProvider.send({type: 'conversation.read', payload: {conversation_id: conversationID, sequence}});
    }

    private loadedReadPosition(id: string, through = Infinity): ReadPosition | undefined {
        if (this.selectedConversation?.id !== id) return undefined;
        let newest: ReadPosition | undefined;
        for (const message of this.messages) {
            if (message.conversationId === id && message.sequence <= through && message.sequence > (newest?.sequence ?? 0)) {
                newest = {sequence: message.sequence, createdAt: message.createdAt};
            }
        }
        return newest;
    }

    private confirmConversationRead(id: string, sequence: number, project = true): void {
        const current = this.readConversation(id);
        if (!this.canTrackConversationRead(id, current)) return;
        const submission = this.readSubmissions.get(id);
        const submitted = submission && submission.position.sequence <= sequence ? submission.position : undefined;
        const loaded = this.loadedReadPosition(id, sequence);
        const knownAt = loaded && loaded.sequence >= (submitted?.sequence ?? 0) ? loaded.createdAt : submitted?.createdAt;
        if (submitted) this.clearReadSubmission(id);
        if (this.conversationReadState(id, current).confirm(sequence, ++this.readVersion, knownAt)) this.queueUnreadRefresh(id);
        if (project) this.projectConversationRead(id);
    }

    private clearReadSubmission(id: string): void {
        window.clearTimeout(this.readSubmissions.get(id)?.timeout);
        this.readSubmissions.delete(id);
    }

    private cancelReadSubmissions(restore = true): void {
        for (const id of this.readSubmissions.keys()) {
            this.clearReadSubmission(id);
            if (restore) this.projectConversationRead(id);
        }
    }

    private forgetConversationRead(id: string): void {
        this.clearReadSubmission(id);
        this.conversationReads.delete(id);
        this.invalidateUnreadRefresh(id);
    }

    private resetConversationReads(): void {
        this.cancelReadSubmissions(false);
        this.conversationReads.clear();
        this.cancelUnreadRefresh();
    }

    private readConversation(id: string): Conversation | undefined {
        return this.conversations.value.find(item => item.id === id) ?? (this.selectedConversation?.id === id ? this.selectedConversation : undefined);
    }

    private canTrackConversationRead(id: string, conversation?: Conversation): boolean {
        return !this.readSessionEnded && !this.clearedGroupProjections.has(id) &&
            !(conversation?.kind === 'group' && (conversation.accessNeedsVerification || this.groupAccess.isQuarantined(id)));
    }

    private conversationReadState(id: string, initial?: Conversation): ConversationReadState {
        let state = this.conversationReads.get(id);
        if (!state) {
            state = new ConversationReadState(initial);
            this.conversationReads.set(id, state);
        }
        return state;
    }

    private observeConversationMessage(message: Message, incoming: boolean): void {
        const id = message.conversationId;
        const current = this.readConversation(id);
        if (!this.canTrackConversationRead(id, current)) return;
        if (this.conversationReadState(id, current).observe(message, incoming, ++this.readVersion)) this.queueUnreadRefresh(id);
    }

    private optimisticRead(id: string): ReadPosition | undefined {
        const submission = this.readSubmissions.get(id);
        return submission?.optimistic ? submission.position : undefined;
    }

    private mergeConversationRead<T extends Conversation>(snapshot: T, readVersion: number): T {
        const state = this.conversationReadState(snapshot.id);
        if (state.merge(snapshot, readVersion)) this.queueUnreadRefresh(snapshot.id);
        return state.project(snapshot, this.optimisticRead(snapshot.id));
    }

    private projectConversationRead(id: string, insertSelected = false): void {
        const current = this.readConversation(id);
        const state = this.conversationReads.get(id);
        if (!state || !current || !this.canTrackConversationRead(id, current)) return;
        const updated = state.project(current, this.optimisticRead(id));
        const listed = this.conversations.value.some(item => item.id === id);
        if (updated === current && (listed || !insertSelected)) return;
        if (this.selectedConversation?.id === id) this.selectedConversation = updated;
        if (listed || insertSelected) {
            const rows = this.conversations.value.map(item => item.id === id ? updated : item);
            if (!listed) rows.push(updated);
            if (!listed || updated.lastMessageAt !== current.lastMessageAt) rows.sort(compareConversationActivityDescending);
            this.conversations.next(rows);
        }
        this.changeDetector.markForCheck();
    }

    private queueUnreadRefresh(id: string): void {
        this.unreadRefreshIDs.set(id, 1);
        this.scheduleUnreadRefresh();
    }

    private scheduleUnreadRefresh(): void {
        if (this.unreadRefreshScheduled || this.unreadRefreshRequest || !this.unreadRefreshIDs.size) return;
        this.unreadRefreshScheduled = true;
        queueMicrotask(() => {
            this.unreadRefreshScheduled = false;
            if (!this.socketSubscriptions.closed) this.refreshUnreadCounts();
        });
    }

    private refreshUnreadCounts(): void {
        const targets = new Map<string, UnreadRefreshTarget>();
        for (const [id, retries] of this.unreadRefreshIDs) {
            const state = this.conversationReads.get(id);
            if (state) targets.set(id, {state, retries});
        }
        this.unreadRefreshIDs.clear();
        if (!targets.size) return;
        const request = {subscription: new Subscription(), targets};
        this.unreadRefreshRequest = request;
        const version = ++this.readVersion;
        const retry = (id: string): void => {
            const target = targets.get(id);
            if (target && target.retries > 0 && target.state === this.conversationReads.get(id) && !this.unreadRefreshIDs.has(id)) {
                this.unreadRefreshIDs.set(id, target.retries - 1);
            }
        };
        request.subscription.add(this.homeSnapshot().pipe(
            timeout({first: UNREAD_REFRESH_TIMEOUT_MS}),
            switchMap(snapshot => {
                const included = new Set<string>();
                for (const item of [...snapshot.direct, ...snapshot.groups.items]) {
                    const state = targets.get(item.id)?.state;
                    if (!state || state !== this.conversationReads.get(item.id)) continue;
                    included.add(item.id);
                    const current = this.readConversation(item.id);
                    if (!current || !this.canTrackConversationRead(item.id, current)) continue;
                    if (item.kind === 'group' && (current.kind !== 'group' || item.membershipRevision !== current.membershipRevision)) continue;
                    if (state.merge(item, version)) retry(item.id);
                    this.projectConversationRead(item.id);
                }
                return from(targets).pipe(mergeMap(([id, target]) => included.has(id) || targets.get(id) !== target
                    ? EMPTY : this.recheckPagedGroupUnread(id, target), UNREAD_GROUP_RECHECK_CONCURRENCY));
            }),
            finalize(() => {
                if (this.unreadRefreshRequest !== request) return;
                this.unreadRefreshRequest = undefined;
                this.scheduleUnreadRefresh();
            }),
        ).subscribe({error: () => { for (const id of targets.keys()) retry(id); }}));
    }

    private recheckPagedGroupUnread(id: string, target: UnreadRefreshTarget): Observable<GroupConversation> {
        const {state} = target;
        const mode = this.archiveMode;
        const viewerID = this.profile?.id;
        const loaded = this.conversations.value.find(group => group.id === id);
        if (!viewerID || loaded?.kind !== 'group' || !this.canTrackConversationRead(id, loaded) || state !== this.conversationReads.get(id)) return EMPTY;
        const viewer = loaded.members.find(member => member.userId === viewerID);
        if (!viewer) return EMPTY;
        const sameViewerScope = (group: GroupConversation): boolean => group.id === id && !group.accessNeedsVerification &&
            group.membershipRevision === loaded.membershipRevision && group.members.some(member => member.userId === viewerID &&
                member.visibleFromSequence === viewer.visibleFromSequence && member.joinedAt === viewer.joinedAt);
        const version = ++this.readVersion;
        const readThrough = state.confirmedSequence;
        const cancelled = new Subject<void>();
        target.cancelPoint = cancelled;
        return this.conversationService.getGroup(id).pipe(
            timeout({first: UNREAD_REFRESH_TIMEOUT_MS}),
            takeUntil(cancelled),
            tap(group => {
                const current = this.conversations.value.find(item => item.id === id);
                if (current?.kind !== 'group' || !sameViewerScope(current) || !sameViewerScope(group) ||
                    !this.canTrackConversationRead(id, current) || mode !== this.archiveMode || viewerID !== this.profile?.id ||
                    state !== this.conversationReads.get(id)) return;
                if (state.merge(group, version) && state.confirmedSequence > readThrough) this.queueUnreadRefresh(id);
                this.projectConversationRead(id);
            }),
            catchError(() => EMPTY),
        );
    }

    private invalidateUnreadRefresh(id: string): void {
        this.unreadRefreshIDs.delete(id);
        const request = this.unreadRefreshRequest;
        const target = request?.targets.get(id);
        if (!request || !target) return;
        request.targets.delete(id);
        target.cancelPoint?.next();
        if (!request.targets.size && this.unreadRefreshRequest === request) {
            this.unreadRefreshRequest = undefined;
            request.subscription.unsubscribe();
            this.scheduleUnreadRefresh();
        }
    }

    private cancelUnreadRefresh(): void {
        this.unreadRefreshIDs.clear();
        const request = this.unreadRefreshRequest;
        this.unreadRefreshRequest = undefined;
        request?.subscription.unsubscribe();
    }

    private outgoingRow(outgoing: OutgoingMessage): Message {
        const {message, uncertain} = outgoing;
        return {...message, senderId: message.senderId || this.profile?.id || '', pending: !uncertain, ...(uncertain ? {uncertain: true} : {})};
    }

    private setOutgoingUncertain(outgoing: OutgoingMessage, uncertain: boolean): void {
        if (outgoing.uncertain === uncertain) return;
        outgoing.uncertain = uncertain;
        if (this.selectedConversation?.id === outgoing.message.conversationId) {
            this.messages = this.messages.map(message => message.id === outgoing.message.id ? this.outgoingRow(outgoing) : message);
        }
    }

    private clearOutgoingAttempt(outgoing: OutgoingMessage): void {
        window.clearTimeout(outgoing.attempt?.timeout);
        outgoing.attempt = undefined;
    }

    private forgetOutgoingMessage(outgoing: OutgoingMessage): void {
        this.clearOutgoingAttempt(outgoing);
        this.outgoingMessages.delete(outgoing.message.clientMessageId);
    }

    private settleOutgoingMessage(message: Message): string | undefined {
        const outgoing = this.outgoingMessages.get(message.clientMessageId);
        if (!outgoing || message.sequence < 1 || message.kind === 'system' || outgoing.message.conversationId !== message.conversationId ||
            (outgoing.message.senderId && outgoing.message.senderId !== message.senderId)) return undefined;
        this.forgetOutgoingMessage(outgoing);
        outgoing.delayedReport?.('message_send', 'recovered');
        if (Date.now() >= this.outgoingResumeAt) this.outgoingRejectionBackoff = 0;
        this.sendStatus = '';
        return outgoing.message.id;
    }

    private settleOutgoingFromHistory(messages: Message[], fallbackLoadID?: number): Map<string, Message> {
        const settledRows = new Map<string, Message>();
        for (const message of messages) {
            if (!this.isOwnMessage(message)) continue;
            if (fallbackLoadID !== undefined && this.outgoingMessages.get(message.clientMessageId)?.historyWait?.loadID !== fallbackLoadID) continue;
            const settledRow = this.settleOutgoingMessage(message);
            if (settledRow) settledRows.set(settledRow, message);
        }
        return settledRows;
    }

    private applyFallbackConfirmations(conversationID: string, loadID: number, messages: Message[]): void {
        const confirmedRows = this.settleOutgoingFromHistory(messages, loadID);
        const selected = this.selectedConversation;
        if (!confirmedRows.size || selected?.id !== conversationID) return;
        if (selected.kind === 'group' && (selected.accessNeedsVerification || this.outgoingGroupNeedsVerification(conversationID))) return;
        const visibleFrom = selected.kind === 'group' ? selected.members.find(member => member.userId === this.profile?.id)?.visibleFromSequence : 0;
        const displayedIDs = new Set(this.messages.map(message => message.id));
        this.messages = this.messages.flatMap(message => {
            const confirmed = confirmedRows.get(message.id);
            if (!confirmed || message.conversationId !== conversationID) return [message];
            return visibleFrom !== undefined && confirmed.sequence >= visibleFrom && !displayedIDs.has(confirmed.id) ? [confirmed] : [];
        });
        this.changeDetector.markForCheck();
    }

    private releaseOutgoingHistoryWait(loadID: number): void {
        let released = false;
        for (const outgoing of this.outgoingMessages.values()) {
            if (outgoing.historyWait?.loadID !== loadID) continue;
            outgoing.historyWait = undefined;
            released = true;
        }
        if (!released) return;
        this.pumpOutgoingMessages();
        this.changeDetector.markForCheck();
    }

    private markMessageUncertain(outgoing: OutgoingMessage, requestID: string): void {
        if (outgoing.attempt?.requestID !== requestID) return;
        this.clearOutgoingAttempt(outgoing);
        const attempts = ++outgoing.unansweredAttempts;
        const exhausted = attempts >= MAX_UNANSWERED_ATTEMPTS;
        if (attempts === MAX_UNANSWERED_ATTEMPTS) {
            outgoing.delayedReport = this.diagnostics?.beginAttempt();
            outgoing.delayedReport?.('message_send', 'delivery_delayed');
        }
        outgoing.retryAt = exhausted ? Number.POSITIVE_INFINITY : Date.now() + 1_000 * 2 ** (attempts - 1);
        this.setOutgoingUncertain(outgoing, true);
        this.sendStatus = exhausted ? 'Message acknowledgement delayed. It will retry after reconnecting.' : 'Message acknowledgement delayed. It will retry automatically.';
        this.pumpOutgoingMessages();
        this.changeDetector.markForCheck();
    }

    private rejectOutgoingMessage(requestID: string, error: string): void {
        const outgoing = [...this.outgoingMessages.values()].find(item => item.attempt?.requestID === requestID);
        if (!outgoing) return;
        this.clearOutgoingAttempt(outgoing);
        if (TRANSIENT_SEND_REJECTIONS.has(error)) {
            outgoing.unansweredAttempts = 0;
            this.setOutgoingUncertain(outgoing, true);
            // These errors can affect every send. Pause the queue before another attempt.
            this.outgoingRejectionBackoff = Math.min(60_000, Math.max(1_000, this.outgoingRejectionBackoff * 2));
            this.outgoingResumeAt = Date.now() + this.outgoingRejectionBackoff;
            this.sendStatus = 'Message delivery delayed. It will retry automatically.';
        } else if (outgoing.group && error === 'conversation not found') {
            this.discardOutgoingMessagesFor(outgoing.message.conversationId);
        } else {
            this.diagnostics?.beginAttempt()('message_send', 'delivery_rejected');
            this.forgetOutgoingMessage(outgoing);
            this.messages = this.messages.filter(message => message.id !== outgoing.message.id);
            this.sendStatus = `Message rejected: ${error}`;
        }
        this.pumpOutgoingMessages();
        this.changeDetector.markForCheck();
    }

    private pauseOutgoingMessages(): void {
        window.clearTimeout(this.outgoingWakeTimer);
        this.outgoingWakeTimer = undefined;
        for (const outgoing of this.outgoingMessages.values()) {
            if (outgoing.attempt) {
                this.clearOutgoingAttempt(outgoing);
                this.setOutgoingUncertain(outgoing, true);
            }
            outgoing.unansweredAttempts = 0;
            outgoing.retryAt = 0;
        }
    }

    private outgoingGroupNeedsVerification(groupID: string): boolean {
        // Recovery can become ready as the old selection closes, before the facade starts verification.
        return this.staleGroupIDs.has(groupID) || this.groupAccess.isQuarantined(groupID);
    }

    // Readiness follows synchronization. Retries reuse the original client message ID so a lost
    // acknowledgement cannot create another stored message, even when the recipient chat is closed.
    private pumpOutgoingMessages(): boolean {
        window.clearTimeout(this.outgoingWakeTimer);
        this.outgoingWakeTimer = undefined;
        if (!this.socketReady || !this.outgoingMessages.size) return true;

        const queued = [...this.outgoingMessages.values()];
        const now = Date.now();
        let slots = MAX_OUTGOING_IN_FLIGHT - queued.filter(outgoing => !!outgoing.attempt).length;
        let wakeAt = Number.POSITIVE_INFINITY;
        for (const outgoing of queued) {
            if (slots === 0) break;
            const message = outgoing.message;
            if (outgoing.attempt || (outgoing.group && this.outgoingGroupNeedsVerification(message.conversationId))) continue;
            const sendAt = Math.max(outgoing.retryAt, this.outgoingResumeAt, outgoing.historyWait?.until ?? 0);
            if (sendAt > now) {
                wakeAt = Math.min(wakeAt, sendAt);
                continue;
            }
            const requestID = createRandomID();
            if (!this.dataProvider.send({...outgoing.command, request_id: requestID})) return false;
            outgoing.historyWait = undefined;
            const timeout = window.setTimeout(() => this.markMessageUncertain(outgoing, requestID), OUTGOING_ACK_TIMEOUT_MS);
            outgoing.attempt = {requestID, timeout};
            this.setOutgoingUncertain(outgoing, false);
            slots--;
        }
        if (slots > 0 && Number.isFinite(wakeAt)) this.outgoingWakeTimer = window.setTimeout(() => {
            this.pumpOutgoingMessages();
            this.changeDetector.markForCheck();
        }, wakeAt - now);
        return true;
    }

    private discardOutgoingMessagesFor(conversationID: string): void {
        const discardedRows = new Set<string>();
        for (const outgoing of this.outgoingMessages.values()) {
            if (outgoing.message.conversationId !== conversationID) continue;
            discardedRows.add(outgoing.message.id);
            this.forgetOutgoingMessage(outgoing);
        }
        if (!discardedRows.size) return;
        this.messages = this.messages.filter(message => !discardedRows.has(message.id));
        this.sendStatus = 'Undelivered messages to a group you are no longer in were discarded.';
    }

    private clearOutgoingMessages(): void {
        this.pauseOutgoingMessages();
        this.messages = this.messages.filter(message => this.outgoingMessages.get(message.clientMessageId)?.message.id !== message.id);
        this.outgoingMessages.clear();
        this.outgoingResumeAt = 0;
        this.outgoingRejectionBackoff = 0;
        this.sendStatus = '';
    }

    private restoreSelectedConversation(conversations: Conversation[]): void {
        const selectedConversationID = window.localStorage.getItem(this.selectedConversationKey);
        if (!selectedConversationID) return;
        const selectedConversation = conversations.find(item => item.id === selectedConversationID);
        if (selectedConversation) {
            // Restoring persisted navigation is not an explicit acknowledgement.
            this.selectConversationInternal(selectedConversation, true, false);
            return;
        }
        window.localStorage.removeItem(this.selectedConversationKey);
    }

    public awayFromLatest = false;
    public unreadMessageID?: string;
    private openingUnread = 0;
    private openingSequence?: number;

    private resolveUnreadBoundary(): void {
        const through = this.openingSequence;
        if (!through || !this.openingUnread || this.unreadMessageID || !this.profile?.id) return;
        const history = this.messages.filter(message => message.sequence <= through).reverse();
        this.unreadMessageID = unreadBoundary(history, this.openingUnread, this.profile.id);
    }

    private resetTimeline(unread: number): void {
        this.olderHistoryError = false;
        this.openingUnread = unread;
        this.openingSequence = undefined;
        this.awayFromLatest = false;
        this.unreadMessageID = undefined;
        this.dismissCopyFeedback();
    }

    public trackHistoryScroll(element: HTMLElement): void {
        if (!element.clientHeight || this.preserveHistoryScroll) return;
        this.awayFromLatest = element.scrollHeight - element.clientHeight - element.scrollTop > 80;
    }

    public jumpToLatest(event: MouseEvent): void {
        this.awayFromLatest = false;
        const history = this.messageHistory?.nativeElement;
        if (history) {
            if (event.detail === 0) history.focus({preventScroll: true});
            history.scrollTop = history.scrollHeight;
        }
        this.scrollToLatest();
    }

    private latestScrollFor?: string;

    private scrollToLatest(): void {
        this.latestScrollFor = this.selectedConversation?.id;
        this.changeDetector.markForCheck();
    }

    public ngAfterViewChecked(): void {
        if (!this.latestScrollFor) return;
        const conversationID = this.latestScrollFor;
        this.latestScrollFor = undefined;
        const element = this.messageHistory?.nativeElement;
        if (!element || conversationID !== this.selectedConversation?.id || this.pendingPushMessageID ||
            this.preserveHistoryScroll) return;
        element.scrollTop = element.scrollHeight;
    }
}
