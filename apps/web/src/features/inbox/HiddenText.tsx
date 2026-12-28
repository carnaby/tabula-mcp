import { splitHidden } from '@tabula/shared/hidden-characters';
import { Fragment, type ReactNode } from 'react';

/**
 * The text with each hidden character marked by its code. The code comes from CSS, so the element's text stays exactly
 * the given text.
 */
export function HiddenText({ text }: { text: string }): ReactNode {
  return splitHidden(text).map((part, i) =>
    part.hidden ? (
      <span key={i} className="hidden-char" data-code={part.hidden} title={`Hidden character ${part.hidden}`}>{part.text}</span>
    ) : (
      <Fragment key={i}>{part.text}</Fragment>
    ),
  );
}
