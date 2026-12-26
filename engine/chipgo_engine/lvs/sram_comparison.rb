# The locked deck has extracted and simplified both circuits. Provide the
# comparer with a checked bijection to avoid searching symmetric SRAM arrays.
def write_sram_graph(circuit, path)
  ids = {}
  File.open(path, "w") do |out|
    circuit.each_net do |net|
      name = net.expanded_name
      raise "Non-unique net name: #{name}" if ids.key?(name)
      ids[name] = ids.length
      out.puts ["N", ids[name], name].join("\t")
    end
    circuit.each_pin do |pin|
      net = circuit.net_for_pin(pin.id)
      out.puts ["P", ids.fetch(net.expanded_name), pin.name].join("\t")
    end
    circuit.each_device do |device|
      cls = device.device_class
      terminals = %w(S G D B).map { |pin| ids.fetch(device.net_for_terminal(cls.terminal_id(pin)).expanded_name) }
      out.puts ["M", cls.name, device.parameter("L"), device.parameter("W"), *terminals].join("\t")
    end
  end
end

def flat_sram_circuit?(circuit)
  circuit.each_subcircuit { return false }
  true
end

root = $work
masters = defined?($sram_masters) ? $sram_masters.split(",") : [defined?($sram_master) ? $sram_master : nil]
masters.each do |master|
  if master
    $work = File.join(root, "graph-" + master)
    Dir.mkdir($work) unless Dir.exist?($work)
    left = netlist.circuit_by_name(master)
    right = schematic.circuit_by_name(master.upcase)
    valid = left && right && left.name == master && right.name.upcase == master.upcase
  else
    left = netlist.top_circuit
    right = schematic.top_circuit
    valid = left && right && right.name.upcase == $expected_top.upcase &&
         netlist.top_circuit_count == 1 && schematic.top_circuit_count == 1 &&
         left.name == $expected_top
  end
  unless valid && flat_sram_circuit?(left) && flat_sram_circuit?(right)
    raise "Use a flat SRAM circuit with matching GDS and CDL macro names"
  end

  write_sram_graph(left, File.join($work, "layout.tsv"))
  write_sram_graph(right, File.join($work, "reference.tsv"))
  # The external interpreter must not inherit KLayout's embedded Python home.
  raise "Full transistor graph comparison failed" unless system($python, "-I", $matcher, $work)

  left_nets = {}
  right_nets = {}
  left.each_net { |net| left_nets[net.expanded_name] = net }
  right.each_net { |net| right_nets[net.expanded_name] = net }
  mapped = File.readlines(File.join($work, "net-map.tsv"), chomp: true).to_h { |line| line.split("\t", 2) }
  unless mapped.keys.sort == left_nets.keys.sort && mapped.values.sort == right_nets.keys.sort
    raise "Incomplete net correspondence"
  end
  mapped.each do |layout_name, reference_name|
    same_nets!(left, left_nets.fetch(layout_name), right, right_nets.fetch(reference_name))
  end
  if master
    File.rename(File.join($work, "topology.json"), File.join(root, "topology-" + master + ".json"))
  end
end
$work = root
