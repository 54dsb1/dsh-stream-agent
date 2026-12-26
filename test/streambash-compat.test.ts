// Native-only fixtures exercise the Windows binary, independent of the Git installation.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decodeUtf16TextFile } from '../src/entry/tool-results.ts';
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

test('streambash · extglob handles nullable groups and command line options without fallback', { skip }, t => {
  const { write, launch, check } = fixture(t);
  write('a.txt', '');
  write('b.md', '');
  const r = launch(['--no-fallback', '-O', 'extglob', '-c', 'echo !(*.md)']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'a.txt\n');
  check("shopt -s extglob; echo @(a|b)", '', 2);
  check("shopt -s extglob\nx=aaaaab; echo \"${x##*(|aa|a)}\"", 'b\n');
  check('x=' + 'a'.repeat(8000) + '; [[ $x == *(|a|aa)b ]] || echo ok', 'ok\n');
});

test('streambash · nameref writes through functions, array elements and unsets', { skip }, t => {
  const { check } = fixture(t);
  check("setval() { local -n dst=$1; printf -v dst '%s' \"$2\"; }\n" +
    "a=(one two); setval 'a[1]' 'new value'; declare -n r=a; echo \"${r[*]}\"; unset -n r; echo \"${a[1]}\"",
    'one new value\nnew value\n');
  check('declare -n a=b; declare -n b=a; echo "${a-cycle}"', 'cycle\n');
});

test('streambash · tee streams binary data to multiple output substitutions, including persistent exec', { skip }, t => {
  const { file, check } = fixture(t);
  const bytes = Buffer.alloc(512 * 1024 + 19);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i & 255;
  writeFileSync(file('src'), bytes);
  check('tee >(cat > a) >(cat > b) < src > c', '');
  check('exec {log}> >(cat > d); exec 4>&"$log"; exec {log}>&-; cat src >&4; exec 4>&-', '');
  check('exec > >(cat > e); cat src', '');
  for (const path of ['a', 'b', 'c', 'd', 'e']) assert.deepEqual(readFileSync(file(path)), bytes, path);
});

// On Git for Windows, reopening /proc/<pid>/fd from external tee can
// hang or return ENOENT. Check these contracts with fixed expectations.
test('streambash · output consumers keep their original streams and independent status', { skip }, t => {
  const { check, read } = fixture(t);
  check("tee >(tr a-z A-Z > upper) >copy <<< 'hello'; wait; cat upper copy", 'HELLO\nhello\n');
  check('tee >(tr a-z A-Z > upper) >(wc -c > count) copy >main <<< abc; wait; cat upper count copy main',
    'ABC\n4\nabc\nabc\n');
  check('echo one >copy; tee -a copy >(cat >out) > /dev/null <<< two; wait; cat copy out', 'one\ntwo\ntwo\n');
  check('{ echo out; echo err >&2; } 2> >(tr a-z A-Z >errors); wait; cat errors', 'out\nERR\n');
  check('tee >(cat >/dev/null; exit 7) > /dev/null <<< hi; echo $?; wait "$!"; echo $?', '0\n7\n');
  check('tee >(tr a-z A-Z) > /dev/null <<< hello; wait', 'HELLO\n');
  check("printf 'abc\\n' | tee >(tr a-z A-Z) > /dev/null; wait", 'ABC\n');
  check('tee >(cat > empty) > main < /dev/null; wait; wc -c < empty', '0\n');
  assert.equal(read('main'), '');
  check("cp <(printf 'a\\0b') >(cat > out); cat out", 'a\0b');
});

test('streambash · unsupported descriptors stop before the first side effect', { skip }, t => {
  const { file, run } = fixture(t);
  assert.equal(run('echo bad > marker; : 16>other').status, 2);
  assert.equal(existsSync(file('marker')), false);
});

test('streambash · Git fallback preserves positional parameters and evaluates substitutions once', { skip }, t => {
  const { launch, read } = fixture(t);
  const bash = launch(['--print-bash']).stdout.trim();
  if (!bash || !existsSync(bash)) return t.skip('Git Bash unavailable');
  const env = { STREAMBASH_BASH: bash };
  const script = ': 16>/dev/null; declare -n ref=value; ref="$1"; printf "%s:%s\\n" "$0" "$value"';
  const fallback = launch(['-c', script, 'sample', 'two words'], env);
  assert.match(fallback.stderr, /delegating to Git Bash/);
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
  write('assoc.sh', 'echo bad > marker; : 16>other\n');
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

test('streambash · logical lines before a syntax error run exactly once', {skip}, t => {
  const {run,read,file} = fixture(t);
  const r = run('echo ok >> prior\necho bad > partial; echo "unterminated');
  assert.equal(r.status,2);
  assert.equal(read('prior'),'ok\n');
  assert.equal(existsSync(file('partial')),false);
});

test('streambash · long script lists and large byte streams', {skip}, t => {
  const {check,write,launch,file} = fixture(t);
  write('large.sh', ':\n'.repeat(20000) + 'echo done\n');
  const r = launch(['--no-fallback','large.sh']);
  assert.equal(r.stdout,'done\n',r.stderr);
  const content = Buffer.alloc(140003);
  for (let i=0;i<content.length;i++) content[i]=i%256;
  writeFileSync(file('raw'),content);
  check('base64 -w0 raw',content.toString('base64'));
  check('base64 raw | base64 -d > copy','');
  assert.deepEqual(readFileSync(file('copy')),content);
});

test('UTF-16 fallback respects one-based line ranges and rejects damaged binary data', t => {
  const { file } = fixture(t);
  const target = file('note');
  const bytes = Buffer.from('\ufefffirst\nsecond\nthird\n', 'utf16le');
  for (const data of [bytes, Buffer.from(bytes).swap16()]) {
    writeFileSync(target, data);
    assert.equal(decodeUtf16TextFile(target, '2', '1')?.text, 'second');
    assert.equal(decodeUtf16TextFile(target, undefined, '2')?.text, 'first\nsecond');
    assert.equal(decodeUtf16TextFile(target, '4'), null);
    assert.equal(decodeUtf16TextFile(target, '0', '1'), null);
  }
  for (const data of [bytes.subarray(0,bytes.length-1),Buffer.from('fffe000041000000','hex'),Buffer.from('fffe00d8','hex')]) {
    writeFileSync(target, data);
    assert.equal(decodeUtf16TextFile(target), null);
  }
});

test('streambash · CLI and background host preserve quoted Unicode arguments and exit codes', {skip}, async t => {
  const {cwd} = fixture(t);
  const host = join(binaryPath, '..', 'streambash-host.exe');
  const args = ['空 格', '', 'xy"z', 'C:\\path with spaces\\', '*.txt'];
  for (const exe of [binaryPath, host]) {
    const child = spawnSync(exe, ['--no-fallback', '-c', 'printf "<%s>\\n" "$@"; exit 19', 'zero', ...args],
      {cwd, windowsHide: true, encoding: 'utf8', timeout: max});
    assert.equal(child.status, 19, String(child.error ?? child.stderr));
    assert.equal(child.stdout, args.map(s => '<' + s + '>\n').join(''));
  }
  const opts = {binaryPath: host, cwd, bashPath: '', timeoutMs: max};
  const r = await runBash({...opts, command: '#' + 'x'.repeat(36000) + '\ncmd.exe /d /c echo yes | tr -d "\\r"; echo 好'});
  assert.equal(r.exitCode, 0, r.error ?? r.stderr);
  assert.equal(r.stdout, 'yes\n好\n');
});

test('streambash · process substitution files close after success and failure', {skip}, t => {
  const {cwd,launch,read} = fixture(t);
  for (const cmd of [':', 'false']) {
    const sink = launch(['--no-fallback', '-c',
      'send(){ printf "%s" "$1" > saved; printf "hello" > "$1"; ' + cmd + '; }; send >(cat > copy)'],
      {TMP:cwd,TEMP:cwd});
    assert.equal(sink.status, cmd === ':' ? 0 : 1, sink.stderr);
    assert.equal(read('copy'), 'hello');
    assert.equal(existsSync(read('saved')), false);
    const r = launch(['--no-fallback', '-c',
      'f(){ printf "%s" "$1" > saved; cat "$1"; ' + cmd + '; }; f <(printf "a\\0b")'], {TMP:cwd,TEMP:cwd});
    assert.equal(r.status, cmd === ':' ? 0 : 1, r.stderr);
    assert.equal(r.stdout, 'a\0b');
    const path = read('saved');
    assert.ok(path.startsWith(cwd + '\\'), path);
    assert.equal(existsSync(path), false);
  }
});
