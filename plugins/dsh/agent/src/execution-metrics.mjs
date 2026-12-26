const count = value => Number.isSafeInteger(value) && value >= 0;

/** Read observed values from either the engine receipt or its tool reply. */
export function timelineMetrics(...sources) {
  let wns = null, drc = null, markers = null;
  for (const source of sources) {
    const values = Array.isArray(source?.metrics) ? source.metrics : [];
    const setup = values.filter(item => item?.key === 'setup_ns' && item.unit === 'ns').map(item => item.value).filter(Number.isFinite);
    wns ??= [source?.wns, source?.wns_ns, source?.setup_wns, source?.setup_slack_ns, source?.metrics?.setup_ns,
      source?.metrics?.setup, source?.timing?.setup_wns, setup.length ? Math.min(...setup) : null].find(Number.isFinite) ?? null;
    drc ??= [source?.drc, source?.drc_violations, source?.route_drc_count, source?.layout_verification?.violations,
      source?.metrics?.drc_violations, values.find(item => item?.key === 'drc' && item.unit === 'count' && count(item.value))?.value].find(count) ?? null;
    markers ??= [source?.markers, source?.probe?.sample?.markers].find(count) ?? null;
  }
  return {wns,drc,...(markers === null ? {} : {markers})};
}
