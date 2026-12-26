// Inline icon set for the ChipGO workbench.
//
// The official client ships its own icon components, but plugin pages must stay
// self-contained: these are small stroke SVGs using the current text colour, sized
// 16px by default (the official client's toolbar density).
import React from 'react';

function Svg({size = 16, children, className, ...rest}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
      {...rest}
    >
      {children}
    </svg>
  );
}

export const IconOverview = props => <Svg {...props}><rect x="3" y="3" width="7" height="7" rx="1.6" /><rect x="14" y="3" width="7" height="7" rx="1.6" /><rect x="3" y="14" width="7" height="7" rx="1.6" /><rect x="14" y="14" width="7" height="7" rx="1.6" /></Svg>;
export const IconAlert = props => <Svg {...props}><path d="M10.3 3.9 2.5 17.4A2 2 0 0 0 4.2 20.4h15.6a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" /><path d="M12 9v4" /><path d="M12 17h.01" /></Svg>;
export const IconFlow = props => <Svg {...props}><circle cx="5" cy="6" r="2.2" /><circle cx="19" cy="6" r="2.2" /><circle cx="12" cy="18" r="2.2" /><path d="M7.2 6h9.6" /><path d="M6.2 8 11 15.9" /><path d="M17.8 8 13 15.9" /></Svg>;
export const IconTrend = props => <Svg {...props}><path d="M3 17 9 11l4 4 7-7" /><path d="M15 8h5v5" /></Svg>;
export const IconSpec = props => <Svg {...props}><path d="M6 2.8h7.2L19 8.6V21a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V3.8a1 1 0 0 1 1-1Z" /><path d="M13 3v6h6" /><path d="M8.5 13h7" /><path d="M8.5 17h4.5" /></Svg>;
export const IconPackage = props => <Svg {...props}><path d="m12 2.8 8 4.3v9.8l-8 4.3-8-4.3V7.1Z" /><path d="m4.3 7 7.7 4.2L19.7 7" /><path d="M12 11.2V21" /></Svg>;
export const IconHistory = props => <Svg {...props}><path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1" /><path d="M3.5 3.8v4.4h4.4" /><path d="M12 7.5V12l3 1.8" /></Svg>;
export const IconSettings = props => <Svg {...props}><path d="M4 7h9" /><path d="M17 7h3" /><path d="M4 17h3" /><path d="M11 17h9" /><circle cx="15" cy="7" r="2.2" /><circle cx="9" cy="17" r="2.2" /></Svg>;
export const IconRefresh = props => <Svg {...props}><path d="M20 11a8 8 0 1 0-2.3 6.5" /><path d="M20 4.5V11h-6" /></Svg>;
export const IconChat = props => <Svg {...props}><path d="M20.5 11.5a8 8 0 0 1-11.7 7.1L4 20l1.4-4.4A8 8 0 1 1 20.5 11.5Z" /><path d="M8.5 11.5h7" /><path d="M8.5 8h4.5" /></Svg>;
export const IconPlus = props => <Svg {...props}><path d="M12 5v14" /><path d="M5 12h14" /></Svg>;
export const IconFolder = props => <Svg {...props}><path d="M3.5 6.8A1.8 1.8 0 0 1 5.3 5h4l2 2.4h7.4a1.8 1.8 0 0 1 1.8 1.8v8a1.8 1.8 0 0 1-1.8 1.8H5.3a1.8 1.8 0 0 1-1.8-1.8Z" /></Svg>;
export const IconFile = props => <Svg {...props}><path d="M6.5 2.8h7L19 8.3V21H6.5a1 1 0 0 1-1-1V3.8a1 1 0 0 1 1-1Z" /><path d="M13 3v6h6" /></Svg>;
export const IconChip = props => <Svg {...props}><rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9" y="9" width="6" height="6" rx=".8"/><path d="M9 3v3m6-3v3m-6 12v3m6-3v3M3 9h3m-3 6h3m12-6h3m-3 6h3"/></Svg>;
export const IconBraces = props => <Svg {...props}><path d="M9 3H7a2 2 0 0 0-2 2v4a3 3 0 0 1-3 3 3 3 0 0 1 3 3v4a2 2 0 0 0 2 2h2m6-18h2a2 2 0 0 1 2 2v4a3 3 0 0 0 3 3 3 3 0 0 0-3 3v4a2 2 0 0 1-2 2h-2"/></Svg>;
export const IconLog = props => <Svg {...props}><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 7h8M8 12h8m-8 5h5"/></Svg>;
export const IconTerminal = props => <Svg {...props}><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m7 9 3 3-3 3m6 0h4"/></Svg>;
export const IconImage = props => <Svg {...props}><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9" r="1.5"/><path d="m4 18 5-5 3 3 4-5 5 5"/></Svg>;
export const IconExternal = props => <Svg {...props}><path d="M13.5 4H20v6.5" /><path d="M20 4 11 13" /><path d="M18 14.5V19a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 19V7.5A1.5 1.5 0 0 1 5 6h4.5" /></Svg>;
export const IconCopy = props => <Svg {...props}><rect x="8.5" y="8.5" width="12" height="12" rx="1.8" /><path d="M15.5 8.5V5.3A1.8 1.8 0 0 0 13.7 3.5H5.3A1.8 1.8 0 0 0 3.5 5.3v8.4a1.8 1.8 0 0 0 1.8 1.8h3.2" /></Svg>;
export const IconCheck = props => <Svg {...props}><path d="m4.5 12.5 5 5 10-11" /></Svg>;
export const IconClose = props => <Svg {...props}><path d="m6 6 12 12" /><path d="m18 6-12 12" /></Svg>;
export const IconChevronRight = props => <Svg {...props}><path d="m9 5 7 7-7 7" /></Svg>;
export const IconChevronDown = props => <Svg {...props}><path d="m6 9 6 6 6-6" /></Svg>;
export const IconMore = props => <Svg {...props}>{[5,12,19].map(x=><circle key={x} cx={x} cy="12" r="1.3" fill="currentColor" stroke="none"/>)}</Svg>;
export const IconStar = props => <Svg {...props}><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9Z"/></Svg>;
export const IconExpand = props => <Svg {...props}><path d="M14 4h6v6M20 4l-6 6M10 20H4v-6m0 6 6-6"/></Svg>;
export const IconFilter = props => <Svg {...props}><path d="M4 6h16M7 12h10m-7 6h4"/></Svg>;
export const IconArrowRight = props => <Svg {...props}><path d="M4 12h15" /><path d="m13.5 6 6 6-6 6" /></Svg>;
export const IconShield = props => <Svg {...props}><path d="M12 2.8 20 6v5.6c0 5-3.4 8.2-8 9.6-4.6-1.4-8-4.6-8-9.6V6Z" /><path d="m8.5 12 2.4 2.4 4.6-4.8" /></Svg>;
export const IconBolt = props => <Svg {...props}><path d="M13 2.5 4.5 13.5H11l-1 8 8.5-11H12Z" /></Svg>;
export const IconLayers = props => <Svg {...props}><path d="m12 3 8.5 4.5L12 12 3.5 7.5Z" /><path d="m3.5 12.2 8.5 4.5 8.5-4.5" /><path d="m3.5 16.8 8.5 4.5 8.5-4.5" /></Svg>;
export const IconTag = props => <Svg {...props}><path d="M3.5 3.5h8L21 13l-8 8-9.5-9.5Z" /><circle cx="8" cy="8" r="1.4" fill="currentColor" stroke="none" /></Svg>;
export const IconActivity = props => <Svg {...props}><path d="M2.5 12h4l2.5-6 4.5 12 2.5-6h5.5" /></Svg>;
export const IconSearch = props => <Svg {...props}><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" /></Svg>;
export const IconSave = props => <Svg {...props}><path d="M5 3.5h11L20.5 8v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" /><path d="M8 3.5V9h7V3.5" /><path d="M8 21v-7h8v7" /></Svg>;
export const IconSpark = props => <Svg {...props}><path d="M12 3.2 13.7 9l5.8 1.7-5.8 1.7L12 18.2l-1.7-5.8L4.5 10.7 10.3 9Z" /><path d="M19 16.5v4" /><path d="M17 18.5h4" /></Svg>;
export const IconWarning = props => <Svg {...props}><circle cx="12" cy="12" r="9" /><path d="M12 7.5v5" /><path d="M12 16.5h.01" /></Svg>;
export const IconCheckCircle = props => <Svg {...props}><circle cx="12" cy="12" r="9" /><path d="m8 12.2 2.8 2.8L16.5 9" /></Svg>;
export const IconWave = props => <Svg {...props}><path d="M2.5 14.5h3l2-5 3 9 2.5-7 2 3h6.5" /></Svg>;
