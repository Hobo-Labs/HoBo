package vercel

#HostedQueueRepair: {
	source:      "static" | "hobo-ci"
	name:        "hobo-ci-repair"
	deliveryId?: _|_
	kind?:       _|_
	...
}

// A verified delivery on the intake topic (ADR-0179). rawBody is the signed
// body, base64 (protobuf JSON for bytes); at most 1 MiB before encoding.
#HostedQueueDelivery: {
	kind!:          "delivery"
	deliveryId:     string & =~"^[A-Za-z0-9-]{1,100}$"
	event:          "workflow_job" | "workflow_run"
	installationId: int & >0
	repositoryId:   int & >0
	rawBody:        string & =~"^[A-Za-z0-9+/]*={0,2}$"
	receivedAt:     string & =~"^[0-9]{4}-[0-9]{2}-[0-9]{2}T"
}

#HostedLeaseStepJob: {
	id:                int & >0
	runId:             int & >0
	runAttempt:        int & >0
	repositoryId:      int & >0
	installationId:    int & >0
	repository:        string & =~"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"
	isolatedRequired?: bool
}

// One lease step on the lease-steps topic.
#HostedLeaseStep: {
	kind!:   "lease-step"
	leaseId: string & =~"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
	step:    "dispatch-check" | "claim-timeout" | "reconcile"
	n:       int & >=0 & <=64
	job:     #HostedLeaseStepJob
}

#HostedStrandedSweep: {
	kind!: "stranded-sweep"
}

#HostedPlanUsage: {
	kind!:          "plan-usage"
	tenantId:       string & =~"^[^\\p{Cc}\\p{Z}]([^\\p{Cc}]{0,198}[^\\p{Cc}\\p{Z}])?$"
	admissionKey:   string & =~"^ci:[!-~]{1,180}$"
	run:            string & =~"^[^\\p{Cc}]{1,200}$"
	resource:       string & =~"^[^\\p{Cc}]{1,1000}$"
	completedAt:    string & =~"^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,9})?Z$"
	computeSeconds: number & >=0 & <1000000000000000000
	egressGb:       number & >=0 & <1000000000000000000
	resend:         int & >=0 & <=4294967295
}

#Queue: #HostedQueueRepair | #HostedQueueDelivery | #HostedLeaseStep | #HostedStrandedSweep | #HostedPlanUsage
