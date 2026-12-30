# Run after CTS. A new buffer on a primary clock before CTS would hide its
# sinks from TritonCTS. Split the entire built tree behind one common stage.
# Resolve names through OpenDB, never through Tcl patterns or get_pins globs.
namespace eval chipgo_antenna {
  variable inserted {}
  variable inset_um 1
  variable rows {}
  variable ties {}
}

# Rows have already been cut around macros. Anchor on the nearest surviving
# row segment, including when the nearest edge of a macro faces the die edge.
proc chipgo_antenna::location {master x y} {
  variable rows
  set block [ord::get_db_block]
  if {![llength $rows]} {
    foreach row [$block getRows] {
      set box [$row getBBox]
      lappend rows [list [$box yMin] [$box xMin] [$box xMax]]
    }
    set rows [lsort -integer -index 0 $rows]
  }
  set width [$master getWidth]
  set best Inf
  set mid [lsearch -sorted -integer -index 0 -bisect $rows $y]
  foreach {start step} [list $mid -1 [expr {$mid+1}] 1] {
    for {set i $start} {$i >= 0 && $i < [llength $rows]} {incr i $step} {
      lassign [lindex $rows $i] ry left right
      set dy [expr {abs($ry-$y)}]
      if {$dy >= $best} {break}
      if {$right-$left < $width} {continue}
      set rx [expr {max($left,min($right-$width,$x))}]
      set distance [expr {$dy+abs($rx-$x)}]
      if {$distance < $best} {
        set best $distance
        set pos [list [ord::dbu_to_microns $rx] [ord::dbu_to_microns $ry]]
      }
    }
  }
  if {![info exists pos]} {error "ChipGO antenna repair: no row fits [$master getName]"}
  return $pos
}

proc chipgo_antenna::anchor {source macro master} {
  set block [ord::get_db_block]
  variable inset_um
  set inset [expr {round($inset_um*[$block getDbUnitsPerMicron])}]
  if {$macro} {
    # OpenDB returns the oriented pin position, not the untransformed LEF pin.
    lassign [$source getAvgXY] ok x y
    if {!$ok} {error "ChipGO antenna repair: unplaced macro pin [$source getName]"}
    set box [[$source getInst] getBBox]
    set distances [list [expr {abs($x-[$box xMin])}] [expr {abs($x-[$box xMax])}] \
                        [expr {abs($y-[$box yMin])}] [expr {abs($y-[$box yMax])}]]
    set side [lsearch -exact $distances [tcl::mathfunc::min {*}$distances]]
    switch $side {
      0 {set x [expr {[$box xMin]-$inset-[$master getWidth]}]}
      1 {set x [expr {[$box xMax]+$inset}]}
      2 {set y [expr {[$box yMin]-$inset-[$master getHeight]}]}
      3 {set y [expr {[$box yMax]+$inset}]}
    }
  } else {
    lassign [$source getFirstPinLocation] ok x y
    if {!$ok} {error "ChipGO antenna repair: unplaced input [$source getName]"}
    set core [$block getCoreArea]
    set x [expr {max([$core xMin]+$inset,min([$core xMax]-$inset-[$master getWidth],$x))}]
    set y [expr {max([$core yMin]+$inset,min([$core yMax]-$inset-[$master getHeight],$y))}]
  }
  # Measure from the pin projected onto the core/macro boundary. Snapping
  # to a row can itself move a buffer far away, before legalization even runs.
  return [list [location $master $x $y] [list [ord::dbu_to_microns $x] [ord::dbu_to_microns $y]]]
}

proc chipgo_antenna::isolate {source macro all} {
  variable inserted
  set name [$source getName]
  set net [$source getNet]
  if {$net eq "NULL" || [$net isSpecial] || [$net getSigType] in {POWER GROUND}} {
    if {$all} {return}
    error "ChipGO antenna repair: missing or special net for $name"
  }
  set loads {}
  foreach term [$net getBTerms] {
    if {$term eq $source} {continue}
    if {[$term getIoType] ne "OUTPUT"} {error "ChipGO antenna repair: ambiguous driver for $name"}
    lappend loads $term
  }
  foreach term [$net getITerms] {
    if {$term eq $source} {continue}
    if {[$term getIoType] ne "INPUT"} {error "ChipGO antenna repair: ambiguous driver for $name"}
    lappend loads $term
  }
  if {![llength $loads]} {
    if {$all} {return}
    error "ChipGO antenna repair: no loads for $name"
  }
  set clock [expr {[$net getSigType] eq "CLOCK"}]
  set cell [expr {!$macro && $clock ? "CLKBUF_X3" : "BUF_X4"}]
  if {[info exists ::env(DONT_USE_CELLS)] && [lsearch -exact $::env(DONT_USE_CELLS) $cell] >= 0} {
    error "CHIPGO_REPAIR_NOT_APPLIED: $cell excluded by library policy for $name"
  }
  set master [[ord::get_db] findMaster $cell]
  if {$master eq "NULL"} {error "ChipGO antenna repair: missing $cell"}
  lassign [anchor $source $macro $master] pos target
  # Buffer the entire fanout once. Passing the net object keeps escaped bus
  # identifiers and hierarchical separators intact.
  set result [insert_buffer -buffer_cell $cell -net [sta::db_net_to_sta $net] \
                -location $pos -buffer_name chipgo_antenna]
  if {$result eq "NULL"} {error "ChipGO antenna repair: insertion failed for $name"}
  set buffer [sta::sta_to_db_inst $result]
  set trunk [$source getNet]
  set branch [[$buffer findITerm Z] getNet]
  if {$trunk eq "NULL" || $branch eq "NULL" || $trunk eq $branch ||
      [[$buffer findITerm A] getNet] ne $trunk ||
      [llength [$trunk getITerms]]+[llength [$trunk getBTerms]] != 2} {
    error "ChipGO antenna repair: source $name is not isolated"
  }
  foreach load $loads {
    if {[$load getNet] ne $branch} {error "ChipGO antenna repair: lost load [$load getName]"}
  }
  if {$clock} {
    $trunk setSigType CLOCK
    $branch setSigType CLOCK
  }
  lappend inserted [list $buffer $name $target $source $macro]
  puts "ChipGO: isolated $name with [$buffer getName] ($cell) at $pos, [llength $loads] loads"
}

# A DEF vector index may be escaped in OpenDB. Never pick an arbitrary
# instance if the escaped and literal identifiers both exist.
proc chipgo_antenna::lookup {db method name} {
  set result [$db $method $name]
  set escaped [string map {[ {\[} ] {\]}} $name]
  if {$escaped ne $name} {
    set alt [$db $method $escaped]
    if {$result eq "NULL"} {return $alt}
    if {$alt ne "NULL" && $alt ne $result} {
      error "ChipGO antenna repair: ambiguous identifier $name"
    }
  }
  return $result
}

proc chipgo_buffer_port {port} {
  set block [ord::get_db_block]
  if {$port eq "*"} {
    foreach term [$block getBTerms] {
      if {[$term getIoType] eq "INPUT"} {chipgo_antenna::isolate $term 0 1}
    }
    return
  }
  set term [chipgo_antenna::lookup $block findBTerm $port]
  if {$term eq "NULL" || [$term getIoType] ne "INPUT"} {
    error "ChipGO antenna repair: expected input port $port"
  }
  chipgo_antenna::isolate $term 0 0
}

# A constant-driven macro input is a load, never a macro output. Snapshot
# qualified nets before splitting them so multiple requested loads on one
# tie net cannot cause repeated insertion.
proc chipgo_antenna::queue_tie {term} {
  variable ties
  if {$term eq "NULL" || [$term getIoType] ne "INPUT"} {return 0}
  set net [$term getNet]
  if {$net eq "NULL" || [$net isSpecial] || [$net getSigType] ne "SIGNAL" ||
      [llength [$net getBTerms]]} {return 0}
  if {[dict exists $ties $net]} {return 1}
  set driver ""
  foreach pin [$net getITerms] {
    set master [[$pin getInst] getMaster]
    if {[$pin getIoType] eq "INPUT" && [$master isBlock]} {continue}
    if {$driver ne "" || [$pin getIoType] ne "OUTPUT" ||
        [[$pin getMTerm] getName] ne "Z" ||
        [$master getName] ni {LOGIC0_X1 LOGIC1_X1}} {return 0}
    set driver $pin
  }
  if {$driver eq ""} {return 0}
  dict set ties $net $driver
  return 1
}

proc chipgo_buffer_macro_tie {name} {
  set block [ord::get_db_block]
  if {$name eq "*"} {
    foreach inst [$block getInsts] {
      if {![[$inst getMaster] isBlock]} {continue}
      foreach term [$inst getITerms] {chipgo_antenna::queue_tie $term}
    }
    return
  }
  set sep [string last / $name]
  set inst [chipgo_antenna::lookup $block findInst [string range $name 0 $sep-1]]
  if {$inst eq "NULL" || ![[$inst getMaster] isBlock] ||
      ![chipgo_antenna::queue_tie [chipgo_antenna::lookup $inst findITerm [string range $name $sep+1 end]]]} {
    error "ChipGO antenna repair: expected a dedicated tie-driven macro input $name"
  }
}

proc chipgo_buffer_macro_output {name} {
  set block [ord::get_db_block]
  if {$name eq "*"} {
    # Snapshot the sources before insert_buffer mutates the instance table.
    set sources {}
    foreach inst [$block getInsts] {
      if {![[$inst getMaster] isBlock]} {continue}
      foreach term [$inst getITerms] {
        if {[$term getIoType] eq "OUTPUT"} {lappend sources $term}
      }
    }
    foreach term $sources {chipgo_antenna::isolate $term 1 1}
    return
  }
  set sep [string last / $name]
  set instance [string range $name 0 $sep-1]
  set pin [string range $name $sep+1 end]
  set inst [chipgo_antenna::lookup $block findInst $instance]
  if {$inst eq "NULL" || ![[$inst getMaster] isBlock]} {
    error "ChipGO antenna repair: expected hard macro $instance"
  }
  set term [chipgo_antenna::lookup $inst findITerm $pin]
  if {$term eq "NULL" || [$term getIoType] ne "OUTPUT"} {
    error "ChipGO antenna repair: expected macro output $name"
  }
  chipgo_antenna::isolate $term 1 0
}

proc chipgo_finish_antenna_repair {} {
  upvar #0 ::chipgo_antenna::inserted inserted
  foreach driver [dict values $::chipgo_antenna::ties] {
    chipgo_antenna::isolate $driver 1 0
  }
  if {![llength $inserted]} {error "ChipGO antenna repair: no driven sources matched"}
  global_connect
  detailed_placement
  check_placement -verbose
  # Displacement is a routing risk indicator, not a design rule. Dense buses
  # can legitimately use several rows. Bound log volume to one worst example.
  set distant 0
  set worst 0.0
  foreach entry $inserted {
    lassign $entry buffer name anchor source macro
    # Allow for the required setback of an IO or a pin inside a hard macro.
    lassign [$buffer getLocation] bx by
    lassign $anchor ax ay
    set dx [expr {abs([ord::dbu_to_microns $bx]-$ax)}]
    set dy [expr {abs([ord::dbu_to_microns $by]-$ay)}]
    if {$macro} {
      lassign [$source getAvgXY] ok x y
    } else {
      lassign [$source getFirstPinLocation] ok x y
    }
    if {!$ok} {error "ChipGO antenna repair: lost source $name"}
    set distance [ord::dbu_to_microns [expr {abs($bx-$x)+abs($by-$y)}]]
    set displacement [expr {$dx+$dy}]
    if {$displacement > 10.0} {
      incr distant
      if {$displacement > $worst} {
        set worst $displacement
        set example [format "%s for %s moved %.2f um from projected pin, %.2f um from source" \
                     [$buffer getName] $name $displacement $distance]
      }
    }
    foreach pin [$buffer getITerms] {
      set type [$pin getSigType]
      if {$type ni {POWER GROUND}} {continue}
      set supply [$pin getNet]
      if {$supply eq "NULL" || [$supply getSigType] ne $type} {
        error "ChipGO antenna repair: missing supply on [$pin getName]"
      }
    }
  }
  if {$distant} {
    puts "CHIPGO_ANTENNA_DISPLACEMENT: $distant of [llength $inserted] buffers moved over 10 um. Worst: $example. Check routed antenna results."
  }
  puts "ChipGO: legalized [llength $inserted] source isolation buffers"
}
