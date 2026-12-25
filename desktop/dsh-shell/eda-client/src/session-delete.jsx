// "Delete conversation" surface for the official Session rows.
//
// DSH itself only archives Sessions (hides them). ChipGO additionally
// removes the durable Session directory through the Electron bridge:
//
//   1. official `workspaces.archiveSession(id, {stopActivity: true})` — stops any
//      running work and removes the row from every grouping surface, and
//   2. native `deleteConversation(id)` — the shell removes the Session directory.
//
// The confirmation dialog is mounted in the official `shell.overlay` slot so it
// sits above the whole shell; the menu row and hover button are ordinary
// `sidebar.workspaces.session.*` contributions beside the official actions.
import {useCallback, useSyncExternalStore} from 'react';
import {Button, IconTrashOutlineRegular, MenuItemButton, Modal, Tooltip} from '@deepseek-ai/dsh-client-ui-primitives';
import {deleteConversation, errorMessage, hasDesktopBridge} from './bridge.js';
import {markDeletedSession} from './eda-session.js';

/**
 * Build the delete controller and its three slot components.
 * @param {object} options
 * @param {object} options.ctx - client plugin context (uses `workspaces`).
 * @param {Function} options.t - locale translator bound to the EDA namespace.
 * @returns {{request: Function, confirm: Function, cancel: Function, MenuItem: Function, RowButton: Function, Dialog: Function, diagnostics: object}}
 */
export function createSessionDelete({ctx, t}) {
  const idle = {phase:'idle', kind:null, id:null, title:'', error:''};
  let state = idle;
  const listeners = new Set();
  const read = () => state;
  const subscribe = listener => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const update = patch => {
    state = {...state, ...patch};
    for (const listener of listeners) listener();
  };

  const displayTitle = title => (typeof title === 'string' && title.trim() ? title.trim() : t('sessionDelete.untitled'));

  // NOTE: these are controller closures, not React components: hooks are only legal
  // inside the components below. Calling useCallback here fails plugin activation.
  const request = (id, title, kind='session') => {
    if (typeof id !== 'string' || !id || state.phase!=='idle') return false;
    if (!hasDesktopBridge()) {
      update({phase: 'error', kind, id, title: '', error: t('sessionDelete.bridgeMissing')});
      return true;
    }
    update({phase:'confirm', kind, id, title:displayTitle(title), error:''});
    return true;
  };

  const cancel = () => {
    if (state.phase === 'deleting' || state.phase === 'deleted') return;
    update(idle);
  };

  const confirm = async () => {
    if (state.phase !== 'confirm' && state.phase !== 'error') return;
    const {id,kind} = state;
    update({phase: 'deleting', error: ''});
    try {
      if (kind==='project') {
        await ctx.workspaces.delete(id);
        update(idle);
        return;
      }
      // Archive first: the Host stops the Session's work and drops the row from the
      // official list, then the log file is no longer being written. Orphaned or
      // legacy rows may no longer belong to a registered Workspace; their confirmed
      // delete must still reach the native cleanup path.
      await ctx.workspaces.archiveSession(id, {stopActivity: true});
      const result = await deleteConversation(id);
      if (!result || result.ok !== true) throw new Error(result?.message || t('sessionDelete.failed'));
      markDeletedSession(result.removedSessionId || id);
      update({phase: 'deleted'});
      // A reload re-reads the Session list from the Host and lands on a new session
      // when the deleted one was open. The row is already archived, so this is only
      // for consistency (deleted files must not linger in any client cache).
      window.setTimeout(() => {
        try { window.location.reload(); } catch {}
      }, 350);
    } catch (error) {
      update({phase: 'error', error: errorMessage(error)});
    }
  };

  function MenuItem({sessionId, displayTitle: title}) {
    return (
      <MenuItemButton
        danger
        separatorBefore
        icon={<IconTrashOutlineRegular size={14} />}
        onSelect={() => request(sessionId, title)}
      >
        {t('sessionDelete.menu')}
      </MenuItemButton>
    );
  }

  function RowButton({sessionId, displayTitle: title}) {
    const onClick = useCallback(event => {
      event.preventDefault();
      event.stopPropagation();
      request(sessionId, title);
    }, [sessionId, title]);
    return (
      <Tooltip label={t('sessionDelete.menu')} side="bottom" align="end" delayMs={350}>
        <button
          type="button"
          className="eda-session-delete"
          data-eda-delete-session="row"
          aria-label={t('sessionDelete.menu')}
          onClick={onClick}
        >
          <IconTrashOutlineRegular size={14} />
        </button>
      </Tooltip>
    );
  }

  function Dialog() {
    const current = useSyncExternalStore(subscribe, read, read);
    if (current.phase === 'idle') return null;
    const busy = current.phase === 'deleting' || current.phase === 'deleted';
    const project=current.kind==='project';
    const title=t(project?'projectDelete.title':'sessionDelete.dialogTitle');
    return (
      <Modal
        open
        onClose={cancel}
        title={title}
        className="eda-delete-dialog"
        closeLabel={t('sessionDelete.cancel')}
        footer={(
          <>
            <Button data-modal-autofocus variant="outline" onClick={cancel} disabled={busy}>{t('sessionDelete.cancel')}</Button>
            <Button variant="primary" className="eda-session-delete-confirm" onClick={confirm} disabled={busy}>
              {busy ? t('sessionDelete.deleting') : title}
            </Button>
          </>
        )}
      >
        <div className="eda-session-delete-body" data-eda-delete-kind={current.kind} aria-busy={busy}>
          <p className="eda-session-delete-line">
            {t(project?'projectDelete.body':'sessionDelete.dialogBody', {title: current.title})}
          </p>
          <p className="eda-delete-note">{t(project?'projectDelete.note':'sessionDelete.warning')}</p>
          {current.error ? <p className="eda-session-delete-error" role="alert">{current.error}</p> : null}
        </div>
      </Modal>
    );
  }

  return {
    request,
    open(kind,id) {
      const item=kind==='project' ? ctx.workspaces.list.getSnapshot().items.find(row=>row.workspaceId===id) : ctx.sessions.list.getSnapshot().byId[id];
      if (!item || !request(id,item.title || item.path,kind)) throw Error('Deletion target unavailable or a confirmation is already open');
    },
    confirmTarget(kind,id) {
      if (state.kind!==kind || state.id!==id || state.phase!=='confirm') throw Error('No matching confirmation');
      return confirm();
    },
    confirm,
    cancel,
    MenuItem,
    RowButton,
    Dialog,
    diagnostics: {deleteConversation: true, slots: ['sidebar.workspaces.session.menu.item', 'sidebar.workspaces.session.row.action', 'shell.overlay']},
  };
}
