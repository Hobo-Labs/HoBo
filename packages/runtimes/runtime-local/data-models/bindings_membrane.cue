package runtime_local

import "strings"

// Closed binding error vocabulary (src/bindings/errors.ts BINDING_ERROR_CODES).
#BindingErrorCode:
	"BINDING_REQUEST_INVALID" |
	"BINDING_ALIAS_DUPLICATE" |
	"BINDING_PROJECTION_INVALID" |
	"BINDING_OPERATION_UNKNOWN" |
	"BINDING_GRANULARITY_CONTRADICTION" |
	"BINDING_ENGINE_UNAVAILABLE"

// Bindle dependency keys are JS identifiers; prototype keys are reserved so
// an alias can never address Object.prototype through the bindings record.
#BindingAlias: string &
	strings.MinRunes(1) &
	=~"^[A-Za-z_$][A-Za-z0-9_$]*$" &
	!="__proto__" &
	!="constructor" &
	!="prototype"

#BindingActivationRequest: {
	alias:                   #BindingAlias
	binding_profile_ref:     string & !=""
	connectivity_id:         string & !=""
	connectivity_projection: string & !=""
	allow: [...string]
	operations: [string, ...string]
}

#BindingClientShape: {
	alias:      #BindingAlias
	operations: [string, ...string]
}

#BindingActivationResult: {
	client?:     #BindingClientShape
	error_code?: #BindingErrorCode
	// Exactly one outcome is present.
	_valid: (client != _|_) != (error_code != _|_)
	_valid: true
}
