// test/v070-tool-concurrency.test.ts —— P0-3：只读工具并发安全标记
//
// 依据 dsh-flash-presets 0.3.4 lib/tool-concurrency.js：宿主调度器只认 `isConcurrencySafe === true`，
// 未声明/隐藏/抛错一律按 exclusive 串行；而 dsh-tool-fs-search 的 glob/grep 从未声明，
// 于是"并行批"实际串行。本插件的补丁在调度决策点（tools.executable）兜底。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { installReadOnlyConcurrency } from '../src/entry/loop.ts';

interface Def {
  name: string;
  isConcurrencySafe?: () => boolean;
}

function makeTools(defs: Record<string, Def>) {
  const calls: string[] = [];
  return {
    calls,
    executable(name: string) {
      calls.push(name);
      return defs[name];
    },
  };
}

test('P0-3/1. 未声明并发的 glob/grep 在取定义时被补标记，且返回值不变', () => {
  const glob: Def = { name: 'glob' };
  const grep: Def = { name: 'grep' };
  const tools = makeTools({ glob, grep, read: { name: 'read' } });
  const marked = installReadOnlyConcurrency(tools, ['glob', 'grep']);
  assert.deepEqual(marked, []); // 尚未取过定义：标记发生在决策点
  const def = tools.executable('glob');
  assert.equal(def, glob, '必须返回原定义对象（registry 与调度器持同一引用）');
  assert.equal(typeof glob.isConcurrencySafe, 'function', '取定义时补标记');
  assert.equal(glob.isConcurrencySafe!(), true, '标记值必须是 === true');
  tools.executable('grep');
  assert.equal(grep.isConcurrencySafe!(), true);
  assert.deepEqual(tools.calls, ['glob', 'grep'], '包装层必须原样透传调用');
});

test('P0-3/2. 只标目标工具：read 等非目标定义不被改写', () => {
  const read: Def = { name: 'read' };
  const tools = makeTools({ read });
  installReadOnlyConcurrency(tools, ['glob', 'grep']);
  tools.executable('read');
  assert.equal(read.isConcurrencySafe, undefined);
});

test('P0-3/3. 原生已声明的并发安全函数原样保留（不覆盖、不改行为）', () => {
  const own = () => false; // 宿主自己判 false：必须尊重
  const write: Def = { name: 'write', isConcurrencySafe: own };
  const tools = makeTools({ write });
  installReadOnlyConcurrency(tools, ['write']);
  tools.executable('write');
  assert.equal(write.isConcurrencySafe, own, '原生声明不被替换');
  assert.equal(write.isConcurrencySafe!(), false, '宿主判定不被反转');
});

test('P0-3/4. 幂等装一次；宿主无 executable 入口时返回 null（调用方降级告警）', () => {
  const glob: Def = { name: 'glob' };
  const tools = makeTools({ glob });
  assert.deepEqual(installReadOnlyConcurrency(tools, ['glob']), []);
  const first = tools.executable;
  assert.deepEqual(installReadOnlyConcurrency(tools, ['glob']), [], '二次安装不重复包');
  assert.equal(tools.executable, first, '二次安装不换包装函数');
  assert.equal(installReadOnlyConcurrency({}, ['glob']), null);
  assert.equal(installReadOnlyConcurrency(null, ['glob']), null);
});

test('P0-3/5. 定义对象为 null/非对象时不抛错（宿主占位定义）', () => {
  const tools = { executable: (name: string) => (name === 'ghost' ? null : undefined) };
  installReadOnlyConcurrency(tools, ['ghost']);
  assert.doesNotThrow(() => tools.executable('ghost'));
  assert.doesNotThrow(() => tools.executable('missing'));
});
