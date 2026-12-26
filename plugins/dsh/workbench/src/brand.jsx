// ChipGO brand contributions for the reused official client.
//
// The official sidebar owns the `sidebar.brand.mark` / `sidebar.brand.name` single
// slots and falls back to the upstream fish mark when nothing is registered. The
// desktop profile disables the official brand plugin and registers these instead,
// so the same rendering kernel presents the EDA product identity.
import React from 'react';
import wordmark from '../../../../desktop/assets/chipgo-wordmark.svg';
import wordmarkDark from '../../../../desktop/assets/chipgo-wordmark-dark.svg';
import {renderBrandMark} from '../../../../desktop/assets/brand-mark.cjs';
import {tr} from './i18n.js';
import {HeroWafer} from './hero-wafer.jsx';

const brandMark = 'data:image/svg+xml,' + encodeURIComponent(renderBrandMark());
// Dark mode swaps the image through CSS `content` (see client.css), so the
// element and its src stay the same for every theme.
const wordmarkStyle = {'--eda-wordmark-dark': `url(${JSON.stringify(wordmarkDark)})`};

export function ChipGOWordmark() {
  return <img className="eda-brand-name" src={wordmark} alt="ChipGO" style={wordmarkStyle} />;
}

export function EdaBrandMark({size = 24, className = 'eda-brand-mark'}) {
  return <img className={`${className} eda-product-mark`} width={size} height={size} src={brandMark} alt="" aria-hidden="true" />;
}

/** The original chip stays on the design workbench heading. */
export function EdaWorkbenchTitleIcon({size = 24}) {
  return (
    <svg className="eda-brand-mark" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <rect x="6.2" y="6.2" width="11.6" height="11.6" rx="2.2" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <rect x="9.3" y="9.3" width="5.4" height="5.4" rx="1" fill="currentColor" opacity="0.85" />
      <g stroke="currentColor" strokeWidth="1.3" strokeLinecap="round">
        <path d="M9 2.3v2.6M12 2.3v2.6M15 2.3v2.6M9 19.1v2.6M12 19.1v2.6M15 19.1v2.6" />
        <path d="M2.3 9h2.6M2.3 12h2.6M2.3 15h2.6M19.1 9h2.6M19.1 12h2.6M19.1 15h2.6" />
      </g>
    </svg>
  );
}

export function EdaBrandName() {
  return (
    <span className="eda-brand-wordmark" aria-label="ChipGO">
      <ChipGOWordmark />
    </span>
  );
}

export function EdaVersionLabel({version, className = '', ...props}) {
  if (!version) return null;
  return <span {...props} className={`eda-version-label eda-num ${className}`} title={`v${version}`}>
    <span className="eda-version-number">v{version}</span>
    {version.includes('-') && <span className="eda-version-channel">{tr('update.testBuild', 'Test build')}</span>}
  </span>;
}

/** The hero uses the same logo and lettering as the sidebar. */
export function EdaHeroBrand() {
  const anchor=React.useRef(null);
  return <span className="eda-hero-brand" ref={anchor}><EdaBrandMark /><EdaBrandName /><HeroWafer anchor={anchor}/></span>;
}
