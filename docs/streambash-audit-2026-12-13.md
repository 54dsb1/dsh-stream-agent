# streambash 对抗性审计与收敛报告（2026-12-13）

> 结论：**通过**。98 例差分 96 例与 bash 一致（flash-sh 94）；余下 2 例是 flash-sh
> 自身也无法匹配的环境相关项。冷启动与 flash-sh 同档、低于 Git Bash；解释器循环与
> flash-sh 同档、显著快于修复前。未采用“移植 fl-bash”降级方案。

## 1. 范围与方法

三份只读子代理审计报告（2026-12-13）分别覆盖：

| 方向 | 关注点 | 代表性问题 |
| --- | --- | --- |
| 语法/展开 | lexer、parser、参数展开、算术、IFS/glob | `elif` 链、`$(case … esac)`、`${x:-$Y}`、`"$@"` 空参数 |
| 适配层 | 插件调用、`--no-fallback`、`.cmd` 注入、路径映射 | `tf-bash` 参数传递、`/tmp` 映射、HOME 形态 |
| 执行层 | 进程/管道/重定向/等待、Job Object、coreutils | 短命进程 127 竞态、`exec` 持久重定向、`sed` 空匹配 |

验证手段：

- `D:\zcodetemp\recovery\differential.py`：98 条真实脚本，分别用
  `streambash --no-fallback`、`flash-sh -c`、Git Bash 执行，逐字节比较 stdout/stderr/退出码。
- `test/native-shell.test.ts`：26 组语义回归（本次新增 11 组）。
- `npm test`：1324 用例 / 1323 通过 / 1 skip（skip 为平台条件用例）。
- `node scripts/check-consistency.mjs`：7/7 全绿。

## 2. 差分结果

```
cases=98 streambash=96 flash-sh=94
剩余不匹配（均为 flash-sh 亦判为 bad）：
  dashc-args   $0 分别为 /usr/bin/bash、flash-sh、streambash（解释器自身路径，无法统一）
  select       交互式菜单依赖终端，bash 输出提示后返回 1，flash-sh 返回 0
```

修复前为 79/98，本轮提升 17 例：

| 用例 | 修复 |
| --- | --- |
| `pipefail` | 保留 spawn 进程句柄，消除按 PID 重开的竞态 |
| `exec-fd3` / `exec-stdout` | Shell 持久 fd 表（0..15）+ `exec >file` / `exec 3>&-` |
| `c-for` | `for ((init; cond; step))` 独立节点，`continue` 后仍执行 step |
| `arith-cmd` | `((expr))` 退出状态 0/1/2 |
| `dbl-bracket` | `[[ ]]` 条件求值器（文件/字符串/数值/`=~`/`&&`/`\|\|`/`!`/括号） |
| `array` | 索引数组 `a=(…)`、`a[i]=v`、`${a[i]}`、`${a[@]}`、`${#a[@]}`、`${!a[@]}` |
| `proc-sub` | `<(...)` 同步捕获到临时文件（Windows 无 `/dev/fd` 的可移植替代） |
| `brace-exp` | 手写花括号展开（嵌套、区间、补零、引号保护） |
| `time` | 计时输出到 stderr（`real/user/sys`） |
| `case-fallthrough` | `;&` 与 `;;&` |
| `case-in-cmdsub` | `$(case … )` 的 `)` 不再提前闭合命令替换 |
| `sed-leftmost-longest` | GNU sed 空匹配推进规则 |
| `find-*` | 谓词表达式树：`-not`/`!`/`-path`/`-o`/`-a`/括号/`-exec`；缺失路径 rc=1 |
| `wc-m` | `printf` 支持 `\xHH` / `\0NNN` / `\uHHHH` |
| `tilde-colon` | `HOME` 转成 Git Bash 的 `/c/Users/…` POSIX 形态 |

## 3. 关键修复清单

### 3.1 并发与进程

- `sb_spawn` 把 `PROCESS_INFORMATION.hProcess` 登记到进程句柄表，`sb_wait` 按 PID 取回；
  只有表缺失时才回退 `OpenProcess`。短命进程（`false`/`true`）不再因为内核对象已回收而得到 127。
- `sb_capture` 使用同一句柄来源；进程退出后继续 `ReadFile` 排空管道，命令替换不再丢尾部。
- 管道/后台子 shell 仍走 `--sub`（语义与 bash 子 shell 一致），变量/函数/位置参数经
  `__SB_*` 环境块传递。

### 3.2 解析与语法

- `elif` 链：`parse_if_tail` 只解析嵌套链，`fi` 由最外层消费一次。
- `parse` 结束时检查未闭合引号，避免“部分执行 + 部分报错”。
- `$(case … esac)`：`sb_skip_dollar` 在 `$( )` 内跟踪 `case`/`esac`，模式里的 `)` 不再闭合。
- `b=()` 不再被函数定义前瞻误判（函数名不得以 `=` 结尾）。
- `((...))`/`for ((...))` 用源码切片 + 算术求值器实现；`;&`/`;;&` 进入 case 节点。
- `[[ ... ]]` 保存原文，执行期用 lexer 重新切词后按 bash 优先级求值。
- 索引数组：`N_ARR` 字面量 + `a[i]=v` 快速路径 + `${a[...]}` 展开。
- `<(...)`：`parse_redir` 识别 `<(`, 执行期 `sb_capture` → 临时文件 → stdin。

### 3.3 展开与算术

- 双引号内 `$"`/`$'` 按字面 `$`；`"${X:-$Y}"`、`${v#$p}` 正常递归展开。
- 字段切分：IFS 空白折叠、非空白分隔产生空字段、尾分隔不产生尾字段、`IFS=""` 不切分；
  `"$@"` 空参数用 `Q_EMPTY` 保留，`"${a[@]}"` 空数组产生零字段。
- `${#@}`、`${@:off:len}`、`${!prefix@}`、`${x@Q}`、`${10}`、`$_`、`$-`、`${}` 报错。
- 算术：`base#`（2..64）、逗号、`+=` 等赋值、前后缀 `++/--`、`08` 报错、除零终止、尾随垃圾报错。
- 花括号：`{a,b}`、`{1..5}`、`{a..e..2}`、`{01..03}`、嵌套笛卡尔积；引号内不展开。

### 3.4 内建工具（coreutils）

- `sed` 空匹配规则（`s/a*/X/g` → `XbXcX`）、BRE→ERE、缺文件 rc=2。
- `grep`：`-o`/`-h`/`-E`/`-F`/`-G`、POSIX 字符类、错误 rc=2。
- `find`：表达式树 + `-exec {} ;`，缺失路径 stderr + rc=1。
- `printf`：完整转义扫描（`\x`、八进制、`\u`/`\U`）。
- `wc -m` UTF-8 码点；`tr` 转义 + `-c`；`xargs -n/-0/-I/-r`；`head/tail -n ±N`；
  `stat -c`；`chmod` 模式校验；`ls` 每次重置排序状态。

### 3.5 执行语义

- `exec` 持久重定向（0..15 的 fd 表）；`echo x >&3`、`exec 3>&-`、`exec >log 2>&1`。
- `pipefail` 取最右非零；`set --` 清空位置参数；函数覆盖同名内建；`source` 内 `return`。
- `trap '…' EXIT` 在各退出路径执行；`cmd &` + `wait $!`；`-c` 后首个参数为 `$0`。

## 4. 性能指标（同机、21 次中位数，首跑热身剔除）

| 场景 | streambash | flash-sh | Git Bash |
| --- | --- | --- | --- |
| 冷启动 `-c 'exit 0'` | 128 ms（min 53） | 102 ms（min 38） | 192 ms（min 118） |
| 内建管道 `cat pkg \| grep \| wc -l` | 327 ms（min 228） | 136 ms（min 44） | 523 ms（min 330） |
| 5000 次 `while [ ]` | 191 ms | 173 ms | 305 ms |
| 1000 次 `for {1..1000}` + 赋值 | 131 ms | 111 ms | 171 ms |
| 峰值工作集（管道用例） | 6.78 MB | 3.20 MB | 8.99 MB |
| 二进制体积 | 178.5 KB | ~1.7 MB | 依赖 MSYS DLL |

说明：

- 冷启动受杀软扫描影响方差极大，min 值更接近真实：streambash 51–53 ms，与 `cmd /c exit`
  （min 77 ms）同档，flash-sh 38 ms 更快，Git Bash 115 ms+。
- 5000 次循环此前为 2294 ms：原因是命令名 `[` 含未闭合 `[`，每次触发 cwd 目录枚举。
  修复后 191 ms，与 flash-sh 同档。
- 内建管道仍为每段一个 `--sub` 子进程（保证流式语义与大输出不落盘）；flash-sh 全在进程内，
  因此该场景更快。对插件热路径（单命令/外部命令）两者开销主要都是进程启动。
- 内存高于 flash-sh（arena 不逐命令释放），但低于 Git Bash。

## 5. 未实现与回退策略

| 语法/语义 | 现状 | 处理 |
| --- | --- | --- |
| `select` / `coproc` | 交互式/协程，插件工具面不适用 | 明确 unsupported → Git Bash 回退 |
| `>(...)` 进程替换 | Windows 无 `/dev/fd` | 明确 unsupported → 回退 |
| 关联数组、`${a[@]:1:2}` 切片 | 未实现 | 回退 |
| `[[ =~ ]]` 的 `BASH_REMATCH` | 只返回匹配状态 | 不影响判定，未写捕获组 |
| 外部命令继承 fd>2 | Windows 句柄列表只含 0..2 | 仅 shell 内部可见，文档标注 |
| `time` 的 user/sys | 恒为 0 | 格式与 bash 一致，数值近似 |

回退顺序不变：原生 → Git Bash（`--no-fallback` 可禁用）。**不移植 fl-bash**：本机差分
streambash 96 > flash-sh 94，且 flash-sh 在 `$0`、`select` 两例同样无法匹配；引入 1.7 MB
Rust 二进制与额外许可不会改善剩余两例。

## 6. 复现命令

```powershell
npm run build:streambash -- --force
npx tsx --test test/native-shell.test.ts
npm test
npm run build
node scripts/check-consistency.mjs
python -I D:\zcodetemp\recovery\differential.py
npm run bench:streambash -- --runs 15
```

差分脚本与原始报告保留在 `D:\zcodetemp\recovery\`；本文件只记录结论与证据摘要。
