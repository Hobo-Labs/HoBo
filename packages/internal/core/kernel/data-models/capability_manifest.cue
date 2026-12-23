package data_models

import "list"

#Sha256Ref: string & =~"^sha256:[a-f0-9]{64}$"

#ManifestSignature: {
	alg:    "HOBO-FIXTURE-SHA256"
	key_id: string & !=""
	digest: #Sha256Ref
}

#ManifestIndex: {
	schema_version:  "hobo.core/v1"
	issuer:          string & =~"^https://"
	manifest_digest: #Sha256Ref
	signature:       #ManifestSignature
	files:           [...string] & list.MinItems(3)
}

#CapabilityPort: {
	port:      string & !=""
	kinds:     [...string] & list.MinItems(1)
	stability: #InterfaceStability
}

#CapabilitiesFile: {
	ports:               [...#CapabilityPort]
	regions:             [...string] & list.MinItems(1)
	equivalence_classes: [...string]
	terms?:              #ProviderTerms
}

#TermsUrl: string & =~"^https://[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*(:[0-9]{1,5})?([/?#][A-Za-z0-9._~:/?#@!$&'()*+,;=%\\[\\]-]*)?$"

#CalendarDate: string & =~"^([0-9]{4}-((0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])|(0[469]|11)-(0[1-9]|[12][0-9]|30)|02-(0[1-9]|1[0-9]|2[0-8]))|([0-9]{2}(0[48]|[2468][048]|[13579][26])|([02468][048]|[13579][26])00)-02-29)$"

#ProviderTerms: {
	url:         #TermsUrl
	reviewed_on: #CalendarDate
}

#AuthFlow: {
	type: string
}

#AuthAudit: {
	events: [...string] & list.MinItems(1)
}

#AuthFile: {
	issuer:              string & =~"^https://"
	flows:               [...#AuthFlow]
	scope_model:         "least-privilege-per-resource"
	resource_indicators: [...string] & list.MinItems(1)
	token_lifetime_sec:  int & >0 & <=86400
	audit:               #AuthAudit
}

#CostFile: {
	currency: string & =~"^[A-Z]{3}$"
}

#CapabilityManifestBundle: {
	index:        #ManifestIndex
	capabilities: #CapabilitiesFile
	auth:         #AuthFile
	cost:         #CostFile
}

#InterfaceStability: "stable" | "preview" | "experimental"
