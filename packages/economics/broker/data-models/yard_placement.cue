package broker


#PlacementNonblank: string & !~"^[\\x{0009}-\\x{000D}\\x{0020}\\x{00A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]*$"
#CampNonblank:      #PlacementNonblank
#YardIdNonblank:    #PlacementNonblank
#U64:              string & =~"^(0|[1-9][0-9]{0,19})$"

#PlacementLabelEntry: {
	key:   string
	value: string
}

#CampPlacementLayout: {
	id?:       string
	env?:      string
	env_type?: #CampNonblank & !~"/"
	require?: [...#CampNonblank]
	prefer?: [...#CampNonblank]
	runtime_requirements?: [...#CampNonblank]
	canonical_labels?: [...#PlacementLabelEntry]
}

#YardShape: {
	provider_id?: "" | #PlacementNonblank
	runtime_id?:  "" | #PlacementNonblank
	regions: [...#PlacementNonblank]
	require: [...#PlacementNonblank]
	prefer: [...#PlacementNonblank]
	residency?: [...#PlacementNonblank]
	isolation?: [...#PlacementNonblank]
	network?: [...#PlacementNonblank]
	component_hosts?: [...#PlacementNonblank]
	camps?: [...#CampPlacementLayout]
	canonical_labels?: [...#PlacementLabelEntry]
	properties_json?: string
}

#YardPlacementRequest: {
	request_id:                 string & !=""
	selection_mode:             "exact" | "compatible" | "compatible-or-generate"
	requested_yard_id?:         #YardIdNonblank
	requested_shape:            #YardShape
	bindle_manifest_hash:       string & !=""
	bindle_requirements_hash:   string & !=""
	allow_generation_requested: bool
	if selection_mode == "exact" {
		requested_yard_id!: #YardIdNonblank
	}
}

#BindleRequirements: {
	require?: [...#PlacementNonblank]
	prefer?: [...#PlacementNonblank]
	runtimes?: [...#PlacementNonblank]
	canonical_labels?: [...#PlacementLabelEntry]
}

#YardResourceRequest: {
	resource_id: #PlacementNonblank
	port:        #PlacementNonblank
	features?: [...#PlacementNonblank]
	region?: #PlacementNonblank
}

#CampPlacementInput: {
	selection_mode: "exact" | "compatible" | "compatible-or-generate"
	camp_id?:       #CampNonblank
	layout!:        #CampPlacementLayout
	if selection_mode == "exact" {
		camp_id!: #CampNonblank
	}
}

#YardInstanceRegistration: {
	schema_version:   string & !=""
	yard_id:          string & !=""
	owner_tenant_id:  string & !=""
	provider_id:      string & !=""
	runtime_id:       string & !=""
	status:           string & !=""
	registration_seq: #U64
}

#YardInventorySnapshot: {
	schema_version: string & !=""
	broker_id:      string & !=""
	seq:            #U64
	content_hash:   string & !=""
	yards: [...#YardInstanceRegistration]
}

#YardRuntimeRegistration: {
	schema_version:         string & !=""
	runtime_id:             string & !=""
	provider_id:            string & !=""
	version:                string & !=""
	generator_connector_id: string & !=""
	status:                 string & !=""
	priority:               int
	is_default:             bool
}

#BindleDeploymentRequest: {
	schema_version!:     "hobo.bindle-deployment-request/v1"
	request_id:          string & !=""
	bindle_name:         string & !=""
	manifest_hash:       string & !=""
	yard:                #YardPlacementRequest
	objective:           string & !=""
	spend_estimate_usd:  number & >=0
	owner_tenant_id:     string & !=""
	bindle_requirements!: #BindleRequirements
	resources?: [...#YardResourceRequest]
	camp?:          #CampPlacementInput
	request_digest: string & =~"^sha256:[0-9a-f]{64}$"
	yard: requested_shape: properties_json!: string
}

#YardPlacementReceipt: {
	schema_version:       string & !=""
	request_id:           string & !=""
	broker_id:            string & !=""
	selected_yard_id:     string & !=""
	selected_provider_id: string & !=""
	selected_camp_id:     string & !=""
	inventory_hash:       string & !=""
	content_hash:         string & !=""
}
