"""
A module that provides a simple interface for interacting with a file system,
rooted at a specific directory.
"""

import itertools
import os
import stat
import pwd
import grp
import shutil

from pydantic import BaseModel
from typing import Optional, Generator
from loguru import logger

from .database import find_fsp_in_paths
from .model import FileSharePath

# Default buffer size for streaming file contents
DEFAULT_BUFFER_SIZE = 8192


class RootCheckError(ValueError):
    """
    Raised when a path attempts to escape the root directory of a Filestore.
    This exception signals that the path may be an absolute path that belongs
    to a different file share and should trigger fsp resolution logic.
    """
    def __init__(self, message: str, full_path: str):
        super().__init__(message)
        self.full_path = full_path

def inherit_group_write(path: str, fd: Optional[int] = None) -> None:
    """
    Add group-write to a file or directory this process has just created, when
    its parent directory is group-writable.

    The service umask (022) would otherwise leave new entries in a shared
    folder read-only to the rest of the group. A sticky parent is skipped:
    there, group members cannot replace each other's files, so group-write
    would grant a privilege the directory withholds. So is an entry whose group
    differs from the parent's (no setgid on the parent): group-write would go
    to the creator's primary group, not the folder's. So is an entry without
    group-read, which a private umask such as 077 produces.

    Pass ``fd`` for a file that is already open, so the mode change lands on
    that exact inode. Without it, ``path`` must be a directory, and one that
    already has entries is left alone.

    Best-effort: a filesystem that refuses the chmod must not fail the create.
    """
    opened = fd is None
    try:
        parent = os.stat(os.path.dirname(path))
        if not parent.st_mode & stat.S_IWGRP or parent.st_mode & stat.S_ISVTX:
            return
        if opened:
            # O_NOFOLLOW: a group member can replace the new directory with a
            # symlink, and chmod by path would follow it to any file we own.
            fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            # They can also rename another directory of ours into its place;
            # the one we just created is still empty.
            if os.listdir(fd):
                return
        st = os.fstat(fd)
        # Already group-writable: skip the chmod, which can rewrite an ACL mask.
        if (st.st_gid != parent.st_gid or not st.st_mode & stat.S_IRGRP
                or st.st_mode & stat.S_IWGRP):
            return
        # OR into the current mode so a directory keeps its inherited setgid bit.
        os.fchmod(fd, stat.S_IMODE(st.st_mode) | stat.S_IWGRP)
    except OSError as e:
        logger.warning(f"Could not add group-write to {path}: {e}")
    finally:
        if opened and fd is not None:
            os.close(fd)


def open_for_write(path: str):
    """
    Open a file for binary writing, truncating it, like ``open(path, 'wb')``.
    A file this call creates inherits group-write from its parent directory
    (see inherit_group_write); an existing file keeps its mode.
    """
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o666)
    except FileExistsError:
        return open(path, 'wb')
    inherit_group_write(path, fd)
    return os.fdopen(fd, 'wb')


def makedirs_inheriting(path: str) -> None:
    """
    ``os.makedirs(path, exist_ok=True)``, with each directory this call creates
    inheriting group-write from its parent (see inherit_group_write).
    """
    path = os.path.abspath(path)
    if os.path.isdir(path):
        return
    parent = os.path.dirname(path)
    if parent != path:
        makedirs_inheriting(parent)
    try:
        os.mkdir(path)
    except FileExistsError:
        # Lost a race with another creator; only a non-directory is an error.
        if not os.path.isdir(path):
            raise
        return
    inherit_group_write(path)


class FileInfo(BaseModel):
    """
    A class that represents a file or directory in a Filestore.
    """
    name: str
    path: Optional[str] = None
    absolute_path: Optional[str] = None
    size: int
    is_dir: bool
    permissions: str
    owner: Optional[str] = None
    group: Optional[str] = None
    last_modified: Optional[float] = None
    hasRead: Optional[bool] = None
    hasWrite: Optional[bool] = None
    is_symlink: bool = False
    symlink_target_fsp: Optional[dict] = None  # {"fsp_name": str, "subpath": str}

    @staticmethod
    def _safe_readlink(path: str, root_path: Optional[str] = None) -> Optional[str]:
        """
        Safely read a symlink target.

        This wrapper centralizes symlink reading with defense-in-depth validation.
        When root_path is provided, verifies the symlink's parent directory is
        within the allowed root before calling os.readlink(). This check uses
        the parent directory (not realpath of the symlink itself) because
        realpath would resolve the symlink to its target, which may legitimately
        be outside root for cross-share symlinks.
        """
        try:
            if root_path is not None:
                root_real = os.path.realpath(root_path)
                # Check the symlink's parent directory is within root
                # (don't resolve the symlink itself - that would check the target)
                parent_real = os.path.realpath(os.path.dirname(path))
                if not (parent_real == root_real or parent_real.startswith(root_real + os.sep)):
                    logger.warning(f"Refusing to read symlink outside root: {path}")
                    return None
            result = os.readlink(path)
            # Windows prefixes symlink targets with \\?\ (extended-length path).
            # Strip it so path comparisons work uniformly.
            if result.startswith("\\\\?\\"):
                result = result[4:]
            return result
        except OSError as e:
            logger.warning(f"Failed to read symlink target for {path}: {e}")
            return None

    @classmethod
    def _get_symlink_target_fsp(cls, absolute_path: str, is_symlink: bool,
                                fsps: Optional[list], root_path: Optional[str]) -> Optional[dict]:
        """
        Resolve a symlink target to a file share path.

        Returns a dict with fsp_name and subpath if the target is in a known file share,
        or None if not a symlink, target not found, or target not in any file share.
        """
        if not is_symlink or not fsps:
            return None

        # Read the symlink target safely
        target = cls._safe_readlink(absolute_path, root_path=root_path)
        if target is None:
            return None

        # Resolve to absolute path (relative symlinks need dirname context)
        if not os.path.isabs(target):
            target = os.path.join(os.path.dirname(absolute_path), target)
        target = os.path.abspath(target)

        # Try to find which file share contains this target
        try:
            match = find_fsp_in_paths(fsps, target)
            if match:
                fsp, subpath = match

                # Reconstruct the canonical target path from the file share root
                # and the returned subpath so we only operate within managed roots.
                if subpath:
                    validated_target = os.path.realpath(os.path.join(fsp.mount_path, subpath))
                else:
                    validated_target = os.path.realpath(fsp.mount_path)

                # Check if the symlink target actually exists within the resolved location.
                # If it doesn't exist, return None (broken symlink)
                if not os.path.exists(validated_target):
                    return None

                return {"fsp_name": fsp.name, "subpath": subpath}
        except (FileNotFoundError, PermissionError, OSError):
            # Target doesn't exist or isn't accessible
            pass

        return None

    @classmethod
    def from_stat(cls, path: str, absolute_path: str,
                  lstat_result: os.stat_result, stat_result: os.stat_result,
                  current_user: str = None, fsps: Optional[list] = None,
                  root_path: Optional[str] = None,
                  user_groups: Optional[set[str]] = None):
        """
        Create FileInfo from pre-computed stat results.

        Args:
            path: Relative path within the filestore.
            absolute_path: Absolute filesystem path (used for basename and symlink resolution).
            lstat_result: Result of os.lstat() on the path (detects symlinks).
            stat_result: Result of os.stat() or lstat for broken symlinks.
            current_user: Username for permission checking (optional).
            fsps: List of FileSharePath objects for symlink target resolution (optional).
            root_path: Filestore root for defense-in-depth validation in symlink reading (optional).
            user_groups: Pre-computed user group set to avoid a per-file lookup (optional).
        """
        if path is None or path == "":
            raise ValueError("Path cannot be None or empty")

        is_symlink = stat.S_ISLNK(lstat_result.st_mode)
        is_dir = stat.S_ISDIR(stat_result.st_mode)
        size = 0 if is_dir else stat_result.st_size
        # Do not expose the name of the root directory
        name = '' if path == '.' else os.path.basename(absolute_path)
        permissions = stat.filemode(stat_result.st_mode)
        last_modified = stat_result.st_mtime

        try:
            owner = pwd.getpwuid(stat_result.st_uid).pw_name
        except (KeyError, AttributeError):
            owner = str(stat_result.st_uid)

        try:
            group = grp.getgrgid(stat_result.st_gid).gr_name
        except (KeyError, AttributeError):
            group = str(stat_result.st_gid)

        # Calculate read/write permissions for current user
        hasRead = None
        hasWrite = None
        if current_user is not None:
            hasRead, hasWrite = cls._check_permissions(stat_result, current_user, owner, group, user_groups)

        # Resolve symlink target to file share path if applicable
        symlink_target_fsp = cls._get_symlink_target_fsp(absolute_path, is_symlink, fsps, root_path)

        return cls(
            name=name,
            path=path,
            absolute_path=absolute_path,
            size=size,
            is_dir=is_dir,
            permissions=permissions,
            owner=owner,
            group=group,
            last_modified=last_modified,
            hasRead=hasRead,
            hasWrite=hasWrite,
            is_symlink=is_symlink,
            symlink_target_fsp=symlink_target_fsp
        )

    @staticmethod
    def _get_user_groups(username: str) -> set[str]:
        """All groups a user belongs to, as a UI permission hint. Call once per listing, not per file."""
        from .utils import get_user_groups
        try:
            return set(get_user_groups(username))
        except (KeyError, OSError):
            return set()

    @staticmethod
    def _check_permissions(stat_result: os.stat_result, current_user: str,
                           owner: str, group: str,
                           user_groups: Optional[set[str]] = None) -> tuple[bool, bool]:
        """Check if current user has read and write permission.

        Args:
            user_groups: Pre-computed set of group names the user belongs to.
                When provided, avoids a group lookup per file.
        """
        mode = stat_result.st_mode

        if current_user == owner:
            return bool(mode & stat.S_IRUSR), bool(mode & stat.S_IWUSR)

        if user_groups is None:
            user_groups = FileInfo._get_user_groups(current_user)

        if group in user_groups:
            return bool(mode & stat.S_IRGRP), bool(mode & stat.S_IWGRP)

        return bool(mode & stat.S_IROTH), bool(mode & stat.S_IWOTH)


class Filestore:
    """
    A class that provides a simple interface for interacting with a file system,
    rooted at a specific directory.
    """

    def __init__(self, file_share_path: FileSharePath):
        """
        Create a Filestore with the given root path.
        Expands ~ to the current user's home directory if present.
        """
        # Expand ~/ to the user's home directory (within user context)
        expanded_path = os.path.expanduser(file_share_path.mount_path)
        # Use realpath to resolve symlinks for consistent path operations (e.g., /var -> /private/var on macOS)
        self.root_path = os.path.realpath(expanded_path)


    def _check_path_in_root(self, path: Optional[str]) -> str:
        """
        Check if a path is within the root directory and return the full path.

        Args:
            path (str): The relative path to check.

        Returns:
            str: The full path to the file or directory.

        Raises:
            RootCheckError: If path attempts to escape root directory
        """
        if path is None or path == "":
            full_path = self.root_path
        else:
            # Resolve symlinks and normalize the path
            full_path = os.path.realpath(os.path.join(self.root_path, path))
            root_real = os.path.realpath(self.root_path)

            # Ensure the resolved path is within the resolved root
            if not full_path.startswith(root_real + os.sep) and full_path != root_real:
                raise RootCheckError(f"Path ({full_path}) attempts to escape root directory ({root_real})", full_path)
        return full_path


    def resolve_file(self, path: str, within: Optional[str] = None) -> str:
        """Real path of a regular file for another process to open on the user's behalf.

        Symlinks are followed and the target must stay inside the root and, when
        given, inside the share-relative directory ``within`` (a data link's path).

        Raises RootCheckError when the path escapes either bound and
        FileNotFoundError when it is not a regular file.
        """
        real = self._check_path_in_root(path)
        if within:
            bound = self._check_path_in_root(within)
            if real != bound and not real.startswith(bound + os.sep):
                raise RootCheckError(f"Path ({real}) escapes shared path ({bound})", real)
        if not os.path.isfile(real):
            raise FileNotFoundError(path)
        return real

    def _get_file_info_from_path(self, full_path: str, current_user: str = None,
                                    fsps: Optional[list] = None,
                                    user_groups: Optional[set[str]] = None) -> FileInfo:
        """
        Get the FileInfo for a file or directory at the given path.

        full_path comes from either:
        1. _check_path_in_root() which validates user input against the root
        2. os.path.join(verified_directory, entry) where entry is from os.listdir()

        In both cases, the path has been validated or constructed from validated
        components. We pass full_path (not realpath) to from_stat so that lstat()
        can detect symlinks. Symlink targets may be outside the root (cross-fileshare
        symlinks), which is valid - we detect and report them without following.

        All filesystem I/O (lstat/stat) is performed here rather than in
        FileInfo.from_stat so that path validation and I/O are in the same
        method, which allows static analysis tools (CodeQL) to see that the
        path is sanitized before use.
        """
        root_real = os.path.realpath(self.root_path)

        # Defense-in-depth: normalize full_path with abspath (resolves ".."
        # without following symlinks) and verify it is within root before any
        # filesystem operations. We use abspath (not realpath) because symlinks
        # may legitimately point to targets outside root for cross-share links.
        full_path = os.path.abspath(full_path)

        def _is_within_root(p: str) -> bool:
            return p == root_real or p.startswith(root_real + os.sep)

        # Check the normalized path string is under root (catches .. traversal)
        if not _is_within_root(full_path):
            raise RootCheckError(
                f"Path ({full_path}) is outside root directory ({root_real})",
                full_path,
            )

        # Check the resolved parent is under root (catches symlink-based traversal
        # e.g. /root/data/symlink_to_etc/passwd where symlink_to_etc -> /etc)
        # Skip when full_path is the root itself, since root's parent is above root.
        if full_path != root_real:
            parent_real = os.path.realpath(os.path.dirname(full_path))
            if not _is_within_root(parent_real):
                raise RootCheckError(
                    f"Path ({full_path}) resolves outside root directory ({root_real})",
                    full_path,
                )

        # Use the resolved parent plus the basename rather than realpath(full_path)
        # so a symlink is reported at its own location relative to root, not its
        # target. Resolving the final component of a broken symlink follows it to a
        # nonexistent target; on Windows an absolute target like "/nonexistent/path"
        # resolves onto another drive and os.path.relpath then raises ValueError.
        if full_path == root_real:
            rel_path = '.'
        else:
            full_real = os.path.join(parent_real, os.path.basename(full_path))
            if full_real == root_real:
                rel_path = '.'
            else:
                rel_path = os.path.relpath(full_real, root_real)

        # Perform all filesystem stat calls here, after validation.
        lstat_result = os.lstat(full_path)
        is_symlink = stat.S_ISLNK(lstat_result.st_mode)
        if is_symlink:
            try:
                stat_result = os.stat(full_path)
            except (FileNotFoundError, PermissionError, OSError) as e:
                logger.warning(f"Broken symlink detected: {full_path}: {e}")
                stat_result = lstat_result
        else:
            stat_result = os.stat(full_path)

        return FileInfo.from_stat(
            rel_path, full_path, lstat_result, stat_result,
            current_user=current_user, fsps=fsps,
            root_path=self.root_path,
            user_groups=user_groups,
        )


    def _file_info_from_direntry(self, entry: os.DirEntry, current_user: str = None,
                                    fsps: Optional[list] = None,
                                    user_groups: Optional[set[str]] = None) -> FileInfo:
        """Build a FileInfo from a DirEntry, using entry.stat() instead of os.lstat/os.stat.

        DirEntry.stat(follow_symlinks=False) uses fstatat() with the directory fd
        still open, which is significantly faster than os.lstat() on a full path.

        This method is only called from yield_file_infos_paginated where the
        parent directory was already validated by _check_path_in_root, so entries
        from os.scandir() are guaranteed to be within root.
        """
        root_real = os.path.realpath(self.root_path)
        full_path = entry.path

        lstat_result = entry.stat(follow_symlinks=False)
        is_symlink = stat.S_ISLNK(lstat_result.st_mode)
        if is_symlink:
            try:
                stat_result = entry.stat(follow_symlinks=True)
            except (FileNotFoundError, PermissionError, OSError) as e:
                logger.warning(f"Broken symlink detected: {full_path}: {e}")
                stat_result = lstat_result
        else:
            stat_result = lstat_result

        # Resolve the parent directory but not the entry itself, so a symlink is
        # reported at its own location relative to root rather than at its target.
        # Following the final component would resolve a broken symlink to its
        # (possibly nonexistent) target; on Windows an absolute target like
        # "/nonexistent/path" resolves onto another drive and os.path.relpath
        # then raises ValueError ("path is on mount 'D:', start on mount 'C:'").
        parent_real = os.path.realpath(os.path.dirname(full_path))
        full_real = os.path.join(parent_real, entry.name)
        if full_real == root_real:
            rel_path = '.'
        else:
            rel_path = os.path.relpath(full_real, root_real)

        return FileInfo.from_stat(
            rel_path, full_path, lstat_result, stat_result,
            current_user=current_user, fsps=fsps,
            root_path=self.root_path,
            user_groups=user_groups,
        )

    def get_root_path(self) -> str:
        """
        Get the root path of the Filestore.
        """
        return self.root_path


    def validate_path(self, path: Optional[str] = None) -> Optional[str]:
        """Validate that a path exists and is readable within this filestore.

        Returns an error message string if invalid, or None if valid.
        """
        try:
            full_path = self._check_path_in_root(path)
        except RootCheckError:
            return "Path is not within an allowed file share"
        if not os.path.exists(full_path):
            return "Path does not exist"
        if not os.access(full_path, os.R_OK):
            return "Path is not accessible"
        return None

    def get_absolute_path(self, relative_path: Optional[str] = None) -> str:
        """
        Get the absolute path of the Filestore.

        Args:
            relative_path (str): The relative path to the file or directory to get the absolute path for.
                May be None, in which case the root path is returned.

        Returns:
            str: The absolute path of the Filestore.
        """
        if relative_path is None or relative_path == "":
            return self.root_path
        return os.path.abspath(os.path.join(self.root_path, relative_path))


    def get_file_info(self, path: Optional[str] = None, current_user: str = None,
                      fsps: Optional[list] = None) -> FileInfo:
        """
        Get the FileInfo for a file or directory at the given path.

        Args:
            path (str): The relative path to the file or directory to get the FileInfo for.
                May be None, in which case the root directory is used.
            current_user (str): The username of the current user for permission checking.
                May be None, in which case hasRead and hasWrite will be None.
            fsps: List of FileSharePath objects for symlink target resolution.
                May be None, in which case symlink_target_fsp will be None.

        Raises:
            RootCheckError: If path attempts to escape root directory
        """
        if path is None or path == "":
            full_path = self.root_path
        else:
            full_path = os.path.join(self.root_path, path)
        return self._get_file_info_from_path(full_path, current_user, fsps)


    def check_is_binary(self, path: Optional[str] = None, sample_size: int = 4096) -> bool:
        """
        Check if a file is likely binary by reading a sample of its contents.

        Args:
            path (str): The relative path to the file to check.
                May be None, in which case the root is checked (always returns False for directories).
            sample_size (int): Number of bytes to read for binary detection. Defaults to 4096.

        Returns:
            bool: True if the file appears to be binary, False otherwise.
                Returns False for directories.

        Raises:
            ValueError: If path attempts to escape root directory
            FileNotFoundError: If the file does not exist
            PermissionError: If the file cannot be read
        """
        from .utils import is_likely_binary

        full_path = self._check_path_in_root(path)

        # Directories are not binary
        if os.path.isdir(full_path):
            return False

        try:
            with open(full_path, 'rb') as f:
                sample = f.read(sample_size)
                return is_likely_binary(sample)
        except Exception as e:
            # If we can't read the file, assume it's binary to be safe
            logger.warning(f"Could not read file sample for binary detection: {e}")
            return True


    def yield_file_infos_paginated(self, path: Optional[str] = None, current_user: str = None,
                                    fsps: Optional[list] = None, limit: int = 200,
                                    cursor: Optional[str] = None,
                                    *, max_count: int) -> tuple[list[FileInfo], bool, Optional[str], int, bool]:
        """
        Return a page of FileInfo objects for children of the given path.

        Uses os.scandir() for efficient directory listing. DirEntry.is_dir() is
        free (cached from readdir on Linux) so sorting dirs-first costs no extra
        syscalls. Only entries in the returned page are stat'd.

        Args:
            path: Relative path to the directory to list.
            current_user: Username for permission checking.
            fsps: List of FileSharePath objects for symlink target resolution.
            limit: Maximum number of entries to return.
            cursor: Name of the last entry from the previous page. Entries after
                this name (in sort order) are returned.
            max_count: Maximum number of directory entries to read and sort.
                Directories with more entries are truncated at this limit;
                files beyond max_count are not accessible via pagination.
                Required keyword arg — callers must pass the configured limit
                (e.g. Settings.max_directory_count) so the advertised and
                actual limits cannot drift.

        Returns:
            Tuple of (file_infos, has_more, next_cursor, total_count, is_truncated).
            total_count is capped at max_count. is_truncated is True when the
            directory has more entries than max_count.
        """
        full_path = self._check_path_in_root(path)

        # Compute user groups once for the entire listing
        user_groups = FileInfo._get_user_groups(current_user) if current_user else None

        # Read max_count + 1 entries: the extra one detects truncation without
        # reading the entire directory.
        with os.scandir(full_path) as scanner:
            entries = list(itertools.islice(scanner, max_count + 1))
        total_count = len(entries)
        is_truncated = total_count > max_count
        if is_truncated:
            entries = entries[:max_count]
            total_count = max_count
        entries.sort(key=lambda e: (not e.is_dir(follow_symlinks=False), e.name))

        # Apply cursor: skip past the cursor entry
        if cursor:
            cursor_index = None
            for i, e in enumerate(entries):
                if e.name == cursor:
                    cursor_index = i
                    break
            if cursor_index is not None:
                entries = entries[cursor_index + 1:]
            else:
                # Cursor not found (entry deleted?) — start from beginning
                pass

        # Apply limit
        has_more = len(entries) > limit
        page_entries = entries[:limit]

        # Build FileInfo using DirEntry.stat() (faster than os.lstat on full path)
        file_infos = []
        for entry in page_entries:
            try:
                file_infos.append(
                    self._file_info_from_direntry(entry, current_user, fsps, user_groups)
                )
            except PermissionError as e:
                logger.error(f"Permission denied accessing entry: {entry.path}: {e}")
                continue

        next_cursor = page_entries[-1].name if has_more and page_entries else None
        return file_infos, has_more, next_cursor, total_count, is_truncated

    def yield_file_infos(self, path: Optional[str] = None, current_user: str = None,
                          fsps: Optional[list] = None) -> Generator[FileInfo, None, None]:
        """
        Yield a FileInfo object for each child of the given path.

        Args:
            path (str): The relative path to the directory to list.
                May be None, in which case the root directory is listed.
            current_user (str): The username of the current user for permission checking.
                May be None, in which case hasRead and hasWrite will be None.
            fsps: List of FileSharePath objects for symlink target resolution.
                May be None, in which case symlink_target_fsp will be None for symlinks.

        Raises:
            PermissionError: If the path is not accessible due to permissions.
            FileNotFoundError: If the path does not exist.
        """
        full_path = self._check_path_in_root(path)

        # Compute user groups once for the entire listing
        user_groups = FileInfo._get_user_groups(current_user) if current_user else None

        entries = list(os.scandir(full_path))
        # Sort entries in alphabetical order, with directories listed first
        # DirEntry.is_dir() is free on Linux (cached from readdir)
        entries.sort(key=lambda e: (not e.is_dir(follow_symlinks=False), e.name))
        for entry in entries:
            try:
                yield self._file_info_from_direntry(entry, current_user, fsps, user_groups)
            except PermissionError as e:
                # Skip files we don't have permission to access
                logger.error(f"Permission denied accessing entry: {entry.path}: {e}")
                continue


    @staticmethod
    def _stream_contents(file_handle, buffer_size: int = DEFAULT_BUFFER_SIZE) -> Generator[bytes, None, None]:
        """Stream from an open file handle. Handle is closed when done."""
        try:
            while True:
                chunk = file_handle.read(buffer_size)
                if not chunk:
                    break
                yield chunk
        finally:
            file_handle.close()

    @staticmethod
    def _stream_range(start: int, end: int, content_length: int,
                      file_handle, buffer_size: int = DEFAULT_BUFFER_SIZE) -> Generator[bytes, None, None]:
        """Stream a byte range from an open file handle. Handle is closed when done."""
        try:
            file_handle.seek(start)
            remaining = content_length
            while remaining > 0:
                chunk_size = min(buffer_size, remaining)
                chunk = file_handle.read(chunk_size)
                if not chunk:
                    break
                yield chunk
                remaining -= len(chunk)
        finally:
            file_handle.close()

    def rename_file_or_dir(self, old_path: str, new_path: str):
        """
        Rename a file at the given old path to the new path.

        Args:
            old_path (str): The relative path to the file to rename.
            new_path (str): The new relative path for the file.

        Raises:
            ValueError: If either path attempts to escape root directory
        """
        if old_path is None or old_path == "":
            raise ValueError("Old path cannot be None or empty")
        if new_path is None or new_path == "":
            raise ValueError("New path cannot be None or empty")
        full_old_path = self._check_path_in_root(old_path)
        full_new_path = self._check_path_in_root(new_path)
        os.rename(full_old_path, full_new_path)


    def remove_file_or_dir(self, path: str):
        """
        Delete a file or (empty) directory at the given path.

        Args:
            path (str): The relative path to the file to delete.

        Raises:
            ValueError: If path is None or empty, or attempts to escape root directory
        """
        if path is None or path == "":
            raise ValueError("Path cannot be None or empty")
        full_path = self._check_path_in_root(path)
        if os.path.isdir(full_path):
            shutil.rmtree(full_path)
        else:
            os.remove(full_path)


    def create_dir(self, path: str):
        """
        Create a directory at the given path.

        Args:
            path (str): The relative path to the directory to create.

        Raises:
            ValueError: If path is None or empty, or attempts to escape root directory
        """
        if path is None or path == "":
            raise ValueError("Path cannot be None or empty")
        full_path = self._check_path_in_root(path)
        os.mkdir(full_path)
        inherit_group_write(full_path)


    def create_empty_file(self, path: str):
        """
        Create an empty file at the given path.

        Args:
            path (str): The relative path to the file to create.

        Raises:
            ValueError: If path is None or empty, or attempts to escape root directory
        """
        if path is None or path == "":
            raise ValueError("Path cannot be None or empty")
        full_path = self._check_path_in_root(path)
        open_for_write(full_path).close()


    def change_file_permissions(self, path: str, permissions: str):
        """
        Change the permissions of a file at the given path.

        Args:
            path (str): The relative path to the file to change the permissions of.
            permissions (str): The new permissions to set for the file.
                Must be a string of length 10, like '-rw-r--r--'.

        Raises:
            ValueError: If path is None or empty, or attempts to escape root directory,
                or permissions is not a string of length 10.
        """
        if path is None or path == "":
            raise ValueError("Path cannot be None or empty")
        if len(permissions) != 10:
            raise ValueError("Permissions must be a string of length 10")
        full_path = self._check_path_in_root(path)
        # Convert permission string (like '-rw-r--r--') to octal mode
        # Execute positions (3, 6, 9) can contain special characters:
        #   'x' = execute, 's'/'S' = setuid/setgid, 't'/'T' = sticky bit
        #   Lowercase = execute set, uppercase = execute not set
        mode = 0
        # Owner permissions (positions 1-3)
        if permissions[1] == 'r': mode |= stat.S_IRUSR
        if permissions[2] == 'w': mode |= stat.S_IWUSR
        if permissions[3] in ('x', 's'): mode |= stat.S_IXUSR
        if permissions[3] in ('s', 'S'): mode |= stat.S_ISUID
        # Group permissions (positions 4-6)
        if permissions[4] == 'r': mode |= stat.S_IRGRP
        if permissions[5] == 'w': mode |= stat.S_IWGRP
        if permissions[6] in ('x', 's'): mode |= stat.S_IXGRP
        if permissions[6] in ('s', 'S'): mode |= stat.S_ISGID
        # Other permissions (positions 7-9)
        if permissions[7] == 'r': mode |= stat.S_IROTH
        if permissions[8] == 'w': mode |= stat.S_IWOTH
        if permissions[9] in ('x', 't'): mode |= stat.S_IXOTH
        if permissions[9] in ('t', 'T'): mode |= stat.S_ISVTX
        os.chmod(full_path, mode)
