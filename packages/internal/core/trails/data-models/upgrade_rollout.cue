package trails

#UpgradeRolloutId: string & =~"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"

#UpgradeRolloutInstant: string & =~"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z$"

#UpgradeRolloutDigest: string & =~"^[0-9a-f]{64}$"

#UpgradeRolloutMigrationVerify: {
	afterBackfill!: string & !=""
	afterContract?: string & !=""
}

#UpgradeRolloutMigrationProbes: {
	expand?:   string & !=""
	backfill?: string & !=""
	contract?: string & !=""
}

#UpgradeRolloutMigrationPlan: {
	migrationId!: #UpgradeRolloutId
	expand!:      [...string & !=""]
	backfill!:    [...string & !=""]
	contract!:    [...string & !=""]
	verify!:      #UpgradeRolloutMigrationVerify
	probes?:      #UpgradeRolloutMigrationProbes
}

#UpgradeRolloutMigration: {
	tenant?: string & !=""
	plan!:   #UpgradeRolloutMigrationPlan
}

#UpgradeRolloutYard: {
	yardId!:     #UpgradeRolloutId
	migrations!: [...#UpgradeRolloutMigration]
}

#UpgradeRolloutWave: {
	yards!:          [#UpgradeRolloutYard, ...#UpgradeRolloutYard]
	maxParallelism!: int & >=1 & <=1000
	failureBudget!:  int & >=0 & <=1000000
}

#UpgradeRolloutPlanInput: {
	rolloutId!:           #UpgradeRolloutId
	targetRelease!:       string & !=""
	canary!:              #UpgradeRolloutYard
	waves!:               [...#UpgradeRolloutWave]
	soakMs!:              int & >=0 & <=2147483647
	upgradedYardsOnHalt!: "keep" | "roll-back"
}

#UpgradeRolloutPlanned: {
	type!: "upgrade-rollout.Planned"
	data!: {
		planDigest!:    #UpgradeRolloutDigest
		targetRelease!: string & !=""
		at!:            #UpgradeRolloutInstant
	}
}

#UpgradeRolloutControllerClaimed: {
	type!: "upgrade-rollout.ControllerClaimed"
	data!: {
		controllerId!: string & !=""
		at!:           #UpgradeRolloutInstant
	}
}

#UpgradeRolloutPreflightResult: {
	status!:       "passed"
	fromRelease!:  string & !=""
	reportDigest!: #UpgradeRolloutDigest
} | {
	status!:       "already-upgraded"
	reportDigest!: #UpgradeRolloutDigest
} | {
	status!:       "blocked"
	reasons!:      [string & !="", ...string & !=""]
	reportDigest!: #UpgradeRolloutDigest
}

#UpgradeRolloutYardPreflighted: {
	type!: "upgrade-rollout.YardPreflighted"
	data!: {
		yardId!: #UpgradeRolloutId
		at!:     #UpgradeRolloutInstant
		result!: #UpgradeRolloutPreflightResult
	}
}

#UpgradeRolloutYardStarted: {
	type!: "upgrade-rollout.YardStarted"
	data!: {
		yardId!: #UpgradeRolloutId
		at!:     #UpgradeRolloutInstant
	}
}

#UpgradeRolloutMigrationIntended: {
	type!: "upgrade-rollout.MigrationIntended"
	data!: {
		yardId!:      #UpgradeRolloutId
		migrationId!: #UpgradeRolloutId
		at!:          #UpgradeRolloutInstant
	}
}

#UpgradeRolloutSnapshot: {
	ref!:     string & !=""
	takenAt!: string & !=""
}

#UpgradeRolloutMigrationSettled: {
	type!: "upgrade-rollout.MigrationSettled"
	data!: {
		yardId!:      #UpgradeRolloutId
		migrationId!: #UpgradeRolloutId
		status!:      "completed" | "contract-blocked" | "held" | "rolled-back" | "failed" | "snapshot-refused"
		snapshot?:    #UpgradeRolloutSnapshot
		reasons!:     [...string]
		at!:          #UpgradeRolloutInstant
	}
}

#UpgradeRolloutReleaseSwapIntended: {
	type!: "upgrade-rollout.ReleaseSwapIntended"
	data!: {
		yardId!:    #UpgradeRolloutId
		direction!: "upgrade" | "rollback"
		at!:        #UpgradeRolloutInstant
	}
}

#UpgradeRolloutReleaseSwapped: {
	type!: "upgrade-rollout.ReleaseSwapped"
	data!: {
		yardId!:    #UpgradeRolloutId
		direction!: "upgrade" | "rollback"
		at!:        #UpgradeRolloutInstant
	}
}

#UpgradeRolloutYardUpgraded: {
	type!: "upgrade-rollout.YardUpgraded"
	data!: {
		yardId!: #UpgradeRolloutId
		at!:     #UpgradeRolloutInstant
	}
}

#UpgradeRolloutYardFailed: {
	type!: "upgrade-rollout.YardFailed"
	data!: {
		yardId!: #UpgradeRolloutId
		reason!: string & !=""
		at!:     #UpgradeRolloutInstant
	}
}

#UpgradeRolloutMigrationRollbackIntended: {
	type!: "upgrade-rollout.MigrationRollbackIntended"
	data!: {
		yardId!:      #UpgradeRolloutId
		migrationId!: #UpgradeRolloutId
		at!:          #UpgradeRolloutInstant
	}
}

#UpgradeRolloutMigrationRollbackSettled: {
	type!: "upgrade-rollout.MigrationRollbackSettled"
	data!: {
		yardId!:      #UpgradeRolloutId
		migrationId!: #UpgradeRolloutId
		status!:      "rolled-back" | "held" | "failed"
		reasons!:     [...string]
		at!:          #UpgradeRolloutInstant
	}
}

#UpgradeRolloutYardUnsettled: {
	type!: "upgrade-rollout.YardUnsettled"
	data!: {
		yardId!: #UpgradeRolloutId
		reason!: string & !=""
		at!:     #UpgradeRolloutInstant
	}
}

#UpgradeRolloutYardRolledBack: {
	type!: "upgrade-rollout.YardRolledBack"
	data!: {
		yardId!: #UpgradeRolloutId
		at!:     #UpgradeRolloutInstant
	}
}

#UpgradeRolloutYardNeedsOperator: {
	type!: "upgrade-rollout.YardNeedsOperator"
	data!: {
		yardId!: #UpgradeRolloutId
		reason!: string & !=""
		at!:     #UpgradeRolloutInstant
	}
}

#UpgradeRolloutSoakStarted: {
	type!: "upgrade-rollout.SoakStarted"
	data!: {
		stage!: int & >=0 & <=1000000
		until!: #UpgradeRolloutInstant
		at!:    #UpgradeRolloutInstant
	}
}

#UpgradeRolloutStageSettled: {
	type!: "upgrade-rollout.StageSettled"
	data!: {
		stage!: int & >=0 & <=1000000
		at!:    #UpgradeRolloutInstant
	}
}

#UpgradeRolloutHaltDecided: {
	type!: "upgrade-rollout.HaltDecided"
	data!: {
		cause!:  "canary-preflight" | "canary-failed" | "failure-budget" | "operator-request" | "yard-needs-operator"
		reason!: string & !=""
		at!:     #UpgradeRolloutInstant
	}
}

#UpgradeRolloutPaused: {
	type!: "upgrade-rollout.Paused"
	data!: {
		at!: #UpgradeRolloutInstant
	}
}

#UpgradeRolloutClosed: {
	type!: "upgrade-rollout.Closed"
	data!: {
		status!: "completed" | "incomplete" | "halted" | "rolled-back" | "needs-operator"
		at!:     #UpgradeRolloutInstant
	}
}

#UpgradeRolloutFactRecord: #UpgradeRolloutPlanned |
	#UpgradeRolloutControllerClaimed |
	#UpgradeRolloutYardPreflighted |
	#UpgradeRolloutYardStarted |
	#UpgradeRolloutMigrationIntended |
	#UpgradeRolloutMigrationSettled |
	#UpgradeRolloutReleaseSwapIntended |
	#UpgradeRolloutReleaseSwapped |
	#UpgradeRolloutYardUpgraded |
	#UpgradeRolloutYardFailed |
	#UpgradeRolloutMigrationRollbackIntended |
	#UpgradeRolloutMigrationRollbackSettled |
	#UpgradeRolloutYardUnsettled |
	#UpgradeRolloutYardRolledBack |
	#UpgradeRolloutYardNeedsOperator |
	#UpgradeRolloutSoakStarted |
	#UpgradeRolloutStageSettled |
	#UpgradeRolloutHaltDecided |
	#UpgradeRolloutPaused |
	#UpgradeRolloutClosed
