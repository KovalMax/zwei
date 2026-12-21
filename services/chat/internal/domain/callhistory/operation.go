package callhistory

import (
	"errors"

	"github.com/google/uuid"
)

var ErrInvalidOperation = errors.New("invalid call acknowledgement")

type Operation struct {
	ID uuid.UUID `json:"operation_id"`
}
