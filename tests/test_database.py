import json
import tempfile
import os
import shutil
from datetime import datetime, timedelta, UTC
from unittest.mock import patch, MagicMock

import pytest
import pandas as pd
from conftest import requires_symlinks
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from fileglancer.database import *
from fileglancer.database import _find_best_fsp_match, _fsp_cache
from fileglancer.model import FileSharePath
from fileglancer.utils import slugify_path

def create_file_share_path_dicts(df):
    """Helper function to create file share path dictionaries from DataFrame"""
    return [{
        'name': slugify_path(row.linux_path),
        'zone': row.lab,
        'group': row.group,
        'storage': row.storage,
        'mount_path': row.linux_path,
        'mac_path': row.mac_path,
        'windows_path': row.windows_path,
        'linux_path': row.linux_path,
    } for row in df.itertuples(index=False)]

@pytest.fixture
def temp_dir():
    temp_dir = tempfile.mkdtemp()
    print(f"Created temp directory: {temp_dir}")
    yield temp_dir
    # Clean up the temp directory
    print(f"Cleaning up temp directory: {temp_dir}")
    shutil.rmtree(temp_dir)


@pytest.fixture
def db_session(temp_dir):
    """Create a test database session"""

    # Mock get_settings to return empty file_share_mounts for database tests
    from fileglancer.settings import get_settings, Settings
    import fileglancer.database

    original_get_settings = get_settings

    test_settings = Settings(file_share_mounts=[])
    fileglancer.database.get_settings = lambda: test_settings

    # Create temp directory for test database
    db_path = os.path.join(temp_dir, "test.db")

    engine = create_engine(f"sqlite:///{db_path}")
    Session = sessionmaker(bind=engine)
    session = Session()
    Base.metadata.create_all(engine)
    yield session

    # Clean up after each test
    try:
        session.query(FileSharePathDB).delete()
        session.query(LastRefreshDB).delete()
        session.query(UserPreferenceDB).delete()
        session.query(CloudBucketDB).delete()
        session.query(ProxiedPathDB).delete()
        session.commit()
    finally:
        session.close()
        engine.dispose()

    # Restore original get_settings
    fileglancer.database.get_settings = original_get_settings


@pytest.fixture
def fsp(db_session, temp_dir):
    fsp = FileSharePathDB(
        name="tempdir", 
        zone="testzone", 
        group="testgroup", 
        storage="local", 
        mount_path=temp_dir, 
        mac_path="smb://tempdir/test/path", 
        windows_path="\\\\tempdir\\test\\path", 
        linux_path="/tempdir/test/path"
    )
    db_session.add(fsp)
    db_session.commit()
    yield fsp
    db_session.query(FileSharePathDB).delete()
    db_session.commit()
    db_session.close()


def test_file_share_paths_are_served_from_cache(db_session):
    """Repeat reads come from the cache, so changes lag by up to the TTL."""
    db_session.add(FileSharePathDB(
        name="s1", zone="z", group="g", storage="local", mount_path="/s1"))
    db_session.commit()
    assert [p.name for p in get_file_share_paths(db_session)] == ["s1"]

    # Row deleted underneath: still served from the cache until it expires.
    db_session.query(FileSharePathDB).delete()
    db_session.commit()
    assert [p.name for p in get_file_share_paths(db_session)] == ["s1"]

    _fsp_cache.clear()
    assert get_file_share_paths(db_session) == []


def test_file_share_path_cache_is_keyed_by_database(db_session, temp_dir):
    """A second database in the same process must not see the first's shares."""
    db_session.add(FileSharePathDB(
        name="first", zone="z", group="g", storage="local", mount_path="/first"))
    db_session.commit()
    assert [p.name for p in get_file_share_paths(db_session)] == ["first"]

    other_engine = create_engine(f"sqlite:///{os.path.join(temp_dir, 'other.db')}")
    Base.metadata.create_all(other_engine)
    other_session = sessionmaker(bind=other_engine)()
    try:
        other_session.add(FileSharePathDB(
            name="second", zone="z", group="g", storage="local", mount_path="/second"))
        other_session.commit()
        assert [p.name for p in get_file_share_paths(other_session)] == ["second"]
        assert [p.name for p in get_file_share_paths(db_session)] == ["first"]
    finally:
        other_session.close()
        other_engine.dispose()


def test_user_preferences(db_session):
    # Test setting preferences
    test_value = {"setting": "test"}
    set_user_preference(db_session, "testuser", "test_key", test_value)
    
    # Test getting preference
    pref = get_user_preference(db_session, "testuser", "test_key")
    assert pref == test_value
    
    # Test getting non-existent preference
    pref = get_user_preference(db_session, "testuser", "nonexistent")
    assert pref is None
    
    # Test updating preference
    new_value = {"setting": "updated"}
    set_user_preference(db_session, "testuser", "test_key", new_value)
    pref = get_user_preference(db_session, "testuser", "test_key")
    assert pref == new_value
    
    # Test getting all preferences
    all_prefs = get_all_user_preferences(db_session, "testuser")
    assert len(all_prefs) == 1
    assert all_prefs["test_key"] == new_value

    # Test deleting preference
    delete_user_preference(db_session, "testuser", "test_key")
    pref = get_user_preference(db_session, "testuser", "test_key")
    assert pref is None


def test_get_active_jobs_treats_non_terminal_statuses_as_active(db_session):
    job_ids_by_status = {}
    for status in [
        "PENDING",
        "RUNNING",
        "UNKNOWN",
        "SUSPENDED",
        "DONE",
        "FAILED",
        "KILLED",
    ]:
        job = create_job(
            db_session,
            "testuser",
            "https://github.com/owner/repo",
            "App",
            "run",
            "Run",
            {},
        )
        update_job_status(db_session, job.id, status)
        job_ids_by_status[status] = job.id

    active = get_active_jobs(db_session)

    assert {job.id for job in active} == {
        job_ids_by_status["PENDING"],
        job_ids_by_status["RUNNING"],
        job_ids_by_status["UNKNOWN"],
        job_ids_by_status["SUSPENDED"],
    }


def test_status_updated_at_tracks_status_changes(db_session):
    job = create_job(
        db_session, "testuser", "https://github.com/owner/repo",
        "App", "run", "Run", {},
    )
    # Set on create.
    assert job.status_updated_at is not None
    created_stamp = job.status_updated_at

    # A real status change advances the timestamp.
    update_job_status(db_session, job.id, "RUNNING")
    db_session.refresh(job)
    running_stamp = job.status_updated_at
    assert running_stamp >= created_stamp

    # A no-op update (same status) leaves it untouched, so it marks entry into
    # the current state rather than the most recent poll.
    update_job_status(db_session, job.id, "RUNNING")
    db_session.refresh(job)
    assert job.status_updated_at == running_stamp


def test_create_job_defaults_name_from_app_and_entry_point(db_session):
    job = create_job(
        db_session, "testuser", "https://github.com/owner/repo",
        "My App", "run", "Run Thing", {},
    )
    assert job.name == "My App - Run Thing"


def test_create_job_keeps_explicit_name(db_session):
    job = create_job(
        db_session, "testuser", "https://github.com/owner/repo",
        "My App", "run", "Run Thing", {}, name="Custom Name",
    )
    assert job.name == "Custom Name"


def test_create_job_blank_name_falls_back_to_default(db_session):
    job = create_job(
        db_session, "testuser", "https://github.com/owner/repo",
        "My App", "run", "Run Thing", {}, name="   ",
    )
    assert job.name == "My App - Run Thing"


def test_update_job_sets_name(db_session):
    job = create_job(
        db_session, "testuser", "https://github.com/owner/repo",
        "My App", "run", "Run Thing", {},
    )
    updated = update_job(db_session, job.id, "testuser", "Renamed")
    assert updated is not None
    assert updated.name == "Renamed"
    assert get_job(db_session, job.id, "testuser").name == "Renamed"


def test_update_job_wrong_user_returns_none(db_session):
    job = create_job(
        db_session, "testuser", "https://github.com/owner/repo",
        "My App", "run", "Run Thing", {},
    )
    assert update_job(db_session, job.id, "someone_else", "Renamed") is None


def test_create_proxied_path(db_session, fsp):
    # Test creating a new proxied path
    username = "testuser"
    sharing_name = "path"
    fsp_name = fsp.name
    path = "test/path"
    # Create temp directory in fsp_mouth_path
    test_path = os.path.join(fsp.mount_path, path)
    os.makedirs(test_path, exist_ok=True)
    proxied_path = create_proxied_path(db_session, username, sharing_name, fsp_name, path)
    
    assert proxied_path.username == username
    assert proxied_path.sharing_name == sharing_name
    assert proxied_path.sharing_key is not None


def test_get_proxied_path_by_sharing_key(db_session, fsp):
    # Test retrieving a proxied path by sharing key
    username = "testuser"
    sharing_name = "path"
    fsp_name = fsp.name
    path = "test/path"
    # Create temp directory in fsp_mouth_path
    test_path = os.path.join(fsp.mount_path, path)
    os.makedirs(test_path, exist_ok=True)
    created_path = create_proxied_path(db_session, username, sharing_name, fsp_name, path)
    
    retrieved_path = get_proxied_path_by_sharing_key(db_session, created_path.sharing_key)
    assert retrieved_path is not None
    assert retrieved_path.sharing_key == created_path.sharing_key


def test_update_proxied_path(db_session, fsp):
    # Test updating a proxied path
    username = "testuser"
    sharing_name = "path"
    fsp_name = fsp.name
    path = "test/path"
    # Create temp directory in fsp_mouth_path
    test_path = os.path.join(fsp.mount_path, path)
    os.makedirs(test_path, exist_ok=True)
    created_path = create_proxied_path(db_session, username, sharing_name, fsp_name, path)
    
    new_sharing_name = "/new/test/path"
    updated_path = update_proxied_path(db_session, username, created_path.sharing_key, new_sharing_name=new_sharing_name)
    assert updated_path.sharing_name == new_sharing_name


def test_delete_proxied_path(db_session, fsp):
    # Test deleting a proxied path
    username = "testuser"
    sharing_name = "path"
    fsp_name = fsp.name
    path = "test/path"
    # Create temp directory in fsp_mouth_path
    test_path = os.path.join(fsp.mount_path, path)
    os.makedirs(test_path, exist_ok=True)
    created_path = create_proxied_path(db_session, username, sharing_name, fsp_name, path)
    
    delete_proxied_path(db_session, username, created_path.sharing_key)
    deleted_path = get_proxied_path_by_sharing_key(db_session, created_path.sharing_key)
    assert deleted_path is None


def test_create_and_get_view(db_session):
    layers = [
        {"data_link_id": None, "layer_index": 0, "channel": "Ch0", "opts": {"color": "red"}},
        {"data_link_id": None, "layer_index": 1, "channel": None, "opts": None},
    ]
    view = create_view(
        db_session,
        username="testuser",
        name="seed6 overlay",
        ng_state={"layers": []},
        layers=layers,
        sharing_mode="read",
    )
    assert view.short_key is not None
    assert view.read_key is not None
    assert view.edit_key is not None
    assert view.short_key != view.read_key != view.edit_key
    assert view.owner == "testuser"
    assert view.sharing_mode == "read"

    fetched = get_view_by_short_key(db_session, view.short_key)
    assert fetched is not None
    assert fetched.name == "seed6 overlay"
    assert len(fetched.layers) == 2
    assert {l.layer_index for l in fetched.layers} == {0, 1}
    assert fetched.layers[0].channel == "Ch0"
    assert fetched.layers[0].broken is False


def test_get_views_and_read_key(db_session):
    v1 = create_view(db_session, "u", "one", {"layers": []}, [], "read")
    v2 = create_view(db_session, "u", "two", {"layers": []}, [], "private")
    create_view(db_session, "other", "three", {"layers": []}, [], "read")

    mine = get_views(db_session, "u")
    assert [v.name for v in mine] == ["two", "one"]  # newest first

    assert get_view_by_read_key(db_session, v1.read_key).short_key == v1.short_key
    assert get_view_by_read_key(db_session, "nope") is None
    assert v2.sharing_mode == "private"


def test_update_and_delete_view(db_session):
    layers = [{"data_link_id": None, "layer_index": 0, "channel": None, "opts": None}]
    v = create_view(db_session, "u", "before", {"layers": [1]}, layers, "read")
    view_id = v.id
    updated = update_view(db_session, v, name="after", ng_state={"layers": [2], "title": "x"})
    assert updated.name == "after"
    assert updated.ng_state == {"layers": [2]}  # injected title stripped

    assert db_session.query(ViewLayerDB).filter_by(view_id=view_id).count() == 1
    assert delete_view(db_session, "u", v.short_key) == 1
    assert get_view_by_short_key(db_session, v.short_key) is None
    assert db_session.query(ViewLayerDB).filter_by(view_id=view_id).count() == 0


def test_get_views_for_data_link(db_session):
    layers = [
        {"data_link_id": 42, "layer_index": 0, "channel": None, "opts": None},
        {"data_link_id": 42, "layer_index": 1, "channel": "Ch1", "opts": None},
    ]
    v = create_view(db_session, "u", "linked", {"layers": []}, layers, "read")
    create_view(db_session, "u", "unlinked", {"layers": []}, [], "read")

    dependents = get_views_for_data_link(db_session, 42)
    assert [d.short_key for d in dependents] == [v.short_key]  # distinct: one entry despite two matching layers
    assert get_views_for_data_link(db_session, 999) == []


def test_mark_view_layers_broken(db_session):
    layers = [
        {"data_link_id": 7, "layer_index": 0, "channel": None, "opts": None},
        {"data_link_id": 7, "layer_index": 1, "channel": "Ch1", "opts": None},
        {"data_link_id": 8, "layer_index": 2, "channel": None, "opts": None},
    ]
    v = create_view(db_session, "u", "mixed", {"layers": []}, layers, "read")

    updated = mark_view_layers_broken(db_session, 7)
    assert updated == 2

    db_session.refresh(v)
    by_index = {l.layer_index: l for l in v.layers}
    assert by_index[0].data_link_id is None and by_index[0].broken is True
    assert by_index[1].data_link_id is None and by_index[1].broken is True
    # the data_link_id=8 layer is untouched
    assert by_index[2].data_link_id == 8 and by_index[2].broken is False
    # the View itself still exists
    assert get_view_by_short_key(db_session, v.short_key) is not None


def test_view_layers_keep_source_after_broken(db_session):
    layers = [
        {"data_link_id": 5, "layer_index": 0, "channel": None, "opts": None,
         "fsp_name": "scratch", "path": "/data/img.zarr"},
    ]
    v = create_view(db_session, "u", "src", {"layers": []}, layers, "read")
    layer = get_view_by_short_key(db_session, v.short_key).layers[0]
    assert layer.fsp_name == "scratch"
    assert layer.path == "/data/img.zarr"

    mark_view_layers_broken(db_session, 5)
    db_session.refresh(v)
    layer = v.layers[0]
    assert layer.broken is True and layer.data_link_id is None
    # Source survives the break so a broken View can be restored later.
    assert layer.fsp_name == "scratch"
    assert layer.path == "/data/img.zarr"


def test_get_views_for_data_link_owner_filter(db_session):
    layer = [{"data_link_id": 11, "layer_index": 0, "channel": None, "opts": None}]
    mine = create_view(db_session, "me", "mine", {"layers": []}, layer, "read")
    create_view(db_session, "other", "theirs", {"layers": []}, layer, "read")

    # unfiltered: both owners' views
    all_deps = get_views_for_data_link(db_session, 11)
    assert {v.owner for v in all_deps} == {"me", "other"}
    # owner-scoped: only mine
    mine_only = get_views_for_data_link(db_session, 11, owner="me")
    assert [v.short_key for v in mine_only] == [mine.short_key]


def test_view_pydantic_from_orm(db_session):
    from fileglancer.model import View
    layers = [{"data_link_id": 7, "layer_index": 0, "channel": "Ch0", "opts": None}]
    view_db = create_view(db_session, "u", "demo", {"layers": []}, layers, "read")

    model = View.model_validate(view_db)
    assert model.short_key == view_db.short_key
    assert model.read_key == view_db.read_key
    assert model.name == "demo"
    assert model.sharing_mode == "read"
    assert len(model.layers) == 1
    assert model.layers[0].channel == "Ch0"
    assert model.layers[0].broken is False
    # edit_key must NOT be exposed in read-only scope
    assert not hasattr(model, "edit_key")


def test_create_proxied_path_for_file(db_session, fsp):
    """Regression: create_proxied_path should succeed for a file path (not 500 on os.listdir)."""
    username = "testuser"
    sharing_name = "file_link"
    fsp_name = fsp.name
    # Create a real file inside the fsp mount path
    file_path = os.path.join(fsp.mount_path, "testfile.txt")
    with open(file_path, "w") as f:
        f.write("hello")
    proxied_path = create_proxied_path(db_session, username, sharing_name, fsp_name, "testfile.txt")
    assert proxied_path.username == username
    assert proxied_path.sharing_name == sharing_name
    assert proxied_path.sharing_key is not None
    assert proxied_path.path == "testfile.txt"


def test_validate_proxied_path_rejects_unknown_fsp(db_session, fsp):
    """_validate_proxied_path should raise ValueError for an unknown file share path."""
    from fileglancer.database import _validate_proxied_path
    with pytest.raises(ValueError, match="does not exist"):
        _validate_proxied_path(db_session, "no_such_fsp", "some/path")


def test_validate_proxied_path_does_not_check_filesystem(db_session, fsp):
    """_validate_proxied_path must NOT touch the filesystem.

    Per-user filesystem access is validated by the user worker (running as the
    real user), not here in the server process. So validation must succeed even
    for a path that does not exist from the server's point of view; otherwise
    the server's identity (which may lack the user's group memberships) would
    wrongly reject paths the user can legitimately access.
    """
    from fileglancer.database import _validate_proxied_path
    # Path does not exist on disk, but validation only checks the FSP exists.
    _validate_proxied_path(db_session, fsp.name, "no_such_file_or_dir.txt")


@pytest.mark.skipif(
    hasattr(os, "geteuid") and os.geteuid() == 0,
    reason="root bypasses directory read permissions, so the check cannot be exercised",
)
def test_create_proxied_path_for_unreadable_directory(db_session, fsp):
    """Regression: create a data link for a directory the server process cannot read.

    Reproduces the production bug where creating a link to a group-readable but
    not world-readable directory failed with "is not accessible" because the
    server process ran ``os.listdir`` under its own identity. With the
    filesystem check removed from the DB layer, creation must succeed; access is
    validated by the user worker as the real user.

    Here we use a 0o000 directory to make the running (non-root) process unable
    to ``listdir`` it -- the same failure mode the old code raised on.
    """
    unreadable = os.path.join(fsp.mount_path, "unreadable_dir")
    os.makedirs(unreadable, exist_ok=True)
    os.chmod(unreadable, 0o000)
    try:
        proxied_path = create_proxied_path(
            db_session, "testuser", "unreadable_link", fsp.name, "unreadable_dir"
        )
        assert proxied_path.path == "unreadable_dir"
        assert proxied_path.sharing_key is not None
    finally:
        # Restore permissions so the temp dir can be cleaned up.
        os.chmod(unreadable, 0o755)


@requires_symlinks
def test_create_proxied_path_accepts_symlink(db_session, fsp):
    """create_proxied_path should create a data link for a symlink to a valid target."""
    target_path = os.path.join(fsp.mount_path, "real.txt")
    with open(target_path, "w") as f:
        f.write("data")
    symlink_path = os.path.join(fsp.mount_path, "alias.txt")
    os.symlink(target_path, symlink_path)
    proxied_path = create_proxied_path(db_session, "testuser", "alias_link", fsp.name, "alias.txt")
    assert proxied_path.path == "alias.txt"
    assert proxied_path.sharing_key is not None


def test_create_proxied_path_with_home_dir(db_session, temp_dir):
    """Test creating a proxied path with ~/ home directory mount path"""
    # Create a file share path using ~/ which should expand to current user's home
    home_fsp = FileSharePathDB(
        name="home",
        zone="testzone",
        group="testgroup",
        storage="home",
        mount_path="~/",  # Use tilde path
        mac_path="~/",
        windows_path="~/",
        linux_path="~/"
    )
    db_session.add(home_fsp)
    db_session.commit()

    # Create a test directory in the actual home directory
    import os
    home_dir = os.path.expanduser("~/")
    test_subpath = "test_fileglancer_proxied_path"
    test_path = os.path.join(home_dir, test_subpath)

    # Clean up if it exists from a previous run
    if os.path.exists(test_path):
        os.rmdir(test_path)

    try:
        os.makedirs(test_path, exist_ok=True)

        # Test creating a proxied path with the ~/ mount point
        username = "testuser"
        sharing_name = "test_home_path"
        proxied_path = create_proxied_path(db_session, username, sharing_name, home_fsp.name, test_subpath)

        assert proxied_path.username == username
        assert proxied_path.sharing_name == sharing_name
        assert proxied_path.sharing_key is not None
        assert proxied_path.fsp_name == "home"
        assert proxied_path.path == test_subpath

    finally:
        # Clean up test directory
        if os.path.exists(test_path):
            os.rmdir(test_path)


def test_find_fsp_from_absolute_path_exact_match(db_session, temp_dir):
    """Test finding FSP from absolute path with exact match"""
    # Create a file share path
    fsp = FileSharePathDB(
        name="test_mount",
        zone="testzone",
        group="testgroup",
        storage="local",
        mount_path=temp_dir,
        mac_path=temp_dir,
        windows_path=temp_dir,
        linux_path=temp_dir
    )
    db_session.add(fsp)
    db_session.commit()

    # Test exact match at mount root
    result = find_fsp_from_absolute_path(db_session, temp_dir)
    assert result is not None
    assert result[0].name == "test_mount"
    assert result[1] == ""

    # Test with subdirectory
    subdir = os.path.join(temp_dir, "subdir")
    os.makedirs(subdir, exist_ok=True)
    result = find_fsp_from_absolute_path(db_session, subdir)
    assert result is not None
    assert result[0].name == "test_mount"
    assert result[1] == "subdir"

    # Test with nested subdirectory
    nested_dir = os.path.join(temp_dir, "subdir", "nested")
    os.makedirs(nested_dir, exist_ok=True)
    result = find_fsp_from_absolute_path(db_session, nested_dir)
    assert result is not None
    assert result[0].name == "test_mount"
    assert result[1] == "subdir/nested"


def test_find_fsp_from_absolute_path_no_match(db_session, temp_dir):
    """Test finding FSP from absolute path with no match"""
    # Create a file share path
    fsp = FileSharePathDB(
        name="test_mount",
        zone="testzone",
        group="testgroup",
        storage="local",
        mount_path=temp_dir,
        mac_path=temp_dir,
        windows_path=temp_dir,
        linux_path=temp_dir
    )
    db_session.add(fsp)
    db_session.commit()

    # Test with path that doesn't match any FSP
    non_matching_path = "/completely/different/path"
    result = find_fsp_from_absolute_path(db_session, non_matching_path)
    assert result is None


def test_find_fsp_from_absolute_path_with_home_dir(db_session):
    """Test finding FSP from absolute path with ~/ mount path"""
    # Create a file share path using ~/ which should expand to current user's home
    home_fsp = FileSharePathDB(
        name="home",
        zone="testzone",
        group="testgroup",
        storage="home",
        mount_path="~/",
        mac_path="~/",
        windows_path="~/",
        linux_path="~/"
    )
    db_session.add(home_fsp)
    db_session.commit()

    # Test with expanded home directory
    home_dir = os.path.expanduser("~/")
    result = find_fsp_from_absolute_path(db_session, home_dir)
    assert result is not None
    assert result[0].name == "home"
    assert result[1] == ""

    # Test with subdirectory in home
    test_subpath = "test_subdir"
    test_path = os.path.join(home_dir, test_subpath)
    result = find_fsp_from_absolute_path(db_session, test_path)
    assert result is not None
    assert result[0].name == "home"
    assert result[1] == test_subpath


def test_find_fsp_from_absolute_path_normalization(db_session, temp_dir):
    """Test that path normalization works correctly"""
    # Create a file share path
    fsp = FileSharePathDB(
        name="test_mount",
        zone="testzone",
        group="testgroup",
        storage="local",
        mount_path=temp_dir,
        mac_path=temp_dir,
        windows_path=temp_dir,
        linux_path=temp_dir
    )
    db_session.add(fsp)
    db_session.commit()

    # Test with trailing slashes
    path_with_trailing_slash = temp_dir + "/"
    result = find_fsp_from_absolute_path(db_session, path_with_trailing_slash)
    assert result is not None
    assert result[0].name == "test_mount"
    assert result[1] == ""

    # Test with double slashes
    subdir = os.path.join(temp_dir, "subdir")
    os.makedirs(subdir, exist_ok=True)
    path_with_double_slash = temp_dir + "//subdir"
    result = find_fsp_from_absolute_path(db_session, path_with_double_slash)
    assert result is not None
    assert result[0].name == "test_mount"
    assert result[1] == "subdir"


def test_find_fsp_from_absolute_path_boundary_check(db_session, temp_dir):
    """Test that function correctly checks directory boundaries"""
    # Create a file share path
    fsp = FileSharePathDB(
        name="test_mount",
        zone="testzone",
        group="testgroup",
        storage="local",
        mount_path=temp_dir,
        mac_path=temp_dir,
        windows_path=temp_dir,
        linux_path=temp_dir
    )
    db_session.add(fsp)
    db_session.commit()

    # Test with a path that starts with the mount path but isn't a subdirectory
    # For example, if temp_dir is "/tmp/test", then "/tmp/test2" should NOT match
    parent_dir = os.path.dirname(temp_dir)
    similar_path = temp_dir + "2"  # e.g., /tmp/test2

    # Only test if the similar path actually exists or if we can determine it won't match
    result = find_fsp_from_absolute_path(db_session, similar_path)
    # This should not match because similar_path is not a subdirectory of temp_dir
    assert result is None or result[0].mount_path != temp_dir


@requires_symlinks
def test_find_fsp_from_absolute_path_with_symlink_resolution(db_session, temp_dir):
    """Test that find_fsp_from_absolute_path resolves symlinks correctly. 
    This addresses macOS symlink behavior. E.g., /var -> /private/var."""
    # Create a file share path in temp_dir
    fsp = FileSharePathDB(
        name="test_mount",
        zone="testzone",
        group="testgroup",
        storage="local",
        mount_path=temp_dir,
        mac_path=temp_dir,
        windows_path=temp_dir,
        linux_path=temp_dir
    )
    db_session.add(fsp)
    db_session.commit()

    # Create a subdirectory that we'll link to
    target_dir = os.path.join(temp_dir, "target")
    os.makedirs(target_dir, exist_ok=True)

    # Create another temporary directory to hold the symlink
    symlink_container = tempfile.mkdtemp()
    try:
        # Create a symlink pointing to the target directory
        symlink_path = os.path.join(symlink_container, "link_to_target")
        os.symlink(target_dir, symlink_path)

        # When we resolve the symlink path, it should find the FSP
        # This tests that the function uses realpath() to resolve symlinks
        result = find_fsp_from_absolute_path(db_session, symlink_path)
        assert result is not None, "Should find FSP through symlink resolution"
        assert result[0].name == "test_mount"
        assert result[1] == "target"
    finally:
        shutil.rmtree(symlink_container)


# --- _find_best_fsp_match tests ---

class TestFindBestFspMatch:
    """Unit tests for the shared _find_best_fsp_match helper."""

    @pytest.fixture()
    def fsps(self):
        return [
            FileSharePath(
                zone="z", name="short",
                mount_path="/mnt/short",
                linux_path="/linux/short",
                mac_path="smb://server/short",
            ),
            FileSharePath(
                zone="z", name="long",
                mount_path="/mnt/long",
                linux_path="/linux/short/nested",
                mac_path="smb://server/short/nested",
            ),
        ]

    def test_longest_match_wins(self, fsps):
        result = _find_best_fsp_match(
            fsps, "smb://server/short/nested/file.txt",
            lambda fsp: [fsp.mac_path],
        )
        assert result is not None
        assert result[0].name == "long"
        assert result[1] == "file.txt"

    def test_boundary_safety(self, fsps):
        """A prefix that doesn't end on a separator boundary must not match."""
        result = _find_best_fsp_match(
            fsps, "/linux/shortcut/file.txt",
            lambda fsp: [fsp.linux_path],
        )
        assert result is None

    def test_exact_match_returns_empty_subpath(self, fsps):
        result = _find_best_fsp_match(
            fsps, "/linux/short",
            lambda fsp: [fsp.linux_path],
        )
        assert result is not None
        assert result[0].name == "short"
        assert result[1] == ""

    def test_none_candidates_are_skipped(self):
        fsp = FileSharePath(zone="z", name="test", mount_path="/mnt/test")
        result = _find_best_fsp_match(
            [fsp], "/mnt/test/file",
            lambda f: [None, f.mount_path, None],
        )
        assert result is not None
        assert result[1] == "file"

    def test_custom_separator(self):
        """os.sep separator is respected for boundary checks."""
        fsp = FileSharePath(zone="z", name="test", mount_path="/mnt/test")
        # With "/" separator, this should match
        result_slash = _find_best_fsp_match(
            [fsp], "/mnt/test/sub",
            lambda f: [f.mount_path],
            separator="/",
        )
        assert result_slash is not None
        assert result_slash[1] == "sub"

    def test_no_fsps_returns_none(self):
        result = _find_best_fsp_match([], "/any/path", lambda f: [f.mount_path])
        assert result is None

    def test_no_matching_candidate_returns_none(self):
        fsp = FileSharePath(zone="z", name="test", mount_path="/mnt/test")
        result = _find_best_fsp_match(
            [fsp], "/completely/different",
            lambda f: [f.mount_path],
        )
        assert result is None


def test_view_request_models_validate_sharing_mode():
    from pydantic import ValidationError
    from fileglancer.model import ViewCreateRequest, ViewLayerInput

    req = ViewCreateRequest(
        name="demo",
        ng_state={"layers": []},
        sharing_mode="read",
        layers=[ViewLayerInput(sharing_key="abc", layer_index=0)],
    )
    assert req.sharing_mode == "read"
    assert req.layers[0].sharing_key == "abc"
    assert req.layers[0].channel is None

    # default sharing_mode
    assert ViewCreateRequest(name="d", ng_state={}).sharing_mode == "read"

    # invalid sharing_mode is rejected at the boundary
    import pytest
    with pytest.raises(ValidationError):
        ViewCreateRequest(name="d", ng_state={}, sharing_mode="public")



def test_create_view_stores_data_link_identity(db_session):
    layers = [{"data_link_id": 3, "layer_index": 0, "channel": None, "opts": None,
               "fsp_name": "nrs", "path": "a/img.zarr",
               "sharing_key": "KEY", "url_prefix": "img.zarr"}]
    v = create_view(db_session, "u", "ident", {"layers": []}, layers, "read")
    layer = get_view_by_short_key(db_session, v.short_key).layers[0]
    assert (layer.sharing_key, layer.url_prefix) == ("KEY", "img.zarr")

    mark_view_layers_broken(db_session, 3)
    db_session.refresh(v)
    # identity survives the break — it is what relink needs
    assert (v.layers[0].sharing_key, v.layers[0].url_prefix) == ("KEY", "img.zarr")


PROXY = "http://localhost/files"


def _pp(db_session, fsp, path, url_prefix=None, username="u"):
    os.makedirs(os.path.join(fsp.mount_path, path), exist_ok=True)
    prefix = url_prefix if url_prefix is not None else (os.path.basename(path) or fsp.name)
    return create_proxied_path(db_session, username, prefix, fsp.name, path, url_prefix=prefix)


def _src(pp):
    return f"{PROXY}/{pp.sharing_key}/{pp.url_prefix}|zarr2:"


def _row(pp, i, **extra):
    return {"data_link_id": pp.id, "layer_index": i, "channel": None, "opts": None,
            "fsp_name": pp.fsp_name, "path": pp.path,
            "sharing_key": pp.sharing_key, "url_prefix": pp.url_prefix, **extra}


def test_reconcile_follows_reorder_remove_and_add(db_session, fsp):
    a, b, c = _pp(db_session, fsp, "a.zarr"), _pp(db_session, fsp, "b.zarr"), _pp(db_session, fsp, "c.zarr")
    state = {"layers": [{"name": "a", "source": _src(a)}, {"name": "b", "source": _src(b)}]}
    v = create_view(db_session, "u", "r", state, [_row(a, 0, channel="Ch0"), _row(b, 1)], "read")

    # owner removed a, added c at the front, kept b
    new_state = {"layers": [{"name": "c", "source": _src(c)}, {"name": "b", "source": _src(b)}]}
    update_view(db_session, v, ng_state=new_state, proxy_url=PROXY)

    rows = sorted(v.layers, key=lambda l: l.layer_index)
    assert [(r.layer_index, r.sharing_key, r.data_link_id) for r in rows] == [
        (0, c.sharing_key, c.id), (1, b.sharing_key, b.id)]
    assert rows[1].broken is False


def test_reconcile_carries_unsupported_and_dead_key_rows(db_session, fsp):
    a, dead = _pp(db_session, fsp, "a.zarr"), _pp(db_session, fsp, "dead.zarr")
    plain = _pp(db_session, fsp, "plain_dir")
    state = {"layers": [{"name": "dead", "source": _src(dead)}, {"name": "a", "source": _src(a)}]}
    v = create_view(db_session, "u", "r", state,
                    [_row(dead, 0, channel="Ch1"), _row(a, 1), _row(plain, 2, opts={"unsupported": True})], "read")
    mark_view_layers_broken(db_session, dead.id)
    delete_proxied_path(db_session, "u", dead.sharing_key)

    # swap order
    update_view(db_session, v, ng_state={"layers": [state["layers"][1], state["layers"][0]]}, proxy_url=PROXY)
    rows = sorted(v.layers, key=lambda l: l.layer_index)
    assert rows[0].sharing_key == a.sharing_key and rows[0].broken is False
    assert rows[1].sharing_key == dead.sharing_key and rows[1].broken is True
    assert (rows[1].fsp_name, rows[1].path, rows[1].url_prefix, rows[1].channel) == (
        fsp.name, "dead.zarr", "dead.zarr", "Ch1")
    assert rows[2].opts == {"unsupported": True} and rows[2].layer_index == 2


def test_update_view_records_unsupported_sources_once(db_session, fsp):
    a, plain = _pp(db_session, fsp, "a.zarr"), _pp(db_session, fsp, "plain_dir")
    state = {"layers": [{"name": "a", "source": _src(a)}]}
    v = create_view(db_session, "u", "r", state, [_row(a, 0)], "read")

    update_view(db_session, v, ng_state=state, proxy_url=PROXY, unsupported=[plain, plain])
    update_view(db_session, v, ng_state=state, proxy_url=PROXY, unsupported=[plain])
    rows = sorted(v.layers, key=lambda l: l.layer_index)
    assert [(r.layer_index, r.sharing_key, r.opts) for r in rows] == [
        (0, a.sharing_key, None), (1, plain.sharing_key, {"unsupported": True})]
    assert (rows[1].data_link_id, rows[1].fsp_name, rows[1].path) == (plain.id, fsp.name, "plain_dir")


def test_reconcile_adopts_legacy_broken_row(db_session, fsp):
    # A pre-migration broken row: fsp/path known, sharing_key unknown.
    state = {"layers": [{"name": "x", "source": f"{PROXY}/GONE/x.zarr|zarr2:"}]}
    v = create_view(db_session, "u", "legacy", state,
                    [{"data_link_id": None, "layer_index": 0, "channel": None, "opts": None,
                      "fsp_name": fsp.name, "path": "x.zarr"}], "read")
    v.layers[0].broken = True
    db_session.commit()

    update_view(db_session, v, ng_state=state, proxy_url=PROXY)
    row = v.layers[0]
    assert (row.sharing_key, row.url_prefix, row.path, row.broken) == ("GONE", "x.zarr", "x.zarr", True)


def test_reconcile_tolerates_sourceless_layers(db_session, fsp):
    v = create_view(db_session, "u", "odd", {"layers": []}, [], "read")
    state = {"layers": [{"type": "annotation", "source": "local://annotations"},
                        {"name": "nosource"}, "not-a-dict",
                        {"name": "ext", "source": "s3://bucket/x.zarr"}]}
    update_view(db_session, v, ng_state=state, proxy_url=PROXY)
    assert [(l.layer_index, l.sharing_key, l.broken) for l in sorted(v.layers, key=lambda l: l.layer_index)] == [
        (0, None, False), (1, None, False), (2, None, False), (3, None, False)]

    update_view(db_session, v, ng_state={"position": [1, 2, 3]}, proxy_url=PROXY)  # no "layers" key
    assert v.layers == []


def test_remove_view_sources_drops_layers_and_rows(db_session, fsp):
    a, b, plain = _pp(db_session, fsp, "a.zarr"), _pp(db_session, fsp, "b.zarr"), _pp(db_session, fsp, "plain_dir")
    # a split per channel by Neuroglancer: two NG layers, two rows
    state = {"layers": [{"name": "a c0", "source": _src(a)}, {"name": "b", "source": _src(b)},
                        {"name": "a c1", "source": _src(a)}]}
    v = create_view(db_session, "u", "rm", state,
                    [_row(a, 0), _row(b, 1), _row(a, 2), _row(plain, 3, opts={"unsupported": True})], "read")

    assert remove_view_sources(db_session, v, [(fsp.name, "a.zarr")])
    assert [ng["name"] for ng in v.ng_state["layers"]] == ["b"]
    assert [(l.layer_index, l.sharing_key) for l in sorted(v.layers, key=lambda l: l.layer_index)] == [
        (0, b.sharing_key), (1, plain.sharing_key)]

    assert remove_view_sources(db_session, v, [(fsp.name, "plain_dir"), (fsp.name, "b.zarr")])
    assert v.layers == [] and v.ng_state["layers"] == []
    assert not remove_view_sources(db_session, v, [(fsp.name, "missing.zarr")])


def test_rename_only_update_leaves_layers(db_session, fsp):
    a = _pp(db_session, fsp, "a.zarr")
    v = create_view(db_session, "u", "keep", {"layers": []}, [_row(a, 0)], "read")
    update_view(db_session, v, name="renamed", proxy_url=PROXY)
    assert len(v.layers) == 1 and v.layers[0].sharing_key == a.sharing_key


def _break(db_session, pp, username="u"):
    mark_view_layers_broken(db_session, pp.id)
    delete_proxied_path(db_session, username, pp.sharing_key)


def test_relink_rewrites_every_layer_using_the_key(db_session, fsp):
    old = _pp(db_session, fsp, "img.zarr")
    state = {"layers": [
        {"name": "ch0", "source": _src(old)},
        {"name": "ch1", "source": _src(old)},
        {"name": "labels", "source": {"url": f"{PROXY}/{old.sharing_key}/{old.url_prefix}/labels/cells|zarr2:"}},
    ]}
    v = create_view(db_session, "u", "multi", state, [_row(old, 0), _row(old, 1), _row(old, 2)], "read")
    _break(db_session, old)

    new = _pp(db_session, fsp, "img.zarr")
    views = get_relinkable_views(db_session, "u", fsp.name, "img.zarr")
    assert [x.short_key for x in views] == [v.short_key]
    changed = relink_broken_layers(db_session, views, new)
    assert [x.short_key for x in changed] == [v.short_key]

    db_session.refresh(v)
    assert all(l.broken is False and l.data_link_id == new.id and l.sharing_key == new.sharing_key for l in v.layers)
    urls = [l["source"] if isinstance(l["source"], str) else l["source"]["url"] for l in v.ng_state["layers"]]
    assert all(f"/{new.sharing_key}/img.zarr" in u and old.sharing_key not in u for u in urls)
    assert get_relinkable_views(db_session, "u", fsp.name, "img.zarr") == []


def test_relink_rewrites_custom_prefix_with_slash(db_session, fsp):
    old = _pp(db_session, fsp, "deep/img.zarr", url_prefix="custom/prefix")
    v = create_view(db_session, "u", "c", {"layers": [{"name": "i", "source": _src(old)}]}, [_row(old, 0)], "read")
    _break(db_session, old)
    new = _pp(db_session, fsp, "deep/img.zarr")
    relink_broken_layers(db_session, get_relinkable_views(db_session, "u", fsp.name, "deep/img.zarr"), new)
    db_session.refresh(v)
    assert v.ng_state["layers"][0]["source"] == f"{PROXY}/{new.sharing_key}/img.zarr|zarr2:"


def test_relinkable_matches_fsp_root_path(db_session, fsp):
    old = _pp(db_session, fsp, "")
    assert old.url_prefix == fsp.name
    v = create_view(db_session, "u", "root", {"layers": [{"name": "r", "source": _src(old)}]}, [_row(old, 0)], "read")
    _break(db_session, old)
    assert [x.short_key for x in get_relinkable_views(db_session, "u", fsp.name, "")] == [v.short_key]



def test_relink_matches_legacy_dot_fsp_root_path(db_session, fsp):
    # Rows written before path normalization stored the FSP root as ".".
    old = _pp(db_session, fsp, "")
    v = create_view(db_session, "u", "legacy", {"layers": [{"name": "r", "source": _src(old)}]},
                    [_row(old, 0, path=".")], "read")
    _break(db_session, old)
    new = _pp(db_session, fsp, "")
    views = get_relinkable_views(db_session, "u", fsp.name, "")
    assert [x.short_key for x in views] == [v.short_key]
    assert [x.short_key for x in relink_broken_layers(db_session, views, new)] == [v.short_key]
    db_session.refresh(v)
    assert v.layers[0].broken is False and v.layers[0].sharing_key == new.sharing_key

def test_relinkable_is_owner_scoped_and_skips_unrecoverable(db_session, fsp):
    old = _pp(db_session, fsp, "s.zarr")
    create_view(db_session, "other", "theirs", {"layers": [{"source": _src(old)}]}, [_row(old, 0)], "read")
    create_view(db_session, "u", "no-prefix", {"layers": []},
                [_row(old, 0, url_prefix=None)], "read")
    _break(db_session, old)
    assert get_relinkable_views(db_session, "u", fsp.name, "s.zarr") == []
    assert len(get_relinkable_views(db_session, "other", fsp.name, "s.zarr")) == 1


def test_file_share_path_protocol_defaults_to_file(db_session, fsp):
    path = get_file_share_path(db_session, "tempdir")
    assert path.protocol == "file"
    assert path.model_dump()["protocol"] == "file"


def _add_bucket(session, username="alice", name="cosem", bucket="janelia-cosem-datasets", prefix="", endpoint_url=None, label=None):
    return create_cloud_bucket(session, username, name, "s3", label or name, bucket, prefix, endpoint_url)

def test_cloud_bucket_to_fsp_shape(db_session):
    row = _add_bucket(db_session, prefix="zarr/v0.4", label="IDR zarr")
    fsp = cloud_bucket_to_fsp(row)
    assert fsp.model_dump() == {
        "name": "cosem", "zone": "S3", "group": "cloud", "storage": "IDR zarr",
        "mount_path": "https://janelia-cosem-datasets.s3.amazonaws.com/zarr/v0.4",
        "mac_path": None, "windows_path": None, "linux_path": None, "protocol": "s3",
    }

def test_cloud_bucket_mount_path_without_prefix(db_session):
    assert cloud_bucket_to_fsp(_add_bucket(db_session)).mount_path == "https://janelia-cosem-datasets.s3.amazonaws.com"

def test_file_share_paths_include_callers_buckets_only_with_username(db_session, fsp):
    _add_bucket(db_session, username="alice")
    _add_bucket(db_session, username="bob", name="bobs")
    assert [p.name for p in get_file_share_paths(db_session)] == ["tempdir"]
    assert [p.name for p in get_file_share_paths(db_session, username="alice")] == ["tempdir", "cosem"]
    assert get_file_share_path(db_session, "cosem", username="alice").protocol == "s3"
    assert get_file_share_path(db_session, "cosem", username="bob") is None

def test_site_share_wins_over_same_named_bucket(db_session, fsp):
    _add_bucket(db_session, name="tempdir")
    assert get_file_share_path(db_session, "tempdir", username="alice").protocol == "file"

def test_duplicate_bucket_name_per_user_is_rejected(db_session):
    _add_bucket(db_session)
    with pytest.raises(ValueError, match="already exists"):
        _add_bucket(db_session)

def test_delete_cloud_bucket(db_session):
    _add_bucket(db_session)
    assert delete_cloud_bucket(db_session, "alice", "cosem") is True
    assert get_cloud_bucket(db_session, "alice", "cosem") is None
    assert delete_cloud_bucket(db_session, "alice", "cosem") is False

def test_create_proxied_path_on_bucket_is_rejected(db_session):
    _add_bucket(db_session)
    with pytest.raises(ValueError, match="does not exist"):
        create_proxied_path(db_session, "alice", "a", "cosem", "x", url_prefix="x")



def test_reconcile_keeps_bucket_layers_as_dataset_rows(db_session):
    create_cloud_bucket(db_session, "u", "idr", "s3", "IDR", "idr", "", None)
    src = "zarr://https://idr.s3.amazonaws.com/zarr/img.zarr|zarr2:"
    state = {"layers": [{"name": "img", "source": src}]}
    v = create_view(db_session, "u", "b", state,
                    [{"layer_index": 0, "channel": "DAPI", "opts": None, "fsp_name": "idr", "path": "zarr/img.zarr"}], "read")

    # reorder behind a foreign layer: the row follows its layer and keeps its channel
    new_state = {"layers": [{"name": "ext", "source": "https://elsewhere/x.zarr"}, state["layers"][0]]}
    update_view(db_session, v, ng_state=new_state, proxy_url=PROXY)
    rows = sorted(v.layers, key=lambda l: l.layer_index)
    assert [(r.fsp_name, r.path, r.channel, r.broken) for r in rows] == [
        (None, None, None, False), ("idr", "zarr/img.zarr", "DAPI", False)]


def test_reconcile_keeps_externally_mapped_layers_as_dataset_rows(db_session):
    db_session.add(ExternalBucketDB(full_path="/nrs/lab/data_external", external_url="https://s3.example.org/lab/",
                                    fsp_name="nrs_lab", relative_path="data_external"))
    db_session.commit()
    src = "https://s3.example.org/lab/a/img.zarr/|zarr3:"
    state = {"layers": [{"name": "img", "source": src}]}
    v = create_view(db_session, "u", "e", state,
                    [{"layer_index": 0, "channel": None, "opts": None,
                      "fsp_name": "nrs_lab", "path": "data_external/a/img.zarr"}], "read")

    update_view(db_session, v, ng_state=state, proxy_url=PROXY)
    assert [(r.fsp_name, r.path, r.broken) for r in v.layers] == [("nrs_lab", "data_external/a/img.zarr", False)]


def test_get_views_for_dataset_matches_layers_without_data_links(db_session):
    def layer(i, fsp_name, path, channel=None):
        return {"layer_index": i, "channel": channel, "opts": None, "fsp_name": fsp_name, "path": path}

    bucket = create_view(db_session, "u", "bucket", {"layers": []}, [layer(0, "idr", "zarr/img.zarr")], "read")
    external = create_view(db_session, "u", "ext", {"layers": []},
                           [layer(0, "nrs_lab", "data_external/a/img.zarr")], "read")
    channels = create_view(db_session, "u", "channels", {"layers": []},
                           [layer(0, "idr", "zarr/img.zarr", "DAPI"), layer(1, "idr", "zarr/img.zarr", "GFP")], "read")
    create_view(db_session, "other", "theirs", {"layers": []}, [layer(0, "idr", "zarr/img.zarr")], "read")

    found = get_views_for_dataset(db_session, "u", "idr", "zarr/img.zarr")
    assert sorted(v.short_key for v in found) == sorted([bucket.short_key, channels.short_key])
    assert [v.short_key for v in get_views_for_dataset(db_session, "u", "nrs_lab", "data_external/a/img.zarr")] == [external.short_key]


def test_get_views_for_dataset_skips_broken_layers_and_matches_legacy_root(db_session):
    v = create_view(db_session, "u", "root", {"layers": []},
                    [{"layer_index": 0, "channel": None, "opts": None, "fsp_name": "nrs", "path": "."}], "read")
    assert [x.short_key for x in get_views_for_dataset(db_session, "u", "nrs", "")] == [v.short_key]
    v.layers[0].broken = True
    db_session.commit()
    assert get_views_for_dataset(db_session, "u", "nrs", "") == []


def test_plain_postgresql_url_loads_installed_driver():
    """SQLAlchemy 2.1 maps postgresql:// to psycopg (v3); it must be installed."""
    from sqlalchemy.engine import make_url
    dialect = make_url("postgresql://u:p@host/db").get_dialect()
    assert dialect.driver == "psycopg"
    dialect.import_dbapi()


def test_view_layers_excludes_view_snapshot_rows(db_session):
    view = create_view(db_session, "alice", "v", {"layers": []},
                       [{"layer_index": 0, "fsp_name": "fsp", "path": "a.zarr"}])
    snap = ViewSnapshotDB(view_id=view.id, key="snapkey00001", name="s",
                          ng_state={"layers": []}, created_at=datetime.now(UTC))
    snap.layers.append(ViewLayerDB(view_id=view.id, layer_index=0,
                                   fsp_name="fsp", path="a.zarr"))
    db_session.add(snap); db_session.commit(); db_session.refresh(view)
    assert len(view.layers) == 1 and view.layers[0].snapshot_id is None
    assert [s.key for s in view.snapshots] == ["snapkey00001"]
    assert snap.broken is False and view.state_version == 0


def _aware(dt):
    return dt if dt.tzinfo else dt.replace(tzinfo=UTC)


def _view_with_two_layers(db_session):
    state = {"layers": [{"name": f"l{i}", "source": f"{PROXY}/K{i}/p{i}|zarr2:"} for i in range(2)]}
    rows = [{"layer_index": i, "fsp_name": "f", "path": f"p{i}", "sharing_key": f"K{i}",
             "url_prefix": f"p{i}"} for i in range(2)]
    return create_view(db_session, "alice", "v", state, rows)


def test_create_view_snapshot_copies_state_and_rows(db_session):
    view = _view_with_two_layers(db_session)
    snap = create_view_snapshot(db_session, view, "Figure 3")
    assert snap.name == "Figure 3" and snap.ng_state == view.ng_state
    assert len(snap.layers) == 2 and len(view.layers) == 2
    assert {l.view_id for l in snap.layers} == {view.id}
    assert snap.key not in (view.short_key, view.read_key, view.edit_key)


def test_create_view_snapshot_from_snapshot_leaves_view_alone(db_session):
    view = _view_with_two_layers(db_session)
    first = create_view_snapshot(db_session, view, "one")
    live_state, version, updated = dict(view.ng_state), view.state_version, view.updated_at
    moved = {**first.ng_state, "layers": first.ng_state["layers"][:1], "position": [1, 2, 3], "title": "x"}
    second = branch_view_snapshot(db_session, view, first, moved, "two", proxy_url=PROXY)
    assert second.ng_state["position"] == [1, 2, 3] and "title" not in second.ng_state
    assert len(second.layers) == 1 and len(first.layers) == 2      # removed layer dropped; source intact
    assert "position" not in first.ng_state
    assert (view.ng_state, view.state_version, view.updated_at) == (live_state, version, updated)
    assert len(view.layers) == 2


def test_create_view_with_snapshot_flag(db_session):
    view = create_view(db_session, "alice", "v", {"layers": []}, [], snapshot_name="Created 2026-12-01")
    assert [s.name for s in view.snapshots] == ["Created 2026-12-01"]


def test_rename_only_update_keeps_state_version(db_session):
    view = _view_with_two_layers(db_session)
    update_view(db_session, view, name="renamed")
    assert view.state_version == 0
    update_view(db_session, view, ng_state={"layers": []})
    assert view.state_version == 1


def test_update_view_rejects_stale_version(db_session):
    view = _view_with_two_layers(db_session)
    update_view(db_session, view, ng_state={"layers": []})           # -> 1
    with pytest.raises(StaleViewError):
        update_view(db_session, view, ng_state={"layers": [], "x": 1},
                    expected_state_version=0)
    assert "x" not in view.ng_state and view.state_version == 1


def test_remove_view_sources_bumps_state_version(db_session):
    view = _view_with_two_layers(db_session)
    assert remove_view_sources(db_session, view, [(view.layers[0].fsp_name, view.layers[0].path)])
    assert view.state_version == 1


def test_delete_last_view_snapshot_restarts_clock(db_session):
    view = _view_with_two_layers(db_session)
    snap = create_view_snapshot(db_session, view)
    view.updated_at = datetime.now(UTC) - timedelta(days=90); db_session.commit()
    delete_view_snapshot(db_session, snap)
    assert datetime.now(UTC) - _aware(view.updated_at) < timedelta(minutes=1)


def test_restore_view_snapshot_replaces_state_and_rows(db_session):
    view = _view_with_two_layers(db_session)
    snap = create_view_snapshot(db_session, view)
    update_view(db_session, view, ng_state={"layers": []}, proxy_url=PROXY)
    restore_view_snapshot(db_session, view, snap)
    assert view.ng_state == snap.ng_state and len(view.layers) == 2
    assert len(snap.layers) == 2 and view.state_version == 2


def _snapshot_only_dataset(db_session, fsp):
    """A View whose only use of the dataset is its snapshot (live row removed)."""
    pp = _pp(db_session, fsp, "snap.zarr")
    state = {"layers": [{"name": "s", "source": _src(pp)}]}
    view = create_view(db_session, "u", "v", state, [_row(pp, 0)])
    snap = create_view_snapshot(db_session, view, "s")
    assert remove_view_sources(db_session, view, [(fsp.name, "snap.zarr")])
    assert view.layers == [] and len(snap.layers) == 1
    return view, snap, pp


def test_mark_broken_reaches_view_snapshot_rows(db_session, fsp):
    view, snap, pp = _snapshot_only_dataset(db_session, fsp)
    assert mark_view_layers_broken(db_session, pp.id) == 1
    assert snap.broken is True and not any(l.broken for l in view.layers)


def test_delete_guard_lists_view_used_only_by_snapshot(db_session, fsp):
    view, snap, pp = _snapshot_only_dataset(db_session, fsp)
    assert [v.id for v in get_views_for_data_link(db_session, pp.id)] == [view.id]


def test_appears_in_views_skips_view_used_only_by_snapshot(db_session, fsp):
    view, snap, pp = _snapshot_only_dataset(db_session, fsp)
    assert get_views_for_dataset(db_session, "u", fsp.name, "snap.zarr") == []


def test_relink_repairs_view_snapshot(db_session, fsp):
    view, snap, pp = _snapshot_only_dataset(db_session, fsp)
    _break(db_session, pp)
    new_pp = _pp(db_session, fsp, "snap.zarr")
    views = get_relinkable_views(db_session, "u", pp.fsp_name, pp.path)
    assert relink_broken_layers(db_session, views, new_pp) == [view]
    assert snap.broken is False
    assert data_link_segment(new_pp.sharing_key, new_pp.url_prefix) in json.dumps(snap.ng_state)
    assert data_link_segment(pp.sharing_key, pp.url_prefix) not in json.dumps(snap.ng_state)


def test_restore_broken_snapshot_keeps_dataset_identity(db_session, fsp):
    view, snap, pp = _snapshot_only_dataset(db_session, fsp)
    mark_view_layers_broken(db_session, pp.id)
    restore_view_snapshot(db_session, view, snap)
    row = next(l for l in view.layers if l.broken)
    assert (row.fsp_name, row.path, row.sharing_key, row.url_prefix) == \
           (pp.fsp_name, pp.path, pp.sharing_key, pp.url_prefix)


def _view(db_session, age_days=0):
    view = _view_with_two_layers(db_session)
    view.updated_at = datetime.now(UTC) - timedelta(days=age_days)
    db_session.commit()
    return view


def test_purge_deletes_only_old_scratch_views(db_session):
    old_scratch = _view(db_session, age_days=31)
    fresh_scratch = _view(db_session, age_days=29)
    old_kept = _view(db_session, age_days=400)
    create_view_snapshot(db_session, old_kept)
    old_kept.updated_at = datetime.now(UTC) - timedelta(days=400)
    db_session.commit()
    ids = (old_scratch.id, fresh_scratch.id, old_kept.id)
    assert purge_expired_scratch_views(db_session) == 1
    remaining = {v.id for v in db_session.query(ViewDB).all()}
    assert remaining == {ids[1], ids[2]}
    assert db_session.query(ViewLayerDB).filter_by(view_id=ids[0]).count() == 0


def test_purge_handles_naive_datetimes(db_session):
    _view(db_session, age_days=0)  # SQLite round-trips updated_at naive
    assert purge_expired_scratch_views(db_session) == 0


def test_view_survives_purge_after_last_snapshot_deleted(db_session):
    v = _view(db_session, age_days=90)
    snap = create_view_snapshot(db_session, v)
    v.updated_at = datetime.now(UTC) - timedelta(days=90)
    db_session.commit()
    delete_view_snapshot(db_session, snap)
    assert purge_expired_scratch_views(db_session) == 0
