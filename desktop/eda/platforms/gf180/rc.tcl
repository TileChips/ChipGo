# The 5LM/9K technology LEF gives the standard vias 4.5 ohms per cut.
# Supply the same value to the cut-layer resistance table used by PDNSim.
set tech [ord::get_db_tech]
foreach name {Via1 Via2 Via3 Via4} {
  set layer [$tech findLayer $name]
  if {[$layer getResistance] == 0.0} {
    $layer setResistance 4.5
  }
}
