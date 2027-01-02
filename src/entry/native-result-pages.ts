import { createHash } from 'node:crypto';
import type { RenderStoredResultOptions } from '../kernel/result-store.ts';
import { renderStoredResult, utf8Bytes } from '../kernel/result-store.ts';

// This index only changes the preview of an already stored result. Never use
// it to skip execution, authorize a read/edit, or identify a mutable file.
type Cursor = { handle: string; next: number };
type Source = { lines: string[]; first: number; count: number; numbered: boolean };
export type PageEvent = { first: number; last: number; total: number; continued: boolean };
export interface PageOptions {
  read: boolean;
  ranged: boolean;
  stage(commit: () => void): void;
  note(event: PageEvent): void;
}

function source(raw: string, read: boolean): Source {
  const rows = raw.replace(/\r\n/g, '\n').split('\n');
  if (rows.at(-1) === '') rows.pop();
  const plain = { lines:rows, first:0, count:rows.length, numbered:false };
  if (!read || !/^<path>.+<\/path>$/.test(rows[0] ?? '') || rows[1] !== '<type>file</type>' ||
      rows[2] !== '<content>' || rows.at(-1) !== '</content>' || rows.at(-3) !== '') return plain;
  const count = rows.length - 6;
  if (count <= 0 || rows.at(-2) !== '(End of file - total ' + count + ' lines)') return plain;
  // Do not collapse a partial read, a line-truncated result or a fabricated
  // sequence of numbers into a full observation.
  for (let i=0; i<count; i++) {
    const line = rows[i+3]!;
    if (!line.startsWith((i+1) + ': ') || /\btruncated\b/i.test(line)) return plain;
  }
  return { lines:rows, first:3, count, numbered:true };
}

function signature(view: Source): string {
  const hash = createHash('sha256');
  for (let i=0; i<view.count; i++) {
    const line = view.lines[view.first+i]!;
    const value = view.numbered ? line.slice(line.indexOf(': ')+2) : line;
    // inspect() adds its own newline after stdout. DSH's read represents
    // that one extra blank line only if the stored output was itself read.
    if (value === '' && i === view.count-1) break;
    hash.update(value).update('\n');
  }
  return hash.digest('hex');
}

// reads add line numbers, a path, and an EOF/continuation marker. Leave
// room for that envelope so a suggested read does not recursively overflow.
function pageSize(lines: string[], start: number, threshold: number): number {
  let size = 0, remaining = Math.min(5000, threshold - 720);
  for (let i=start; i<lines.length && size<40; i++) {
    remaining -= lines[i]!.length + 12;
    if (remaining < 0) break;
    size++;
  }
  return size;
}

export class NativeResultPages {
  readonly #cursors = new Map<string, Cursor>();
  clear(): void { this.#cursors.clear(); }

  render(opts: RenderStoredResultOptions, threshold: number, delivery: PageOptions): string {
    const { handle, store, text, previewLines, previewChars } = opts;
    if (text.length > 256 * 1024 || previewChars < 64 || previewLines < 1 || !opts.native)
      return renderStoredResult(opts);
    const view = source(text, delivery.read);
    const { lines, first, count } = view;
    if (!count) return renderStoredResult(opts);
    const digest = !delivery.ranged && (view.numbered || !delivery.read) ? signature(view) : undefined;
    const previous = digest ? this.#cursors.get(digest) : undefined;
    const nextPage = previous && previous.handle !== handle && previous.next > 0 && previous.next < count ? previous.next : 0;
    const start = first + nextPage;
    let end = start, remaining = previewChars;
    while (end < first + count && end - start < previewLines) {
      const used = lines[end]!.length + (end === start ? 0 : 1);
      if (used > remaining) break;
      remaining -= used;
      end++;
    }
    const partial = end === start;
    if (!nextPage && end === first+count && text.length <= previewChars && lines.length <= previewLines)
      return renderStoredResult(opts);
    const preview = partial ? lines[start]!.slice(0, previewChars).replace(/[\uD800-\uDBFF]$/, '') + '…'
      : lines.slice(start, end).join('\n');
    const continued = nextPage > 0;
    const last = partial ? start + 1 : end;
    const note = continued ? 'Same data rows as ' + previous!.handle + ' after formatting. Continuing preview. ' : '';
    const rest = end < first + count;
    const size = rest ? pageSize(lines, end, threshold) : 0;
    const more = !rest ? '' : size > 0
      ? 'For more, read file_path=' + JSON.stringify(store) + ' offset=' + (end+1) + ' limit=' + size + ' or grep this file.'
      : 'Long line ' + (end+1) + ': select the needed fields from the stored result.';
    // An SDK result may have been truncated upstream. Preserve its final
    // notice, error or spill path even when the start of the output is long.
    const lastLines = lines.slice(Math.max(end, lines.length-4)).join('\n');
    const tail = !view.numbered && /(?:\btruncated\b|full output|spill|^\[exit code:|^\[timed out|^\[stderr\])/im.test(lastLines)
      ? '\n[Result tail]\n' + lastLines.slice(-520) : '';
    const title = '[handle=' + handle + ' store=' + store + ' lines=' + lines.length + ' bytes=' + utf8Bytes(text) + ']';
    const range = 'Stored lines ' + (start+1) + '–' + last + (partial ? ' (partial)' : '') + '.';
    delivery.stage(() => {
      if (digest && !partial) {
        this.#cursors.delete(digest);
        this.#cursors.set(digest, { handle, next:end-first });
        if (this.#cursors.size > 24) this.#cursors.delete(this.#cursors.keys().next().value!);
      }
      delivery.note({ first:start+1, last, total:lines.length, continued });
    });
    return [title, note + range, preview + tail, more].filter(Boolean).join('\n');
  }
}
