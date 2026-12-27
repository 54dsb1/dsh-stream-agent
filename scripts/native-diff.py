"""Differential suite: native StreamBash against a reference bash plus GNU tools.

python scripts/native-diff.py [--sb bin/streambash.exe] [--bash /usr/bin/bash]
                              [--corpus test/native-cases] [--only SUBSTR] [-v]

Each case runs in its own temporary directory. The reference gets bash, /usr/bin
and /bin on PATH; StreamBash only gets System32, so its built-in tools are used.
Compared: exit status, stdout bytes, optionally empty stderr and the file tree.
No case may touch files outside its directory.

Case file format (test/native-cases/*.txt):

    === id [key=value ...]
    script until the next === line

id              unique inside the file; conventionally grouped by a prefix
fs              compare the resulting file tree
stderr=empty    both stderr streams must be empty
stderr=eof|missing|readonly   both shells must report the specified error category
stdin=TEXT      stdin bytes (backslash escapes, \\xNN allowed)
files=A=b;C=d   create files before the run (same escaping)
env=K=V,K2=V2   extra environment for both shells
xfail[=how]     expected divergence: code, stdout, stderr or fs (default: any)
needs=t1,t2     skip when a reference tool is missing
"""
import argparse
import codecs
import concurrent.futures
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
CREATE_NO_WINDOW = 0x08000000


def unescape(text):
    return codecs.decode(text, 'unicode_escape').encode('latin-1')


def parse_cases(path):
    cases = []
    lines = path.read_text(encoding='utf-8').split('\n')
    current = None
    for number, line in enumerate(lines, start=1):
        if line.startswith('=== '):
            if current is not None:
                cases.append(current)
            parts = line[4:].split()
            attrs = {}
            for item in parts[1:]:
                key, _, value = item.partition('=')
                attrs[key] = value
            current = {'id': parts[0], 'attrs': attrs, 'body': [], 'line': number}
        elif current is not None:
            current['body'].append(line)
    if current is not None:
        cases.append(current)
    for case in cases:
        while case['body'] and case['body'][-1] == '':
            case['body'].pop()
        case['script'] = '\n'.join(case['body']) + '\n'
    return cases


def tree(base):
    out = {}
    for path in sorted(Path(base).rglob('*')):
        rel = path.relative_to(base).as_posix()
        if path.is_dir():
            out[rel + '/'] = b''
        else:
            out[rel] = path.read_bytes()
    return out


class Runner:
    def __init__(self, sb, bash, verbose):
        self.sb = str(sb.resolve(strict=True))
        if not bash:
            git = shutil.which('git')
            candidate = Path(git).resolve().parent.parent/'usr/bin/bash.exe' if git else None
            if not candidate or not candidate.is_file():
                sys.exit('Git for Windows not found. Pass --bash <Git/usr/bin/bash.exe>')
            bash = str(candidate)
        self.bash = str(Path(shutil.which(bash) or bash).resolve(strict=True))
        self.verbose = verbose
        bash_exe = self.bash
        usr_bin = Path(bash_exe).resolve().parent
        self.root = usr_bin.parent
        self.ref_path = os.pathsep.join(str(p) for p in (usr_bin, self.root / 'bin') if p.is_dir())
        probe = subprocess.run([bash_exe, '--noprofile', '--norc', '-c', '/usr/bin/cygpath -u "$1"', '_',
                                'C:\\__sb_probe__'], capture_output=True, creationflags=CREATE_NO_WINDOW)
        probe.check_returncode()
        probe_path = probe.stdout.decode('utf-8').strip()
        if not probe_path.endswith('/c/__sb_probe__'):
            raise RuntimeError(f'unexpected cygpath result: {probe_path}')
        self.cyg_prefix = probe_path[:-len('/c/__sb_probe__')]
        self.tools = {}
        for name in ('awk', 'gawk', 'sed', 'grep', 'sort', 'diff', 'patch', 'find', 'xargs', 'stat', 'date'):
            self.tools[name] = (usr_bin / (name + '.exe')).is_file() or shutil.which(name) is not None

    def forms(self, win_dir):
        """Every spelling either shell may print for a Windows directory."""
        fwd = win_dir.replace('\\', '/')
        drive = fwd[0]
        rest = fwd[2:]
        posix_sb = '/' + drive.lower() + rest
        posix_ref = self.cyg_prefix + '/' + drive.lower() + rest
        forms = [win_dir, fwd, posix_sb, posix_ref]
        # An existing MSYS runtime can retain the host TEMP mount even when
        # the child gets a different TMP. Match only this exact fixture path,
        # including the randomized suite directory, never a generic /tmp.
        relative = Path(win_dir).relative_to(tempfile.gettempdir())
        forms.append('/tmp/' + relative.as_posix())
        return forms

    def normalize(self, data, forms):
        text = data
        for form, token in forms:
            variants = {form, form.replace('\\', '/'), form.upper(), form.lower()}
            for variant in sorted(variants, key=len, reverse=True):
                text = text.replace(variant.encode('utf-8'), token)
        return text

    def run(self, case, tmp_base):
        attrs = case['attrs']
        skip = [t for t in attrs.get('needs', '').split(',') if t and not self.tools.get(t)]
        if skip:
            return 'skip', 'missing ' + ','.join(skip), {}
        script = case['script']
        result = {}
        outputs = {}
        for side in ('ref', 'sb'):
            work = Path(tmp_base) / side
            work.mkdir(parents=True)
            home = work / 'home'
            home.mkdir()
            data = work / 'data'
            data.mkdir()
            # Git for Windows mounts TMP as /tmp. Do not mount the parent of
            # cwd and HOME: MSYS may otherwise render one cwd two ways.
            temp = work / 'temp'
            temp.mkdir()
            for entry in attrs.get('files', '').split(';'):
                if not entry:
                    continue
                name, _, content = entry.partition('=')
                target = data / unescape(name).decode('utf-8')
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(unescape(content))
            if side == 'ref':
                argv = [self.bash, '--noprofile', '--norc', '-c', script]
                path_value = self.ref_path
                home_value = self.cyg_prefix + '/' + home.as_posix()[0].lower() + home.as_posix()[2:]
            else:
                argv = [self.sb, '--timeout-ms', '20000', '--no-fallback', '-c', script]
                path_value = os.environ.get('SystemRoot', r'C:\Windows') + r'\System32'
                home_value = home.as_posix()
            env = {
                'PATH': path_value, 'HOME': home_value, 'LANG': 'C.UTF-8', 'LC_ALL': 'C.UTF-8',
                'TERM': 'dumb', 'PAGER': 'cat', 'GIT_PAGER': 'cat', 'NO_COLOR': '1',
                'SystemRoot': os.environ.get('SystemRoot', r'C:\Windows'),
                'TEMP': str(temp), 'TMP': str(temp),
            }
            for item in attrs.get('env', '').split(','):
                if item:
                    key, _, value = item.partition('=')
                    env[key] = value
            try:
                proc = subprocess.run(argv, cwd=str(data), env=env, input=unescape(attrs.get('stdin', '')),
                                      capture_output=True, timeout=40, creationflags=CREATE_NO_WINDOW)
                code, out, err = proc.returncode, proc.stdout, proc.stderr
            except subprocess.TimeoutExpired:
                code, out, err = 'timeout', b'', b''
            forms = [(p, b'<CWD>') for p in self.forms(str(data))]
            forms.extend((p, b'<HOME>') for p in self.forms(str(home)))
            outputs[side] = {
                'code': code,
                'stdout': self.normalize(out, forms),
                'stderr': self.normalize(err, forms),
                'fs': {k: self.normalize(v, forms) for k, v in tree(work).items() if not k.startswith('home/')},
            }
        ref, sb = outputs['ref'], outputs['sb']
        result = {}
        if 'timeout' in (ref['code'], sb['code']):
            return 'fail', 'timeout', {'code': (ref['code'], sb['code'])}
        if ref['code'] != sb['code']:
            result['code'] = (ref['code'], sb['code'])
        if ref['stdout'] != sb['stdout']:
            result['stdout'] = (ref['stdout'], sb['stdout'])
        if 'fs' in attrs and ref['fs'] != sb['fs']:
            result['fs'] = (ref['fs'], sb['fs'])
        mode = attrs.get('stderr')
        if mode:
            errors = {'empty': rb'\A\Z', 'eof': rb'unexpected EOF|unterminated',
                      'missing': rb'command not found', 'readonly': rb'readonly variable|cannot unset: readonly'}
            if mode not in errors:
                raise ValueError(f'unknown stderr assertion: {mode}')
            pair = (ref['stderr'], sb['stderr'])
            if not all(re.search(errors[mode], stream) for stream in pair):
                result['stderr'] = pair
        if not result:
            return 'pass', '', {}
        allowed = attrs.get('xfail', 'any')
        if 'xfail' in attrs and (allowed == 'any' or all(a in allowed.split('+') for a in result)):
            return 'xfail', allowed, result
        return 'fail', ','.join(result), result

    def describe(self, case, result):
        print('--- FAIL %s (line %d) [%s]' % (case['id'], case['line'], ','.join(result)))
        for line in case['body']:
            print('    | ' + line)
        for aspect, (ref, sb) in result.items():
            if isinstance(ref, bytes):
                print('    ref %s: %r' % (aspect, ref[:300]))
                print('    sb  %s: %r' % (aspect, sb[:300]))
            else:
                print('    ref %s: %r' % (aspect, ref))
                print('    sb  %s: %r' % (aspect, sb))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--sb', default=str(ROOT / 'bin' / 'streambash.exe'))
    parser.add_argument('--bash')
    parser.add_argument('--corpus', default=str(ROOT / 'test' / 'native-cases'))
    parser.add_argument('--only', default='')
    parser.add_argument('-v', action='store_true')
    parser.add_argument('--jobs', type=int, default=8)
    args = parser.parse_args()
    runner = Runner(Path(args.sb), args.bash, args.v)
    files = sorted(Path(args.corpus).glob('*.txt'))
    if not files:
        sys.exit('no corpus files under ' + args.corpus)
    total = {'pass': 0, 'fail': 0, 'xfail': 0, 'skip': 0}
    failed = []
    with tempfile.TemporaryDirectory(prefix='sb-diff-') as tmp:
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as pool:
            futures = {}
            workspaces = set()
            for path in files:
                for case in parse_cases(path):
                    if args.only and args.only not in case['id'] and args.only not in path.name:
                        continue
                    work = Path(tmp) / ('%s-%s' % (path.stem, re.sub(r'[^A-Za-z0-9_.-]', '_', case['id'])))
                    if any(part in ('', '.', '..') for part in (path.stem, case['id'])):
                        sys.exit(f"invalid case ID in {path}:{case['line']}")
                    if work in workspaces:
                        sys.exit(f"duplicate case path {work.name} in {path}:{case['line']}")
                    workspaces.add(work)
                    futures[pool.submit(runner.run, case, work)] = (path, case)
            if not futures:
                sys.exit('no cases matched the requested filter')
            for future in concurrent.futures.as_completed(futures):
                path, case = futures[future]
                status, aspects, result = future.result()
                total[status] += 1
                if status == 'fail':
                    failed.append((path, case, result))
                if status in ('fail', 'xfail') or args.v:
                    print('%-5s %s %s' % (status, path.stem, case['id']))
    for path, case, result in failed:
        runner.describe(case, result)
    print('pass %(pass)d  fail %(fail)d  xfail %(xfail)d  skip %(skip)d' % total)
    sys.exit(1 if failed else 0)


if __name__ == '__main__':
    main()
