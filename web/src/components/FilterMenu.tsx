import { useEffect, useId, useRef, useState } from 'react';

export interface FilterOption {
  value: string;
  label: string;
  /** How many stores the option covers, where that is known. */
  count?: string;
}

/**
 * A dropdown that filters by any of several values. Nothing ticked means no
 * filter, so there is no state where a reader has filtered everything out.
 */
export function FilterMenu({
  label,
  all,
  options,
  selected,
  onChange,
}: {
  label: string;
  /** What the button says when nothing is ticked, e.g. "All plans". */
  all: string;
  options: FilterOption[];
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      button.current?.focus();
    };
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // A ticked value can drop out of the options when the range or app changes.
  // It still filters, so it stays listed and can be unticked.
  const shown = [
    ...options,
    ...selected
      .filter((value) => !options.some((option) => option.value === value))
      .map((value) => ({ value, label: value.replace(/^plan:/, ''), count: '0' })),
  ];
  const names = shown.filter((option) => selected.includes(option.value)).map((option) => option.label);
  const summary = names.length === 0 ? all : names.length > 2 ? `${names.length} selected` : names.join(', ');

  return (
    <div className="control filter-menu" ref={root}>
      <label htmlFor={id}>{label}</label>
      <button
        id={id}
        ref={button}
        type="button"
        className={names.length > 0 ? 'filter-menu-button active' : 'filter-menu-button'}
        aria-expanded={open}
        aria-label={`${label}: ${summary}`}
        onClick={() => setOpen((value) => !value)}
      >
        <span>{summary}</span>
      </button>
      {open ? (
        <div className="filter-menu-panel" role="group" aria-label={label}>
          {shown.map((option) => (
            <label key={option.value} className="filter-menu-option">
              <input
                type="checkbox"
                checked={selected.includes(option.value)}
                onChange={(event) =>
                  onChange(
                    event.target.checked
                      ? [...selected, option.value]
                      : selected.filter((value) => value !== option.value),
                  )
                }
              />
              <span>{option.label}</span>
              {option.count !== undefined ? <span className="filter-menu-count">{option.count}</span> : null}
            </label>
          ))}
          <button
            type="button"
            className="link-button"
            disabled={selected.length === 0}
            onClick={() => onChange([])}
          >
            Clear
          </button>
        </div>
      ) : null}
    </div>
  );
}
