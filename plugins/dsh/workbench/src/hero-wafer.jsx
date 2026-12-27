import {dshDom} from './dsh-dom.mjs';
import {useEffect, useSyncExternalStore} from 'react';
import {getAppearance, subscribeAppearance} from './appearance.js';
import {mountWafer} from './wafer-motion.js';

export function HeroWafer({anchor}) {
  const {reduceTransparency,ready}=useSyncExternalStore(subscribeAppearance,getAppearance);
  useEffect(()=>{
    const host=anchor.current?.closest(dshDom.conversationRoot);
    if(ready && !reduceTransparency && host)return mountWafer(host,'eda-hero-wafer');
  },[anchor,ready,reduceTransparency]);
  return null;
}
