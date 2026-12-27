package release_watch

#Digest:  string & =~"^[a-f0-9]{64}$"
#Instant: int & >=0 & <=9007199254740991
#Minute:  int & >=0 & <=150119987579
#Name:    string & =~"^[!-~]{1,253}$"

#ReleaseWatchSignal: "application" | "infrastructure" | "control" | "mixed" | "telemetry-gap"

#ReleaseWatchRelease: {
	version!:     #Name
	revision!:    #Name
	digest!:      string & =~"^sha256:[a-f0-9]{64}$"
	commit!:      string & =~"^([a-f0-9]{40}|[a-f0-9]{64})$"
	ciRun!:       #Name
	promotionId!: #Name
}

#ReleaseWatchSubject: {
	project!:     #Name
	service!:     #Name
	exposedAtMs!: #Instant
	deployment!: {
		stationId!: #Name
		yardId!:    #Name
		campId!:    #Name
		provider!:  #Name
		region!:    #Name
		baseline!:  #ReleaseWatchRelease
		candidate!: #ReleaseWatchRelease
	}
}

#ReleaseWatchErrors: {
	rate!:     number & >=0 & <=1
	requests!: int & >=0 & <=9007199254740991
}

#ReleaseWatchIncident: {
	id!:           #Digest
	signal!:       #ReleaseWatchSignal
	openedAtMs!:   #Instant
	detectedAtMs!: #Instant
}

#ReleaseWatchMinute: {
	minute!:      #Minute
	watchedFrom!: #Minute
	readAtMs!:    #Instant
	serving!:     "canary" | "baseline" | "candidate"
	late!:        bool
	subject!:     #ReleaseWatchSubject
	errors!: {
		baseline?:  #ReleaseWatchErrors
		candidate?: #ReleaseWatchErrors
	}
	available!: {
		baseline?:  bool
		candidate?: bool
	}
	lagSeconds?: number & >=0
	incident?:   #ReleaseWatchIncident
}

#ReleaseWatchOutcome: {
	incident!:     #Digest
	signal!:       #ReleaseWatchSignal
	result!:       "recovered" | "superseded" | "unverified"
	detectedAtMs!: #Instant
	endedAtMs!:    #Instant
}
