import asyncio
import getpass
import os
import posixpath
import re
import shlex
import sys
import pwd
import grp
import json
import secrets
from datetime import datetime, timedelta, timezone, UTC
from functools import cache
from pathlib import Path as PathLib
from typing import List, Optional, Dict, Tuple, Generator

try:
    import tomllib
except ImportError:
    import tomli as tomllib

import httpx
import yaml
from loguru import logger
from pydantic import HttpUrl, ValidationError
from contextlib import asynccontextmanager
from contextvars import ContextVar
from fastapi import FastAPI, HTTPException, Request, Query, Path, Body, Depends, Header
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import RedirectResponse, Response, JSONResponse, PlainTextResponse, StreamingResponse, FileResponse, HTMLResponse
from fastapi.exceptions import RequestValidationError, StarletteHTTPException
from fastapi.staticfiles import StaticFiles
from starlette.middleware.sessions import SessionMiddleware
from urllib.parse import quote, unquote

from fileglancer import database as db
from fileglancer import auth
from fileglancer import apps as apps_module
from fileglancer.giturls import canonical_github_url
from fileglancer.ngstate import bucket_source, quote_url_prefix
from fileglancer.model import *
from fileglancer.settings import get_settings
from fileglancer.issues import create_jira_ticket, get_jira_ticket_details, delete_jira_ticket
from fileglancer.utils import format_timestamp, guess_content_type, make_etag, parse_http_date_to_epoch, slugify_path
from fileglancer.filestore import Filestore, RootCheckError
from fileglancer.s3store import S3Store, S3Error, BUCKET_NAME_RE, normalize_prefix, validate_endpoint_url
from fileglancer.store import ReadStore, StoreError, StoreRedirect, WorkerStore, WriteStore
from fileglancer.log import AccessLogMiddleware
from fileglancer.logconf import configure_logging, disable_uvicorn_access_log
from fileglancer.worker_pool import (
    LegacyWorkerPool, SupervisedWorkerPool, WorkerError, WorkerDead,
    prepare_worker_request)
from fileglancer.user_worker import CREATE_POLICIES, serialize_job_for_worker
from fileglancer import sshkeys
from fileglancer import zarrproxy

from x2s3.utils import get_read_access_acl, get_nosuchbucket_response, get_error_response, generate_request_id, get_list_xml


class RequestIdMiddleware:
    """Pure ASGI middleware that attaches an S3-style x-amz-request-id header to
    data-serving (proxy) responses.

    x2s3 1.3.0 adds this header to every response from a standalone x2s3 server
    via its own RequestIdMiddleware. Fileglancer, however, serves data links
    through its own FastAPI app using x2s3's FileProxyClient directly, so x2s3's
    middleware never runs for these responses. This carries the feature over:
    clients (Neuroglancer/N5/Vizarr) get the same x-amz-request-id from
    Fileglancer's /files/ proxy that they would from real S3 or x2s3, letting
    them reference a specific request when correlating logs or reporting issues.

    Scoped to the /files/ proxy paths since that is Fileglancer's S3-compatible
    data-serving surface. Implemented as pure ASGI (rather than BaseHTTPMiddleware)
    so it injects the header on the http.response.start event without re-wrapping
    the body, leaving the file-streaming logic untouched.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or not scope.get("path", "").startswith("/files/"):
            await self.app(scope, receive, send)
            return

        request_id = generate_request_id()
        # Expose to downstream handlers/loggers via request.state.request_id
        scope.setdefault("state", {})["request_id"] = request_id

        async def send_with_request_id(message):
            if message["type"] == "http.response.start":
                headers = message.setdefault("headers", [])
                headers.append((b"x-amz-request-id", request_id.encode("latin-1")))
            await send(message)

        await self.app(scope, receive, send_with_request_id)


class PrivateNetworkAccessMiddleware:
    """Pure ASGI middleware that grants browser Private Network Access (PNA)
    preflights.

    Chromium browsers (Chrome/Edge) send a CORS preflight before any request from
    a public-origin page (e.g. https://neuroglancer-demo.appspot.com) to a
    private-network address (e.g. an internal host serving Fileglancer's /files/
    data links). The preflight carries `Access-Control-Request-Private-Network: true`,
    and the request only proceeds if the response echoes
    `Access-Control-Allow-Private-Network: true`. Starlette's CORSMiddleware does not
    emit this header, so without it Chromium blocks cross-origin viewers
    (Neuroglancer/N5/Vizarr) from loading data hosted on an internal network.

    (Firefox uses a separate user-permission model -- Local Network Access -- rather
    than this header, so this neither helps nor harms Firefox.)

    Registered outside CORSMiddleware so it can append the header to the preflight
    response that CORSMiddleware generates. Implemented as pure ASGI so it only
    touches response headers without re-wrapping the body. The header is added only
    when the PNA request header is present, which the browser sends solely on
    preflights, so it never appears on normal data responses.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        # ASGI lowercases header names; the request header value is the ASCII "true".
        requested = any(
            name == b"access-control-request-private-network"
            and value.strip().lower() == b"true"
            for name, value in scope.get("headers", [])
        )
        if not requested:
            await self.app(scope, receive, send)
            return

        async def send_with_pna(message):
            if message["type"] == "http.response.start":
                headers = message.setdefault("headers", [])
                headers.append((b"access-control-allow-private-network", b"true"))
            await send(message)

        await self.app(scope, receive, send_with_pna)


# Read version once at module load time
def _read_version() -> str:
    """Read version from package metadata or package.json file"""
    try:
        # First try to get version from installed package metadata
        from importlib.metadata import version
        return version("fileglancer")
    except Exception:
        # Fallback to reading from package.json during development
        try:
            import json
            # Use os.path instead of Path to avoid any Path-related issues
            current_file = os.path.abspath(__file__)
            current_dir = os.path.dirname(current_file)
            project_root = os.path.dirname(current_dir)
            package_json_path = os.path.join(project_root, "frontend", "package.json")

            with open(package_json_path, "r") as f:
                data = json.load(f)

            return data["version"]
        except Exception as e:
            logger.warning(f"Could not read version from package metadata or package.json: {e}")
            return "unknown"

APP_VERSION = _read_version()


# The Fileglancer-Create-Policy value of the request being handled, if any.
# _worker_exec forwards it to the worker as "create_policy".
_create_policy: ContextVar[Optional[str]] = ContextVar("create_policy", default=None)


# Must be async: FastAPI runs a sync dependency in a threadpool with a copied
# context, so the value would not reach _worker_exec.
async def read_create_policy(fileglancer_create_policy: Optional[str] = Header(None)) -> None:
    """FastAPI dependency: validate the Fileglancer-Create-Policy header."""
    value = fileglancer_create_policy or None
    if value is not None and value not in CREATE_POLICIES:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid Fileglancer-Create-Policy {value!r}. "
                   f"Valid values: {', '.join(sorted(CREATE_POLICIES))}")
    _create_policy.set(value)


@cache
def _warn_create_policy_ignored() -> None:
    logger.warning("Fileglancer-Create-Policy is ignored in inprocess supervisor "
                   "mode: a umask is process-wide and would race with other requests")


def get_current_user(request: Request):
    """
    FastAPI dependency to get the current authenticated user

    Resolves either an Authorization: Bearer API token or a session cookie.

    The cross-origin allowlist is enforced for cookie auth only. Origin
    enforcement exists because the session cookie is ambient — a browser
    attaches it to same-site requests whether or not the page meant to make
    them. A bearer token is never ambient, so there is no CSRF surface to
    defend, and programmatic clients send no Origin header at all.
    """
    settings = get_settings()
    if auth.parse_bearer_token(request) is None:
        auth.enforce_request_origin(request, settings)
    return auth.get_current_user(request, settings)


def get_optional_user(request: Request) -> Optional[str]:
    """Like get_current_user, but None instead of an error for an anonymous or under-scoped caller"""
    try:
        return get_current_user(request)
    except HTTPException:
        return None


def _convert_external_bucket(db_bucket: db.ExternalBucketDB) -> ExternalBucket:
    return ExternalBucket(
        id=db_bucket.id,
        full_path=db_bucket.full_path,
        external_url=db_bucket.external_url,
        fsp_name=db_bucket.fsp_name,
        relative_path=db_bucket.relative_path
    )


def _convert_proxied_path(db_path: db.ProxiedPathDB, proxy_url: str) -> ProxiedPath:
    """Convert a database ProxiedPathDB model to a Pydantic ProxiedPath model."""
    url = f"{proxy_url}/{db_path.sharing_key}/{quote_url_prefix(db_path.url_prefix)}"
    return ProxiedPath(
        id=db_path.id,
        username=db_path.username,
        sharing_key=db_path.sharing_key,
        sharing_name=db_path.sharing_name,
        fsp_name=db_path.fsp_name,
        path=db_path.path,
        url_prefix=db_path.url_prefix,
        created_at=db_path.created_at,
        updated_at=db_path.updated_at,
        url=url
    )


# The /files space is served as a single S3 bucket named for its first path
# segment, which is how a path-style S3 client reads the share URL.
FILES_BUCKET_NAME = "files"


# Regex: allow unreserved URI chars (RFC 3986), plus / for path separators and common safe chars
_VALID_URL_PREFIX_RE = re.compile(r'^[A-Za-z0-9\-._~/!@$&\'()*+,;:=%]+$')


def _validate_url_prefix(url_prefix: str) -> None:
    """Validate that a url_prefix is non-empty and contains only URL-safe characters."""
    if not url_prefix or not url_prefix.strip():
        raise HTTPException(status_code=400, detail="Data link name must not be empty")
    if not _VALID_URL_PREFIX_RE.match(url_prefix):
        invalid_chars = set(c for c in url_prefix if not re.match(r"[A-Za-z0-9\-._~/!@$&'()*+,;:=]", c))
        raise HTTPException(
            status_code=400,
            detail=f"Data link name contains invalid URL characters: {' '.join(sorted(invalid_chars))}"
        )
    if url_prefix.startswith('/') or url_prefix.endswith('/'):
        raise HTTPException(status_code=400, detail="Data link name must not start or end with /")
    if '//' in url_prefix:
        raise HTTPException(status_code=400, detail="Data link name must not contain consecutive slashes")
    # `.` and `..` get collapsed by URL normalization at the recipient,
    # which breaks key/path resolution when the link is opened.
    if any(seg in (".", "..") for seg in url_prefix.split('/')):
        raise HTTPException(status_code=400, detail="Data link name must not contain '.' or '..' segments")


_NG_FORWARDED_HEADERS = ("content-type", "cache-control", "etag", "last-modified")


def _ng_http_client() -> httpx.AsyncClient:
    """Client for the dev /neuroglancer passthrough (patched in tests)."""
    return httpx.AsyncClient(follow_redirects=True, timeout=httpx.Timeout(30, connect=5))


def _normalize_proxied_path(path: str) -> str:
    """Normalize an FSP-relative path for a proxied path record.

    The file browser surfaces the FSP root as "." (Filestore returns that as
    rel_path). Strip a leading "./" and treat "." as "" so FSP-root data links
    don't embed a literal "." in their share URL.
    """
    if path == "." or path == "./":
        return ""
    if path.startswith("./"):
        return path[2:]
    return path


def _can_edit_view(view: db.ViewDB, username: str) -> bool:
    """The one edit-authorization rule for Views. Owner-only today; shareable
    edit links (the reserved edit_key) extend this function rather than
    adding checks per route."""
    return view.owner == username


def _proxy_url(settings, request: Request) -> str:
    """Data Link base URL: the configured external_proxy_url, else the
    /files/ proxy this server serves itself, at the URL the request used."""
    if settings.external_proxy_url:
        return str(settings.external_proxy_url).rstrip('/')
    return f"{request.url.scheme}://{request.url.netloc}/files"


def _convert_ticket(db_ticket: db.TicketDB) -> Ticket:
    return Ticket(
        username=db_ticket.username,
        fsp_name=db_ticket.fsp_name,
        path=db_ticket.path,
        key=db_ticket.ticket_key,
        created=db_ticket.created_at,
        updated=db_ticket.updated_at
    )


def _ensure_utc(dt: Optional[datetime]) -> Optional[datetime]:
    """Re-attach UTC timezone to naive datetimes from the DB.

    SQLAlchemy's DateTime column strips tzinfo, so datetimes come back
    naive even though they were stored as UTC. Re-attaching ensures
    Pydantic serializes with '+00:00' so JS parses them correctly.
    """
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt


def _convert_api_token(row: db.ApiTokenDB) -> ApiTokenInfo:
    """Convert an ApiTokenDB row to the public ApiTokenInfo model.

    Deliberately does not carry token_hash: this model is what the listing
    endpoint returns.
    """
    return ApiTokenInfo(
        token_id=row.token_id,
        name=row.name,
        scopes=row.scopes.split(),
        created_at=_ensure_utc(row.created_at),
        expires_at=_ensure_utc(row.expires_at),
        last_used_at=_ensure_utc(row.last_used_at),
    )


def _safe_subpath(subpath: str) -> str:
    """
    Normalize a user-supplied path for a write route and reject one that escapes
    the share lexically ("../x", "/abs", "a/../../x"). A boundary check only: the
    worker's Filestore._check_path_in_root is the real containment check.
    """
    normalized = os.path.normpath(subpath)
    if normalized.startswith('..') or os.path.isabs(normalized):
        raise HTTPException(status_code=400, detail="Path cannot escape the current directory")
    return normalized


def _validate_filename(name: str) -> None:
    """
    Validate that a filename/dirname is safe and only refers to a single item in the current directory.

    Args:
        name: The filename or directory name to validate

    Raises:
        HTTPException: If the name is invalid
    """
    if not name or not name.strip():
        raise HTTPException(status_code=400, detail="File or directory name cannot be empty")

    # Check for path separators (would create in subdirectory)
    if '/' in name:
        raise HTTPException(status_code=400, detail="File or directory name cannot contain path separators ('/')")

    # Check for null bytes (security issue)
    if '\0' in name:
        raise HTTPException(status_code=400, detail="File or directory name cannot contain null bytes")

    # Check for special directory references
    if name == '.' or name == '..':
        raise HTTPException(status_code=400, detail="File or directory name cannot be '.' or '..'")

    # Check for leading/trailing whitespace (can cause issues)
    if name != name.strip():
        raise HTTPException(status_code=400, detail="File or directory name cannot have leading or trailing whitespace")


def _parse_neuroglancer_url(url: str) -> Tuple[str, Dict]:
    """
    Parse a Neuroglancer URL and return its base URL and decoded JSON state.
    """
    if not url or "#!" not in url:
        raise HTTPException(status_code=400, detail="Neuroglancer URL must include a '#!' state fragment")

    url_base, encoded_state = url.split("#!", 1)
    if not url_base.startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="Neuroglancer URL must start with http or https")

    decoded_state = unquote(encoded_state)
    if decoded_state.startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="Shortened Neuroglancer URLs are not supported; provide a full state URL")

    try:
        state = json.loads(decoded_state)
    except json.JSONDecodeError:
        raise HTTPException(status_code=400, detail="Neuroglancer state must be valid JSON")

    if not isinstance(state, dict):
        raise HTTPException(status_code=400, detail="Neuroglancer state must be a JSON object")

    return url_base, state


def _validate_short_name(short_name: str) -> None:
    """Validate short_name: only letters, numbers, hyphens, and underscores allowed."""
    if not all(ch.isalnum() or ch in ("-", "_") for ch in short_name):
        raise HTTPException(status_code=400, detail="short_name can only contain letters, numbers, hyphens, and underscores")


# Shown at the URL the user clicked when the service proxy refuses to resolve a
# hostname, which is almost always a service whose job has since stopped. The
# reverse proxy maps its own 403 here (see docs/ServiceProxy.md), so this ships
# with Fileglancer rather than living in each deployment's nginx html directory.
#
# Self-contained on purpose: the proxy's server block routes everything through
# auth_request, so a stylesheet or image referenced from here would be refused
# by the same check that produced this page. No link back to Fileglancer either
# — the app has no configured public base URL, and this page is served on a
# subdomain that cannot be assumed to share one with it.
_SERVICE_UNAVAILABLE_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Service not running</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center;
         justify-content: center; background: Canvas; color: CanvasText;
         font: 16px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 34rem; padding: 2rem; }
  h1 { font-size: 1.5rem; margin: 0 0 1rem; }
  p { margin: 0 0 1rem; }
  ul { margin: 0; padding-left: 1.25rem; }
  .muted { margin-top: 1.5rem; opacity: 0.7; font-size: 0.9rem; }
</style>
</head>
<body>
<main>
  <h1>503 Service Unavailable</h1>
  <p>The app that was served at this address is no longer available. Services
     are reachable only while their job is running.</p>
  <ul>
    <li>The job finished, was cancelled, or hit its time limit.</li>
    <li>The job is still starting up and hasn't published its address yet —
        wait a moment and reload.</li>
    <li>The link is old. Each launch gets its own address, so a bookmark from a
        previous run will not work.</li>
  </ul>
  <p class="muted">Open the job in Fileglancer to check its status or launch the
     app again.</p>
</main>
</body>
</html>
"""


def create_app(settings):

    # Initialize OAuth client for OKTA
    oauth = auth.setup_oauth(settings)

    # Define ui_dir for serving static files and SPA
    ui_dir = PathLib(__file__).parent / "ui"

    # Per-user worker dispatch, selected by supervisor_mode:
    #   external/embedded — lease workers from a (possibly embedded) supervisor
    #   legacy            — fork+setuid in this process (rollback path)
    #   inprocess         — run actions directly in this process (debugging)
    # use_access_flags preconditions are validated in the lifespan handler
    # below so failures surface as clean startup errors (not import-time
    # tracebacks that confuse uvicorn's --reload watcher).
    if settings.supervisor_mode == "inprocess":
        worker_pool = None
    elif settings.supervisor_mode == "legacy":
        worker_pool = LegacyWorkerPool(settings)
    else:
        worker_pool = SupervisedWorkerPool(settings)

    async def _worker_exec(username: str, action: str, **kwargs):
        """Dispatch an action to the per-user worker and return the result.

        Workers run as the target user iff use_access_flags=True (which
        requires a privileged supervisor, or root in legacy mode). Without
        use_access_flags they run as the server's own user — fine for
        personal deployments and local debugging of the worker code path.

        In in-process mode the action runs directly in the current process,
        since that mode is single-user.

        If the worker opens a file and passes back a file descriptor (e.g.
        open_file, s3_open_object), the response dict will contain a
        ``_file_handle`` key with an open file object.  Callers that don't
        need it can ignore this key.

        Raises HTTPException on worker-level errors or dead workers.
        """
        create_policy = _create_policy.get()
        if create_policy is not None:
            kwargs["create_policy"] = create_policy
        if worker_pool is not None:
            try:
                return await worker_pool.execute(username, action, **kwargs)
            except WorkerDead as e:
                logger.error(f"Worker dead for {username}: {e}")
                raise HTTPException(status_code=503, detail="Service temporarily unavailable")
            except WorkerError as e:
                if e.status_code >= 500:
                    logger.error(f"Worker error for {username} action={action}: {e}")
                raise HTTPException(status_code=e.status_code, detail=str(e))
        else:
            # In-process mode: run action directly (single-user, no setuid)
            if create_policy is not None:
                _warn_create_policy_ignored()
            from fileglancer.user_worker import _ACTIONS, WorkerContext
            handler = _ACTIONS.get(action)
            if handler is None:
                raise HTTPException(status_code=500, detail=f"Unknown action: {action}")
            ctx = WorkerContext(username=username)
            request = prepare_worker_request(
                {"action": action, **kwargs}, settings.db_url)
            try:
                # Off the event loop: handlers block on file I/O, and a
                # browser fetches many files (e.g. Zarr chunks) at once.
                result = await asyncio.to_thread(handler, request, ctx)
            except Exception as e:
                logger.exception(f"Action handler error for {username} action={action}: {e}")
                raise HTTPException(status_code=500, detail=str(e))
            # Strip the raw fd (not meaningful in-process), keep _file_handle.
            # _fd_mode is only a hint for the subprocess fd wrapper; in-process
            # the handler already returns a handle opened in the right mode.
            result.pop("_fd", None)
            result.pop("_fd_mode", None)
            return result

    CLOUD_WRITE_ERROR = "Not supported on cloud storage"

    def _store_for(username: str, fsp_name: str, enforce_endpoint: bool = True) -> ReadStore:
        """The backend serving fsp_name for this user: their bucket, else the worker.

        Site shares win name clashes, so a bucket shadowed by one is never served.
        A bucket whose endpoint the admin has since removed from the allowlist is 403
        for data access; pass enforce_endpoint=False where no request reaches the
        endpoint.
        """
        local = WorkerStore(_worker_exec, username, fsp_name)
        if not settings.cloud_storage.enabled:
            return local
        with db.get_db_session(settings.db_url) as session:
            if db.get_file_share_path(session, fsp_name):
                return local
            row = db.get_cloud_bucket(session, username, fsp_name)
        if row is None:
            return local
        store = S3Store.for_bucket(row)
        allowed = settings.cloud_storage.allowed_endpoints
        if enforce_endpoint and store.endpoint_url and allowed is not None and store.endpoint_url not in allowed:
            raise HTTPException(status_code=403, detail="Endpoint no longer allowed on this server")
        return store

    async def _dataserver_socket(username: str) -> str:
        """Socket of the user's zarrbridge; 501 when this deployment has no supervisor."""
        if not isinstance(worker_pool, SupervisedWorkerPool):
            raise HTTPException(status_code=501, detail="Virtual Zarr needs a supervisor (external or embedded mode)")
        try:
            return await worker_pool.dataserver(username)
        except WorkerDead as e:
            logger.error(f"Supervisor unavailable for dataserver of {username}: {e}")
            raise HTTPException(status_code=503, detail="Service temporarily unavailable")
        except WorkerError as e:
            raise HTTPException(status_code=e.status_code, detail=str(e))

    async def _resolve_image(username: str, fsp_name: str, file_subpath: str, within: str = "") -> dict:
        """The worker, as the user, turns a share-relative image path into the real
        absolute path zarrbridge may open, or returns an error dict. Nothing else
        may feed the dataserver's path header. A client error (not a regular file,
        outside the bound, unreadable) comes back as the dict; server errors raise."""
        try:
            return await _worker_exec(username, "resolve_image", fsp_name=fsp_name,
                                      path=file_subpath, within=within)
        except HTTPException as e:
            if e.status_code >= 500:
                raise
            return {"error": e.detail, "status_code": e.status_code}

    async def _zarr_proxy(request: Request, username: str, fsp_name: str,
                          split: tuple[str, str], within: str = "") -> Optional[Response]:
        """Stream ``key`` of the image file from the user's dataserver, or None when
        the split is only syntactic: the image-named segment is not a regular file
        the user can read (a directory such as a ``.zarrbridge`` cache named after
        its file), so the caller serves the path as ordinary filesystem."""
        file_subpath, key = split
        resolved = await _resolve_image(username, fsp_name, file_subpath, within)
        if "error" in resolved:
            return None
        sock = await _dataserver_socket(username)
        return await zarrproxy.proxy(sock, resolved["path"], key, request)

    def _link_virtual_split(info: dict, subpath: str) -> Optional[tuple[str, str, str]]:
        """(share-relative image file, zarr key, within) under a data link, or None
        for a plain object.

        The link may sit on a directory above the image, on the file, or inside
        its virtual Zarr. The split runs over link path plus subpath, taken
        lexically (empty segments dropped, ``..`` refused) so the request cannot
        leave the link. ``within`` is the link path when it lies above the file
        and the worker must confine the real file to it; empty otherwise.
        """
        link_path = info["link_path"]
        parts = [p for p in f"{link_path}/{subpath}".split("/") if p]
        if ".." in parts:
            return None
        split = zarrproxy.split_virtual_path("/".join(parts))
        if not split:
            return None
        file_subpath, key = split
        inside = link_path == file_subpath or link_path.startswith(file_subpath + "/")
        return file_subpath, key, "" if inside else link_path

    async def _virtual_node(username: str, fsp_name: str, store: ReadStore,
                            file_subpath: str, key: str = "", result: Optional[dict] = None) -> Optional[dict]:
        """Listing for ``key`` inside an image file zarrbridge can serve.

        At the root (no key) returns ``result`` with synthetic entries added, or
        unchanged when the file is not servable. Below the root returns the
        node, None when zarrbridge has nothing there, or False when the path is
        not virtual at all (the image-named segment is a directory or a file
        zarrbridge does not serve) and the caller lists it as ordinary filesystem.
        """
        if result is None:
            result = await store.list_dir(file_subpath)
        info = result.get("info")
        if not info or info.get("is_dir") or "files" in result or not zarrproxy.is_image_file(info["name"]):
            return result if not key else False
        if not isinstance(worker_pool, SupervisedWorkerPool):
            return result if not key else False
        resolved = await _resolve_image(username, fsp_name, info["path"])
        if "error" in resolved:
            return result if not key else False
        try:
            sock = await worker_pool.dataserver(username)
            return await zarrproxy.virtual_node(sock, resolved["path"], info, key)
        except ValueError as e:  # zarrbridge does not serve this file: plain file
            logger.info(f"No virtual Zarr for {info['path']}: {e}")
            return result if not key else False
        except WorkerError as e:
            # No dataserver for this user at all (zarrbridge not installed, spawn
            # failed, user denied): the file is still a file. Logged loudly because
            # a deployment that meant to serve virtual Zarr wants to know.
            logger.warning(f"No zarrbridge dataserver for {username}: {e}; serving {info['path']} as a plain file")
            return result if not key else False
        except (httpx.HTTPError, WorkerDead) as e:
            # A dataserver existed and is down, restarting or failing: say so
            # rather than show the raw bytes of an image as if it were plain.
            logger.warning(f"zarrbridge unavailable for {info['path']}: {e}")
            raise HTTPException(status_code=503, detail=f"zarrbridge unavailable: {e}")

    def _writable_store(username: str, fsp_name: str) -> WriteStore:
        """Like _store_for, but 405 before anything touches a read-only backend."""
        store = _store_for(username, fsp_name)
        if not isinstance(store, WriteStore):
            raise HTTPException(status_code=405, detail=CLOUD_WRITE_ERROR)
        return store


    def _resolve_sharing_key(sharing_key: str, key: str) -> dict | Response:
        """Resolve a sharing key to the shared link's mount path, owner and name.

        `key` is only used to build the S3 error responses.
        """
        with db.get_db_session(settings.db_url) as session:

            proxied_path = db.get_proxied_path_by_sharing_key(session, sharing_key)
            if not proxied_path:
                return get_nosuchbucket_response(key)

            # Treat legacy "." (FSP-root sentinel) as empty so old records that
            # were created before _normalize_proxied_path still resolve.
            stored_path = "" if proxied_path.path == "." else proxied_path.path
            stored_prefix = "" if proxied_path.url_prefix == "." else proxied_path.url_prefix

            fsp = db.get_file_share_path(session, proxied_path.fsp_name)
            if not fsp:
                return get_error_response(400, "InvalidArgument", f"File share path {proxied_path.fsp_name} not found", key)
            expanded_mount_path = os.path.expanduser(fsp.mount_path)
            # For FSP-root links (empty path) use the mount path directly to
            # avoid a stray trailing slash in mount_path.
            mount_path = f"{expanded_mount_path}/{stored_path}" if stored_path else expanded_mount_path
            return {
                "mount_path": mount_path,
                "username": proxied_path.username,
                "url_prefix": stored_prefix,
                "default_name": os.path.basename(stored_path) or fsp.name,
                "fsp_name": proxied_path.fsp_name,
                "link_path": stored_path,
            }


    def _link_virtual_prefix(link: dict, requested_prefix: str, base: str = "") -> str:
        """The key prefix a client sees in front of a shared link's own files.

        Those leading key segments have no counterpart on disk, so x2s3 is
        told about them as a virtual prefix. `base` is whatever precedes the
        link name in the bucket's key space: the sharing key at the /files
        bucket root, nothing when the sharing key is itself the bucket.

        A stored url_prefix may be percent-encoded, while a client that took
        the name out of the share URL (as Neuroglancer does, which decodes the
        path) asks for it decoded, so match whichever form was requested.
        """
        stored = link["url_prefix"]
        decoded = unquote(stored)
        rest = requested_prefix[len(base):] if requested_prefix.startswith(base) else ""
        name = decoded if decoded != stored and rest.startswith(decoded) else stored
        return f"{base}{name}/" if name else base


    def _resolve_proxy_info(sharing_key: str, captured_path: str) -> Tuple[dict | Response, str]:
        """Resolve a sharing key to proxy info (mount_path, target_name, username, subpath).

        Returns (info_dict, subpath) on success, or (error_response, "") on failure.
        """
        def try_strip_prefix(captured: str, prefix: str) -> str | None:
            # Empty prefix (e.g. legacy records or FSP-root links): the entire
            # captured path is the subpath.
            if not prefix:
                return captured
            if captured == prefix:
                return ""
            if captured.startswith(prefix + "/"):
                return captured[len(prefix) + 1:]
            return None

        link = _resolve_sharing_key(sharing_key, captured_path)
        if isinstance(link, Response):
            return link, ""

        stored_prefix = link["url_prefix"]
        subpath = try_strip_prefix(captured_path, stored_prefix)
        if subpath is None:
            subpath = try_strip_prefix(captured_path, unquote(stored_prefix))
        if subpath is None:
            return get_error_response(404, "NoSuchKey", f"Path mismatch for sharing key {sharing_key}", captured_path), ""

        target_name = captured_path.rsplit('/', 1)[-1] if captured_path else link["default_name"]
        return {
            "mount_path": link["mount_path"],
            "target_name": target_name,
            "username": link["username"],
            "url_prefix": stored_prefix,
            "fsp_name": link["fsp_name"],
            "link_path": link["link_path"],
        }, subpath


    @asynccontextmanager
    async def lifespan(app: FastAPI):

        # Configure logging based on the log level/format in the settings
        configure_logging(settings.log_level, settings.log_format)

        if not settings.enable_okta_auth and not settings.simple_auth_password:
            settings.simple_auth_password = secrets.token_urlsafe(12)
            logger.info(
                f"No simple_auth_password configured. Log in with this "
                f"password for the lifetime of this process:\n\n"
                f"        {settings.simple_auth_password}\n")

        def _config_error(msg: str):
            print(f"\n❌ Configuration Error:\n  {msg}\n", file=sys.stderr)
            raise RuntimeError(msg)

        # use_access_flags needs a mode that can actually setuid: a privileged
        # external supervisor (verified after connecting, below) or legacy
        # root forking. In-process dispatch can never serve multiple users.
        if settings.use_access_flags:
            if settings.supervisor_mode == "inprocess":
                _config_error(
                    "use_access_flags=True cannot be used with "
                    "supervisor_mode=inprocess (single-user mode).\n"
                    "  Fix: remove use_access_flags from your config, or use "
                    "an external supervisor.")
            if settings.supervisor_mode == "legacy" and os.geteuid() != 0:
                _config_error(
                    f"use_access_flags=True with supervisor_mode=legacy requires "
                    f"running the server as root, but the current user is "
                    f"uid={os.geteuid()}.\n"
                    f"  Fix: use supervisor_mode=external with a root "
                    f"fileglancer-supervisor, or set use_access_flags=false.")
        if os.geteuid() == 0 and settings.supervisor_mode != "legacy":
            logger.warning(
                "Running as root is no longer required: workers are spawned "
                "by fileglancer-supervisor. Run the server as an unprivileged "
                "service account.")

        for deprecated in ("worker_pool_max_workers", "worker_pool_idle_timeout"):
            if deprecated in settings.model_fields_set:
                logger.warning(
                    f"Setting {deprecated} is deprecated: it now belongs to "
                    f"the supervisor (forwarded automatically in embedded mode)")
        if settings.apps.worker_env_passthrough and settings.supervisor_mode == "external":
            logger.warning(
                "apps.worker_env_passthrough has no effect with an external "
                "supervisor: pass --env-passthrough to fileglancer-supervisor "
                "instead")
        if settings.env_source_script and settings.supervisor_mode == "external":
            logger.warning(
                "env_source_script only sets this process's environment; "
                "workers inherit theirs from the external "
                "fileglancer-supervisor, so set the scheduler environment "
                "there")

        def mask_password(url: str) -> str:
            """Mask password in database URL for logging"""
            import re
            return re.sub(r'(://[^:]+:)[^@]+(@)', r'\1****\2', url)

        logger.debug(f"Settings:")
        logger.debug(f"  log_level: {settings.log_level}")
        logger.debug(f"  db_url: {mask_password(settings.db_url)}")
        if settings.db_admin_url:
            logger.debug(f"  db_admin_url: {mask_password(settings.db_admin_url)}")
        logger.debug(f"  use_access_flags: {settings.use_access_flags}")
        logger.debug(f"  external_proxy_url: {settings.external_proxy_url}")
        logger.debug(f"  atlassian_url: {settings.atlassian_url}")

        # Source a shell script to import environment variables
        # (e.g., /misc/lsf/conf/profile.lsf). This runs the script
        # in a bash subshell and captures the resulting environment,
        # applying any new/changed vars to this process. Pixi strips
        # inherited env vars, so they must be set inside the process.
        #
        if settings.env_source_script:
            import subprocess as _sp
            script = settings.env_source_script
            try:
                result = _sp.run(
                    ["bash", "-c", f". {script} && env -0"],
                    capture_output=True, text=True, timeout=10,
                )
                if result.returncode == 0:
                    sourced_env = dict(
                        line.split("=", 1)
                        for line in result.stdout.split("\0")
                        if "=" in line
                    )
                    for key, value in sourced_env.items():
                        if os.environ.get(key) != value:
                            os.environ[key] = value
                            logger.debug(f"  env_source_script set: {key}={value}")
                else:
                    logger.warning(
                        f"env_source_script failed (rc={result.returncode}): "
                        f"{result.stderr.strip()}"
                    )
            except Exception as e:
                logger.warning(f"env_source_script error: {e}")

        # Initialize database (run migrations once at startup)
        schema_upgraded = db.initialize_database(settings.db_url)

        # Mount static assets (CSS, JS, images) at /assets
        assets_dir = ui_dir / "assets"
        if assets_dir.exists():
            app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")
            logger.debug(f"Mounted static assets at /assets from {assets_dir}")
        else:
            logger.warning(f"Assets directory not found at {assets_dir}")

        # Check for notifications file at startup
        notifications_file = os.path.join(os.getcwd(), "notifications.yaml")
        if os.path.exists(notifications_file):
            logger.debug(f"Notifications file found: {notifications_file}")
        else:
            logger.debug(f"No notifications file found at {notifications_file}")

        # Start the worker pool
        if isinstance(worker_pool, SupervisedWorkerPool):
            await worker_pool.start()
            if settings.use_access_flags and not worker_pool.hello.get("privileged"):
                await worker_pool.stop()
                _config_error(
                    f"use_access_flags=True requires a privileged supervisor, "
                    f"but the one on {settings.supervisor_socket} "
                    f"(mode={settings.supervisor_mode}) reports privileged=false.\n"
                    f"  Fix: run fileglancer-supervisor as root, or set "
                    f"use_access_flags=false.")
            logger.info("Worker pool started (supervised)")
        elif worker_pool is not None:
            await worker_pool.start_eviction_loop()
            logger.info("Worker pool started (legacy)")

        # Wire the apps module to dispatch through the persistent worker
        # pool (or in-process in dev mode).
        apps_module.set_worker_exec(_worker_exec)

        # Start cluster job monitor
        try:
            await apps_module.start_job_monitor()
            logger.info("Cluster job monitor started")
        except Exception as e:
            logger.warning(f"Failed to start cluster job monitor: {e}")

        async def _purge_scratch_views_loop():
            loop = asyncio.get_running_loop()

            def _purge():
                with db.get_db_session(settings.db_url) as session:
                    return db.purge_expired_scratch_views(session)

            while True:
                try:
                    count = await loop.run_in_executor(None, _purge)
                    if count:
                        logger.info(f"Purged {count} expired scratch Views")
                except Exception as e:
                    logger.warning(f"Scratch View purge failed: {e}")
                await asyncio.sleep(24 * 60 * 60)

        # After a failed upgrade, Views may lack the snapshot rows that keep
        # them from being purged as scratch.
        purge_task = None
        if schema_upgraded:
            purge_task = asyncio.create_task(_purge_scratch_views_loop())
        else:
            logger.warning("Database upgrade did not succeed; not purging expired scratch Views")

        logger.info(f"Server ready")
        yield

        if purge_task is not None:
            purge_task.cancel()

        # Cleanup: stop job monitor
        try:
            await apps_module.stop_job_monitor()
        except Exception as e:
            logger.warning(f"Error stopping cluster job monitor: {e}")

        # Cleanup: shut down all workers
        if worker_pool is not None:
            try:
                if isinstance(worker_pool, SupervisedWorkerPool):
                    await worker_pool.stop()
                else:
                    await worker_pool.shutdown_all()
                logger.info("Worker pool shut down")
            except Exception as e:
                logger.warning(f"Error shutting down worker pool: {e}")

    app = FastAPI(lifespan=lifespan)

    @app.exception_handler(StoreRedirect)
    async def _store_redirect(request: Request, exc: StoreRedirect):
        """A path that belongs to another share: 307 to the same route on that share."""
        url = request.scope["route"].path.split("{", 1)[0] + exc.fsp_name
        if exc.subpath:
            url += f"?subpath={exc.subpath}"
        return RedirectResponse(url=url, status_code=307)

    # Add custom access log middleware
    # This logs HTTP access information with authenticated username, and
    # supersedes Uvicorn's access log rather than adding to it.
    app.add_middleware(AccessLogMiddleware, settings=settings)
    disable_uvicorn_access_log()

    # Attach an S3-style x-amz-request-id header to data-link (/files/) responses,
    # carrying over the feature added in x2s3 1.3.0 (which only applies it within
    # x2s3's own app, not when Fileglancer proxies via FileProxyClient directly).
    app.add_middleware(RequestIdMiddleware)

    # Generate random session_secret_key if not configured
    if settings.session_secret_key is None:
        settings.session_secret_key = secrets.token_urlsafe(32)
        logger.warning("Generated random secret key. Set session_secret_key in your config to enable persistent sessions.")

    # Add SessionMiddleware for OAuth state management
    # This is required by authlib for the OAuth flow
    app.add_middleware(
        SessionMiddleware,
        secret_key=settings.session_secret_key,
        session_cookie="oauth_session",
        max_age=3600,  # 1 hour for OAuth flow
        same_site="lax",
        # Only the Okta flow uses this cookie, and it round-trips on the
        # redirect URI, so that URI's scheme is the right default.
        https_only=(settings.session_cookie_secure if settings.session_cookie_secure is not None
                    else bool(settings.okta_redirect_uri and settings.okta_redirect_uri.scheme == 'https'))
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=True,
        allow_methods=["GET","HEAD","POST","PUT","PATCH","DELETE"],
        allow_headers=["*"],
        expose_headers=["Range", "Content-Range", "x-amz-request-id"],
    )

    # Echo Access-Control-Allow-Private-Network on PNA preflights. Added after
    # (i.e. outside) CORSMiddleware so it wraps the preflight response CORS emits.
    app.add_middleware(PrivateNetworkAccessMiddleware)


    @app.exception_handler(StarletteHTTPException)
    async def http_exception_handler(request, exc):
        return JSONResponse({"error":str(exc.detail)}, status_code=exc.status_code)


    @app.exception_handler(RequestValidationError)
    async def validation_exception_handler(request, exc):
        return JSONResponse({"error":str(exc)}, status_code=400)


    @app.exception_handler(PermissionError)
    async def permission_error_handler(request, exc):
        error_msg = str(exc)
        logger.error(f"Permission error: {error_msg}")
        return JSONResponse({"error": f"Permission denied: {error_msg}"}, status_code=403)


    @app.exception_handler(Exception)
    async def general_exception_handler(request, exc):
        logger.exception(f"Unhandled exception: {exc}")
        return JSONResponse({"error": f"{type(exc).__name__}: {str(exc)}"}, status_code=500)


    @app.get('/robots.txt', response_class=PlainTextResponse, include_in_schema=False)
    def robots():
        return """User-agent: *\nDisallow: /"""


    @app.get("/api/version", response_model=dict,
             description="Get the current version of the server")
    async def version_endpoint():
        return {"version": APP_VERSION}


    @app.get("/api/viewers-config", include_in_schema=False)
    async def get_viewers_config():
        if not settings.viewers_config:
            raise HTTPException(status_code=404, detail="No viewers configuration")

        config_path = PathLib(settings.viewers_config)
        if not config_path.exists() or not config_path.is_file():
            logger.warning(f"Viewers config file not found: {settings.viewers_config}")
            raise HTTPException(status_code=404, detail="Viewers configuration file not found")

        return PlainTextResponse(
            content=config_path.read_text(encoding="utf-8"),
            media_type="text/yaml"
        )


    # Authentication routes
    @app.get("/api/auth/login", include_in_schema=settings.enable_okta_auth,
             description="Initiate OKTA OAuth login flow")
    async def login(request: Request, next: Optional[str] = Query(None)):
        """Redirect to OKTA for authentication"""
        if not settings.enable_okta_auth:
            raise HTTPException(status_code=404, detail="OKTA authentication not enabled")

        # Store the next URL in the session for use after OAuth callback
        if next and next.startswith("/"):
            request.session['next_url'] = next

        redirect_uri = str(settings.okta_redirect_uri)
        return await oauth.okta.authorize_redirect(request, redirect_uri)


    @app.get("/api/oauth_callback", include_in_schema=settings.enable_okta_auth,
             description="OKTA OAuth callback endpoint")
    # the hub url is legacy from jupyterhub. Kept here for backwards compatibility with existing okta config.
    @app.get("/hub/oauth_callback", include_in_schema=settings.enable_okta_auth,
             description="OKTA OAuth callback endpoint")
    async def auth_callback(request: Request, response: Response):
        """Handle OKTA OAuth callback"""
        if not settings.enable_okta_auth:
            raise HTTPException(status_code=404, detail="OKTA authentication not enabled")

        try:
            # Exchange authorization code for tokens
            token = await oauth.okta.authorize_access_token(request)

            # Extract user info from ID token
            id_token = token.get('id_token')
            user_info = token.get('userinfo')

            if not user_info:
                # Decode ID token if userinfo not provided
                user_info = auth.verify_id_token(id_token, settings)

            username = user_info.get('preferred_username') or user_info.get('email')
            email = user_info.get('email')

            if not username:
                raise HTTPException(status_code=400, detail="Unable to extract username from OKTA response")

            # Create session in database
            expires_at = datetime.now(UTC) + timedelta(hours=settings.session_expiry_hours)

            with db.get_db_session(settings.db_url) as session:
                user_session = db.create_session(
                    session=session,
                    username=username,
                    email=email,
                    expires_at=expires_at,
                    session_secret_key=settings.session_secret_key,
                    okta_access_token=token.get('access_token'),
                    okta_id_token=id_token
                )
                # Extract session_id while still in database session context
                session_id = user_session.session_id

            # Get the next URL from session (stored during initial login redirect)
            next_url = request.session.pop('next_url', '/browse')

            # Validate next_url to prevent open redirect vulnerabilities
            if not next_url.startswith('/'):
                next_url = '/browse'

            # Create redirect response
            redirect_response = RedirectResponse(url=next_url)

            # Set session cookie on the redirect response
            auth.create_session_cookie(redirect_response, session_id, settings, request)

            logger.info(f"User {username} authenticated successfully via OKTA")

            # Return the redirect with the cookie
            return redirect_response

        except Exception as e:
            logger.exception(f"Authentication callback failed: {e}")
            raise HTTPException(status_code=401, detail="Authentication failed")


    @app.get("/api/auth/logout", description="Logout and clear session")
    @app.post("/api/auth/logout", description="Logout and clear session")
    async def logout(request: Request):
        """Logout user and delete session"""
        session_id = request.cookies.get(settings.session_cookie_name)

        if session_id:
            with db.get_db_session(settings.db_url) as session:
                db.delete_session(session, session_id)
                logger.info(f"Session {session_id} deleted")

        # Create redirect response to home page
        redirect_response = RedirectResponse(url="/", status_code=303)

        # Delete cookie on the redirect response
        auth.delete_session_cookie(redirect_response, settings, request)

        return redirect_response


    @app.get("/api/auth/cli-login", include_in_schema=False,
             description="Auto-login endpoint for CLI users")
    async def cli_login(request: Request, session_id: str):
        """Auto-login for CLI users - sets session cookie and redirects to browse page"""

        # Only allow this endpoint when running in CLI mode
        if not settings.cli_mode:
            raise HTTPException(status_code=404, detail="Not found")

        # Verify session exists in database
        with db.get_db_session(settings.db_url) as session:
            user_session = db.get_session_by_id(session, session_id)

            if not user_session:
                raise HTTPException(status_code=401, detail="Invalid session")

            # Access username while still in session context
            username = user_session.username

        # Create redirect response to browse page
        redirect_response = RedirectResponse(url="/browse")

        # Set session cookie
        auth.create_session_cookie(redirect_response, session_id, settings, request)

        logger.info(f"User {username} auto-logged in via CLI")

        return redirect_response


    @app.get("/api/auth/status", description="Check authentication status")
    async def auth_status(request: Request):
        """Check if user is authenticated"""
        auth_method = "okta" if settings.enable_okta_auth else "simple"

        user_session = auth.get_session_from_cookie(request, settings)

        if user_session:
            return {
                "authenticated": True,
                "username": user_session.username,
                "email": user_session.email,
                "auth_method": auth_method
            }

        return {"authenticated": False, "auth_method": auth_method}


    @app.get("/api/auth/allowed-origins",
             description="List cross-origin app origins permitted to use the API")
    async def allowed_origins():
        """Return the configured cross-origin allowlist.

        Public (unauthenticated) so an integrating app's connect popup can
        confirm its own origin is permitted before initiating the flow. The
        list is not sensitive — it is the same boundary the server enforces on
        every authenticated request.
        """
        return {"origins": [str(o) for o in settings.api_allowed_origins]}


    @app.get("/api/file-share-paths", response_model=FileSharePathResponse,
             description="Get all file share paths from the database")
    async def get_file_share_paths(username: Optional[str] = Depends(get_optional_user)) -> List[FileSharePath]:
        with db.get_db_session(settings.db_url) as session:
            paths = db.get_file_share_paths(
                session, username=username if settings.cloud_storage.enabled else None)
            return FileSharePathResponse(paths=paths)


    @app.get("/api/external-buckets", response_model=ExternalBucketResponse,
             description="Get all external buckets from the database")
    async def get_external_buckets() -> ExternalBucketResponse:
        with db.get_db_session(settings.db_url) as session:
            buckets = [_convert_external_bucket(bucket) for bucket in db.get_external_buckets(session)]
            return ExternalBucketResponse(buckets=buckets)


    @app.get("/api/external-buckets/{fsp_name}", response_model=ExternalBucketResponse,
             description="Get the external buckets for a given FSP name; a user's cloud bucket is its own external bucket")
    async def get_external_buckets(fsp_name: str, username: Optional[str] = Depends(get_optional_user)) -> ExternalBucket:
        with db.get_db_session(settings.db_url) as session:
            buckets = [_convert_external_bucket(bucket) for bucket in db.get_external_buckets(session, fsp_name)]
        store = _store_for(username, fsp_name, enforce_endpoint=False) if username and not buckets else None
        if isinstance(store, S3Store):
            # A public bucket's data is already served at a direct URL, so there is
            # nothing to create: present the whole bucket as an external bucket.
            buckets = [ExternalBucket(full_path=store.public_url(''),
                                      external_url=store.public_url(''), fsp_name=fsp_name, relative_path='')]
        return ExternalBucketResponse(buckets=buckets)


    # --- Cloud storage ---

    def _require_cloud_storage() -> None:
        if not settings.cloud_storage.enabled:
            raise HTTPException(status_code=404, detail="Cloud storage is disabled")

    @app.get("/api/cloud-storage/config", response_model=CloudStorageConfigResponse,
             description="Whether users may add cloud buckets, and which endpoints they may use")
    async def get_cloud_storage_config() -> CloudStorageConfigResponse:
        allowed = settings.cloud_storage.allowed_endpoints
        return CloudStorageConfigResponse(enabled=settings.cloud_storage.enabled,
                                          endpoint_url_allowed=allowed != [],
                                          allowed_endpoints=allowed)

    @app.get("/api/cloud-storage/buckets", response_model=CloudBucketListResponse,
             description="List the current user's cloud buckets")
    async def list_cloud_buckets(username: str = Depends(get_current_user)) -> CloudBucketListResponse:
        _require_cloud_storage()
        with db.get_db_session(settings.db_url) as session:
            return CloudBucketListResponse(
                buckets=[db.cloud_bucket_to_fsp(row) for row in db.get_cloud_buckets(session, username)])

    @app.post("/api/cloud-storage/buckets", response_model=FileSharePath, status_code=201,
              description="Add a public bucket as a share for the current user")
    async def create_cloud_bucket(body: CloudBucketCreateRequest,
                                  username: str = Depends(get_current_user)) -> FileSharePath:
        _require_cloud_storage()
        if not BUCKET_NAME_RE.fullmatch(body.bucket):
            raise HTTPException(status_code=400, detail="Invalid bucket name")
        try:
            prefix = normalize_prefix(body.prefix)
            endpoint_url = None
            if body.endpoint_url:
                # Resolves DNS synchronously, so keep it off the event loop
                endpoint_url = await asyncio.to_thread(
                    validate_endpoint_url, body.endpoint_url, settings.cloud_storage.allowed_endpoints)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        label = (body.label or '').strip() or (body.bucket + ('/' + prefix if prefix else ''))
        name = slugify_path(label)
        if not name:
            raise HTTPException(status_code=400, detail="Display name must contain a letter or digit")
        with db.get_db_session(settings.db_url) as session:
            if db.get_file_share_path(session, name, username=username):
                raise HTTPException(status_code=409, detail=f"A share or bucket named '{name}' already exists")
        try:
            await S3Store(body.bucket, prefix, endpoint_url).probe()
        except S3Error as e:
            raise HTTPException(status_code=400, detail=e.message)
        with db.get_db_session(settings.db_url) as session:
            try:
                row = db.create_cloud_bucket(session, username, name, body.protocol, label,
                                             body.bucket, prefix, endpoint_url)
            except ValueError:  # added concurrently while the probe ran
                raise HTTPException(status_code=409, detail=f"A share or bucket named '{name}' already exists")
            return db.cloud_bucket_to_fsp(row)

    @app.delete("/api/cloud-storage/buckets/{name}", response_model=CloudBucketDeleteResponse,
                description="Remove one of the current user's buckets")
    async def delete_cloud_bucket(name: str, username: str = Depends(get_current_user)) -> CloudBucketDeleteResponse:
        _require_cloud_storage()
        with db.get_db_session(settings.db_url) as session:
            if not db.delete_cloud_bucket(session, username, name):
                raise HTTPException(status_code=404, detail="Bucket not found")
        return CloudBucketDeleteResponse(name=name)


    @app.get("/api/notifications", response_model=NotificationResponse,
             description="Get all active notifications")
    async def get_notifications() -> NotificationResponse:
        try:
            # Read notifications from YAML file in current working directory
            notifications_file = os.path.join(os.getcwd(), "notifications.yaml")

            with open(notifications_file, "r") as f:
                data = yaml.safe_load(f)

            notifications = []
            current_time = datetime.now(timezone.utc)

            for item in data.get("notifications", []):
                try:
                    # Parse datetime strings - handle Z suffix properly
                    created_at_str = str(item["created_at"])
                    if created_at_str.endswith("Z"):
                        created_at_str = created_at_str[:-1] + "+00:00"
                    created_at = datetime.fromisoformat(created_at_str)

                    expires_at = None
                    if item.get("expires_at") and item.get("expires_at") != "null":
                        expires_at_str = str(item["expires_at"])
                        if expires_at_str.endswith("Z"):
                            expires_at_str = expires_at_str[:-1] + "+00:00"
                        expires_at = datetime.fromisoformat(expires_at_str)

                    # Only include active notifications that haven't expired
                    is_active = item["active"]
                    is_not_expired = expires_at is None or expires_at > current_time

                    if is_active and is_not_expired:
                        notifications.append(Notification(
                            id=item["id"],
                            type=item["type"],
                            title=item["title"],
                            message=item["message"],
                            active=item["active"],
                            created_at=created_at,
                            expires_at=expires_at
                        ))
                except Exception as e:
                    logger.debug(f"Failed to parse notification {item.get('id', 'unknown')}: {e}")
                    continue

            return NotificationResponse(notifications=notifications)

        except FileNotFoundError:
            logger.trace("Notifications file not found")
            return NotificationResponse(notifications=[])
        except Exception as e:
            logger.exception(f"Error loading notifications: {e}")
            return NotificationResponse(notifications=[])


    @app.post("/api/ticket", response_model=Ticket,
              description="Create a new ticket and return the key")
    async def create_ticket(
        body: dict,
        username: str = Depends(get_current_user)
    ):
        fsp_name = body.get("fsp_name")
        path = body.get("path")
        project_key = body.get("project_key")
        issue_type = body.get("issue_type")
        summary = body.get("summary")
        description = body.get("description")
        try:
            # Create ticket in JIRA
            jira_ticket = create_jira_ticket(
                project_key=project_key,
                issue_type=issue_type,
                summary=summary,
                description=description
            )
            logger.info(f"Created JIRA ticket: {jira_ticket}")
            if not jira_ticket or 'key' not in jira_ticket:
                raise HTTPException(status_code=500, detail="Failed to create JIRA ticket")

            # Save reference to the ticket in the database
            with db.get_db_session(settings.db_url) as session:
                db_ticket = db.create_ticket(
                    session=session,
                    username=username,
                    fsp_name=fsp_name,
                    path=path,
                    ticket_key=jira_ticket['key']
                )
                if db_ticket is None:
                    raise HTTPException(status_code=500, detail="Failed to create ticket entry in database")

                # Get the full ticket details from JIRA
                ticket_details = get_jira_ticket_details(jira_ticket['key'])

                # Return DTO with details from both JIRA and database
                ticket = _convert_ticket(db_ticket)
                ticket.populate_details(ticket_details)
                return ticket

        except Exception as e:
            logger.exception(f"Error creating ticket: {e}")
            raise HTTPException(status_code=500, detail=str(e))


    @app.get("/api/ticket", response_model=TicketResponse,
             description="Retrieve tickets for a user")
    async def get_tickets(fsp_name: Optional[str] = Query(None, description="The name of the file share path that the ticket is associated with"),
                          path: Optional[str] = Query(None, description="The path that the ticket is associated with"),
                          username: str = Depends(get_current_user)):

        with db.get_db_session(settings.db_url) as session:

            db_tickets = db.get_tickets(session, username, fsp_name, path)
            if not db_tickets:
                raise HTTPException(status_code=404, detail="No tickets found for this user")

            tickets = []
            for db_ticket in db_tickets:
                ticket = _convert_ticket(db_ticket)
                tickets.append(ticket)
                try:
                    ticket_details = get_jira_ticket_details(db_ticket.ticket_key)
                    ticket.populate_details(ticket_details)
                except Exception as e:
                    logger.warning(f"Could not retrieve details for ticket {db_ticket.ticket_key}: {e}")
                    ticket.description = f"Ticket {db_ticket.ticket_key} is no longer available in JIRA"
                    ticket.status = "Deleted"

            return TicketResponse(tickets=tickets)


    @app.delete("/api/ticket/{ticket_key}",
                description="Delete a ticket by its key")
    async def delete_ticket(ticket_key: str):
        try:
            delete_jira_ticket(ticket_key)
            with db.get_db_session(settings.db_url) as session:
                db.delete_ticket(session, ticket_key)
            return {"message": f"Ticket {ticket_key} deleted"}
        except Exception as e:
            if str(e) == "Issue Does Not Exist":
                raise HTTPException(status_code=404, detail=str(e))
            else:
                logger.exception(f"Error deleting ticket: {e}")
                raise HTTPException(status_code=500, detail=str(e))


    @app.get("/api/preference", response_model=Dict[str, Dict],
             description="Get all preferences for a user")
    async def get_preferences(username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            return db.get_all_user_preferences(session, username)


    @app.get("/api/preference/{key}", response_model=Optional[Dict],
             description="Get a specific preference for a user")
    async def get_preference(key: str, username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            pref = db.get_user_preference(session, username, key)
            if pref is None:
                raise HTTPException(status_code=404, detail="Preference not found")
            return pref


    @app.put("/api/preference/{key}",
             description="Set a preference for a user")
    async def set_preference(key: str, value: Dict, username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            db.set_user_preference(session, username, key, value)
            return {"message": f"Preference {key} set for user {username}"}


    @app.delete("/api/preference/{key}",
                description="Delete a preference for a user")
    async def delete_preference(key: str, username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            deleted = db.delete_user_preference(session, username, key)
            if not deleted:
                raise HTTPException(status_code=404, detail="Preference not found")
            return {"message": f"Preference {key} deleted for user {username}"}


    @app.post("/api/neuroglancer/nglinks", response_model=NeuroglancerShortenResponse,
              description="Store a Neuroglancer state and return a shortened link")
    async def shorten_neuroglancer_state(request: Request,
                                         payload: NeuroglancerShortenRequest,
                                         username: str = Depends(get_current_user)):
        short_name = payload.short_name.strip() if payload.short_name else None
        if short_name:
            _validate_short_name(short_name)
        title = payload.title.strip() if payload.title else None

        if payload.url and payload.state:
            raise HTTPException(status_code=400, detail="Provide either url or state, not both")

        if payload.url:
            url_base, state = _parse_neuroglancer_url(payload.url.strip())
        elif payload.state:
            if not payload.url_base:
                raise HTTPException(status_code=400, detail="url_base is required when providing state directly")
            if not isinstance(payload.state, dict):
                raise HTTPException(status_code=400, detail="state must be a JSON object")
            url_base = payload.url_base.strip()
            if not url_base.startswith(("http://", "https://")):
                raise HTTPException(status_code=400, detail="url_base must start with http or https")
            state = payload.state
        else:
            raise HTTPException(status_code=400, detail="Either url or state must be provided")

        # Add title to state if provided
        if title:
            state = {**state, "title": title}

        with db.get_db_session(settings.db_url) as session:
            try:
                entry = db.create_neuroglancer_state(
                    session,
                    username,
                    url_base,
                    state,
                    short_name=short_name
                )
                created_short_key = entry.short_key
                created_short_name = entry.short_name
            except ValueError as exc:
                raise HTTPException(status_code=409, detail=str(exc))

        # Generate URL based on whether short_name is provided
        if created_short_name:
            state_url = str(request.url_for("get_neuroglancer_state", short_key=created_short_key, short_name=created_short_name))
        else:
            state_url = str(request.url_for("get_neuroglancer_state_simple", short_key=created_short_key))
        neuroglancer_url = f"{url_base}#!{state_url}"
        return NeuroglancerShortenResponse(
            short_key=created_short_key,
            short_name=created_short_name,
            title=title,
            state_url=state_url,
            neuroglancer_url=neuroglancer_url
        )


    @app.put("/api/neuroglancer/nglinks/{short_key}", response_model=NeuroglancerShortenResponse,
             description="Update a stored Neuroglancer state")
    async def update_neuroglancer_short_link(request: Request,
                                             short_key: str,
                                             payload: NeuroglancerUpdateRequest,
                                             username: str = Depends(get_current_user)):
        title = payload.title.strip() if payload.title else None
        url_base, state = _parse_neuroglancer_url(payload.url.strip())

        # Add title to state if provided
        if title:
            state = {**state, "title": title}

        with db.get_db_session(settings.db_url) as session:
            entry = db.update_neuroglancer_state(
                session,
                username,
                short_key,
                url_base,
                state
            )
            if not entry:
                raise HTTPException(status_code=404, detail="Neuroglancer state not found")
            # Extract values before session closes
            updated_short_key = entry.short_key
            updated_short_name = entry.short_name

        # Generate URL based on whether short_name is present
        if updated_short_name:
            state_url = str(request.url_for("get_neuroglancer_state", short_key=updated_short_key, short_name=updated_short_name))
        else:
            state_url = str(request.url_for("get_neuroglancer_state_simple", short_key=updated_short_key))
        neuroglancer_url = f"{url_base}#!{state_url}"
        return NeuroglancerShortenResponse(
            short_key=updated_short_key,
            short_name=updated_short_name,
            title=title,
            state_url=state_url,
            neuroglancer_url=neuroglancer_url
        )


    @app.delete("/api/neuroglancer/nglinks/{short_key}",
                description="Delete a stored Neuroglancer state")
    async def delete_neuroglancer_short_link(short_key: str = Path(..., description="The short key of the Neuroglancer state"),
                                             username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            deleted = db.delete_neuroglancer_state(session, username, short_key)
            if deleted == 0:
                raise HTTPException(status_code=404, detail="Neuroglancer link not found")
            return {"message": f"Neuroglancer link {short_key} deleted"}


    @app.post("/api/proxied-path", response_model=ProxiedPathCreateResponse,
              description="Create a new proxied path")
    async def create_proxied_path(request: Request,
                                  fsp_name: str = Query(..., description="The name of the file share path that this proxied path is associated with"),
                                  path: str = Query(..., description="The path relative to the file share path mount point"),
                                  url_prefix: Optional[str] = Query(None, description="The URL path prefix after the sharing key. Defaults to basename of path."),
                                  username: str = Depends(get_current_user)):

        # Normalize the FSP-relative path: the file browser surfaces the FSP
        # root as "." (Filestore returns that as rel_path), but using "." in a
        # share URL gets collapsed by URL normalization at the recipient,
        # producing path mismatch / NoSuchBucket errors when the link is opened.
        path = _normalize_proxied_path(path)

        if url_prefix is None:
            # basename("") is "", which would fail validation, so fall back to
            # the FSP name for FSP-root links.
            default_prefix = os.path.basename(path) or fsp_name
            url_prefix = quote(default_prefix, safe='/')
        elif not _VALID_URL_PREFIX_RE.match(url_prefix):
            url_prefix = quote(url_prefix, safe='/')
        _validate_url_prefix(url_prefix)
        sharing_name = url_prefix
        logger.info(f"Creating proxied path for {username} with sharing name {sharing_name} and fsp_name {fsp_name} and path {path} (url_prefix={url_prefix})")
        # A public bucket is its own data link (see /api/external-buckets/{fsp_name})
        _writable_store(username, fsp_name)
        # Validate the user can access the path via worker
        validation = await _worker_exec(username, "validate_proxied_path", fsp_name=fsp_name,
                                        path=zarrproxy.link_target(path))
        if "error" in validation:
            raise HTTPException(status_code=400, detail=validation["error"])

        with db.get_db_session(settings.db_url) as session:
            if db.get_proxied_paths(session, username, fsp_name, path):
                raise HTTPException(status_code=409, detail="A data link already exists for this path")
            try:
                new_path = db.create_proxied_path(session, username, sharing_name, fsp_name, path, url_prefix=url_prefix)
            except ValueError as e:
                logger.error(f"Error creating proxied path: {e}")
                raise HTTPException(status_code=400, detail=str(e))
            # A new link to a dataset repairs the caller's own broken Views on it.
            views = db.get_relinkable_views(session, username, new_path.fsp_name, new_path.path)
            relinked = db.relink_broken_layers(session, views, new_path)
            return ProxiedPathCreateResponse(
                **_convert_proxied_path(new_path, _proxy_url(settings, request)).model_dump(),
                relinked_views=[ViewSummary(short_key=v.short_key, name=v.name) for v in relinked],
            )


    @app.get("/api/proxied-path", response_model=ProxiedPathResponse,
             description="Query proxied paths for a user")
    async def get_proxied_paths(request: Request,
                                fsp_name: str = Query(None, description="The name of the file share path that this proxied path is associated with"),
                                path: str = Query(None, description="The path being proxied"),
                                username: str = Depends(get_current_user)):

        # The file browser surfaces the FSP root as ".", but we normalize "."
        # to "" on write — apply the same normalization on lookup so the
        # sidebar's "is there a link for the current folder?" query matches
        # the stored row.
        if path is not None:
            path = _normalize_proxied_path(path)

        with db.get_db_session(settings.db_url) as session:
            db_proxied_paths = db.get_proxied_paths(session, username, fsp_name, path)
            proxy_url = _proxy_url(settings, request)
            proxied_paths = [_convert_proxied_path(db_path, proxy_url) for db_path in db_proxied_paths]
            return ProxiedPathResponse(paths=proxied_paths)


    @app.get("/api/proxied-path/{sharing_key}", response_model=ProxiedPath,
             description="Retrieve a proxied path by sharing key")
    async def get_proxied_path(request: Request,
                               sharing_key: str = Path(..., description="The sharing key of the proxied path"),
                               username: str = Depends(get_current_user)):

        with db.get_db_session(settings.db_url) as session:
            path = db.get_proxied_path_by_sharing_key(session, sharing_key)
            if not path:
                raise HTTPException(status_code=404, detail="Proxied path not found for sharing key {sharing_key}")
            if path.username != username:
                raise HTTPException(status_code=404, detail="Proxied path not found for username {username} and sharing key {sharing_key}")
            return _convert_proxied_path(path, _proxy_url(settings, request))


    @app.get("/api/proxied-path/{sharing_key}/views", response_model=ViewResponse,
             description="List Neuroglancer Views that depend on this Data Link")
    async def get_views_for_proxied_path(sharing_key: str = Path(..., description="The sharing key of the proxied path"),
                                         username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            pp = db.get_proxied_path_by_sharing_key(session, sharing_key)
            if not pp or pp.username != username:
                raise HTTPException(status_code=404, detail="Proxied path not found")
            views = db.get_views_for_data_link(session, pp.id, owner=username)
            return ViewResponse(views=[View.model_validate(v) for v in views])


    @app.put("/api/proxied-path/{sharing_key}", description="Update a proxied path by sharing key")
    async def update_proxied_path(request: Request,
                                  sharing_key: str = Path(..., description="The sharing key of the proxied path"),
                                  fsp_name: Optional[str] = Query(default=None, description="The name of the file share path that this proxied path is associated with"),
                                  path: Optional[str] = Query(default=None, description="The path relative to the file share path mount point"),
                                  sharing_name: Optional[str] = Query(default=None, description="The sharing path of the proxied path"),
                                  username: str = Depends(get_current_user)):
        if path is not None:
            path = _normalize_proxied_path(path)
        if fsp_name is not None:
            _writable_store(username, fsp_name)
        # If path or fsp_name is changing, validate access via worker
        if path is not None or fsp_name is not None:
            with db.get_db_session(settings.db_url) as session:
                existing = db.get_proxied_path_by_sharing_key(session, sharing_key)
                if existing:
                    validate_fsp = fsp_name or existing.fsp_name
                    validate_path = path or existing.path
                    conflicts = db.get_proxied_paths(session, username, validate_fsp, validate_path)
                    if any(p.sharing_key != sharing_key for p in conflicts):
                        raise HTTPException(status_code=409, detail="A data link already exists for this path")
            if existing:
                validation = await _worker_exec(username, "validate_proxied_path", fsp_name=validate_fsp,
                                                path=zarrproxy.link_target(validate_path))
                if "error" in validation:
                    raise HTTPException(status_code=400, detail=validation["error"])

        with db.get_db_session(settings.db_url) as session:
            try:
                updated = db.update_proxied_path(session, username, sharing_key, new_path=path, new_sharing_name=sharing_name, new_fsp_name=fsp_name)
                return _convert_proxied_path(updated, _proxy_url(settings, request))
            except ValueError as e:
                logger.error(f"Error updating proxied path: {e}")
                raise HTTPException(status_code=400, detail=str(e))


    @app.delete("/api/proxied-path/{sharing_key}", description="Delete a proxied path by sharing key")
    async def delete_proxied_path(sharing_key: str = Path(..., description="The sharing key of the proxied path"),
                                  confirm: bool = Query(False, description="Confirm deletion even though it breaks the caller's own Views"),
                                  username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            pp = db.get_proxied_path_by_sharing_key(session, sharing_key)
            if not pp or pp.username != username:
                raise HTTPException(status_code=404, detail="Proxied path not found")
            # Disclose only the caller's OWN dependent Views (never leak others').
            own_dependents = db.get_views_for_data_link(session, pp.id, owner=username)
            if own_dependents and not confirm:
                # ponytail: JSONResponse (not HTTPException) so the structured detail
                # survives the app-wide handler at server.py:~614 that stringifies dict details.
                return JSONResponse(status_code=409, content={"detail": {
                    "message": "This data link backs Neuroglancer Views you own; they will be marked broken.",
                    "dependent_views": [{"short_key": v.short_key, "name": v.name} for v in own_dependents],
                }})
            # Mark ALL layers on this link broken (any owner) for referential integrity,
            # so other users' Views degrade gracefully without disclosing them here.
            db.mark_view_layers_broken(session, pp.id)
            db.delete_proxied_path(session, username, sharing_key)
            return {"message": f"Proxied path {sharing_key} deleted for user {username}"}


    @app.get("/ng/{short_key}", name="get_neuroglancer_state_simple", include_in_schema=False)
    async def get_neuroglancer_state_simple(short_key: str = Path(..., description="Short key for a stored Neuroglancer state")):
        with db.get_db_session(settings.db_url) as session:
            entry = db.get_neuroglancer_state(session, short_key)
            if not entry:
                raise HTTPException(status_code=404, detail="Neuroglancer state not found")
            # If this entry has a short_name, require it in the URL
            if entry.short_name:
                raise HTTPException(status_code=404, detail="Neuroglancer state not found")
            return JSONResponse(content=entry.state, headers={"Cache-Control": "no-store"})

    @app.get("/ng/{short_key}/{short_name}", name="get_neuroglancer_state", include_in_schema=False)
    async def get_neuroglancer_state(short_key: str = Path(..., description="Short key for a stored Neuroglancer state"),
                                     short_name: str = Path(..., description="Short name for a stored Neuroglancer state")):
        with db.get_db_session(settings.db_url) as session:
            entry = db.get_neuroglancer_state(session, short_key)
            if not entry:
                raise HTTPException(status_code=404, detail="Neuroglancer state not found")
            # Validate short_name matches
            if entry.short_name != short_name:
                raise HTTPException(status_code=404, detail="Neuroglancer state not found")
            return JSONResponse(content=entry.state, headers={"Cache-Control": "no-store"})


    # ponytail: sharing_mode is not enforced here — every View is readable by its
    # read_key (bearer token). A future PR adds "public" (unauthenticated/listed)
    # vs owner-only semantics; until then sharing_mode is a stored label only.
    @app.get("/ngview/{key}", name="get_view_state", include_in_schema=False)
    async def get_view_state(key: str = Path(..., description="A View's read key or a View snapshot key")):
        with db.get_db_session(settings.db_url) as session:
            view = db.get_view_by_read_key(session, key)
            if view:
                # Title is the View's name (single source of truth); inject it so the
                # embedded viewer titles from the current name and survives renames.
                state = {**view.ng_state, "title": view.name}
            else:
                snapshot = db.get_view_snapshot_by_key(session, key)
                if not snapshot:
                    raise HTTPException(status_code=404, detail="View not found")
                state = {**snapshot.ng_state, "title": f"{snapshot.view.name} \u2013 {snapshot.name}"}
            return JSONResponse(content=state, headers={"Cache-Control": "no-store"})


    @app.get("/api/neuroglancer/nglinks", response_model=NeuroglancerShortLinkResponse,
             description="List stored Neuroglancer short links for the current user")
    async def get_neuroglancer_short_links(request: Request,
                                           username: str = Depends(get_current_user)):
        links = []
        with db.get_db_session(settings.db_url) as session:
            entries = db.get_neuroglancer_states(session, username)
            for entry in entries:
                # Generate URL based on whether short_name is provided
                if entry.short_name:
                    state_url = str(request.url_for("get_neuroglancer_state", short_key=entry.short_key, short_name=entry.short_name))
                else:
                    state_url = str(request.url_for("get_neuroglancer_state_simple", short_key=entry.short_key))
                neuroglancer_url = f"{entry.url_base}#!{state_url}"
                # Read title from the stored state
                title = entry.state.get("title") if isinstance(entry.state, dict) else None
                links.append(NeuroglancerShortLink(
                    short_key=entry.short_key,
                    short_name=entry.short_name,
                    title=title,
                    created_at=entry.created_at,
                    updated_at=entry.updated_at,
                    state_url=state_url,
                    neuroglancer_url=neuroglancer_url,
                    state=entry.state,
                    url_base=entry.url_base
                ))

        return NeuroglancerShortLinkResponse(links=links)


    async def _list_objects(link: dict, bucket_name: str, virtual_prefix: str,
                            continuation_token, delimiter, encoding_type,
                            fetch_owner, max_keys, prefix, start_after) -> Response:
        """Run an S3 ListObjectsV2 against one shared link."""
        result = await _worker_exec(link["username"], "s3_list_objects",
                                    mount_path=link["mount_path"],
                                    target_name=bucket_name,
                                    virtual_prefix=virtual_prefix,
                                    continuation_token=continuation_token,
                                    delimiter=delimiter,
                                    encoding_type=encoding_type,
                                    fetch_owner=fetch_owner,
                                    max_keys=max_keys,
                                    prefix=prefix,
                                    start_after=start_after)
        return Response(content=result["body"], media_type=result.get("media_type", "application/xml"),
                        status_code=result.get("status_code", 200))


    @app.get("/files/")
    async def bucket_dispatcher(list_type: Optional[int] = Query(None, alias="list-type"),
                                continuation_token: Optional[str] = Query(None, alias="continuation-token"),
                                delimiter: Optional[str] = Query(None, alias="delimiter"),
                                encoding_type: Optional[str] = Query(None, alias="encoding-type"),
                                fetch_owner: Optional[bool] = Query(None, alias="fetch-owner"),
                                max_keys: Optional[int] = Query(1000, alias="max-keys"),
                                prefix: Optional[str] = Query(None, alias="prefix"),
                                start_after: Optional[str] = Query(None, alias="start-after")):
        """S3 bucket root for data links.

        The whole /files space is one S3 bucket, so a key looks like
        `{sharing_key}/{link name}/{path}`, and a client that wants to browse a
        link asks the bucket root for everything under that prefix. That is how
        Neuroglancer lists a directory: it takes the first path segment of the
        share URL as the bucket and the rest as the prefix.

        Sharing keys are secret, so this never enumerates them. Without a
        prefix that names one exactly, the answer is an empty listing --
        identical for a missing, partial or unknown key, so the endpoint can't
        be probed for valid keys. Empty rather than an error is deliberate:
        Neuroglancer remembers per-server whether S3 listing works at all, and
        an error here would turn off browsing for the valid links too.
        """
        if not list_type:
            return get_error_response(404, "NoSuchKey", "The bucket root is not an object", "")
        if list_type != 2:
            return get_error_response(400, "InvalidArgument", f"Invalid list type {list_type}", "")

        prefix = prefix or ''
        sharing_key = prefix.split('/', 1)[0]
        link = _resolve_sharing_key(sharing_key, prefix) if sharing_key else None
        if not isinstance(link, dict):
            xml = get_list_xml([], [], Name=FILES_BUCKET_NAME, Prefix=prefix, Delimiter=delimiter,
                               MaxKeys=max_keys, EncodingType=encoding_type, KeyCount=0,
                               IsTruncated='false', ContinuationToken=continuation_token,
                               StartAfter=start_after)
            return Response(content=xml, media_type="application/xml")

        return await _list_objects(link, FILES_BUCKET_NAME,
                                   _link_virtual_prefix(link, prefix, f"{sharing_key}/"),
                                   continuation_token, delimiter, encoding_type,
                                   fetch_owner, max_keys, prefix, start_after)

    @app.post("/api/neuroglancer/views", response_model=View,
              description="Create a Neuroglancer View from a client-built state and layer list")
    async def create_view_endpoint(payload: ViewCreateRequest,
                                   username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            layers = []
            roots = db.bucket_url_roots(session, username)
            ng_layers = payload.ng_state.get('layers')
            ng_layers = ng_layers if isinstance(ng_layers, list) else []
            for layer in payload.layers:
                data_link_id = None
                fsp_name = None
                path = None
                sharing_key = None
                url_prefix = None
                # A bucket dataset has no Data Link: its layer's source URL names it.
                ng_layer = ng_layers[layer.layer_index] if layer.layer_index < len(ng_layers) else None
                bucket = bucket_source(ng_layer, roots) if isinstance(ng_layer, dict) else None
                if not layer.sharing_key and bucket:
                    fsp_name, path = bucket
                if layer.sharing_key:
                    pp = db.get_proxied_path_by_sharing_key(session, layer.sharing_key)
                    if not pp:
                        raise HTTPException(status_code=400,
                                            detail=f"Unknown data link sharing key: {layer.sharing_key}")
                    data_link_id = pp.id
                    fsp_name = pp.fsp_name
                    path = pp.path
                    sharing_key = pp.sharing_key
                    url_prefix = pp.url_prefix
                layers.append({
                    "data_link_id": data_link_id,
                    "layer_index": layer.layer_index,
                    "channel": layer.channel,
                    "opts": layer.opts,
                    "fsp_name": fsp_name,
                    "path": path,
                    "sharing_key": sharing_key,
                    "url_prefix": url_prefix,
                })
            view = db.create_view(session, username, payload.name, payload.ng_state,
                                  layers, payload.sharing_mode,
                                  snapshot_name=payload.snapshot_name)
            return View.model_validate(view)

    @app.get("/api/neuroglancer/views", response_model=ViewResponse,
             description="List the current user's Neuroglancer Views")
    async def list_views_endpoint(username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            views = db.get_views(session, username)
            return ViewResponse(views=[View.model_validate(v) for v in views])

    @app.get("/api/neuroglancer/views/for-dataset", response_model=ViewResponse,
             description="The caller's Views with a working layer on this dataset")
    async def views_for_dataset_endpoint(fsp_name: str = Query(..., description="File share path name"),
                                         path: str = Query(..., description="Path relative to the file share path"),
                                         username: str = Depends(get_current_user)):
        path = _normalize_proxied_path(path)
        with db.get_db_session(settings.db_url) as session:
            views = db.get_views_for_dataset(session, username, fsp_name, path)
            return ViewResponse(views=[View.model_validate(v) for v in views])

    @app.get("/api/neuroglancer/views/relinkable", response_model=ViewSummaryResponse,
             description="The caller's broken Views that a Data Link to this dataset would repair")
    async def relinkable_views_endpoint(fsp_name: str = Query(..., description="File share path name"),
                                        path: str = Query(..., description="Path relative to the file share path"),
                                        username: str = Depends(get_current_user)):
        path = _normalize_proxied_path(path)
        with db.get_db_session(settings.db_url) as session:
            views = db.get_relinkable_views(session, username, fsp_name, path)
            return ViewSummaryResponse(views=[ViewSummary(short_key=v.short_key, name=v.name) for v in views])

    @app.post("/api/neuroglancer/views/relink", response_model=ViewSummaryResponse,
              description="Relink the caller's broken Views onto one of the caller's Data Links")
    async def relink_views_endpoint(payload: RelinkRequest,
                                    username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            pp = db.get_proxied_path_by_sharing_key(session, payload.sharing_key)
            if not pp or pp.username != username:
                raise HTTPException(status_code=404, detail="Data link not found")
            views = [v for v in db.get_relinkable_views(session, username, pp.fsp_name, pp.path)
                     if _can_edit_view(v, username)]
            changed = db.relink_broken_layers(session, views, pp)
            return ViewSummaryResponse(views=[ViewSummary(short_key=v.short_key, name=v.name) for v in changed])

    @app.get("/api/neuroglancer/views/{short_key}", response_model=View,
             description="Get one of the current user's Neuroglancer Views")
    async def get_view_endpoint(short_key: str = Path(..., description="The View's short key"),
                                username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            view = db.get_view_by_short_key(session, short_key)
            if not view or view.owner != username:
                raise HTTPException(status_code=404, detail="View not found")
            return View.model_validate(view)

    @app.put("/api/neuroglancer/views/{short_key}", response_model=View,
             description="Update (rename / restate) one of the current user's Views")
    async def update_view_endpoint(request: Request,
                                   payload: ViewUpdateRequest,
                                   short_key: str = Path(..., description="The View's short key"),
                                   username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            view = db.get_view_by_short_key(session, short_key)
            if not view or not _can_edit_view(view, username):
                raise HTTPException(status_code=404, detail="View not found")
            if payload.ng_state is not None and not isinstance(payload.ng_state.get('layers', []), list):
                raise HTTPException(status_code=400, detail="ng_state.layers must be a list")
            unsupported = []
            for key in payload.unsupported_sharing_keys or []:
                pp = db.get_proxied_path_by_sharing_key(session, key)
                if not pp:
                    raise HTTPException(status_code=400, detail=f"Unknown data link sharing key: {key}")
                unsupported.append(pp)
            try:
                view = db.update_view(session, view, name=payload.name,
                                      ng_state=payload.ng_state, proxy_url=_proxy_url(settings, request),
                                      unsupported=unsupported,
                                      removed_unsupported=payload.removed_unsupported_sharing_keys,
                                      expected_state_version=payload.state_version)
            except db.StaleViewError:
                raise HTTPException(status_code=409, detail="View changed elsewhere")
            return View.model_validate(view)

    def _editable_view_and_snapshot(session, short_key, username, snapshot_key=None):
        view = db.get_view_by_short_key(session, short_key)
        if not view or not _can_edit_view(view, username):
            raise HTTPException(status_code=404, detail="View not found")
        if snapshot_key is None:
            return view, None
        snapshot = db.get_view_snapshot(session, view, snapshot_key)
        if not snapshot:
            raise HTTPException(status_code=404, detail="Snapshot not found")
        return view, snapshot

    @app.post("/api/neuroglancer/views/{short_key}/snapshots", response_model=ViewSnapshot,
              description="Save a snapshot of one of the current user's Views")
    async def create_view_snapshot_endpoint(request: Request,
                                            payload: ViewSnapshotCreateRequest,
                                            short_key: str = Path(..., description="The View's short key"),
                                            username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            view, _ = _editable_view_and_snapshot(session, short_key, username)
            if payload.ng_state is None:
                snapshot = db.create_view_snapshot(session, view, name=payload.name)
            else:
                if not payload.source_key:
                    raise HTTPException(status_code=400, detail="source_key is required with ng_state")
                source = db.get_view_snapshot(session, view, payload.source_key)
                if not source:
                    raise HTTPException(status_code=404, detail="Snapshot not found")
                snapshot = db.branch_view_snapshot(session, view, source, payload.ng_state, name=payload.name,
                                                   proxy_url=_proxy_url(settings, request))
            return ViewSnapshot.model_validate(snapshot)

    @app.put("/api/neuroglancer/views/{short_key}/snapshots/{key}", response_model=ViewSnapshot,
             description="Rename a View snapshot")
    async def rename_view_snapshot_endpoint(payload: ViewSnapshotRenameRequest,
                                            short_key: str = Path(..., description="The View's short key"),
                                            key: str = Path(..., description="The snapshot key"),
                                            username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            _, snapshot = _editable_view_and_snapshot(session, short_key, username, key)
            return ViewSnapshot.model_validate(db.rename_view_snapshot(session, snapshot, payload.name))

    @app.delete("/api/neuroglancer/views/{short_key}/snapshots/{key}", status_code=204,
                description="Delete a View snapshot")
    async def delete_view_snapshot_endpoint(short_key: str = Path(..., description="The View's short key"),
                                            key: str = Path(..., description="The snapshot key"),
                                            username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            _, snapshot = _editable_view_and_snapshot(session, short_key, username, key)
            db.delete_view_snapshot(session, snapshot)

    @app.post("/api/neuroglancer/views/{short_key}/snapshots/{key}/restore", response_model=View,
              description="Replace a View's live state with a snapshot's")
    async def restore_view_snapshot_endpoint(short_key: str = Path(..., description="The View's short key"),
                                             key: str = Path(..., description="The snapshot key"),
                                             username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            view, snapshot = _editable_view_and_snapshot(session, short_key, username, key)
            return View.model_validate(db.restore_view_snapshot(session, view, snapshot))

    @app.post("/api/neuroglancer/views/{short_key}/remove-sources", response_model=View,
              description="Remove datasets (all their layers) from one of the current user's Views")
    async def remove_view_sources_endpoint(payload: RemoveViewSourcesRequest,
                                           short_key: str = Path(..., description="The View's short key"),
                                           username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            view = db.get_view_by_short_key(session, short_key)
            if not view or not _can_edit_view(view, username):
                raise HTTPException(status_code=404, detail="View not found")
            if not db.remove_view_sources(session, view, [(s.fsp_name, s.path) for s in payload.sources]):
                raise HTTPException(status_code=404, detail="Source not found in View")
            return View.model_validate(view)

    @app.delete("/api/neuroglancer/views/{short_key}",
                description="Delete one of the current user's Views")
    async def delete_view_endpoint(short_key: str = Path(..., description="The View's short key"),
                                   username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            deleted = db.delete_view(session, username, short_key)
            if deleted == 0:
                raise HTTPException(status_code=404, detail="View not found")
            return {"message": f"View {short_key} deleted"}


    @app.get("/files/{sharing_key}/{path:path}")
    async def target_dispatcher(request: Request,
                                sharing_key: str,
                                path: str = '',
                                list_type: Optional[int] = Query(None, alias="list-type"),
                                continuation_token: Optional[str] = Query(None, alias="continuation-token"),
                                delimiter: Optional[str] = Query(None, alias="delimiter"),
                                encoding_type: Optional[str] = Query(None, alias="encoding-type"),
                                fetch_owner: Optional[bool] = Query(None, alias="fetch-owner"),
                                max_keys: Optional[int] = Query(1000, alias="max-keys"),
                                prefix: Optional[str] = Query(None, alias="prefix"),
                                start_after: Optional[str] = Query(None, alias="start-after")):

        if 'acl' in request.query_params:
            return get_read_access_acl()

        if list_type:
            # Reached when the sharing key is the bucket, i.e. a client pointed
            # at /files as its endpoint. A bucket has no path of its own, so
            # what was captured is ignored and the listing is driven by the
            # prefix. Keys still carry the link name, so they resolve as URLs
            # under the share URL.
            link = _resolve_sharing_key(sharing_key, path)
            if isinstance(link, Response):
                return link
            if list_type != 2:
                return get_error_response(400, "InvalidArgument", f"Invalid list type {list_type}", path)
            return await _list_objects(link, sharing_key,
                                       _link_virtual_prefix(link, prefix or ''),
                                       continuation_token, delimiter, encoding_type,
                                       fetch_owner, max_keys, prefix, start_after)
        else:
            info, subpath = _resolve_proxy_info(sharing_key, path)
            if isinstance(info, Response):
                return info

            split = _link_virtual_split(info, subpath)
            if split:
                proxied = await _zarr_proxy(request, info["username"], info["fsp_name"], split[:2],
                                            within=split[2])
                if proxied is not None:
                    return proxied

            range_header = request.headers.get("range")

            result = await _worker_exec(
                info["username"], "s3_open_object",
                mount_path=info["mount_path"],
                target_name=info["target_name"],
                path=subpath,
                range_header=range_header)

            file_handle = result.pop("_file_handle", None)
            if result.get("type") == "handle" and file_handle is not None:
                # Worker opened the file and passed the fd via SCM_RIGHTS
                from x2s3.client_file import FileObjectHandle, file_iterator
                handle = FileObjectHandle(
                    target_name=result["target_name"],
                    key=result["key"],
                    status_code=result["status_code"],
                    headers=result["headers"],
                    media_type=result.get("media_type"),
                    content_length=result["content_length"],
                    file_handle=file_handle,
                    start=result["start"],
                    end=result["end"],
                )
                return StreamingResponse(
                    file_iterator(handle, 256 * 1024),
                    status_code=handle.status_code,
                    headers=handle.headers,
                    media_type=handle.media_type,
                )
            else:
                # Error response
                return Response(
                    content=result.get("body", ""),
                    status_code=result.get("status_code", 500),
                    headers=result.get("headers", {}),
                )


    @app.head("/files/{sharing_key}/{path:path}")
    async def head_object(request: Request, sharing_key: str, path: str = ''):
        try:
            info, subpath = _resolve_proxy_info(sharing_key, path)
            if isinstance(info, Response):
                return info
            split = _link_virtual_split(info, subpath)
            if split:
                proxied = await _zarr_proxy(request, info["username"], info["fsp_name"], split[:2],
                                            within=split[2])
                if proxied is not None:
                    return proxied
            result = await _worker_exec(info["username"], "s3_head_object",
                                        mount_path=info["mount_path"],
                                        target_name=info["target_name"],
                                        path=subpath)
            return Response(headers=result.get("headers", {}), status_code=result.get("status_code", 200))
        except Exception:
            logger.opt(exception=sys.exc_info()).info("Error requesting head")
            return get_error_response(500, "InternalError", "Error requesting HEAD", path)

    # Profile endpoint
    @app.get("/api/profile", description="Get the current user's profile")
    async def get_profile(username: str = Depends(get_current_user)):
        """Get the current user's profile"""
        result = await _worker_exec(username, "get_profile")
        return result

    # SSH Key Management endpoints
    @app.get("/api/ssh-keys", response_model=sshkeys.SSHKeyListResponse,
             description="List Fileglancer-managed SSH keys")
    async def list_ssh_keys(username: str = Depends(get_current_user)):
        """List SSH keys with 'fileglancer' in the comment from authorized_keys"""
        result = await _worker_exec(username, "list_ssh_keys")
        if "error" in result:
            raise HTTPException(status_code=result.get("status_code", 500), detail=result["error"])
        return sshkeys.SSHKeyListResponse(keys=[sshkeys.SSHKeyInfo(**k) for k in result["keys"]])

    @app.post("/api/ssh-keys/generate-temp",
              description="Generate a temporary SSH key and return private key for one-time copy")
    async def generate_temp_ssh_key(
        request: sshkeys.GenerateKeyRequest = Body(default=sshkeys.GenerateKeyRequest()),
        username: str = Depends(get_current_user)
    ):
        """Generate a temporary SSH key, add to authorized_keys, return private key.

        The private key is streamed securely and the temporary files are deleted
        after the response is sent. Key info is included in response headers:
        - X-SSH-Key-Fingerprint
        - X-SSH-Key-Comment
        """
        result = await _worker_exec(username, "generate_ssh_key", passphrase=request.passphrase)
        if "error" in result:
            raise HTTPException(status_code=result.get("status_code", 500), detail=result["error"])
        # Reconstruct the response with headers
        headers = {}
        if result.get("fingerprint"):
            headers["X-SSH-Key-Fingerprint"] = result["fingerprint"]
        if result.get("comment"):
            headers["X-SSH-Key-Comment"] = result["comment"]
        return Response(
            content=result["private_key"],
            media_type="application/x-pem-file",
            headers=headers,
        )

    # API token management. These endpoints are session-only: they are absent
    # from the scope table in auth.py, so deny-by-default means a token can
    # never be used to mint or revoke another token.
    @app.get("/api/tokens/scopes", response_model=dict,
             description="List the API token scopes this server supports")
    async def list_enabled_token_scopes(username: str = Depends(get_current_user)):
        """Tell the UI which scope checkboxes to offer.

        Session-only like the other /api/tokens routes, since only the token
        creation dialog needs it.
        """
        return {"scopes": sorted(settings.api_token_scopes)}


    @app.get("/api/tokens", response_model=ApiTokenListResponse,
             description="List the current user's API tokens")
    async def list_api_tokens(username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            rows = db.list_api_tokens(session, username)
            return ApiTokenListResponse(
                tokens=[_convert_api_token(row) for row in rows])


    @app.post("/api/tokens", response_model=ApiTokenCreateResponse,
              status_code=201,
              description="Create an API token; the secret is returned once")
    async def create_api_token(payload: ApiTokenCreateRequest,
                               username: str = Depends(get_current_user)):
        if not payload.scopes:
            raise HTTPException(status_code=400,
                                detail="At least one scope is required")
        unknown = sorted(set(payload.scopes) - auth.API_SCOPES)
        if unknown:
            raise HTTPException(
                status_code=400,
                detail=f"Unknown scopes: {', '.join(unknown)}. "
                       f"Valid scopes: {', '.join(sorted(auth.API_SCOPES))}")

        # A real scope this server does not support. Distinguished from an
        # unknown scope because the remedy is different: the user cannot fix
        # this themselves.
        disabled = sorted(set(payload.scopes) - set(settings.api_token_scopes))
        if disabled:
            raise HTTPException(
                status_code=400,
                detail=f"Not enabled on this server: {', '.join(disabled)}. "
                       f"Contact your Fileglancer administrator if you need "
                       f"them. Enabled scopes: "
                       f"{', '.join(sorted(settings.api_token_scopes))}")

        with db.get_db_session(settings.db_url) as session:
            row, secret = db.create_api_token(
                session, username, payload.name, payload.scopes,
                expires_in_days=payload.expires_in_days)
            logger.info(f"Created API token {row.token_id} for {username} "
                        f"with scopes {row.scopes}")
            return ApiTokenCreateResponse(token=_convert_api_token(row),
                                          secret=secret)


    @app.delete("/api/tokens/{token_id}", description="Revoke an API token")
    async def delete_api_token(token_id: str = Path(..., description="The token's public id"),
                               username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            if db.delete_api_token(session, username, token_id) == 0:
                raise HTTPException(status_code=404, detail="Token not found")
        logger.info(f"Revoked API token {token_id} for {username}")
        return {"message": f"Token {token_id} revoked"}

    # File content endpoint
    @app.head("/api/content/{path_name:path}")
    async def head_file_content(request: Request, path_name: str,
                                subpath: Optional[str] = Query(''),
                                username: str = Depends(get_current_user)):
        """Handle HEAD requests to get file metadata without content"""

        if subpath:
            filestore_name = path_name
        else:
            filestore_name, _, subpath = path_name.partition('/')

        store = _store_for(username, filestore_name)
        split = zarrproxy.split_virtual_path(subpath)
        if split and isinstance(store, WorkerStore):
            proxied = await _zarr_proxy(request, username, filestore_name, split)
            if proxied is not None:
                return proxied
        result = await store.head_file(subpath)
        if "error" in result:
            raise HTTPException(status_code=result.get("status_code", 500), detail=result["error"])

        info = result["info"]
        file_name = subpath.split('/')[-1] if subpath else ''
        content_type = result["content_type"]
        is_binary = result["is_binary"]

        headers = {
            'Accept-Ranges': 'bytes',
            'X-Is-Binary': 'true' if is_binary else 'false',
            'Cache-Control': 'no-store',
        }
        if content_type == 'application/octet-stream' and file_name:
            headers['Content-Disposition'] = f'attachment; filename="{file_name}"'
        if info.get("size") is not None:
            headers['Content-Length'] = str(info["size"])
        if info.get("last_modified") is not None:
            headers['Last-Modified'] = format_timestamp(info["last_modified"])
            if info.get("size") is not None:
                headers['ETag'] = make_etag(info["last_modified"], info["size"])

        return Response(status_code=200, headers=headers, media_type=content_type)


    @app.get("/api/content/{path_name:path}")
    async def get_file_content(request: Request, path_name: str, subpath: Optional[str] = Query(''), username: str = Depends(get_current_user)):
        """Handle GET requests to get file content, with HTTP Range header support"""

        if subpath:
            filestore_name = path_name
        else:
            filestore_name, _, subpath = path_name.partition('/')

        store = _store_for(username, filestore_name)
        split = zarrproxy.split_virtual_path(subpath)
        if split and isinstance(store, WorkerStore):
            proxied = await _zarr_proxy(request, username, filestore_name, split)
            if proxied is not None:
                return proxied
        try:
            status, headers, body = await store.open_range(subpath, request.headers.get('Range'))
        except StoreError as e:
            if e.status_code == 416:
                return Response(status_code=416, headers=e.headers or {})
            raise HTTPException(status_code=e.status_code, detail=e.message)
        file_name = subpath.split('/')[-1] if subpath else ''
        content_type = guess_content_type(file_name)
        if content_type == 'application/octet-stream' and file_name:
            headers['Content-Disposition'] = f'attachment; filename="{file_name}"'
        # Without an explicit policy, browsers derive freshness from
        # Last-Modified (about 10% of the file's age) and keep serving an old
        # file's cached body for days after it changes on disk. The viewer
        # always wants the live file, so forbid caching outright.
        headers['Cache-Control'] = 'no-store'
        return StreamingResponse(body, status_code=status, headers=headers, media_type=content_type)


    @app.put("/api/content/{path_name:path}", dependencies=[Depends(read_create_policy)])
    async def put_file_content(request: Request, path_name: str,
                               subpath: Optional[str] = Query(''),
                               username: str = Depends(get_current_user)):
        """Write the request body to a file, as the authenticated user.

        Creates the file if it does not exist, or replaces its contents if it
        does. The parent directory must already exist. The body is streamed to
        disk so large uploads do not buffer in memory.
        """
        if subpath:
            filestore_name = path_name
        else:
            filestore_name, _, subpath = path_name.partition('/')

        store = _writable_store(username, filestore_name)

        if not subpath:
            raise HTTPException(status_code=400, detail="File path is required")

        normalized_path = _safe_subpath(subpath)
        _validate_filename(os.path.basename(normalized_path))

        # Optimistic concurrency: honor If-Match (ETag) and If-Unmodified-Since.
        # A mismatch returns 412 from the worker without altering the file.
        if_match = request.headers.get('if-match')
        ius_raw = request.headers.get('if-unmodified-since')
        if_unmodified_since = parse_http_date_to_epoch(ius_raw) if ius_raw else None
        if ius_raw and if_unmodified_since is None:
            raise HTTPException(status_code=400, detail="Invalid If-Unmodified-Since header")

        # Cap upload size. Reject up front on a declared Content-Length so we
        # never open/truncate the file for an obviously-too-large upload; the
        # streaming loop below re-checks for chunked or dishonest clients.
        max_size = settings.max_upload_size_bytes
        if max_size:
            declared = request.headers.get('content-length')
            if declared and declared.isdigit() and int(declared) > max_size:
                raise HTTPException(status_code=413,
                                    detail=f"Upload exceeds the maximum size of {max_size} bytes")

        # A cross-share path raises StoreRedirect; the 307 preserves the PUT method and body.
        result = await store.write_file(normalized_path, if_match, if_unmodified_since)
        if "error" in result:
            raise HTTPException(status_code=result.get("status_code", 500), detail=result["error"])

        file_handle = result.get("_file_handle")
        if file_handle is None:
            raise HTTPException(status_code=500, detail="Failed to open file for writing")

        loop = asyncio.get_event_loop()
        bytes_written = 0
        try:
            async for chunk in request.stream():
                if not chunk:
                    continue
                if max_size and bytes_written + len(chunk) > max_size:
                    # ponytail: leaves a partial file on disk (bounded by
                    # max_size); the early Content-Length check avoids this for
                    # honest clients. Unlink-on-abort if that ever matters.
                    raise HTTPException(status_code=413,
                                        detail=f"Upload exceeds the maximum size of {max_size} bytes")
                await loop.run_in_executor(None, file_handle.write, chunk)
                bytes_written += len(chunk)
        finally:
            await loop.run_in_executor(None, file_handle.close)

        logger.info(f"User {username} wrote {bytes_written} bytes to {filestore_name}/{normalized_path}")
        return JSONResponse(status_code=200,
                            content={"message": "File written", "bytes_written": bytes_written})


    @app.get("/api/files/{path_name}")
    async def get_file_metadata(path_name: str, subpath: Optional[str] = Query(''),
                                limit: Optional[int] = Query(None),
                                cursor: Optional[str] = Query(None),
                                username: str = Depends(get_current_user)):
        """Handle GET requests to list directory contents or return info for the file/folder itself"""

        if subpath:
            filestore_name = path_name
        else:
            filestore_name, _, subpath = path_name.partition('/')

        store = _store_for(username, filestore_name)
        split = zarrproxy.split_virtual_path(subpath)
        if split and isinstance(store, WorkerStore):
            node = await _virtual_node(username, filestore_name, store, *split)
            if node is None:
                return JSONResponse(content={"error": "File or directory not found", "status_code": 404}, status_code=404)
            if node is not False:
                return node
        if limit is not None:
            result = await store.list_dir_paged(subpath, limit, cursor, settings.max_directory_count)
        else:
            result = await store.list_dir(subpath)
        if "error" in result and "status_code" in result:
            status_code = result["status_code"]
            if status_code == 403 or status_code == 404:
                return JSONResponse(content=result, status_code=status_code)
            raise HTTPException(status_code=status_code, detail=result["error"])
        if "error" in result:
            raise HTTPException(status_code=500, detail=result["error"])
        if isinstance(store, WorkerStore):
            result = await _virtual_node(username, filestore_name, store, subpath, result=result)
        return result


    @app.post("/api/files/{path_name}", dependencies=[Depends(read_create_policy)])
    async def create_file_or_dir(path_name: str,
                                 subpath: Optional[str] = Query(''),
                                 body: Dict = Body(...),
                                 username: str = Depends(get_current_user)):
        """Handle POST requests to create a new file or directory"""
        store = _writable_store(username, path_name)
        # Validate and sanitize the user-provided subpath to prevent path traversal attacks
        if not subpath:
            raise HTTPException(status_code=400, detail="File or directory path is required")

        validated_subpath = _safe_subpath(subpath)
        _validate_filename(os.path.basename(validated_subpath))

        file_type = body.get("type")
        if file_type == "directory":
            logger.info(f"User {username} creating directory {path_name}/{validated_subpath}")
            result = await store.create_dir(validated_subpath)
        elif file_type == "file":
            logger.info(f"User {username} creating file {path_name}/{validated_subpath}")
            result = await store.create_file(validated_subpath)
        else:
            raise HTTPException(status_code=400, detail="Invalid file type")

        if "error" in result:
            raise HTTPException(status_code=result.get("status_code", 500), detail=result["error"])
        return JSONResponse(status_code=201, content={"message": "Item created"})


    @app.patch("/api/files/{path_name}")
    async def update_file_or_dir(path_name: str,
                                 subpath: Optional[str] = Query(''),
                                 body: Dict = Body(...),
                                 username: str = Depends(get_current_user)):
        """Handle PATCH requests to rename or update file permissions"""
        store = _writable_store(username, path_name)
        new_path = body.get("path")
        new_permissions = body.get("permissions")

        # Validate and sanitize new_path if renaming
        validated_new_path = new_path
        if new_path is not None:
            validated_new_path = _safe_subpath(new_path)
            _validate_filename(os.path.basename(validated_new_path))

        result = await store.update_file(subpath, validated_new_path, new_permissions)
        if "error" in result:
            raise HTTPException(status_code=result.get("status_code", 500), detail=result["error"])
        return JSONResponse(status_code=200, content={"message": "Permissions changed"})


    @app.delete("/api/files/{fsp_name}")
    async def delete_file_or_dir(fsp_name: str,
                                 subpath: Optional[str] = Query(''),
                                 username: str = Depends(get_current_user)):
        """Handle DELETE requests to remove a file or (empty) directory"""
        store = _writable_store(username, fsp_name)
        logger.info(f"User {username} deleting {fsp_name}/{subpath}")
        result = await store.delete(subpath)
        if "error" in result:
            raise HTTPException(status_code=result.get("status_code", 500), detail=result["error"])
        return JSONResponse(status_code=200, content={"message": "Item deleted"})


    # --- Apps & Jobs API ---

    @app.post("/api/apps/manifest", response_model=AppManifest,
              description="Fetch and validate an app manifest from a URL")
    async def fetch_manifest(body: ManifestFetchRequest,
                             username: str = Depends(get_current_user)):
        try:
            logger.info(f"Fetching manifest for URL: '{body.url}' path: '{body.manifest_path}'")
            return await apps_module.get_or_load_manifest(
                username, body.url, body.manifest_path,
            )
        except ValueError as e:
            raise HTTPException(status_code=404, detail=str(e))
        except Exception as e:
            raise HTTPException(status_code=400, detail=f"Invalid manifest: {str(e)}")

    @app.get("/api/apps", response_model=list[UserApp],
             description="Get the user's configured apps with their manifests")
    async def get_user_apps(username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            rows = db.list_user_apps(session, username)
            listings_by_key = {
                (lst.url, lst.manifest_path): lst.id
                for lst in db.get_app_listings_by_owner(session, username)
            }
            snapshots = [
                {
                    "url": row.url,
                    "manifest_path": row.manifest_path,
                    "name": row.effective_name,
                    "description": row.description,
                    "branch": row.branch,
                    "commit_sha": row.commit_sha,
                    "code_commit_sha": row.code_commit_sha,
                    "manifest": row.manifest,
                    "added_at": row.added_at,
                    "updated_at": row.updated_at,
                    "listing_id": listings_by_key.get((row.url, row.manifest_path)),
                }
                for row in rows
            ]

        result: list[UserApp] = []
        needs_backfill: list[int] = []
        for idx, snap in enumerate(snapshots):
            manifest_obj: Optional[AppManifest] = None
            stored = snap["manifest"]
            if stored is not None:
                try:
                    manifest_obj = AppManifest(**stored)
                except ValidationError as e:
                    logger.warning(
                        f"Stored manifest schema mismatch for {snap['url']}: {e}"
                    )
                    needs_backfill.append(idx)
            else:
                needs_backfill.append(idx)

            result.append(UserApp(
                url=snap["url"],
                manifest_path=snap["manifest_path"],
                name=snap["name"],
                description=snap["description"],
                branch=snap["branch"],
                commit_sha=snap["commit_sha"],
                code_commit_sha=snap["code_commit_sha"],
                added_at=snap["added_at"],
                updated_at=snap["updated_at"],
                manifest=manifest_obj,
                listing_id=snap["listing_id"],
            ))

        for idx in needs_backfill:
            snap = snapshots[idx]
            try:
                manifest = await apps_module.refresh_cached_manifest(
                    username, snap["url"], snap["manifest_path"],
                )
            except Exception as e:
                logger.warning(f"Failed to fetch manifest for {snap['url']}: {e}")
                continue

            # Only the manifest is refreshed; name/description keep the row's
            # values, which may be user-chosen (e.g. a custom catalog name).
            result[idx].manifest = manifest
        return result

    # How long a finished job keeps its snapshot alive. Work dirs carry a
    # `repo` symlink into the snapshot, so collecting it immediately would
    # break browsing a recent job's code; jobs older than this trade that
    # for reclaiming the (potentially large) snapshot tree.
    _JOB_SNAPSHOT_RETENTION = timedelta(days=14)

    def _collect_keep_shas(session, username: str) -> list[str]:
        """Every snapshot SHA still referenced by this user: all app pins,
        plus the commits of jobs that are not in a terminal state (UNKNOWN
        counts as live — the poll loop writes raw executor statuses), plus
        recently-created terminal jobs (their work dirs link into the
        snapshot)."""
        keep = set()
        for row in db.list_user_apps(session, username):
            if row.commit_sha:
                keep.add(row.commit_sha)
            if row.code_commit_sha:
                keep.add(row.code_commit_sha)
        cutoff = datetime.now(UTC).replace(tzinfo=None) - _JOB_SNAPSHOT_RETENTION
        for j in db.get_jobs_by_username(session, username):
            if not j.commit_sha:
                continue
            created = j.created_at.replace(tzinfo=None) if j.created_at else None
            if not db.is_terminal_job_status(j.status) or (
                    created is not None and created >= cutoff):
                keep.add(j.commit_sha)
        return sorted(keep)

    # Fire-and-forget tasks must be referenced until done — the event loop
    # only holds weak references, so an unreferenced task can be gc'd
    # mid-execution.
    _background_tasks: set = set()

    def _spawn_snapshot_gc(username: str, urls: list) -> None:
        task = asyncio.create_task(_gc_app_snapshots(username, urls))
        _background_tasks.add(task)
        task.add_done_callback(_background_tasks.discard)

    async def _gc_app_snapshots(username: str, urls: list):
        """Fire-and-forget snapshot GC for the given repos.

        The keep-set is over-inclusive (all of the user's pins, not just this
        repo's) — a SHA that doesn't exist under a repo's .snapshots simply
        matches nothing, and over-keeping is always safe.
        """
        try:
            with db.get_db_session(settings.db_url) as session:
                keep = _collect_keep_shas(session, username)
        except Exception as e:
            logger.warning(f"Snapshot GC skipped for {username}: {e}")
            return
        for url in dict.fromkeys(u for u in urls if u):
            try:
                await apps_module.gc_repo_snapshots(url, keep, username=username)
            except Exception as e:
                logger.warning(f"Snapshot GC failed for {url} ({username}): {e}")

    async def _discover_repo_manifests(url: str, username: str):
        """Clone/scan a repo and return (resolved_branch, head_sha,
        canonical_url, discovered).

        Shared by the discover and add endpoints so both surface identical,
        user-facing errors for a bad URL/revision/private-repo clone.
        """
        try:
            resolved_branch, head_sha, discovered = await apps_module.discover_app_manifests(
                url, username=username)
        except ValueError as e:
            raise HTTPException(status_code=404, detail=str(e))
        except HTTPException as e:
            # The worker already produced a meaningful, user-facing message
            # (e.g. a mistyped revision or a private-repo clone failure). Surface
            # it directly instead of nesting it inside a generic "Failed to clone
            # or scan repo: ..." wrapper. The worker's default 500 for an uncaught
            # error is, for this endpoint, a problem with the requested repo, so
            # present it as a 400 (preserving other codes like 503 worker-dead).
            status = 400 if e.status_code == 500 else e.status_code
            raise HTTPException(status_code=status, detail=e.detail)
        except Exception as e:
            raise HTTPException(status_code=400, detail=f"Failed to clone or scan repo: {str(e)}")

        if not discovered:
            filenames = apps_module.MANIFEST_FILENAME
            raise HTTPException(
                status_code=404,
                detail=f"No manifest files found ({filenames}). "
                       f"Make sure a manifest exists in the repository.",
            )

        # Bake the worker-resolved revision into the stored URL (so a repo whose
        # default is e.g. "master" dedups against an explicit ".../tree/master").
        canonical_url, _ = apps_module.canonical_app_url(url, resolved_branch)
        return resolved_branch, head_sha, canonical_url, discovered

    @app.post("/api/apps/discover", response_model=list[DiscoveredApp],
              description="Discover the apps (manifests) in a repo without adding them")
    async def discover_user_apps(body: AppAddRequest,
                                 username: str = Depends(get_current_user)):
        _, _, canonical_url, discovered = await _discover_repo_manifests(body.url, username)
        with db.get_db_session(settings.db_url) as session:
            return [
                DiscoveredApp(
                    manifest_path=manifest_path,
                    name=manifest.name,
                    description=manifest.description,
                    already_added=db.get_user_app(
                        session, username, canonical_url, manifest_path) is not None,
                )
                for manifest_path, manifest in discovered
            ]

    @app.post("/api/apps", response_model=list[UserApp],
              description="Add apps by URL (all discovered manifests, or the subset in manifest_paths)")
    async def add_user_app(body: AppAddRequest,
                           username: str = Depends(get_current_user)):
        # Clone the repo and discover all manifests. The worker resolves the
        # branch as the user, so a private repo's real default is used.
        resolved_branch, head_sha, canonical_url, discovered = await _discover_repo_manifests(
            body.url, username)

        # Restrict to the requested subset when manifest_paths is provided; an
        # omitted/null list means "add every discovered manifest". Paths not
        # present in the repo are ignored.
        if body.manifest_paths is not None:
            wanted = set(body.manifest_paths)
            discovered = [(p, m) for p, m in discovered if p in wanted]
            if not discovered:
                raise HTTPException(
                    status_code=400,
                    detail="None of the requested apps were found in the repository.",
                )

        # Record the user's requested revision separately ("" = unpinned).
        _, requested = apps_module.canonical_app_url(body.url, resolved_branch)
        new_apps: list[UserApp] = []

        with db.get_db_session(settings.db_url) as session:
            for manifest_path, manifest in discovered:
                if db.get_user_app(session, username, canonical_url, manifest_path) is not None:
                    continue  # silently skip duplicates
                row = db.upsert_user_app(
                    session, username,
                    url=canonical_url, manifest_path=manifest_path,
                    name=manifest.name, description=manifest.description,
                    branch=requested,
                    commit_sha=head_sha,
                    manifest=manifest.model_dump(mode="json"),
                )
                new_apps.append(UserApp(
                    url=row.url,
                    manifest_path=row.manifest_path,
                    branch=row.branch,
                    commit_sha=row.commit_sha,
                    code_commit_sha=row.code_commit_sha,
                    name=row.effective_name,
                    description=row.description,
                    added_at=row.added_at,
                    updated_at=row.updated_at,
                    manifest=manifest,
                ))

        if not new_apps:
            raise HTTPException(
                status_code=409,
                detail="All apps in this repository have already been added.",
            )

        # Materialize the pinned snapshot now so the first launch doesn't pay
        # for it. Non-fatal: launch re-ensures the snapshot if this failed.
        if head_sha:
            try:
                clone_url = apps_module.clone_url_for_stored_app(canonical_url, requested)
                await apps_module.ensure_repo_snapshot(
                    clone_url, sha=head_sha, username=username)
            except Exception as e:
                logger.warning(f"Eager snapshot of {canonical_url}@{head_sha[:7]} failed: {e}")

        # Pin each app's separate code repo (manifest repo_url) now, at add
        # time, so a later launch can't silently run code that moved after the
        # app was added/reviewed — and so update-checks can see code drift
        # before the first launch. Best-effort: submit_job still backfills the
        # code pin at launch if this fails (e.g. a transient network error),
        # so a flaky code remote never blocks adding the app.
        for app in new_apps:
            repo_url = app.manifest.repo_url if app.manifest else None
            if not repo_url or canonical_github_url(repo_url) == canonical_url:
                continue
            try:
                _, code_sha = await apps_module.ensure_repo_snapshot(
                    repo_url, pull=True, username=username)
            except Exception as e:
                logger.warning(
                    f"Eager code-repo pin of {repo_url} for {canonical_url} "
                    f"({app.manifest_path}) failed: {e}")
                continue
            with db.get_db_session(settings.db_url) as session:
                db.set_user_app_pins(
                    session, username, canonical_url, app.manifest_path,
                    code_commit_sha=code_sha)
            app.code_commit_sha = code_sha

        return new_apps

    @app.delete("/api/apps",
                description="Remove an app by URL and manifest path")
    async def remove_user_app(url: str = Query(..., description="URL of the app to remove"),
                              manifest_path: str = Query("", description="Manifest path within the repo"),
                              username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            row = db.get_user_app(session, username, url, manifest_path)
            if row is None:
                raise HTTPException(status_code=404, detail="App not found")
            # Repos whose snapshots may have just become unreferenced: the
            # app's own repo, plus its separate code repo if one was declared.
            gc_urls = [row.url, (row.manifest or {}).get("repo_url")]
            db.delete_user_app(session, username, url, manifest_path)
        _spawn_snapshot_gc(username, gc_urls)
        return {"message": "App removed"}

    @app.patch("/api/apps", response_model=UserApp,
               description="Set an app's display name; an empty name restores the manifest name")
    async def rename_user_app(body: AppRenameRequest,
                              username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            row = db.set_user_app_display_name(
                session, username, body.url, body.manifest_path,
                display_name=body.name.strip() or None)
            if row is None:
                raise HTTPException(status_code=404, detail="App not found")
            return UserApp(
                url=row.url,
                manifest_path=row.manifest_path,
                branch=row.branch,
                commit_sha=row.commit_sha,
                code_commit_sha=row.code_commit_sha,
                name=row.effective_name,
                description=row.description,
                added_at=row.added_at,
                updated_at=row.updated_at,
                manifest=AppManifest(**row.manifest) if row.manifest else None,
            )

    @app.post("/api/apps/update", response_model=UserApp,
              description="Pull latest code and re-pin this app to the new tip commit")
    async def update_user_app(body: ManifestFetchRequest,
                              username: str = Depends(get_current_user)):
        # The revision is fixed at add time and baked into body.url, so update
        # just pulls that revision again — it never re-resolves the default
        # branch or moves the app to a new URL. Only THIS app's pin moves:
        # sibling apps in the same repo keep their snapshots, and running jobs
        # keep the tree they started with.
        with db.get_db_session(settings.db_url) as session:
            existing = db.get_user_app(session, username, body.url, body.manifest_path)
            if existing is None:
                raise HTTPException(status_code=404, detail="App not found")
            stored_url = existing.url
            stored_branch = existing.branch
            # If the update changes the manifest's repo_url, the old code
            # repo's snapshots lose their last reference here — remember it
            # so the GC below can target it.
            old_repo_url = (existing.manifest or {}).get("repo_url")

        clone_url = apps_module.clone_url_for_stored_app(stored_url, stored_branch)
        try:
            _, new_sha = await apps_module.ensure_repo_snapshot(
                clone_url, pull=True, username=username)
        except Exception as e:
            raise HTTPException(status_code=400, detail=f"Failed to pull latest code: {str(e)}")

        try:
            manifest = await apps_module.fetch_app_manifest(clone_url, body.manifest_path,
                                                            username=username, sha=new_sha)
        except ValueError as e:
            raise HTTPException(status_code=404, detail=str(e))
        except Exception as e:
            raise HTTPException(status_code=400, detail=f"Failed to read manifest after update: {str(e)}")

        code_sha = None
        if manifest.repo_url and canonical_github_url(manifest.repo_url) != stored_url:
            try:
                _, code_sha = await apps_module.ensure_repo_snapshot(
                    manifest.repo_url,
                    pull=True,
                    username=username,
                )
            except Exception as e:
                raise HTTPException(
                    status_code=400,
                    detail=f"Failed to pull latest app code: {str(e)}",
                )

        with db.get_db_session(settings.db_url) as session:
            # branch omitted (None) so the revision fixed at add time is preserved.
            row = db.upsert_user_app(
                session, username,
                url=stored_url, manifest_path=body.manifest_path,
                name=manifest.name, description=manifest.description,
                commit_sha=new_sha, code_commit_sha=code_sha,
                manifest=manifest.model_dump(mode="json"),
            )
            result = UserApp(
                url=row.url,
                manifest_path=row.manifest_path,
                branch=row.branch,
                commit_sha=row.commit_sha,
                code_commit_sha=row.code_commit_sha,
                name=row.effective_name,
                description=row.description,
                added_at=row.added_at,
                updated_at=row.updated_at,
                manifest=manifest,
            )
        _spawn_snapshot_gc(username, [stored_url, manifest.repo_url, old_repo_url])
        return result

    @app.get("/api/apps/check-updates", response_model=list[AppUpdateCheck],
             description="Compare each app's pinned commits against their remote revision tips")
    async def check_app_updates(username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            rows = [
                {
                    "url": r.url,
                    "manifest_path": r.manifest_path,
                    "branch": r.branch,
                    "commit_sha": r.commit_sha,
                    "code_commit_sha": r.code_commit_sha,
                    "repo_url": (r.manifest or {}).get("repo_url"),
                }
                for r in db.list_user_apps(session, username)
            ]

        # One batched worker round-trip resolves every distinct repo+revision
        # (sibling apps share a lookup, and the ls-remotes run concurrently in
        # the worker, so a slow remote costs one short timeout — not one per
        # app queued on the user's serial worker).
        lookup_urls: list[str] = []
        for row in rows:
            if not row["commit_sha"]:
                continue
            row["clone_url"] = apps_module.clone_url_for_stored_app(
                row["url"], row["branch"])
            lookup_urls.append(row["clone_url"])
            if row["code_commit_sha"] and row["repo_url"]:
                lookup_urls.append(row["repo_url"])
        tips: dict[str, Optional[str]] = {}
        if lookup_urls:
            try:
                tips = await apps_module.get_remote_heads(
                    lookup_urls, username=username)
            except Exception as e:
                logger.warning(f"Update check failed for {username}: {e}")

        results: list[AppUpdateCheck] = []
        for row in rows:
            if not row["commit_sha"]:
                # Unpinned legacy row — nothing to compare against.
                results.append(AppUpdateCheck(
                    url=row["url"], manifest_path=row["manifest_path"]))
                continue
            latest = tips.get(row["clone_url"])
            drifted = bool(latest) and latest != row["commit_sha"]
            # An app whose code lives in a separate repo can also drift there.
            if row["code_commit_sha"] and row["repo_url"]:
                code_latest = tips.get(row["repo_url"])
                drifted = drifted or (
                    bool(code_latest) and code_latest != row["code_commit_sha"])
            results.append(AppUpdateCheck(
                url=row["url"],
                manifest_path=row["manifest_path"],
                commit_sha=row["commit_sha"],
                latest_sha=latest,
                update_available=drifted,
            ))
        return results

    @app.post("/api/apps/validate-paths", response_model=PathValidationResponse,
              description="Validate file/directory paths for app parameters")
    async def validate_paths(body: PathValidationRequest,
                             username: str = Depends(get_current_user)):
        result = await _worker_exec(username, "validate_paths", paths=body.paths,
                                    may_be_missing=body.may_be_missing,
                                    types=body.types)
        return PathValidationResponse(errors=result.get("errors", {}))

    # --- Catalog (shared apps) API ---

    def _listing_to_model(row, install_count: int = 0) -> AppListing:
        return AppListing(
            id=row.id,
            owner_username=row.owner_username,
            url=row.url,
            manifest_path=row.manifest_path,
            branch=row.branch,
            name=row.name,
            description=row.description,
            published_at=row.published_at,
            updated_at=row.updated_at,
            install_count=install_count,
        )

    @app.get("/api/catalog", response_model=list[AppListing],
             description="List all shared app listings in the catalog")
    async def list_catalog(username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            rows = db.list_app_listings(session)
            counts = db.count_installs_by_app(session)
            return [
                _listing_to_model(r, counts.get((r.url, r.manifest_path), 0))
                for r in rows
            ]

    @app.post("/api/catalog", response_model=AppListing,
              description="Share one of the user's apps to the catalog")
    async def share_app(body: ShareAppRequest,
                        username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            user_app = db.get_user_app(session, username, body.url, body.manifest_path)
            if user_app is None:
                raise HTTPException(
                    status_code=404,
                    detail="You can only share apps that you have added.",
                )
            try:
                name = resolve_catalog_listing_name(body.name, user_app.name)
            except ValueError as e:
                raise HTTPException(status_code=400, detail=str(e))
            description = body.description if body.description is not None else user_app.description
            try:
                listing = db.create_app_listing(
                    session,
                    owner_username=username,
                    url=user_app.url,
                    manifest_path=user_app.manifest_path,
                    name=name,
                    description=description,
                    branch=user_app.branch,
                )
            except ValueError as e:
                raise HTTPException(status_code=409, detail=str(e))
            return _listing_to_model(listing)

    @app.patch("/api/catalog/{listing_id}", response_model=AppListing,
               description="Update the editable metadata on a listing you own")
    async def update_catalog_listing(listing_id: int,
                                     body: UpdateAppListingRequest,
                                     username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            existing = db.get_app_listing(session, listing_id)
            if existing is None or existing.owner_username != username:
                raise HTTPException(status_code=404, detail="Listing not found")
            current_url = existing.url
            manifest_path = existing.manifest_path

        # Repointing the listing at a different repo/revision: clone/scan it
        # as the user (outside any DB session — this can take a while) and
        # require the listing's manifest path to still exist there, so the
        # catalog never advertises an app that can't be added.
        new_url = None
        new_branch = None
        if body.url is not None and canonical_github_url(body.url) != current_url:
            resolved_branch, _, canonical_url, discovered = await _discover_repo_manifests(
                body.url, username)
            found_paths = [p for p, _ in discovered]
            if manifest_path not in found_paths:
                locations = ", ".join(f"'{p}'" if p else "the repository root"
                                      for p in found_paths)
                raise HTTPException(
                    status_code=400,
                    detail=f"No app manifest found at '{manifest_path or '(root)'}' "
                           f"in that repository/revision. Manifests were found at: "
                           f"{locations}.",
                )
            new_url = canonical_url
            _, new_branch = apps_module.canonical_app_url(body.url, resolved_branch)

        with db.get_db_session(settings.db_url) as session:
            try:
                listing = db.update_app_listing(
                    session, listing_id, username,
                    name=body.name, description=body.description,
                    url=new_url, branch=new_branch,
                )
            except ValueError as e:
                raise HTTPException(status_code=409, detail=str(e))
            if listing is None:
                raise HTTPException(status_code=404, detail="Listing not found")
            return _listing_to_model(listing)

    @app.delete("/api/catalog/{listing_id}",
                description="Unshare (delete) one of your catalog listings")
    async def delete_catalog_listing(listing_id: int,
                                     username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            if not db.delete_app_listing(session, listing_id, username):
                raise HTTPException(status_code=404, detail="Listing not found")
        return {"message": "Listing removed"}

    @app.post("/api/catalog/{listing_id}/add", response_model=UserApp,
              description="Add a catalog listing's app to the current user's apps")
    async def add_from_catalog(listing_id: int,
                               username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            listing = db.get_app_listing(session, listing_id)
            if listing is None:
                raise HTTPException(status_code=404, detail="Listing not found")
            if db.get_user_app(session, username, listing.url, listing.manifest_path) is not None:
                raise HTTPException(
                    status_code=409,
                    detail="You already have this app.",
                )
            listing_url = listing.url
            listing_manifest_path = listing.manifest_path
            listing_name = listing.name
            listing_description = listing.description
            # Keep None (legacy "track default") distinct from "" (pinned main).
            listing_branch = listing.branch

        clone_url = apps_module.clone_url_for_stored_app(listing_url, listing_branch)
        try:
            # Pin the install to the revision's current tip and read the
            # manifest from that immutable snapshot.
            try:
                _, pinned_sha = await apps_module.ensure_repo_snapshot(
                    clone_url, pull=True, username=username)
            except Exception:
                # The pull needs the network; a warm cached clone doesn't.
                # Fall back so installing a previously-cloned app still works
                # offline (pinned to the cache's tip instead of the remote's).
                _, pinned_sha = await apps_module.ensure_repo_snapshot(
                    clone_url, username=username)
            manifest = await apps_module.fetch_app_manifest(
                clone_url, listing_manifest_path, username=username, sha=pinned_sha,
            )
        except ValueError as e:
            raise HTTPException(status_code=404, detail=str(e))
        except Exception as e:
            raise HTTPException(status_code=400, detail=f"Failed to fetch manifest: {str(e)}")

        # Pin the manifest's separate code repo (repo_url) now, at add time, so
        # a later launch can't silently run code that moved after the app was
        # added. Best-effort: submit_job backfills this pin at launch if it
        # fails here, so a flaky code remote never blocks adding the app.
        code_sha = None
        if manifest.repo_url and canonical_github_url(manifest.repo_url) != listing_url:
            try:
                _, code_sha = await apps_module.ensure_repo_snapshot(
                    manifest.repo_url, pull=True, username=username)
            except Exception as e:
                logger.warning(
                    f"Eager code-repo pin of {manifest.repo_url} for "
                    f"{listing_url} ({listing_manifest_path}) failed: {e}")

        # The listing already carries the canonical URL (resolved revision baked
        # in) and the requested revision, so copy them straight over.
        with db.get_db_session(settings.db_url) as session:
            row = db.upsert_user_app(
                session, username,
                url=listing_url, manifest_path=listing_manifest_path,
                name=listing_name, description=listing_description,
                branch=listing_branch,
                commit_sha=pinned_sha,
                code_commit_sha=code_sha,
                manifest=manifest.model_dump(mode="json"),
            )
            return UserApp(
                url=row.url,
                manifest_path=row.manifest_path,
                branch=row.branch,
                commit_sha=row.commit_sha,
                code_commit_sha=row.code_commit_sha,
                name=row.effective_name,
                description=row.description,
                added_at=row.added_at,
                updated_at=row.updated_at,
                manifest=manifest,
            )

    @app.get("/api/cluster-defaults",
             description="Get cluster configuration defaults")
    async def get_cluster_defaults():
        return {
            "extra_args": shlex.join(settings.cluster.extra_args),
        }

    @app.post("/api/jobs", response_model=Job,
              description="Submit a new job")
    async def submit_job(body: JobSubmitRequest,
                         username: str = Depends(get_current_user)):
        try:
            resources_dict = None
            if body.resources:
                resources_dict = body.resources.model_dump(exclude_none=True)

            db_job = await apps_module.submit_job(
                username=username,
                app_url=body.app_url,
                entry_point_id=body.entry_point_id,
                parameters=body.parameters,
                env_parameters=body.env_parameters,
                resources=resources_dict,
                extra_args=body.extra_args,
                manifest_path=body.manifest_path,
                name=body.name,
                env=body.env,
                clean_env=body.clean_env,
                pre_run=body.pre_run,
                post_run=body.post_run,
                container=body.container,
                container_args=body.container_args,
            )
            # Launches of apps not in the user's library create snapshots that
            # no delete/update endpoint ever GCs; sweep here (the new job's
            # row is committed, so its own snapshot is in the keep-set).
            _spawn_snapshot_gc(username, [body.app_url])
            return _convert_job(db_job)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        except Exception as e:
            logger.exception(f"Error submitting job: {e}")
            raise HTTPException(status_code=500, detail=str(e))

    @app.get("/api/jobs", response_model=JobResponse,
             description="List the user's jobs")
    async def get_jobs(status: Optional[str] = Query(None, description="Filter by status"),
                       username: str = Depends(get_current_user)):
        # Pure DB read: service_url/phase are only shown on the job detail
        # page, and the single-job endpoint below resolves them itself, so the
        # listing skips that worker round-trip (it reads work-dir files over
        # NFS and this endpoint is polled every few seconds).
        with db.get_db_session(settings.db_url) as session:
            db_jobs = db.get_jobs_by_username(session, username, status)
            return JobResponse(jobs=[_convert_job(j) for j in db_jobs])

    @app.get("/api/jobs/active-count", response_model=JobActiveCountResponse,
             description="Count the user's pending/running jobs (UNKNOWN excluded)")
    async def get_active_job_count(username: str = Depends(get_current_user)):
        # The navbar badge polls this from every page, so it must stay a
        # cheap DB count: no service-URL resolution or worker round-trips
        # like the full listing above.
        with db.get_db_session(settings.db_url) as session:
            count = db.count_active_jobs_by_username(session, username)
            return JobActiveCountResponse(count=count)

    @app.get("/api/jobs/{job_id}", response_model=Job,
             description="Get a single job by ID")
    async def get_job(job_id: int,
                      username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            db_job = db.get_job(session, job_id, username)
            if db_job is None:
                raise HTTPException(status_code=404, detail="Job not found")
            # File path info is derived from the DB record (work_dir + stored
            # script_path) with no filesystem access, so resolve it in-process
            # rather than paying a worker roundtrip + NFS glob/stat.
            files = apps_module.get_job_file_paths(db_job)
            service_url = None
            phase = None
            if getattr(db_job, 'entry_point_type', 'job') == 'service' and db_job.status == 'RUNNING':
                try:
                    svc_result = await _worker_exec(
                        username, "get_service_url", job_id=job_id,
                        job=serialize_job_for_worker(db_job))
                    service_url = svc_result.get("service_url")
                    phase = svc_result.get("phase")
                    if service_url:
                        # Cache it so /api/apps/resolve can map a proxy hostname
                        # to an upstream without a worker RPC per request.
                        db.set_job_service_url(session, job_id, service_url)
                except Exception:
                    logger.debug(
                        f"Could not resolve or cache the service URL for job {job_id}",
                        exc_info=True)
            # The cached value stays raw — it is the proxy's upstream. Only what
            # goes back to the browser is rewritten, and only for an app that
            # has not opted out of being republished.
            proxied = None
            if db_job.service_proxy:
                proxied = apps_module.build_proxied_service_url(
                    service_url, job_id, settings.apps.service_proxy_domain,
                    settings.session_secret_key)
            return _convert_job(db_job, service_url=proxied or service_url,
                                files=files, phase=phase)

    @app.get("/api/apps/resolve", include_in_schema=False)
    async def resolve_service_upstream(request: Request):
        """Map a service proxy hostname to its upstream, for the reverse proxy.

        Called once per proxied request via nginx's auth_request, so it must stay
        a single indexed read. Deliberately unauthenticated: the session cookie
        is scoped to the Fileglancer hostname and is never sent to an app
        subdomain, so there is no user to check. It discloses only a host:port
        that the job's detail page already shows, and the reverse proxy marks its
        location `internal` so it is not reachable from outside.

        Returns 204 with X-Fg-Upstream on success and 403 for everything else, so
        auth_request denies the request. An app whose manifest sets
        service_proxy: false is refused here too, not merely left unpublished.

        Successful resolutions are cached for a few seconds, which is also the
        window in which a job that has just stopped can still be proxied. See
        the cache notes in fileglancer/apps/serviceproxy.py for why that window
        is deliberately short.
        """
        proxy_domain = settings.apps.service_proxy_domain
        job_id = apps_module.job_id_from_host(
            request.headers.get('host'), proxy_domain,
            settings.session_secret_key)
        if job_id is None:
            apps_module.record_resolve("refused_bad_host")
            raise HTTPException(status_code=403, detail="Not a service proxy host")

        # A page load is dozens of these, so serve repeats from the short-lived
        # cache and keep the database out of the hot path. Only hits are cached;
        # a service that has not published its URL yet must be able to start
        # resolving the moment it does.
        upstream = apps_module.cached_upstream(job_id)
        if upstream is not None:
            apps_module.record_resolve("hit")
            return Response(status_code=204,
                            headers={"X-Fg-Upstream": upstream})

        with db.get_db_session(settings.db_url) as session:
            db_job = db.get_job_by_id(session, job_id)
            if (db_job is None
                    or getattr(db_job, 'entry_point_type', 'job') != 'service'
                    or db_job.status != 'RUNNING'):
                apps_module.record_resolve("refused_not_running")
                raise HTTPException(status_code=403, detail="No running service for this host")
            # Refused here as well as suppressed at publish time: the label is
            # unguessable, but an app that opted out should not be reachable
            # through the proxy even by someone who has the hostname.
            if not db_job.service_proxy:
                apps_module.record_resolve("refused_proxy_disabled")
                raise HTTPException(status_code=403, detail="This service is not published through the proxy")
            upstream = apps_module.upstream_from_service_url(
                db_job.service_url,
                allowed_zone=settings.apps.service_proxy_upstream_zone,
                allowed_networks=tuple(settings.apps.service_proxy_upstream_networks))

        if upstream is None:
            apps_module.record_resolve("refused_no_upstream")
            raise HTTPException(status_code=403, detail="No usable upstream for this host")

        apps_module.cache_upstream(job_id, upstream)
        apps_module.record_resolve("miss")
        return Response(status_code=204, headers={"X-Fg-Upstream": upstream})

    @app.get("/api/apps/service-unavailable", include_in_schema=False)
    async def service_unavailable_page():
        """The page a user sees when a service proxy hostname no longer resolves.

        The reverse proxy renders this in place of its own 403, at the URL the
        user clicked. 503 rather than 403 because "not running" is what actually
        happened in every case a real user reaches: a refusal from
        /api/apps/resolve means the job is gone, still starting, or was never
        theirs to reach, and none of those is worth distinguishing to a browser.
        Unauthenticated for the same reason the resolve endpoint is — the session
        cookie is scoped to the Fileglancer hostname and is never sent here.
        """
        return HTMLResponse(_SERVICE_UNAVAILABLE_HTML, status_code=503)

    @app.patch("/api/jobs/{job_id}", response_model=Job,
               description="Rename a job")
    async def rename_job(job_id: int,
                         body: UpdateJobRequest,
                         username: str = Depends(get_current_user)):
        name = body.name.strip()
        if not name:
            raise HTTPException(status_code=400, detail="Job name must not be empty")
        with db.get_db_session(settings.db_url) as session:
            db_job = db.update_job(session, job_id, username, name)
            if db_job is None:
                raise HTTPException(status_code=404, detail="Job not found")
            return _convert_job(db_job)

    @app.post("/api/jobs/{job_id}/cancel",
              description="Cancel a running job")
    async def cancel_job(job_id: int,
                         username: str = Depends(get_current_user)):
        try:
            db_job = await apps_module.cancel_job(job_id, username)
            return _convert_job(db_job)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))

    @app.delete("/api/jobs/{job_id}",
                description="Delete a job record and its work directory")
    async def delete_job(job_id: int,
                         username: str = Depends(get_current_user)):
        with db.get_db_session(settings.db_url) as session:
            db_job = db.get_job(session, job_id, username)
            if db_job is None:
                raise HTTPException(status_code=404, detail="Job not found")
            if not db.is_terminal_job_status(db_job.status):
                raise HTTPException(
                    status_code=409,
                    detail="Job is active; cancel or stop it before deleting.",
                )
            result = await _worker_exec(
                username, "delete_job_work_dir", job_id=job_id,
                job=serialize_job_for_worker(db_job))
            if result.get("error"):
                raise HTTPException(
                    status_code=result.get("status_code", 500),
                    detail=result["error"],
                )
            db.delete_job(session, job_id, username)
        return {"message": "Job deleted"}

    @app.get("/api/jobs/{job_id}/files/{file_type}",
             description="Get job file content (script, stdout, or stderr)")
    async def get_job_file(job_id: int,
                           file_type: str = Path(..., description="File type: script, stdout, or stderr"),
                           username: str = Depends(get_current_user)):
        if file_type not in ("script", "stdout", "stderr"):
            raise HTTPException(status_code=400, detail="file_type must be script, stdout, or stderr")
        with db.get_db_session(settings.db_url) as session:
            db_job = db.get_job(session, job_id, username)
            if db_job is None:
                raise HTTPException(status_code=404, detail="Job not found")
            job_row = serialize_job_for_worker(db_job)
        try:
            result = await _worker_exec(username, "get_job_file", job_id=job_id,
                                        file_type=file_type, job=job_row)
            if "error" in result:
                raise HTTPException(status_code=result.get("status_code", 404), detail=result["error"])
            content = result.get("content")
            if content is None:
                raise HTTPException(status_code=404, detail=f"File not found: {file_type}")
            return PlainTextResponse(content)
        except HTTPException:
            raise
        except Exception as e:
            raise HTTPException(status_code=500, detail=str(e))

    def _convert_job(db_job: db.JobDB, service_url: str = None, files: dict = None,
                     phase: str = None) -> Job:
        """Convert a database JobDB to a Pydantic Job model.

        File-reading fields (service_url, phase, files) must be passed in
        pre-computed by the caller, since they require user-context file I/O.
        """
        return Job(
            id=db_job.id,
            app_url=db_job.app_url,
            app_name=db_job.app_name,
            name=db_job.name or f"{db_job.app_name} - {db_job.entry_point_name}",
            manifest_path=db_job.manifest_path,
            entry_point_id=db_job.entry_point_id,
            entry_point_name=db_job.entry_point_name,
            entry_point_type=db_job.entry_point_type,
            parameters=db_job.parameters,
            env_parameters=db_job.env_parameters,
            status=db_job.status,
            exit_code=db_job.exit_code,
            resources=db_job.resources,
            env=db_job.env,
            clean_env=db_job.clean_env,
            pre_run=db_job.pre_run,
            post_run=db_job.post_run,
            container=db_job.container,
            container_args=db_job.container_args,
            command=db_job.command,
            conda_env=db_job.conda_env,
            requirements=db_job.requirements,
            work_dir=db_job.work_dir,
            commit_sha=db_job.commit_sha,
            code_repo_url=db_job.code_repo_url,
            cluster_job_id=db_job.cluster_job_id,
            service_url=service_url,
            phase=phase,
            created_at=_ensure_utc(db_job.created_at),
            started_at=_ensure_utc(db_job.started_at),
            finished_at=_ensure_utc(db_job.finished_at),
            files=files,
        )

    @app.post("/api/auth/simple-login", include_in_schema=not settings.enable_okta_auth)
    async def simple_login_handler(request: Request, body: dict = Body(...)):
        """Handle the single-user password login"""
        if settings.enable_okta_auth:
            raise HTTPException(status_code=404, detail="Use OKTA authentication")

        # Parse JSON body
        password = body.get("password") or ""
        next_url = body.get("next", "/browse")

        # The lifespan generates a password when none is configured, so this
        # only trips for an app whose lifespan never ran: fail closed.
        if not settings.simple_auth_password or not secrets.compare_digest(
                password.encode(), settings.simple_auth_password.encode()):
            raise HTTPException(status_code=401, detail="Incorrect password")

        # Every request runs as the server's OS user, so the body carries no
        # username: a typed one could only split this user's DB rows from
        # the files they belong to.
        username = getpass.getuser()

        # Validate next_url to prevent open redirect vulnerabilities
        # Only allow relative URLs that start with /
        if not next_url.startswith("/"):
            next_url = "/browse"

        # Create session in database
        expires_at = datetime.now(UTC) + timedelta(hours=settings.session_expiry_hours)

        with db.get_db_session(settings.db_url) as session:
            user_session = db.create_session(
                session=session,
                username=username,
                email=None,  # No email for simple auth
                expires_at=expires_at,
                session_secret_key=settings.session_secret_key,
                okta_access_token=None,
                okta_id_token=None
            )
            session_id = user_session.session_id

        # Create JSON response with the next URL
        response = JSONResponse(content={"success": True, "username": username, "redirect": next_url})

        # Set session cookie
        auth.create_session_cookie(response, session_id, settings, request)

        logger.info(f"User {username} logged in via simple authentication")

        return response


    @app.post("/api/auth/test-login", include_in_schema=False)
    async def test_login(request: Request):
        """Create a session for automated testing. Requires test_api_key to be set in settings."""
        if not settings.test_api_key:
            raise HTTPException(status_code=404, detail="Not found")

        import secrets as _secrets
        api_key = request.headers.get("X-API-Key", "")
        if not api_key or not _secrets.compare_digest(api_key, settings.test_api_key):
            raise HTTPException(status_code=401, detail="Invalid API key")

        username = settings.test_login_username

        expires_at = datetime.now(UTC) + timedelta(hours=settings.session_expiry_hours)

        with db.get_db_session(settings.db_url) as session:
            user_session = db.create_session(
                session=session,
                username=username,
                email=None,
                expires_at=expires_at,
                session_secret_key=settings.session_secret_key,
                okta_access_token=None,
                okta_id_token=None
            )
            session_id = user_session.session_id

        response = JSONResponse(content={"success": True, "username": username})
        auth.create_session_cookie(response, session_id, settings, request)

        logger.info(f"User {username} logged in via test API key")

        return response


    # Return 404 error at /attributes.json
    # Required for Neuroglancer to be able to render N5 volumes
    @app.get("/attributes.json", include_in_schema=False)
    async def serve_attributes_json():
        raise HTTPException(status_code=404, detail="Not found")

    if settings.neuroglancer_url:
        ng_upstream = settings.neuroglancer_url.rstrip('/')

        @app.get("/neuroglancer", include_in_schema=False)
        async def neuroglancer_root():
            # NG's asset URLs are relative; they need the trailing slash.
            return RedirectResponse(url="/neuroglancer/")

        @app.get("/neuroglancer/{path:path}", include_in_schema=False)
        async def neuroglancer_passthrough(path: str = ""):
            # ponytail: dev-only GET passthrough of NG's static assets, no
            # streaming or caching; production serves NG from its reverse proxy.
            # `path` is decoded, so reject anything httpx would resolve outside
            # the configured prefix (dot segments) or into a query/fragment. No
            # '%' either: a still-encoded %2e%2e would be resolved upstream.
            if any(seg in ("..", ".") for seg in path.split("/")) or any(c in path for c in "?#%"):
                raise HTTPException(status_code=400, detail="Invalid file path")
            try:
                async with _ng_http_client() as client:
                    r = await client.get(f"{ng_upstream}/{path}")
            except httpx.HTTPError as e:
                raise HTTPException(status_code=502,
                                    detail=f"Could not reach Neuroglancer at {settings.neuroglancer_url}: {e}")
            headers = {k: r.headers[k] for k in _NG_FORWARDED_HEADERS if k in r.headers}
            return Response(content=r.content, status_code=r.status_code, headers=headers)

    # Serve SPA at /* for client-side routing
    # This must be the LAST route registered
    @app.get("/{full_path:path}", include_in_schema=False)
    async def serve_spa(full_path: str = ""):
        """Serve index.html for all SPA routes (client-side routing)"""
        # Don't serve SPA for API or files paths - those should 404 if not found
        if full_path and (full_path.startswith("api/") or full_path.startswith("files/")):
            raise HTTPException(status_code=404, detail="Not found")

        # append the full_path to the ui_dir and ensure it is within the ui_dir after resolving
        resolved_dir = os.path.normpath(ui_dir / full_path)
        # if the resolved_dir is outside of ui_dir, reject the request
        if not resolved_dir.startswith(str(ui_dir)):
            raise HTTPException(status_code=400, detail="Invalid file path")

        resolved_path = PathLib(resolved_dir)
        # Serve logo.svg and other root-level static files from ui directory
        if resolved_path.exists() and resolved_path.is_file():
            return FileResponse(resolved_path)

        # Otherwise serve index.html for SPA routing
        index_path = ui_dir / "index.html"
        if index_path.exists():
            # index.html is unhashed: without Cache-Control browsers apply
            # heuristic freshness and keep an index that references deleted
            # hashed bundles after a release. no-cache still allows a 304.
            return FileResponse(
                index_path, media_type="text/html", headers={"Cache-Control": "no-cache"}
            )
        raise HTTPException(status_code=404, detail="Not found")

    return app


app = create_app(get_settings())

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000, lifespan="on")
