package canary_trial

#Digest:  string & =~"^[a-f0-9]{64}$"
#Instant: int & >0 & <=9007199254740991
#Name:    string & =~"^[!-~]{1,253}$"

#CanaryTrialMode:       "shadow" | "manual" | "preauthorized"
#CanaryTrialDurationMs: int & >=20000 & <=120000

#CanaryTrialState: "reserved" | "reduced" | "confirmed" | "restoring" | "restored" | "completed" | "escalated" | "superseded" | "abandoned"

#CanaryTrialRecord: {
	receipt!:          #Digest
	incident!:         #Digest
	ceiling!:          #Digest
	scope!:            #Digest
	evidence!:         #Digest
	rolloutId!:        string & =~"^rollout-[a-f0-9]{32}$"
	current!:          #Name
	predecessor!:      #Name
	mode!:             "manual" | "preauthorized"
	operator!:         #Name
	grantId!:          #Name
	grantExpiresAtMs!: #Instant
	reservedAtMs!:     #Instant
	deadlineAtMs!:     #Instant
	state!:            #CanaryTrialState
	atMs!:             #Instant
	verified!:         bool
}
