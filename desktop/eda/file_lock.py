"""Process-wide file locking for Linux workers and native Windows validation."""
from contextlib import contextmanager
from pathlib import Path


@contextmanager
def exclusive_lock(file):
    with Path(file).open('a+b') as guard:
        try:
            import fcntl
        except ImportError:
            import msvcrt
            # Lock beyond EOF without writing a sentinel into another owner's lock.
            guard.seek(0)
            import errno
            import time
            while True:
                try:
                    msvcrt.locking(guard.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError as error:
                    if error.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                        raise
                    time.sleep(0.05)
            try:
                yield
            finally:
                guard.seek(0)
                msvcrt.locking(guard.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            fcntl.flock(guard, fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(guard, fcntl.LOCK_UN)
