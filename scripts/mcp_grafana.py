#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.14"
# dependencies = [
#   "onepassword-sdk>=0.4.1",
# ]
# ///
"""Launch mcp-grafana with 1Password-resolved token and scrubbed in-memory mTLS credentials."""

from __future__ import annotations

import asyncio
import ctypes
import logging
import os
import subprocess
import sys
import threading
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import BinaryIO

from onepassword.client import Client
from onepassword.defaults import DesktopAuth
from onepassword.types import ResolvedReference, ResolveReferenceError, Response

LOGGER = logging.getLogger("mcp_grafana")

OP_ACCOUNT_NAME = "Felt"
GRAFANA_SERVICE_ACCOUNT_TOKEN_ENV = "GRAFANA_SERVICE_ACCOUNT_TOKEN"
INTEGRATION_NAME = "linkus-dinkus-mcp-grafana"
INTEGRATION_VERSION = "0.1.0"

PUBLIC_KEY_REFERENCE = "op://Homelab/Homelab MTLS/X509 Public Key"
PRIVATE_KEY_REFERENCE = "op://Homelab/Homelab MTLS/X509 Private Key"
GRAFANA_TOKEN_REFERENCE = "op://Homelab/Grafana Service Token/credential"

CERT_MEMFD_NAME = "grafana-mtls-cert"
KEY_MEMFD_NAME = "grafana-mtls-key"
READY_LOG_MARKER = b"Starting Grafana MCP server"
READY_SCRUB_BUFFER_SECONDS = 1.0
FALLBACK_SCRUB_TIMEOUT_SECONDS = 5.0
STDERR_JOIN_TIMEOUT_SECONDS = 1.0
DEFAULT_MCP_GRAFANA_COMMAND: tuple[str, ...] = ("uvx", "mcp-grafana")

_libc = ctypes.CDLL(None, use_errno=True)
_libc.memfd_create.argtypes = [ctypes.c_char_p, ctypes.c_uint]
_libc.memfd_create.restype = ctypes.c_int


@dataclass(frozen=True, slots=True)
class GrafanaCredentials:
  """Resolved mTLS client credentials and Grafana service account token."""

  certificate_pem: str
  private_key_pem: str
  service_account_token: str


@dataclass(frozen=True, slots=True)
class MemfdSecret:
  """An anonymous in-memory file descriptor and its initial stat metadata."""

  fd: int
  size: int
  atime_ns: int
  mtime_ns: int

  @property
  def proc_path(self) -> str:
    return f"/proc/{os.getpid()}/fd/{self.fd}"


def _extract_secret(
  responses: Mapping[str, Response[ResolvedReference, ResolveReferenceError]],
  reference: str,
) -> str:
  response = responses[reference]
  if response.error is not None or response.content is None:
    LOGGER.error("Failed to resolve 1Password secret reference %s: %s", reference, response.error)
    raise RuntimeError(f"Failed to resolve 1Password secret reference {reference}")

  return response.content.secret


async def _resolve_credentials_async() -> GrafanaCredentials:
  LOGGER.info("Authenticating to 1Password desktop app (%s) for Grafana MCP credentials.", OP_ACCOUNT_NAME)
  client = await Client.authenticate(
    auth=DesktopAuth(account_name=OP_ACCOUNT_NAME),
    integration_name=INTEGRATION_NAME,
    integration_version=INTEGRATION_VERSION,
  )

  result = await client.secrets.resolve_all(
    [PUBLIC_KEY_REFERENCE, PRIVATE_KEY_REFERENCE, GRAFANA_TOKEN_REFERENCE]
  )
  responses = result.individual_responses

  cert_raw = _extract_secret(responses, PUBLIC_KEY_REFERENCE)
  private_key_pem = _extract_secret(responses, PRIVATE_KEY_REFERENCE)
  grafana_token = _extract_secret(responses, GRAFANA_TOKEN_REFERENCE)

  LOGGER.info("Resolved Grafana mTLS credentials and service token from 1Password.")
  # The in-memory TLS parser requires a newline after the certificate footer.
  return GrafanaCredentials(
    certificate_pem=cert_raw.strip() + "\n",
    private_key_pem=private_key_pem,
    service_account_token=grafana_token,
  )


def resolve_grafana_credentials() -> GrafanaCredentials:
  """Resolve mTLS credentials and Grafana service token via 1Password desktop auth."""
  return asyncio.run(_resolve_credentials_async())


def create_memfd_secret(name: str, content: str) -> MemfdSecret:
  """Create an anonymous in-memory file descriptor populated with UTF-8 content."""
  fd = int(_libc.memfd_create(name.encode("utf-8"), 0))
  if fd < 0:
    errno = ctypes.get_errno()
    LOGGER.error("memfd_create failed for %s with errno %d.", name, errno)
    raise OSError(errno, os.strerror(errno))

  payload = content.encode("utf-8")
  os.pwrite(fd, payload, 0)
  stat_result = os.fstat(fd)
  LOGGER.info("Loaded %s into memfd %d (%d bytes).", name, fd, len(payload))

  return MemfdSecret(
    fd=fd,
    size=len(payload),
    atime_ns=stat_result.st_atime_ns,
    mtime_ns=stat_result.st_mtime_ns,
  )


def scrub_memfd_secret(secret_fd: MemfdSecret) -> None:
  """Zero-fill the in-memory descriptor while preserving its size and mtime."""
  os.pwrite(secret_fd.fd, b"\x00" * secret_fd.size, 0)
  os.utime(secret_fd.fd, ns=(secret_fd.atime_ns, secret_fd.mtime_ns))


class ScrubCoordinator:
  """Ensure credential descriptors are scrubbed once after startup."""

  def __init__(self, secrets: Sequence[MemfdSecret]) -> None:
    self._secrets = tuple(secrets)
    self._lock = threading.Lock()
    self._scrubbed = False

  def scrub_once(self) -> None:
    with self._lock:
      if self._scrubbed:
        return
      self._scrubbed = True

      for secret_fd in self._secrets:
        scrub_memfd_secret(secret_fd)

      LOGGER.info("Scrubbed %d mTLS credential memfd(s).", len(self._secrets))


def _forward_stderr_and_schedule_scrub(
  stream: BinaryIO,
  coordinator: ScrubCoordinator,
  scrub_buffer_seconds: float,
  schedule_timer: Callable[[float, Callable[[], None]], object],
) -> None:
  scheduled = False
  while line := stream.readline():
    sys.stderr.buffer.write(line)
    sys.stderr.buffer.flush()

    if not scheduled and READY_LOG_MARKER in line:
      scheduled = True
      LOGGER.info(
        "Detected mcp-grafana readiness; scheduling memfd scrub in %.1fs.",
        scrub_buffer_seconds,
      )
      schedule_timer(scrub_buffer_seconds, coordinator.scrub_once)


def _start_daemon_timer(delay_seconds: float, callback: Callable[[], None]) -> threading.Timer:
  timer = threading.Timer(delay_seconds, callback)
  timer.daemon = True
  timer.start()
  return timer


def _build_subprocess_env(grafana_token: str) -> dict[str, str]:
  """Build child process environment with the resolved Grafana service account token."""
  env = dict(os.environ)
  env[GRAFANA_SERVICE_ACCOUNT_TOKEN_ENV] = grafana_token
  return env


def run_mcp_grafana(
  argv: Sequence[str] | None = None,
  *,
  base_command: Sequence[str] = DEFAULT_MCP_GRAFANA_COMMAND,
  ready_scrub_buffer_seconds: float = READY_SCRUB_BUFFER_SECONDS,
  fallback_scrub_timeout_seconds: float = FALLBACK_SCRUB_TIMEOUT_SECONDS,
) -> int:
  """Resolve credentials, run mcp-grafana with memfd mTLS files, and scrub after startup."""
  extra_args = list(sys.argv[1:] if argv is None else argv)
  credentials = resolve_grafana_credentials()

  cert_secret = create_memfd_secret(CERT_MEMFD_NAME, credentials.certificate_pem)
  key_secret = create_memfd_secret(KEY_MEMFD_NAME, credentials.private_key_pem)
  coordinator = ScrubCoordinator((cert_secret, key_secret))

  command = [
    *base_command,
    "--tls-cert-file",
    cert_secret.proc_path,
    "--tls-key-file",
    key_secret.proc_path,
    *extra_args,
  ]

  LOGGER.info("Launching mcp-grafana subprocess.")
  try:
    with subprocess.Popen(
      command,
      env=_build_subprocess_env(credentials.service_account_token),
      stderr=subprocess.PIPE,
    ) as process:
      fallback_timer = _start_daemon_timer(fallback_scrub_timeout_seconds, coordinator.scrub_once)
      assert process.stderr is not None
      stderr_thread = threading.Thread(
        target=_forward_stderr_and_schedule_scrub,
        args=(process.stderr, coordinator, ready_scrub_buffer_seconds, _start_daemon_timer),
        daemon=True,
      )
      stderr_thread.start()

      returncode = process.wait()
      fallback_timer.cancel()
      stderr_thread.join(timeout=STDERR_JOIN_TIMEOUT_SECONDS)
      LOGGER.info("mcp-grafana exited with code %d.", returncode)
      return returncode
  finally:
    coordinator.scrub_once()
    os.close(cert_secret.fd)
    os.close(key_secret.fd)


def main() -> int:
  logging.basicConfig(
    level=logging.INFO,
    stream=sys.stderr,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
  )
  return run_mcp_grafana()


if __name__ == "__main__":
  raise SystemExit(main())
