import { useEffect, useState } from 'react';
import { playbookSlugProblem } from '@tabula/shared/refs';
import { Button, Field, Input } from '../ui';
import { PlaybookHint } from './PlaybookRef';

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * A thought's slug, saved on its own (it is not versioned, so it stays out of the editor's draft). The shared rule
 * checks it while typing; what the server refuses (a slug already taken) shows after a save. Empty removes the slug.
 */
export function SlugField({ slug, onSave }: { slug: string | null; onSave: (slug: string | null) => Promise<void> }) {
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
  const canSave = next !== (slug ?? '') && !problem && !saving;

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setRefused('');
    try {
      await onSave(next || null);
    } catch (e) {
      setRefused((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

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
