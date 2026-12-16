package resolution

import "strings"

#ResolutionPendingMeta: {
	idempotencyKey:  =~"^pending:[0-9a-f]{64}$"
	candidateId:     =~"^sha256:[0-9a-f]{64}$"
	cursor:          string & strings.MaxRunes(4096)
	decisionId:      string & !=""
	code!:           "SOURCE_PENDING"
	attempt:         int & >=0 & <=5
	nextAttemptAtMs: int & >=0 & <=9007199254740991
	operator:        bool
}

#ResolutionVerifiedMeta: {
	idempotencyKey: =~"^resolved:[0-9a-f]{64}$"
	candidateId:    =~"^sha256:[0-9a-f]{64}$"
	decisionId:     string & !=""
	origin:         =~"^sha256:[0-9a-f]{64}$"
	evidence:       [...=~"^sha256:[0-9a-f]{64}$"]
	operator:       bool
}
