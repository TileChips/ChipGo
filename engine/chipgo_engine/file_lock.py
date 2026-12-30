"""Process-wide file locking for Linux workers and native Windows validation."""
import errno
import os
import time
from contextlib import ExitStack, contextmanager, suppress
from pathlib import Path


def _wait_for_lock(acquire, check_cancelled, wait=True):
    while True:
        if check_cancelled is not None:
            check_cancelled()
        try:
            return acquire()
        except OSError as error:
            if error.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                raise
            if not wait:
                raise BlockingIOError('Slot in use') from error
            time.sleep(0.05)


@contextmanager
def exclusive_lock(file, *, check_cancelled=None, wait=True, cleanup=False):
    path = Path(file)
    while True:
        if cleanup and path.is_symlink():
            raise ValueError('Invalid layout lock')
        with ExitStack() as files:
            if cleanup and os.name == 'nt':
                # A live Windows handle denies unlink. Once closed, stale
                # guards can be retired unless a new owner already opened it.
                def retire():
                    with suppress(FileNotFoundError, PermissionError):
                        path.unlink()
                files.callback(retire)
            guard = files.enter_context(path.open('a+b'))
            with _held(guard, check_cancelled, wait):
                if cleanup:
                    # An earlier owner can have unlinked the inode we waited on.
                    # Never enter the protected section holding a retired lock.
                    try:
                        if not os.path.samestat(os.fstat(guard.fileno()), path.lstat()):
                            continue
                    except FileNotFoundError:
                        continue
                try:
                    yield
                finally:
                    if cleanup and os.name != 'nt':
                        try:
                            if os.path.samestat(os.fstat(guard.fileno()), path.lstat()):
                                path.unlink()
                        except FileNotFoundError:
                            pass
                return


@contextmanager
def _held(guard, check_cancelled, wait):
    try:
        import fcntl
    except ImportError:
        import msvcrt
        # Lock beyond EOF without writing a sentinel into another owner's lock.
        guard.seek(0)
        _wait_for_lock(lambda: msvcrt.locking(guard.fileno(), msvcrt.LK_NBLCK, 1), check_cancelled, wait)
        try:
            yield
        finally:
            guard.seek(0)
            msvcrt.locking(guard.fileno(), msvcrt.LK_UNLCK, 1)
    else:
        if check_cancelled is None and wait:
            fcntl.flock(guard, fcntl.LOCK_EX)
        else:
            _wait_for_lock(lambda: fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB), check_cancelled, wait)
        try:
            yield
        finally:
            fcntl.flock(guard, fcntl.LOCK_UN)


@contextmanager
def capacity_slot(directory, name, capacity, check_cancelled):
    """Limit concurrent processes without a shared PID counter or stale leases."""
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with ExitStack() as stack:
        while True:
            check_cancelled()
            for index in range(capacity):
                try:
                    stack.enter_context(exclusive_lock(directory/f'{name}-{index}.lock', wait=False))
                except BlockingIOError:
                    continue
                yield
                return
            time.sleep(0.2)
