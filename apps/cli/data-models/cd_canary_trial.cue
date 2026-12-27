package hobo

#CdTrialPrincipal:    =~"^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,127}$"
#CdTrialMinuteQuery:  =~"^.{1,1000}$" & =~"[$]build" & =~"\\[1m\\]" & !~"\\boffset\\b" & !~"@"
#CdTrialTrafficQuery: =~"^.{1,1000}$" & =~"[$]build" & =~"\\[[$]window\\]" & !~"\\boffset\\b" & !~"@"

#CdCanaryTrial: {
	camp!:       =~"^[a-zA-Z0-9._-]{1,128}/[a-zA-Z0-9._-]{1,128}$"
	mode!:       "shadow" | "manual" | "preauthorized"
	durationMs!: int & >=20000 & <=120000
	operator!:   #CdTrialPrincipal
	errors!: {
		endpoint!:    #SignalEndpoint
		credential?:  #SignalCredential
		rate!:        #CdTrialMinuteQuery
		requests!:    #CdTrialMinuteQuery
		limit!:       number & >0 & <1
		minRequests!: int & >=1 & <=1000000
	}
	observer!: {
		name!:       #CdTrialPrincipal
		endpoint!:   #SignalEndpoint
		credential?: #SignalCredential
		requests!:   #CdTrialTrafficQuery
	}
}
