"""The SDK tracer with the OTLP exporter (optional).

Spans follow the OpenTelemetry GenAI agent conventions and are produced by the SDK. Without an endpoint the
tracer still assigns trace ids (every run has a ``trace_id``) but exports nothing.
"""

from __future__ import annotations

from typing import Any

from atliq.tracing import OtelTracer

from atliq_agentbuilder import __version__
from atliq_agentbuilder.config import Settings


class Telemetry:
    """Owns the tracer provider (and the meter provider) of the service."""

    def __init__(
        self, settings: Settings, span_exporter: Any | None = None, metric_reader: Any | None = None
    ) -> None:
        from opentelemetry.sdk.resources import Resource
        from opentelemetry.sdk.trace import TracerProvider
        from opentelemetry.sdk.trace.export import BatchSpanProcessor, SimpleSpanProcessor

        resource = Resource.create({"service.name": "atliq-agentbuilder", "service.version": __version__})
        self.tracer_provider = TracerProvider(resource=resource)
        self._processors: list[Any] = []
        if span_exporter is not None:
            proc: Any = SimpleSpanProcessor(span_exporter)
            self.tracer_provider.add_span_processor(proc)
            self._processors.append(proc)
        elif settings.otel_endpoint:
            from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

            proc = BatchSpanProcessor(
                OTLPSpanExporter(endpoint=_signal_url(settings.otel_endpoint, "traces"))
            )
            self.tracer_provider.add_span_processor(proc)
            self._processors.append(proc)
        self.meter_provider = _meter_provider(settings, resource, metric_reader)
        self.tracer = OtelTracer(self.tracer_provider, capture_content=settings.otel_capture_content)

    def shutdown(self) -> None:
        try:
            self.tracer_provider.shutdown()
        except Exception:  # pragma: no cover - exporter already gone
            pass
        if self.meter_provider is not None:
            try:
                self.meter_provider.shutdown()
            except Exception:  # pragma: no cover
                pass


def _signal_url(endpoint: str, signal: str) -> str:
    base = endpoint.rstrip("/")
    return base if base.endswith(f"/v1/{signal}") else f"{base}/v1/{signal}"


def _meter_provider(settings: Settings, resource: Any, reader: Any | None) -> Any | None:
    from opentelemetry.sdk.metrics import MeterProvider

    readers: list[Any] = []
    if reader is not None:
        readers.append(reader)
    elif settings.otel_endpoint:
        from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
        from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader

        readers.append(
            PeriodicExportingMetricReader(
                OTLPMetricExporter(endpoint=_signal_url(settings.otel_endpoint, "metrics")),
                export_interval_millis=15000,
            )
        )
    if not readers:
        return None
    return MeterProvider(resource=resource, metric_readers=readers)
