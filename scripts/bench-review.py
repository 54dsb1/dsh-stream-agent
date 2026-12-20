"""Run on Windows: python scripts/bench-review.py ORIGINAL.exe UPDATED.exe [rounds].
Each pair must return the same expected bytes and exit status. No shell fallback."""
from pathlib import Path
from tempfile import TemporaryDirectory
from subprocess import Popen, PIPE, DEVNULL, CREATE_NO_WINDOW
from ctypes import Structure, WinDLL, c_size_t, c_ulong, sizeof, byref, c_void_p
from time import perf_counter_ns
from statistics import median
from hashlib import sha256
import json
import sys


class Counters(Structure):
    _fields_ = [('cb', c_ulong), ('faults', c_ulong), ('peak', c_size_t)] + [
        ('rest' + str(i), c_size_t) for i in range(7)]


memory = WinDLL('psapi').GetProcessMemoryInfo


def measure(exe, command, expected, cwd):
    start = perf_counter_ns()
    with Popen([str(exe), '-c', command, '--no-fallback', '--timeout-ms', '15000'],
               stdin=DEVNULL, stdout=PIPE, stderr=PIPE, cwd=cwd,
               creationflags=CREATE_NO_WINDOW) as child:
        stdout, stderr = child.communicate(timeout=25)
        elapsed = (perf_counter_ns()-start)/1e6
        info = Counters()
        info.cb = sizeof(info)
        assert memory(c_void_p(int(child._handle)), byref(info), info.cb)
        assert child.returncode == 0 and stdout == expected and not stderr, (
            command, child.returncode, len(stdout), stderr[:200])
        return elapsed, info.peak / 1048576


def run(tmp):
    before, after = [Path(path).resolve(strict=True) for path in sys.argv[1:3]]
    runs = int(sys.argv[3]) if len(sys.argv)>3 else 9
    assert runs >= 3
    row = b'1234567890abcdef'*4 + b'\n'
    (tmp/'large.txt').write_bytes(row * 131072)
    lines = [f"item{i}:".encode() + (b"ok" if i%2 else b"ng") + b"\n" for i in range(6000)]
    (tmp/'small.txt').write_bytes(b''.join(lines))
    cases = [
        ('startup','exit 0',b''),
        ('head','head -n 8 large.txt',row*8),
        ('tail','tail -n 8 large.txt',row*8),
        ('wc','wc -l < large.txt',b'131072\n'),
        ('grep',"grep -Ec 'item[0-9]+:ok' small.txt",b'3000\n'),
        ('sed',"sed 's/^item[0-9]+/row/' small.txt",b''.join(b'row'+x[x.index(b':'):] for x in lines)),
    ]
    results = []
    for name, cmd, expected in cases:
        samples = [[],[]]
        for k in range(runs+1):
            for index in ((0,1) if k%2==0 else (1,0)):
                sample = measure([before,after][index],cmd,expected,tmp)
                if k:
                    samples[index].append(sample)
        med = [[round(median(z),3) for z in zip(*arm)] for arm in samples]
        results.append(dict(name=name, command=cmd, medianMs=[x[0] for x in med],
            medianPeakMiB=[x[1] for x in med], rawMsMiB=samples))
        print(name,med,file=sys.stderr,flush=True)
    return dict(rounds=runs, order=['published','reviewed'], warmups=1,
        sha256=[sha256(x.read_bytes()).hexdigest() for x in (before,after)], results=results)


if __name__=='__main__':
    with TemporaryDirectory() as name:
        print(json.dumps(run(Path(name)),indent=2))
