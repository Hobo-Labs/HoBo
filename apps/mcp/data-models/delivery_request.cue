package mcp_cd

import "strings"

#DeliveryVerb:    "promote-origin" | "reject" | "abort" | "retry-verification" | "rollback"
#DeliverySubject: string & =~"^[!-~]{1,253}$"
#DeliveryReason:  string & =~"\\S" & strings.MaxRunes(1024)
#DeliveryKey:     string & =~"^[ -~]{1,128}$" & =~"\\S"

#PromoteOriginRequest: {
	verb!:           "promote-origin"
	origin!:         #DeliverySubject
	pipeline!:       #DeliverySubject
	node!:           #DeliverySubject
	idempotencyKey?: #DeliveryKey
}
#StopPromotionRequest: {
	verb!:   "reject" | "abort"
	id!:     #DeliverySubject
	reason!: #DeliveryReason
}
#RetryVerificationRequest: {
	verb!:           "retry-verification"
	id!:             #DeliverySubject
	reason!:         #DeliveryReason
	idempotencyKey?: #DeliveryKey
}
#RollbackRequest: {
	verb!:           "rollback"
	campId!:         #DeliverySubject
	toSetId?:        #DeliverySubject
	reason!:         #DeliveryReason
	idempotencyKey?: #DeliveryKey
}
#DeliveryRequest: #PromoteOriginRequest | #StopPromotionRequest | #RetryVerificationRequest | #RollbackRequest

#DeliveryReceipt: {
	status!: "proposed" | "applied"
	verb!:   #DeliveryVerb
	id!:     string & !=""
}
