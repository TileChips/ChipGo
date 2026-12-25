import fs from 'node:fs';
import path from 'node:path';
import {confined, digest} from './project.mjs';
import {DEFAULT_PDK,PDK_PLATFORMS,platformId} from './platforms.mjs';

// OpenSTA collections are Tcl lists of object handles. Supply collection
// subtraction for imported SDC files without changing selectors or values.
export const collectionCompatibility = `# ChipGO OpenSTA collection compatibility
if {[llength [info commands remove_from_collection]] == 0} {
  proc remove_from_collection {objects removed} {
    set result {}
    foreach object $objects {
      if {[lsearch -exact $removed $object] < 0} { lappend result $object }
    }
    return $result
  }
}
`;

export function adaptSdc(dir, config) {
  const files = [];
  for (const key of ['PNR_SDC_FILE', 'SIGNOFF_SDC_FILE']) {
    const relative = config[key]?.slice(5);
    if (!relative || files.some(f => f.path === relative)) continue;
    const file = confined(dir, relative);
    const text = fs.readFileSync(file, 'utf8');
    if (!/\bremove_from_collection\b/.test(text) || text.includes('# ChipGO OpenSTA collection compatibility')) continue;
    const originalSha256 = digest(file);
    fs.writeFileSync(file, collectionCompatibility + text);
    files.push({path: relative, originalSha256, executedSha256: digest(file), adaptation:'OpenSTA collection subtraction; original constraints preserved'});
  }
  return files;
}

function literalPortClock(text, port) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(port ?? '')) return null;
  const source = text.replace(/\r\n/g, '\n').replace(/\\\n[ \t]*/g, ' ');
  const target = new RegExp(`\\[get_ports[ \\t]+(?:\\{${port}\\}|"${port}"|${port})[ \\t]*\\]`);
  const commands = [...source.matchAll(/^[ \t]*create_clock\b[^\n]*/gm)].filter(match => target.test(match[0]));
  if (commands.length !== 1) return null;
  const [command] = commands;
  const number = '[+-]?(?:[0-9]+(?:[.][0-9]*)?|[.][0-9]+)(?:[eE][+-]?[0-9]+)?';
  const period = new RegExp(`([ \\t]-period[ \\t]+)(${number})(?=[ \\t;]|$)`);
  const waveform = new RegExp(`([ \\t]-waveform[ \\t]+)\\{[ \\t]*(${number})[ \\t]+(${number})[ \\t]*\\}`);
  const periodMatch = command[0].match(period);
  const waveMatch = command[0].match(waveform);
  if (!periodMatch) return null;
  const shape = command[0].replace(period, '$1<period>').replace(waveform, '$1<waveform>');
  return {
    period: Number(periodMatch[2]),
    edges: waveMatch?.slice(2).map(Number),
    dynamicWaveform: /[ \t]-waveform\b/.test(command[0]) && !waveMatch,
    content: source.slice(0, command.index) + shape + source.slice(command.index + command[0].length),
  };
}

export function literalClockPeriod(text, port) {
  return literalPortClock(text, port)?.period;
}

// Allow the requested period and proportionally scaled waveform. Comparing
// the rest of the file prevents a clock revision from authorizing other edits.
export function isClockPeriodUpdate(before, after, port, period) {
  const originalText = text => text.startsWith(collectionCompatibility) ? text.slice(collectionCompatibility.length) : text;
  const baseline = literalPortClock(originalText(before), port);
  const revised = literalPortClock(originalText(after), port);
  if (!baseline || !revised || baseline.dynamicWaveform || revised.dynamicWaveform ||
      !Number.isFinite(baseline.period) || baseline.period <= 0 || revised.period !== period ||
      baseline.content !== revised.content) return false;
  return !baseline.edges || baseline.edges.every((edge, index) =>
    Math.abs(edge / baseline.period - revised.edges?.[index] / period) < 1e-9);
}

export const SDC_OPTION_NAMES=['clock','period','duty_cycle','input_max','input_min','output_max','output_min','setup_uncertainty','hold_uncertainty','clock_transition','load_ff','driving_cell','driving_pin'];
export const SDC_OPTIONS_DESCRIPTION='Allowed keys: '+SDC_OPTION_NAMES.join(', ')+'. Times: ns; load: fF; duty_cycle: percent (0 < value < 100, default 50).';
export function renderSdc(options, technology = PDK_PLATFORMS[DEFAULT_PDK]) {
  const allowed = new Set(SDC_OPTION_NAMES);
  for (const key of Object.keys(options)) if (!allowed.has(key)) throw Error('Unknown SDC option: '+key);
  const {clock, period} = options;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(clock || '') || !Number.isFinite(period) || period <= 0) throw Error('SDC requires clock and positive period');
  const driver=technology.defaultDriver;
  const [driving_cell,driving_pin]=driver ?? [];
  if (!driver && (options.driving_cell !== undefined || options.driving_pin !== undefined))
    throw Error('No registered defaultDriver. Supply a project SDC for a custom driver.');
  const defaults = {duty_cycle:50,input_max:period*.2,input_min:period*.05,output_max:period*.2,output_min:period*.05,setup_uncertainty:period*.025,hold_uncertainty:Math.min(period*.0125,.02),clock_transition:.15,load_ff:5,...(driver ? {driving_cell,driving_pin} : {input_transition:0.15})};
  const p = {...defaults,...options};
  for (const k of Object.keys(defaults).filter(k=>typeof defaults[k]==='number')) {
    if (!Number.isFinite(p[k]) || (!['input_min','output_min'].includes(k) && p[k]<0)) throw Error('Invalid SDC value: '+k);
  }
  if(p.duty_cycle<=0||p.duty_cycle>=100)throw Error('duty_cycle must be a percentage between 0 and 100');
  if (p.input_min>p.input_max || p.output_min>p.output_max) throw Error('SDC minimum delay exceeds maximum');
  if (driver) for (const k of ['driving_cell','driving_pin']) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(p[k])) throw Error('Invalid SDC identifier: '+k);
  const assumptions=Object.keys(defaults).filter(k=>options[k]===undefined);
  const text=[
    '# Generated by ChipGO. Time: ns; load: fF. Verify interface assumptions against the specification.',
    '# Assumed defaults (not specification facts): '+assumptions.map(k=>k+'='+p[k]).join(', '),
    `create_clock -name ${clock} -period ${period} -waveform {0 ${Number((period*p.duty_cycle/100).toPrecision(12))}} [get_ports {${clock}}]`,
    `set_clock_uncertainty -setup ${p.setup_uncertainty} [get_clocks {${clock}}]`,
    `set_clock_uncertainty -hold ${p.hold_uncertainty} [get_clocks {${clock}}]`,
    `set_clock_transition ${p.clock_transition} [get_clocks {${clock}}]`,
    'set data_inputs [all_inputs -no_clocks]',
    'set data_outputs [all_outputs]',
    'if {[llength $data_inputs]} {',
    `  set_input_delay -clock ${clock} -max ${p.input_max} $data_inputs`,
    `  set_input_delay -clock ${clock} -min ${p.input_min} $data_inputs`,
    driver ? `  set_driving_cell -lib_cell ${p.driving_cell} -pin ${p.driving_pin} $data_inputs`
           : `  set_input_transition ${p.input_transition} $data_inputs`,
    '}',
    'if {[llength $data_outputs]} {',
    `  set_output_delay -clock ${clock} -max ${p.output_max} $data_outputs`,
    `  set_output_delay -clock ${clock} -min ${p.output_min} $data_outputs`,
    `  set_load ${p.load_ff} $data_outputs`,
    '}',
    '# Reset remains constrained as a data input. No false paths or disabled checks are generated.', '',
  ].join('\n');
  return {text,parameters:p,assumptions};
}

export function newSdcPolicy(policy = 'adaptive') {
  if (!['adaptive', 'fixed'].includes(policy)) throw Error('sdcPolicy must be adaptive or fixed');
  return policy;
}

export function prepareSdc(project, definition, args, technology = PDK_PLATFORMS[platformId(definition.pdk)]) {
  const options={...args.constraints,period:args.constraints?.period??definition.period};
  if (definition.sdcPolicy!=='adaptive' && definition.period!=null && options.period!==definition.period) throw Error('SDC period differs from confirmed target');
  const rendered=renderSdc(options,technology), directory=args.directory||'constraints';
  const destinations=['timing.sdc'].map(n=>path.posix.join(directory.replaceAll('\\','/'),n));
  // Check both destinations before writing either. Existing files are replaced
  // only when the caller has read and supplied their hashes.
  for (const relative of destinations) {
    const f=confined(project.root,relative,true);
    if(fs.existsSync(f) && (args.expected_sha256?.[relative]??project.readHashes?.get(f))!==digest(f)) throw Error('Read the current SDC before replacing it: '+relative);
  }
  const files=destinations.map(relative=>project.write({path:relative,text:rendered.text,expected_sha256:args.expected_sha256?.[relative]}));
  return {files,parameters:rendered.parameters,assumptions:rendered.assumptions,config:{CLOCK_PERIOD:options.period,PNR_SDC_FILE:'dir::'+destinations[0],SIGNOFF_SDC_FILE:'dir::'+destinations[0]},next_actions:['Use the returned config paths; run eda_begin'],pathBase:'project-root; nested configs may use config-relative paths',scope:'Portable single-clock template; final evaluated constraint coverage and timing remain required'};
}
