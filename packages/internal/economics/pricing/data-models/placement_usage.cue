package placement_usage

#Amount: string & =~"^(0|[1-9][0-9]{0,59})(\\.[0-9]{1,36})?$"

#ResourceUsage: {
	resource:           string & !=""
	retainedGib?:       #Amount
	backupGib?:         #Amount
	dailyEgressGib?:    #Amount
	dailyBuildMinutes?: #Amount
}

#PlacementUsage: {
	usage: [...#ResourceUsage]
}
