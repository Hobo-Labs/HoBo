package data_models

#ExecutionAvailability: "available" | "credential-required" | "unsupported" | "unknown"

#LiveRun: {
	url:      #TermsUrl
	revision: string & =~"^[0-9a-f]{40}$"
	target:   #InputText
	date:     #CalendarDate
	outcome!: "passed"
}

#LiveExecution: {
	mode!:        "live"
	availability: #ExecutionAvailability
	run?:         #LiveRun
}

#NonLiveExecution: {
	mode!:        "simulation" | "browser" | "emulator" | "local" | "unknown"
	availability: "available" | "unsupported" | "unknown"
}

#ExecutionEvidence: #LiveExecution | #NonLiveExecution
