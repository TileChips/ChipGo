import {nativeFilePath} from './selection.js';
import {FileButton} from './controls.jsx';
import React from 'react';
import {lz} from '../i18n.js';
import {IconSearch, IconExternal, IconMore, IconFolder} from '../icons.jsx';

function AbsoluteFileTrail({file, root, onBrowse}) {
  const separator = file.startsWith('/') ? '/' : '\\';
  const prefix = root ? nativeFilePath(root).replace(/[\\/]+$/, '') + separator : '';
  const withinRoot =
    prefix &&
    (separator === '\\'
      ? file.toLowerCase().startsWith(prefix.toLowerCase())
      : file.startsWith(prefix));
  const start = withinRoot ? prefix.length : file.lastIndexOf(separator) + 1;
  const parts = file.slice(start).split(separator);
  const leading = file.slice(0, start);
  const link = (label, directory, current) =>
    onBrowse && withinRoot ? (
      <button
        type="button"
        aria-current={current}
        onClick={(event) => void onBrowse(directory, event).catch(() => {})}
      >
        {label}
      </button>
    ) : (
      <span aria-current={current}>{label}</span>
    );
  return (
    <span className="eda-reader-absolute" dir="ltr" title={file}>
      {link(leading, '')}
      <wbr />
      {parts.map((part, index) => {
        const last = index === parts.length - 1;
        return (
          <React.Fragment key={index}>
            {link(
              part,
              parts.slice(0, last ? index : index + 1).join('/'),
              last ? 'page' : undefined,
            )}
            {!last && (
              <>
                {separator}
                <wbr />
              </>
            )}
          </React.Fragment>
        );
      })}
    </span>
  );
}

export function ReaderBreadcrumbs({
  setMenu,
  inSidebar,
  absolute,
  file,
  treeSource,
  browseFiles,
  browse,
  symbol,
  setPanel,
  panel,
  breadcrumbRoot,
  browseBreadcrumbRoot,
  crumb,
  crumbParts,
  report,
  showTree,
  toggleTree,
  open,
  onOpenSidebar,
  snapshotToSidebar,
  menu,
}) {
  return (
    <>
      <nav
        className="eda-reader-crumb"
        aria-label={lz('文件路径', 'File breadcrumbs')}
        onContextMenu={(event) => {
          event.preventDefault();
          setMenu('file');
        }}
      >
        {inSidebar && absolute ? (
          <div className="eda-reader-parts eda-reader-full-path">
            <AbsoluteFileTrail
              file={nativeFilePath(file)}
              root={treeSource?.absoluteRoot}
              onBrowse={browseFiles && browse}
            />
            {symbol && (
              <button
                type="button"
                className="eda-reader-symbol"
                title={symbol.name}
                onClick={() => setPanel(panel === 'outline' ? null : 'outline')}
              >
                {symbol.kind === 'module' ? 'module ' : ''}
                {symbol.name}
              </button>
            )}
          </div>
        ) : (
          <div className="eda-reader-parts" title={file}>
            {breadcrumbRoot && (
              <>
                {browseBreadcrumbRoot ? (
                  <button
                    type="button"
                    className="eda-reader-root"
                    title={breadcrumbRoot}
                    onClick={(event) => {
                      void browse('', event).catch(() => {});
                    }}
                  >
                    {breadcrumbRoot}
                  </button>
                ) : (
                  <span className="eda-reader-root" title={breadcrumbRoot}>
                    {breadcrumbRoot}
                  </span>
                )}
                <span aria-hidden="true">›</span>
              </>
            )}
            <div ref={crumb} className="eda-reader-trail">
              {crumbParts.map((part, index) => {
                const currentPage = index === crumbParts.length - 1 ? 'page' : undefined;
                const directory = crumbParts.slice(0, index + (currentPage ? 0 : 1)).join('/');
                return (
                  <React.Fragment key={index}>
                    {index > 0 && <span aria-hidden="true">›</span>}
                    {browseFiles ? (
                      <button
                        type="button"
                        title={part}
                        aria-current={currentPage}
                        onClick={(event) => {
                          void browse(directory, event).catch(() => {});
                        }}
                      >
                        {part}
                      </button>
                    ) : (
                      <span title={part} aria-current={currentPage}>
                        {part}
                      </span>
                    )}
                  </React.Fragment>
                );
              })}
              {symbol && (
                <>
                  <span aria-hidden="true">›</span>
                  <button
                    type="button"
                    onClick={() => setPanel(panel === 'outline' ? null : 'outline')}
                  >
                    {symbol.kind === 'module' ? `module ${symbol.name}` : symbol.name}
                  </button>
                </>
              )}
            </div>
          </div>
        )}
        {report.field && (
          <span className="eda-reader-field" title={report.field} data-eda-opt-source-field>
            {report.field}
          </span>
        )}
        <div className="eda-reader-crumb-actions">
          {treeSource && (
            <FileButton
              label={lz('文件树', 'File tree')}
              icon={IconFolder}
              iconSize={16}
              aria-expanded={showTree}
              onClick={() => toggleTree()}
            />
          )}
          {!inSidebar && (
            <FileButton
              label={lz('查找 (Ctrl+F)', 'Find (Ctrl+F)')}
              icon={IconSearch}
              onClick={() => open('find')}
            />
          )}
          {onOpenSidebar && (
            <FileButton
              label={lz('在右侧栏打开', 'Open in right sidebar')}
              icon={IconExternal}
              data-eda-open-file-sidebar
              onClick={snapshotToSidebar}
            />
          )}
          {!inSidebar && (
            <FileButton
              label={lz('文件操作', 'File actions')}
              icon={IconMore}
              aria-expanded={menu === 'file'}
              onClick={() => setMenu(menu === 'file' ? null : 'file')}
            />
          )}
        </div>
      </nav>
    </>
  );
}
