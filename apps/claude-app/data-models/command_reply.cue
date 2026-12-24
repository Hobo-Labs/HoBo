package claude_app

import "strings"

#CommandReply: {
	ok:          bool
	status:      string & strings.MinRunes(1) & strings.MaxRunes(64)
	code:        string & strings.MinRunes(1) & strings.MaxRunes(96)
	message:     string & strings.MaxRunes(65536)
	remediation: [...string & strings.MaxRunes(1000)]
	data?:       {...}
	...
}

#CommandSettings: {
	project: string & strings.MaxRunes(1024)
	camp:    string & strings.MaxRunes(128)
}

#CallFailure: {
	code:       string & strings.MinRunes(1) & strings.MaxRunes(64)
	message?:   string
	retryable?: bool
	result?: {
		content?: [...{
			type:  string
			text?: string
			...
		}]
		payload?: _
		...
	}
	...
}
