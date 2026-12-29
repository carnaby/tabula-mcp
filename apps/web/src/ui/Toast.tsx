import { createContext, type ReactNode, useCallback, useContext, useRef, useState } from 'react';
import { Button, cx, IconButton } from './Button';
import { Icon } from './Icon';

/** default: something worked; neutral: news that is neither good nor bad; danger: something failed. */
type Tone = 'default' | 'neutral' | 'danger';
type Toast = { id: number; message: ReactNode; tone: Tone; action?: { label: string; run: () => void } };
/** Returns a function that removes the toast before its time. */
type Notify = (message: ReactNode, opts?: { tone?: Tone; action?: Toast['action']; duration?: number }) => () => void;

const ICON = { default: 'check', neutral: 'info', danger: 'alert' } as const;

/** Text in a toast to select and copy by hand. The rest of a toast lets clicks through to the page under it. */
export const ToastCopyText = ({ children }: { children: string }) => <span className="t-toast__copy">{children}</span>;

const Ctx = createContext<Notify | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const seq = useRef(0);
  const dismiss = (id: number) => setToasts((t) => t.filter((x) => x.id !== id));
  const notify = useCallback<Notify>((message, opts = {}) => {
    const id = ++seq.current;
    const tone = opts.tone ?? 'default';
    setToasts((t) => [...t.slice(-3), { id, message, tone, action: opts.action }]);
    setTimeout(() => dismiss(id), opts.duration ?? (tone === 'danger' ? 7000 : 3500));
    return () => dismiss(id);
  }, []);

  return (
    <Ctx.Provider value={notify}>
      {children}
      <div className="t-toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={cx('t-toast', t.tone === 'danger' && 't-toast--danger')} role={t.tone === 'danger' ? 'alert' : 'status'}>
            <Icon name={ICON[t.tone]} />
            <div className="t-toast__msg">{t.message}</div>
            {t.action && (
              <Button size="sm" onClick={() => { t.action!.run(); dismiss(t.id); }}>{t.action.label}</Button>
            )}
            <IconButton icon="x" label="Dismiss" size="sm" variant="ghost" onClick={() => dismiss(t.id)} style={{ color: 'inherit', height: 24, width: 24 }} />
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

export function useToast(): Notify {
  const n = useContext(Ctx);
  if (!n) throw new Error('useToast needs <ToastProvider>');
  return n;
}
