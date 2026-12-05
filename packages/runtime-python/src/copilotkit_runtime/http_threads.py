"""Run and replay Intelligence threads through the authenticated product API."""

import asyncio
import base64
import hashlib
import json
import re
import time
from datetime import datetime
from typing import Any
from uuid import uuid4

import httpx

from .gateway import Gateway
from .models import Json, PlatformError, RuntimeErrorResponse
from .platform import Platform, segment
from .telemetry import Telemetry

HTTP_EVENT_BYTES = 8 * 1024 * 1024
HTTP_BODY_BYTES = 9 * 1024 * 1024
ROOT = "/api/v2/runtime/threads/"
PROOF = re.compile(r"[A-Za-z0-9_-]{43}")


class ThreadNotFound(PlatformError):
    """A scoped absence, distinguished from an uninstalled platform route."""


def wire_bytes(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def oversize_error() -> Json:
    return {
        "type": "RUN_ERROR",
        "code": "RUN_EVENT_TOO_LARGE",
        "message": "Agent event exceeds the Intelligence HTTP write limit",
    }


async def request(
    platform: Platform,
    method: str,
    path: str,
    body: Json | None = None,
    *,
    headers: dict[str, str] | None = None,
    query: dict[str, str] | None = None,
    retry: bool = False,
) -> tuple[Json, httpx.Headers]:
    """Retry only retryable writes with the same immutable operation and attempt identity."""
    encoded = wire_bytes(body) if body is not None else None
    for attempt in range(4):
        delay = 0.1 * 2**attempt
        try:
            response = await platform.client.request(
                method,
                platform.config.api_url.rstrip("/") + path,
                content=encoded,
                params=query,
                headers={
                    **(headers or {}),
                    "Authorization": "Bearer " + platform.config.api_key,
                    "Content-Type": "application/json",
                },
                follow_redirects=False,
                timeout=platform.config.request_timeout,
            )
        except httpx.TransportError as error:
            if not retry or attempt == 3:
                raise PlatformError(502, "Intelligence HTTP transport unavailable") from error
        else:
            try:
                value = response.json()
            except ValueError:
                value = None
            if response.is_success and isinstance(value, dict):
                return value, response.headers
            code = value.get("code") if isinstance(value, dict) else None
            if code is None and isinstance(value, dict) and isinstance(value.get("error"), dict):
                code = value["error"].get("code")
            status = response.status_code
            if status == 404 and code in (
                "THREAD_NOT_FOUND",
                "AGENT_RUN_NOT_FOUND",
                "RUN_NOT_FOUND",
            ):
                raise ThreadNotFound(404, "Thread not found")
            if status == 404 or status < 400:
                raise PlatformError(502, "Intelligence HTTP thread route unavailable")
            wait = response.headers.get("retry-after", "")
            if wait.isascii() and wait.isdecimal() and len(wait) < 10:
                delay = max(delay, int(wait))
            if (
                delay > 30
                or not retry
                or attempt == 3
                or not (
                    status >= 500
                    or status in (408, 429)
                    or code in ("IDEMPOTENCY_IN_PROGRESS", "V2_WRITE_BUSY")
                )
            ):
                raise PlatformError(status, "Intelligence HTTP thread request failed")
        await asyncio.sleep(delay)
    raise PlatformError(502, "Intelligence HTTP thread operation failed")


def ack(thread: str, run: Any) -> Json:
    return {"threadId": thread, "runId": run, "runHistoryVersion": 1, "transport": "http"}


async def connect(platform: Platform, thread: str, agent: str, user: str, body: Json) -> Json:
    """Read the caller's scoped page. Browser identity fields never enter platform authorization."""
    replay = body.get("threadReplay")
    if "threadReplay" in body and (
        not isinstance(replay, dict) or replay.get("streamMode") not in ("connect", "run")
    ):
        raise RuntimeErrorResponse(400, "Invalid replay request")
    fields = (
        {
            k: replay[k]
            for k in ("streamMode", "runId", "runHistory", "lastSeenEventId", "cursor", "limit")
            if k in replay
        }
        if isinstance(replay, dict)
        else {"streamMode": "connect", "runHistory": {"version": 1, "limit": 1}, "limit": 1}
    )
    page, _ = await request(
        platform,
        "POST",
        ROOT + segment(thread) + "/replay-pages",
        {**fields, "endUserId": user, "agentId": agent},
    )
    if not isinstance(page.get("events"), list) or not isinstance(page.get("lockFree"), bool):
        raise PlatformError(502, "Invalid thread replay page")
    if "nextCursor" not in page or (
        page["nextCursor"] is not None and not isinstance(page["nextCursor"], str)
    ):
        raise PlatformError(502, "Invalid thread replay cursor")
    if replay is None:
        return ack(thread, page.get("activeRunId"))
    return {
        k: page[k]
        for k in (
            "events",
            "nextCursor",
            "latestEventId",
            "activeRunId",
            "lockFree",
            "runHistory",
            "historyWindow",
        )
        if k in page
    }


def run_path(thread: str, run: str) -> str:
    return ROOT + segment(thread) + "/agent-runs/" + segment(run)


async def stop(platform: Platform, thread: str, run: str, user: str, agent: str) -> bool:
    value, _ = await request(
        platform,
        "PUT",
        run_path(thread, run) + "/stop-request",
        {"endUserId": user, "agentId": agent},
    )
    if not isinstance(value.get("stopRequested"), bool):
        raise PlatformError(502, "Invalid stop response")
    return bool(value["stopRequested"])


class DirectWriter(Gateway):
    """Use the runner's immutable, cancellation-safe delivery queue with rotated HTTP proofs."""

    def __init__(
        self, platform: Platform, thread: str, run: str, agent: str, user: str, telemetry: Telemetry
    ) -> None:
        super().__init__(platform.config, thread, run, telemetry)
        self.platform, self.agent, self.user = platform, agent, user
        self.path = run_path(thread, run)
        self.backend_thread_id = thread
        self.proof, self.renewal, self.expires, self.generation = "", "", 0.0, 0
        self.terminal = False
        self.supports_batch = True

    async def admit(self, parent_run_id: Any) -> bool:
        """Return true for this producer; a separate attempt attaches to the original run."""
        attempt = str(uuid4())
        digest = hashlib.sha256((self.thread_id + "\0" + self.run_id).encode()).digest()
        key = base64.urlsafe_b64encode(digest).decode().rstrip("=")
        value, headers = await request(
            self.platform,
            "POST",
            ROOT + segment(self.thread_id) + "/agent-runs",
            {
                "runId": self.run_id,
                "endUserId": self.user,
                "agentId": self.agent,
                "supportsBackendThreadId": True,
                **({"parentRunId": parent_run_id} if parent_run_id is not None else {}),
            },
            headers={"Idempotency-Key": key, "X-CPKI-Run-Attempt": attempt},
            retry=True,
        )
        run = value.get("run")
        if (
            not isinstance(run, dict)
            or run.get("runId") != self.run_id
            or run.get("threadId") != self.thread_id
        ):
            raise PlatformError(502, "Invalid run admission")
        receipt = headers.get("X-CPKI-Run-Attempt")
        if not receipt or (receipt != attempt and headers.get("Idempotency-Replayed") != "true"):
            raise PlatformError(502, "Missing run execution receipt")
        if receipt != attempt:
            return False
        self.set_lease(value.get("runnerWrite"))
        self.backend_thread_id = (
            value.get("backendThreadId") or run.get("backendThreadId") or self.thread_id
        )
        return True

    def set_lease(self, lease: Any) -> None:
        if not isinstance(lease, dict):
            raise PlatformError(502, "Missing run credentials")
        p, s = lease.get("proof"), lease.get("renewalSecret")
        generation = lease.get("leaseGeneration")
        try:
            expires = datetime.fromisoformat(lease["proofExpiresAt"]).timestamp()
            lease_expires = datetime.fromisoformat(lease["leaseExpiresAt"]).timestamp()
        except (KeyError, TypeError, ValueError) as exc:
            raise PlatformError(502, "Invalid run lease") from exc
        if not (
            isinstance(p, str)
            and PROOF.fullmatch(p)
            and isinstance(s, str)
            and PROOF.fullmatch(s)
            and type(generation) is int
            and generation > self.generation
            and lease_expires > time.time()
        ):
            raise PlatformError(502, "Invalid run lease")
        self.proof, self.renewal, self.expires, self.generation = p, s, expires, generation

    async def rotate_locked(self) -> None:
        if self.expires - time.time() > 10:
            return
        lease, _ = await request(
            self.platform,
            "POST",
            self.path + "/runner-write-renewals",
            {"renewalSecret": self.renewal},
            headers={"Idempotency-Key": str(uuid4())},
            retry=True,
        )
        self.set_lease(lease)

    async def maintain(self) -> None:
        while True:
            await asyncio.sleep(1)
            async with self.lock:
                if self.terminal:
                    return
                await self.rotate_locked()
            value, _ = await request(
                self.platform,
                "GET",
                self.path + "/stop-request",
                query={"endUserId": self.user, "agentId": self.agent},
                retry=True,
            )
            if type(value.get("stopRequested")) is not bool:
                raise PlatformError(502, "Invalid stop response")
            if value["stopRequested"]:
                self.stop_requested.set()

    async def join(self) -> None:
        """Admission already established HTTP write ownership."""

    async def keepalive(self) -> None:
        """Lease renewal and durable stop polling run separately from event delivery."""
        await asyncio.Future[None]()

    async def _deliver(self, events: list[Json]) -> None:
        async with self.lock:
            if self.failed or self.terminal or not 1 <= len(events) <= 32:
                raise PlatformError(502, "Invalid runner batch")
            batch: list[Json] = []
            raw_bytes = 0
            try:
                for raw in events:
                    frame = self.frame(raw, self.sequence + len(batch) + 1)
                    size = len(wire_bytes(frame["raw"]))
                    if batch and raw_bytes + size > HTTP_EVENT_BYTES:
                        await self.append_frames(batch)
                        batch, raw_bytes = [], 0
                    batch.append(frame)
                    raw_bytes += size
                await self.append_frames(batch)
            except BaseException:
                self.failed = True
                raise

    def frame(self, raw: Json, sequence: int) -> Json:
        event_id = str(uuid4())
        return {
            "eventId": event_id,
            "raw": {
                **raw,
                "threadId": self.thread_id,
                "runId": self.run_id,
                "thread_id": self.thread_id,
                "run_id": self.run_id,
                "metadata": {
                    **(raw.get("metadata") or {}),
                    "cpki_event_id": event_id,
                    "cpki_event_seq": sequence,
                },
            },
        }

    async def append_frames(self, frames: list[Json], *, report_oversize: bool = True) -> None:
        """Keep frames immutable on retries; an authoritative 413 permits smaller writes."""
        await self.rotate_locked()
        try:
            value, _ = await request(
                self.platform,
                "POST",
                self.path + "/events",
                {"events": frames},
                headers={"Idempotency-Key": str(uuid4()), "X-CPKI-Runner-Write-Proof": self.proof},
                retry=True,
            )
        except PlatformError as error:
            if error.status != 413:
                raise
            if len(frames) == 1:
                if report_oversize:
                    await self.append_frames(
                        [self.frame(oversize_error(), self.sequence + 1)], report_oversize=False
                    )
                raise
            middle = len(frames) // 2
            await self.append_frames(frames[:middle])
            await self.append_frames(frames[middle:])
            return
        status = {"RUN_FINISHED": "succeeded", "RUN_ERROR": "failed"}.get(
            frames[-1]["raw"]["type"], "running"
        )
        if (
            value.get("runId") != self.run_id
            or value.get("firstEventSeq") != self.sequence + 1
            or value.get("lastEventSeq") != self.sequence + len(frames)
            or value.get("status") != status
        ):
            raise PlatformError(502, "Invalid write receipt")
        self.sequence += len(frames)
        self.terminal = status != "running"
