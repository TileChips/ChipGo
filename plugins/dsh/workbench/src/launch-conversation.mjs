// This is a local Electron handoff, never an operator API. Use the same
// workspace and input controller as New Chat, including its approval flow.
export async function launchConversation(ctx, navigation, readSettings, {text, submit}) {
  const {ok,settings} = await readSettings();
  const directory = ok && (settings.defaultWorkspace || settings.defaultConversationDirectory);
  if (!directory || !text) throw Error('Default conversation directory unavailable');
  const {workspaceId} = await ctx.workspaces.create({path:directory});
  // Create a fresh binding: the "blank" returned by connectWorkspace can
  // still have unsent text, attachments or a queue belonging to the user.
  const id = await ctx.sessions.create({workspaceId});
  await navigation.select('chat',id);
  const binding = ctx.sessions.binding(id);
  if (!binding || navigation.getSnapshot().sessionId !== id) throw Error('Conversation changed');
  const input = ctx.conversation.input.for(binding.ctx);
  const state = () => input.state.getSnapshot();
  if (ctx.conversation.input.requestDraftInitialization(binding,{prompt:text,whenDraftExists:'keep'}) !== 'applied')
    throw Error('Draft is busy');
  const current = state();
  if (current.draft !== text || current.phase !== 'plain' || current.attachmentIds.length)
    throw Error('Draft changed');
  input.focus();
  if (submit) input.submit('queue','click');
}
