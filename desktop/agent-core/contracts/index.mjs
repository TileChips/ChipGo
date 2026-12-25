import {validateJsonSchemaValue} from '@deepseek-ai/dsh-tools';
import snapshot from './state.schema.json' with {type: 'json'};
import hypothesis from './hypothesis.schema.json' with {type: 'json'};
import experiment from './experiment.schema.json' with {type: 'json'};

const schemas = {snapshot, hypothesis, experiment};
/** Validate structured wire data before storing it or passing it to an adapter. */
export function checked(kind, input) {
  // Adapters build objects with optional properties. Omit absent keys only,
  // preserving the validator's rejection of non-finite values and array holes.
  const wire = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
  const issues = validateJsonSchemaValue(schemas[kind], wire);
  if (issues.length) throw Error('Invalid ' + kind + ' record: ' + issues.join(', '));
  return wire;
}
