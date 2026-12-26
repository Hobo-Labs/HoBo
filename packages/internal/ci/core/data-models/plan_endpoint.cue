package ci

#CiPlanTenantId:     string & =~"^[^\\p{Cc}\\p{Z}]([^\\p{Cc}]{0,198}[^\\p{Cc}\\p{Z}])?$"
#CiPlanAdmissionKey: string & =~"^ci:[!-~]{1,180}$"
#CiPlanLabel:        string & =~"^[^\\p{Cc}]{1,200}$"
#CiPlanResource:     string & =~"^[^\\p{Cc}]{1,1000}$"
#CiPlanTime:         string & =~"^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,9})?Z$"
#CiPlanQuantity:     number & >=0 & <1000000000000000000

#CiPlanAdmitRequest: {
	tenantId:       #CiPlanTenantId
	admissionKey:   #CiPlanAdmissionKey
	run:            #CiPlanLabel
	at:             #CiPlanTime
	computeSeconds: #CiPlanQuantity
	egressGb:       #CiPlanQuantity
}

#CiPlanAllowed: {
	verdict!:     "allow"
	planId:       #CiPlanLabel
	planRevision: int & >=1 & <=9007199254740991
	admission:    "created" | "existing"
}

#CiPlanDenied: {
	verdict!: "deny"
	code:     "plan.missing" | "plan.not-included" | "plan.limit-exceeded"
	reason:   string & !=""
}

#CiPlanSpent: verdict!: "spent"

#CiPlanSettlement: {
	tenantId:       #CiPlanTenantId
	admissionKey:   #CiPlanAdmissionKey
	run:            #CiPlanLabel
	resource:       #CiPlanResource
	completedAt:    #CiPlanTime
	computeSeconds: #CiPlanQuantity
	egressGb:       #CiPlanQuantity
}

#CiPlanRelease: {
	tenantId:     #CiPlanTenantId
	admissionKey: #CiPlanAdmissionKey
}

#CiPlanSettled: settled!: true

#CiPlanReleased: released: bool

#PlanEndpointRecord: #CiPlanAdmitRequest | #CiPlanAllowed | #CiPlanDenied | #CiPlanSpent | #CiPlanSettlement | *#CiPlanRelease | #CiPlanSettled | #CiPlanReleased
#PlanEndpoint:       *#PlanEndpointRecord | #Ci
