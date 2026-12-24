package billing

#BillingKey:         string & =~"^[!-~]{1,200}$"
#BillingLabel:       string & =~"^[^\\p{Cc}]{1,200}$"
#BillingResource:    string & =~"^[^\\p{Cc}]{1,1000}$"
#BillingTenantId:    string & =~"^[^\\p{Cc}]{1,200}$"
#BillingTime:        string & =~"^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,9})?Z$"
#BillingPeriodId:    string & =~"^[0-9]{4}-(0[1-9]|1[0-2])$"
#BillingCurrency:    string & =~"^[A-Z]{3}$"
#BillingDecimal:     string & =~"^(0|[1-9][0-9]{0,17})([.][0-9]{1,18})?$"
#BillingMinorUnits:  int & >=0 & <=9007199254740991
#BillingRevision:    int & >=1 & <=9007199254740991
#BillingBasisPoints: int & >=0 & <=10000
#BillingEventType:   string & =~"^[a-z0-9_-]+([.][a-z0-9_-]+)+$"
#BillingDimension:   "workspace" | "project" | "environment" | "camp" | "bindle" | "run" | "agent" | "team"

#BillingAttribution: {
	workspace?:   #BillingLabel
	project?:     #BillingLabel
	environment?: #BillingLabel
	camp?:        #BillingLabel
	bindle?:      #BillingLabel
	run?:         #BillingLabel
	agent?:       #BillingLabel
	team?:        #BillingLabel
}

#BillableUsage: {
	eventType!: "deployment.apply"
	unit!:      "count"
} | {
	eventType!: "run.compute"
	unit!:      "second"
} | {
	eventType!: "resource.storage"
	unit!:      "gb-month"
} | {
	eventType!: "resource.egress"
	unit!:      "gb"
}

#UsageRecord: {
	eventType:     #BillingEventType
	unit:          #BillingLabel
	usageKey:      #BillingKey
	tenantId:      #BillingTenantId
	resource:      #BillingResource
	quantity:      number & >=0 & <1000000000000000000
	timestamp:     #BillingTime
	attribution?:  #BillingAttribution
	admissionKey?: #BillingKey
}

#PlanMeter: {
	eventType:        #BillingEventType
	unit:             #BillingLabel
	category:         #BillingLabel
	includedQuantity: #BillingDecimal
	unitPriceMinor:   #BillingDecimal
	limitQuantity?:   #BillingDecimal
}

#Plan: {
	planId:                 #BillingKey
	revision:               #BillingRevision
	currency:               #BillingCurrency
	baseFeeMinor:           #BillingMinorUnits
	discountBasisPoints:    #BillingBasisPoints
	platformFeeBasisPoints: #BillingBasisPoints
	meters!:                [...#PlanMeter]
}

#Subscription: {
	tenantId:        #BillingTenantId
	planId:          #BillingKey
	planRevision:    #BillingRevision
	effectivePeriod: #BillingPeriodId
}

#SubscriptionEnd: {
	tenantId:        #BillingTenantId
	effectivePeriod: #BillingPeriodId
}

#TenantPeriod: {
	tenantId: #BillingTenantId
	periodId: #BillingPeriodId
}

#PlannedUsage: {
	eventType: #BillingEventType
	unit:      #BillingLabel
	quantity:  number & >=0 & <1000000000000000000
}

#AdmissionRequest: {
	tenantId:     #BillingTenantId
	admissionKey: #BillingKey
	at:           #BillingTime
	usage!:       [...#PlannedUsage]
	attribution?: #BillingAttribution
}

#HeldAdmission: {
	admissionKey: #BillingKey
	planId:       #BillingKey
	planRevision: #BillingRevision
	admittedAt:   #BillingTime
}

#AdmissionReference: {
	tenantId:     #BillingTenantId
	admissionKey: #BillingKey
}

#InvoiceAmount: {
	kind:             "base-fee" | "usage" | "platform-fee"
	category:         #BillingLabel
	quantity:         #BillingDecimal
	unit:             #BillingLabel
	occurrencePeriod: #BillingPeriodId
	amountMinor:      #BillingMinorUnits
}

#InvoiceDiscount: {
	kind!:            "discount"
	category:         #BillingLabel
	quantity:         #BillingDecimal
	unit:             #BillingLabel
	occurrencePeriod: #BillingPeriodId
	amountMinor:      int & >=-9007199254740991 & <=0
}

#InvoiceLine: #InvoiceAmount | #InvoiceDiscount

#Invoice: {
	invoiceId:  #BillingKey
	tenantId:   #BillingTenantId
	periodId:   #BillingPeriodId
	currency:   #BillingCurrency
	lines!:     [...#InvoiceLine]
	totalMinor: #BillingMinorUnits
	closedAt:   #BillingTime
}

#UnsettledCharge: {
	invoiceId:    #BillingKey
	providerId:   #BillingKey
	status:       "requested" | "failed" | "skipped"
	externalId?:  #BillingKey
	failureCode?: #BillingKey
	updatedAt:    #BillingTime
}

#AcceptedCharge: {
	invoiceId:  #BillingKey
	providerId: #BillingKey
	status:     "pending" | "paid"
	externalId: #BillingKey
	updatedAt:  #BillingTime
}

#InvoiceCharge: #UnsettledCharge | #AcceptedCharge

#ProviderCostRate: {
	eventType:     #BillingEventType
	unit:          #BillingLabel
	resource:      #BillingLabel
	unitCostMinor: #BillingDecimal
}

#ProviderCostBook: {
	currency: #BillingCurrency
	rates!:   [...#ProviderCostRate]
}
