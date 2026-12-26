"""Check actual signal-pin rectangles against the technology in the loaded ODB.

Runs with OpenROAD's Python interpreter. No design or database is modified.
The pure geometry function is also used by regression tests.
"""
import json
import math
import sys
from pathlib import Path


def inspect_rectangles(pins, rules, die):
    failures=[]
    capacities={}
    safe_distance=0
    for layer, rule in rules.items():
        group=[p for p in pins if p['layer']==layer]
        if not group: continue
        pitch=rule['pitch']
        width=max(min(p['box'][2]-p['box'][0],p['box'][3]-p['box'][1]) for p in group)
        spacing=rule['spacing']
        # Conservative widest spacing supplied by the actual technology layer.
        step=math.ceil((width+spacing)/pitch)*pitch if pitch else width+spacing
        safe_distance=max(safe_distance,step)
        length=(die[3]-die[1]) if rule['direction']=='HORIZONTAL' else (die[2]-die[0])
        capacities[layer]=dict(pins=len(group),safe_pitch_dbu=step,upper_bound_slots=2*max(0,math.floor(length/step)-1))
        for i,a in enumerate(group):
            ax,ay,ar,at=a['box']
            for b in group[i+1:]:
                if a['net']==b['net']:continue
                bx,by,br,bt=b['box']
                dx=max(bx-ar,ax-br,0);dy=max(by-at,ay-bt,0)
                ox=min(ar,br)-max(ax,bx);oy=min(at,bt)-max(ay,by)
                required=max(a.get('spacing',spacing),b.get('spacing',spacing))
                if math.hypot(dx,dy)<required:
                    failures.append(dict(layer=layer,pins=[a['name'],b['name']],boxes=[a['box'],b['box']],
                        gap_dbu=math.hypot(dx,dy),required_dbu=required,kind='overlap' if ox>0 and oy>0 else 'spacing'))
    return dict(passed=not failures,violations=failures,violation_count=len(failures),
                safe_distance_dbu=safe_distance,capacity=capacities,scope='Signal pin geometry; final routing DRC remains required')


def inspect_database(filename):
    import odb
    db=odb.dbDatabase.create();odb.read_db(db,filename)
    block=db.getChip().getBlock();pins=[];rules={}
    for term in block.getBTerms():
        if term.getSigType() in ('POWER','GROUND'):continue
        for pin in term.getBPins():
            for box in pin.getBoxes():
                layer=box.getTechLayer();name=layer.getName()
                pins.append(dict(name=term.getName(),net=term.getNet().getName(),layer=name,
                    box=[box.xMin(),box.yMin(),box.xMax(),box.yMax()],spacing=layer.getSpacing(min(box.xMax()-box.xMin(),box.yMax()-box.yMin()),max(box.xMax()-box.xMin(),box.yMax()-box.yMin()))))
                if name not in rules:
                    # getSpacing(width,length) resolves the LEF parallel-run-length table.
                    width=min(box.xMax()-box.xMin(),box.yMax()-box.yMin())
                    length=max(box.xMax()-box.xMin(),box.yMax()-box.yMin())
                    rules[name]=dict(spacing=layer.getSpacing(width,length),pitch=layer.getPitch(),direction=layer.getDirection())
                else:
                    width=min(box.xMax()-box.xMin(),box.yMax()-box.yMin());length=max(box.xMax()-box.xMin(),box.yMax()-box.yMin())
                    rules[name]['spacing']=max(rules[name]['spacing'],layer.getSpacing(width,length))
    die=block.getDieArea();result=inspect_rectangles(pins,rules,[die.xMin(),die.yMin(),die.xMax(),die.yMax()])
    result.update(database=filename,dbu_per_micron=block.getDbUnitsPerMicron(),rules=rules,pin_shapes=len(pins))
    result['suggested_min_distance_um']=result['safe_distance_dbu']/result['dbu_per_micron']
    return result


if __name__=='__main__':
    Path(sys.argv[2]).write_text(json.dumps(inspect_database(sys.argv[1]),indent=2))
