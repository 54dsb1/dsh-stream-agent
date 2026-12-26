// Read-only access to the DSH session ledger. Callers must never execute commands
// from it, or include task text, tool arguments or model content in reports.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

function rows(bytes) {
  return bytes.toString('utf8').replace(/^\uFEFF/,'').trim().split(/\r?\n/).map(line=>JSON.parse(line));
}

export function* sessions(root) {
  for (const {rid} of rows(readFileSync(join(root,'results_stream_r0.jsonl')))) {
    assert.match(rid,/^[a-f\d]+$/i);
    const dir = join(root,'_logs',rid,'session');
    const files = readdirSync(dir,{recursive:true}).filter(f=>f.endsWith('session.v4.jsonl.zstd'));
    assert.equal(files.length,1);
    yield rows(zstdDecompressSync(readFileSync(join(dir,files[0]))));
  }
}
