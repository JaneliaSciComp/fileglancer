"""The scratch-View purge starts only after a successful schema upgrade."""

import threading

import pytest
from fastapi.testclient import TestClient

import fileglancer.database
from fileglancer.server import create_app
from fileglancer.settings import Settings


@pytest.fixture
def purge_called(monkeypatch):
    called = threading.Event()

    def fake_purge(session, now=None):
        called.set()
        return 0

    monkeypatch.setattr(fileglancer.database, "purge_expired_scratch_views", fake_purge)
    return called


def _start(monkeypatch, upgraded: bool):
    monkeypatch.setattr(fileglancer.database, "initialize_database", lambda db_url: upgraded)
    settings = Settings(db_url="sqlite://", file_share_mounts=[], cli_mode=True)
    return TestClient(create_app(settings))  # as a context manager it runs the lifespan


def test_purge_starts_after_a_successful_upgrade(monkeypatch, purge_called):
    with _start(monkeypatch, upgraded=True):
        assert purge_called.wait(5)


def test_purge_does_not_start_after_a_failed_upgrade(monkeypatch, purge_called):
    # A half-applied migration can leave Views without their snapshot rows,
    # and the purge would then delete every old one.
    with _start(monkeypatch, upgraded=False):
        assert not purge_called.wait(1)


def test_run_alembic_upgrade_reports_a_failed_upgrade(monkeypatch):
    import alembic.command

    def fail(cfg, revision):
        raise RuntimeError("backfill failed")

    monkeypatch.setattr(alembic.command, "upgrade", fail)
    monkeypatch.setattr(fileglancer.database, "_migrations_run", False)
    monkeypatch.setattr(fileglancer.database, "_migrations_ok", False)
    assert fileglancer.database.run_alembic_upgrade("sqlite://") is False
    # A second call (the run is cached) reports the same result.
    assert fileglancer.database.run_alembic_upgrade("sqlite://") is False
