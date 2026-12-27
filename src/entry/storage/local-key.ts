import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

// Lowercase portable names stay readable. The reserved "~" cannot be a
// literal filename key, so unsafe IDs never collide with their escaped forms.
const portable = (id: string) =>
  /^[a-z0-9._-]{1,128}$/i.test(id) && !id.endsWith('.') && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(id);
function hashedName(id: string): string {
  return 'id~' + createHash('sha256').update(id, 'utf16le').digest('hex');
}
export function safeFileName(id: string): string {
  return portable(id) && id === id.toLowerCase() ? id : hashedName(id);
}

/**
 * Older filenames replaced punctuation with '_'. Only reuse a lossy name
 * when that log identifies its owner. A displaced lower-case ID keeps its
 * own hashed log even after the original owner has removed theirs.
 */
export function logKey(dir: string, id: string, ownerOf: (path: string) => string | undefined): string {
  const fallback = hashedName(id);
  if (existsSync(join(dir, fallback + '.jsonl'))) return fallback;
  const name = safeFileName(id);
  const legacy = id.replace(/[^a-zA-Z0-9._-]/g, '_') || 'session';
  if (!portable(legacy)) return name;
  const path = join(dir, legacy + '.jsonl');
  if (!existsSync(path)) return name;
  const owner = ownerOf(path);
  return owner === id ? legacy : owner === undefined ? name : fallback;
}
