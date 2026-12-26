/** Anything between braces on one line, so that a typo such as {klant naam} is noticed too. */
const TOKEN = /\{([^{}\n]+)\}/g;

export interface FilledText {
  text: string;
  /** Names between braces that are not a placeholder; they stay as typed. */
  unknown: string[];
  /** Placeholders without a value; they stay as typed. */
  open: string[];
}

/** Fills in a text in one pass, so a filled-in value is never searched for placeholders again. */
export function fillPlaceholders(text: string, values: ReadonlyMap<string, string | null>): FilledText {
  const unknown = new Set<string>();
  const open = new Set<string>();
  const filled = text.replace(TOKEN, (typed, name: string) => {
    const value = values.get(name);
    if (value === undefined) unknown.add(name);
    if (value === null) open.add(name);
    return value ?? typed;
  });
  return { text: filled, unknown: [...unknown], open: [...open] };
}
