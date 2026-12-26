package hobo

#SignalName:       =~"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$"
#SignalReference:  =~"^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$"
#SignalEndpoint:   =~"^(https://[^/?#@ ]{1,253}|http://(127[.]0[.]0[.]1|localhost)(:[0-9]{1,5})?)(/[^?#@ ]{0,512})?$"
#SignalCredential: =~"^owner://[A-Za-z_][A-Za-z0-9_]{0,127}$"
#SignalQuery:      =~"^.{1,1000}$" & =~"\\[1m\\]" & !~"\\boffset\\b" & !~"@"
#SignalLogQuery:   =~"^[{].{1,1000}$"

#SignalFraction:  number & >=0 & <=1
#SignalObjective: number & >0 & <1

#SignalCohorts: {
	baseline!:  #SignalQuery
	candidate!: #SignalQuery
}

#SignalMetric: {
	baseline!:  #SignalQuery
	candidate!: #SignalQuery
	limit!:     #SignalFraction
	objective?: #SignalObjective
}

#SignalDurationMetric: {
	baseline!:  #SignalQuery
	candidate!: #SignalQuery
	limit!:     number & >=0
	objective?: #SignalObjective
}

#SignalRelease: {
	version!:     #SignalReference
	revision!:    #SignalReference
	digest!:      =~"^sha256:[a-f0-9]{64}$"
	commit!:      =~"^([a-f0-9]{40}|[a-f0-9]{64})$"
	ciRun!:       #SignalReference
	promotionId!: #SignalReference
}

#SignalBackend: {
	endpoint!:   #SignalEndpoint
	credential?: #SignalCredential
}

#CdSignalRegistration: {
	v!:           1
	project!:     #SignalReference
	service!:     #SignalName
	dependency!:  #SignalName
	environment!: #SignalReference
	deployment!: {
		stationId!: #SignalReference
		yardId!:    #SignalReference
		provider!:  #SignalReference
		region!:    #SignalReference
		baseline!:  #SignalRelease
		candidate!: #SignalRelease
	}
	metrics?: {
		endpoint!:   #SignalEndpoint
		credential?: #SignalCredential
		traffic!:    #SignalCohorts
		signals!: {
			errors?:     #SignalMetric
			latency?:    #SignalDurationMetric
			saturation?: #SignalMetric
			dependency?: #SignalMetric
			business?:   #SignalMetric
			health?:     #SignalMetric
			network?:    #SignalDurationMetric
			capacity?:   #SignalMetric
			routing?:    #SignalMetric
		}
	}
	traces?: #SignalBackend
	logs?: {
		endpoint!:   #SignalEndpoint
		credential?: #SignalCredential
		query!:      #SignalLogQuery
	}
}
