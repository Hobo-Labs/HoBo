package claimable_neon

import (
	"list"
	"strings"
)

#ClaimableNeonProjectId: =~"^[a-z0-9][a-z0-9-]{2,62}$"
#ClaimableNeonBranchId:  =~"^br-[a-z0-9-]{1,61}$"
#ClaimableNeonRegionId:  =~"^aws-[a-z0-9-]{4,40}$"
#ClaimableNeonBearer:    =~"^[A-Za-z0-9._~+/=-]+$" & strings.MinRunes(16) & strings.MaxRunes(8192)
#ClaimableNeonInstant:   =~"^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,9})?Z$"
#ClaimableNeonLifetime:  int & >0 & <=86400
#ClaimableNeonIntentKey: =~"^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$"
#ClaimableNeonSource:    strings.MinRunes(1) & strings.MaxRunes(100)

#ClaimableNeonProject: {
	id!:         #ClaimableNeonProjectId
	branch_id!:  #ClaimableNeonBranchId
	region_id!:  #ClaimableNeonRegionId
	expires_at!: #ClaimableNeonInstant
	...
}

#ClaimableNeonCapability: {
	capability!: strings.MinRunes(1) & strings.MaxRunes(64)
	granted!:    bool
	...
}

#ClaimableNeonRegistration: {
	registration_id!:    strings.MinRunes(1) & strings.MaxRunes(256)
	identity_assertion!: #ClaimableNeonBearer
	project!:            #ClaimableNeonProject
	capabilities!:       [...#ClaimableNeonCapability] & list.MinItems(1)
	...
}

#ClaimableNeonAccessToken: {
	access_token!: #ClaimableNeonBearer
	token_type!:   "Bearer"
	expires_in!:   #ClaimableNeonLifetime
	scope?:        strings.MaxRunes(1024)
	...
}

#ClaimableNeonCredentials: {
	project_id!:   #ClaimableNeonProjectId
	branch_id!:    #ClaimableNeonBranchId
	database_url!: =~"^postgres(ql)?://" & strings.MaxRunes(2048)
	expires_at!:   #ClaimableNeonInstant
	...
}

#ClaimableNeonClaimCode: {
	verification_uri_complete!: =~"^https://claimable\\.neon\\.tech/claim\\?user_code=[A-Za-z0-9-]{4,64}$"
	expires_in!:                #ClaimableNeonLifetime
	interval!:                  int & >0 & <=900
	...
}

#ClaimableNeonClaimStatus: {
	state!:      "pending" | "accepted" | "reconciled"
	reconciled!: bool
	...
}

#ClaimableNeonFailure: {
	code!:      =~"^[a-z][a-z0-9_]{0,63}$"
	message!:   string
	retryable!: bool
	...
}

#ClaimableNeonErrorBody: {
	error!: #ClaimableNeonFailure
	...
}

#ClaimableNeonIdentity: {
	projectId!: #ClaimableNeonProjectId
	assertion!: #ClaimableNeonBearer
}

#ClaimableNeonAllocation: {
	identity!:    #ClaimableNeonIdentity
	regionId!:    #ClaimableNeonRegionId
	expiresAtMs!: int & >0 & <=9007199254740991
}

#ClaimableNeonIntent: {
	state!:         "in-flight"
	key!:           #ClaimableNeonIntentKey
	source!:        #ClaimableNeonSource
	attemptedAtMs!: int & >=0 & <=9007199254740991
} | {
	state!:         "failed"
	key!:           #ClaimableNeonIntentKey
	source!:        #ClaimableNeonSource
	attemptedAtMs!: int & >=0 & <=9007199254740991
} | {
	state!:         "created"
	key!:           #ClaimableNeonIntentKey
	source!:        #ClaimableNeonSource
	attemptedAtMs!: int & >=0 & <=9007199254740991
	allocation!:    #ClaimableNeonAllocation
}
