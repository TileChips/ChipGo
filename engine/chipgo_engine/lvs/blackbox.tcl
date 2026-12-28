# Use the very same ODB terminals for CDL order and physical pin coordinates.
# Only placed hard blocks are candidates. The verifier checks their frozen views.
set block [ord::get_db_block]
set counts [dict create]
set blocks [dict create]
foreach inst [$block getInsts] {
  if {![$inst isBlock]} {continue}
  if {[$inst getPlacementStatus] ni {PLACED FIRM LOCKED COVER}} {
    error "Unplaced hard macro [$inst getName]"
  }
  set master [$inst getMaster]
  set name [$master getName]
  if {![regexp {^[A-Za-z_][A-Za-z0-9_]*$} $name]} {error "Unsupported macro name"}
  foreach iterm [$inst getITerms] {
    set term [$iterm getMTerm]
    set kind [$term getSigType]
    if {$kind ni {POWER GROUND}} {continue}
    set net [$iterm getNet]
    if {$net eq "NULL" || [$net getSigType] ne $kind} {
      error "CHIPGO_LVS_MACRO_SUPPLY: [$inst getName]/[$term getName] requires a connected $kind net"
    }
  }
  dict incr counts $name
  dict set blocks $name $master
}
if {![dict size $blocks]} {error "No placed hard macro for black-box LVS"}
set interface [open $macro_interfaces w]
set abstract [open $abstract_library w]
puts $interface [$block getDbUnitsPerMicron]
dict for {name master} $blocks {
  puts $interface "BLOCK $name [dict get $counts $name]"
  set ports [list]
  foreach term [$master getMTerms] {
    set pin [$term getName]
    if {![regexp {^[A-Za-z_][A-Za-z0-9_]*(\[[0-9]+\])?$} $pin]} {error "Unsupported macro pin name"}
    lappend ports $pin
    if {[$term getSigType] in {POWER GROUND}} {puts $interface "SUPPLY $pin"}
    set shapes 0
    set access 0
    foreach port [$term getMPins] {
      incr access
      foreach box [$port getGeometry] {
        set layer [[$box getTechLayer] getName]
        if {![regexp {^metal([1-9]|10)$} $layer]} {error "Unsupported macro pin layer"}
        puts $interface "$pin $access $layer [$box xMin] [$box yMin] [$box xMax] [$box yMax]"
        incr shapes
      }
    }
    if {!$shapes} {error "No physical pin geometry for $name/$pin"}
  }
  if {![llength $ports]} {error "No ports for $name"}
  puts $abstract ".SUBCKT $name [join $ports { }]"
  puts $abstract ".ENDS $name"
}
close $interface
close $abstract
lappend masters $abstract_library
