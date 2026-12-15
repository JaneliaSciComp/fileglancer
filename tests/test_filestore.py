import os
import stat
import pytest
import tempfile
import shutil

from unittest.mock import MagicMock, patch

from conftest import requires_symlinks
from fileglancer.filestore import Filestore, FileInfo, inherit_group_write, makedirs_inheriting, open_for_write
from fileglancer.model import FileSharePath

@pytest.fixture
def test_dir():
    # Create a temporary directory
    temp_dir = tempfile.mkdtemp()

    # Create chroot directory for test files
    chroot = os.path.join(temp_dir, "chroot")
    os.makedirs(chroot)

    # Create test files inside chroot
    os.makedirs(os.path.join(chroot, "subdir"))
    with open(os.path.join(chroot, "test.txt"), "w") as f:
        f.write("test content")
    with open(os.path.join(chroot, "subdir", "test2.txt"), "w") as f:
        f.write("test content 2")

    # Create file outside chroot that we'll try to access
    with open(os.path.join(temp_dir, "outside.txt"), "w") as f:
        f.write("outside content")

    yield chroot

    # Cleanup after tests
    shutil.rmtree(temp_dir)


@pytest.fixture
def filestore(test_dir):
    file_share_path = FileSharePath(zone="test", name="test", mount_path=test_dir)
    return Filestore(file_share_path)


def test_unmounted_filestore():
    test_dir = "/not/a/real/path"
    file_share_path = FileSharePath(zone="test", name="test", mount_path=test_dir)
    filestore = Filestore(file_share_path)
    with pytest.raises(FileNotFoundError):
        filestore.get_file_info(None)


def test_get_root_path(filestore, test_dir):
    # Root path should be the canonicalized/resolved version of test_dir
    assert filestore.get_root_path() == os.path.realpath(test_dir)


def test_get_root_info(filestore, test_dir):
    file_info = filestore.get_file_info(None)
    assert file_info is not None
    assert file_info.name == ''
    assert file_info.path == '.'
    assert file_info.size == 0
    assert file_info.is_dir


def test_yield_file_and_dir_infos(filestore):
    fs_iterator = filestore.yield_file_infos(None)

    # Test directory info
    dir_info = next(fs_iterator)
    assert dir_info.name == "subdir"
    assert dir_info.is_dir

    # Test file info
    file_info = next(fs_iterator)
    assert isinstance(file_info, FileInfo)
    assert file_info.name == "test.txt"
    assert file_info.path == "test.txt"
    assert file_info.size == len("test content")
    assert not file_info.is_dir


def test_yield_file_infos(filestore):
    files = list(filestore.yield_file_infos(""))
    assert len(files) == 2

    # Test subdir listing
    subdir_files = list(filestore.yield_file_infos("subdir"))
    assert len(subdir_files) == 1
    assert subdir_files[0].name == "test2.txt"

    # Test nonexistent directory
    with pytest.raises((FileNotFoundError, PermissionError)):
        list(filestore.yield_file_infos("nonexistent"))


def test_stream_contents_reads_whole_handle_and_closes_it(test_dir):
    fh = open(os.path.join(test_dir, "test.txt"), "rb")
    assert b"".join(Filestore._stream_contents(fh)) == b"test content"
    assert fh.closed


def test_stream_range_reads_inclusive_range_and_closes_handle(test_dir):
    fh = open(os.path.join(test_dir, "test.txt"), "rb")
    assert b"".join(Filestore._stream_range(start=5, end=11, content_length=7, file_handle=fh, buffer_size=3)) == b"content"
    assert fh.closed


def test_rename_file(filestore, test_dir):
    filestore.rename_file_or_dir("test.txt", "renamed.txt")
    assert not os.path.exists(os.path.join(test_dir, "test.txt"))
    assert os.path.exists(os.path.join(test_dir, "renamed.txt"))


def test_rename_file_or_dir_invalid_path(filestore):
    with pytest.raises(FileNotFoundError):
        filestore.rename_file_or_dir("nonexistent.txt", "new.txt")


def test_rename_file_or_dir_invalid_new_path(filestore):
    # Windows raises OSError (WinError 87) or FileNotFoundError; Linux/macOS raise NotADirectoryError
    with pytest.raises((NotADirectoryError, FileNotFoundError, OSError)):
        filestore.rename_file_or_dir("test.txt", "test.txt/subdir")


def test_remove_file_or_dir(filestore, test_dir):
    # Test file deletion
    filestore.remove_file_or_dir("test.txt")
    assert not os.path.exists(os.path.join(test_dir, "test.txt"))

    # Create empty dir and test directory deletion
    os.makedirs(os.path.join(test_dir, "empty_dir"))
    filestore.remove_file_or_dir("empty_dir")
    assert not os.path.exists(os.path.join(test_dir, "empty_dir"))


def test_prevent_chroot_escape(filestore):
    # Try to access file outside root using ..
    with pytest.raises(ValueError):
        filestore.get_file_info("../outside.txt")

    with pytest.raises(ValueError):
        next(filestore.yield_file_infos("../"))

    with pytest.raises(ValueError):
        filestore._check_path_in_root("../outside.txt")

    with pytest.raises(ValueError):
        filestore.rename_file_or_dir("../outside.txt", "inside.txt")

    with pytest.raises(ValueError):
        filestore.rename_file_or_dir("test.txt", "../outside.txt")

    with pytest.raises(ValueError):
        filestore.remove_file_or_dir("../outside.txt")


def test_create_dir(filestore, test_dir):
    filestore.create_dir("newdir")
    assert os.path.exists(os.path.join(test_dir, "newdir"))


def test_create_empty_file(filestore, test_dir):
    filestore.create_empty_file("newfile.txt")
    assert os.path.exists(os.path.join(test_dir, "newfile.txt"))


@pytest.fixture
def umask_022():
    old = os.umask(0o022)
    yield
    os.umask(old)


def _mode(path):
    return stat.S_IMODE(os.stat(path).st_mode)


def test_new_entries_inherit_group_write(filestore, test_dir, umask_022):
    os.chmod(test_dir, 0o2770)
    filestore.create_dir("newdir")
    filestore.create_empty_file("newfile.txt")
    open_for_write(os.path.join(test_dir, "written.bin")).close()
    makedirs_inheriting(os.path.join(test_dir, "a", "b"))

    # Directories keep the setgid bit they inherited from the parent.
    for name in ("newdir", "a", os.path.join("a", "b")):
        assert _mode(os.path.join(test_dir, name)) == 0o2775
    for name in ("newfile.txt", "written.bin"):
        assert _mode(os.path.join(test_dir, name)) == 0o664


@pytest.mark.parametrize("parent_mode", [0o2700, 0o750, 0o1770])
def test_new_entries_keep_umask_mode_without_group_write_parent(filestore, test_dir, umask_022, parent_mode):
    """No group-write on the parent, or a sticky parent: leave the mode alone."""
    os.chmod(test_dir, parent_mode)
    filestore.create_dir("newdir")
    filestore.create_empty_file("newfile.txt")
    open_for_write(os.path.join(test_dir, "written.bin")).close()
    makedirs_inheriting(os.path.join(test_dir, "a", "b"))

    for name in ("newdir", "a", os.path.join("a", "b")):
        assert not _mode(os.path.join(test_dir, name)) & stat.S_IWGRP
    for name in ("newfile.txt", "written.bin"):
        assert _mode(os.path.join(test_dir, name)) == 0o644


def test_new_entries_skip_group_write_when_group_differs(filestore, test_dir, umask_022):
    """Parent without setgid, owned by another group: new entries get our
    primary group, so group-write would go to the wrong group."""
    other_gids = [g for g in os.getgroups() if g != os.getegid()]
    if not other_gids:
        pytest.skip("needs a supplementary group")
    os.chown(test_dir, -1, other_gids[0])
    os.chmod(test_dir, 0o775)
    filestore.create_dir("newdir")
    filestore.create_empty_file("newfile.txt")

    assert _mode(os.path.join(test_dir, "newdir")) == 0o755
    assert _mode(os.path.join(test_dir, "newfile.txt")) == 0o644


def test_private_umask_is_respected(filestore, test_dir):
    """umask 077 leaves no group-read; do not add write without read."""
    os.chmod(test_dir, 0o2770)
    old = os.umask(0o077)
    try:
        filestore.create_dir("newdir")
        filestore.create_empty_file("newfile.txt")
    finally:
        os.umask(old)

    assert _mode(os.path.join(test_dir, "newdir")) == 0o2700
    assert _mode(os.path.join(test_dir, "newfile.txt")) == 0o600


def test_already_group_writable_entry_is_not_chmodded(filestore, test_dir, monkeypatch):
    os.chmod(test_dir, 0o2770)
    monkeypatch.setattr(os, "fchmod", lambda *a: pytest.fail("needless chmod"))
    old = os.umask(0o002)
    try:
        filestore.create_empty_file("newfile.txt")
    finally:
        os.umask(old)

    assert _mode(os.path.join(test_dir, "newfile.txt")) == 0o664


def test_inherit_group_write_does_not_follow_symlink(test_dir, umask_022):
    """A symlink swapped in for the new directory must not redirect the chmod."""
    os.chmod(test_dir, 0o2770)
    # An empty directory: O_DIRECTORY alone would refuse a file, and the
    # empty-directory check would refuse a populated one.
    victim = os.path.join(test_dir, "victim")
    os.mkdir(victim)
    os.chmod(victim, 0o2750)
    link = os.path.join(test_dir, "newdir")
    os.symlink(victim, link)

    inherit_group_write(link)

    assert _mode(victim) == 0o2750


def test_inherit_group_write_skips_non_empty_directory(test_dir, umask_022):
    """A directory renamed into the new directory's place must not be opened up."""
    os.chmod(test_dir, 0o2770)
    swapped = os.path.join(test_dir, "newdir")
    os.mkdir(swapped)
    open(os.path.join(swapped, "f"), "w").close()

    inherit_group_write(swapped)

    assert _mode(swapped) == 0o2755


def test_overwrite_keeps_existing_mode(filestore, test_dir, umask_022):
    os.chmod(test_dir, 0o2770)
    path = os.path.join(test_dir, "test.txt")
    os.chmod(path, 0o600)

    with open_for_write(path) as f:
        f.write(b"replaced")

    assert _mode(path) == 0o600
    with open(path, "rb") as f:
        assert f.read() == b"replaced"


def test_makedirs_inheriting_existing_dir_is_untouched(test_dir, umask_022):
    os.chmod(test_dir, 0o2770)
    existing = os.path.join(test_dir, "subdir")
    os.chmod(existing, 0o700)
    makedirs_inheriting(existing)
    assert _mode(existing) == 0o700


def test_change_file_permissions(filestore, test_dir):
    filestore.change_file_permissions("test.txt", "-rw-r--r--")
    fullpath = os.path.join(test_dir, "test.txt")
    assert stat.S_IMODE(os.stat(fullpath).st_mode) == 0o644


def test_change_file_permissions_with_execute(filestore, test_dir):
    filestore.change_file_permissions("test.txt", "-rwxr-xr-x")
    fullpath = os.path.join(test_dir, "test.txt")
    assert stat.S_IMODE(os.stat(fullpath).st_mode) == 0o755


def test_change_dir_permissions_with_sticky_bit(filestore, test_dir):
    subdir = os.path.join(test_dir, "sticky_dir")
    os.makedirs(subdir, exist_ok=True)
    filestore.change_file_permissions("sticky_dir", "drwxrwxrwt")
    assert stat.S_IMODE(os.stat(subdir).st_mode) == 0o1777


def test_change_dir_permissions_sticky_without_execute(filestore, test_dir):
    subdir = os.path.join(test_dir, "sticky_dir2")
    os.makedirs(subdir, exist_ok=True)
    filestore.change_file_permissions("sticky_dir2", "drwxrwxrwT")
    assert stat.S_IMODE(os.stat(subdir).st_mode) == 0o1776


def test_change_file_permissions_invalid_permissions(filestore):
    with pytest.raises(ValueError):
        filestore.change_file_permissions("test.txt", "invalid")


def test_change_file_permissions_invalid_path(filestore):
    with pytest.raises(ValueError):
        filestore.change_file_permissions("nonexistent.txt", "rw-r--r--")


# Symlink tests

@requires_symlinks
def test_symlink_detection(test_dir):
    """Test that FileInfo correctly detects symlinks and their properties"""
    # Create a file and a symlink to it
    target_file = os.path.join(test_dir, "target.txt")
    with open(target_file, "w") as f:
        f.write("symlink target content")

    symlink_path = os.path.join(test_dir, "link_to_target")
    os.symlink(target_file, symlink_path)

    lstat_result = os.lstat(symlink_path)
    stat_result = os.stat(symlink_path)
    file_info = FileInfo.from_stat("link_to_target", symlink_path, lstat_result, stat_result)

    assert file_info.is_symlink is True
    assert file_info.name == "link_to_target"


@requires_symlinks
def test_same_share_symlink_resolution_via_listing(filestore, test_dir):
    """Test symlink resolution when target is within the same file share via directory listing"""
    # Create target file
    target_file = os.path.join(test_dir, "subdir", "target_same_share.txt")
    with open(target_file, "w") as f:
        f.write("same share target content")

    # Create symlink to target at root of test_dir
    symlink_path = os.path.join(test_dir, "link_to_subdir_file")
    os.symlink(target_file, symlink_path)

    fsp = FileSharePath(zone="test", name="test", mount_path=test_dir)

    # Use yield_file_infos to list directory - symlinks are detected this way
    files = list(filestore.yield_file_infos("", fsps=[fsp]))
    symlink_info = next((f for f in files if f.name == "link_to_subdir_file"), None)

    assert symlink_info is not None
    assert symlink_info.is_symlink is True
    assert symlink_info.symlink_target_fsp is not None
    assert symlink_info.symlink_target_fsp["fsp_name"] == "test"
    assert symlink_info.symlink_target_fsp["subpath"] == "subdir/target_same_share.txt"


@requires_symlinks
def test_cross_share_symlink_resolution_via_listing(test_dir):
    """Test symlink resolution when target is in a different file share via directory listing"""
    # Create two file shares
    share1_dir = os.path.join(test_dir, "share1")
    share2_dir = os.path.join(test_dir, "share2")
    os.makedirs(share1_dir)
    os.makedirs(share2_dir)

    # Create target in share2
    target_file = os.path.join(share2_dir, "target.txt")
    with open(target_file, "w") as f:
        f.write("cross-share target")

    # Create symlink in share1 pointing to share2
    symlink_path = os.path.join(share1_dir, "link_to_share2")
    os.symlink(target_file, symlink_path)

    # Create filestore for share1
    fsp1 = FileSharePath(zone="test", name="share1", mount_path=share1_dir)
    fsp2 = FileSharePath(zone="test", name="share2", mount_path=share2_dir)
    filestore1 = Filestore(fsp1)

    # Use yield_file_infos to list directory - symlinks are detected this way
    files = list(filestore1.yield_file_infos("", fsps=[fsp1, fsp2]))
    symlink_info = next((f for f in files if f.name == "link_to_share2"), None)

    assert symlink_info is not None
    assert symlink_info.is_symlink is True
    assert symlink_info.symlink_target_fsp is not None
    assert symlink_info.symlink_target_fsp["fsp_name"] == "share2"
    assert symlink_info.symlink_target_fsp["subpath"] == "target.txt"


@requires_symlinks
def test_relative_symlink_resolution(test_dir):
    """Test that relative symlinks are resolved correctly"""
    # Create a fresh directory structure for this test
    nested_dir = os.path.join(test_dir, "rel_test", "nested")
    os.makedirs(nested_dir, exist_ok=True)
    target_file = os.path.join(test_dir, "rel_test", "target.txt")
    with open(target_file, "w") as f:
        f.write("relative target")

    # Create relative symlink from nested directory pointing up
    symlink_path = os.path.join(nested_dir, "link")
    os.symlink("../target.txt", symlink_path)

    # Create filestore for nested_dir so symlink is listed via yield_file_infos
    fsp = FileSharePath(zone="test", name="nested", mount_path=nested_dir)
    fsp_rel = FileSharePath(zone="test", name="rel_test", mount_path=os.path.join(test_dir, "rel_test"))
    nested_filestore = Filestore(fsp)

    # List directory to find the symlink
    files = list(nested_filestore.yield_file_infos("", fsps=[fsp, fsp_rel]))
    symlink_info = next((f for f in files if f.name == "link"), None)

    assert symlink_info is not None
    assert symlink_info.is_symlink is True
    assert symlink_info.symlink_target_fsp is not None
    assert symlink_info.symlink_target_fsp["subpath"] == "target.txt"


@requires_symlinks
def test_yield_file_infos_with_symlinks(filestore, test_dir):
    """Test that yield_file_infos correctly lists symlinks"""
    # Create file and symlink
    with open(os.path.join(test_dir, "file1.txt"), "w") as f:
        f.write("file 1")

    os.symlink(
        os.path.join(test_dir, "file1.txt"),
        os.path.join(test_dir, "link1")
    )

    fsp = FileSharePath(zone="test", name="test", mount_path=test_dir)

    files = list(filestore.yield_file_infos("", fsps=[fsp]))

    # Find the symlink in the list
    symlink_info = next((f for f in files if f.name == "link1"), None)
    assert symlink_info is not None
    assert symlink_info.is_symlink is True


@requires_symlinks
def test_broken_symlink_is_listed(filestore, test_dir):
    """Test that broken symlinks are listed with is_symlink=True and symlink_target_fsp=None"""
    # Create a broken symlink
    broken_link = os.path.join(test_dir, "broken_link")
    os.symlink("/nonexistent/path", broken_link)

    # Create a valid file for comparison
    with open(os.path.join(test_dir, "valid_file.txt"), "w") as f:
        f.write("valid")

    # List directory - broken symlink should now appear
    files = list(filestore.yield_file_infos(""))
    file_names = [f.name for f in files]

    assert "valid_file.txt" in file_names
    assert "broken_link" in file_names  # Broken symlink is now listed

    # Find the broken symlink and verify its properties
    broken_link_info = next((f for f in files if f.name == "broken_link"), None)
    assert broken_link_info is not None
    assert broken_link_info.is_symlink is True
    assert broken_link_info.symlink_target_fsp is None  # Target not resolvable


@requires_symlinks
def test_symlink_to_directory(filestore, test_dir):
    """Test symlink pointing to a directory is detected via listing"""
    # Create a directory
    target_dir = os.path.join(test_dir, "target_dir")
    os.makedirs(target_dir)

    # Create symlink to directory
    symlink_path = os.path.join(test_dir, "link_to_dir")
    os.symlink(target_dir, symlink_path)

    fsp = FileSharePath(zone="test", name="test", mount_path=test_dir)

    # Use yield_file_infos to list directory - symlinks to dirs are detected this way
    files = list(filestore.yield_file_infos("", fsps=[fsp]))
    symlink_info = next((f for f in files if f.name == "link_to_dir"), None)

    assert symlink_info is not None
    assert symlink_info.is_symlink is True
    assert symlink_info.is_dir is True  # Should also be marked as directory
    assert symlink_info.symlink_target_fsp is not None


@requires_symlinks
def test_broken_symlink_detection(test_dir, filestore):
    """Test that broken symlinks are detected and returned with is_symlink=True"""
    # Create a broken symlink
    broken_link_path = os.path.join(test_dir, "broken_link")
    os.symlink("/nonexistent/path", broken_link_path)

    # Get file infos - broken symlink should be included
    file_infos = list(filestore.yield_file_infos(None))

    # Find the broken symlink in results
    broken_link_info = next((f for f in file_infos if f.name == "broken_link"), None)

    assert broken_link_info is not None, "Broken symlink should be returned"
    assert broken_link_info.is_symlink is True, "Should be marked as symlink"
    assert broken_link_info.symlink_target_fsp is None, "Target should be None for broken symlink"


@requires_symlinks
def test_broken_symlink_within_share(test_dir):
    """Test that broken symlinks pointing to paths within a file share don't get symlink_target_fsp populated"""
    # Create a filestore
    fsp = FileSharePath(zone="test", name="test_share", mount_path=test_dir)
    filestore = Filestore(fsp)

    # Create a broken symlink that points to a non-existent file within the share
    broken_link_path = os.path.join(test_dir, "link_to_missing_file")
    missing_target = os.path.join(test_dir, "subdir", "nonexistent.txt")
    os.symlink(missing_target, broken_link_path)

    # Get file infos with fsps (so symlink resolution is attempted)
    file_infos = list(filestore.yield_file_infos("", fsps=[fsp]))

    # Find the broken symlink
    broken_link_info = next((f for f in file_infos if f.name == "link_to_missing_file"), None)

    # Verify the symlink is detected but target is not resolved
    assert broken_link_info is not None, "Broken symlink should be listed"
    assert broken_link_info.is_symlink is True, "Should be marked as symlink"
    assert broken_link_info.symlink_target_fsp is None, "symlink_target_fsp should be None for broken symlink even if target path matches share pattern"


# Filestore.validate_path() tests

def test_validate_path_valid_file(filestore):
    """Valid existing file returns None."""
    assert filestore.validate_path("test.txt") is None


def test_validate_path_valid_dir(filestore):
    """Valid existing directory returns None."""
    assert filestore.validate_path("subdir") is None


def test_validate_path_root(filestore):
    """Root (None) returns None."""
    assert filestore.validate_path(None) is None


def test_validate_path_nonexistent(filestore):
    """Nonexistent path returns error."""
    assert filestore.validate_path("no_such_file.txt") == "Path does not exist"


def test_validate_path_escape(filestore):
    """Path escape attempt returns confinement error."""
    assert filestore.validate_path("../outside.txt") == "Path is not within an allowed file share"


# --- _check_permissions ---

class TestCheckPermissions:

    def _make_stat(self, mode):
        """Create a mock stat_result with the given mode."""
        sr = MagicMock(spec=os.stat_result)
        sr.st_mode = mode
        return sr

    def test_owner_read_write(self):
        mode = stat.S_IRUSR | stat.S_IWUSR
        sr = self._make_stat(mode)
        has_read, has_write = FileInfo._check_permissions(sr, "alice", "alice", "staff")
        assert has_read is True
        assert has_write is True

    def test_owner_read_only(self):
        mode = stat.S_IRUSR
        sr = self._make_stat(mode)
        has_read, has_write = FileInfo._check_permissions(sr, "alice", "alice", "staff")
        assert has_read is True
        assert has_write is False

    def test_owner_no_permissions(self):
        mode = 0
        sr = self._make_stat(mode)
        has_read, has_write = FileInfo._check_permissions(sr, "alice", "alice", "staff")
        assert has_read is False
        assert has_write is False

    def test_group_member_read_write(self):
        mode = stat.S_IRGRP | stat.S_IWGRP
        sr = self._make_stat(mode)
        user_groups = {"staff", "dev"}
        has_read, has_write = FileInfo._check_permissions(
            sr, "bob", "alice", "staff", user_groups=user_groups
        )
        assert has_read is True
        assert has_write is True

    def test_group_member_read_only(self):
        mode = stat.S_IRGRP
        sr = self._make_stat(mode)
        user_groups = {"staff"}
        has_read, has_write = FileInfo._check_permissions(
            sr, "bob", "alice", "staff", user_groups=user_groups
        )
        assert has_read is True
        assert has_write is False

    def test_other_user_read_write(self):
        mode = stat.S_IROTH | stat.S_IWOTH
        sr = self._make_stat(mode)
        user_groups = {"dev"}  # not in "staff"
        has_read, has_write = FileInfo._check_permissions(
            sr, "charlie", "alice", "staff", user_groups=user_groups
        )
        assert has_read is True
        assert has_write is True

    def test_other_user_no_permissions(self):
        mode = stat.S_IRUSR | stat.S_IWUSR  # only owner
        sr = self._make_stat(mode)
        user_groups = {"dev"}
        has_read, has_write = FileInfo._check_permissions(
            sr, "charlie", "alice", "staff", user_groups=user_groups
        )
        assert has_read is False
        assert has_write is False

    def test_owner_check_takes_priority_over_group(self):
        """Owner permissions apply even if group perms are more permissive."""
        mode = stat.S_IRGRP | stat.S_IWGRP  # group has rw, owner has nothing
        sr = self._make_stat(mode)
        user_groups = {"staff"}
        has_read, has_write = FileInfo._check_permissions(
            sr, "alice", "alice", "staff", user_groups=user_groups
        )
        # Owner match checked first, owner has no perms
        assert has_read is False
        assert has_write is False

    def test_group_check_takes_priority_over_other(self):
        """Group permissions apply even if other perms are more permissive."""
        mode = stat.S_IROTH | stat.S_IWOTH  # only other has perms
        sr = self._make_stat(mode)
        user_groups = {"staff"}
        has_read, has_write = FileInfo._check_permissions(
            sr, "bob", "alice", "staff", user_groups=user_groups
        )
        # Group match, but group has no perms
        assert has_read is False
        assert has_write is False


# --- _get_user_groups ---

class TestGetUserGroups:

    @patch("fileglancer.utils.grp")
    @patch("fileglancer.utils.pwd")
    @patch("fileglancer.utils.os.getgrouplist")
    def test_uses_getgrouplist_not_getgrall(self, mock_getgrouplist, mock_pwd, mock_grp):
        """Resolves the user's gids via os.getgrouplist, the same lookup the worker uses."""
        mock_pwd.getpwnam.return_value = MagicMock(pw_gid=100)
        mock_getgrouplist.return_value = [100, 200, 300]
        mock_grp.getgrgid.side_effect = lambda gid: MagicMock(gr_name={100: "primary", 200: "staff", 300: "dev"}[gid])

        assert FileInfo._get_user_groups("alice") == {"primary", "staff", "dev"}
        mock_getgrouplist.assert_called_once_with("alice", 100)
        mock_grp.getgrall.assert_not_called()

    @patch("fileglancer.utils.grp")
    @patch("fileglancer.utils.pwd")
    @patch("fileglancer.utils.os.getgrouplist")
    def test_skips_gids_with_no_group_entry(self, mock_getgrouplist, mock_pwd, mock_grp):
        mock_pwd.getpwnam.return_value = MagicMock(pw_gid=100)
        mock_getgrouplist.return_value = [100, 999]
        mock_grp.getgrgid.side_effect = lambda gid: {100: MagicMock(gr_name="primary")}.get(gid) or (_ for _ in ()).throw(KeyError(gid))

        assert FileInfo._get_user_groups("alice") == {"primary"}

    @patch("fileglancer.utils.pwd")
    def test_handles_unknown_user(self, mock_pwd):
        """Returns empty set if user doesn't exist: it is a UI hint, not an access check."""
        mock_pwd.getpwnam.side_effect = KeyError("no such user")
        assert FileInfo._get_user_groups("nonexistent") == set()



# --- _file_info_from_direntry ---

class TestFileInfoFromDirentry:

    @pytest.fixture
    def direntry_dir(self):
        """Create a temp directory with files for DirEntry tests."""
        temp_dir = tempfile.mkdtemp()
        chroot = os.path.join(temp_dir, "chroot")
        os.makedirs(os.path.join(chroot, "subdir"))
        with open(os.path.join(chroot, "file.txt"), "w") as f:
            f.write("content")
        yield chroot
        shutil.rmtree(temp_dir)

    @pytest.fixture
    def direntry_store(self, direntry_dir):
        fsp = FileSharePath(zone="test", name="test", mount_path=direntry_dir)
        return Filestore(fsp)

    def test_regular_file(self, direntry_dir, direntry_store):
        """DirEntry for a regular file produces correct FileInfo."""
        with os.scandir(direntry_dir) as entries:
            file_entry = next(e for e in entries if e.name == "file.txt")
        info = direntry_store._file_info_from_direntry(file_entry)
        assert info.name == "file.txt"
        assert not info.is_dir
        assert not info.is_symlink
        assert info.size == len("content")

    def test_directory(self, direntry_dir, direntry_store):
        """DirEntry for a directory produces correct FileInfo."""
        with os.scandir(direntry_dir) as entries:
            dir_entry = next(e for e in entries if e.name == "subdir")
        info = direntry_store._file_info_from_direntry(dir_entry)
        assert info.name == "subdir"
        assert info.is_dir
        assert info.size == 0

    @requires_symlinks
    def test_symlink(self, direntry_dir, direntry_store):
        """DirEntry for a symlink is detected correctly."""
        target = os.path.join(direntry_dir, "file.txt")
        link = os.path.join(direntry_dir, "link_to_file")
        os.symlink(target, link)

        with os.scandir(direntry_dir) as entries:
            link_entry = next(e for e in entries if e.name == "link_to_file")
        info = direntry_store._file_info_from_direntry(link_entry)
        assert info.name == "link_to_file"
        assert info.is_symlink

    @requires_symlinks
    def test_broken_symlink(self, direntry_dir, direntry_store):
        """DirEntry for a broken symlink is handled gracefully."""
        link = os.path.join(direntry_dir, "broken_link")
        os.symlink("/nonexistent/target", link)

        with os.scandir(direntry_dir) as entries:
            link_entry = next(e for e in entries if e.name == "broken_link")
        info = direntry_store._file_info_from_direntry(link_entry)
        assert info.name == "broken_link"
        assert info.is_symlink
        assert info.symlink_target_fsp is None
