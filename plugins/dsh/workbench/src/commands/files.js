import {lz} from '../i18n.js';
import {settleView} from '../presentation.js';
import {fileTabKey} from '../file-sidebar.jsx';

export async function fileCommand(
  args,
  {
    openReport,
    sidebarActions,
    reportActions,
    openSourceLocation,
    fileTabs,
    fileSidebarOpen,
    closeFileTab,
    selectFileTab,
    reportRequest,
    setReport,
  },
) {
  switch (args.action) {
    case 'report-open': {
      if (
        typeof args.path !== 'string' ||
        !args.path ||
        /^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(args.path)
      )
        throw Error('Report path must be relative to the selected run');
      const loaded = await openReport(args.path, args.title, undefined, undefined, args.anchor);
      if (loaded?.error) throw Error(loaded.error);
      await settleView();
      return loaded;
    }
    case 'report-filter':
    case 'report-external':
    case 'report-view-state':
    case 'report-reveal':
    case 'report-dismiss':
    case 'report-jump':
    case 'report-wrap':
    case 'report-match':
    case 'report-copy':
    case 'report-tools':
    case 'report-cite': {
      const action =
        args.viewer === 'sidebar'
          ? sidebarActions.current
          : args.viewer === 'report'
            ? reportActions.current
            : (reportActions.current ?? sidebarActions.current);
      if (!action) throw Error(lz('请先打开文件', 'Open a file first'));
      return action(args);
    }
    case 'source-open':
      return openSourceLocation({path: args.path, first: args.line, last: args.endLine});
    case 'file-tab': {
      const file = fileTabs.files[args.index];
      if (!fileSidebarOpen || !file) throw Error(lz('文件标签不可用', 'File tab is unavailable'));
      const key = fileTabKey(file);
      if (args.tabAction === 'close') closeFileTab(key);
      else selectFileTab(key);
      return {path: file.path, closed: args.tabAction === 'close'};
    }
    case 'report-close':
      reportRequest.current++;
      setReport(null);
      return {closed: true};
    default:
      throw Error('Unknown file action');
  }
}
