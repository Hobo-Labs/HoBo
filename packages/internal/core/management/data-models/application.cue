package management

import "list"

#ApplicationText:     string & =~"^[^\\p{Cc}]{1,240}$"
#ApplicationTime:     int & >=0 & <=8640000000000000
#ApplicationMebibyte: int & >=0 & <=9007199254740991
#ApplicationAddress:  string & =~"^(https://[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?|http://127\\.0\\.0\\.1)(:[1-9][0-9]{0,4})?(/[A-Za-z0-9/_.-]{0,512})?$"
#ApplicationGuide: {
	label: #ApplicationText
	url:   #ApplicationAddress
}
#ApplicationIdentifier: string & =~"^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$"
#ApplicationScope: {
	tenant:      #ApplicationIdentifier
	project:     #ApplicationIdentifier
	environment: #ApplicationIdentifier
	resource:    #ApplicationIdentifier
}
#ApplicationService: {
	name:      #OperationName
	state:     "starting" | "healthy" | "unhealthy" | "stopped" | "unknown"
	dependsOn!: [...#OperationName] & list.MaxItems(64)
	recovery?: #ApplicationText
}
#ApplicationCapacity: {
	usedMiB:  #ApplicationMebibyte
	totalMiB: #ApplicationMebibyte & >=1
}
#ApplicationCharge: {
	item:           #ApplicationText
	monthlyMicros?: int & >=0 & <=9007199254740991
	currency:       string & =~"^[A-Z]{3}$"
}
#ApplicationLog: {
	atMs:    #ApplicationTime
	service: #OperationName
	level:   "info" | "warning" | "error"
	code:    string & =~"^[a-z][a-z0-9-]{0,63}$"
}
#ApplicationObservation: {
	scope:           #ApplicationScope
	name:            #ApplicationText
	revision:        #ApplicationIdentifier
	evidenceRef:     #ApplicationIdentifier
	observedAtMs:    #ApplicationTime
	install:         "starting" | "complete" | "failed" | "stopped" | "unknown"
	reachability:    "reachable" | "unexpected-response" | "unreachable" | "unknown"
	ownerAccess:     "confirmed" | "not-applicable" | "unknown"
	model:           "needed" | "owner-confirmed" | "not-applicable" | "unknown"
	tls:             "valid" | "failed" | "loopback-only" | "unknown"
	lastHealthyAtMs?: #ApplicationTime
	address?:        #ApplicationAddress
	services!: [...#ApplicationService] & list.MaxItems(64)
	logs!: [...#ApplicationLog] & list.MaxItems(200)
	guides!: [...#ApplicationGuide] & list.MaxItems(12)
	stoppedCharges?: [...#ApplicationCharge] & list.MaxItems(24)
	cpuPercent?:     number & >=0 & <=100
	memory?:         #ApplicationCapacity
	disk?:           #ApplicationCapacity
	update?:         "current" | "available"
	backupVerifiedAtMs?: #ApplicationTime
}
