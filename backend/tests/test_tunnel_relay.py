import os
import pytest
from proxy.tunnel_registry import (
    TunnelRegistry,
    decode_ws_frame,
    encode_ws_frame,
    is_tunnel_url,
    parse_tunnel_url,
)
from services.github_preview_service import generate_github_workflow_yaml
from utils.ssrf_guard import is_ssrf_safe


def test_tunnel_url_helpers():
    assert is_tunnel_url("tunnel://stg_tun_abc123/about") is True
    assert is_tunnel_url("https://example.com") is False
    tid, path = parse_tunnel_url("tunnel://stg_tun_abc123/events?city=nyc")
    assert tid == "stg_tun_abc123"
    assert path == "/events?city=nyc"


def test_binary_ws_frame_roundtrip():
    meta = {"type": "http_response", "req_id": "abc", "status": 200, "headers": {"content-type": "image/png"}}
    raw_body = b"\x89PNG\r\n\x1a\nBINARYDATA"
    frame = encode_ws_frame(meta, raw_body)
    dec_meta, dec_body = decode_ws_frame(frame)
    assert dec_meta == meta
    assert dec_body == raw_body


@pytest.mark.asyncio
async def test_offline_snapshot_and_bundle_fallback(tmp_path, monkeypatch):
    monkeypatch.setattr("proxy.tunnel_registry.TUNNEL_CACHE_ROOT", tmp_path)
    reg = TunnelRegistry()
    tid = "stg_tun_test01"

    # 1. No snapshot & no bundle -> clean offline paused HTML
    status, headers, body, mode = await reg.forward_request(tid, "GET", "/")
    assert status == 200
    assert mode == "offline-paused"
    assert b"paused" in body.lower()

    # 2. Tier 1 snapshot saved -> served when PC is offline
    reg.save_snapshot(tid, "/", b"<html><body><h1>Local Demo</h1></body></html>", "text/html")
    status, headers, body, mode = await reg.forward_request(tid, "GET", "/")
    assert status == 200
    assert mode == "offline-snapshot"
    assert b"Local Demo" in body

    # 3. Tier 2 static bundle takes priority over snapshot & blocks traversal
    bdir = reg.bundle_dir(tid)
    bdir.mkdir(parents=True, exist_ok=True)
    (bdir / "index.html").write_bytes(b"<html><body>Cloud Bundle</body></html>")
    status, headers, body, mode = await reg.forward_request(tid, "GET", "/")
    assert mode == "cloud-bundle"
    assert b"Cloud Bundle" in body
    assert reg.load_bundle_file(tid, "/../../etc/passwd") is None


def test_ssrf_guard_remains_strict_for_http_localhost(monkeypatch):
    monkeypatch.setenv("RUNNING_SSRF_TEST", "true")
    assert is_ssrf_safe("http://127.0.0.1:3000") is False


def test_github_workflow_template_contains_both_modes():
    yml = generate_github_workflow_yaml()
    assert "workflow_dispatch:" in yml
    assert "bundle" in yml
    assert "live_runner" in yml
    assert "stage-share" in yml
