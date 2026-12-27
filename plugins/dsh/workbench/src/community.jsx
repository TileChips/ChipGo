import {clientStyles} from './community-styles.js';

import {
  name, inject, diagnostics,
  NS,
  installLocale,
  installSurface,
  describeRemote,
  injectStyles,
  publishDiagnostics as publish,
} from './client-surface.jsx';
export {name, inject, diagnostics};

injectStyles(clientStyles);

export async function apply(ctx) {
  installLocale(ctx);
  const {registerPage} = installSurface(ctx);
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
}
