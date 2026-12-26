# GF180MCU 5 V rules limit the well/substrate tap distance to 15 µm.
tapcell -distance 14 -tapcell_master $::env(TIE_CELL) -endcap_master $::env(ENDCAP_CELL)
