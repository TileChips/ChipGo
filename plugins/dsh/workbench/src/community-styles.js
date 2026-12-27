import tokens from './theme.css';
import base from './client.css';
import workbench from './workbench.css';
import readability from './readability.css';
import execution from './execution.css';
import optimization from './optimization.css';
import reader from './file-reader.css';
import charts from './chart.css';
import tables from './tables.css';

// The stock DSH shell owns typography, appearance, layout and shortcuts.
export const clientStyles = [
  tokens,
  base,
  workbench,
  readability,
  execution,
  optimization,
  reader,
  charts,
  tables,
].join('\n');
