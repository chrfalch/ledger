import { useState } from 'react';

type Values = Record<string, string>;
type Props = {
  values: Values;
  inherited: Values;
  onEditing: (name: string) => void;
  preview: (name: string, text?: string) => void;
};

export function Guidance({ values, inherited, onEditing, preview }: Props) {
  const [draft, setDraft] = useState<{ name: string; text: string; create: boolean }>();
  const effective = { ...inherited, ...values };
  function edit(name?: string) {
    setDraft({ name: name ?? '', text: name ? effective[name] : '', create: !name });
    onEditing(name ?? 'new');
  }
  if (draft) {
    const { name, text, create } = draft;
    const bytes = new TextEncoder().encode(text).length;
    const duplicate = create && Object.hasOwn(effective, name);
    return (
      <form
        className="guidance-editor"
        onSubmit={(e) => {
          e.preventDefault();
          preview(name, text);
        }}
      >
        <label>
          Rule name
          <input
            value={name}
            required
            readOnly={!create}
            pattern={'[a-z][a-z0-9\\-]{0,47}'}
            maxLength={48}
            placeholder="triage-details"
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
        </label>
        {create && <p>Use lowercase letters, numbers and hyphens. Start with a letter.</p>}
        {duplicate && <p role="alert">This rule already exists. Edit it in the list.</p>}
        <label>
          Guidance
          <textarea
            required
            rows={6}
            value={text}
            placeholder="Include the full PR URL in each review question."
            onChange={(e) => setDraft({ ...draft, text: e.target.value })}
          />
        </label>
        <p>{bytes} / 1,200 bytes · Keep private data and credentials out of shared guidance.</p>
        <footer>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setDraft(undefined);
              onEditing('');
            }}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="primary"
            disabled={
              duplicate ||
              !text.trim() ||
              text.trim() !== text ||
              bytes > 1200 ||
              text === values[name] ||
              ['constructor', 'prototype'].includes(name)
            }
          >
            Preview rule
          </button>
        </footer>
      </form>
    );
  }
  return (
    <>
      {Object.entries(effective).map(([name, text]) => (
        <section key={name}>
          <h3>
            {name}
            {!Object.hasOwn(values, name) && ' · Inherited'}
          </h3>
          <p className="guidance-text">{text}</p>
          <footer>
            {Object.hasOwn(values, name) && (
              <button className="secondary" onClick={() => preview(name)}>
                Remove
              </button>
            )}
            <button className="secondary" onClick={() => edit(name)}>
              {Object.hasOwn(values, name) ? 'Edit' : 'Override'}
            </button>
          </footer>
        </section>
      ))}
      <button className="secondary" onClick={() => edit()}>
        Add guidance
      </button>
    </>
  );
}
