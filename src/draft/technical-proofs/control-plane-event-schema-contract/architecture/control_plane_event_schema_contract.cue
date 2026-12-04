// CUE constraints for every protobuf type in this package's schema, so the
// architecture guard can confirm the data shapes are bounded at parse time.

package architecture_evidence

#ControlPlaneEvent: {
	type: string
	if type == "match.Decided" {
		schemaVersion: 1
		data:          #MatchDecided
	}
	...
}
#ActorRef: {...}
#DeploymentPlanned: {...}
#MatchDecided: {
	resourceId: string & !=""
	winner:     string & !=""
	ranking: [#RankedDefinition, ...#RankedDefinition]
	rejectedCandidates: [...#RejectedCandidate]
	objective:          "min-cost" | "latency" | "single-provider" | "carbon" | "maximize-credits"
	tie:                bool
	catalogContentHash: =~"^sha256:[a-f0-9]{64}$"
}
#RankedDefinition: {
	definitionId:   string & !=""
	region?:        string & !=""
	specificity:    number
	priority:       number
	objectiveScore: number
	rank:           number
	rationale?:     string & !=""
}
#RejectedCandidate: {
	definitionId: string & !=""
	reason:       string & !=""
}
#DispatchDecided: {...}
#LedgerInput: {...}
#DispatchCandidate: {...}
#DeploymentPlanRejected: {...}
#SetCreated: {...}
#DeltaOpened: {...}
#DeltaUpdated: {...}
#DeltaApplied: {...}
#ResourceFact: {...}
#ExecFact: {...}
#DeploymentRolledBack: {...}
#DeploymentDeployed: {...}
