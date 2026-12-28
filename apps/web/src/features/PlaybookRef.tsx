import { REF_PREFIX } from '@tabula/shared/refs';
import { copyText } from '../format';
import { cx, IconButton, ToastCopyText, useToast } from '../ui';

/** What a playbook is, next to the Playbooks filter and the Slug field. */
export function PlaybookHint() {
  return (
    <>Thoughts with a slug are playbooks: write <code className="t-mono">{REF_PREFIX}&lt;slug&gt;</code> to an agent and it follows them. Agents never read them on their own.</>
  );
}

/** A playbook's reference (tabula:<slug>) with a button that copies it: written to an agent, it follows the playbook. */
export function PlaybookRef({ slug, size }: { slug: string; size?: 'md' | 'sm' }) {
  const notify = useToast();
  const ref = `${REF_PREFIX}${slug}`;
  return (
    <span className={cx('playbook-ref', size === 'sm' && 'playbook-ref--sm')}>
      <span className="playbook-ref__text t-mono" title={ref}>{ref}</span>
      <IconButton
        icon="copy"
        size={size}
        label="Copy playbook reference"
        title={`Copy ${ref}`}
        // Over a card the click copies; it must not open the thought.
        onClick={async (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (await copyText(ref)) notify(`Copied ${ref}`);
          else notify(<>Copy failed — the reference is <ToastCopyText>{ref}</ToastCopyText></>, { tone: 'danger' });
        }}
      />
    </span>
  );
}
