# Execute the pinned ORFS frontend and coarse synthesis exactly up to its memory check.
set f [open $::env(CHIPGO_SYNTH_SCRIPT) r]
set script [read $f]
close $f
set marker {if { $::env(SYNTH_MOCK_LARGE_MEMORIES) }}
set boundary [string first $marker $script]
if {$boundary < 0} { error "Pinned ORFS memory checkpoint unavailable" }
eval [string range $script 0 [expr {$boundary-1}]]
memory_collect
set cells [tee -q -s result.string select -list t:\$mem_v2]
set out [open /work/memories.tsv w]
puts $out $::env(SYNTH_MEMORY_MAX_BITS)
foreach cell [split [string trim $cells] "\n"] {
  if {$cell eq ""} continue
  set pos [string first / $cell]
  set module [string range $cell 0 [expr {$pos-1}]]
  set instance [string range $cell [expr {$pos+1}] end]
  set width [rtlil::get_param -uint $module $instance WIDTH]
  set depth [rtlil::get_param -uint $module $instance SIZE]
  puts $out "$cell\t$depth\t$width"
}
close $out
file rename /work/memories.tsv /work/memories.complete
