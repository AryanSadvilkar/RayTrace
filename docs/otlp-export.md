# Exporting traces to OpenTelemetry

Export one recorded RayTrace turn as an OTLP/JSON trace:

```sh
raytrace export <trace-id> --format otlp --output trace.json
```

The output is an OTLP `ExportTraceServiceRequest`. Each trace contains a root
span, model request spans and tool spans. Model spans include model, token and
cost information when available. Tool spans include observed process and file
confirmation events when RayTrace has that evidence. Snapshot file changes and
available file, network and DNS activity facts are exported as events. The local
store does not currently expose per-call network activity facts, so these events
are only present where the evidence store supplies them. IDs are stable across
exports. Prompt text, tool arguments and tool results are not included.

To send the same export to an OTLP/HTTP receiver, set the full traces endpoint:

```sh
RAYTRACE_OTLP_ENDPOINT=http://localhost:4318/v1/traces raytrace export <trace-id> --format otlp --output trace.json
```

For a local Jaeger example, start its all-in-one image and send an export:

```sh
docker run --rm --name jaeger -p 16686:16686 -p 4318:4318 jaegertracing/all-in-one:1.76.0
```

In another terminal, run the endpoint command above. Open
http://localhost:16686, select the `raytrace` service and search for traces.
The endpoint receives trace metadata, including tool names, process IDs, file
paths and network destinations when available;
only send it to a receiver you trust. The endpoint is contacted during export,
not continuously while a session runs. A failed request or rejected spans cause
the command to fail. If `--output` is supplied, the file is written first and
remains available after a delivery failure; existing files are never overwritten.
