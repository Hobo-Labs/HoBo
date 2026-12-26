package signals

#UnixNano: =~"^[0-9]{1,19}$"
#TraceId:  =~"^[0-9a-f]{32}$" & !~"^0+$"
#SpanId:   =~"^[0-9a-f]{16}$" & !~"^0+$"

#PrometheusValue: =~"^([+-]?Inf|NaN|[+-]?[0-9]+([.][0-9]+)?(e[+-]?[0-9]+)?)$"

#PrometheusVector: {
	status!:   "success"
	warnings?: [...string]
	data!: {
		resultType!: "vector"
		result!: [...{
			value!: [number, #PrometheusValue]
			...
		}]
		...
	}
	...
}

#OtlpAttribute: {
	key!: string
	value!: {
		stringValue?: string
		...
	}
	...
}

#OtlpSpan: {
	traceId!:           #TraceId
	spanId!:            #SpanId
	parentSpanId?:      "" | #SpanId
	startTimeUnixNano!: #UnixNano
	endTimeUnixNano!:   #UnixNano
	status?: {
		code?: int & >=0 & <=2
		...
	}
	...
}

#JaegerTraces: {
	result!: {
		resourceSpans?: [...{
			resource!: {
				attributes!: [...#OtlpAttribute]
				...
			}
			scopeSpans!: [...{
				spans!: [...#OtlpSpan]
				...
			}]
			...
		}]
		...
	}
	...
}

#JaegerNoTraces: {
	error!: {
		httpCode!: 404
		message!:  "No traces found"
		...
	}
	...
}

#LokiStreams: {
	status!:   "success"
	warnings?: [...string]
	data!: {
		resultType!: "streams"
		result!: [...{
			stream!: {[string]: string}
			values!: [...[#UnixNano, string, ...]]
			...
		}]
		...
	}
	...
}
