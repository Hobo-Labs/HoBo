package checkout_evidence

#Micros:    int & >=0 & <=1000000000000
#ElapsedMs: int & >=0 & <=86400000
#Percent:   0 | 10 | 50 | 100
#Host:      "AWS" | "Cloudflare"
#Stage:     "baseline" | "transition" | "ramp-10" | "ramp-50" | "ramp-100" | "restored"

#EvidenceOffer: {
	host:           #Host
	estimateMicros: #Micros
	creditMicros:   #Micros
	netMicros:      #Micros
}

#EvidenceDecision: {
	atMs:      #ElapsedMs
	capMicros: #Micros
	offers!:   [...#EvidenceOffer]
	selected:  #Host | null
	reason:    "credits-preferred" | "lowest-cost-within-budget" | "incumbent-held-hysteresis" | "budget-exhausted"
	outcome:   "noop" | "reapplied" | "rolled-back" | "denied"
}

#EvidenceRoute: {
	atMs:              #ElapsedMs
	cloudflarePercent: #Percent
}

#EvidenceHealth: {
	atMs:            #ElapsedMs
	stage:           #Stage
	host:            #Host
	ready:           bool
	stableUrlServed: bool | null
	healthy:         bool
}

#EvidenceRequest: {
	atMs:   #ElapsedMs
	stage:  #Stage
	status: (int & >=100 & <=599) | null
	ms:     #ElapsedMs
	host:   #Host | null
}

#EvidenceRefusal: {
	atMs:      #ElapsedMs
	capMicros: #Micros
	reason!:   "budget-exhausted"
}

#EvidenceFault: {
	atMs:       #ElapsedMs
	kind!:      "canary-process-stopped"
	recoveryMs: #ElapsedMs
}

#EvidenceTotals: {
	requests:   int & >=0 & <=100000
	aws:        int & >=0 & <=100000
	cloudflare: int & >=0 & <=100000
	failed:     int & >=0 & <=100000
	refused:    int & >=0 & <=100000
	latencyMs: {
		p50: #ElapsedMs
		p95: #ElapsedMs
		max: #ElapsedMs
	}
}

#EvidenceApproval: {
	engine!:               "staging-policy"
	effect!:               "allow"
	action!:               "routing.plan"
	spendAllowanceMicros!: null
}

#EvidenceRun: {
	startedAt:  string & =~"^20[0-9]{2}-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$"
	approval:   #EvidenceApproval
	decisions!: [...#EvidenceDecision]
	routes!:    [...#EvidenceRoute]
	health!:    [...#EvidenceHealth]
	requests!:  [...#EvidenceRequest]
	refusals!:  [...#EvidenceRefusal]
	totals:     #EvidenceTotals
}

#CheckoutEvidence: {
	execution!:               "local"
	pricing!:                 "synthetic"
	billedMicros!:            null
	revision:                 string & =~"^[0-9a-f]{40}$"
	checkoutRevision:         string & =~"^checkout-[0-9]{1,4}$"
	nodeVersion:              string & =~"^[0-9]{2}[.][0-9]{1,2}[.][0-9]{1,2}$"
	probeIntervalMs:          int & >=1 & <=10000
	minSavingsToSwitchMicros: #Micros
	budget:                   #EvidenceRun
	recovery: {
		fault: #EvidenceFault
		run:   #EvidenceRun
	}
}
