package data_models

#CreditStatement: {
	balance?:          string & =~"^-?[0-9]+[.][0-9]{6}$"
	totalUsed:         string & =~"^[0-9]+[.][0-9]{6}$"
	reserved:          string & =~"^[0-9]+[.][0-9]{6}$"
	monthlyRemaining?: string & =~"^-?[0-9]+[.][0-9]{6}$"
}

#GenerationUsage: {
	id:                     string & =~"^gen_[a-zA-Z0-9]+$"
	model:                  string
	providerName:           string
	createdAt:              string
	totalCost:              number & >=0
	costKnown:              bool
	nativeTokensPrompt:     uint32
	nativeTokensCompletion: uint32
	finishReason:           string
	streamed:               bool
	latency:                uint32
	generationTime:         uint32
}
