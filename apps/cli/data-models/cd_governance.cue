package hobo

#GovernanceDigest: =~"^[a-f0-9]{64}$"

#GovernanceOwner: =~"^[^\\x00-\\x1f\\x7f]{1,128}$" & =~"\\S" & =~"^[^-]"

#GovernedCamp: =~"^[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*$"

#CdGovernanceProposal: {
	v!:           1
	id!:          #GovernanceDigest
	camp!:        #GovernedCamp
	owner!:       #GovernanceOwner
	source!:      "governance-drift" | "governance-health" | "governance-violations" | "governance-approvals"
	evidence!:    #GovernanceDigest
	impact!:      =~"^[^\\x00-\\x1f\\x7f]{1,512}$"
	remediation!: =~"^[^\\x00-\\x1f\\x7f]{1,512}$"
	proposedAt!:  =~"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?Z$"
}
