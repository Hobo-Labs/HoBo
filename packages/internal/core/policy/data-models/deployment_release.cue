package data_models

#ReleaseDate: string & =~"^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$"

#ReleaseText: string & =~"^[^\\s](.*[^\\s])?$"

#ReleaseProof: string & =~"^https://[^\\s]+$"

#ReleaseBundle: string & =~"^sha256:[a-f0-9]{64}$"

#ReleaseApplication: string & =~"^[a-z][a-z0-9-]{0,62}$"

#ReleaseTarget: {
	bundle!:      #ReleaseBundle
	provider!:    #ReleaseText
	modelSignIn!: #ReleaseText
}

#ReleaseDecisionPending: {
	state!: "pending"
	needs!: #ReleaseText
}

#ReleaseDecisionHold: {
	state!:     "hold"
	decidedBy!: #ReleaseText
	decidedOn!: #ReleaseDate
	retestOn!:  #ReleaseDate
	measured!:  [#ReleaseText, ...#ReleaseText]
	knownGaps!: [...#ReleaseText]
	proof!:     #ReleaseProof
}

#ReleaseDecisionPilot: {
	state!:     "restricted-pilot"
	decidedBy!: #ReleaseText
	decidedOn!: #ReleaseDate
	retestOn!:  #ReleaseDate
	measured!:  [#ReleaseText, ...#ReleaseText]
	knownGaps!: [...#ReleaseText]
	proof!:     #ReleaseProof
	tenants!:   [#ReleaseText, ...#ReleaseText]
}

#ReleaseDecisionGo: {
	state!:     "go"
	decidedBy!: #ReleaseText
	decidedOn!: #ReleaseDate
	retestOn!:  #ReleaseDate
	measured!:  [#ReleaseText, ...#ReleaseText]
	knownGaps!: [...#ReleaseText]
	proof!:     #ReleaseProof
}

#ReleaseDecision: #ReleaseDecisionPending | #ReleaseDecisionHold | #ReleaseDecisionPilot | #ReleaseDecisionGo

#ReleaseLegalPending: {
	state!: "pending"
	needs!: #ReleaseText
}

#ReleaseLegalReviewed: {
	state!:      "approved" | "declined"
	reviewedBy!: #ReleaseText
	reviewedOn!: #ReleaseDate
	proof!:      #ReleaseProof
}

#ReleaseLegal: #ReleaseLegalPending | #ReleaseLegalReviewed

#ReleaseSupportUnavailable: {
	state!: "unavailable"
	needs!: #ReleaseText
}

#ReleaseSupportStaffed: {
	state!:       "staffed"
	accountable!: #ReleaseText
	contact!:     #ReleaseText
	until!:       #ReleaseDate
}

#ReleaseSupport: #ReleaseSupportUnavailable | #ReleaseSupportStaffed

#ReleaseEvidenceMissing: {
	state!: "missing"
	needs!: #ReleaseText
}

#ReleaseEvidenceVerified: {
	state!:      "verified"
	bundle!:     #ReleaseBundle
	verifiedBy!: #ReleaseText
	checkedOn!:  #ReleaseDate
	expiresOn!:  #ReleaseDate
	proof!:      #ReleaseProof
}

#ReleaseClaimWithdrawn: {
	state!:       "withdrawn"
	withdrawnBy!: #ReleaseText
	withdrawnOn!: #ReleaseDate
	because!:     #ReleaseText
}

#ReleaseEvidence: #ReleaseEvidenceMissing | #ReleaseEvidenceVerified

#ReleaseClaimEvidence: #ReleaseEvidenceMissing | #ReleaseEvidenceVerified | #ReleaseClaimWithdrawn

#ReleaseStageClosed: {
	name!:  "closed"
	needs!: #ReleaseText
}

#ReleaseStageInternal: {
	name!:        "internal"
	accountable!: #ReleaseText
	maxInstalls!: int & >=1 & <=1
}

#ReleaseStagePilot: {
	name!:        "pilot"
	accountable!: #ReleaseText
	maxInstalls!: int & >=1 & <=10
}

#ReleaseStageLimited: {
	name!:        "limited"
	accountable!: #ReleaseText
	maxInstalls!: int & >=1 & <=50
}

#ReleaseStage: #ReleaseStageClosed | #ReleaseStageInternal | #ReleaseStagePilot | #ReleaseStageLimited

#DeploymentRelease: {
	schema!:      "hobo.deployment-release/v1"
	application!: #ReleaseApplication
	version!:     int & >=1 & <=2147483647
	switch!:      "off" | "on"
	images!:      [#ReleaseText, ...#ReleaseText]
	target?:      #ReleaseTarget
	decision!:    #ReleaseDecision
	legal!:       #ReleaseLegal
	support!:     #ReleaseSupport
	stage!:       #ReleaseStage
	evidence!: {
		firstUse!: #ReleaseEvidence
		offline!:  #ReleaseClaimEvidence
		costs!:    #ReleaseEvidence
		backup!:   #ReleaseEvidence
		recovery!: #ReleaseEvidence
		cleanup!:  #ReleaseEvidence
	}
}

#ReleaseStop: {
	application!: #ReleaseApplication
	version!:     int & >=0 & <=2147483647
	cause!:       "cross-owner-exposure" | "unexpected-charge" | "operator"
	reportedBy!:  #ReleaseText
	detail!:      #ReleaseText
}

#ReleaseDeclaration: {
	application!: #ReleaseApplication
	modelSignIn!: #ReleaseText
}
