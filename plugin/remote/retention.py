#!/usr/bin/env python3
"""Retain evaluation reports and recent completed remote packages."""
from __future__ import annotations

import argparse
import base64
import binascii
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import time

if sys.platform == 'linux':
    import fcntl


UUID = r'[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
EVAL_ATTEMPT = re.compile(r'attempt-' + UUID)
VALIDATION_ATTEMPT = re.compile(r'submission-validation-' + UUID)
GENERATION = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]*')
EVAL_STATUSES = ('pass', 'compile_fail', 'accuracy_fail', 'perf_fail', 'timeout', 'error')
VALIDATION_STATUSES = ('installed', 'validated', 'partial', 'failed', 'blocked', 'unsupported')
LEASE_FILE = '.canness-retention-lease'
ORPHAN_AFTER_NS = 86400 * 10**9


def plain_type(path: Path, check) -> bool:
    try:
        details = path.lstat()
    except OSError:
        return False
    attributes = getattr(details, 'st_file_attributes', 0)
    return check(details.st_mode) and not attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT


@contextmanager
def pinned_directory(path: Path):
    """Anchor remote Linux operations to directory descriptors without following links."""
    if sys.platform != 'linux':
        if not all(plain_type(part, stat.S_ISDIR) for part in (path, *path.parents)):
            raise NotADirectoryError(str(path))
        yield path
        return

    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(path.anchor, flags)
    try:
        for part in path.parts[1:]:
            child_fd = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child_fd
        # rmtree checks inodes during recursion, and this kernel path also
        # keeps the parent anchored on Python 3.10, before rmtree had dir_fd.
        yield Path(f'/proc/self/fd/{fd}')
    finally:
        os.close(fd)


def regular_file_open(path, flags, mode=0o666):
    return os.open(path, flags | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0), mode)


def completion(path: Path, generation: str | None) -> tuple[int, str] | None:
    try:
        with pinned_directory(path.parent) as parent:
            marker = parent / path.name
            if not plain_type(marker, stat.S_ISREG):
                return None
            with open(marker, encoding='utf-8', opener=regular_file_open) as stream:
                details = os.fstat(stream.fileno())
                if not stat.S_ISREG(details.st_mode):
                    return None
                report = json.load(stream)
    except (OSError, ValueError, RecursionError):
        return None
    if not isinstance(report, dict):
        return None
    if generation is not None:
        completed = report.get('generationId') == generation and report.get('status') in EVAL_STATUSES
    else:
        completed = report.get('status') in VALIDATION_STATUSES
    return (details.st_mtime_ns, report['status']) if completed else None


def attempt_names(path: Path, pattern: re.Pattern[str]) -> list[str]:
    try:
        with pinned_directory(path) as parent:
            return [child.name for child in parent.iterdir()
                    if pattern.fullmatch(child.name) and plain_type(child, stat.S_ISDIR)]
    except OSError:
        return []


def ignore_already_removed(_operation, _path, error):
    if not isinstance(error[1], FileNotFoundError):
        raise error[1]


def remove_attempt(path: Path) -> None:
    try:
        with pinned_directory(path.parent) as parent:
            attempt = parent / path.name
            if plain_type(attempt, stat.S_ISDIR):
                shutil.rmtree(attempt, onerror=ignore_already_removed)
    except (FileNotFoundError, NotADirectoryError):
        # Another cleanup may have removed the same attempt first.
        pass


@contextmanager
def idle_attempt(path: Path):
    with pinned_directory(path) as directory:
        if sys.platform != 'linux':
            yield
            return
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield
        finally:
            os.close(fd)


def expired_lease(path: Path, deadline: int) -> bytes | None:
    if sys.platform != 'linux':
        return None
    try:
        with pinned_directory(path) as directory:
            marker = directory / LEASE_FILE
            if plain_type(marker, stat.S_ISREG):
                with open(marker, 'rb', opener=regular_file_open) as stream:
                    details = os.fstat(stream.fileno())
                    if stat.S_ISREG(details.st_mode) and details.st_mtime_ns < deadline:
                        kind = stream.read(8)
                        if kind in (b'formal\n', b'probe\n'):
                            return kind
    except OSError:
        pass
    return None


def ensure_directory(path: Path) -> None:
    if path == path.parent:
        return
    try:
        with pinned_directory(path):
            return
    except (FileNotFoundError, NotADirectoryError):
        ensure_directory(path.parent)
        with pinned_directory(path.parent) as parent:
            (parent / path.name).mkdir(exist_ok=True)


def save_diagnostics(outgoing: Path, diagnostics: bytes) -> None:
    ensure_directory(outgoing)
    with pinned_directory(outgoing) as directory:
        log = directory / 'runner.log'
        try:
            fd = regular_file_open(log, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            if not plain_type(log, stat.S_ISREG):
                raise
            return
        with os.fdopen(fd, 'wb') as stream:
            stream.write(diagnostics)


def discard_package(incoming: Path, outgoing: Path, diagnostics: bytes = b'') -> None:
    if incoming == outgoing or incoming in outgoing.parents:
        return
    try:
        with idle_attempt(incoming):
            if diagnostics:
                save_diagnostics(outgoing, diagnostics)
            else:
                with pinned_directory(outgoing):
                    pass
            remove_attempt(incoming)
    except OSError:
        # An active, inaccessible or concurrently removed attempt can be retried later.
        return


def prune_eval(inbox: Path, outbox: Path, generation: str, current: str, keep: int,
               discard_current: bool, diagnostics: bytes) -> None:
    deadline = time.time_ns() - ORPHAN_AFTER_NS
    completed = []
    for scope in attempt_names(inbox, GENERATION):
        for name in attempt_names(inbox / scope, EVAL_ATTEMPT):
            incoming, outgoing = inbox / scope / name, outbox / scope / name
            if incoming == outbox or incoming in outbox.parents:
                continue
            if scope == generation and name == current:
                if discard_current:
                    discard_package(incoming, outgoing, diagnostics)
                else:
                    result = completion(outgoing / scope / 'results.json', scope)
                    if result is not None and result[1] == 'pass':
                        completed.append((result[0], name, incoming, outgoing))
                continue
            expired = expired_lease(incoming, deadline)
            if scope != generation and not expired:
                continue
            result = completion(outgoing / scope / 'results.json', scope)
            if result is None:
                if expired:
                    discard_package(incoming, outgoing, b'No complete runner report was available when this attempt expired.\n')
            elif result[1] != 'pass' or expired == b'probe\n':
                discard_package(incoming, outgoing)
            elif scope == generation:
                completed.append((result[0], name, incoming, outgoing))
    for _, name, incoming, outgoing in sorted(completed, reverse=True)[keep:]:
        if name != current:
            discard_package(incoming, outgoing)


def prune_validation(inbox: Path, current: str, keep: int) -> None:
    completed = []
    for name in attempt_names(inbox, VALIDATION_ATTEMPT):
        attempt = inbox / name
        result = completion(attempt / 'validation-result.json', None)
        if result is not None:
            completed.append((result[0], name, attempt))
    for _, name, attempt in sorted(completed, reverse=True)[keep:]:
        if name != current:
            remove_attempt(attempt)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest='mode', required=True)
    eval_parser = modes.add_parser('eval')
    eval_parser.add_argument('--outbox', required=True)
    eval_parser.add_argument('--generation', required=True)
    eval_parser.add_argument('--discard-current', action='store_true')
    eval_parser.add_argument('--diagnostics', default='')
    validation_parser = modes.add_parser('validation')
    for mode in (eval_parser, validation_parser):
        mode.add_argument('--inbox', required=True)
        mode.add_argument('--current', required=True)
        mode.add_argument('--keep', type=int, required=True)
    args = parser.parse_args()
    generation = getattr(args, 'generation', None)
    outbox = getattr(args, 'outbox', None)
    for root in (args.inbox, outbox):
        if root is not None and (not root or '..' in Path(root).parts):
            parser.error('cleanup roots must be nonempty paths without parent traversal')
    pattern = EVAL_ATTEMPT if args.mode == 'eval' else VALIDATION_ATTEMPT
    if not pattern.fullmatch(args.current) or (generation is not None and not GENERATION.fullmatch(generation)):
        parser.error('invalid current attempt or generation name')
    if args.keep < 0:
        parser.error('--keep must be nonnegative')
    inbox = Path(args.inbox).absolute()
    if args.keep == 0:
        return 0
    if args.mode == 'eval':
        try:
            diagnostics = base64.b64decode(args.diagnostics, validate=True)
        except binascii.Error:
            parser.error('invalid diagnostics encoding')
        if len(diagnostics) > 8192:
            parser.error('diagnostics exceed 8192 bytes')
        prune_eval(inbox, Path(outbox).absolute(), generation, args.current, args.keep,
                   args.discard_current, diagnostics)
    else:
        prune_validation(inbox, args.current, args.keep)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
