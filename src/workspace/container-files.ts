/** Trusted Python source, executed inside the same container and UID as the shell. */
export const containerFiles = String.raw`
import errno
import os
import signal
import stat
import sys
import tarfile
import time
import uuid

ROOT = "/workspace"
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
FILE_BYTES = 65536
PICTURE_BYTES = 3 * 1024 * 1024
SENT_BYTES = 10 * 1024 * 1024
MAX_WARNINGS = 50
skipped_count = 0

def warn_skip(kind, relative):
    global skipped_count
    skipped_count += 1
    if skipped_count <= MAX_WARNINGS:
        sys.stderr.write(f"warning: skipped {kind} {relative!r}\n")

def open_dir(parts):
    current = os.open(ROOT, DIRECTORY)
    try:
        for name in parts:
            child = os.open(name, DIRECTORY, dir_fd=current)
            os.close(current)
            current = child
        return current
    except BaseException:
        os.close(current)
        raise

def write_file(parent, name, limit=FILE_BYTES):
    try:
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("write requires a regular file")
        mode = info.st_mode & 0o700
    except FileNotFoundError:
        mode = 0o600
    temp = ".dashes-" + uuid.uuid4().hex
    fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=parent)
    try:
        with os.fdopen(fd, "wb") as dest:
            dest.write(sys.stdin.buffer.read(limit + 1))
            if dest.tell() > limit:
                raise ValueError("file exceeds size limit")
            os.fchmod(dest.fileno(), mode)
        os.replace(temp, name, src_dir_fd=parent, dst_dir_fd=parent)
    except BaseException:
        os.unlink(temp, dir_fd=parent)
        raise

def open_own(name, flags, parent, info):
    try:
        return os.open(name, flags, dir_fd=parent)
    except PermissionError:
        # The worker owns its files, so it may have taken away its own access.
        os.chmod(name, info.st_mode | 0o700, dir_fd=parent)
        return os.open(name, flags, dir_fd=parent)

def archive_dir(archive, parent, prefix="", depth=0):
    if depth > 64:
        raise ValueError("checkpoint directory depth exceeded")
    for name in sorted(os.listdir(parent)):
        relative = prefix + name
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if stat.S_ISLNK(info.st_mode):
            member = tarfile.TarInfo(relative)
            member.type = tarfile.SYMTYPE
            member.linkname = os.readlink(name, dir_fd=parent)
            archive.addfile(member)
            continue
        member = tarfile.TarInfo(relative)
        member.mode = info.st_mode & 0o700
        member.mtime = int(info.st_mtime)
        if stat.S_ISDIR(info.st_mode):
            try:
                child = open_own(name, DIRECTORY, parent, info)
            except OSError as error:
                if error.errno in (errno.ELOOP, errno.ENOTDIR):
                    warn_skip("symlink", relative)
                    continue
                raise
            member.type = tarfile.DIRTYPE
            archive.addfile(member)
            try:
                archive_dir(archive, child, relative + "/", depth + 1)
            finally:
                os.close(child)
        elif stat.S_ISREG(info.st_mode):
            try:
                fd = open_own(name, READ, parent, info)
            except OSError as error:
                if error.errno == errno.ELOOP:
                    warn_skip("symlink", relative)
                    continue
                raise
            with os.fdopen(fd, "rb") as source:
                before = os.fstat(source.fileno())
                if not stat.S_ISREG(before.st_mode):
                    warn_skip("special file", relative)
                    continue
                member.size = before.st_size
                archive.addfile(member, source)
                after = os.fstat(source.fileno())
                if (before.st_mtime_ns, before.st_ctime_ns) != (after.st_mtime_ns, after.st_ctime_ns):
                    raise ValueError("file changed during checkpoint")
        else:
            warn_skip("special file", relative)

def kill_op(op_id):
    marker = ("DASHES_OP=" + op_id).encode("utf-8")
    self_pid = os.getpid()
    for _ in range(3):
        procs = {}
        matched = set()
        match_groups = set()
        match_sessions = set()
        for entry in os.listdir("/proc"):
            if not entry.isdigit():
                continue
            pid = int(entry)
            if pid <= 1 or pid == self_pid:
                continue
            try:
                with open(f"/proc/{pid}/stat", "r") as handle:
                    stat_line = handle.read()
                fields = stat_line.rsplit(")", 1)[1].split()
                ppid, pgrp, sid = int(fields[1]), int(fields[2]), int(fields[3])
                procs[pid] = (ppid, pgrp, sid)
                with open(f"/proc/{pid}/environ", "rb") as handle:
                    env_bytes = handle.read()
                if marker in env_bytes.split(b"\x00"):
                    matched.add(pid)
                    if pgrp > 1:
                        match_groups.add(pgrp)
                    if sid > 1:
                        match_sessions.add(sid)
            except OSError:
                continue
        if not matched:
            break
        targets = set(matched)
        children = {}
        for pid, (ppid, pgrp, sid) in procs.items():
            children.setdefault(ppid, []).append(pid)
            if pgrp in match_groups or sid in match_sessions:
                targets.add(pid)
        stack = list(targets)
        while stack:
            current = stack.pop()
            for child in children.get(current, ()):
                if child not in targets and child > 1 and child != self_pid:
                    targets.add(child)
                    stack.append(child)
        for pid in targets:
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
        time.sleep(0.05)

try:
    action = sys.argv[1]
    if action == "kill":
        kill_op(sys.argv[2])
    elif action == "snapshot":
        # Stop anything still running in the background, so that no file changes while it is saved.
        try:
            os.kill(-1, signal.SIGKILL)
            time.sleep(0.05)
        except OSError:
            pass
        parent = open_dir([])
        try:
            with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as archive:
                archive_dir(archive, parent)
            if skipped_count > MAX_WARNINGS:
                sys.stderr.write(f"warning: skipped {skipped_count - MAX_WARNINGS} additional symlinks/special files\n")
        finally:
            os.close(parent)
    elif action == "restore":
        with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
            def safe_member(member, path):
                if member.issym():
                    # A link may point anywhere. It is only ever followed inside this container.
                    if member.name.startswith("/") or ".." in member.name.split("/"):
                        raise ValueError("checkpoint link is outside the workspace")
                    return member
                if not (member.isfile() or member.isdir()):
                    raise ValueError("checkpoint supports only files, directories and links")
                checked = tarfile.data_filter(member, path)
                # Preserve only the worker's permission bits, including script execute.
                return checked.replace(mode=(member.mode & 0o700))
            archive.extractall(ROOT, filter=safe_member)
    else:
        parts = [] if sys.argv[2] == "." else sys.argv[2].split("/")
        if action == "list":
            parent = open_dir(parts)
            try:
                import json
                print(json.dumps(sorted(os.listdir(parent)), ensure_ascii=True))
            finally:
                os.close(parent)
        else:
            if action == "put":
                for depth in range(1, len(parts)):
                    above = open_dir(parts[:depth - 1])
                    try:
                        os.mkdir(parts[depth - 1], 0o700, dir_fd=above)
                    except FileExistsError:
                        pass
                    finally:
                        os.close(above)
            parent = open_dir(parts[:-1])
            try:
                if action in ("read", "look", "take"):
                    with os.fdopen(os.open(parts[-1], READ, dir_fd=parent), "rb") as source:
                        if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
                            raise ValueError("read requires a regular file")
                        limit = {"read": FILE_BYTES, "look": PICTURE_BYTES, "take": SENT_BYTES}[action]
                        data = source.read(limit + 1)
                        if len(data) > limit:
                            raise ValueError("file exceeds size limit")
                        if action != "read":
                            import base64
                            data = base64.b64encode(data)
                        sys.stdout.buffer.write(data)
                elif action == "write":
                    write_file(parent, parts[-1])
                elif action == "put":
                    write_file(parent, parts[-1], PICTURE_BYTES)
                else:
                    raise ValueError("unknown file operation")
            finally:
                os.close(parent)
except (OSError, ValueError, tarfile.TarError) as error:
    sys.exit(str(error))
`
