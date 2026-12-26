/** Single in-memory TypeScript buffer with line-numbered read, full write, and exact edit. */

type EditResult = Readonly<{ ok: true }> | Readonly<{ ok: false; error: string }>;

type ReadResult =
  | Readonly<{ ok: true; content: string; totalLines: number }>
  | Readonly<{ ok: false; error: string }>;

export type ScriptBuffer = Readonly<{
  content: () => string;
  read: (startLine?: number, endLine?: number) => ReadResult;
  write: (nextContent: string) => void;
  edit: (needle: string, replacement: string) => EditResult;
}>;

export function createScriptBuffer(initialContent: string): ScriptBuffer {
  let currentContent = initialContent;

  return {
    content: (): string => currentContent,
    read: (startLine?: number, endLine?: number): ReadResult => {
      const lines = currentContent.split("\n");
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
      const content = lines
        .slice(start - 1, end)
        .map((line, offset): string => `${start + offset}: ${line}`)
        .join("\n");
      return { ok: true, content, totalLines: lines.length };
    },
    write: (nextContent: string): void => {
      currentContent = nextContent;
    },
    edit: (needle: string, replacement: string): EditResult => {
      if (needle.length === 0) {
        return { ok: false, error: "needle must be a non-empty string." };
      }
      const firstIndex = currentContent.indexOf(needle);
      if (firstIndex === -1) {
        return {
          ok: false,
          error: "needle was not found in the buffer. Call read to verify the exact text.",
        };
      }
      if (currentContent.indexOf(needle, firstIndex + needle.length) !== -1) {
        return {
          ok: false,
          error:
            "needle matched multiple times; include more surrounding context for a unique match.",
        };
      }
      currentContent =
        currentContent.slice(0, firstIndex) +
        replacement +
        currentContent.slice(firstIndex + needle.length);
      return { ok: true };
    },
  };
}
