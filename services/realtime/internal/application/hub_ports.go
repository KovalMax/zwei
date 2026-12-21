package application

// Distributed hubs require all command budgets and fan-out channels. Only the
// composition root needs these combined contracts; handlers use individual ports.
type CommandRates interface {
	MessageRateCoordinator
	TypingRateCoordinator
	RealtimeRateCoordinator
	ReconciliationRateCoordinator
}

type EventPublishers interface {
	MessageCoordinator
	ReadCoordinator
	TypingCoordinator
	ConversationCoordinator
	GroupProjectionCoordinator
	ConditionalPresencePublisher
}

type PresenceDirectory interface {
	PresenceRepository
	TypingRecipientResolver
	availabilityReader
	invitationSource
}

type LivePresence interface {
	PresenceCoordinator
	activityTracker
}

type GroupAuthorization interface {
	GroupCallAuthorizer
	GroupProjectionVerifier
}

type CallOperations interface {
	CallCoordinator
	CallAdmissionCoordinator
	GroupRoomCoordinator
	GroupRoomOwnershipReader
	GroupMembershipRetirementReader
	GroupStartAttemptCoordinator
}

type callPorts struct {
	admission   CallAdmissionCoordinator
	rooms       GroupRoomCoordinator
	ownership   GroupRoomOwnershipReader
	retirements GroupMembershipRetirementReader
	attempts    GroupStartAttemptCoordinator
	projections GroupProjectionVerifier
	invitations invitationSource
}

type commandRates struct {
	message        MessageRateCoordinator
	typing         TypingRateCoordinator
	realtime       RealtimeRateCoordinator
	reconciliation ReconciliationRateCoordinator
}

type eventPublishers struct {
	message      MessageCoordinator
	read         ReadCoordinator
	typing       TypingCoordinator
	conversation ConversationCoordinator
	projection   GroupProjectionCoordinator
	presence     ConditionalPresencePublisher
}

func NewDistributedHub(
	sender MessageSender, presence PresenceDirectory, authorizer GroupAuthorization,
	coord LivePresence, rates CommandRates, publishers EventPublishers,
	delivery DeliveryRepository, cursors ReadCursorRepository, reconcile ReconciliationRepository,
	calls CallOperations, turn TURNCredentialIssuer, logger CallLogger,
) *Hub {
	hub := newHub(sender, presence, authorizer, coord, delivery, cursors, reconcile, calls, turn, logger)
	hub.typingRecipients = presence
	hub.availability = presence
	hub.activity = coord
	hub.callPorts = callPorts{
		admission: calls, rooms: calls, ownership: calls, retirements: calls,
		attempts: calls, projections: authorizer, invitations: presence,
	}
	hub.rates = commandRates{message: rates, typing: rates, realtime: rates, reconciliation: rates}
	hub.publishers = eventPublishers{
		message: publishers, read: publishers, typing: publishers,
		conversation: publishers, projection: publishers, presence: publishers,
	}
	return hub
}

// Local hubs can omit publishers and support only a subset of commands.
// Resolve optional ports once; missing budgets never enable a command.
func NewHubWithGroupCallAuthorizer(sender MessageSender, presence PresenceRepository, authorizer GroupCallAuthorizer, coord PresenceCoordinator, delivery DeliveryRepository, cursors ReadCursorRepository, reconcile ReconciliationRepository, calls CallCoordinator, turn TURNCredentialIssuer, logger CallLogger) *Hub {
	hub := newHub(sender, presence, authorizer, coord, delivery, cursors, reconcile, calls, turn, logger)
	hub.typingRecipients, _ = presence.(TypingRecipientResolver)
	hub.availability, _ = presence.(availabilityReader)
	hub.activity, _ = coord.(activityTracker)
	hub.callPorts.admission, _ = coord.(CallAdmissionCoordinator)
	hub.callPorts.rooms, _ = coord.(GroupRoomCoordinator)
	hub.callPorts.ownership, _ = coord.(GroupRoomOwnershipReader)
	hub.callPorts.retirements, _ = coord.(GroupMembershipRetirementReader)
	hub.callPorts.attempts, _ = coord.(GroupStartAttemptCoordinator)
	hub.callPorts.projections, _ = authorizer.(GroupProjectionVerifier)
	hub.callPorts.invitations, _ = presence.(invitationSource)
	hub.rates.message, _ = coord.(MessageRateCoordinator)
	hub.rates.typing, _ = coord.(TypingRateCoordinator)
	hub.rates.realtime, _ = coord.(RealtimeRateCoordinator)
	hub.rates.reconciliation, _ = coord.(ReconciliationRateCoordinator)
	hub.publishers.message, _ = coord.(MessageCoordinator)
	hub.publishers.read, _ = coord.(ReadCoordinator)
	hub.publishers.typing, _ = coord.(TypingCoordinator)
	hub.publishers.conversation, _ = coord.(ConversationCoordinator)
	hub.publishers.projection, _ = coord.(GroupProjectionCoordinator)
	hub.publishers.presence, _ = coord.(ConditionalPresencePublisher)
	return hub
}
