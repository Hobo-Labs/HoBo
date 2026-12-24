package billing_record

#Text:         string & =~"^[^\\x00-\\x1f\\x7f-\\x9f]{1,200}$"
#Amount:       string & =~"^(0|[1-9][0-9]{0,59})(\\.[0-9]{1,36})?$"
#SignedAmount: string & =~"^-?(0|[1-9][0-9]{0,59})(\\.[0-9]{1,36})?$"
#Currency:     string & =~"^[A-Z]{3}$"
#Instant:      string & =~"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,3})?Z$"

#Window: {
	start: #Instant
	end:   #Instant
}

#FocusBillingRow: {
	providerChargeId:      #Text
	agreementId:           #Text
	chargeId:              #Text
	resourceId?:           #Text
	creditId?:             #Text
	billingPeriodStart:    #Instant
	billingPeriodEnd:      #Instant
	chargePeriodStart:     #Instant
	chargePeriodEnd:       #Instant
	billedCostDecimal:     #SignedAmount
	currency:              #Currency
	effectiveCostDecimal?: #SignedAmount
	consumedQuantity?:     #Amount
	consumedUnit?:         #Text
	category:              "usage" | "purchase" | "credit" | "adjustment" | "tax"
	completeness:          "complete" | "partial"
	focusVersion?:         #Text
}

#QuotedResource: {
	resource:      #Text
	amount:        #Amount
	stoppedAmount: #Amount
	once?:         bool
	quantity?:     #Amount
	unit?:         #Text
}

#QuotedCredit: {
	id:      #Text
	granted: #Amount
	applied: #Amount
	starts?: #Instant
	expires: #Instant
}

#ApprovedQuote: {
	currency:    #Currency
	minorDigits: int & >=0 & <=4
	window:      #Window
	resources:   [...#QuotedResource] & [_, ...]
	credit?:     #QuotedCredit
}

#Pause: {
	from:   #Instant
	until?: #Instant
}

#ModelUsage: {
	name: #Text
	url:  string & =~"^https://[A-Za-z0-9.-]+(/[A-Za-z0-9._~/-]*)?$"
}

#BillingRecord: {
	quote:       #ApprovedQuote
	period:      #Window
	charges:     [...#FocusBillingRow]
	pauses?:     [...#Pause]
	modelUsage?: #ModelUsage
}
