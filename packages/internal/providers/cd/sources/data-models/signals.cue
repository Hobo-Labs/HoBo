package signals

#UnixNano: =~"^[0-9]{1,19}$"
#TraceId:  =~"^[0-9a-f]{32}$" & !~"^0+$"
#SpanId:   =~"^[0-9a-f]{16}$" & !~"^0+$"

#PrometheusVector: {
	status!: "success"
	warnings?: [...string]
	data!: {
		resultType!: "vector"
		result!: [...{
			value!: [number, string]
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
	traceId!:            #TraceId
	spanId!:             #SpanId
	parentSpanId?:      "" | #SpanId
	startTimeUnixNano!:  #UnixNano
	endTimeUnixNano!:    #UnixNano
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
	status!: "success"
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
