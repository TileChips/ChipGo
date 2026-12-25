"""Read cell/pin directions from the installed PDK LEF, not guessed names."""
import argparse
import json
import re
from pathlib import Path

def driving_pin(lef_directory, cell, pin):
    for file in sorted(Path(lef_directory).glob('*.lef')):
        match=re.search(r'(?ms)^MACRO\s+'+re.escape(cell)+r'\s+(.*?)^END\s+'+re.escape(cell)+r'\s*$',file.read_text())
        if not match:continue
        outputs=[]
        for entry in re.finditer(r'(?ms)^\s*PIN\s+(\S+)\s+(.*?)^\s*END\s+\1\s*$',match[1]):
            if re.search(r'\bDIRECTION\s+OUTPUT\s*;',entry[2]):outputs.append(entry[1])
        if pin in outputs:return dict(valid=True,cell=cell,pin=pin,source=str(file),corrected=False)
        if len(outputs)==1:return dict(valid=True,cell=cell,pin=outputs[0],requested_pin=pin,source=str(file),corrected=True)
        return dict(valid=False,cell=cell,pin=pin,output_pins=outputs,error='Select an actual output pin')
    return dict(valid=False,error='Driving cell absent from current PDK',cell=cell)

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('cell');p.add_argument('pin');a=p.parse_args()
    import subprocess
    import tempfile
    from common import LOCAL_IMAGE, PLATFORM_DIR, PINS, TECHNOLOGY
    source=PLATFORM_DIR/TECHNOLOGY['files']['bindingLef']
    result=subprocess.run(['docker','run','--rm','--pull=never','--platform',PINS['architecture'],
                           '--network','none','--entrypoint','cat',LOCAL_IMAGE,source],
                          capture_output=True,text=True,timeout=25,check=True)
    with tempfile.TemporaryDirectory() as root:
        (Path(root)/source.name).write_text(result.stdout,encoding='utf-8')
        print(json.dumps(driving_pin(root,a.cell,a.pin)))
