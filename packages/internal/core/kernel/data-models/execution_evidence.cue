package data_models

import "strings"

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

#RunText:     string & =~"^[^<>\\p{C}\\p{Z}]([^<>\\p{C}\\p{Zl}\\p{Zp}]*[^<>\\p{C}\\p{Z}])?$" & strings.MaxRunes(240)
#RunVersion:  string & =~"^sha256:[0-9a-f]{64}$"
#RunArtifact: string & =~"^([a-z0-9][a-z0-9.-]*:[0-9]{1,5}/)?[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9_][A-Za-z0-9._-]*)?@sha256:[0-9a-f]{64}$" & strings.MaxRunes(300)

#PassedStep: {
	verdict!:   "passed"
	result:     #RunText
	durationMs: int & >=0 & <=86400000
}

#OpenStep: {
	verdict!: "failed" | "never-run" | "not-applicable"
	reason:   #RunText
}

#RunStep: #PassedStep | #OpenStep

#RunSteps: {
	probe!:    #RunStep
	firstUse!: #RunStep
	backup!:   #RunStep
	restore!:  #RunStep
	teardown!: #RunStep
}

#MeasuredRange: {
	min:    int & >=0 & <=1073741824
	spread: int & >=0 & <=1073741824
}

#RunResources: {
	scope:       #RunText
	samples:     int & >=1 & <=1000000
	memoryMb!:   #MeasuredRange
	cpuPercent!: #MeasuredRange
}

#TestRun: {
	mode!:      "browser" | "emulator" | "local" | "live"
	url?:       #TermsUrl
	revision:   string & =~"^[0-9a-f]{40}$"
	version:    #RunVersion
	target:     #InputText
	date:       #CalendarDate
	durationMs: int & >=0 & <=86400000
	artifacts!: [...#RunArtifact]
	resources?: #RunResources
	steps!:     #RunSteps
	if mode == "live" {
		url!: #TermsUrl
	}
}
