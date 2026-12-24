/**
 * Apply the part of a unified diff that concerns one file.
 *
 * Used to rebuild the fixed version of a sample's file from the pre-fix
 * text and the upstream patch. Every context and removed line must be at
 * the line the patch states; otherwise nothing is returned.
 */

export interface AppliedHunk {
  /** First pre-fix line the hunk header names */
  old_start: number;
  /** 1-based range in the fixed file that the hunk changed */
  new_start: number;
  new_end: number;
}

export interface AppliedPatch {
  text: string;
  hunks: AppliedHunk[];
}

export function applyFilePatch(text: string, patch: string, filePath: string): AppliedPatch | null {
  const source = text.replace(/\r\n/g, '\n').split('\n');
  const lines = patch.replace(/\r\n/g, '\n').split('\n');

  // Find this file's section
  let i = 0;
  let found = false;
  for (; i < lines.length; i++) {
    if (lines[i].startsWith('+++ ') && lines[i].slice(4).trim().replace(/^b\//, '') === filePath) {
      found = true;
      i++;
      break;
    }
  }
  if (!found) return null;

  const out: string[] = [];
  const hunks: AppliedHunk[] = [];
  let cursor = 0; // index into source of the next line not yet copied

  while (i < lines.length && !lines[i].startsWith('diff --git')) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[i]);
    if (!header) {
      i++;
      continue;
    }
    const oldStart = parseInt(header[1], 10);
    let oldLeft = header[2] === undefined ? 1 : parseInt(header[2], 10);
    let newLeft = header[4] === undefined ? 1 : parseInt(header[4], 10);
    i++;

    // A hunk with no old lines names the line it follows
    const startIndex = oldLeft === 0 ? oldStart : oldStart - 1;
    if (startIndex < cursor || startIndex > source.length) return null;
    while (cursor < startIndex) out.push(source[cursor++]);

    let firstNew = Infinity;
    let lastNew = -Infinity;
    let removedAt: number | null = null;
    while ((oldLeft > 0 || newLeft > 0) && i < lines.length) {
      const l = lines[i++];
      if (l.startsWith('\\')) continue; // "\ No newline at end of file"
      if (l.startsWith('+')) {
        out.push(l.slice(1));
        firstNew = Math.min(firstNew, out.length);
        lastNew = Math.max(lastNew, out.length);
        newLeft--;
      } else if (l.startsWith('-')) {
        if (source[cursor] !== l.slice(1)) return null;
        cursor++;
        oldLeft--;
        if (removedAt === null) removedAt = out.length;
      } else {
        const body = l.startsWith(' ') ? l.slice(1) : l;
        if (source[cursor] !== body) return null;
        out.push(source[cursor++]);
        oldLeft--;
        newLeft--;
      }
    }
    if (oldLeft !== 0 || newLeft !== 0) return null;

    if (firstNew === Infinity) {
      // Only removals: the change sits between the lines left around it
      const at = removedAt ?? out.length;
      firstNew = Math.max(1, at);
      lastNew = at + 1;
    }
    hunks.push({ old_start: oldStart, new_start: firstNew, new_end: lastNew });
  }

  while (cursor < source.length) out.push(source[cursor++]);
  for (const h of hunks) h.new_end = Math.min(h.new_end, out.length);
  return { text: out.join('\n'), hunks };
}
