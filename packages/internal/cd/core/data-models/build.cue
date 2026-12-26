import (
	"list"
	"strings"
	"struct"
)

#Digest:    =~"^sha256:[0-9a-f]{64}$"
#Timestamp: =~"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z$"
#Bindle:    =~"^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$"
#Slug:      =~"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$"
#Text:      string & strings.MaxRunes(1024)

#ReasonRecord: {
	code:        string & !=""
	message?:    #Text
	remediation: string & !="" & #Text
	subject?:    #Text
}

#ArtifactKind: "ARTIFACT_KIND_WASM_COMPONENT" | "ARTIFACT_KIND_FUNCTION_BUNDLE" | "ARTIFACT_KIND_STATIC_ASSETS" | "ARTIFACT_KIND_OCI_IMAGE" | "ARTIFACT_KIND_VM_IMAGE" | "ARTIFACT_KIND_PACKAGE" | "ARTIFACT_KIND_SOURCE_TREE"

#ArtifactRef: {
	name:       string & !="" & #Text
	kind:       #ArtifactKind
	digest:     #Digest
	coordinate: string & !="" & #Text
	sizeBytes?: =~"^[0-9]+$"
	mediaType?: #Text
	ecosystem?: =~"^[a-z][a-z0-9.+-]{0,63}$"
}

#SourceRef: {
	repository?: #Text
	commit?:     =~"^[0-9a-f]{7,64}$"
	ref?:        #Text
	ciRunId?:    #Text
	ciSystem?:   #Text
	builderId?:  #Text
}

#ProvenanceRef: {
	statementDigest: #Digest
	predicateType?:  #Text
	builderId?:      #Text
	signerIdentity?: #Text
	issuer?:         #Text
	verified?:       bool
	verifier?:       "sigstore" | "hobo-jwt"
	subjectDigests?: [...#Digest]
}

#BuildSubject: "BUILD_SUBJECT_UNSPECIFIED" | "BUILD_SUBJECT_BINDLE" | "BUILD_SUBJECT_RAIL"

#BuildManifestRecord: {
	schemaVersion:   "hobo.cd.build-manifest/v1"
	bindle:          #Bindle
	declarationHash: #Digest
	artifacts?:      [...#ArtifactRef] & list.MaxItems(256)
	source?:         #SourceRef
	provenance?:     [...#ProvenanceRef]
	labels?:         {[=~"^[a-z0-9]([a-z0-9._/-]{0,62}[a-z0-9])?$"]: #Text}
	subject?:        #BuildSubject
	// A Rail version carries no artifacts (D24).
	if subject != _|_ if subject == "BUILD_SUBJECT_RAIL" {
		artifacts?: []
	}
}

#Builds: #BuildManifestRecord

#BuildOrigin: "BUILD_ORIGIN_MANIFEST" | "BUILD_ORIGIN_ATTESTATION" | "BUILD_ORIGIN_SOURCE_DISCOVERY" | "BUILD_ORIGIN_CDEVENT" | "BUILD_ORIGIN_HOBO_CI" | "BUILD_ORIGIN_LOCAL_BUILD"

#BuildRecord: {
	schemaVersion: "hobo.cd.build/v1"
	buildId:       #Digest
	alias:         =~"^[a-z]+-[a-z]+$"
	manifest:      #BuildManifestRecord
	origin:        #BuildOrigin
	sourceName?:   #Text
	recordedBy:    string & !=""
	recordedAt:    #Timestamp
}

#BuildYankedRecord: {
	buildId:  #Digest
	reason:   string & !="" & #Text
	yankedBy: string & !=""
	yankedAt: #Timestamp
}

#BuildQualifiedRecord: {
	buildId:        #Digest
	campId:         string & !=""
	pipeline:       string & !=""
	node:           string & !=""
	verificationId: string & !=""
	qualifiedAt:    #Timestamp
}

#BuildBypassedRecord: {
	buildId:    #Digest
	campId:     string & !=""
	approvedBy: string & !=""
	reason:     string & !="" & #Text
	decisionId: string & !=""
	approvedAt: #Timestamp
	expiresAt:  #Timestamp
}

#BuildRetiredRecord: {
	buildId:   #Digest
	reason:    string & !=""
	retiredAt: #Timestamp
}

#RetentionPolicyRecord: {
	bindle?:           #Bindle
	keepPerCamp?:      int & >=0
	keepUnpromotedMs?: =~"^[0-9]+$"
	legalHoldLabels?:  [...string & !=""]
	blobGraceMs?:      =~"^[0-9]+$"
}

#TrustedPublisherRecord: {
	name:     #Slug
	issuer:   =~"^https://[^/?#@]+(/[^?#]*[^/?#])?$"
	audience: string & !=""
	// At least one exact-match claim: an issuer alone would trust every repository on it.
	requiredClaims: {[string & !=""]: string & !=""} & struct.MinFields(1)
	bindles:        [...#Bindle] & list.MinItems(1)
}
