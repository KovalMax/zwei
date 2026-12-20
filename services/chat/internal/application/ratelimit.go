package application

import (
	"context"

	"github.com/google/uuid"
)

const (
	RateBucketMessageMutation    = "message-mutation"
	RateBucketMessageChanges     = "message-changes"
	RateBucketReceiptDetails     = "receipt-details"
	RateBucketReceiptSync        = "receipt-sync"
	RateBucketSearch             = "search"
	RateBucketConversationList   = "conversation-list"
	RateBucketConversationCreate = "conversation-create"
	RateBucketConversationGet    = "conversation-get"
	RateBucketGroupList          = "group-list"
	RateBucketOrganization       = "organization"
	RateBucketOrganizationChange = "organization-change"
	RateBucketGroupGet           = "group-get"
	RateBucketGroupMutation      = "group-mutation"
	RateBucketHistory            = "history"
	RateBucketCallHistory        = "call-history"
	RateBucketPicture            = "picture"
	RateBucketPictureChange      = "picture-change"
	RateBucketMessage            = "message"
)

// RequestLimiter is the shared user-scoped admission port for chat HTTP use cases.
type RequestLimiter interface {
	Allow(context.Context, uuid.UUID, string) (bool, error)
}
