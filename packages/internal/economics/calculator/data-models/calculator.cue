package data_models

#Amount:     string & =~"^(0|[1-9][0-9]{0,59})(\\.[0-9]{1,36})?$"
#Name:       string & !=""
#MeterUsage: {dimension: #Name, unit: #Name, quantity: #Amount}
#RateBand:   {from: #Amount, price: #Amount, flat: #Amount}
#MeterRate: {
	dimension:   #Name
	unit:        #Name
	mode:        "graduated" | "volume" | "package"
	baseline:    #Amount
	per:         #Amount
	bands:       [#RateBand, ...#RateBand]
	settlement:  #Name
	adjustments: [...#Adjustment]
}
#Adjustment: {
	factor:     #Amount
	deduction:  #Amount
	minimum:    #Amount
	maximum?:   #Amount
	dimension?: #Name
	threshold?: #Amount
	starts?:    uint32
	expires?:   uint32
}
#Grant:         {asset: #Name, amount: #Amount, starts?: uint32, expires?: uint32}
#PurchaseStage: {after: uint32, discountBps: uint32 & <=10000, rewards: [#Grant, ...#Grant]}
#Bundle: {
	id:        #Name
	price:     #Amount
	purchased: uint32
	limit:     uint32
	stages:    [#PurchaseStage, ...#PurchaseStage]
	starts?:   uint32
	expires?:  uint32
}
#ProviderOffer: {
	id:          #Name
	currency:    string & =~"^[A-Z]{3}$"
	fixed:       #Amount
	rates:       [#MeterRate, ...#MeterRate]
	balances:    [...#Grant]
	bundles:     [...#Bundle]
	reserves:    [...#Grant]
	adjustments: [...#Adjustment]
}
#ComparisonRequest: {
	usage:   [#MeterUsage, ...#MeterUsage]
	offers:  [#ProviderOffer, ...#ProviderOffer]
	at:      uint32
	budget?: #Amount
}
