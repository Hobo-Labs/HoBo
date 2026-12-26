package data_models

#RecordingDay:      string & =~"^20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$"
#RecordingTime:     string & =~"^20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]Z$"
#RecordingMs:       int & >=0 & <=604800000
#RecordingCount:    int & >=0 & <=10000
#RecordingLine:     string & =~"^[^<>\\s]([^<>\\n\\r]{0,398}[^<>\\s])?$"
#RecordingRevision: string & =~"^[0-9a-f]{40}$"
#RecordingDigest:   string & =~"^sha256:[0-9a-f]{64}$"
#RecordingStepId:   "example" | "sign-in" | "price" | "progress" | "conversation" | "reopen" | "export" | "removal"

#RecordingStep: {
	id:         #RecordingStepId
	startsAtMs: #RecordingMs
	imageAlt:   #RecordingLine
	transcript: #RecordingLine
}

#RecordingCut: {
	atMs:      #RecordingMs
	removedMs: int & >=1 & <=604800000
	reason:    #RecordingLine
}

#RecordingFile: {
	name:   string & =~"^[a-z][a-z-]*[.](mp4|vtt|png)$"
	digest: #RecordingDigest
}

#RecordingReview: {
	date:       #RecordingDay
	frames!:    "clear"
	audio!:     "clear"
	captions!:  "clear"
	addresses!: "clear"
	record:     #RecordingDigest
	files!:     [...#RecordingFile]
}

#RecordingWalkthrough: {
	date:               #RecordingDay
	guideVersion:       int & >=1 & <=10000
	freshAccount!:      true
	finished:           bool
	actions:            #RecordingCount
	elapsedMs:          #RecordingMs
	errors:             #RecordingCount
	terminalCommands:   #RecordingCount
	configurationEdits: #RecordingCount
	extraSetup!:        [...#RecordingLine]
}

#FirstUseRecording: {
	schemaVersion!: "hobo.first-use-recording/v1"
	execution!:     "live"
	guideVersion:   int & >=1 & <=10000
	bundle:         #RecordingDigest
	hoboRevision:   #RecordingRevision
	nodRevision:    #RecordingRevision
	startedAt:      #RecordingTime
	endedAt:        #RecordingTime
	retestOn:       #RecordingDay
	durationMs:     int & >=1 & <=604800000
	cuts!:          [...#RecordingCut]
	steps!:         [#RecordingStep, ...#RecordingStep]
	review:         #RecordingReview
	walkthrough?:   #RecordingWalkthrough
}
