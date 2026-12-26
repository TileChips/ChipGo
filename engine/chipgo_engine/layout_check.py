"""Executed by KLayout's embedded Python against the delivered GDS."""
import json
import os
import pya

layout=pya.Layout()
layout.read(os.environ['DEMO_GDS'])
top=layout.top_cells()
expected=os.environ['DEMO_TOP']
ok=len(top)==1 and top[0].name==expected and not top[0].bbox().empty() and layout.cells()>1
result=dict(passed=ok, top_cells=[c.name for c in top], cells=layout.cells(), dbu=layout.dbu,
            bbox=str(top[0].bbox()) if top else None,
            bbox_um=[v*layout.dbu for v in (top[0].bbox().left,top[0].bbox().bottom,top[0].bbox().right,top[0].bbox().top)] if top else None)
with open('/work/layout.json','w') as f:
    json.dump(result,f,indent=2)
if not ok:
    raise RuntimeError('GDS structure failed')
