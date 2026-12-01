"""Test the view_snapshots migration backfills one snapshot per existing View."""

import json
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, text

_ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture
def alembic_cfg(tmp_path, monkeypatch):
    url = f"sqlite:///{tmp_path / 'db.sqlite'}"
    monkeypatch.setenv("FILEGLANCER_MIGRATION_DB_URL", url)
    cfg = Config(str(_ROOT / "fileglancer" / "alembic.ini"))
    cfg.set_main_option("script_location", str(_ROOT / "fileglancer" / "alembic"))
    cfg.set_main_option("sqlalchemy.url", url)
    return cfg, url


def test_backfills_one_snapshot_per_view(alembic_cfg):
    cfg, url = alembic_cfg
    command.upgrade(cfg, "a7d3e9f1c204")
    state = {"layers": [{"name": "a"}, {"name": "b"}]}
    engine = create_engine(url)
    with engine.begin() as conn:
        conn.execute(text(
            "INSERT INTO views (id, short_key, read_key, edit_key, name, ng_state, sharing_mode, "
            "owner, created_at, updated_at) VALUES "
            "(1, 's', 'r', 'e', 'v', :s, 'read', 'alice', '2026-01-01 00:00:00', '2026-03-04 05:06:07')"),
            {"s": json.dumps(state)})
        conn.execute(text(
            "INSERT INTO view_layers (view_id, layer_index, fsp_name, path, broken) VALUES "
            "(1, 0, 'fsp', 'a.zarr', 0), (1, 1, 'fsp', 'b.zarr', 1)"))

    command.upgrade(cfg, "head")

    with engine.connect() as conn:
        snaps = conn.execute(text("SELECT id, view_id, key, name, ng_state, created_at FROM view_snapshots")).fetchall()
        live = conn.execute(text("SELECT COUNT(*) FROM view_layers WHERE snapshot_id IS NULL")).scalar()
        copies = conn.execute(text(
            "SELECT COUNT(*) FROM view_layers WHERE snapshot_id = :i AND view_id = 1"), {"i": snaps[0].id}).scalar()
        broken_copies = conn.execute(text(
            "SELECT COUNT(*) FROM view_layers WHERE snapshot_id IS NOT NULL AND broken = 1")).scalar()
        version = conn.execute(text("SELECT state_version FROM views")).scalar()
    engine.dispose()

    assert len(snaps) == 1
    assert snaps[0].name == "Saved 2026-03-04"
    assert json.loads(snaps[0].ng_state) == state
    assert snaps[0].created_at.startswith("2026-03-04 05:06:07")
    assert len(snaps[0].key) >= 12
    assert live == 2
    assert copies == 2
    assert broken_copies == 1
    assert version == 0


def test_downgrade_removes_snapshots(alembic_cfg):
    cfg, url = alembic_cfg
    command.upgrade(cfg, "head")
    command.downgrade(cfg, "a7d3e9f1c204")
    engine = create_engine(url)
    with engine.connect() as conn:
        tables = {r[0] for r in conn.execute(text("SELECT name FROM sqlite_master WHERE type='table'"))}
        view_cols = {r[1] for r in conn.execute(text("PRAGMA table_info(views)"))}
        layer_cols = {r[1] for r in conn.execute(text("PRAGMA table_info(view_layers)"))}
    engine.dispose()
    assert "view_snapshots" not in tables
    assert "state_version" not in view_cols and "snapshot_id" not in layer_cols
