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
}
#PipelineGraph: {
	pipeline: #PipelineName
	nodes!:   [...#PipelineGraphNode] & list.MaxItems(256)
}
