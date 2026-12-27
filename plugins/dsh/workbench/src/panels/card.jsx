import React from 'react';
import {useCallback, useState} from 'react';
import {SectionHeading} from '../surfaces.jsx';
import {tr} from '../i18n.js';
import {errorMessage} from '../bridge.js';

/** Small shared async action note. */
export function useActionNote() {
  const [note, setNote] = useState(null);
  const run = useCallback(async (task, doneText) => {
    try {
      await task();
      setNote({kind: 'done', text: doneText || tr('wbpanel.action.done', 'Done')});
    } catch (error) {
      setNote({kind: 'error', text: errorMessage(error)});
    }
    setTimeout(() => setNote(null), 6000);
  }, []);
  return [note, setNote, run];
}

export function Note({note}) {
  if (!note) return null;
  return <p className={note.kind === 'error' ? 'eda-alert' : 'eda-hint'} role={note.kind === 'error' ? 'alert' : 'status'}>{note.text}</p>;
}

/** Card shell shared by all evidence panels. */
export function Card({title, icon: Icon, extra, legend, note, children, className = '', level = 'h2', ...rest}) {
  return (
    <section className={`eda-card ${className}`} {...rest}>
      {(title || extra) && <SectionHeading title={title} icon={Icon} extra={extra} legend={legend} level={level}/>}
      {children}
      {note && <p className="eda-card-note">{note}</p>}
    </section>
  );
}
