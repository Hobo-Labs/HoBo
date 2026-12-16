package mcp_observations

import "list"

#Observation: {
	seq:          int & >=1 & <=9007199254740991
	observedAtMs: int & >=0 & <=9007199254740991
	evidence:     string & =~"^[a-f0-9]{64}$"
	state:        "healthy" | "unhealthy" | "unknown" | "pending" | "denied" | "allowed" | "resolved" | "failed" | "running"
	amount?:      number & >=0 & <=9007199254740991
}
#ObservationBatch: {
	rows: [...#Observation] & list.MaxItems(25)
	more: bool
}
#ObservationCursor: string & =~"^[1-9][0-9]{0,15}\\.[1-9][0-9]{0,15}\\.[A-Za-z0-9_-]{43}$"
#ObservationQuery: {
	args?: [...#ObservationCursor] & list.MaxItems(1)
}
#ObservationSource: "governance-policies" | "governance-evaluate" | "governance-denials" | "governance-approvals" | "governance-violations" | "governance-health" | "governance-drift" | "governance-budget" | "governance-audit" | "monitoring-health" | "monitoring-incidents" | "monitoring-releases" | "agent-activity" | "agent-usage" | "agent-deliveries"
#ObservationPage: {
	schemaVersion: "hobo.observations/v1"
	source:        #ObservationSource
	rows:          [...#Observation] & list.MaxItems(25)
	complete:      bool
	cursor?:       #ObservationCursor
}
