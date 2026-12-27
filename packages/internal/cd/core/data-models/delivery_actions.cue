package delivery_actions

import "strings"

#PipelineName:   string & =~"^[!-~]{1,253}$"
#SourceName:     string & =~"^[!-~]{1,253}$"
#CampId:         string & =~"^[!-~]{1,253}$"
#SetId:          string & =~"^[!-~]{1,253}$"
#PromotionId:    string & =~"^(promo|rollback|preview)_[0-9a-f]{24}$"
#ProposalId:     string & =~"^proposal_[0-9a-f]{24}$"
#VerificationId: string & =~"^ver-[0-9a-f]{32}$"
#Reason:         string & =~"\\S" & strings.MaxRunes(1024)
#RequestKey:     string & =~#"^[^\x00-\x1f\x7f]{1,128}$"# & =~#"\S"#
#Timestamp:      string & =~"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z$"
#Principal:      string & =~"^[a-z][a-z0-9-]*:.+$"

#PromoteOriginAction: {
	verb!:           "promote-origin"
	pipeline!:       #PipelineName
	node!:           #PipelineName
	origin!:         #SourceName
	idempotencyKey?: #RequestKey
}
#ApproveAction: {
	verb!: "approve"
	id!:   #PromotionId | #ProposalId
}
#RejectAction: {
	verb!:   "reject"
	id!:     #PromotionId | #ProposalId
	reason!: #Reason
}
#AbortAction: {
	verb!:   "abort"
	id!:     #PromotionId
	reason!: #Reason
}
#RetryVerificationAction: {
	verb!:           "retry-verification"
	id!:             #VerificationId
	reason!:         #Reason
	idempotencyKey!: #RequestKey
}
#RollbackAction: {
	verb!:           "rollback"
	campId!:         #CampId
	toSetId?:        #SetId
	reason!:         #Reason
	idempotencyKey!: #RequestKey
}
#CanaryTrialAction: {
	verb!:           "canary-trial"
	id!:             #PromotionId
	campId!:         #CampId
	mode!:           "manual" | "preauthorized"
	scope!:          string & =~"^[a-f0-9]{64}$"
	reason!:         #Reason
	idempotencyKey!: #RequestKey
}
#DeliveryAction:   #PromoteOriginAction | #ApproveAction | #RejectAction | #AbortAction | #RetryVerificationAction | #RollbackAction | #CanaryTrialAction
#ProposableAction: #RejectAction | #AbortAction | #RetryVerificationAction | #RollbackAction | #CanaryTrialAction

#DeliveryActionProposed: {
	proposalId!: #ProposalId
	app!:        string
	buildId!:    string
	action!:     #ProposableAction
	proposedBy!: #Principal
	proposedAt!: #Timestamp
	expiresAt!:  #Timestamp
}
#DeliveryActionDecided: {
	proposalId!: #ProposalId
	decision!:   "approved" | "rejected"
	decidedBy!:  #Principal
	decidedAt!:  #Timestamp
	decisionId!: string & !=""
	reason?:     #Reason
}
#DeliveryActionSettled: {
	proposalId!: #ProposalId
	outcome!:    "applied" | "refused"
	settledAt!:  #Timestamp
	subject!:    string
	code?:       string & !=""
	message?:    string
}
