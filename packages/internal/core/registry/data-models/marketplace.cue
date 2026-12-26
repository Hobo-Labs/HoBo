package marketplace

import (
	"list"
	"strings"
)

#Digest:      =~"^sha256:[0-9a-f]{64}$"
#Slug:        =~"^[a-z0-9][a-z0-9-]{0,63}$"
#ListingName: =~"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$"
#Version:     =~"^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$"
#Text:        =~"^[^\\p{C}\\p{Z}](?:[^\\p{C}\\p{Zl}\\p{Zp}]{0,498}[^\\p{C}\\p{Z}])?$"
#Instant:     int & >0 & <=8640000000000
#CompactJws:  =~"^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$" & strings.MaxRunes(16384)
#Issuer:      =~"^https://[^\\s?#]{1,500}$"

#EvidenceKind: "conformance" | "security-review"

#EvidenceRecord: {
	schema!:   "hobo.registry.evidence/v1"
	kind:      #EvidenceKind
	subject:   #Digest
	outcome:   "passed" | "failed"
	summary:   #Text
	issuedAt:  #Instant
	expiresAt: #Instant
}

#SignedEvidence: {
	record:      #EvidenceRecord
	attestation: #CompactJws
}

#SignedProvenance: {
	statement!:  {...}
	attestation: #CompactJws
}

#ShownCapability: {
	port:      #Text
	features!: [...#Text]
}

#ShownManifest: {
	schema!:       "hobo.registry.bundle-manifest/v1"
	name:          #ListingName
	version:       #Version
	provider:      #Text
	capabilities!: [...#ShownCapability]
	description:   =~"^[^\\p{C}\\p{Zl}\\p{Zp}]{0,1000}$"
}

#Lifecycle: {
	state:   "available" | "deprecated" | "yanked"
	reason?: #Text
	if state == "deprecated" {reason!: #Text}
	if state == "yanked" {reason!: #Text}
}

#Listing: {
	publisher:   #Slug
	name:        #ListingName
	version:     #Version
	manifest!:   {...}
	attestation: #CompactJws
	provenance?: #SignedProvenance
	evidence!:   [...#SignedEvidence] & list.MaxItems(16)
	lifecycle:   #Lifecycle
}

#ListingIndex: {
	schema!:   "hobo.registry.listings/v1"
	listings!: [...{...}] & list.MaxItems(500)
}

#JsonWebKeys: {
	keys!: [{...}, ...{...}]
}

#SigningKeys: {
	issuer:   #Issuer
	audience: #Text
	subject:  #Text
	jwks:     #JsonWebKeys
}

#Builder: {
	id:      #Text
	signing: #SigningKeys
}

#IdentityCheck: {
	verifiedAt: #Instant
	expiresAt:  #Instant
}

#PublicPublisher: {
	id:        #Slug
	name:      #Text
	tier:      "generated-sandbox" | "verified" | "hosted-curated"
	signing:   #SigningKeys
	builders!: [...#Builder]
	identity?: #IdentityCheck
}

#PrivatePublisher: {
	id:           #Slug
	name:         #Text
	tier!:        "enterprise-private"
	tenant:       #Text
	organization: #Slug
	signing:      #SigningKeys
	builders!:    [...#Builder]
	identity?:    #IdentityCheck
}

#Publisher: #PublicPublisher | #PrivatePublisher

#Reviewer: {
	name:    #Text
	kinds:   [#EvidenceKind, ...#EvidenceKind]
	signing: #SigningKeys
}

#MarketplaceTrust: {
	publishers!: [...#Publisher]
	reviewers!:  [...#Reviewer]
}
