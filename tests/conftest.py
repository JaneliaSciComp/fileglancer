import os
import shutil
import tempfile

import pytest


def _can_create_symlink():
    """Probe whether the current OS/user can create symlinks."""
    try:
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "target")
            with open(target, "w") as f:
                f.write("")
            os.symlink(target, os.path.join(tmp, "link"))
            return True
    except OSError:
        return False


# Skip markers for tests that require OS-specific features
requires_symlinks = pytest.mark.skipif(
    not _can_create_symlink(),
    reason="Creating symlinks not supported (requires admin privileges or Developer Mode on Windows)"
)

requires_ssh_keygen = pytest.mark.skipif(
    shutil.which("ssh-keygen") is None,
    reason="ssh-keygen not found on PATH"
)


@pytest.fixture(autouse=True)
def _no_local_config(tmp_path_factory, monkeypatch):
    """Read an empty config instead of whatever config.yaml sits in the checkout.

    Settings reads ./config.yaml by default, so a developer's local file would
    otherwise leak into every test that asserts a default. A test that needs a
    specific config sets FGC_CONFIG_FILE itself; its monkeypatch runs later
    and wins.
    """
    # Not tmp_path: tests use that as a file share root and list it.
    empty = tmp_path_factory.mktemp("config") / "empty.yaml"
    empty.write_text("")
    monkeypatch.setenv("FGC_CONFIG_FILE", str(empty))


@pytest.fixture(autouse=True)
def _clear_service_proxy_cache():
    """Drop the service-proxy resolution cache between tests.

    It is keyed by job id only — the proxy resolves before any user is known —
    so two tests that reuse an id would otherwise read each other's upstream.
    """
    from fileglancer.apps import serviceproxy
    serviceproxy.reset_resolve_metrics()
    yield
    serviceproxy.reset_resolve_metrics()


@pytest.fixture(autouse=True)
def _clear_fsp_caches():
    """Drop the file-share-path caches between tests.

    They are keyed by database URL, so tests can't read each other's shares,
    but a test that adds a share to its own database and reads it back would
    otherwise be racing the TTL. The in-process worker's Filestore cache is
    keyed by share name alone, so without clearing it a share called
    "tempdir" in one test would serve the next test's "tempdir" from a
    directory that no longer exists.
    """
    from fileglancer import database, worker_pool, user_worker
    database._fsp_cache.clear()
    worker_pool._fsp_row_cache.clear()
    user_worker._filestore_cache.clear()
    yield


def pytest_sessionstart(session):
    """
    Called after the Session object has been created and before performing collection
    and entering the run test loop.
    """
    os.environ['FGC_EXTERNAL_PROXY_URL'] = 'http://localhost/files'
    os.environ['FGC_USE_ACCESS_FLAGS'] = 'false'
    # Endpoint tests are single-user and run actions in-process; worker and
    # supervisor tests opt into embedded mode explicitly.
    os.environ['FGC_SUPERVISOR_MODE'] = 'inprocess'
    # Some tests run real git against github.com for a repo that does not
    # exist. Without this, git answers the auth challenge through the
    # developer's credential helper (a keychain pop-up on macOS).
    os.environ['GIT_CONFIG_GLOBAL'] = os.devnull
    os.environ['GIT_CONFIG_NOSYSTEM'] = '1'

def same_path(a: str, b: str) -> bool:
    """Compare two paths that should point at the same place.

    Windows reaches one directory by several spellings: backslash or forward
    slash separators, 8.3 short names (``RUNNER~1``) alongside long ones
    (``runneradmin``), and case-insensitively. The Fileglancer client
    deliberately normalizes separators to ``/``, so a literal comparison
    against ``os.path.join`` output fails on Windows with neither side being
    wrong.

    normcase lowercases and switches to the native separator on Windows and is
    a no-op on POSIX; realpath collapses 8.3 names and symlinks. Applied to
    both sides, so the comparison stays symmetric.
    """
    def norm(path: str) -> str:
        return os.path.normcase(os.path.realpath(path)).replace("\\", "/")

    return norm(a) == norm(b)
