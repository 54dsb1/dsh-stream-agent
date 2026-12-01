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

test('P0-3/6. 服务被冻结时不得抛（并发标记是纯优化，不能把 entry 挂载打挂）', () => {
  const svc = Object.freeze({ executable: (name: string) => ({ name }) });
  const failures: Array<{ site: string; name: string }> = [];
  let marked: string[] | null = [];
  assert.doesNotThrow(() => {
    marked = installReadOnlyConcurrency(svc, ['glob'], {
      onFailure: (site, name) => failures.push({ site, name }),
    });
  });
  assert.equal(marked, null, '装不上就返回 null，由调用方告警降级');
  assert.equal(failures.length, 1, '失败必须回调留痕，不能静默');
  assert.equal(failures[0]!.site, 'install');
});

test('P0-3/7. 定义被冻结时标记失败 → onFailure("mark")，且不影响调度返回值', () => {
  const frozen = Object.freeze({ name: 'glob' });
  const tools = { executable: () => frozen };
  const failures: string[] = [];
  const marks: string[] = [];
  installReadOnlyConcurrency(tools, ['glob'], {
    onMark: (n) => marks.push(n),
    onFailure: (site) => failures.push(site),
  });
  assert.doesNotThrow(() => tools.executable('glob'));
  assert.deepEqual(marks, [], '冻结定义标不上，不能谎报已标记');
  assert.deepEqual(failures, ['mark']);
});

test('P0-3/8. 标记成功走 onMark 回调（旧实现靠返回值判定，永远是死分支）', () => {
  const glob: Def = { name: 'glob' };
  const tools = makeTools({ glob });
  const marks: string[] = [];
  const marked = installReadOnlyConcurrency(tools, ['glob', 'grep'], { onMark: (n) => marks.push(n) });
  assert.deepEqual(marked, [], '安装时还没取过定义');
  tools.executable('glob');
  assert.deepEqual(marks, ['glob'], '第一次真正打上标记时回调一次');
  tools.executable('glob');
  assert.deepEqual(marks, ['glob'], '同一工具不重复回调');
});

test('P0-3/9. 服务被 seal（可改属性、不可加属性）→ 不得谎报"未安装"，包装已生效', () => {
  const svc: { executable: (n: string) => { name: string } } = { executable: (n: string) => ({ name: n }) };
  Object.seal(svc);
  const failures: string[] = [];
  let marked: string[] | null = [];
  assert.doesNotThrow(() => {
    marked = installReadOnlyConcurrency(svc, ['glob'], { onFailure: (site) => failures.push(site) });
  });
  assert.ok(marked !== null, 'executable 已换成功 → 必须返回数组（不能说"未安装"）');
  assert.deepEqual(failures, ['install'], '幂等钩子写不进要留痕');
  const def = svc.executable('glob');
  assert.equal(typeof (def as { isConcurrencySafe?: unknown }).isConcurrencySafe, 'function', '标记仍然生效');
});
