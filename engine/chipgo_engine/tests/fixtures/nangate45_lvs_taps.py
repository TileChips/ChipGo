"""Generate controlled physical LVS faults from the pinned Nangate library."""
import pya
from pathlib import Path
root=Path(str(root_dir))
source=root/'library.gds'
for mode in ['connected','isolated','tap_open','tap_power_open','label','short','signal_open']:
 l=pya.Layout();l.read(str(source));inv=l.cell('INV_X1');tap=l.cell('TAPCELL_X1');top=l.create_cell('INV_TEST');u=l.dbu
 top.insert(pya.CellInstArray(inv.cell_index(),pya.Trans()))
 top.insert(pya.CellInstArray(tap.cell_index(),pya.Trans(round(2/u),0)))
 # Preserve all actual library polygons and connect power metal independently
 # from wells. The isolated case removes only the top-level well bridges.
 for layer,lo,hi in [(11,-.085,.085),(11,1.315,1.485)]+([] if mode=='isolated' else [(2,-.115,.59),(3,.59,1.515)]):
  top.shapes(l.layer(layer,0)).insert(pya.Box(0,round(lo/u),round(2.19/u),round(hi/u)))
 for shape in inv.shapes(l.layer(11,0)).each():
  if shape.is_text():top.shapes(l.layer(11,0)).insert(shape.text)
 if mode=='label':
  for shape in list(top.shapes(l.layer(11,0)).each()):
   if shape.is_text() and shape.text.string=='A':
    text=shape.text;text.string='WRONG_A';shape.text=text
 if mode=='short':
  pins={s.text.string:s.text.trans.disp for s in inv.shapes(l.layer(11,0)).each() if s.is_text()}
  top.shapes(l.layer(11,0)).insert(pya.Path([pya.Point(pins['A']),pya.Point(pins['ZN'])],round(.07/u)))
 if mode=='signal_open':
  for shape in list(inv.shapes(l.layer(11,0)).each()):
   if shape.is_text() and shape.text.string=='A':
    point=shape.text.trans.disp
  metal=pya.Region(inv.shapes(l.layer(11,0)))
  metal-=pya.Region(pya.Box(point.x-round(.06/u),point.y-round(.06/u),point.x+round(.06/u),point.y+round(.06/u)))
  texts=[s.text for s in inv.shapes(l.layer(11,0)).each() if s.is_text()]
  inv.shapes(l.layer(11,0)).clear();inv.shapes(l.layer(11,0)).insert(metal)
  for text in texts:inv.shapes(l.layer(11,0)).insert(text)
 if mode=='tap_open':tap.shapes(l.layer(10,0)).clear()
 if mode=='tap_power_open':
  metal=pya.Region(tap.shapes(l.layer(11,0)))
  # Cut the contact-to-VDD spur below the rail, retaining contacts/well/power rails.
  metal-=pya.Region(pya.Box(0,round(1.25/u),round(.19/u),round(1.29/u)))
  texts=[s.text for s in tap.shapes(l.layer(11,0)).each() if s.is_text()]
  tap.shapes(l.layer(11,0)).clear();tap.shapes(l.layer(11,0)).insert(metal)
  for text in texts:tap.shapes(l.layer(11,0)).insert(text)
 opts=pya.SaveLayoutOptions();opts.select_cell(top.cell_index());l.write(str(root/(mode+'.gds')),opts)
print('fixtures ready')
