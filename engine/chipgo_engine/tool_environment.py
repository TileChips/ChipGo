"""Expose existing tools in the pinned Nix image; no downloads or host access."""
import glob
import os
import sys

def environment():
    env=dict(os.environ)
    compilers=sorted(glob.glob('/nix/store/*-gcc-wrapper-*/bin'))
    python=f'python{sys.version_info.major}.{sys.version_info.minor}'
    numpy=sorted(glob.glob(f'/nix/store/*-{python}-numpy-*/lib/{python}/site-packages'))
    utilities=sorted({p for name in ('gnused','gnugrep','coreutils','findutils','gawk','gnumake') for p in glob.glob('/nix/store/*-'+name+'-*/bin')})
    env['PATH']=os.pathsep.join(compilers+utilities+[env.get('PATH','')])
    env['PYTHONPATH']=os.pathsep.join(numpy+[env.get('PYTHONPATH','')])
    return env

if __name__=='__main__':
    os.execvpe(sys.argv[1],sys.argv[1:],environment())
