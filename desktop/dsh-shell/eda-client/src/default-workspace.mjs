// Apply the user's default only to untargeted new conversations. Explicit workspace
// choices and existing sessions continue through the original navigation API.
export function installDefaultWorkspace(ctx, readSettings, events = window) {
  const navigation = ctx.uiWorkspace;
  const layout = ctx.layout;
  const workspaces = ctx.workspaces;
  const original = navigation.startSession;
  let disposed = false;
  const start = async (workspaceId, options) => {
    const signal = layout.beginNavigation();
    const result = await readSettings();
    if (signal.aborted || disposed) return;
    const settings = result?.ok ? result.settings : undefined;
    const directory = settings?.defaultWorkspace || settings?.defaultConversationDirectory;
    if (!directory) return original.call(navigation, workspaceId, options);
    let workspace;
    try {
      workspace = await workspaces.create({path: directory});
    } catch (error) {
      if (signal.aborted || disposed) return;
      throw error;
    }
    if (!signal.aborted && !disposed) original.call(navigation, workspace.workspaceId, options);
  };
  const wrapper = (workspaceId, options) => {
    if (workspaceId !== undefined) return original.call(navigation, workspaceId, options);
    void start(workspaceId, options).catch(error => {
      // Never silently create a conversation in the wrong directory.
      events.dispatchEvent(new CustomEvent('eda-default-workspace-error', {detail: String(error?.message || error)}));
    });
  };
  navigation.startSession = wrapper;
  return () => {
    disposed = true;
    if (navigation.startSession === wrapper) navigation.startSession = original;
  };
}
