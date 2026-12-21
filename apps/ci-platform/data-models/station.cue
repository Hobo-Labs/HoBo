package ci_platform

#Name:           string & !=""
#RunnerStep:     {key: #Name}
#RunnerOrder:    {steps: [#RunnerStep, ...#RunnerStep]}
#Authentication: {method: "github-app" | "device"}

#StationDefaults: {
	runnerOrder:  #RunnerOrder
	integrations: [#Integration, ...#Integration]
}

#Integration: {
	id:       #Name
	provider: id
	runsOn:   [#Name, ...#Name]
	auth:     #Authentication
	enabled:  true
}
