"""Egress for project runners.

The manifest's ``egress`` list (host:port pairs) is advisory. It is enforced only when ``EGRESS_PROXY_URL``
points at a proxy that applies the allowlist the platform sends it for each run: the runner's
``HTTP_PROXY`` and ``HTTPS_PROXY`` are set to the proxy, and before a runner starts the platform announces
the allowlist to the proxy with ``PUT {EGRESS_PROXY_URL}/atliq/runs/{run_id}`` and the header
``X-Atliq-Egress-Allow: host:port,host:port``.
"""

from __future__ import annotations

import logging

import httpx

log = logging.getLogger("atliq.egress")

ALLOW_HEADER = "X-Atliq-Egress-Allow"


def allowlist(egress: list[str]) -> str:
    return ",".join(sorted(set(egress)))


def proxy_env(proxy_url: str, egress: list[str]) -> dict[str, str]:
    """Environment variables that route a runner through the proxy (empty without a proxy)."""
    if not proxy_url:
        return {}
    return {
        "HTTP_PROXY": proxy_url,
        "HTTPS_PROXY": proxy_url,
        "http_proxy": proxy_url,
        "https_proxy": proxy_url,
        "ATLIQ_EGRESS_ALLOW": allowlist(egress),
    }


async def announce(
    proxy_url: str, run_id: str, egress: list[str], client: httpx.AsyncClient | None = None
) -> bool:
    """Tell the proxy which destinations ``run_id`` may reach. Returns whether the proxy accepted it."""
    if not proxy_url:
        return False
    url = proxy_url.rstrip("/") + f"/atliq/runs/{run_id}"
    try:
        if client is not None:
            response = await client.put(url, headers={ALLOW_HEADER: allowlist(egress)})
        else:
            async with httpx.AsyncClient(timeout=5.0) as c:
                response = await c.put(url, headers={ALLOW_HEADER: allowlist(egress)})
    except httpx.HTTPError as exc:
        log.warning("could not announce the egress allowlist of run %s: %s", run_id, type(exc).__name__)
        return False
    return response.status_code < 400
