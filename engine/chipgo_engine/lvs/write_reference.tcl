# Arguments are passed through a generated, confined wrapper.
read_db $odb
if {[info exists macro_interfaces]} {source /eda/lvs/blackbox.tcl}
set options [list -masters $masters]
if {[info exists include_fillers] && $include_fillers} {
  lappend options -include_fillers
}
write_cdl {*}$options $design_cdl
set design [open $design_cdl rb]
set reference [open $reference_cdl wb]
foreach cdl $masters {
  set library [open $cdl rb]
  fcopy $library $reference
  puts $reference ""
  close $library
}
fcopy $design $reference
close $design
close $reference
