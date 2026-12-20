"""Small deterministic differential suite for the native shell. Windows only.
The regex oracle enumerates all nonempty spans and takes the leftmost longest.
"""
from itertools import product
from pathlib import Path
from tempfile import TemporaryDirectory
from subprocess import run, CREATE_NO_WINDOW
import re
import sys

binary = Path(sys.argv[1]).resolve(strict=True) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1]/'bin'/'streambash.exe'
checks = 0


def check(command, expected, code=0):
    global checks
    p = run([str(binary), '-c', command, '--timeout-ms', '5000', '--no-fallback'],
            capture_output=True, cwd=tmp, timeout=10, creationflags=CREATE_NO_WINDOW)
    assert (p.stdout,p.returncode) == (expected,code), (command,p.returncode,p.stderr[:120],
        len(p.stdout),len(expected),p.stdout[:60],expected[:60])
    checks += 1


def spans(expr, text):
    pos = 0
    while pos < len(text):
        hit = next((end for end in range(len(text),pos,-1) if expr.fullmatch(text[pos:end])),None)
        if hit is None:
            pos += 1
        else:
            yield text[pos:hit]
            pos = hit


with TemporaryDirectory() as tmp:
    lines=[''.join(bits) for n in range(7) for bits in product('ab ',repeat=n)]
    path=Path(tmp)/'in'
    path.write_bytes((''.join(text+'\n' for text in lines)).encode())
    patterns=['a|ab','(ab|a)+','a?(ba)*','(a*)*','(a?|b)+','(a|b){1,3}','a.*b','[^a]+','[ab]+',
              '(a|ab)*b?','(b?a?)+','(a|b)+a','(a?b*){2,3}','(ab|b)*','a|','(a+|ba)*','a{0,2}b+','a{2,}']
    for pattern in patterns:
        oracle=re.compile(pattern)
        expected=''.join(f'{i}:{span}\n' for i,text in enumerate(lines,1) for span in spans(oracle,text))
        check("grep -Eno '"+pattern+"' in",expected.encode())
    for pattern in ['^a','^$','^a*b$','^(ab|ba)+$','^a|b$','^([ab ]*)$']:
        expected=''.join(f'{i}:{text}\n' for i,text in enumerate(lines,1) if re.search(pattern,text))
        check("grep -En '"+pattern+"' in",expected.encode())
    for content in [b'abc\r\n\nz',b'\nx\n',b'',b'a'*65535+b'\nB\n',b'1\n'+b'\x00'*65536+b'\nend']:
        path.write_bytes(content)
        lines=content.splitlines(keepends=True)
        for n in (0,1,2,4):
            check(f'head -n {n} in',b''.join(lines[:n]))
            check(f'head -n -{n} in',b''.join(lines[:-n]) if n else content)
            check(f'tail -n {n} in',b''.join(lines[-n:]) if n else b'')
            check(f'tail -n +{n} in',b''.join(lines[max(0,n-1):]))
            check(f'head -c {n} in',content[:n])
            check(f'head -c -{n} in',content[:-n] if n else content)
            check(f'tail -c {n} in',content[-n:] if n else b'')
            check(f'tail -c +{n} in',content[max(0,n-1):])
print('Differential checks passed:',checks)
