package hobo

#CdMinuteErrors: {
	endpoint!:    #SignalEndpoint
	credential?:  #SignalCredential
	rate!:        #CdTrialMinuteQuery
	requests!:    #CdTrialMinuteQuery
	limit!:       number & >0 & <1
	minRequests!: int & >=1 & <=1000000
}

#CdProbeUrl: =~"^https://[^/?#@ ]{1,253}/[^?#@ ]{0,512}$"

#CdReleaseWatch: {
	camp!:     =~"^[a-zA-Z0-9._-]{1,128}/[a-zA-Z0-9._-]{1,128}$"
	response?: "observe" | "supervised"
	notify?:   "log" | "on-call"
	errors!:   #CdMinuteErrors
	availability!: {
		baseline!:  #CdProbeUrl
		candidate!: #CdProbeUrl
	}
	reconciliation!: maxLagSeconds!: int & >=1 & <=86400
}
