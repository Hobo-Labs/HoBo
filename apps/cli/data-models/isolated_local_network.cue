package localcontainers

#IsolatedLocalNetwork: {
	internal!: true
	driver_opts!: {
		"com.docker.network.bridge.gateway_mode_ipv4"!: "isolated"
		"com.docker.network.bridge.gateway_mode_ipv6"!: "isolated"
	}
}

#PublishedLocalNetwork: {}
