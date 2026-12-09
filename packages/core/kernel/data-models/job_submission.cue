package core

#JobAttemptId: string & =~"^[A-Za-z0-9_-]{16,64}$"
#JobSubmitRequestRecord: close({
	attemptId:    #JobAttemptId
	payload:      bytes
	_payloadSize: len(payload) & <=4096
})
#JobAcceptedRecord: close({
	attemptId: #JobAttemptId
	receipt:   string & !="" & len(receipt) <= 1024
})
#JobRejectedRecord: close({
	code: "invalid-argument" | "unauthorized" | "capacity" | "unavailable"
})
#JobUnknownRecord: close({attemptId: #JobAttemptId})
#JobSubmissionRecord: close({
	accepted?: #JobAcceptedRecord
	rejected?: #JobRejectedRecord
	unknown?:  #JobUnknownRecord
}) & ( {accepted: _, rejected?: _|_, unknown?: _|_} | {accepted?: _|_, rejected: _, unknown?: _|_} | {accepted?: _|_, rejected?: _|_, unknown: _} )
