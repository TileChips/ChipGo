---
name: floorplan-routability
description: Tune the core, placement, macro channels and pins to resolve local routing bottlenecks.
---

# Floorplan routability

1. Inspect boundaries, density, macros and pins using `eda_state` and `eda_evidence`. Locate hotspots by coordinates. Spare area can coexist with macro blockages, power straps and dense pins.
2. Compare area, aspect ratio or placement density independently. If hotspots persist evaluate symmetric site padding with `CELL_PAD_IN_SITES_GLOBAL_PLACEMENT` and `CELL_PAD_IN_SITES_DETAIL_PLACEMENT`. Check legality, wire length, overflow and area. At macro edges check channel width, pin orientation, straps, LEF obstructions and permitted layers.
3. Freeze netlist, SDC, macro views and routing settings. Honor confirmed `DIE_AREA` and `CORE_AREA`. Inspect `eda_repair_policy({parameters:["MACRO_PLACEMENTS","IO_PIN_GROUPS"]})`. Macro lower-left coordinates and orientations require a new floorplan from compatible synthesis. Pin groups assign sides and coordinate intervals and can reuse a compatible floorplan. Validate `repair_changes` with the policy before `eda_restart`.
4. Probe from one baseline. Record area, wire length, total and peak overflow, hotspot shifts, estimated setup and hold, and buffer counts. Use probes to decide whether to route. Require extracted timing and independent verification for acceptance.
