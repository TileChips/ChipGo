import {rightbarMode} from './rightbar-layout.js';

export let controller = null;
export function registerWorkbenchController(value) {
  controller = value;
  return () => {
    if (controller === value) controller = null;
  };
}
export const settleView = () =>
  new Promise((resolve) => {
    // A fully occluded Electron window may stop animation frames. API calls must
    // complete without focus, mouse input, or a visible window on screen.
    const fallback = setTimeout(resolve, 150);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        clearTimeout(fallback);
        resolve();
      }),
    );
  });
export async function workbench(sessionId) {
  const deadline = Date.now() + 12000;
  while (
    (!controller || (sessionId !== undefined && controller.scopeId !== sessionId)) &&
    Date.now() < deadline
  )
    await new Promise((resolve) => setTimeout(resolve, 50));
  if (!controller || (sessionId !== undefined && controller.scopeId !== sessionId))
    throw Error('Workbench is not mounted for the selected conversation');
  return controller;
}
export function toggleWorkbenchSidebar() {
  controller?.rightSidebar(rightbarMode() === 'closed' ? 'open' : 'close');
}
export async function openSourceFromChat(navigation, sessionId, {path, first, last}) {
  if (!sessionId) throw Error('Source reference has no conversation');
  await navigation.select('workbench', sessionId);
  const live = await workbench(sessionId);
  return live.action({action: 'source-open', path, line: first, endLine: last});
}
export async function openTaskFromSurface(navigation, sessionId) {
  await navigation.select('workbench', sessionId);
  const live = await workbench(sessionId);
  return live.action({action: 'task-open', mode: 'spec'});
}
