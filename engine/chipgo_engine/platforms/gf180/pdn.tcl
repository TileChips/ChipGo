# GF180MCU 5LM/9K supply grid. Standard cuts keep the via arrays on the mask grid.
add_global_connection -net VDD -inst_pattern {.*} -pin_pattern {^VDD$} -power
foreach pin {VDDPE VDDCE VDDP VDDC VNW} {
  add_global_connection -net VDD -inst_pattern {.*} -pin_pattern "^${pin}$"
}
add_global_connection -net VSS -inst_pattern {.*} -pin_pattern {^VSS$} -ground
foreach pin {VSSE VSSC VPW} {
  add_global_connection -net VSS -inst_pattern {.*} -pin_pattern "^${pin}$"
}
set_voltage_domain -name CORE -power VDD -ground VSS
define_pdn_grid -name block -voltage_domains CORE -pins Metal5
add_pdn_stripe -grid block -layer Metal1 -width 0.900 -pitch 5.040 -offset 0 -followpins
add_pdn_stripe -grid block -layer Metal4 -width 4.480 -spacing 0.56 -pitch 22.4 -offset 11.2
add_pdn_stripe -grid block -layer Metal5 -width 4.480 -pitch 36.0 -offset 9.0
add_pdn_connect -grid block -layers {Metal1 Metal4} -max_columns 5 -ongrid {Metal2 Metal3 Metal4}
add_pdn_connect -grid block -layers {Metal4 Metal5}
