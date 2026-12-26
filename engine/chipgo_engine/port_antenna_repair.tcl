# Run before CTS so a buffered clock input is included in the rebuilt tree.
proc chipgo_buffer_port {port} {
  set block [ord::get_db_block]
  set term [$block findBTerm $port]
  if {$term eq "NULL" || [$term getIoType] ne "INPUT"} {
    error "ChipGO antenna repair: expected input port $port"
  }
  set net [$term getNet]
  if {$net eq "NULL" || [llength [$net getBTerms]] != 1} {
    error "ChipGO antenna repair: ambiguous port net $port"
  }
  set pins [$term getBPins]
  if {[llength $pins] != 1 || [[lindex $pins 0] getPlacementStatus] ni {PLACED FIRM}} {
    error "ChipGO antenna repair: expected a movable placed pin for $port"
  }
  set boxes [[lindex $pins 0] getBoxes]
  if {[llength $boxes] != 1} {
    error "ChipGO antenna repair: ambiguous pin geometry for $port"
  }
  set box [lindex $boxes 0]
  set core [$block getCoreArea]
  set dbu [$block getDbUnitsPerMicron]
  set inset [expr {5 * $dbu}]
  set x [expr {max([$core xMin]+$inset,min([$core xMax]-$inset,([$box xMin]+[$box xMax])/2))}]
  set y [expr {max([$core yMin]+$inset,min([$core yMax]-$inset,([$box yMin]+[$box yMax])/2))}]
  set location [list [ord::dbu_to_microns $x] [ord::dbu_to_microns $y]]
  insert_buffer -buffer_cell BUF_X4 -net [$net getName] -location $location -buffer_name chipgo_antenna
  puts "ChipGO: inserted antenna buffer for $port at $location"
}
