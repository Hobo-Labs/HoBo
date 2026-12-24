package escalation

import "strings"

#Instant:    int & >=0 & <=9007199254740991
#Identity:   string & =~"^[A-Za-z0-9][A-Za-z0-9._:/|-]{0,254}$"
#IncidentId: string & =~"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$"
#Step:       int & >=1 & <=4294967295

#EscalationPolicy: {
	rotationId!:   #Identity
	ackTimeoutMs!: int & >=60000 & <=86400000
	maxRounds!:    int & >=1 & <=10
}

#EscalationOpened: {
	incidentId!: #IncidentId
	title!:      string & strings.MinRunes(1) & strings.MaxRunes(255)
	details?:    string & strings.MinRunes(1) & strings.MaxRunes(4096)
	policy!:     #EscalationPolicy
	openedAtMs!: #Instant
}

#EscalationPageAttempted: {
	incidentId!:    #IncidentId
	step!:          #Step
	round!:         int & >=1 & <=10
	responderId!:   #Identity
	attemptedAtMs!: #Instant
}

#EscalationPageAccepted: {
	incidentId!:   #IncidentId
	step!:         #Step
	pageRef!:      #Identity
	acceptedAtMs!: #Instant
	deadlineAtMs!: #Instant
}

#EscalationPageRejected: {
	incidentId!:   #IncidentId
	step!:         #Step
	code!:         string & =~"^[a-z0-9][a-z0-9-]{0,63}$"
	rejectedAtMs!: #Instant
}

#EscalationPageDelivered: {
	incidentId!:    #IncidentId
	step!:          #Step
	receiptId!:     #Identity
	responderId!:   #Identity
	deliveredAtMs!: #Instant
}

#EscalationDeadlineMissed: {
	incidentId!: #IncidentId
	step!:       #Step
	missedAtMs!: #Instant
}

#EscalationAnswered: {
	incidentId!:   #IncidentId
	evidenceId!:   #Identity
	responderId!:  #Identity
	decision!:     "acknowledged" | "resolved"
	answeredAtMs!: #Instant
}

#EscalationExhausted: {
	incidentId!:    #IncidentId
	step!:          #Step
	exhaustedAtMs!: #Instant
}
