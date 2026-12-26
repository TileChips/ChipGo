"""Cache compiled simulators, never functional verdicts or oracle outputs."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import uuid
from controller_runtime import RUNTIME
from common import HERE, PINS, local_image_id, sha, read, save

def identity(bench,config,files,contract):
    image=subprocess.check_output(['docker','image','inspect',local_image_id(PINS['simulation_image_id']),'--format','{{.Id}}'],text=True,timeout=20).strip()
    def label(p):
        p=Path(p)
        return str(p.relative_to(bench)) if p.is_relative_to(bench) else p.name
    headers=[p for p in bench.rglob('*') if p.is_file() and p.suffix in ('.h','.hpp','.hh','.vh','.svh') and 'runs' not in p.relative_to(bench).parts]
    data=dict(image=image,driver=sha(HERE/'verilate.py'),top=config['DESIGN_NAME'],
              includes=config.get('VERILOG_INCLUDE_DIRS',[]),
              defines=config.get('VERILOG_DEFINES') or [],
              sources=[(label(p),sha(p)) for p in files],
              cpp=[(p,sha(bench/p)) for p in contract['cpp_sources']],
              headers=sorted((label(p),sha(p)) for p in headers))
    key=hashlib.sha256(json.dumps(data,sort_keys=True).encode()).hexdigest()
    return key,data

def restore(key,target):
    folder=RUNTIME/'simulator-cache'/key
    if not (folder/'record.json').is_file() or not (folder/'sim').is_file():return None
    record=read(folder/'record.json')
    if record.get('key')!=key or sha(folder/'sim')!=record.get('binary_sha256'):return None
    target.parent.mkdir(parents=True,exist_ok=True);shutil.copy2(folder/'sim',target)
    return dict(key=key,hit=True,binary_sha256=sha(target),note='Only compilation reused; frozen oracle runs again in a fresh container')

def store(key,data,binary):
    root=RUNTIME/'simulator-cache';root.mkdir(parents=True,exist_ok=True)
    folder=root/key;temp=root/('building-'+uuid.uuid4().hex);temp.mkdir()
    try:
        shutil.copy2(binary,temp/'sim')
        save(temp/'record.json',dict(key=key,inputs=data,binary_sha256=sha(binary)))
        if not folder.exists():temp.rename(folder)
    finally:
        if temp.exists():shutil.rmtree(temp)
    return dict(key=key,hit=False,binary_sha256=sha(binary))
