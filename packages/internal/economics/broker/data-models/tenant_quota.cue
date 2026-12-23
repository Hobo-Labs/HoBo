package tenant_quota

#TenantQuotaResourceKind: "deployments" | "yards" | "databases" | "storage-bytes" | "concurrent-builds"
#TenantQuotaKey:          string & =~"^[!-~]{1,200}$"
#TenantQuotaTime:         string & =~"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,9})?Z$"
#TenantQuotaCount:        int & >=0 & <=9007199254740991
#TenantQuotaPositive:     int & >=1 & <=9007199254740991

#TenantQuotaLimitChange: {
	tenantId:         #TenantQuotaKey
	kind:             #TenantQuotaResourceKind
	maxUnits:         #TenantQuotaCount
	expectedRevision: int & >=0 & <9007199254740991
}

#TenantQuotaLimit: {
	tenantId:  #TenantQuotaKey
	kind:      #TenantQuotaResourceKind
	maxUnits:  #TenantQuotaCount
	revision:  #TenantQuotaPositive
	updatedAt: #TenantQuotaTime
}

#TenantQuotaClaimRequest: {
	tenantId: #TenantQuotaKey
	claimKey: #TenantQuotaKey
	kind:     #TenantQuotaResourceKind
	units:    #TenantQuotaPositive
}

#TenantQuotaClaimReference: {
	tenantId: #TenantQuotaKey
	claimKey: #TenantQuotaKey
}

#TenantQuotaClaim: {
	tenantId:    #TenantQuotaKey
	claimKey:    #TenantQuotaKey
	kind:        #TenantQuotaResourceKind
	units:       #TenantQuotaPositive
	claimedAt:   #TenantQuotaTime
	releasedAt?: #TenantQuotaTime
}

#TenantQuotaReference: {
	tenantId: #TenantQuotaKey
}

#TenantQuotaClosure: {
	tenantId: #TenantQuotaKey
	closedAt: #TenantQuotaTime
}

#TenantQuotaResourceUsage: {
	kind:      #TenantQuotaResourceKind
	maxUnits:  #TenantQuotaCount
	usedUnits: #TenantQuotaCount
	revision:  #TenantQuotaPositive
	updatedAt: #TenantQuotaTime
}

#TenantQuotaUsage: {
	tenantId:   #TenantQuotaKey
	closedAt?:  #TenantQuotaTime
	resources!: [...#TenantQuotaResourceUsage]
}
