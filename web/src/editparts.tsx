import { useState, type KeyboardEvent } from 'react';

/** Ctrl+Enter or Cmd+Enter in a textarea submits its form, as Enter does in a one-line field. */
export function submitOnModEnter(event: KeyboardEvent<HTMLTextAreaElement>): void {
  if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
  event.preventDefault();
  event.currentTarget.form?.requestSubmit();
}

interface ListFieldProps {
  /** What the list is, such as Labels; it names the group and the list. */
  label: string;
  /** One item, such as label: "Add a label", "Remove label ios". */
  item: string;
  items: readonly string[];
  onChange: (items: string[]) => void;
  /** Labels are lowercased as they are added, as the CLI lowers them. */
  normalise?: (text: string) => string;
  placeholder?: string;
  look: 'chips' | 'rows';
}

/** A list the person adds to and removes from; Enter in its field adds, and never submits the form around it. */
export function ListField({ label, item, items, onChange, normalise = (text) => text.trim(), placeholder, look }: ListFieldProps) {
  const [text, setText] = useState('');
  const add = () => {
    const value = normalise(text);
    if (value !== '' && !items.includes(value)) onChange([...items, value]);
    setText('');
  };
  return (
    <fieldset className="edit-field list-field">
      <legend className="edit-label">{label}</legend>
      {items.length > 0 && (
        <ul className={`list-field-items ${look}`} aria-label={label}>
          {items.map((value, index) => (
            // A stored list can hold a value twice; each copy keeps its own key.
            <li key={`${items.slice(0, index).filter((each) => each === value).length} ${value}`}>
              <span>{value}</span>
              <button
                type="button"
                className="remove-item"
                aria-label={`Remove ${item} ${value}`}
                title={`Remove ${value}`}
                onClick={() => onChange(items.filter((_, at) => at !== index))}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="inline-add">
        <input
          type="text"
          aria-label={`Add a ${item}`}
          value={text}
          placeholder={placeholder}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            add();
          }}
        />
        <button type="button" className="quiet-button" aria-label={`Add ${item}`} disabled={text.trim() === ''} onClick={add}>
          Add
        </button>
      </div>
    </fieldset>
  );
}
