// Keep UI fields stable while retaining native paths and field names in citations.
export function orfsReports(profile) {
  const lock = profile?.toolchain?.lock;
  const names = {'5_2_route.json':lock?.reports?.route,'6_report.json':lock?.reports?.finish};
  const keys = Object.entries(lock?.metricKeys ?? {});
  return {
    file(name) {
      const value = names[name];
      return typeof value==='string' && /^[\w.-]+\.json$/.test(value) ? value : name;
    },
    decode(report) {
      if (!report || !keys.length) return report;
      const fields = {...report};
      for (const [canonical, native] of keys) {
        delete fields[canonical];
        if (Object.hasOwn(report,native)) fields[canonical]=report[native];
      }
      return fields;
    },
    native(field) {
      return lock?.metricKeys?.[field] ?? field;
    },
  };
}
