// ChipGO submits one operator action per request. Keep DSH batch details here.
export async function executeTool(tools, {name, arguments: args, agent, callId, signal}) {
  const calls = [{type: 'tool-call', id: callId, name, arguments: JSON.stringify(args)}];
  const {results} = await tools.execute({calls, agent, signal});
  if (results.length !== 1 || !results[0].result) throw Error('Expected one DSH tool result');
  return results[0].result;
}

// Never send registry handlers or Cordis contexts across the operator API.
export function toolSchemas(tools, agent) {
  return tools.getAll(agent).map(({name, description, parameters, deferLoading}) => ({
    name,
    description,
    parameters,
    ...(deferLoading ? {deferLoading: true} : {}),
  }));
}
