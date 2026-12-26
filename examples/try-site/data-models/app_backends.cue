package app_catalog

#CalendarDate: =~"^([0-9]{4}-((0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])|(0[469]|11)-(0[1-9]|[12][0-9]|30)|02-(0[1-9]|1[0-9]|2[0-8]))|([0-9]{2}(0[48]|[2468][048]|[13579][26])|([02468][048]|[13579][26])00)-02-29)$"

#ReadSource: {
	url:  #WebLink
	read: #CalendarDate
}

#BackendRun: {
	date:      #CalendarDate
	software!: [#Title, ...#Title]
}

#ProvenFeature: {
	status!: "live" | "local"
	how:     #Line
	source:  #ReadSource
	run:     #BackendRun
}

#MissingFeature: {
	status!: "planned" | "unsupported"
	how:     #Line
	source:  #ReadSource
	next:    #Line
}

#BackendFeature: #ProvenFeature | #MissingFeature

#Backend: {
	id:             #AppId
	name:           #Title
	summary:        #Line
	sql:            #BackendFeature
	authentication: #BackendFeature
	files:          #BackendFeature
	realtime:       #BackendFeature
}
