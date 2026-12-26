// Native-only fixtures exercise the Windows binary, independent of the Git installation.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildBashEnv, runBash, STREAMBASH_VERSION } from '../src/entry/streambash.ts';

const binaryPath = fileURLToPath(new URL('../bin/streambash.exe', import.meta.url));
const skip = process.platform !== 'win32' || !existsSync(binaryPath);
const max = 60_000;
function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'streambash compat '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = (name: string) => join(cwd, name);
  const write = (name: string, text: string) => writeFileSync(file(name), text);
  const read = (name: string) => readFileSync(file(name), 'utf8');
  function launch(args: string[], extra: NodeJS.ProcessEnv = {}) {
    const r = spawnSync(binaryPath, args, { cwd, windowsHide: true, encoding: 'utf8', timeout: max,
      env: { ...buildBashEnv(process.env, undefined), ...extra } });
    if (r.error) throw r.error;
    return r;
  }
  const run = (command: string) => launch(['--no-fallback', '-c', command]);
  const check = (cmd: string, output: string, status = 0) => {
    const r = run(cmd);
    assert.equal(r.status, status, cmd + '\n' + r.stderr);
    assert.equal(r.stdout, output, cmd + '\n' + r.stderr);
  };
  return { cwd, file, read, write, launch, run, check };
}

test('streambash · CLI version, grouped flags, positional parameters and pipefail guards', { skip }, t => {
  const { launch, check } = fixture(t);
  assert.equal(launch(['--version']).stdout.trim(), 'streambash ' + STREAMBASH_VERSION);
  assert.equal(launch(['--no-fallback', '-euc', 'echo "$0:$1"', 'name', 'two words']).stdout, 'name:two words\n');
  check('set -euo pipefail; false | true; echo bad', '', 1);
  check('set -euo pipefail; false | true || echo guarded; echo ok', 'guarded\nok\n');
});

test('streambash · context merges groups, grep -m restores the input cursor', { skip }, t => {
  const { write, check } = fixture(t);
  write('lines', 'one\nhit\ntwo\nHIT\nthree\nfour\nfive\nsix\nhit');
  check('grep -ni -C1 hit lines', '1-one\n2:hit\n3-two\n4:HIT\n5-three\n--\n8-six\n9:hit\n');
  check('{ grep -m1 -A1 hit; read -r line; echo "$line"; } < lines', 'hit\ntwo\ntwo\n');
});

test('streambash · find handles spaces and NUL-delimited xargs input', { skip }, t => {
  const { file, write, check } = fixture(t);
  mkdirSync(file('data'));
  write('data/a b.txt', 'hello');
  check("find data -type f -printf '%P:%d:%s:%y\\n'", 'a b.txt:1:5:f\n');
  check("find data -name '*.txt' -print0 | xargs -0 printf '[%s]\\n'", '[data/a b.txt]\n');
});

test('streambash · sed inserts before an unterminated file and rejects invalid edits', { skip }, t => {
  const { write, read, check, run } = fixture(t);
  write('code', 'print(1)');
  check("sed -i '1i import time' code", '');
  assert.equal(read('code'), 'import time\nprint(1)');
  assert.notEqual(run("sed -i 's/a/b' code").status, 0);
  assert.equal(read('code'), 'import time\nprint(1)');
});

test('streambash · xargs streams beyond 4096 words and keeps prior batch failures', { skip }, t => {
  const { write, run, check } = fixture(t);
  write('words', 'x '.repeat(5100));
  const result = run('xargs -n1000 echo < words | wc -w');
  assert.equal(result.stdout.trim(), '5100', result.stderr);
  write('last', 'last\n');
  check("printf 'missing\\nlast\\n' | xargs -n1 cat", 'last\n', 123);
  check("printf 'a b\\nc\\n' | xargs -I{} echo '<{}:{}>'", '<a b:a b>\n<c:c>\n');
});

test('streambash · arrays preserve empty fields, quoted joins and unread records', { skip }, t => {
  const { write, check } = fixture(t);
  write('rows', 'line one\n\nthree\n');
  check("IFS=: read -ra a <<< 'x::y:'; printf '[%s]\\n' \"${a[@]}\"", '[x]\n[]\n[y]\n');
  check('{ mapfile -tn 2 a; read -r next; IFS=:; echo "${a[*]}:$next"; } < rows', 'line one::three\n');
  check('mapfile -t a < rows; printf "[%s]" "${a[@]}"', '[line one][][three]');
});

test('streambash · globstar, nullglob, noclobber and clobber override', { skip }, t => {
  const { write, read, file, run, check } = fixture(t);
  mkdirSync(file('dir/sub'), { recursive: true });
  write('dir/sub/文档.txt', 'a');
  write('a.txt', 'b');
  check('shopt -s globstar nullglob; printf "%s\\n" **/*.txt *.missing', 'a.txt\ndir/sub/文档.txt\n');
  assert.notEqual(run('set -C; echo bad > a.txt').status, 0);
  assert.equal(read('a.txt'), 'b');
  check('set -C; echo good >| a.txt', '');
  assert.equal(read('a.txt'), 'good\n');
});

test('streambash · getopts handles clustered flags and printf -v assigns to the caller', { skip }, t => {
  const { check } = fixture(t);
  check("set -- -abv; while getopts 'ab:' k; do echo \"$k:${OPTARG-}\"; done", 'a:\nb:v\n');
  check("printf -v x '%q' 'a b'; echo \"$x\"", 'a\\ b\n');
});

test('streambash · unsupported declarations stop before the first side effect', { skip }, t => {
  const { file, run } = fixture(t);
  assert.equal(run('echo bad > marker; declare -A map').status, 2);
  assert.equal(existsSync(file('marker')), false);
});

test('streambash · Git fallback preserves positional parameters and evaluates substitutions once', { skip }, t => {
  const { launch, read } = fixture(t);
  const bash = launch(['--print-bash']).stdout.trim();
  if (!bash || !existsSync(bash)) return t.skip('Git Bash unavailable');
  const env = { STREAMBASH_BASH: bash };
  const script = 'declare -A data; data[key]="$1"; printf "%s:%s\\n" "$0" "${data[key]}"';
  const fallback = launch(['-c', script, 'sample', 'two words'], env);
  assert.equal(fallback.stdout, 'sample:two words\n', fallback.stderr);
  const missing = launch(['-c', '__sb_missing_123 "$(echo one >>hits; echo x)"'], env);
  assert.equal(missing.status, 127, missing.stderr);
  assert.equal(read('hits'), 'one\n');
});

test('streambash · long UTF-8 scripts bypass Windows argv limits, NUL is rejected', { skip }, async t => {
  const { cwd } = fixture(t);
  const options = { binaryPath, cwd, bashPath: '', timeoutMs: max, maxOutputBytes: 1024 };
  const r = await runBash({ ...options, command: '#' + 'x'.repeat(48_000) + '\necho "长脚本"' });
  assert.equal(r.exitCode, 0, r.error ?? r.stderr);
  assert.equal(r.stdout, '长脚本\n');
  assert.equal((await runBash({ ...options, command: 'echo bad\0' })).exitCode, 2);
});

test('streambash · Windows mixed-case PATH and startup variables are normalized once', { skip }, () => {
  const env = buildBashEnv({ Path: 'C:\\local', Bash_Env: 'bad', __sb_state: 'bad', dsh_private: 'bad',
    'BASH_FUNC_test%%': 'bad' }, 'C:\\Git');
  assert.equal(env.PATH, 'C:\\Git\\usr\\bin;C:\\Git\\mingw64\\bin;C:\\Git\\cmd;C:\\local');
  assert.equal(env.Path, undefined);
  assert.ok(!Object.values(env).includes('bad'));
});

test('streambash · explicit shell files inherit stdin and arguments, not parent locals', { skip }, t => {
  const { write, check, file } = fixture(t);
  write('my tool.sh', '#!/usr/bin/env bash\nread -r line\necho "$0:$1:$line:${local_only-unset}"\n');
  write('plain', '#!/bin/sh -e\nfalse\necho bad\n');
  write('nohead.sh', 'echo "$1"\n');
  write('stdin', 'pipe words\n');
  check("local_only=here; './my tool.sh' 'two words' < stdin", './my tool.sh:two words:pipe words:unset\n');
  check('./plain', '', 1);
  check('./nohead.sh ok | cat', 'ok\n');
  write('assoc.sh', 'echo bad > marker; declare -A map\n');
  check('./assoc.sh', '', 2);
  assert.equal(existsSync(file('marker')), false);
});

test('streambash · find -exec groups paths, preserves predicates and validates before mutation', { skip }, t => {
  const { write, read, check, run } = fixture(t);
  write('one file', 'first');
  write('two', 'second');
  check("find 'one file' two -exec echo {} +", 'one file two\n');
  check("find 'one file' -exec echo 'before-{}-{}' \\;", 'before-one file-one file\n');
  check("find two -exec false {} \\; -o -print", 'two\n');
  check("find two -exec false {} +", '', 1);
  check("find two -name missing -exec echo {} +", '');
  assert.notEqual(run("find two -delete -exec echo {} {} +").status, 0);
  assert.equal(read('two'), 'second');
});
