"""Compare native Windows StreamBash directly to Git Bash on isolated fixtures.

python scripts/check-git-bash.py --bash <Git/usr/bin/bash.exe> [--native <exe>]
Compare stdout bytes, exit code, diagnostics presence and file effects. No user
commands, archive input, profiles, or automatic fallback to another interpreter.
"""
import argparse
import concurrent.futures
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

CASES = {
    'options': [
        'set -euo pipefail; false | true; echo bad',
        'set -euo pipefail; false | true || echo guarded; echo ok',
        'set -uo pipefail; false | true; echo "$?:${PIPESTATUS[*]}"',
        'set -o pipefail; set +o pipefail; false | true; echo $?',
        'set -eu; set +u; echo "${missing-default}"',
        'set -eu -- one "two x"; echo "$#:$2"',
        'set -f; echo *.log; set +f; echo *.log',
        'shopt -s nullglob; set -- *.none; echo $#',
        'shopt -s dotglob; printf "%s\\n" *.log',
        'shopt -s nullglob; (set -- *.absent; echo $#); shopt -u nullglob; echo *.absent',
        'shopt -q nullglob; echo $?; shopt -s nullglob; shopt -q nullglob',
        'shopt -s failglob; echo *.missing',
        "printf '%s\\n' data/文*.txt",
        "printf '%s\\n' data/*.txt",
        r"printf '%s\n' data/'[abc]'*.dat",
    ],
    'grep': [
        'grep -ni -C 1 hit lines',
        'grep -nC0 hit lines',
        'grep -n -B 2 -A1 hit lines',
        'grep -nA2 -m1 hit lines',
        'grep -n -v -C1 hit lines',
        'grep -n -C2 -e hit -e ten lines',
        'grep -n -C1 --no-group-separator hit lines',
        'grep -n --group-separator=... --context=1 hit lines',
        'grep -nH --before-context=1 --after-context=2 hit lines',
        'grep -nC1 hit lines lines',
        'grep -nC1 -c hit lines',
        'grep -nC1 -o hit lines',
        'grep -n -1 hit lines',
        'grep -nA1 hit lines | wc -l',
        'grep -n -C10 hit lines',
        'grep -q -C1 none lines',
        'grep -nC1 -m0 hit lines',
        'grep -nC1 -m1 hit < lines',
    ],
    'find': [
        r"find data -type f -name '*.txt' -printf '%p\n' | sort",
        r"find data -type f -printf '%p %s bytes\n' | sort",
        r"find data -maxdepth 0 -printf '%H:%p:%P:%f:%h:%y:%d\n'",
        r"find data -type f -name 'one*' -printf '%H\t%P\t%f\t%h\t%d\t%y\t%s%%\n'",
        r"find data -type f -name 'one*' -print0",
        r"find data -type f -name 'one*' -printf '%P\0%s\0'",
        r"find data -type d -name sub -prune -o -type f -print | sort",
        r"find data -type f -size +2c -print | sort",
        r"find data -type f -empty -print | sort",
        r"find data -type f -name 'one*' -print0 | xargs -0 printf '[%s]\n'",
        r"find data -type f -name 'one*' -printf '%f\cignored'",
        r"find data/ -name 'one*' -printf '%P:%p\n'",
    ],
    'sed': [
        "sed -i '1i import time' edit",
        r"sed '1i\  indented' edit",
        r"sed -e '1a hello' -e '2i before' edit",
        "sed -n '2i inserted' edit",
        "sed '2,3c two' edit",
        "sed '$a last' edit",
        r"sed '2i a\nb' edit",
        "sed -e '1a next' -e '1d' edit",
        "sed -e '1i a' -e '1a b' -e '1q' edit",
        "sed -i -e '1i before' -e 's/first/after/' edit",
        "sed -n '2,3p' edit",
        "sed -n '4p' edit edit",
        "sed -n '$p' edit edit",
        "sed -n '2=' edit",
        "sed '1,2!d' edit",
        "sed -E 's/f.+t/ok/g' edit",
        "sed 's/f.+t/ok/g' edit",
    ],
    'input': [
        r"""IFS=: read -r -a a <<< 'x::y:'; printf '[%s]\n' "${a[@]}" """,
        r"""read -ra a <<< 'a b c'; echo "${#a[@]}:${a[1]}" """,
        r"""IFS=: read a b <<< 'foo:bar:'; printf '[%s][%s]\n' "$a" "$b" """,
        r"""IFS=: read a b <<< 'foo:bar:baz:'; echo "$a|$b" """,
        r"""IFS=: read a b <<< 'foo\:bar:zap'; echo "$a|$b" """,
        r"""IFS= read -r -d '' x < records; echo "$?:$x" """,
        r"""{ read -r -d '' x; read -r -d '' y; echo "$?:$x:$y"; } < records""",
        r"""{ read -r -d : x; read -r y; echo "$?:$x:$y"; } <<< 'a:b c'""",
        r"""mapfile -t a < edit; printf '[%s]\n' "${a[@]}" """,
        r"""readarray a < edit; printf '[%s]\n' "${a[@]}" """,
        r"""mapfile -t -s 1 -n 2 a < lines; echo "${#a[@]}:${a[0]}:${a[1]}" """,
        r"""mapfile -td '' a < records; printf '[%s]\n' "${a[@]}" """,
        r"""mapfile -t a < <(printf 'a\nb\n'); echo "${#a[@]}:${a[1]}" """,
        r"""a=(keep old); mapfile -O 1 -t a < edit; printf '<%s>' "${a[@]}" """,
        r"""{ mapfile -tn 1 a; read -r next; echo "${a[*]}:$next"; } < lines""",
    ],
    'args': [
        r"""printf -v x '%04d' 7; echo "$x" """,
        r"""printf -- '-%s\n' aa bb""",
        r"""s='a b *'; export x=$s; echo "$x" """,
        r"""f(){ local s=$1; echo "$s"; }; f 'foo bar'""",
        r"""f(){ local t=inner; echo "$t"; }; t=outside; f; echo "$t" """,
        r"""printf 'a\0\0b c\0' | xargs -0 printf '[%s]\n'""",
        r"""printf 'a,b b,c,' | xargs -d, printf '[%s]\n'""",
        r"""printf 'a b\nc\n' | xargs -I{} echo '<{}:{}>'""",
        r"""printf 'one two three' | xargs -n2 echo""",
        r"""printf '' | xargs -r echo nope""",
        r"""printf 'a\nb\n' | xargs -n1 false""",
        r"""set -- -a -b 'two words' end; while getopts 'ab:' k; do echo "$k:${OPTARG-}:$OPTIND"; done; shift "$((OPTIND-1))"; echo "$*" """,
        r"""set -- -abv -x -b; while getopts ':ab:' k; do echo "$k:${OPTARG-}:$OPTIND"; done""",
    ],
    'scripts': [
        r"""local_only=here; './my tool.sh' 'two words' < lines""",
        './plain',
        './nohead.sh ok | cat',
        r"""./nohead.sh 'a; echo bad'""",
        'set -C; echo bad > edit',
        'set -C; echo good >| edit',
        r"""{ grep -m1 -A1 hit; read -r line; echo "$line"; } < lines""",
        r"""printf -v x '%q' 'a b'; echo "$x" """,
        "shopt -s globstar nullglob; printf '%s\\n' data/**/*.txt *.unused",
        r"""printf 'missing\nedit\n' | xargs -n1 cat""",
    ],
}


def exercise(args, command, native):
    with tempfile.TemporaryDirectory(prefix='sb-compare-') as name:
        work = Path(name)
        (work/'data/sub').mkdir(parents=True)
        for file, text in {
            'my tool.sh': b'#!/usr/bin/env bash\nread -r line\necho "$0:$1:$line:$local_only"\n',
            'plain': b'#!/bin/sh -e\nfalse\necho bad\n',
            'nohead.sh': b'echo "$1"\n',
            'lines': b'one\nhit\ntwo\nhit\nthree\nfour\nfive\nsix\nseven\nhit\nten\n',
            'edit': b'first\nsecond\nthird',
            'records': b'one two\0three\0tail',
            'data/one file.txt': b'12345', 'data/sub/nested': b'Hi',
            'data/文档.txt': b'42', 'data/[abc] test.dat': b'', 'data/empty': b'',
            '.hidden.log': b'', 'visible.log': b'',
        }.items():
            (work/file).write_bytes(text)
        for script in ('my tool.sh', 'plain', 'nohead.sh'):
            (work/script).chmod(0o755)
        env = dict(os.environ, LC_ALL='C', LANG='C', HOME=name)
        for key in ('BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS', 'GLOBIGNORE', 'CDPATH'):
            env.pop(key, None)
        # No Git, GNU or host-installed shim may mask a missing native tool.
        env['PATH'] = (str(Path(os.environ['SystemRoot'])/'System32') if native else
                       str(args.bash.parent) + os.pathsep + env['PATH'])
        argv = ([args.native, '--no-fallback', '--timeout-ms', '15000'] if native
                else [args.bash, '--noprofile', '--norc'])
        p = subprocess.run([*argv, '-c', command], cwd=name, env=env, stdin=subprocess.DEVNULL,
                           capture_output=True, timeout=30, creationflags=subprocess.CREATE_NO_WINDOW)
        return [p.returncode, p.stdout.hex(), bool(p.stderr), (work/'edit').read_bytes().hex()]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--native', type=Path, default=Path(__file__).resolve().parents[1]/'bin/streambash.exe')
    parser.add_argument('--bash', type=Path)
    parser.add_argument('--json', type=Path)
    parser.add_argument('--group', choices=list(CASES), action='append')
    args = parser.parse_args()
    args.native = args.native.resolve(strict=True)
    if not args.bash:
        git = Path(shutil.which('git') or '').resolve()
        args.bash = git.parent.parent/'usr/bin/bash.exe'
    args.bash = args.bash.resolve(strict=True)
    jobs = [(g, i+1, cmd) for g in args.group or CASES for i,cmd in enumerate(CASES[g])]
    def compare(job):
        g, index, command = job
        expected, actual = [exercise(args, command, b) for b in (False, True)]
        return dict(case=f'{g}/{index}', command=command, expected=expected, actual=actual, ok=expected == actual)
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(compare, jobs))
    if args.json:
        args.json.write_text(json.dumps(results, indent=1), encoding='utf8')
    errors = [x['case'] for x in results if not x['ok']]
    print('Git Bash differential:', len(results)-len(errors), '/', len(results), 'mismatches:', ', '.join(errors))
    return bool(errors)


if __name__ == '__main__':
    raise SystemExit(main())
