"""
GitHub Actions Always-Online Cloud Fallback Service for STAGE Local Tunnels.

Allows a developer's local preview to stay online at $0 cost even when their PC is turned off:
- Static / SPA mode: GitHub Actions builds `dist/` or `out/` and uploads the zip bundle
  to `POST /tunnels/{tunnel_id}/bundle`, served by STAGE with 0ms lag until ShareLink.expires_at.
- Live Runner mode (SSR / Full-Stack): GitHub Actions boots the app on GitHub's cloud runner
  and connects back to `WS /tunnels/ws/{tunnel_id}` via `cli/stage-share/index.mjs`.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, Optional

import httpx

logger = logging.getLogger("stage.services.github_preview")


def generate_github_workflow_yaml() -> str:
    return """name: STAGE Always-Online Preview
on:
  workflow_dispatch:
    inputs:
      tunnel_id:
        description: "STAGE Tunnel ID"
        required: true
      connect_token:
        description: "STAGE Ephemeral Tunnel Token"
        required: true
      stage_api_url:
        description: "STAGE Backend URL"
        required: true
      mode:
        description: "bundle or live_runner"
        required: false
        default: "bundle"
      port:
        description: "App port for live_runner"
        required: false
        default: "3000"

jobs:
  stage-preview:
    runs-on: ubuntu-latest
    timeout-minutes: 360
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "20"
      - run: npm ci || npm install

      - name: Build & Upload Static Bundle (0ms Lag 24/7 Fallback)
        if: ${{ inputs.mode == 'bundle' }}
        run: |
          npm run build
          BUILD_DIR=""
          for d in dist out build .output/public; do
            if [ -d "$d" ]; then BUILD_DIR="$d"; break; fi
          done
          if [ -z "$BUILD_DIR" ]; then
            echo "No static output directory found (dist/out/build). Switch mode to live_runner for SSR."
            exit 1
          fi
          (cd "$BUILD_DIR" && zip -r /tmp/stage-bundle.zip .)
          curl -fsSL -X POST "${{ inputs.stage_api_url }}/tunnels/${{ inputs.tunnel_id }}/bundle" \\
            -H "x-tunnel-token: ${{ inputs.connect_token }}" \\
            -F "file=@/tmp/stage-bundle.zip"

      - name: Run Live App + STAGE Reverse Tunnel (SSR / Full-Stack)
        if: ${{ inputs.mode == 'live_runner' }}
        run: |
          nohup npm run start -- -p ${{ inputs.port }} >/tmp/app.log 2>&1 || nohup npm run dev -- --port ${{ inputs.port }} >/tmp/app.log 2>&1 &
          sleep 5
          npx --yes stage-share --port ${{ inputs.port }} --tunnel "${{ inputs.tunnel_id }}" --token "${{ inputs.connect_token }}" --server "${{ inputs.stage_api_url }}"
"""


async def trigger_github_cloud_preview(
    github_token: str,
    repo: str,
    tunnel_id: str,
    connect_token: str,
    stage_api_url: str,
    ref: str = "main",
    mode: str = "bundle",
    port: int = 3000,
    workflow_file: str = "stage-cloud-preview.yml",
) -> Dict[str, Any]:
    """Dispatches `.github/workflows/stage-cloud-preview.yml` on the developer's GitHub repo."""
    url = f"https://api.github.com/repos/{repo}/actions/workflows/{workflow_file}/dispatches"
    headers = {
        "Authorization": f"Bearer {github_token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    payload = {
        "ref": ref,
        "inputs": {
            "tunnel_id": tunnel_id,
            "connect_token": connect_token,
            "stage_api_url": stage_api_url.rstrip("/"),
            "mode": mode,
            "port": str(port),
        },
    }
    async with httpx.AsyncClient(timeout=15.0) as client:
        resp = await client.post(url, headers=headers, json=payload)
        if resp.status_code in (200, 201, 204):
            return {"ok": True, "repo": repo, "workflow": workflow_file, "mode": mode}
        return {
            "ok": False,
            "status_code": resp.status_code,
            "detail": resp.text[:400],
        }


async def cancel_github_workflow_run(github_token: str, repo: str, run_id: str) -> bool:
    url = f"https://api.github.com/repos/{repo}/actions/runs/{run_id}/cancel"
    headers = {
        "Authorization": f"Bearer {github_token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.post(url, headers=headers)
            return resp.status_code in (202, 204)
    except Exception as exc:
        logger.debug(f"[GITHUB_PREVIEW] Failed to cancel run {run_id}: {exc}")
        return False
