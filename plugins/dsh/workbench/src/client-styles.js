import {bindHostSelectors} from './dsh-dom.mjs';
import themeCss from './theme.css';
import css from './client.css';
import workbenchCss from './workbench.css';
import readabilityCss from './readability.css';
import glassCss from './glass.css';
import liquidGlassCss from './liquid-glass.css';
import surfaceCss from './surface-layout.css';
import rightbarCss from './rightbar-layout.css';
import chipgoUiCss from './chipgo-ui.css';
import keyboardCss from './keyboard.css';
import executionCss from './execution.css';
import glassRefineCss from './glass-refine.css';
import optimizationCss from './optimization.css';
import unifyCss from './glass-unify.css';
import fileReaderCss from './file-reader.css';
import chartCss from './chart.css';
import tablesCss from './tables.css';
import manualCss from './manual-library.css';
import picoTutorialCss from './pico-tutorial.css';

// The standalone preview uses the same cascade as the desktop plugin.
export const clientStyles = bindHostSelectors([
  themeCss,
  css,
  workbenchCss,
  readabilityCss,
  glassCss,
  liquidGlassCss,
  surfaceCss,
  rightbarCss,
  chipgoUiCss,
  keyboardCss,
  executionCss,
  glassRefineCss,
  optimizationCss,
  unifyCss,
  fileReaderCss,
  chartCss,
  tablesCss,
  manualCss,
  picoTutorialCss,
].join('\n'));
