read_liberty $::env(CHIPGO_LIB)
foreach lib $::env(CHIPGO_MACRO_LIBS) { read_liberty $lib }
read_db $::env(CHIPGO_ODB)
read_sdc $::env(CHIPGO_SDC)
read_spef $::env(CHIPGO_SPEF)
read_vcd -scope $::env(CHIPGO_SCOPE) $::env(CHIPGO_VCD)
report_activity_annotation > $::env(CHIPGO_ANNOTATION)
report_power -digits 9 > $::env(CHIPGO_REPORT)
