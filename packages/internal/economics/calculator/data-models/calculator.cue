package data_models

#Amount:     string & =~"^(0|[1-9][0-9]{0,59})(\\.[0-9]{1,36})?$"
#Name:       string & !=""
#MeterUsage: {dimension: #Name, unit: #Name, quantity: #Amount}
#RateBand:   {from: #Amount, price: #Amount, flat: #Amount}
#MeterRate: {
	dimension:  #Name
	unit:       #Name
	mode:       "graduated" | "volume" | "package"
	baseline:   #Amount
	per:        #Amount
	bands:      [#RateBand, ...#RateBand]
	settlement: "cash" | "credits"
}
#PurchaseStage: {after: uint32, discountBps: uint32 & <=10000, bonus: #Amount}
#CreditPack: {
	id:        #Name
	credits:   #Amount
	price:     #Amount
	purchased: uint32
	limit:     uint32
	stages:    [#PurchaseStage, ...#PurchaseStage]
	starts?:   uint32
	expires?:  uint32
}
#ProviderOffer: {
	id:       #Name
	currency: string & =~"^[A-Z]{3}$"
	fixed:    #Amount
	rates:    [#MeterRate, ...#MeterRate]
	balance:  #Amount
	packs:    [...#CreditPack]
}
#ComparisonRequest: {
	usage:   [#MeterUsage, ...#MeterUsage]
	offers:  [#ProviderOffer, ...#ProviderOffer]
	at:      uint32
	budget?: #Amount
}
