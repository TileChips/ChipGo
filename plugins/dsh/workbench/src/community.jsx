import React from 'react';
import {clientStyles} from './community-styles.js';
import {lz} from './i18n.js';

import {
  NS,
  installLocale,
  installSurface,
  describeRemote,
  injectStyles,
  publishDiagnostics as publish,
} from './client-surface.jsx';
export {name, inject, diagnostics} from './client-surface.jsx';

injectStyles(clientStyles);

export async function apply(ctx) {
  installLocale(ctx);
  const {openWorkbench, registerPage} = installSurface(ctx);
  registerPage();
  ctx.effect(() => {
    publish(
      [
        'main',
        'conversation.header.leading',
        'conversation.session.header.actions',
        'sidebar.footer.action',
        'shell.overlay',
      ],
      {remote: describeRemote(ctx)},
    );
    return () => {
      delete globalThis.__EDA_DSH_CLIENT__;
    };
  }, 'chipgo: community activation');
  // The stock profile hides the conversation header until a chat exists.
  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.footer.action', () =>
        ctx.slots.register(
          {
            name: 'sidebar.footer.action',
            id: 'chipgo-workbench',
            order: 20,
            locale: NS,
          },
          ({wide = true}) => (
            <button
              type="button"
              data-chipgo-open-workbench
              title="ChipGO"
              onClick={() => openWorkbench()}
            >
              {wide ? lz('ChipGO 工作台', 'ChipGO Workbench') : 'EDA'}
            </button>
          ),
        ),
      ),
    'chipgo: open community workbench',
  );
}
