// Display metadata only. Never infer the playback order or command ID from a file name.
const normalize = (s: string) => s.normalize("NFKC").trim().toLowerCase();

function marker(title: string) {
  const western =
    /(?:^|[^a-z0-9])((?:s(\d{1,3})[ ._-]*)?ep?[ ._-]?(\d{1,4}))(?!\d|p\b)/i.exec(
      title,
    );
  if (western)
    return {
      text: western[1]!,
      season: western[2] === undefined ? null : Number(western[2]),
      n: Number(western[3]),
    };
  const asian = /((?:第\s*(\d{1,3})\s*季\s*)?第\s*(\d{1,4})\s*[集话話回])/.exec(
    title,
  );
  if (asian)
    return {
      text: asian[1]!,
      season: asian[2] === undefined ? null : Number(asian[2]),
      n: Number(asian[3]),
    };
  const tag = /(?:\[|【)(\d{1,2})(?:v\d)?(?:\]|】)/i.exec(title);
  return tag ? { text: tag[0], season: null, n: Number(tag[1]) } : null;
}

// Native option popups can truncate the end with no way to expand it.
export function filmOption(title: string) {
  const normalized = title.normalize("NFKC");
  const code = marker(normalized);
  return code &&
    normalized.indexOf(code.text) !== 0 &&
    !normalized.startsWith("[" + code.text + "]")
    ? code.text + " · " + title
    : title;
}

export function filmMatcher(input: string) {
  const term = normalize(input);
  if (!term) return () => true;
  const slot = /^#\s*(\d{1,6})$/.exec(term);
  if (slot)
    return (_name: string, position?: number) =>
      position !== undefined && position + 1 === Number(slot[1]);
  const numeric = /^\d{1,3}$/.test(term);
  const explicit =
    /^(?:(?:s\d{1,3}[ ._-]*)?ep?[ ._-]?\d{1,4}|(?:第\s*\d{1,3}\s*季\s*)?第\s*\d{1,4}\s*[集话話回])$/.test(
      term,
    )
      ? marker(term)
      : null;
  const wanted = explicit?.n ?? (numeric ? Number(term) : null);
  return (name: string) => {
    const title = normalize(name);
    if (wanted === null) return title.includes(term);
    const code = marker(title);
    if (code)
      return (
        code.n === wanted &&
        (explicit?.season == null || explicit.season === code.season)
      );
    if (explicit) return title.includes(term);
    // Keep numbered titles discoverable, but don't match "1" inside 1080p.
    return title.split(/\D+/).some((s) => s.length > 0 && Number(s) === wanted);
  };
}
