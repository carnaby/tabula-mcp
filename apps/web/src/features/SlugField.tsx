import { useEffect, useState, type MutableRefObject } from 'react';
import { playbookSlugProblem } from '@tabula/shared/refs';
import { Button, Field, Input } from '../ui';
import { PlaybookHint } from './PlaybookRef';

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * A thought's slug, saved on its own (it is not versioned, so it stays out of the editor's draft). The shared rule
 * checks it while typing; what the server refuses (a slug already taken) shows after a save. Empty removes the slug.
 */
export function SlugField({ slug, onSave, onDirty, saveRef }: {
  slug: string | null;
  onSave: (slug: string | null) => Promise<void>;
  /** Reports whether the typed slug differs from the saved one. */
  onDirty?: (dirty: boolean) => void;
  /** Filled with the field's own save: errors show in the field, resolves false when the slug was not saved. */
  saveRef?: MutableRefObject<(() => Promise<boolean>) | null>;
}) {
  const [value, setValue] = useState(slug ?? '');
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState('');
  // A saved (or otherwise changed) slug becomes the field's text.
  useEffect(() => {
    setValue(slug ?? '');
    setRefused('');
  }, [slug]);

  const next = value.trim().toLowerCase();
  const problem = next ? playbookSlugProblem(next) : null;
  const changed = next !== (slug ?? '');
  const canSave = changed && !problem && !saving;
  useEffect(() => {
    onDirty?.(changed);
    return () => onDirty?.(false);
  }, [changed, onDirty]);

  const save = async (): Promise<boolean> => {
    if (!canSave) return !changed;
    setSaving(true);
    setRefused('');
    try {
      await onSave(next || null);
      return true;
    } catch (e) {
      setRefused((e as Error).message);
      return false;
    } finally {
      setSaving(false);
    }
  };
  if (saveRef) saveRef.current = save;
  useEffect(() => () => { if (saveRef) saveRef.current = null; }, [saveRef]);

  const error = problem ? sentence(problem) : refused;
  return (
    <Field label="Slug" hint={<PlaybookHint />} error={error || undefined}>
      {(fid) => (
        <div className="slug-field">
          <Input
            id={fid}
            value={value}
            placeholder="e.g. move-project"
            spellCheck={false}
            autoCapitalize="none"
            autoComplete="off"
            aria-invalid={error ? true : undefined}
            onChange={(e) => {
              setValue(e.target.value);
              setRefused('');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void save();
              }
            }}
          />
          <Button loading={saving} disabled={!canSave} onClick={() => void save()}>Save slug</Button>
        </div>
      )}
    </Field>
  );
}
