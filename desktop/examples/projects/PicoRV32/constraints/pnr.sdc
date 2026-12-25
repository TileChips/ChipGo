# Nangate45 fixed physical benchmark. Units: ns and fF.
# Keep reset constrained as a non-clock input; 50% duty cycle.
create_clock -name clk -period 2 -waveform {0 1} [get_ports {clk}]
set_clock_uncertainty -setup 0 [get_clocks {clk}]
set_clock_uncertainty -hold 0 [get_clocks {clk}]
set_clock_transition 0.015 [get_clocks {clk}]
set clock_port [get_ports {clk}]
set data_outputs [all_outputs]
if {[llength [info commands remove_from_collection]] && [llength [info commands sizeof_collection]]} {
  set data_inputs [remove_from_collection [all_inputs] $clock_port]
  set data_input_count [sizeof_collection $data_inputs]
  set data_output_count [sizeof_collection $data_outputs]
} else {
  set data_inputs [lsearch -all -inline -not -exact [all_inputs] [lindex $clock_port 0]]
  set data_input_count [llength $data_inputs]
  set data_output_count [llength $data_outputs]
}
if {$data_input_count > 0} {
  set_input_delay -clock clk -max 0 $data_inputs
  set_input_delay -clock clk -min 0 $data_inputs
  set_driving_cell -lib_cell BUF_X1 -pin Z $data_inputs
}
if {$data_output_count > 0} {
  set_output_delay -clock clk -max 0 $data_outputs
  set_output_delay -clock clk -min 0 $data_outputs
  set_load 5 $data_outputs
}
