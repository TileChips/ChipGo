"""Process-wide file locking for Linux workers and native Windows validation."""
import errno
import time
from contextlib import contextmanager
from pathlib import Path


def _wait_for_lock(acquire, check_cancelled):
    while True:
        if check_cancelled is not None:
            check_cancelled()
        try:
            return acquire()
        except OSError as error:
            if error.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                raise
            time.sleep(0.05)


@contextmanager
def exclusive_lock(file, *, check_cancelled=None):
    with Path(file).open('a+b') as guard:
        try:
            import fcntl
        except ImportError:
            import msvcrt
            # Lock beyond EOF without writing a sentinel into another owner's lock.
            guard.seek(0)
            _wait_for_lock(lambda: msvcrt.locking(guard.fileno(), msvcrt.LK_NBLCK, 1), check_cancelled)
            try:
                yield
            finally:
                guard.seek(0)
                msvcrt.locking(guard.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            if check_cancelled is None:
                fcntl.flock(guard, fcntl.LOCK_EX)
            else:
                _wait_for_lock(lambda: fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB), check_cancelled)
            try:
                yield
            finally:
                fcntl.flock(guard, fcntl.LOCK_UN)
