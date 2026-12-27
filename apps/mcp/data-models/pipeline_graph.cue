package mcp_cd

import "list"

#PipelineName:  string & =~"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$"
#AutoPromotion: "AUTO_PROMOTION_DISABLED" | "AUTO_PROMOTION_NEWEST" | "AUTO_PROMOTION_MATCH_UPSTREAM" | "AUTO_PROMOTION_MATCH_NODE"
#Availability:  "AVAILABILITY_ONE_OF" | "AVAILABILITY_ALL" | "AVAILABILITY_QUORUM"

#GraphOriginSlot: {
	name:           string & !=""
	fromSources?:   [...string]
	autoPromotion?: #AutoPromotion
}
#GraphHold: {
	slot?:    string
	pipeline: #PipelineName
	node:     #PipelineName
	buildId:  string & !=""
	heldAtMs: int & >=0 & <=9007199254740991
}
#GraphAvailableBuild: {
	pipeline:     #PipelineName
	node:         #PipelineName
	buildId:      string & !=""
	via?:         [...string]
	availableAt?: string
}
#GraphCamp: {
	campId:   string & !=""
	buildId?: string
	setId?:   string
}
#GraphQualified: {
	campIds!: [...string]
	buildId?: string
}
#PipelineGraphNode: {
	name:           #PipelineName
	fromSources!:   [...string]
	fromNodes!:     [...#PipelineName]
	originSlots!:   [...#GraphOriginSlot]
	holds!:         [...#GraphHold]
	availability?:  #Availability
	autoPromotion?: #AutoPromotion
	available!:     [...#GraphAvailableBuild]
	camps!:         [...#GraphCamp]
	placement?:     string & !=""
	decisionId?:    string
	qualified?:     #GraphQualified
	delivery?:      #GraphDelivery
}
#GraphReason: {
	code!:        string & !=""
	message!:     string
	remediation?: string
	subject?:     string
}
#GraphPromotion: {
	promotionId!: string & !=""
	state!:       string & !=""
	buildId!:     string & !=""
	campIds!:     [...string]
	requestedBy!: string
	requestedAt!: string
	reasons!:     [...#GraphReason]
}
#GraphCandidate: {
	buildId!:         string & !=""
	alias!:           string
	lineage!:         "ready" | "soaking" | "none"
	availableAt!:     string
	remainingSoakMs!: int & >=0 & <=9007199254740991
}
#GraphExemption: {
	buildId!:    string & !=""
	campId!:     string & !=""
	approvedBy!: string
	approvedAt!: string
	expiresAt!:  string
	reason!:     string
}
#GraphVerification: {
	verificationId!: string & !=""
	campId!:         string & !=""
	buildId!:        string & !=""
	verdict!:        string & !=""
	startedAt!:      string
	finishedAt?:     string
	rerunOf?:        string
	requestedBy?:    string
	requestReason?:  string
	reasons!:        [...#GraphReason]
}
#GraphDelivery: {
	candidates!:    [...#GraphCandidate]
	exemptions!:    [...#GraphExemption]
	approvals!:     [...#GraphPromotion]
	moving!:        [...#GraphPromotion]
	finished!:      [...#GraphPromotion]
	verifications!: [...#GraphVerification]
}
#GraphProposalVerb: #DeliveryVerb | "canary-trial"
#GraphProposal: {
	proposalId!: string & !=""
	verb!:       #GraphProposalVerb
	subject!:    string & !=""
	reason!:     string & !=""
	proposedBy!: string & !=""
	expiresAt!:  string & !=""
}
#PipelineGraph: {
	pipeline:   #PipelineName
	nodes!:     [...#PipelineGraphNode] & list.MaxItems(256)
	proposals?: [...#GraphProposal]
}
