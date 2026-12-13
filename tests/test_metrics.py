from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
import respx
from fastapi.testclient import TestClient
from httpx import Response

import tankarr.metrics
from tankarr.app import create_app
from tankarr.config import Settings
from tankarr.metrics import CONTENT_TYPE, Exposition
from tankarr.providers.base import ProviderHTTP


def _settings(tmp_path: Path, **overrides: object) -> Settings:
    return Settings(
        data_dir=tmp_path / "data",
        library_dir=tmp_path / "library",
        monitor_enabled=False,
        metadata_enabled=False,
        update_check_enabled=False,
        **overrides,
    )


def _manga(identifier: str, monitored: bool) -> dict:
    return {
        "id": identifier,
        "provider": "local",
        "title": f"Work {identifier}",
        "description": "",
        "authors": [],
        "original_language": "ja",
        "status": "ongoing",
        "available_languages": ["en"],
        "monitored": monitored,
    }


@pytest.fixture(autouse=True)
def _isolated_external_request_registry():
    # The external-request registry is module-level process state; keep every
    # test independent of the others. Until Phase 1 lands there is no
    # registry attribute yet, so existing tests are unaffected.
    registry = getattr(tankarr.metrics, "EXTERNAL_REQUESTS", None)
    if isinstance(registry, dict):
        registry.clear()
    yield
    if isinstance(registry, dict):
        registry.clear()


def _fetch_json(url: str, **params: object) -> None:
    """Drive one real ``ProviderHTTP`` call through respx from a sync test."""

    async def run() -> None:
        client = ProviderHTTP(requests_per_second=1000, backoff_base_seconds=0.01)
        try:
            await client.get_json(url, params=params or None)
        finally:
            await client.aclose()

    asyncio.run(run())


def test_metrics_expose_the_library_counts_and_task_state(tmp_path: Path):
    settings = _settings(tmp_path, auth_required=False)
    app = create_app(settings)
    database = app.state.database
    database.upsert_manga(_manga("one", True), "en", "all")
    database.upsert_manga(_manga("two", True), "en", "none")
    database.configure_monitor_mode("two", "none")
    database.upsert_chapters(
        "one",
        [
            {
                "id": f"one-{index}",
                "chapter": str(index),
                "volume": None,
                "title": f"Chapter {index}",
                "language": "en",
                "provider": "local",
                "groups": [],
                "pages": 20,
                "publish_at": "2026-01-01T00:00:00Z",
                "source_url": "",
            }
            for index in range(1, 4)
        ],
    )
    database.mark_chapter_downloaded("one-1", str(settings.library_dir / "one.cbz"))

    with TestClient(app) as client:
        response = client.get("/metrics")
    assert response.status_code == 200
    assert response.headers["content-type"] == CONTENT_TYPE
    body = response.text
    assert 'tankarr_info{version="' in body
    assert "tankarr_series_total 2" in body
    assert "tankarr_releases_total 3" in body
    assert "tankarr_releases_downloaded 1" in body
    assert 'tankarr_task_running{task="release_monitor"} 0' in body
    assert 'tankarr_task_last_run_timestamp_seconds{task="update_check"} 0' in body
    assert 'tankarr_disk_free_bytes{volume="library"}' in body
    assert "tankarr_update_available 0" in body
    assert "# TYPE tankarr_download_jobs gauge" in body


def test_metrics_accept_the_api_key_as_a_bearer_token(tmp_path: Path):
    settings = _settings(
        tmp_path,
        auth_method="forms",
        auth_username="fixture-user",
        auth_password="correct horse battery staple",
    )
    client = TestClient(create_app(settings))
    key = (settings.data_dir / "api-key").read_text(encoding="utf-8").strip()

    assert client.get("/metrics").status_code == 401
    scraped = client.get("/metrics", headers={"Authorization": f"Bearer {key}"})
    assert scraped.status_code == 200
    assert "tankarr_series_total 0" in scraped.text
    assert (
        client.get(
            "/metrics", auth=("fixture-user", "correct horse battery staple")
        ).status_code
        == 200
    )
    for _ in range(5):
        wrong = client.get("/metrics", headers={"Authorization": "Bearer " + "0" * 64})
        assert wrong.status_code == 401
    throttled = client.get("/metrics", headers={"Authorization": "Bearer " + "0" * 64})
    assert throttled.status_code == 429
    client.close()


def test_exposition_counter_renders_help_type_and_sample_lines():
    exposition = Exposition()
    exposition.counter(
        "tankarr_external_requests_total",
        "Non-download outbound HTTP attempts by host, status and resource.",
        [
            (
                {
                    "host": "api.example.com",
                    "status": "200",
                    "resource": "/v1/series/{id}",
                },
                2,
            ),
            (
                {
                    "host": "api.example.com",
                    "status": "504",
                    "resource": "/v1/series/{id}",
                },
                1,
            ),
        ],
    )
    body = exposition.render()
    assert "# HELP tankarr_external_requests_total " in body
    assert "# TYPE tankarr_external_requests_total counter" in body
    assert (
        'tankarr_external_requests_total{host="api.example.com",'
        'resource="/v1/series/{id}",status="200"} 2' in body
    )
    assert (
        'tankarr_external_requests_total{host="api.example.com",'
        'resource="/v1/series/{id}",status="504"} 1' in body
    )


@respx.mock
def test_metrics_render_external_requests_and_the_circuit_gauge(tmp_path: Path):
    respx.get("https://api.mangabaka.org/v1/series/12345").mock(
        return_value=Response(200, json={"id": "12345"})
    )
    respx.get("https://api.mangabaka.org/v1/series/ab12cd").mock(
        return_value=Response(200, json={"id": "ab12cd"})
    )
    # Two different id spellings of the same endpoint, both carrying a query
    # string that must never reach a label value.
    _fetch_json("https://api.mangabaka.org/v1/series/12345", q="secret-search-term")
    _fetch_json("https://api.mangabaka.org/v1/series/ab12cd", q="secret-search-term")

    settings = _settings(tmp_path, auth_required=False)
    app = create_app(settings)
    database = app.state.database
    # An overload failure opens the circuit for 15 minutes; a single timeout
    # leaves next_retry_at at 0, i.e. closed.
    assert (
        database.record_source_circuit("mangabaka:api.mangabaka.org", error="HTTP 504")
        > 0
    )
    assert (
        database.record_source_circuit(
            "suwayomi:api.other.example", error="TimeoutError"
        )
        == 0
    )

    with TestClient(app) as client:
        response = client.get("/metrics")
    assert response.status_code == 200
    body = response.text
    assert "# HELP tankarr_external_requests_total " in body
    assert "# TYPE tankarr_external_requests_total counter" in body
    assert (
        'tankarr_external_requests_total{host="api.mangabaka.org",'
        'resource="/v1/series/{id}",status="200"} 2' in body
    )
    assert "secret-search-term" not in body
    assert "# TYPE tankarr_external_request_circuit_open gauge" in body
    assert 'tankarr_external_request_circuit_open{host="api.mangabaka.org"} 1' in body
    assert 'tankarr_external_request_circuit_open{host="api.other.example"} 0' in body


@respx.mock
def test_metrics_count_every_http_attempt_of_a_retried_request(tmp_path: Path):
    route = respx.get("https://api.example.com/data")
    route.side_effect = [Response(504), Response(200, json={"ok": True})]

    async def run() -> None:
        client = ProviderHTTP(requests_per_second=1000, backoff_base_seconds=0.01)
        try:
            await client.get_json("https://api.example.com/data")
        finally:
            await client.aclose()

    asyncio.run(run())
    assert route.call_count == 2

    settings = _settings(tmp_path, auth_required=False)
    with TestClient(create_app(settings)) as client:
        body = client.get("/metrics").text
    assert "# TYPE tankarr_external_requests_total counter" in body
    assert (
        'tankarr_external_requests_total{host="api.example.com",'
        'resource="/data",status="504"} 1' in body
    )
    assert (
        'tankarr_external_requests_total{host="api.example.com",'
        'resource="/data",status="200"} 1' in body
    )
