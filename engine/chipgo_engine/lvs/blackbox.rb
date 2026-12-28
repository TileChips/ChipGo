# Only the in-memory macro contents change. Keep the chip routes, transforms,
# standard cells and the original GDS untouched for extraction and DRC.
require "json"
tap_layout = design_source.layout
macro_data = JSON.parse(File.read($macro_catalogue))
macro_top = tap_layout.top_cell
raise "Unexpected LVS top" unless macro_top && macro_top.name == macro_data.fetch("top")
macro_counts = Hash.new(0)
macro_links = {}
macro_top.each_inst { |inst| macro_counts[inst.cell.name] += inst.size }
macro_sources = {}
macro_data.fetch("layouts").each do |file|
  source_layout = RBA::Layout.new
  source_layout.read(file)
  source_layout.top_cells.each do |cell|
    raise "CHIPGO_LVS_MACRO_INTERFACE: Duplicate macro GDS master: #{cell.name}" if macro_sources.key?(cell.name)
    macro_sources[cell.name] = [source_layout, cell]
  end
end

macro_data.fetch("masters").each do |name, spec|
  raise "CHIPGO_LVS_MACRO_INTERFACE: Macro instance count mismatch: #{name}" unless macro_counts[name] == spec.fetch("instances")
  original, source_cell = macro_sources.fetch(name) { raise "CHIPGO_LVS_MACRO_INTERFACE: Missing macro GDS master: #{name}" }
  cell = tap_layout.cell(name)
  terminals = []
  [[original, source_cell], [tap_layout, cell]].each do |layout, candidate|
    metals = {}
    scale = layout.dbu * macro_data.fetch("dbu")
    spec.fetch("pins").each do |pin, shapes|
      shapes.each do |port, layer, *coords|
        index = layout.layer(layer, 0)
        metals[layer] ||= RBA::Region.new(candidate.begin_shapes_rec(index)).merged
        box = RBA::Box.new(*coords.map { |coord| (coord / scale).round })
        unless box.width > 0 && box.height > 0 && (RBA::Region.new(box) - metals[layer]).is_empty?
          raise "CHIPGO_LVS_MACRO_INTERFACE: Missing macro pin metal: #{name}/#{pin}"
        end
        terminals << [pin, port, layer, box] if layout == tap_layout
      end
    end
  end
  tap_layout.prune_subcells(cell.cell_index, -1)
  cell.clear_shapes
  terminals.each do |pin, port, layer, box|
    cell.shapes(tap_layout.layer(layer, 0)).insert(box)
    label = RBA::Text.new(pin.upcase, RBA::Trans.new(box.center.x, box.center.y))
    cell.shapes(tap_layout.layer(layer, 1)).insert(label)
  end
  # One LEF PORT can offer many interchangeable access rectangles. Join
  # only those inside the abstract master. Different ports still need routes.
  terminals.group_by { |pin, port, *rest| [pin, port] }.each_value do |shapes|
    next if shapes.size == 1
    virtual = 10010 + macro_links.size
    layers = shapes.map { |s| s[2] }.uniq
    ([0] + layers).each do |datatype|
      raise "CHIPGO_LVS_RESERVED_LAYER: macro contact layer already present" if tap_layout.find_layer(virtual, datatype)
    end
    macro_links[virtual] = layers
    hub = RBA::Box.new
    shapes.each do |pin, port, layer, box|
      raise "CHIPGO_LVS_MACRO_INTERFACE: Insufficient pin metal for macro contact" if box.width < 4 || box.height < 4
      x, y = box.center.x, box.center.y
      contact = RBA::Box.new(x-1, y-1, x+1, y+1)
      hub += contact
      cell.shapes(tap_layout.layer(virtual, layer)).insert(contact)
    end
    cell.shapes(tap_layout.layer(virtual, 0)).insert(hub)
  end
end
