package data_models

#LoadBalancingOrigin: {
	address!: string & !=""
	...
}

#LoadBalancingResource: {
	id!:          #DnsId
	name!:        string & !=""
	description?: string
	origins?:     [...#LoadBalancingOrigin]
	...
}

#LoadBalancingPage: {
	success!:     true
	errors?:      []
	result!:      [...#LoadBalancingResource]
	result_info?: #DnsPagination
	...
}
