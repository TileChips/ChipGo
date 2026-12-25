
export function checkDesignAdmission(admitted, expected, {maintainerAcceptance = false} = {}) {
  if (expected !== undefined) {
    if (
      !expected ||
      typeof expected !== 'object' ||
      Array.isArray(expected) ||
      !Object.keys(expected).length ||
      Object.keys(expected).length > 30
    )
      throw Error('expected_config must be a nonempty scalar config object');
    for (const [key, value] of Object.entries(expected)) {
      if (
        !/^[A-Z][A-Z0-9_]*$/.test(key) ||
        !['string', 'number', 'boolean'].includes(typeof value) ||
        (typeof value === 'number' && !Number.isFinite(value))
      )
        throw Error('Invalid expected_config assertion: ' + key);
      if (!Object.hasOwn(admitted.config, key) || admitted.config[key] !== value)
        throw Error(
          'IMPLEMENTATION_CONFIG_MISMATCH: ' +
            key +
            ' expected=' +
            JSON.stringify(value) +
            ' admitted=' +
            JSON.stringify(admitted.config[key]) +
            '; use a config FILE; no task/run was frozen',
        );
    }
  }
}
