/**
 * Single in-memory TypeScript buffer backing the experimental extractor harness.
 *
 * The agent has no direct filesystem access; all script authoring passes through
 * this module's 1-indexed line-numbered reads, full overwrites, and exact
 * single-match multi-line edits.
 */

type EditResult = Readonly<{ ok: true }> | Readonly<{ ok: false; error: string }>;

type ReadResult =
  | Readonly<{ ok: true; content: string; totalLines: number }>
  | Readonly<{ ok: false; error: string }>;

/** Stateful single-file buffer exposed to the agent's `read`, `write`, and `edit` tools. */
export type ScriptBuffer = Readonly<{
  /** Return the raw unnumbered buffer source. */
  content: () => string;
  /** Return 1-indexed line-numbered source for `[startLine, endLine]` or the full buffer. */
  read: (startLine?: number, endLine?: number) => ReadResult;
  /** Overwrite the entire buffer with `nextContent`. */
  write: (nextContent: string) => void;
  /** Replace one exact multi-line substring, failing on zero or multiple matches. */
  edit: (needle: string, replacement: string) => EditResult;
}>;

/** Creates an in-memory `ScriptBuffer` pre-seeded with `initialContent`. */
export function createScriptBuffer(initialContent: string): ScriptBuffer {
  let currentContent = initialContent;

  return {
    content: (): string => currentContent,
    read: (startLine?: number, endLine?: number): ReadResult =>
      readBufferRange(currentContent, startLine, endLine),
    write: (nextContent: string): void => {
      currentContent = nextContent;
    },
    edit: (needle: string, replacement: string): EditResult => {
      const outcome = replaceUniqueMatch(currentContent, needle, replacement);
      if (!outcome.ok) {
        return outcome;
      }

      currentContent = outcome.nextContent;
      return { ok: true };
    },
  };
}

/** Formats a validated 1-indexed inclusive line range from `content`. */
function readBufferRange(content: string, startLine?: number, endLine?: number): ReadResult {
  const lines = content.split("\n");
  const start = startLine ?? 1;
  const end = endLine ?? lines.length;

  if (start < 1 || end < start) {
    return {
      ok: false,
      error: `Invalid line range (${start}..${end}); lines are 1-indexed with startLine <= endLine.`,
    };
  }

  if (start > lines.length) {
    return {
      ok: false,
      error: `startLine ${start} exceeds buffer length (${lines.length} lines).`,
    };
  }

  const numbered = lines
    .slice(start - 1, end)
    .map((line, offset): string => `${start + offset}: ${line}`)
    .join("\n");

  return { ok: true, content: numbered, totalLines: lines.length };
}

/**
 * Replaces `needle` only when it occurs exactly once in `content`, checking from
 * `firstIndex + 1` so overlapping matches (such as `"aa"` in `"aaa"`) are rejected.
 */
function replaceUniqueMatch(
  content: string,
  needle: string,
  replacement: string,
): Readonly<{ ok: true; nextContent: string }> | Readonly<{ ok: false; error: string }> {
  if (needle.length === 0) {
    return { ok: false, error: "needle must be a non-empty string." };
  }

  const firstIndex = content.indexOf(needle);
  if (firstIndex === -1) {
    return {
      ok: false,
      error: "needle was not found in the buffer. Call read to verify the exact text.",
    };
  }

  if (content.indexOf(needle, firstIndex + 1) !== -1) {
    return {
      ok: false,
      error: "needle matched multiple times; include more surrounding context for a unique match.",
    };
  }

  const nextContent =
    content.slice(0, firstIndex) + replacement + content.slice(firstIndex + needle.length);
  return { ok: true, nextContent };
}
