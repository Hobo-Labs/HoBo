package merge_flow

#MergeFlowThresholds: {
	windowHours:             int & >=1 & <=168
	minIntervalMinutes:      int & >=0 & <=120
	slowGapMinutes:          int & >=1
	maxLandingGapMinutes:    int & >=slowGapMinutes
	maxStackLayers:          int & >=2
	maxStackAgeHours:        int & >=1
	maxQueueDwellP90Minutes: int & >=1
	maxRunlessEntryMinutes:  int & >=1 & <maxQueueDwellP90Minutes
	maxQueueStallMinutes:    int & >=1 & <=maxLandingGapMinutes
	maxHealthReportAgeHours: int & >=1
	maxRunnerWaitMinutes:    int & >=1 & <=maxQueueStallMinutes
}

thresholds: #MergeFlowThresholds & {
	windowHours:             24
	minIntervalMinutes:      20
	slowGapMinutes:          30
	maxLandingGapMinutes:    60
	maxStackLayers:          20
	maxStackAgeHours:        6
	maxQueueDwellP90Minutes: 60
	maxRunlessEntryMinutes:  10
	maxQueueStallMinutes:    30
	maxHealthReportAgeHours: 48
	maxRunnerWaitMinutes:    8
}
