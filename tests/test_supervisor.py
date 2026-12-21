"""Tests for the fileglancer-supervisor: protocol framing, pool policy,
worker lifecycle and the web-app client. No root needed: the supervisor
runs --unprivileged, so workers run as the test user.
"""

import getpass
import importlib.util
import os
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import asyncio
import time

import pytest

from fileglancer.supervisor import server as server_module
from fileglancer.supervisor.config import SupervisorConfig
from fileglancer.supervisor.protocol import (
    HEADER_FMT,
    HEADER_SIZE,
    ProtocolError,
    recv_msg,
    send_msg,
)
from fileglancer.supervisor.server import Supervisor
from fileglancer.supervisor.spawn import build_worker_env


def wait_for(predicate, timeout=10.0, interval=0.05):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return False


# ---------------------------------------------------------------------------
# Protocol framing
# ---------------------------------------------------------------------------

class TestProtocolFraming:

    def test_roundtrip(self):
        a, b = socket.socketpair()
        try:
            msg = {"op": "test", "value": 42, "nested": {"key": "val"}}
            send_msg(a, msg)
            result, fds = recv_msg(b)
            assert result == msg
            assert fds == []
        finally:
            a.close()
            b.close()

    def test_multiple_messages(self):
        a, b = socket.socketpair()
        try:
            for i in range(10):
                send_msg(a, {"seq": i})
            for i in range(10):
                result, _ = recv_msg(b)
                assert result == {"seq": i}
        finally:
            a.close()
            b.close()

    def test_large_message(self):
        a, b = socket.socketpair()
        try:
            # Larger than the socketpair buffer, so send runs concurrently.
            msg = {"data": "x" * 1_000_000}
            t = threading.Thread(target=send_msg, args=(a, msg))
            t.start()
            result, _ = recv_msg(b)
            t.join()
            assert result == msg
        finally:
            a.close()
            b.close()

    def test_partial_reads(self):
        """A frame trickling in a few bytes at a time is reassembled."""
        import json
        a, b = socket.socketpair()
        try:
            payload = json.dumps({"op": "slow"}).encode()
            frame = struct.pack(HEADER_FMT, len(payload)) + payload

            def dribble():
                for i in range(len(frame)):
                    a.sendall(frame[i:i + 1])
                    time.sleep(0.001)

            t = threading.Thread(target=dribble)
            t.start()
            result, _ = recv_msg(b)
            t.join()
            assert result == {"op": "slow"}
        finally:
            a.close()
            b.close()

    def test_clean_eof_returns_none(self):
        a, b = socket.socketpair()
        a.close()
        msg, fds = recv_msg(b)
        assert msg is None and fds == []
        b.close()

    def test_eof_mid_frame_raises(self):
        a, b = socket.socketpair()
        a.sendall(struct.pack(HEADER_FMT, 100) + b"partial")
        a.close()
        with pytest.raises(ConnectionError):
            recv_msg(b)
        b.close()

    def test_oversized_frame_rejected(self):
        a, b = socket.socketpair()
        a.sendall(struct.pack(HEADER_FMT, 2 ** 31))
        with pytest.raises(ProtocolError):
            recv_msg(b)
        a.close()
        b.close()

    def test_fd_passing(self, tmp_path):
        content = "hello from fd passing"
        path = tmp_path / "f.txt"
        path.write_text(content)
        a, b = socket.socketpair()
        try:
            fd = os.open(path, os.O_RDONLY)
            try:
                send_msg(a, {"type": "handle"}, fd=fd)
            finally:
                os.close(fd)
            msg, fds = recv_msg(b)
            assert msg == {"type": "handle"}
            assert len(fds) == 1
            with os.fdopen(fds[0]) as f:
                assert f.read() == content
        finally:
            a.close()
            b.close()


# ---------------------------------------------------------------------------
# Env allowlist (moved from test_worker.py)
# ---------------------------------------------------------------------------

class TestBuildWorkerEnv:
    """Worker environment is an allowlist: no server secret reaches the user."""

    def test_strips_all_fgc_variables(self):
        base = {
            "PATH": "/usr/bin",
            "FGC_DB_URL": "postgresql://admin:pw@db/fg",
            "FGC_SESSION_SECRET_KEY": "super-secret",
            "FGC_OKTA_CLIENT_SECRET": "okta-secret",
            "FGC_ATLASSIAN_TOKEN": "atlassian-secret",
            "fgc_test_api_key": "lowercase-secret",
        }
        env = build_worker_env(base, "/home/user", "INFO", 7)
        for key in list(env):
            assert not key.upper().startswith("FGC_") or key in (
                "FGC_LOG_LEVEL",
                "FGC_LOG_FORMAT",
                "FGC_WORKER_FD",
            ), f"secret leaked: {key}"
        # The specific secrets are gone regardless of case.
        assert "FGC_DB_URL" not in env
        assert "FGC_SESSION_SECRET_KEY" not in env
        assert "FGC_OKTA_CLIENT_SECRET" not in env
        assert "FGC_ATLASSIAN_TOKEN" not in env
        assert "fgc_test_api_key" not in env

    def test_drops_generic_deployment_secrets(self):
        # Non-FGC secrets that may sit in a server's environment must not reach
        # the user's worker either.
        base = {
            "PATH": "/usr/bin:/bin",
            "AWS_SECRET_ACCESS_KEY": "aws-secret",
            "AWS_SESSION_TOKEN": "aws-token",
            "GITHUB_TOKEN": "gh-secret",
            "DATABASE_URL": "postgres://u:pw@h/db",
            "MY_APP_CREDENTIALS": "creds",
        }
        env = build_worker_env(base, "/home/user", "INFO", 7)
        assert env["PATH"] == "/usr/bin:/bin"  # allowlisted, kept
        assert "AWS_SECRET_ACCESS_KEY" not in env
        assert "AWS_SESSION_TOKEN" not in env
        assert "GITHUB_TOKEN" not in env
        assert "DATABASE_URL" not in env
        assert "MY_APP_CREDENTIALS" not in env

    def test_preserves_allowlisted_and_sets_operational_vars(self):
        base = {
            "PATH": "/usr/bin:/bin",
            "LSF_ENVDIR": "/opt/lsf/conf",       # LSF_ prefix
            "LSB_JOBID": "42",                    # LSB_ prefix
            "SLURM_CONF": "/etc/slurm.conf",      # SLURM_ prefix
            "MODULEPATH": "/opt/modules",         # MODULE prefix
            "CONDA_EXE": "/opt/conda/bin/conda",  # CONDA_ prefix
            "APPTAINER_CACHEDIR": "/scratch/ac",  # APPTAINER_ prefix
            "LANG": "en_US.UTF-8",
            "LC_ALL": "en_US.UTF-8",              # LC_ prefix
            "SSH_AUTH_SOCK": "/tmp/ssh-agent.sock",
            "HTTPS_PROXY": "http://proxy:8080",
        }
        env = build_worker_env(base, "/home/alice", "DEBUG", 9)
        for key in base:
            assert key in env, f"{key} should be allowlisted"
        # Operational vars the worker needs are set explicitly.
        assert env["HOME"] == "/home/alice"
        assert env["FGC_LOG_LEVEL"] == "DEBUG"
        assert env["FGC_LOG_FORMAT"] == "text"
        assert env["FGC_WORKER_FD"] == "9"

    def test_passthrough_allows_site_specific_names_and_prefixes(self):
        base = {
            "PATH": "/usr/bin",
            "SITE_LICENSE_SERVER": "27000@lic",  # exact name
            "ACME_FOO": "a",                       # ACME_ prefix
            "ACME_BAR": "b",
            "OTHER_VAR": "dropped",
        }
        env = build_worker_env(
            base, "/home/user", "INFO", 7,
            passthrough=["SITE_LICENSE_SERVER", "ACME_"],
        )
        assert env["SITE_LICENSE_SERVER"] == "27000@lic"
        assert env["ACME_FOO"] == "a"
        assert env["ACME_BAR"] == "b"
        assert "OTHER_VAR" not in env  # not allowlisted, not in passthrough

    def test_passthrough_cannot_reintroduce_fgc_secrets(self):
        base = {"FGC_SESSION_SECRET_KEY": "super-secret"}
        env = build_worker_env(
            base, "/home/user", "INFO", 7,
            passthrough=["FGC_SESSION_SECRET_KEY", "FGC_"],
        )
        assert "FGC_SESSION_SECRET_KEY" not in env


# ---------------------------------------------------------------------------
# Import hygiene
# ---------------------------------------------------------------------------

def test_supervisor_imports_only_stdlib():
    """The privileged code must not drag in web dependencies (spec §5.1)."""
    code = (
        "import sys, fileglancer.supervisor.server, fileglancer.supervisor.config, "
        "fileglancer.supervisor.protocol, fileglancer.supervisor.spawn; "
        "bad=[m for m in sys.modules if m.split('.')[0] in "
        "{'fastapi','starlette','pydantic','sqlalchemy','loguru','yaml',"
        "'uvicorn','httpx','cachetools'}]; "
        "assert not bad, bad"
    )
    subprocess.run([sys.executable, "-c", code], check=True)


# ---------------------------------------------------------------------------
# Supervisor pool policy and worker lifecycle (real workers, no root)
# ---------------------------------------------------------------------------

@pytest.fixture
def sock_dir():
    """Short directory for unix sockets: tmp_path overflows sun_path on macOS."""
    with tempfile.TemporaryDirectory(prefix="fg") as d:
        yield d


@pytest.fixture
def run_supervisor(sock_dir):
    """Factory starting a Supervisor thread on a socket under sock_dir."""
    started = []

    def _start(**overrides):
        overrides.setdefault("socket_path", os.path.join(sock_dir, "sup.sock"))
        cfg = SupervisorConfig(unprivileged=True, log_level="DEBUG", **overrides)
        sup = Supervisor(cfg)
        t = threading.Thread(target=sup.run, daemon=True)
        t.start()
        # The socket file exists after bind() but refuses connections until
        # listen(); _listener is only set once both are done.
        assert wait_for(lambda: sup._listener is not None), "supervisor did not bind"
        started.append((sup, t))
        return cfg

    _start.started = started
    yield _start

    for sup, t in started:
        sup.stop()
        t.join(timeout=15)
        assert not t.is_alive(), "supervisor thread did not stop"


def connect(cfg):
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.connect(cfg.socket_path)
    sock.settimeout(60)
    send_msg(sock, {"op": "hello", "protocol": 1, "client": "test", "pid": os.getpid()})
    hello, _ = recv_msg(sock)
    assert hello["ok"]
    return sock, hello


def acquire(sock, user, timeout_ms=30000):
    send_msg(sock, {"op": "acquire", "kind": "worker", "user": user,
                    "timeout_ms": timeout_ms})
    return recv_msg(sock)


def get_status(sock):
    send_msg(sock, {"op": "status"})
    status, _ = recv_msg(sock)
    return status


def lease_socket(fds):
    sock = socket.socket(fileno=fds[0])
    for extra in fds[1:]:
        os.close(extra)
    sock.settimeout(60)
    return sock


class TestSupervisorLifecycle:

    def test_hello_reports_unprivileged(self, run_supervisor):
        cfg = run_supervisor()
        sock, hello = connect(cfg)
        assert hello["privileged"] is False
        assert hello["protocol"] == 1
        sock.close()

    def test_acquire_serve_execute_release_idle_cycle(self, run_supervisor):
        """The full §13 cycle, with the real fileglancer.user_worker module."""
        cfg = run_supervisor()
        sock, _ = connect(cfg)
        try:
            reply, fds = acquire(sock, getpass.getuser())
            assert reply["ok"], reply
            assert reply["lease"].startswith("L-")
            lease = lease_socket(fds)
            send_msg(lease, {"action": "get_profile", "file_share_paths": []})
            result, _ = recv_msg(lease)
            assert result["username"] == getpass.getuser()
            # The supervisor does not keep its copy of the worker's lease
            # socket once the worker has acknowledged it. This cannot show
            # that it held the copy until then: the bug that needs the hold
            # only occurs on macOS.
            sup = run_supervisor.started[0][0]
            assert wait_for(lambda: all(
                w.lease_end is None for ws in sup._workers.values() for w in ws))
            lease.close()
            # Worker reports idle once the lease socket closes.
            assert wait_for(lambda: any(
                w["state"] == "idle" for w in get_status(sock)["workers"]))
        finally:
            sock.close()

    def test_fd_passing_through_lease(self, run_supervisor, tmp_path):
        """open_file's fd arrives through the lease socket via SCM_RIGHTS."""
        content = "streamed through a lease"
        (tmp_path / "data.txt").write_text(content)
        fsp = {"zone": "t", "name": "leasefsp", "mount_path": str(tmp_path)}
        cfg = run_supervisor()
        sock, _ = connect(cfg)
        try:
            reply, fds = acquire(sock, getpass.getuser())
            assert reply["ok"], reply
            lease = lease_socket(fds)
            send_msg(lease, {"action": "open_file", "fsp_name": "leasefsp",
                             "subpath": "data.txt", "file_share_paths": [fsp]})
            result, rfds = recv_msg(lease)
            assert result["file_size"] == len(content)
            assert len(rfds) == 1
            with os.fdopen(rfds[0]) as f:
                assert f.read() == content
            lease.close()
        finally:
            sock.close()

    def test_two_leases_reuse_one_worker(self, run_supervisor):
        cfg = run_supervisor()
        sock, _ = connect(cfg)
        try:
            pids = []
            for _ in range(2):
                reply, fds = acquire(sock, getpass.getuser())
                assert reply["ok"], reply
                pids.append(reply["worker_pid"])
                lease = lease_socket(fds)
                send_msg(lease, {"action": "get_profile", "file_share_paths": []})
                result, _ = recv_msg(lease)
                assert "username" in result
                lease.close()
                assert wait_for(lambda: any(
                    w["state"] == "idle" for w in get_status(sock)["workers"]))
            assert pids[0] == pids[1]
        finally:
            sock.close()

    def test_workers_per_user_two_pids_third_queues_and_times_out(self, run_supervisor):
        cfg = run_supervisor(workers_per_user=2)
        sock, _ = connect(cfg)
        leases = []
        try:
            pids = set()
            for _ in range(2):
                reply, fds = acquire(sock, "alice")
                assert reply["ok"], reply
                pids.add(reply["worker_pid"])
                leases.append(lease_socket(fds))
            assert len(pids) == 2
            reply, fds = acquire(sock, "alice", timeout_ms=300)
            assert reply == {"ok": False, "code": "timeout",
                             "error": reply["error"]}
        finally:
            for lease in leases:
                lease.close()
            sock.close()

    def test_host_cap_evicts_lru_idle_worker_of_another_user(self, run_supervisor):
        cfg = run_supervisor(max_workers=1)
        sock, _ = connect(cfg)
        try:
            reply, fds = acquire(sock, "alice")
            assert reply["ok"], reply
            alice_pid = reply["worker_pid"]
            lease_socket(fds).close()
            assert wait_for(lambda: any(
                w["state"] == "idle" for w in get_status(sock)["workers"]))

            reply, fds = acquire(sock, "bob")
            assert reply["ok"], reply
            lease_socket(fds).close()
            status = get_status(sock)
            users = {w["user"] for w in status["workers"]}
            assert "bob" in users and "alice" not in users
            assert reply["worker_pid"] != alice_pid
        finally:
            sock.close()

    def test_capacity_when_nothing_is_idle(self, run_supervisor):
        cfg = run_supervisor(max_workers=1)
        sock, _ = connect(cfg)
        try:
            reply, fds = acquire(sock, "alice")
            assert reply["ok"], reply
            lease = lease_socket(fds)  # held: alice's worker stays busy
            reply, _ = acquire(sock, "bob", timeout_ms=30000)
            assert reply["ok"] is False
            assert reply["code"] == "capacity"
            lease.close()
        finally:
            sock.close()

    def test_rate_limited(self, run_supervisor):
        cfg = run_supervisor(spawn_rate=1)
        sock, _ = connect(cfg)
        try:
            reply, fds = acquire(sock, "alice")
            assert reply["ok"], reply
            lease_socket(fds).close()
            reply, _ = acquire(sock, "bob")
            assert reply == {"ok": False, "code": "rate_limited",
                             "error": reply["error"]}
        finally:
            sock.close()

    def test_idle_reaping(self, run_supervisor):
        cfg = run_supervisor(idle_timeout=0.5)
        sock, _ = connect(cfg)
        try:
            reply, fds = acquire(sock, "alice")
            assert reply["ok"], reply
            lease_socket(fds).close()
            assert wait_for(lambda: not get_status(sock)["workers"], timeout=15)
        finally:
            sock.close()

    def test_lease_max_seconds_kills_the_worker(self, run_supervisor):
        cfg = run_supervisor(lease_max_seconds=0.5)
        sock, _ = connect(cfg)
        try:
            reply, fds = acquire(sock, "alice")
            assert reply["ok"], reply
            lease = lease_socket(fds)
            # Hold the lease without using it; the supervisor's safety net
            # kills the worker and we see EOF on the lease socket.
            msg, _ = recv_msg(lease)
            assert msg is None
            assert wait_for(lambda: not get_status(sock)["workers"], timeout=15)
            lease.close()
        finally:
            sock.close()

    def test_client_disconnect_releases_lease(self, run_supervisor):
        cfg = run_supervisor()
        sock, _ = connect(cfg)
        watcher, _ = connect(cfg)
        try:
            reply, fds = acquire(sock, "alice")
            assert reply["ok"], reply
            lease = lease_socket(fds)
            # Simulate the client process dying: both its supervisor
            # connection and its lease fd close.
            sock.close()
            lease.close()
            assert wait_for(lambda: all(
                w["state"] == "idle" for w in get_status(watcher)["workers"]))
        finally:
            watcher.close()

    def test_worker_ignoring_eof_is_killed_after_grace(self, run_supervisor, monkeypatch):
        monkeypatch.setattr(server_module, "_DISCONNECT_GRACE", 0.3)
        # Short idle timeout only to shrink the reaper's polling interval.
        cfg = run_supervisor(idle_timeout=5.0)
        sock, _ = connect(cfg)
        watcher, _ = connect(cfg)
        try:
            reply, fds = acquire(sock, "alice")
            assert reply["ok"], reply
            lease = lease_socket(fds)
            # Drop only the supervisor connection, keeping the lease open: the
            # worker sees no EOF and stays busy, so after the grace period the
            # supervisor kills it (shutdown message, then signals).
            sock.close()
            assert wait_for(lambda: not get_status(watcher)["workers"], timeout=30)
            lease.close()
        finally:
            watcher.close()

    def test_worker_death_before_serving_gives_the_client_eof(self):
        """A worker that dies without acknowledging its lease must not leave
        the supervisor's copy of the lease socket holding the client's end open."""
        from types import SimpleNamespace
        sup = Supervisor(SupervisorConfig(socket_path="/nonexistent", unprivileged=True))
        control, worker_control = socket.socketpair()
        client_end, worker_end = socket.socketpair()
        process = SimpleNamespace(pid=1, returncode=1, wait=lambda timeout=None: 1)
        worker = server_module.Worker("alice", os.getuid(), process, control, None)
        worker.lease_end = worker_end
        del worker_end  # the supervisor's copy is now the only one
        client_end.settimeout(5)
        try:
            worker_control.close()  # the worker dies
            sup._worker_reader(worker)
            assert worker.lease_end is None
            assert client_end.recv(1) == b""
        finally:
            control.close()
            client_end.close()


class TestUserValidation:

    def _supervisor(self, **overrides):
        cfg = SupervisorConfig(socket_path="/nonexistent", unprivileged=True,
                               **overrides)
        return Supervisor(cfg)

    def test_regex_failure(self):
        sup = self._supervisor()
        code, _ = sup._validate_user("bad name!")
        assert code == "invalid_user"

    def test_unprivileged_skips_identity_rules(self):
        sup = self._supervisor()
        assert sup._validate_user("any.user") is None

    def _fake_pwd(self, monkeypatch, uid=2000, shell="/bin/bash", gid=2000):
        import types
        entry = types.SimpleNamespace(pw_uid=uid, pw_gid=gid, pw_shell=shell,
                                      pw_dir="/home/u", pw_name="u")

        class FakePwd:
            @staticmethod
            def getpwnam(name):
                if name == "known":
                    return entry
                raise KeyError(name)

        monkeypatch.setattr(server_module, "pwd", FakePwd)
        return entry

    def test_unknown_user(self, monkeypatch):
        self._fake_pwd(monkeypatch)
        sup = self._supervisor()
        sup.privileged = True
        code, _ = sup._validate_user("stranger")
        assert code == "invalid_user"

    def test_uid_below_minimum(self, monkeypatch):
        self._fake_pwd(monkeypatch, uid=500)
        sup = self._supervisor(min_uid=1000)
        sup.privileged = True
        code, _ = sup._validate_user("known")
        assert code == "invalid_user"

    def test_root_always_refused(self, monkeypatch):
        self._fake_pwd(monkeypatch, uid=0)
        sup = self._supervisor(min_uid=0)
        sup.privileged = True
        code, _ = sup._validate_user("known")
        assert code == "invalid_user"

    def test_denied_shell(self, monkeypatch):
        self._fake_pwd(monkeypatch, shell="/bin/false")
        sup = self._supervisor()
        sup.privileged = True
        code, _ = sup._validate_user("known")
        assert code == "invalid_user"

    def test_nologin_shell_allowed_by_default(self, monkeypatch):
        self._fake_pwd(monkeypatch, shell="/sbin/nologin")
        sup = self._supervisor()
        sup.privileged = True
        assert sup._validate_user("known") is None

    def test_allowed_group_denies_nonmember(self, monkeypatch):
        self._fake_pwd(monkeypatch)
        monkeypatch.setattr(server_module.os, "getgrouplist",
                            lambda user, gid: [gid])
        import types
        monkeypatch.setattr(server_module, "grp", types.SimpleNamespace(
            getgrnam=lambda name: types.SimpleNamespace(gr_gid=9999)))
        sup = self._supervisor(allowed_groups=["staff"])
        sup.privileged = True
        code, _ = sup._validate_user("known")
        assert code == "denied"

    def test_valid_user_passes(self, monkeypatch):
        self._fake_pwd(monkeypatch)
        sup = self._supervisor()
        sup.privileged = True
        assert sup._validate_user("known") is None


# ---------------------------------------------------------------------------
# SupervisedWorkerPool (web-app client) against an embedded supervisor
# ---------------------------------------------------------------------------

@pytest.fixture
def embedded_settings(tmp_path, sock_dir, monkeypatch):
    from fileglancer.settings import Settings
    from fileglancer import worker_pool as wp
    monkeypatch.setattr(wp, "_fetch_fsp_rows", lambda db_url: [
        {"zone": "t", "name": "poolfsp", "mount_path": str(tmp_path)}])
    return Settings(
        db_url="sqlite://",
        file_share_mounts=[],
        supervisor_mode="embedded",
        supervisor_socket=os.path.join(sock_dir, "embedded.sock"),
    )


class TestSupervisedWorkerPool:

    @pytest.mark.asyncio
    async def test_execute_and_fd_passing(self, embedded_settings, tmp_path):
        from fileglancer.worker_pool import SupervisedWorkerPool
        (tmp_path / "pool.txt").write_text("via the pool")
        pool = SupervisedWorkerPool(embedded_settings)
        await pool.start()
        try:
            assert pool.hello["privileged"] is False
            result = await pool.execute(getpass.getuser(), "get_profile")
            assert result["username"] == getpass.getuser()

            result = await pool.execute(getpass.getuser(), "open_file",
                                        fsp_name="poolfsp", subpath="pool.txt")
            fh = result.pop("_file_handle")
            assert fh.read().decode() == "via the pool"
            fh.close()
        finally:
            await pool.stop()

    @pytest.mark.asyncio
    async def test_create_policy_reaches_a_real_worker(self, embedded_settings, tmp_path):
        import stat
        from fileglancer.worker_pool import SupervisedWorkerPool
        old = os.umask(0o022)  # the supervisor child and its workers inherit this
        pool = SupervisedWorkerPool(embedded_settings)
        try:
            await pool.start()
            user = getpass.getuser()
            await pool.execute(user, "create_dir", fsp_name="poolfsp", subpath="plain")
            await pool.execute(user, "create_dir", fsp_name="poolfsp", subpath="shared",
                               create_policy="group-writable")
            assert stat.S_IMODE(os.stat(tmp_path / "plain").st_mode) == 0o755
            assert stat.S_IMODE(os.stat(tmp_path / "shared").st_mode) == 0o775
        finally:
            await pool.stop()
            os.umask(old)

    @pytest.mark.asyncio
    async def test_worker_error_translation(self, embedded_settings):
        from fileglancer.worker_pool import SupervisedWorkerPool, WorkerError
        pool = SupervisedWorkerPool(embedded_settings)
        await pool.start()
        try:
            with pytest.raises(WorkerError) as exc:
                await pool.execute(getpass.getuser(), "open_file",
                                   fsp_name="poolfsp", subpath="missing.txt")
            assert exc.value.status_code == 404
        finally:
            await pool.stop()

    @pytest.mark.asyncio
    async def test_lease_carries_consecutive_actions(self, embedded_settings):
        from fileglancer.worker_pool import SupervisedWorkerPool
        pool = SupervisedWorkerPool(embedded_settings)
        await pool.start()
        try:
            async with pool.lease(getpass.getuser()) as lease:
                r1 = await lease.execute("get_profile")
                r2 = await lease.execute("get_profile")
                assert r1["username"] == r2["username"]
        finally:
            await pool.stop()

    @pytest.mark.asyncio
    async def test_two_pools_share_one_embedded_supervisor(self, embedded_settings):
        """Two uvicorn-like processes (flock path) see one worker per user."""
        from fileglancer.worker_pool import SupervisedWorkerPool
        pool1 = SupervisedWorkerPool(embedded_settings)
        pool2 = SupervisedWorkerPool(embedded_settings)
        await pool1.start()
        await pool2.start()
        try:
            assert pool2._child is None  # second pool connected, didn't spawn
            user = getpass.getuser()
            await pool1.execute(user, "get_profile")
            await pool2.execute(user, "get_profile")
            status = await pool1.status()
            assert len([w for w in status["workers"] if w["user"] == user]) == 1
        finally:
            await pool2.stop()
            await pool1.stop()

    @pytest.mark.asyncio
    async def test_busy_user_does_not_block_other_users(self, embedded_settings):
        """An acquire parked behind alice's busy worker must not hold up bob."""
        from fileglancer.worker_pool import SupervisedWorkerPool, WorkerError
        settings = embedded_settings.model_copy(update={"supervisor_acquire_timeout": 3.0})
        pool = SupervisedWorkerPool(settings)
        await pool.start()
        try:
            async with pool.lease("alice"):
                async def alice_again():
                    with pytest.raises(WorkerError, match="timeout"):
                        async with pool.lease("alice"):
                            pass
                waiting = asyncio.create_task(alice_again())
                await asyncio.sleep(0.5)  # alice's second acquire is parked in the supervisor
                t0 = time.monotonic()
                async with pool.lease("bob"):
                    pass
                assert time.monotonic() - t0 < 1.5
                await waiting
        finally:
            await pool.stop()

    @pytest.mark.asyncio
    async def test_dataserver_socket_is_cached_briefly(self, embedded_settings, monkeypatch):
        from fileglancer.worker_pool import SupervisedWorkerPool
        pool = SupervisedWorkerPool(embedded_settings)
        await pool.start()
        try:
            calls = []
            monkeypatch.setattr(pool, "_acquire_dataserver_blocking",
                                lambda sock, user: calls.append(user) or {"ok": True, "socket": f"/zb-{user}", "pid": 1})
            assert await pool.dataserver("alice") == "/zb-alice"
            assert await pool.dataserver("alice") == "/zb-alice"
            assert await pool.dataserver("bob") == "/zb-bob"
            assert calls == ["alice", "bob"]
            pool._dataserver_cache["alice"] = ("/zb-alice", 0.0)  # expired
            await pool.dataserver("alice")
            assert calls == ["alice", "bob", "alice"]
        finally:
            await pool.stop()

    @pytest.mark.asyncio
    async def test_acquire_after_supervisor_death_is_503(self, embedded_settings):
        from fileglancer.worker_pool import SupervisedWorkerPool, WorkerDead
        pool = SupervisedWorkerPool(embedded_settings)
        await pool.start()
        try:
            pool._child.kill()
            pool._child.wait()
            with pytest.raises(WorkerDead):
                await pool.execute(getpass.getuser(), "get_profile")
        finally:
            await pool.stop()


def test_access_flags_with_unprivileged_supervisor_fails_startup(tmp_path, sock_dir):
    """use_access_flags=true + a supervisor that reports privileged=false
    must fail app startup with a message naming the socket and mode."""
    from fastapi.testclient import TestClient
    from fileglancer.server import create_app
    from fileglancer.settings import Settings

    settings = Settings(
        db_url=f"sqlite:///{tmp_path / 'test.db'}",
        file_share_mounts=[],
        use_access_flags=True,
        enable_okta_auth=True,
        okta_domain="okta.example.com",
        okta_client_id="id",
        okta_client_secret="secret",
        cluster={"executor": "lsf"},
        supervisor_mode="embedded",
        supervisor_socket=os.path.join(sock_dir, "sup.sock"),
    )
    app = create_app(settings)
    with pytest.raises(RuntimeError, match="privileged"):
        with TestClient(app):
            pass


# ---------------------------------------------------------------------------
# Data servers (zarrbridge)
# ---------------------------------------------------------------------------

needs_zarrbridge = pytest.mark.skipif(
    importlib.util.find_spec("zarrbridge") is None, reason="zarrbridge not installed")


def acquire_dataserver(sock, user):
    send_msg(sock, {"op": "acquire", "kind": "dataserver", "user": user})
    reply, fds = recv_msg(sock)
    assert not fds
    return reply


@pytest.fixture
def tiny_tiff(tmp_path):
    import numpy as np
    import tifffile
    path = tmp_path / "tiny.tif"
    tifffile.imwrite(path, np.arange(64 * 64, dtype=np.uint16).reshape(64, 64))
    return path


@needs_zarrbridge
class TestDataServer:

    def test_acquire_spawns_once_and_serves_virtual_zarr(self, run_supervisor, tiny_tiff):
        import httpx
        from fileglancer.supervisor.spawn import DATASERVER_HEADER
        cfg = run_supervisor()
        sock, _ = connect(cfg)
        user = getpass.getuser()

        reply = acquire_dataserver(sock, user)
        assert reply["ok"], reply
        assert os.path.exists(reply["socket"])
        again = acquire_dataserver(sock, user)
        assert again["pid"] == reply["pid"], "second acquire must reuse the process"

        client = httpx.Client(transport=httpx.HTTPTransport(uds=reply["socket"]),
                              base_url="http://zarrbridge", timeout=60)
        headers = {DATASERVER_HEADER: str(tiny_tiff)}
        meta = client.get("/zarr.json", headers=headers)
        assert meta.status_code == 200
        assert meta.json()["attributes"]["ome"]["multiscales"]
        chunk = client.get("/0/c/0/0", headers=headers)
        assert chunk.status_code == 200 and chunk.headers["x-zarrbridge-source"] == "native"
        status = client.get("/_status", headers=headers).json()
        assert status["classification"] == "servable"
        assert client.get("/zarr.json").status_code == 400, "header is required"

        st = get_status(sock)
        assert [d["user"] for d in st["dataservers"]] == [user]
        assert st["spawns_total"] == 1
        sock.close()

    def test_idle_dataserver_is_reaped(self, run_supervisor):
        cfg = run_supervisor(idle_timeout=0.5)
        sock, _ = connect(cfg)
        reply = acquire_dataserver(sock, getpass.getuser())
        assert reply["ok"], reply
        assert wait_for(lambda: not get_status(sock)["dataservers"], timeout=15)
        assert not os.path.exists(reply["socket"])
        # A later acquire respawns transparently.
        again = acquire_dataserver(sock, getpass.getuser())
        assert again["ok"] and again["pid"] != reply["pid"]
        sock.close()

    def test_dead_dataserver_is_respawned(self, run_supervisor):
        import signal
        cfg = run_supervisor()
        sock, _ = connect(cfg)
        reply = acquire_dataserver(sock, getpass.getuser())
        assert reply["ok"], reply
        os.kill(reply["pid"], signal.SIGKILL)
        assert wait_for(lambda: not get_status(sock)["dataservers"], timeout=15)
        again = acquire_dataserver(sock, getpass.getuser())
        assert again["ok"] and again["pid"] != reply["pid"]
        sock.close()

    def test_dataservers_are_capped(self, run_supervisor):
        sock, _ = connect(run_supervisor(max_workers=1))
        assert acquire_dataserver(sock, "alice")["ok"]
        assert acquire_dataserver(sock, "bob")["code"] == "capacity"
        sock.close()

    def test_dataserver_spawns_are_rate_limited(self, run_supervisor):
        sock, _ = connect(run_supervisor(spawn_rate=1))
        assert acquire_dataserver(sock, "alice")["ok"]
        assert acquire_dataserver(sock, "bob")["code"] == "rate_limited"
        sock.close()

    def test_unsupported_kind_still_refused(self, run_supervisor):
        cfg = run_supervisor()
        sock, _ = connect(cfg)
        send_msg(sock, {"op": "acquire", "kind": "printer", "user": getpass.getuser()})
        reply, _ = recv_msg(sock)
        assert reply["code"] == "unsupported_kind"
        sock.close()


def test_privileged_child_starts_in_home_after_the_uid_switch(tmp_path):
    """Popen starts in "/", and the child itself changes to $HOME."""
    from fileglancer.supervisor.spawn import _in_home

    cmd = [sys.executable, "-c", "import os; print(os.getcwd())"]
    assert _in_home(cmd, privileged=False) == cmd
    out = subprocess.run(_in_home(cmd, privileged=True), cwd="/",
                         env={"HOME": str(tmp_path)}, capture_output=True,
                         text=True, check=True).stdout.strip()
    assert out == str(tmp_path)
