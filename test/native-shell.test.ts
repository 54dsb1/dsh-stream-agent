// test/native-shell.test.ts —— 原生 streambash 语义回归（Windows）
//
// 覆盖：引号/展开/字段切分/通配/管道/重定向/复合命令/函数/内建工具/退出码/超时。
// 运行：node --test test/native-shell.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const exe = join(pkgRoot, 'bin', 'streambash.exe');
const win = process.platform === 'win32';
const skip = win && existsSync(exe) ? false : 'native streambash.exe 未构建';

function run(command: string, opts: { cwd?: string; timeoutMs?: number; args?: string[] } = {}) {
  const args = ['-c', command, ...(opts.args ?? [])];
  const r = spawnSync(exe, args, {
    encoding: 'utf8',
    cwd: opts.cwd ?? pkgRoot,
    timeout: opts.timeoutMs ?? 60_000,
    windowsHide: true,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

test('quoting and escapes', { skip }, () => {
  assert.equal(run('echo "a  b"').stdout, 'a  b\n');
  assert.equal(run("echo '$HOME'").stdout, '$HOME\n');
  assert.equal(run('echo a\\ b').stdout, 'a b\n');
  assert.equal(run('echo "x\\ty" | wc -c').stdout.trim(), '5');
  assert.equal(run('echo "" | wc -c').stdout.trim(), '1');
  // 双引号内 \\ 只转义 $ ` " \\：转义后按字面量输出
  assert.equal(run('X=1; echo "\\$X"').stdout, '$X\n');
  assert.equal(run('echo "a\\"b"').stdout, 'a"b\n');
  assert.equal(run('echo "a\\\\b"').stdout, 'a\\b\n');
  assert.equal(run('echo "a\\`b"').stdout, 'a`b\n');
});

test('parameter expansion', { skip }, () => {
  assert.equal(run('X=hello; echo "$X"').stdout, 'hello\n');
  assert.equal(run('unset X; echo "[${X:-def}]"').stdout, '[def]\n');
  assert.equal(run('X=; echo "[${X:-def}]"').stdout, '[def]\n');
  assert.equal(run('X=; echo "[${X-def}]"').stdout, '[]\n');
  assert.equal(run('X=abc; echo "${#X}"').stdout, '3\n');
  assert.equal(run('X=abcdef; echo "${X:1:3}"').stdout, 'bcd\n');
  assert.equal(run('X=a/b/c; echo "${X#*/} ${X##*/} ${X%/*} ${X%%/*}"').stdout, 'b/c c a/b a\n');
  assert.equal(run('X=abcabc; echo "${X/bc/X} ${X//bc/X}"').stdout, 'aXabc aXaX\n');
  assert.equal(run('X=abc; echo "${X^^} ${X^}"').stdout, 'ABC Abc\n');
  assert.equal(run('set -- a "b c" d; echo "$#:$*"; for x in "$@"; do echo "[$x]"; done').stdout,
    '3:a b c d\n[a]\n[b c]\n[d]\n');
  assert.equal(run('X=5; echo $((X*2+1))').stdout, '11\n');
});

test('command substitution and arithmetic', { skip }, () => {
  assert.equal(run('echo $(echo inner)').stdout, 'inner\n');
  assert.equal(run('echo `echo old`').stdout, 'old\n');
  assert.equal(run('echo $((1+2*3)) $((2**4)) $((7%3))').stdout, '7 16 1\n');
  assert.equal(run('x=$((3>2)); echo $x').stdout, '1\n');
  assert.equal(run('echo $(echo a; echo b)').stdout, 'a b\n');
});

test('field splitting and globbing', { skip }, () => {
  assert.equal(run('X="a b"; for y in $X; do echo "$y"; done').stdout, 'a\nb\n');
  assert.equal(run('X="a b"; for y in "$X"; do echo "$y"; done').stdout, 'a b\n');
  const names = readdirSync(join(pkgRoot, 'src', 'native')).sort();
  const sources = names.filter(name => name.endsWith('.c'));
  const headers = names.filter(name => name.endsWith('.h')).map(name => 'src/native/' + name);
  assert.ok(sources.length && headers.length);
  assert.equal(run('ls src/native/*.c | wc -l').stdout.trim(), String(sources.length));
  assert.equal(run('echo src/native/*.h').stdout.trim(), headers.join(' '));
  assert.equal(run("echo 'src/native/*.c'").stdout.trim(), 'src/native/*.c');
});

test('pipelines', { skip }, () => {
  assert.equal(run('printf "a\\nb\\nc\\n" | grep b').stdout, 'b\n');
  assert.equal(run('printf "x\\ny\\nz\\n" | head -2 | tail -1').stdout, 'y\n');
  assert.equal(run('echo hi | cat | tr a-z A-Z').stdout, 'HI\n');
  assert.equal(run('echo hi | grep nope').status, 1);
  // 复合命令/函数作为管道段：走 --sub 子 shell，源码与定义都要完整传过去
  assert.equal(run('(echo hi) | wc -l').stdout.trim(), '1');
  assert.equal(run('f() { echo fn; }; f | wc -l').stdout.trim(), '1');
  assert.equal(run('echo hi | (cat)').stdout, 'hi\n');
});

test('redirections', { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-redir-'));
  try {
    assert.equal(run('echo one > a.txt; echo two >> a.txt; cat a.txt', { cwd: dir }).stdout, 'one\ntwo\n');
    assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'one\ntwo\n');
    assert.equal(run('cat < a.txt', { cwd: dir }).stdout, 'one\ntwo\n');
    assert.equal(run('ls nope 2> err.txt; wc -l < err.txt', { cwd: dir }).stdout.trim(), '1');
    const both = run('ls nope > out.txt 2>&1; wc -l < out.txt', { cwd: dir });
    assert.equal(both.status, 0);
    assert.equal(both.stdout.trim(), '1');
    // 外部进程 + 2>&1：out/err 指向同一句柄，句柄列表必须去重，否则 CreateProcess 报 87
    assert.equal(run('cmd /c echo ext > ext.txt 2>&1; cat ext.txt', { cwd: dir }).stdout.trim(), 'ext');
    // heredoc 正文不在源码切片里：管道子 shell 重建源码时必须补回
    assert.equal(run('cat <<EOF | wc -l\na\nb\nEOF', { cwd: dir }).stdout.trim(), '2');
    // `a & b` 合法；wait 等最近的后台任务
    assert.equal(run('echo bg > bg.txt & wait; cat bg.txt', { cwd: dir }).stdout, 'bg\n');
    assert.equal(run('cat <<EOF\nhello\nEOF', { cwd: dir }).stdout, 'hello\n');
    assert.equal(run("X=world; cat <<'EOF'\nhello $X\nEOF", { cwd: dir }).stdout, 'hello $X\n');
    assert.equal(run('cat <<< here', { cwd: dir }).stdout, 'here\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lists and compound commands', { skip }, () => {
  assert.equal(run('true && echo yes || echo no').stdout, 'yes\n');
  assert.equal(run('false && echo yes || echo no').stdout, 'no\n');
  assert.equal(run('if [ 3 -gt 2 ]; then echo big; else echo small; fi').stdout, 'big\n');
  assert.equal(run('i=0; while [ $i -lt 3 ]; do i=$((i+1)); echo $i; done').stdout, '1\n2\n3\n');
  assert.equal(run('for x in a b; do echo $x; done').stdout, 'a\nb\n');
  assert.equal(run('case foo.txt in *.c) echo c;; *.txt) echo txt;; esac').stdout, 'txt\n');
  assert.equal(run('for x in 1 2 3; do [ $x = 2 ] && continue; echo $x; done').stdout, '1\n3\n');
  assert.equal(run('for x in 1 2 3; do [ $x = 2 ] && break; echo $x; done').stdout, '1\n');
});

test('functions, locals and return', { skip }, () => {
  assert.equal(run('f() { echo "f:$1"; }; f hi').stdout, 'f:hi\n');
  assert.equal(run('f() { local x=inner; echo $x; }; x=outer; f; echo $x').stdout, 'inner\nouter\n');
  assert.equal(run('f() { return 7; }; f; echo $?').stdout, '7\n');
  assert.equal(run('fact() { [ $1 -le 1 ] && echo 1 || echo $(( $1 * $(fact $(( $1 - 1 ))) )); }; fact 5').stdout, '120\n');
});

test('test/[ operators', { skip }, () => {
  const ok = run('[ -d src ] && [ -f package.json ] && [ -n abc ] && [ -z "" ] && echo ok');
  assert.equal(ok.stdout, 'ok\n');
  assert.equal(run('[ 3 -eq 3 ] && [ 2 -lt 3 ] && [ 3 -ge 3 ] && echo n').stdout, 'n\n');
  assert.equal(run('[ "a" = a ] && [ "a" != b ] && echo s').stdout, 's\n');
});

test('builtins', { skip }, () => {
  assert.equal(run('pwd | wc -l').stdout.trim(), '1');
  assert.equal(run('X=1; export X; env | grep "^X=1"').stdout, 'X=1\n');
  assert.equal(run('X=1; unset X; echo "[${X-none}]"').stdout, '[none]\n');
  assert.equal(run('echo hi | { read x; echo "got:$x"; }').stdout, 'got:hi\n');
  assert.equal(run('set -- a b c; shift; echo $#:$1').stdout, '2:b\n');
  assert.equal(run('eval "echo evaled"').stdout, 'evaled\n');
  assert.equal(run('echo "echo sourced" > s.sh; source s.sh; rm s.sh').stdout, 'sourced\n');
  assert.equal(run('(exit 3); echo $?').stdout, '3\n');
  assert.equal(run('echo $(exit 4); echo $?').stdout, '\n0\n');
});

test('core utilities', { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-util-'));
  try {
    writeFileSync(join(dir, 'a.txt'), 'banana\napple\ncherry\napple\n');
    assert.equal(run('wc -l < a.txt', { cwd: dir }).stdout.trim(), '4');
    assert.equal(run('sort a.txt', { cwd: dir }).stdout, 'apple\napple\nbanana\ncherry\n');
    assert.equal(run('sort a.txt | uniq -c | wc -l', { cwd: dir }).stdout.trim(), '3');
    assert.equal(run('cut -d " " -f 1 a.txt', { cwd: dir }).stdout, 'banana\napple\ncherry\napple\n');
    assert.equal(run('sed "s/apple/APPLE/" a.txt | grep -c APPLE', { cwd: dir }).stdout.trim(), '2');
    assert.equal(run('printf "a\\nb\\nc\\n" | sed -n "1,2p"').stdout, 'a\nb\n');
    assert.equal(run("printf 'a\\nb\\nc\\n' | sed -n '$p'").stdout, 'c\n');
    assert.equal(run('printf "a\\nb\\nc\\n" | sed "1,2d"').stdout, 'c\n');
    assert.equal(run('grep -n cherry a.txt', { cwd: dir }).stdout, '3:cherry\n');
    assert.equal(run('grep -v apple a.txt', { cwd: dir }).stdout, 'banana\ncherry\n');
    assert.equal(run('mkdir -p d1/d2 && echo ok', { cwd: dir }).stdout, 'ok\n');
    assert.equal(run('cp a.txt d1/b.txt && cat d1/b.txt | wc -l', { cwd: dir }).stdout.trim(), '4');
    assert.equal(run('mv d1/b.txt d1/c.txt && test -f d1/c.txt && echo moved', { cwd: dir }).stdout, 'moved\n');
    assert.equal(run('touch t.txt && ls t.txt', { cwd: dir }).stdout.trim(), 't.txt');
    assert.equal(run('find . -name "*.txt" -maxdepth 1 | wc -l', { cwd: dir }).stdout.trim(), '2');
    assert.equal(run('echo hi | tee out.txt > /dev/null; cat out.txt', { cwd: dir }).stdout, 'hi\n');
    assert.equal(run('basename /a/b/c.txt .txt; dirname /a/b/c.txt', { cwd: dir }).stdout, 'c\n/a/b\n');
    assert.equal(run('seq 1 3', { cwd: dir }).stdout, '1\n2\n3\n');
    assert.equal(run('echo abc | tr a-c x-z', { cwd: dir }).stdout, 'xyz\n');
    assert.equal(run('rm -rf d1 && test ! -e d1 && echo gone', { cwd: dir }).stdout, 'gone\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('error handling and exit codes', { skip }, () => {
  assert.equal(run('nosuchcommand_xyz').status, 127);
  assert.match(run('nosuchcommand_xyz').stderr, /command not found/);
  assert.equal(run('(exit 5)').status, 5);
  assert.equal(run('exit 9').status, 9);
  assert.equal(run('set -e; false; echo no').status, 1);
  assert.equal(run('set -e; false; echo no').stdout, '');
  const syn = run('if; then');
  assert.equal(syn.status, 2);
});

test('pipeline preserves stage status and closes pipes when output redirection fails', { skip }, () => {
  const cwd = mkdtempSync(join(tmpdir(), 'streambash-pipeline-'));
  try {
    const missing = 'node --version > absent-folder/out.txt';
    assert.equal(run(`printf data | ${missing}`, { cwd }).status, 1);
    assert.equal(run(`${missing} | wc -l`, { cwd }).status, 0);
    assert.equal(run(`set -o pipefail; ${missing} | wc -l`, { cwd }).status, 1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('Windows batch files receive quoted arguments through cmd.exe', { skip }, () => {
  const cwd = mkdtempSync(join(tmpdir(), 'streambash-batch-'));
  try {
    writeFileSync(join(cwd, 'args demo.cmd'), '@echo off\r\necho %1\r\n', 'utf8');
    const result = run('"./args demo.cmd" "two words"', { cwd, args: ['--no-fallback'] });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '"two words"');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('command substitution preserves the last bytes of short-lived child processes', { skip }, () => {
  const result = run('for i in 1 2 3 4 5 6 7 8; do v=$(printf "value-%s-tail" "$i"); echo "$v"; done',
    { args: ['--no-fallback', '--timeout-ms', '15000'] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, Array.from({ length: 8 }, (_, index) => `value-${index + 1}-tail\n`).join(''));
});

test('timeout kills the process tree', { skip }, () => {
  const started = Date.now();
  const r = run('sleep 5', { args: ['--timeout-ms', '300'] });
  const elapsed = Date.now() - started;
  assert.equal(r.status, 124);
  assert.ok(elapsed < 4000, `timeout took ${elapsed}ms`);
});

test('subshell isolation', { skip }, () => {
  assert.equal(run('(X=inner); echo "[${X-none}]"').stdout, '[none]\n');
  const dirs = run('pwd; (cd src && pwd); pwd', { cwd: pkgRoot, args: ['--no-fallback'] });
  assert.equal(dirs.status, 0, dirs.stderr);
  const root = pkgRoot.replaceAll('\\', '/');
  assert.deepEqual(dirs.stdout.trimEnd().split('\n'), [root, root + '/src', root]);
  assert.equal(run('echo before; (echo sub); echo after').stdout, 'before\nsub\nafter\n');
});

test('unsupported syntax falls back to Git Bash when available', { skip }, () => {
  const r = run('echo {a,b}', { args: ['--no-fallback'] });
  // 没有 Git Bash 时必须明确报错；有 Git Bash 时 --no-fallback 也要报错（不静默）。
  if (r.status === 0) {
    assert.equal(r.stdout.trim(), 'a b');
  } else {
    assert.equal(r.status, 2);
    assert.match(r.stderr, /unsupported|brace/);
  }
});

// ---------------------------------------------------------------------------
// 对抗性审计回归（2026-12-13）：高级语法、coreutils 与并发竞态
// ---------------------------------------------------------------------------

const noFallback = { args: ['--no-fallback'] };

test('brace expansion', { skip }, () => {
  assert.equal(run('echo {a,b}', noFallback).stdout, 'a b\n');
  assert.equal(run('echo {1..3}', noFallback).stdout, '1 2 3\n');
  assert.equal(run('echo {a..c}', noFallback).stdout, 'a b c\n');
  assert.equal(run('echo x{1..2}y', noFallback).stdout, 'x1y x2y\n');
  assert.equal(run('echo {01..03}', noFallback).stdout, '01 02 03\n');
  assert.equal(run('echo "{a,b}"', noFallback).stdout, '{a,b}\n');
  assert.equal(run('echo {a,b{c,d}}', noFallback).stdout, 'a bc bd\n');
  assert.equal(run('for x in {1..3}; do echo $x; done', noFallback).stdout, '1\n2\n3\n');
});

test('C-style for and arithmetic command', { skip }, () => {
  assert.equal(run('for ((i=0;i<3;i++)); do echo $i; done', noFallback).stdout, '0\n1\n2\n');
  assert.equal(run('((1+1)); echo $?', noFallback).stdout, '0\n');
  assert.equal(run('((0)); echo $?', noFallback).stdout, '1\n');
  assert.equal(run('i=0; ((i++)); echo $i', noFallback).stdout, '1\n');
});

test('[[ ]] conditional', { skip }, () => {
  assert.equal(run('[[ 1 = 1 ]] && echo y', noFallback).stdout, 'y\n');
  assert.equal(run('[[ foo == f* ]] && echo y', noFallback).stdout, 'y\n');
  assert.equal(run('[[ abc != a* ]] || echo n', noFallback).stdout, 'n\n');
  assert.equal(run('[[ abc =~ ^a.c$ ]] && echo re', noFallback).stdout, 're\n');
  assert.equal(run('[[ 3 -gt 2 && -n x ]] && echo num', noFallback).stdout, 'num\n');
  assert.equal(run('[[ -f package.json ]] && echo file', noFallback).stdout, 'file\n');
  assert.equal(run('[[ a < b ]] && echo lt', noFallback).stdout, 'lt\n');
});

test('indexed arrays', { skip }, () => {
  assert.equal(run('a=(x y); echo ${a[1]}', noFallback).stdout, 'y\n');
  assert.equal(run('a=(x y); echo ${#a[@]} ${a[@]}', noFallback).stdout, '2 x y\n');
  assert.equal(run('a=(x y); a[2]=z; echo ${a[@]}', noFallback).stdout, 'x y z\n');
  assert.equal(run('a=(x y); for v in "${a[@]}"; do echo "[$v]"; done', noFallback).stdout, '[x]\n[y]\n');
  assert.equal(run('b=(); echo n=${#b[@]}', noFallback).stdout, 'n=0\n');
  assert.equal(run('a=(x); echo ${!a[@]}', noFallback).stdout, '0\n');
});

test('case fall-through and case inside command substitution', { skip }, () => {
  assert.equal(run('case a in a) echo A;& b) echo B;; esac', noFallback).stdout, 'A\nB\n');
  assert.equal(run('case a in a) echo A;;& b) echo B;; esac', noFallback).stdout, 'A\n');
  assert.equal(run('echo $(case x in x) echo yes;; esac)', noFallback).stdout, 'yes\n');
});

test('sed leftmost-longest and empty-match advance', { skip }, () => {
  assert.equal(run('printf "abc\\n" | sed "s/a*/X/g"', noFallback).stdout, 'XbXcX\n');
  assert.equal(run('printf "abc abc\\n" | sed "s/a*/X/g"', noFallback).stdout, 'XbXcX XbXcX\n');
  assert.equal(run('printf "axbxxc\\n" | sed "s/x*/-/g"', noFallback).stdout, '-a-b-c-\n');
});

test('find -not/-path/-o and missing path status', { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-find-'));
  try {
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'a.txt'), 'a');
    writeFileSync(join(dir, 'b.log'), 'b');
    writeFileSync(join(dir, 'sub', 'c.txt'), 'c');
    assert.equal(
      run('find . -type f -not -name "*.log" | sort', { cwd: dir, ...noFallback }).stdout,
      './a.txt\n./sub/c.txt\n',
    );
    assert.equal(run('find . -path "./sub/*"', { cwd: dir, ...noFallback }).stdout, './sub/c.txt\n');
    assert.equal(
      run('find . -name "*.txt" -o -name "*.log" | sort', { cwd: dir, ...noFallback }).stdout,
      './a.txt\n./b.log\n./sub/c.txt\n',
    );
    assert.equal(run('find . -name "*.txt" -not -path "./sub/*"', { cwd: dir, ...noFallback }).stdout, './a.txt\n');
    const missing = run('find /nope_sb_xyz', noFallback);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /No such file or directory/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('persistent exec redirections and fd > 2', { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-exec-'));
  try {
    const r = run(
      'exec 3>three.txt; echo via3 >&3; exec 3>&-; cat three.txt; exec > out.txt; echo redirected; exec >&2; echo OUTFILE:; cat out.txt',
      { cwd: dir, ...noFallback },
    );
    assert.equal(r.stdout, 'via3\n');
    assert.equal(r.stderr, 'OUTFILE:\nredirected\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('process substitution and time', { skip }, () => {
  assert.equal(run('cat <(echo hi)', noFallback).stdout, 'hi\n');
  const t = run('time echo hi', noFallback);
  assert.equal(t.stdout, 'hi\n');
  assert.match(t.stderr, /^real\t\d+m\d+\.\d{3}s\s*$/);
  assert.equal(run('time false', noFallback).status, 1);
});

test('printf hex/octal escapes feed wc -m correctly', { skip }, () => {
  assert.equal(run('printf "e\\xc3\\xa9\\n" | wc -m', noFallback).stdout.trim(), '3');
  assert.equal(run('printf "a\\tb\\n"', noFallback).stdout, 'a\tb\n');
});

test('pipefail status is stable across repeated runs', { skip }, () => {
  for (let i = 0; i < 8; i++) {
    assert.equal(run('set -o pipefail; false | true; echo st=$?', noFallback).stdout, 'st=1\n');
  }
});

// Native syntax only. Keep redirection fixtures outside the project.
test('|& merges after explicit redirections, including intermediate stages', { skip }, () => {
  const cwd = mkdtempSync(join(tmpdir(), 'sb-pipe-'));
  try {
    const x = run('{ echo out; echo err >&2; } 2>log |& cat |& cat', { ...noFallback, cwd });
    assert.equal(x.status, 0);
    assert.equal(x.stdout, 'out\nerr\n');
    assert.equal(readFileSync(join(cwd, 'log'), 'utf8'), '');
    assert.equal(x.stderr, '');
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('select uses PS3, REPLY, blank, invalid and valid choices', { skip }, () => {
  const x = run('PS3="choose "; select v in a "b c"; do echo "$REPLY:$v"; [[ -n $v ]] && break; done <<< "bad\n\n2"', noFallback);
  assert.equal(x.stdout, 'bad:\n2:b c\n');
  assert.match(x.stderr, /choose /);
  const eof = run('select v in a; do break; done < /dev/null', noFallback);
  assert.equal(eof.status, 1);
  assert.match(eof.stderr, /1\) a/);
  assert.equal(run('f() { select v in a; do return 6; done <<< 1; }; f', noFallback).status, 6);
});

test('named and anonymous coprocess pipes, dynamic descriptors and wait', { skip }, () => {
  const opts = { args: ['--no-fallback','--timeout-ms','4000'] };
  const x = run('coproc X { read v; echo "got:$v"; exit 7; }; echo test >&"${X[1]}"; read -u "${X[0]}" t; echo "$t"; wait "$X_PID"', opts);
  assert.equal(x.stdout, 'got:test\n');
  assert.equal(x.status, 7);
  assert.equal(run('coproc echo ok; cat <&"${COPROC[0]}"; wait', opts).stdout,'ok\n');
  assert.equal(run('n=14; echo bad >&"$n"', opts).status, 1);
});

test('process substitution redirects both ways and preserves pipeline syntax', { skip }, () => {
  const opts = { args: ['--no-fallback','--timeout-ms','4000'] };
  assert.equal(run('cat < <(echo ok) | cat', opts).stdout, 'ok\n');
  assert.equal(run('echo ok > >(cat)', opts).stdout, 'ok\n');
  assert.equal(run('set -o pipefail; [[ x == x ]] | cat', opts).status, 0);
  assert.equal(run('set -o pipefail; (( 1 )) | cat', opts).status, 0);
  assert.equal(run('true && false & wait $!', opts).status, 1);
});

test('wait keeps completed children until the requested PID is collected', { skip }, () => {
  const x = run('exit 7 & a=$!; exit 9 & b=$!; true | cat; wait "$a"; echo $?; wait "$b"; echo $?; wait "$a"', noFallback);
  assert.equal(x.stdout, '7\n9\n');
  assert.equal(x.status, 127);
  assert.equal(run('false & wait', noFallback).status, 0);
});

function isolatedShell(fn: (cmd: (text: string) => ReturnType<typeof run>, dir: string) => void) {
  const cwd = mkdtempSync(join(tmpdir(), 'sb72-'));
  try { fn(text => run(text, { ...noFallback, cwd }), cwd); }
  finally { rmSync(cwd, { recursive: true, force: true }); }
}

test('errexit distinguishes guarded commands, negation, and final failures', { skip }, () => {
  assert.equal(run('set -e; false && echo bad; ! true; if false; then echo bad; fi; echo yes', noFallback).stdout, 'yes\n');
  assert.equal(run('set -e; true && false; echo bad', noFallback).status, 1);
  assert.equal(run('set -e; (false; echo bad); echo bad', noFallback).stdout, '');
  assert.equal(run('set -e; f(){ false; echo ok; }; f || echo bad', noFallback).stdout, 'ok\n');
});

test('arithmetic and [[ ]] skip inactive branches including side effects', { skip }, () => isolatedShell((cmd, dir) => {
  const x = cmd('i=0; echo $((i==0)) $((1 || ++i)) $((0 ? ++i : 3)) $i $((0 && 1/0)) $((1 ? 2 : 1/0))');
  assert.equal(x.stdout, '1 1 3 0 0 2\n');
  assert.equal(cmd('x=4; [[ x -gt 2 || $(echo bad >flag) ]] && echo yes').stdout, 'yes\n');
  assert.equal(existsSync(join(dir,'flag')), false);
}));

test('assignment expansion order, +=, temporary bindings and substitution status', { skip }, () => {
  assert.equal(run('x=old; x=1 x=2 true; y=$x; y+=ok; echo "$x:$y"; x=$(false); echo $?', noFallback).stdout, 'old:oldok\n1\n');
  assert.equal(run('_x=foo y=$_x; echo "${_x}:$y"', noFallback).stdout, 'foo:foo\n');
});

test('UTF-8 lengths and slices count code points including non-BMP characters', { skip }, () => {
  const x = run('v="甲🔬乙z"; i=1; echo "${#v}|${v:i:2}|${v: -2}|${v:1:-1}"', noFallback);
  assert.equal(x.stdout, '4|🔬乙|乙z|🔬乙\n');
});

test('indexed arrays preserve holes, use arithmetic subscripts, and cross pipe stages', { skip }, () => {
  const x = run('s=2; a=(a b c); a[s+2]=w; echo "${a[s]}:${a[$s+2]}:${#a[@]}:${!a[@]}"; echo "${a[4]}" | cat', noFallback);
  assert.equal(x.stdout, 'c:w:4:0 1 2 4\nw\n');
  assert.equal(run('a=(x y); a=("${a[@]}" z); echo "${a[@]}"', noFallback).stdout,'x y z\n');
  assert.equal(run('a[9999999999]=x; echo bad', noFallback).status, 1);
});

test('subshell metadata preserves separator bytes, status, functions and EXIT status', { skip }, () => {
  assert.equal(run('false; (echo $?); f(){ echo yes; }; f | cat', noFallback).stdout, '1\nyes\n');
  assert.equal(run("x=$'a\\x1eb\\x1fc'; echo \"$x\" | wc -c", noFallback).stdout.trim(),'6');
  const x = run("trap 'echo end:$?' EXIT; exit 7", noFallback);
  assert.equal(x.status, 7);
  assert.equal(x.stdout, 'end:7\n');
});

test('PIPESTATUS exposes per-stage codes independently of pipefail', { skip }, () => {
  assert.equal(run('false | true; echo "$?:${PIPESTATUS[@]}"; echo "${PIPESTATUS[@]}"', noFallback).stdout, '0:1 0\n0\n');
  assert.equal(run('set -o pipefail; false | cat; echo "$?:${PIPESTATUS[@]}"', noFallback).stdout, '1:1 0\n');
});

test('read preserves empty IFS, empty fields and partial EOF data', { skip }, () => {
  assert.equal(run('IFS= read -r line <<< "  hi  "; echo "[$line]"', noFallback).stdout,'[  hi  ]\n');
  assert.equal(run('IFS=: read a b c <<< "a::c"; echo "$a/$b/$c"', noFallback).stdout,'a//c\n');
  assert.equal(run('read v < <(printf abc); echo "$?:$v"', noFallback).stdout,'1:abc\n');
  assert.equal(run('read <<< hi; echo "$?:$REPLY"', noFallback).stdout,'0:hi\n');
});

test('duplicated, scoped and closed descriptors have independent lifetimes', { skip }, () => isolatedShell(cmd => {
  assert.equal(cmd('exec 3>o; exec 4>&3; exec 3>&-; echo ok >&4; cat o').stdout,'ok\n');
  assert.equal(cmd('exec 3>o; { echo inner >&3; } 3>p; echo outer >&3; cat p o').stdout,'inner\nouter\n');
  assert.equal(cmd('echo hello >/dev/stdout; echo after').stdout,'hello\nafter\n');
  assert.equal(cmd('echo bad 1>&-; echo good').stdout,'good\n');
}));

test('printf preserves long values and wide integers, rejects excessive specifiers', { skip }, () => {
  const long = 'a'.repeat(6000);
  assert.equal(run("printf '%s' " + long,noFallback).stdout,long);
  assert.equal(run("printf '%d:%08x' 4294967297 12",noFallback).stdout,'4294967297:0000000c');
  assert.equal(run("printf '%b' 'a\\0b'",noFallback).stdout,'a\0b');
  assert.equal(run("printf '%" + '-'.repeat(80) + "s' a",noFallback).status,1);
  assert.equal(run("printf '%999999999s' a",noFallback).status,1);
});

test('builtin-only loops respect the deadline and recursion stops with a diagnostic', { skip }, () => {
  const x = run('while :; do :; done', {args:['--no-fallback','--timeout-ms','60'],timeoutMs:5000});
  assert.equal(x.status,124);
  const rec = run('f(){ f; }; f',noFallback);
  assert.equal(rec.status,1);
  assert.match(rec.stderr,/recursion limit/);
});

test('find -delete is depth-first, never removes unselected children, validates before mutation', { skip }, () => isolatedShell((cmd,dir) => {
  mkdirSync(join(dir,'d'));
  writeFileSync(join(dir,'d','keep.txt'),'keep');
  writeFileSync(join(dir,'d','a.tmp'),'drop');
  assert.equal(cmd('find d -type d -delete').status,1);
  assert.equal(cmd('find d -delete -type invalid').status,2);
  assert.equal(cmd('find d -delete -maxdepth x').status,2);
  assert.equal(readFileSync(join(dir,'d','a.tmp'),'utf8'),'drop');
  assert.equal(cmd('find d -name "*.tmp" -delete').status,0);
  assert.equal(existsSync(join(dir,'d','a.tmp')),false);
  assert.equal(readFileSync(join(dir,'d','keep.txt'),'utf8'),'keep');
  assert.equal(cmd('find d -delete').status,0);
  assert.equal(existsSync(join(dir,'d')),false);
}));

test('rm, cp and mv reject ambiguous operations without data loss', { skip }, () => isolatedShell((cmd,dir) => {
  mkdirSync(join(dir,'d'));
  writeFileSync(join(dir,'a'),'first');
  writeFileSync(join(dir,'b'),'second');
  assert.equal(cmd('rm -i a').status,2);
  assert.equal(cmd('rm -r .').status,1);
  assert.equal(cmd('rm -r ""').status,1);
  assert.equal(cmd('cp -r d d/sub').status,1);
  assert.equal(cmd('cp a ./a').status,1);
  assert.equal(cmd('cp -f missing b').status,1);
  assert.equal(cmd('mv a ./a').status,1);
  assert.equal(cmd('cp a b out').status,2);
  assert.equal(cmd('mv a b out').status,2);
  assert.equal(cmd('cp -n a b && mv -n a b').status,0);
  assert.equal(readFileSync(join(dir,'a'),'utf8'),'first');
  assert.equal(readFileSync(join(dir,'b'),'utf8'),'second');
  assert.equal(existsSync(join(dir,'d','sub')),false);
}));

test('review: head and tail preserve bytes, blank lines, zero and signed counts', {skip}, () => isolatedShell((cmd, dir)=>{
  writeFileSync(join(dir,'a'),'abc\n123');
  writeFileSync(join(dir,'b'),'\na');
  assert.equal(cmd('head -c3 a').stdout,'abc');
  assert.equal(cmd('head -c -1 a').stdout,'abc\n12');
  assert.equal(cmd('head -n -1 a').stdout,'abc\n');
  assert.equal(cmd('head -2 a').stdout,'abc\n123');
  assert.equal(cmd('tail -c +2 a').stdout,'bc\n123');
  assert.equal(cmd('tail -n1 b').stdout,'a');
  assert.equal(cmd('tail -n0 a').stdout,'');
  assert.equal(cmd('tail -c0 a').stdout,'');
  assert.notEqual(cmd('head -nxyz a').status,0);
  assert.notEqual(cmd('tail -c a').status,0);
  assert.equal(cmd('{ head -n1; cat; } <a').stdout,'abc\n123');
  assert.equal(cmd('printf "abc\\n123" | head -n -1').stdout,'abc\n');
  assert.equal(cmd('printf "abc\\n123" | tail -c +2').stdout,'bc\n123');
  assert.equal(cmd('printf "abc\\n123" | tail -n1').stdout,'123');
  assert.equal(cmd('head -q -c1 a b').stdout,'a\n');
}));

test('review: suffix scans cross 64 KiB boundaries and match the pipe path', {skip}, () => isolatedShell((cmd,dir)=>{
  const final='x'.repeat(65537)+'\nend';
  writeFileSync(join(dir,'big'),'discard\n'+final);
  for(const prefix of ['cat big | ', '']) {
    const arg=prefix?'':' big';
    assert.equal(cmd(prefix+'tail -2'+arg).stdout,final);
    assert.equal(cmd(prefix+'head -n -2'+arg).stdout,'discard\n');
    assert.equal(cmd(prefix+'tail -c 4'+arg).stdout,'\nend');
  }
  assert.equal(cmd('wc -c < big').stdout.trim(),String(Buffer.byteLength('discard\n'+final)));
}));

test('review: wc streams UTF-8 and word boundaries, reports totals and propagates errors', {skip}, () => isolatedShell((cmd,dir)=>{
  writeFileSync(join(dir,'a'),'中😀\n');
  writeFileSync(join(dir,'b'),'abc\n123');
  writeFileSync(join(dir,'wide'),'x'.repeat(65535)+'中😀\fsecond\vthird');
  assert.deepEqual(cmd('wc -m a b').stdout.trim().split(/\s+/),['3','a','7','b','10','total']);
  assert.equal(cmd('wc -wm < wide').stdout.trim(),'3 65550');
  assert.equal(cmd('wc -m - < a').stdout.trim(),'3 -');
  assert.equal(cmd('wc -l missing').status,1);
  assert.equal(cmd('set -o pipefail; echo abc | wc -l missing').status,1);
  assert.equal(cmd('tee missing/output <a').status,1);
  assert.equal(cmd('cat -n <b').stdout,'     1\tabc\n     2\t123');
  assert.equal(cmd("printf 'a\\n\\nb\\n' | cat -bE").stdout,'     1\ta$\n$\n     2\tb$\n');
}));

test('recursive grep prunes excluded directories independently of file filters', {skip}, () => isolatedShell((cmd,dir)=>{
  for (const sub of ['src','src/cache-old','.tf-tmp']) {
    mkdirSync(join(dir,sub),{recursive:true});
    writeFileSync(join(dir,sub,'one.txt'),'target\n');
  }
  writeFileSync(join(dir,'src','cache-old.txt'),'target\n');
  const res=cmd("grep -rn target . --exclude-dir=.tf-tmp --exclude-dir 'cache-*/' --include=one.txt");
  assert.equal(res.status,0,res.stderr);
  assert.equal(res.stdout,'./src/one.txt:1:target\n');
  assert.equal(cmd("grep -rh target src --exclude-dir='cache-*'").stdout,'target\ntarget\n');
  assert.equal(cmd('grep -r target ./src/cache-old --exclude-dir=src/cache-old').status,1);
  assert.equal(cmd('grep -r target src --exclude-dir').status,2);
}));

test('review: grep counts, boundaries, anchor offsets and multiple patterns', {skip}, () => isolatedShell((cmd,dir)=>{
  writeFileSync(join(dir,'a'),'abcde abc\nabcde\n');
  writeFileSync(join(dir,'b'),'abc\n123');
  assert.equal(cmd('grep -Fw abc a').stdout,'abcde abc\n');
  assert.equal(cmd('grep -ow abc a').stdout,'abc\n');
  assert.equal(cmd('grep -oiFw ABC a').stdout,'abc\n');
  assert.equal(cmd('grep -Eo "^." b').stdout,'a\n1\n');
  assert.equal(cmd('grep -Eo "a|abc" b').stdout,'abc\n');
  assert.equal(cmd('grep -c abc a b').stdout,'a:2\nb:1\n');
  assert.equal(cmd('grep -hco abc a b').stdout,'2\n1\n');
  assert.equal(cmd('grep -x -e abc -e123 b').stdout,'abc\n123\n');
  assert.equal(cmd('grep -n abc - <b').stdout,'1:abc\n');
  assert.equal(cmd('grep -q abc b none').status,0);
  assert.equal(cmd('grep abc b none').status,2);
  assert.equal(cmd('{ grep -m1 abc; cat; } <b').stdout,'abc\n123');
  assert.equal(cmd("grep -Eo '([[:digit:]]+|a?)*' b").stdout,'a\n123\n');
}));

test('review: regex errors have status 2 and nullable repetitions terminate', {skip}, () => isolatedShell((cmd,dir)=>{
  writeFileSync(join(dir,'a'),'aaa\nbbb\n');
  for(const pattern of ['[','a{3,1}','a{99999999999}','(a','[z-a]','\\']) {
    assert.equal(cmd("grep -E '"+pattern+"' a").status,2,pattern);
  }
  assert.equal(cmd("grep -E '^(a?)*$' a").stdout,'aaa\n');
  assert.equal(cmd("grep -E '^(|a)+$' a").stdout,'aaa\n');
  assert.equal(cmd("p='['; [[ x =~ $p ]]").status,2);
}));

test('review: sed preflight and in-place writes preserve source bytes on errors', {skip}, () => isolatedShell((cmd,dir)=>{
  const file=join(dir,'a');
  writeFileSync(file,'abc\r\nx/y');
  assert.equal(cmd("sed 's/^/Z/g' a").stdout,'Zabc\r\nZx/y');
  assert.equal(cmd("sed '1q' a").stdout,'abc\r\n');
  assert.equal(cmd("sed 's/abc/ok/p' a").stdout,'ok\r\nok\r\nx/y');
  assert.equal(cmd("sed -n '$p' a").stdout,'x/y');
  assert.equal(cmd("sed -e 's#abc#yes#' -e 's/x\\/y/ok/' a").stdout,'yes\r\nok');
  for(const script of ['s/abc/foo','s/[/x/','1d;unknown','/bad','s/abc/\\1/','s/x/y/z']) {
    assert.notEqual(cmd("sed -i '"+script+"' a").status,0,script);
    assert.equal(readFileSync(file,'utf8'),'abc\r\nx/y');
  }
  const changed=cmd("sed -i 's/abc/OK/' a");
  assert.equal(changed.status,0,changed.stderr);
  assert.equal(readFileSync(file,'utf8'),'OK\r\nx/y');
  writeFileSync(file,'ok\0binary');
  assert.notEqual(cmd("sed -i 's/ok/x/' a").status,0);
  assert.equal(readFileSync(file,'utf8'),'ok\0binary');
}));

test('review: array append, holes, negative unset and substitution status', {skip}, () => {
  const result=run('a=(x y); a[1]+=z; a[4]=end; unset "a[-1]"; echo "${a[-1]}"; unset "a[0]"; echo "${!a[@]}:${a[@]}"; a[1]=$(false); echo $?',noFallback);
  assert.equal(result.stdout,'yz\n1:yz\n1\n');
  assert.equal(run('set -e; a[0]=$(false); echo unexpected',noFallback).status,1);
});

test('review: read joins odd trailing backslashes and preserves raw data', {skip}, () => isolatedShell((cmd,dir)=>{
  writeFileSync(join(dir,'r'),'a\\\r\nb\nlast\n');
  assert.equal(cmd('{ read a; read b; echo "$a:$b"; } <r').stdout,'ab:last\n');
  assert.equal(cmd('{ read -r a; read b; echo "$a:$b"; } <r').stdout,'a\\:b\n');
  writeFileSync(join(dir,'r'),'a\\\\\nb\n');
  assert.equal(cmd('{ read a; read b; echo "$a:$b"; } <r').stdout,'a\\:b\n');
}));

test('review: child PATH handles Windows Path spelling, drive roots and mixed separators', {skip}, () => {
  const node=process.execPath.replaceAll('\\','/');
  const slash=node.replace(/^([a-z]):\//i,(_,d)=>'/'+d.toLowerCase()+'/');
  const dir=slash.slice(0,slash.lastIndexOf('/'));
  const runWithPath=(command:string,key:string)=>{
    const res=spawnSync(exe,['-c',command,'--no-fallback'],{
      encoding:'utf8',env:{SystemRoot:process.env.SystemRoot,[key]:'C:/original'},
      windowsHide:true,timeout:10000,
    });
    assert.equal(res.status,0,command+' '+res.stderr);
    return res.stdout.trim();
  };
  for (const key of ['Path','PATH']) {
    assert.equal(runWithPath("export PATH='/c/one:/d/two'; '"+node+"' -p 'process.env.PATH'",key),'C:\\one;D:\\two');
    assert.equal(runWithPath("export PATH='C:/one:/d/two;E:/three'; '"+node+"' -p 'process.env.PATH'",key),'C:\\one;D:\\two;E:\\three');
  }
  assert.equal(runWithPath("export PATH='"+dir+"'; node -p '2+3' | cat",'Path'),'5');
  assert.equal(runWithPath("'"+slash+"' -p '2+2'",'PATH'),'4');
});

test('0.8.1 cut handles lists, empty fields, undelimited rows and multiple files', {skip}, () => isolatedShell((cmd,dir)=>{
  writeFileSync(join(dir,'a'),'one::three:four\nplain\n\n');
  writeFileSync(join(dir,'b'),':b:c:\ntwo:fields');
  assert.equal(cmd('cut -d: -f3-,2-3 a b').stdout,':three:four\nplain\n\nb:c:\nfields\n');
  assert.equal(cmd('cut -sd: -f-2 a b').stdout,'one:\n:b\ntwo:fields\n');
  assert.equal(cmd('cut -d: -f4 a').stdout,'four\nplain\n\n');
  for(const arg of ['0','2-1','1,,2','-','2x']) assert.notEqual(cmd('cut -f'+arg+' a').status,0);
  assert.notEqual(cmd('cut -f1 missing a').status,0);
}));

test('0.8.1 sort compares decimal prefixes exactly, uniq folds adjacent lines', {skip}, () => isolatedShell((cmd,dir)=>{
  writeFileSync(join(dir,'ids'),'9007199254740993\n9007199254740992\n-.02\n-2\n1.20 z\n1.2 a\n.0\n-0\n');
  assert.equal(cmd('sort -nu ids').stdout,'-2\n-.02\n.0\n1.20 z\n9007199254740992\n9007199254740993\n');
  assert.equal(cmd('sort -n ids').stdout,'-2\n-.02\n-0\n.0\n1.2 a\n1.20 z\n9007199254740992\n9007199254740993\n');
  assert.notEqual(cmd('sort ids missing').status,0);
  writeFileSync(join(dir,'plus'),'+2\n1\n+10\n2\n+02\n');
  // Git for Windows sort -n treats a leading '+' as a non-numeric prefix.
  assert.equal(cmd('sort -n plus').stdout,'+02\n+10\n+2\n1\n2\n');
  assert.equal(cmd('sort -nu plus').stdout,'+2\n1\n2\n');
  writeFileSync(join(dir,'words'),'One\none\n\n\nTwo\nONE');
  assert.equal(cmd('uniq -id words').stdout,'One\n\n');
  assert.equal(cmd('uniq -iu words').stdout,'Two\nONE\n');
}));

test('0.8.1 buffered output crosses several chunks without dropping lines', {skip}, () => isolatedShell((cmd,dir)=>{
  const rows='Hello:there:世界\nother:x:y\n'.repeat(8000);
  writeFileSync(join(dir,'events'),rows);
  assert.equal(cmd('grep Hello events').stdout,'Hello:there:世界\n'.repeat(8000));
  assert.equal(cmd('cut -d: -f1,3 events').stdout,'Hello:世界\nother:y\n'.repeat(8000));
  assert.equal(cmd('grep Hello events | cut -d: -f2 | wc -l').stdout,'8000\n');
}));

test('positional slices include $0 exactly once and use bounds relative to $#', { skip }, () => {
  const cmd = 'f(){ echo "$#:$*"; }; f "${@:0}"; f "${@:0:2}"; f "${@: -3}"; f "${@: -4}"; f "${@:0:0}"; f "${@:4}"';
  const result = run(cmd, {args: ['demo','a','b']});
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '3:demo a b\n2:demo a\n3:demo a b\n0:\n0:\n0:\n');
  assert.equal(run('printf "%s\\n" "${@:0}"', {args:['demo']}).stdout, 'demo\n');
});

test('default and alternate words keep nested quoted argument boundaries', { skip }, () => {
  const init = 'set -- "x a" "" z; x=y; f(){ echo "$#"; for s in "$@"; do echo "<$s>"; done; }; ';
  const cmd = 'f ${1+"$@"}; f "${1+"$@"}"; f ${x:+"$@"}; f ${missing:-"$@"}; f pre${1+"$@"}post';
  assert.equal(run(init + cmd).stdout, '3\n<x a>\n<>\n<z>\n'.repeat(4)+'3\n<prex a>\n<>\n<zpost>\n');
});

test('quoted empty lists contribute zero fields but star, empty elements and affixes survive', { skip }, () => {
  const cmd = 'a=(); f(){ echo "$#:$*"; }; f "${a[@]}"; f "${!a[@]}"; f "${a[*]}"; f "${a[@]}x"; ' +
    'f "${a[@]}${a[@]}"; f "${a[@]:1}"; b=("${a[@]}"); echo ${#b[@]}; ' +
    'declare -A m; set -- "${m[@]}"; echo $#; a=("" "b c"); f "${a[@]}"';
  assert.equal(run(cmd).stdout,'0:\n0:\n1:\n1:x\n0:\n0:\n0\n0\n2: b c\n');
});

test('array assignment returns the last substitution status unless a declaration overrides it', { skip }, () => {
  const failed = run('set -e; a=(x $(exit 3) y); echo after');
  assert.equal(failed.status,3);
  assert.equal(failed.stdout,'');
  const cmd = 'a=($(false) $(true)); echo $?; a=($(true) $(exit 4)); echo $?; a=(z); echo $?; declare -a b=($(false)); echo $?';
  assert.equal(run(cmd).stdout,'0\n4\n0\n0\n');
});
