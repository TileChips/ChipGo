import Ajv from 'ajv';
import snapshot from './state.schema.json' with {type: 'json'};
import hypothesis from './hypothesis.schema.json' with {type: 'json'};
import experiment from './experiment.schema.json' with {type: 'json'};

const schemas = {snapshot, hypothesis, experiment};
const validator = new Ajv({strictNumbers: true, allErrors: true, ownProperties: true});

// Schemas allow open-ended fields. Reject anything JSON would drop or change,
// including cycles, while allowing repeated references in separate branches.
function jsonValue(value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== 'object' || ancestors.has(value)) return false;
  ancestors.add(value);
  try {
    const prototype = Object.getPrototypeOf(value);
    const keys = Reflect.ownKeys(value);
    if (Array.isArray(value)) {
      // The only own keys of a dense wire array are its indices and length.
      if (prototype !== Array.prototype || keys.length !== value.length + 1) return false;
      for (let i = 0; i < value.length; i++)
        if (!Object.hasOwn(value, i) || !jsonValue(value[i], ancestors)) return false;
      return true;
    }
    if (prototype !== null && prototype !== Object.prototype) return false;
    return keys.every(
      (key) =>
        typeof key === 'string' &&
        Object.prototype.propertyIsEnumerable.call(value, key) &&
        jsonValue(value[key], ancestors),
    );
  } finally {
    ancestors.delete(value);
  }
}

export function validateRecord(schema, value) {
  if (!jsonValue(value)) return ['invalid JSON value'];
  const check = validator.compile(schema);
  return check(value) ? [] : check.errors.map((error) => error.instancePath + ' ' + error.message);
}

/** Validate structured wire data before storing it or passing it to an adapter. */
export function checked(kind, input) {
  // Adapters build objects with optional properties. Omit absent keys only,
  // preserving the validator's rejection of non-finite values and array holes.
  const wire = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
  const issues = validateRecord(schemas[kind], wire);
  if (issues.length) throw Error('Invalid ' + kind + ' record: ' + issues.join(', '));
  return wire;
}
