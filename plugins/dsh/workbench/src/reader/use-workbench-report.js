import {useCallback, useEffect, useRef, useState} from 'react';
import {lz} from '../i18n.js';
import {fileTabKey} from '../file-sidebar.jsx';
import {closeWorkbenchSelect} from '../workbench-select.jsx';
import {closeWorkbenchDetail} from '../details.jsx';
import {baseName, errorMessage} from '../bridge.js';

export function useFileTabs() {
  const [fileSidebarOpen, setFileSidebarOpen] = useState(false);
  const [fileTabs, setFileTabs] = useState({files: [], active: null});
  const sidebarFile = fileTabs.files.find((file) => fileTabKey(file) === fileTabs.active) ?? null;
  const sidebarActions = useRef(null);
  const [fileFullscreen, setFileFullscreen] = useState(false);
  const showSidebarFile = useCallback((file) => {
    const active = fileTabKey(file);
    setFileTabs((current) => {
      const existing = current.files.find((item) => fileTabKey(item) === active);
      const files = existing
        ? current.files.map((item) =>
            item === existing && (file.view || file.text !== existing.text) ? file : item,
          )
        : [...current.files, file];
      return {active, files};
    });
    setFileSidebarOpen(true);
    return {opened: true, path: file.path};
  }, []);
  const selectFileTab = (active) => setFileTabs((current) => ({...current, active}));
  const closeFileTab = (key) =>
    setFileTabs((current) => {
      const index = current.files.findIndex((file) => fileTabKey(file) === key);
      const files = current.files.filter((file) => fileTabKey(file) !== key);
      return {
        files,
        active:
          current.active === key
            ? files.length
              ? fileTabKey(files[Math.min(index, files.length - 1)])
              : null
            : current.active,
      };
    });
  const closeSidebarFile = () => {
    const restoreFocus = document.activeElement?.closest('[data-eda-file-sidebar]');
    setFileSidebarOpen(false);
    setFileFullscreen(false);
    if (restoreFocus)
      requestAnimationFrame(() =>
        document.querySelector('.eda-wb-header [data-eda-sidebar-toggle]')?.focus(),
      );
  };
  return {
    fileSidebarOpen,
    setFileSidebarOpen,
    fileTabs,
    sidebarFile,
    sidebarActions,
    fileFullscreen,
    setFileFullscreen,
    showSidebarFile,
    selectFileTab,
    closeFileTab,
    closeSidebarFile,
  };
}

export function useWorkbenchReport(data, tab, showSidebarFile) {
  const [report, setReport] = useState(null);
  const reportActions = useRef(null);
  const reportRequest = useRef(0);
  useEffect(() => {
    reportRequest.current++;
    setReport(null);
    closeWorkbenchDetail();
    closeWorkbenchSelect();
  }, [data.sessionId, data.selectedRunId, tab]);
  const openReport = useCallback(
    async (relPath, title, reportRun, field, anchor) => {
      const request = ++reportRequest.current;
      setReport({status: 'loading', title: title || baseName(relPath), path: relPath});
      try {
        if (typeof data.readReportFile !== 'function')
          throw Error(lz('文件读取服务未就绪', 'The file reader is not ready'));
        const loaded = await data.readReportFile(relPath, reportRun);
        if (request !== reportRequest.current) return;
        if (loaded.format === 'pdf') {
          setReport(null);
          return showSidebarFile({
            ...loaded,
            path: relPath,
            absolutePath: loaded.path,
            runId: reportRun?.id ?? data.selectedRunId,
          });
        }
        setReport({
          status: 'ok',
          title: title || baseName(relPath),
          path: loaded.path,
          displayPath: relPath,
          runId: reportRun?.id ?? data.selectedRunId,
          text: loaded.text ?? '',
          kind: /\.(?:svh?|vh?|sdc|tcl)$/i.test(relPath) ? 'code' : 'report',
          truncated: loaded.truncated === true,
          field,
          anchor,
          readWindow: loaded.readWindow,
        });
        return {path: loaded.path, text: loaded.text, truncated: loaded.truncated};
      } catch (error) {
        if (request !== reportRequest.current) return;
        setReport({
          status: 'error',
          title: title || baseName(relPath),
          path: relPath,
          error: errorMessage(error),
        });
        return {error: errorMessage(error)};
      }
    },
    [data.readReportFile, data.selectedRunId, showSidebarFile],
  );
  return {report, setReport, reportActions, reportRequest, openReport};
}
