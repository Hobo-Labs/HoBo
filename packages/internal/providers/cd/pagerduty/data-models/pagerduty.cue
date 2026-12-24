package pagerduty

#PagerDutyId: string & =~"^[A-Z0-9]{5,32}$"
#OwnerRef:    string & =~"^owner://[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$"

#PagerDutyConfig: {
	region!:        "us" | "eu"
	serviceId!:     #PagerDutyId
	credentialRef!: #OwnerRef
	fromRef!:       #OwnerRef
}
