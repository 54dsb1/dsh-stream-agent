# StreamBash

Windows 版随包提供 C11 实现的 POSIX shell 子集，`bin/streambash.exe` 为 246.0 KiB。独立内建命令在当前进程执行，管道各段通过子进程隔离。部分未实现的语法可回退到本机 Git Bash。

## 2.3.0 的适用范围

这个版本面向 Windows 上的非交互式脚本。用下面的命令可以验证当前二进制能否在关闭自动回退的情况下处理关联数组和整数赋值。

```powershell
.\bin\streambash.exe --no-fallback -c 'declare -A x=([one]=1 [two]=2); declare -i n=2; n+=3; echo "${x[one]} ${x[two]} $n"'
```

预期输出为 `1 2 5`。

- `declare`、`typeset`、`local`、`export`、`readonly` 和 `unset` 共享变量属性。支持 `-i -r -u -l -x -a -A -n` 常见组合，函数退出时恢复外层绑定。关联数组支持键值对和 `[key]=value` 两种初始化形式，键的枚举次序可能与 Bash 不同。
- 参数展开支持模式替换、按模式改变大小写、数组切片、`$(<file)`、`@Q` 等。`RANDOM`、`SECONDS`、`LINENO`、`$_` 按调用更新。子 shell 内函数的行号可能相对函数定义计算。`BASH` 指向当前解释器，系统身份和路径由 Windows 提供。
- `source` 查找 PATH 并支持临时位置参数。`type -t`、`command -v` 支持一次查询多个名字。`builtin` 可调用被同名函数覆盖的内建命令。
- 顶层脚本如果有语法错误，已完整结束的逻辑行仍会执行，出错行整行不执行。解析阶段识别出需要委托的语法时，交给一个解释器执行整个脚本，避免重复副作用。
- `sort` 支持 `-t`、多个 `-k 起始字段,结束字段`、`n r f b` 键选项和 `-s -u`。`-n` 按十进制前缀比较，带前导加号的字段按零值处理。暂不支持键内字符偏移、区域排序或磁盘外部排序。`uniq` 可用 `-f -s -w` 指定比较范围。
- `cut` 支持 `-b -c -f`、`--complement` 和 `--output-delimiter`。`-c` 与 `-b` 均按字节选择。`tr` 分块处理，支持 ASCII 字符类、八进制转义、补集、删除和选择性压缩。多字节字符集不保证与所有区域设置一致。
- `od` 支持单输入流、`-An -c -b -x -v -j -N -w` 和常用 `-t` 无符号、八进制、十六进制格式。`base64` 支持解码、忽略无关字节和自定义折行，包括 `-w0`。这两个工具都保留二进制输入。
- 插件校验工作目录参数，以规范化后的路径组件判断网络共享目录。UTF-16 读取回退遵守 `offset` 与 `limit`，遇到残缺编码或嵌入空字符会保留原始读取错误。

### 插件如何选择执行器

在 `shellTool: auto` 下，工具列表里有 `streambash` 时优先选用它。实际选中 PowerShell 时，插件才会把单独的 `python -c` 命令转为临时脚本，避免二次解析引号。带独立工作目录、外层多段引号或其他命令的调用保留原命令。每份脚本使用独立文件名，同一工作区内的多个会话可以同时运行。

`test -v`、`[ -v … ]` 和 `[[ -v … ]]` 共用变量判断逻辑。数组元素即使是空字符串也算已设置。命令替换、进程替换中，`printf '%s' case` 的最后一个参数按普通文本处理。

### 后台启动与终端

插件优先启动 `streambash-host.exe`。它通过标准流接收脚本和返回结果，Windows 无需为每个工具请求分配控制台。终端继续使用 `bin/streambash.exe`，保留控制台、REPL 和同步退出行为。两个程序由同一组目标文件链接，每次命令仍有独立的进程、工作目录和变量。显式配置的可执行文件路径优先。可以用 `node scripts/bench-streambash-pair.mjs 旧版.exe bin/streambash-host.exe 7` 交替计时，测试包含进程创建、命令替换、管道以及 16 万行文本处理。

### 常用脚本语义

- `pushd`、`popd`、`dirs` 支持栈顶交换、正反索引和 `-n`，`dirs` 提供 `-c`、`-l`、`-p`、`-v`。可读取 `DIRSTACK`，`cd` 搜索 `CDPATH`。目录路径受 Windows 文件系统规则影响，物理与逻辑符号链接路径未完全区分。
- `trap '…' ERR` 可以读取失败状态和命令，支持 `set -E`、`set -o errtrace`、`trap -p` 和清除处理程序。条件测试、取反与受保护的逻辑分支不会重复触发。管道按照整体状态触发。EXIT 处理程序保留退出码，显式 `exit` 可以覆盖它。未实现完整 POSIX 信号、DEBUG 或 RETURN。
- `exec {fd}>log` 和 `exec {fd}<input` 在 10–15 中选择可用描述符，支持 `>&"$fd"`、`read -u "$fd"`、`exec {fd}>&-` 与 `exec {fd}<&-`。这些描述符仅在当前 Shell 中可用。命名重定向会保留到关闭或当前 Shell 结束。
- `cat <(命令一) 文件 <(命令二)` 保留每个操作数的次序和二进制内容。生产命令依次把内容写入随句柄关闭而删除的临时文件，适合有限输入。此模型不适用于无限流、依赖并发读取的生产者或不允许共享删除的外部读取器。独立的 `>(命令)` 参数及拼接形式仍需 Git Bash。显式输出重定向 `> >(命令)` 使用管道。
- 单独的 `$(pwd)` 可直接读取工作目录，同名函数仍按脚本执行。命令替换遇到空字节会丢弃该字节并警告，保留后续数据，去除尾部 LF 或 CRLF，并保留单独的 CR。

### 2.3.0 新增的脚本用法

```bash
shopt -s extglob
files=(src/*.@(c|h))
trim() {
  local -n value=$1
  value=${value##+([[:space:]])}
}
label='  build'
trim label
printf '%s\n' "$label" | tee >(tr a-z A-Z > upper.txt) > original.txt
```

- `@(...)`、`?(...)`、`*(...)`、`+(...)` 和 `!(...)` 支持嵌套和分支。文件匹配、`case` 和参数展开使用 `extglob` 开关。把 `shopt -s extglob` 放在使用模式的逻辑行或函数定义之前，也可以启动时传 `-O extglob`。`[[ $x == 模式 ]]` 默认支持扩展匹配，引用整个模式会按字面值比较。
- `declare -n`、`local -n` 和 `typeset -n` 可以指向标量、数组或单个元素。`${!ref}` 取目标名，`[[ -R ref ]]` 判断已绑定的名称引用。`unset ref` 删除目标，`unset -n ref` 解除绑定并保留目标。`declare +n ref` 保留目标名作为普通字符串。
- `tee >(命令) >(命令)` 和 `> >(命令)` 通过管道传输。主命令返回自己的状态，最近一个下游的状态可用 `wait "$!"` 读取。持久重定向可用 `exec {fd}> >(cat > log)`，写完用 `exec {fd}>&-` 关闭。复制过的描述符也要关闭，下游才能读到 EOF。

## 2.2.0 的脚本兼容性

常见的非交互式脚本可直接在 Windows 执行。下面的例子把搜索结果作为独立参数交给 `grep`，路径里有空格也可用。

```bash
set -euo pipefail
find src -type f -name '*.ts' -print0 | xargs -0 -r grep -nC2 'timeoutMs'
```

- 支持 `./job.sh arg`、`.bash` 和写有常见 `#!/bin/sh`、`#!/bin/bash` 或 `#!/usr/bin/env bash` 首行的无扩展名脚本。脚本启动独立进程，继承导出的环境、输入、位置参数和禁止回退设置。内部支持的首行短选项限 `e u x f C`。外部 Python 等脚本仍需指定相应解释器。
- `set` 支持组合选项、`pipefail`、`-f` 和 `-C`。`>|` 可显式覆盖现有文件。`shopt` 支持 `nullglob`、`failglob`、`dotglob`、`nocaseglob` 和 `globstar`。递归通配会跳过目录连接点。`getopts` 按 `OPTIND` 读取参数，`printf` 支持 `-v` 和 `%q`。
- `read` 支持 `-r -a -u -d -n -N`。`mapfile` 与 `readarray` 支持 `-t -u -d -n -s -O`。读取磁盘文件时会归还预读的剩余字节。`read` 将 CRLF 当作 Windows 换行，`read -r` 保留行末的反斜杠。
- 插件在原生命令可能超过 Windows 启动参数长度时通过标准输入传脚本，遇到 NUL 字符直接报错。外部程序本身仍受 Windows 命令行长度限制。
- 原生模式适用于工具调用中的常见脚本。完整交互式作业控制、任意解释器、GNU 工具的全部参数和 MSYS 文件系统语义仍需相应运行环境。对行为有严格要求时可显式调用本机 Git Bash。

### 2.1.2 文本处理与管道

- `cut -f` 在读取前解析、排序并合并字段范围。支持多个文件、开放区间、空字段、`--` 和 `-s`。无分隔符的行默认原样输出，`-s` 跳过。分隔符限单字节。
- `sort -n` 直接比较十进制前缀，避免浮点舍入把相邻大整数合并。`-u` 在相同键中保留第一行。从 2.2.3 起支持按字段排序，遇到未支持的开关返回错误。`uniq -i` 按相邻行忽略大小写。
- 区分大小写的字面量 `grep` 使用直接查找。文本工具合并小块写入，`wc -l` 按块查找换行，管道缓冲区增至 64 KiB。文本工具按字节处理，不适合带 NUL 的二进制数据。

**同机对照**　Windows 上生成 160,000 行数据，禁用外部 Bash 回退。每项预热后交替执行 5 轮，校验退出状态和标准输出。下表给出包含进程创建的中位耗时，单位为 ms。

| 工作负载 | 2.1.1 | 2.1.2 | 耗时变化 |
| --- | ---: | ---: | ---: |
| `grep -c match data` | 263.91 | 145.34 | −44.9% |
| `cut -d: -f2,4- data` | 1557.34 | 168.44 | −89.2% |
| `grep match data` → `cut -d: -f2` → `wc -l` | 832.07 | 296.17 | −64.4% |
| `wc -l data` | 146.98 | 146.96 | 约 0% |
| `exit 0` | 129.40 | 135.56 | +4.8% |

这组样本的改善集中在大量逐行输出。空进程启动略慢，单独计行基本持平。可在源码目录用 `node scripts/bench-streambash-pair.mjs <旧版.exe> bin/streambash.exe` 复现。

### 2.1.1 行为与复测

- Windows 将宿主传入的 `Path` 归一为 `PATH`。解析外部命令和构造子进程搜索路径共用盘符识别逻辑。同一次启动复用已经找到的程序路径，下一次启动重新查找。
- `grep` 和 `sed` 按模式编译正则并复用匹配状态。空匹配循环可终止，后续匹配保留原始行首。正则使用字节和 ASCII 字符类别，未实现完整 Unicode 词边界。过深嵌套和过大的量词会报错。
- `head`、`tail` 对文件和管道都保留末行原字节，支持带符号的行数和字节数。普通文件按需读取，管道保留尚不能输出的尾部，超长行仍会增加内存。 `wc` 分块计数，多个文件的字符数纳入合计，读失败返回非零。
- `sed -i` 先解析整组脚本，写到同目录的临时文件后再替换原文件。按单个文件提交，不支持带备份后缀的 `-i`、二进制 NUL 文本或重解析点。编辑模式仍需缓存该文件的输出。建议先在副本上核对改写范围。
- 工具回传的单流字节预算包含省略标记。配置的最长超时覆盖默认超时。测试结果含明确错误或截断信号时停止提示验证通过。
- 在 Windows 上使用 `python scripts/bench-review.py <旧版exe> <新版exe> 15` 复现同机对照，需要 Python 3.10 或更高版本。使用自建的临时文件。

### 2.1.0 行为与边界

- `set -e` 区分条件测试、取反与末端失败。`[[ ]]` 和算术的未选分支跳过求值。索引数组支持算术下标、负索引和空洞，最大下标 1048575。字符串长度和切片按 UTF-8 码点计算。
- `read` 的部分行在 EOF 时仍赋值并返回非零。`printf` 支持长字符串和 64 位整数，单个宽度与精度限制为 1048576。函数最多嵌套 48 层。
- `find -delete` 先访问子项，只删除匹配的文件或空目录。对非空目录返回失败。遍历遇到目录重解析点时不向下递归。`-execdir` 暂不支持。建议先用相同谓词配合 `-depth -print` 核对清单。
- `rm -r` 拒绝当前目录、其上级和卷根目录。`cp -n`、`mv -n` 跳过已有目标。不支持的交互选项会报错。目录跨卷移动可能失败，失败时保留源目录。

## 1. 为什么需要它

110 题归因的 P0 是方言错配：Windows 宿主默认只有 `pwsh`，模型按 POSIX 写 `ls -la` / `a && b`，
PowerShell 直接报 ParserError。引入 Git Bash 能解决方言，但带来三个新成本：

| 成本 | Git Bash 桥接 | streambash v2 |
| --- | --- | --- |
| 安装依赖 | 必须装 Git for Windows | 无（二进制随包） |
| 启动 | 每次 spawn `bash.exe`，~230 ms（本机） | 直接 spawn 原生 shell，~1 次小进程启动 |
| 登录壳/rc | 必须显式 `--noprofile --norc` 绕开 | 根本没有 profile 概念 |
| 热路径命令 | `cat`/`grep`/`ls` 每条都是新进程 | 独立内建工具同进程执行，管道中的内建工具在子 shell 执行 |

## 2. 结构

```
src/entry/streambash.ts     DSH 工具壳，负责执行、超时、头尾截断和环境脱敏
src/entry/streambash-sandbox.ts  解析会话权限，调用 DSH 审批和沙箱服务
src/native/
  sb.h            共享类型（Word/quote mask、AST、Shell、IO）
  util.c          arena、Sbuf、UTF-8/UTF-16、IO
  lex.c           词法（引号、$()/${}/$(( ))/反引号、heredoc 登记）
  parse.c         递归下降（list/and-or/pipeline/compound/函数/case）
  expand.c        参数展开、命令替换、算术、字段切分、heredoc 展开
  glob.c          文件名展开、引号掩码、递归通配
  exec.c          变量/函数、重定向、管道、子 shell、Job Object 超时
  builtins.c      shell 内建与命令表
  declare.c       声明、作用域与数组初始化
  options.c       set、shopt、getopts
  read.c          read、mapfile、readarray
  tools.h         文本工具和命令分批的共享接口
  textio.c        行缓冲、换行处理、BRE 转换
  grep.c / find.c / sed.c / xargs.c    搜索、目录遍历、编辑和批量命令
  textsort.c      sort、uniq、cut、tr
  bytes.c         od 和 base64
  utils.c         其他文件与文本工具
  regex.c         ERE 引擎（Thompson NFA，grep/sed 共用）
  win.c           路径、PATH/PATHEXT、CreateProcess、Git Bash 回退
  main.c          CLI（-c / 脚本 / stdin / REPL / 超时）
bin/streambash-host.exe  插件后台版（由 build 复制到 dist/streambash）
bin/streambash.exe  终端版（MinGW，-Oz 或 -Os，-s，无 MinGW DLL）
```

每个字节都带一个 **quote mask**（未引用 / 单引号 / 双引号 / 展开产物 / 硬字段边界），
展开、字段切分、通配都在这一层判定，避免"先拼字符串再猜哪里被引用过"的经典错误。
所有解析期分配走 arena，进程退出即释放，没有逐节点 free 的复杂度。

## 3. 语法覆盖

| 能力 | 状态 |
| --- | --- |
| `'…'` `"…"` `\` 转义、`$'…'` ANSI-C 引号 | ✅ |
| `$VAR` `${VAR}` `${#V}` `${V:-w}` `${V:=w}` `${V:?w}` `${V:+w}` | ✅ |
| `${V#pat}` `${V##pat}` `${V%pat}` `${V%%pat}` `${V/a/b}` `${V//a/b}` `${V:a:b}` `${V^^}` `${V,,}` | ✅ |
| `$(…)` / 反引号 / `$((…))`（`+ - * / % ** << >> & | ^ && || ! ~ ?:`） | ✅ |
| 字段切分（IFS）、通配 `* ? [a-z]`、`"$@"` | ✅ |
| 管道（最多 32 段，支持合并 stderr）、`&&` `||` `;` `&` | ✅ |
| 重定向：`>` `>>` `<` `2>` `2>&1` `>&2` `&>` `&>>` `<<` `<<-` `<<<` | ✅ |
| `if/elif/else/fi`、`while/until`、`for … in`、`case`、`break/continue` | ✅ |
| 函数、`local`、`return`、`source/.`、`eval`、`read`、`set -e/-u/-x`、`shift` | ✅ |
| heredoc（引号定界符 = 不展开） | ✅ |
| 索引数组、[[ … ]]、(( … ))、算术 for、花括号展开、time | 原生 |
| select、coproc、read -u、wait PID、管道合并 stderr、进程替换重定向 | 原生，见下方边界 |

Windows 原生 time 使用高分辨率计时器，按毫秒显示 real 经过时间，保留被测命令的退出码。计时包含进程启动和输入输出。若高分辨率计时器不可用则使用系统毫秒时钟。原生实现无法准确汇总所有子进程的 CPU 时间，R3 移除了此前固定为零的 user 和 sys 行。外部 Bash 的输出格式由对应 shell 决定。

解析阶段识别出不支持的语法时，例如 `echo ok 16>out`，会在执行脚本前把原文及位置参数交给 Git Bash，并在 stderr 标明解释器路径。单条命令找不到时，回退只传递已展开的参数，避免再次执行命令替换或重定向。内建工具的无效参数通常会直接报错。

可用插件配置 `bashPath` 或环境变量 `STREAMBASH_BASH` 指定解释器。设置 `--no-fallback`、`fallback: false` 或插件 `bashPath: ''` 可禁止自动回退。原生解析器明确拒绝的语法返回 2，找不到命令时返回 127。

## 4. 内建工具

`ls cat head tail wc grep find mkdir rmdir rm cp mv touch sed sort uniq cut tr basename
dirname tee env which sleep date seq du xargs ln chmod stat od base64`

- `ls`：`-a -A -l -h -1 -d -R -t -S -r`；输出到管道/重定向时自动一行一个。
- `grep`：`-r -R -n -i -v -l -c -q -w -H -h -E -F -e -x -m -o`，另支持 `-A -B -C`、数字简写和上下文组分隔符。重叠的上下文只输出一次。用 `--include` 和 `--exclude` 筛选文件。递归搜索支持重复指定 `--exclude-dir=模式`，例如 `grep -rn TODO . --exclude-dir=.git --exclude-dir=node_modules`。
- `sed` 支持 `-n -e -i -s -E`、行号/`$`/`/re/` 地址与 `N,M` 区间、`s///g`、`p d q i a c =` 和地址反选 `!`。默认跨文件计数，`-s` 与 `-i` 按文件重新计数。
- `find` 支持 `-name -iname -path -ipath -type -maxdepth -mindepth -depth -size -empty -prune -print -print0 -delete`。`-printf` 支持 `%p %P %h %H %s %d %f %y %%`。`-exec … {} \;` 逐项调用并以退出状态作为条件，`-exec … {} +` 分批传参并汇总失败。`-execdir` 暂不支持。
- `xargs` 支持 `-0 -r -d -I -n`，按 Windows 参数长度分批，保留空参数。某一批普通失败后，即使末批成功也会返回 123。`find` 和 `xargs` 可直接运行 `echo printf true false cat wc grep basename dirname`，其他程序需能在本机找到。

独立内建命令在当前进程执行。管道里的内建命令、复合命令和函数在子 shell 执行。管道最多 32 段，执行后可立即读取 `"${PIPESTATUS[@]}"`。

## 5. 两种入口

### 5.1 DSH 工具（插件热路径）

`src/entry/streambash.ts` 在 `ctx.tools` 注册 `streambash`：

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `command` | 是 | POSIX 命令或多行脚本 |
| `workdir` | 否 | 绝对路径或相对会话工作区；MSYS `/d/x`、`/tmp/x` 自动归一 |
| `cwd` | 否 | `workdir` 别名（宿主交付校验 / run 谓词传 `cwd`） |
| `timeoutMs` | 否 | 默认 120000，上限 600000；超时杀整棵进程树 |
| `description` | 否 | 显示在终端卡片中的操作说明 |
| `sandbox_permissions` / `justification` | 否 | 成对提交，向 DSH 申请本次调用使用 `workspace-write` 或 `danger-full-access`。提高权限须经宿主审批 |

执行器依次查找 `config.binaryPath`、`STREAMBASH_BIN`、包内的 `streambash-host.exe`、包内的 `streambash.exe` 和 PATH 中的 `streambash.exe`。无可用原生程序时可以回退到 Git Bash。

### 5.2 本地命令行

```bat
:: 版本 / 自检
bin\streambash.exe --version
bin\streambash.exe --print-self

:: 执行命令（POSIX 语法）
bin\streambash.exe -c "ls -la && git status"

:: 带超时（毫秒；到点杀整棵进程树，退出码 124）
bin\streambash.exe -c "npm test" --timeout-ms 30000

:: 脚本文件 / stdin / 交互式
bin\streambash.exe script.sh arg1 arg2
echo 'echo hi' | bin\streambash.exe
bin\streambash.exe

:: 诊断 Git Bash 回退路径
bin\streambash.exe --print-bash
```

POSIX 机器用 `bin/streambash.sh`（`exec bash --noprofile --norc "$@"`）。

## 6. 插件侧路由

```
工具面里有 streambash → tf-bash 默认派发 streambash（Windows）
显式 shellTool      → 优先显式值；首选缺席按 streambash > pwsh > bash 回退
```

`preset/stream` 在 Windows 上直接停用 `tool-pwsh`：原生 shell 随包，不再需要"找得到 Git Bash
才停用 pwsh"的探测。tf-code 程序体内的 shell 绑定同步改写（`tools.pwsh` → `tools.streambash`）。

## 7. 路径与环境

- 内部字符串是 UTF-8；Win32 调用前转 UTF-16。控制台 CP 设为 UTF-8。
- `PATH`：内部接受 `:` 与 `;` 两种分隔（盘符冒号不误切）；导出子进程时统一成 `;`。
- MSYS 路径：`/c/x` → `C:\x`；`/tmp/x` → `%TEMP%\x`；`/dev/null` → `NUL`；
  相对路径按当前目录；`~` 展开到 `HOME`/`USERPROFILE`。
- 内置默认：`NO_COLOR=1`、`TERM=dumb`、`PAGER=cat`、`LANG=en_US.UTF-8`（未设置时）。

## 8. 安全边界（必须知道）

- DSH 插件每次调用都通过 `sandboxPolicy.resolve` 读取当前会话和上级调用的策略。`read-only` 和 `workspace-write` 都只执行 `sandbox.confine` 返回的命令。原生 Shell、子进程和 Git Bash 回退共享这个边界。工作目录 `workdir` 不改变宿主授权的写入范围。
- 只有宿主判定为 `danger-full-access` 时才直接执行。缺少策略、受限模式缺少沙箱后端、宿主拒绝审批或包装失败，均停止该调用。旧参数 `enforceReadOnly` 不再控制宿主权限。
- 结果中的 `sandbox.mode`、`sandbox.enforcement` 和 `sandbox.denied` 分别反映执行模式、宿主报告的限制程度和已识别的访问拒绝。Windows ACL 后端报告 `partial`。出现 Win32 5 时请检查工作区是否允许宿主设置目录权限。部分 Git Bash 安装在 Windows 受限令牌下可能无法初始化（`0xc0000142`），此时会返回失败。
- 此功能覆盖本地 DSH 工具。远程执行目标请使用宿主自带的 Shell 工具。独立运行 `bin/streambash.exe` 和直接调用底层 `runBash` 使用调用进程的权限，不接入 DSH。
- 子进程环境默认脱敏：`DSH_*` 与名字含 `KEY`/`PASSWORD`/`PASSWD`/`SECRET`/`TOKEN`/
  `CREDENTIAL` 的变量不传入（`scrubEnv: false` 关闭）。
- 插件不提供交互式输入。通过标准输入传递的长脚本在读取完毕后才开始执行。子命令可通过管道或重定向读取数据。
- 插件始终移除 shell 启动钩子、导出的 Bash 函数和内部子进程状态。Windows 环境变量名按大小写不敏感处理。
- 超时/中止：整个进程树挂在 Job Object（`KILL_ON_JOB_CLOSE`）上，`TerminateJobObject` 一次
  杀净；Node 侧另有 `timeoutMs + 3 s` 的硬兜底。

## 9. 性能与体积

| 产物 | 大小 |
| --- | --- |
| `bin/streambash.exe`（终端） | 246.0 KiB |
| `dist/streambash/streambash-host.exe`（后台） | 246.0 KiB |
| `src/native/` | 约 1.53 万行 C11，含头文件 |
| `dist/entry/streambash.js` 和 `streambash-sandbox.js` | 共约 44.9 KiB |

以下为历史 `npm run bench:streambash` 样本，供区分进程启动和管道开销使用。

| 入口 | 中位数 |
| --- | --- |
| `cmd /c exit` | 55 ms |
| `streambash -c 'exit 0'`（热路径等价） | **48 ms** |
| `bash --noprofile --norc -c 'exit 0'` | 79 ms |
| `streambash -c 'cat package.json \| grep name \| wc -l'` | 129 ms |
| `bash … -c 'cat package.json \| grep name \| wc -l'` | 222 ms |
| Windows PowerShell 5.1 `-NoProfile -Command exit` | 527 ms |

本机数字随安全软件与磁盘负载波动（早先一轮慢盘上是 127 / 116 / 123 / 325 / 330 / 1075 ms）；
启动耗时取决于宿主和进程创建成本。比较时请分别测量独立命令与多段管道。

绝对值受磁盘/杀软影响很大；换机器请用同一台、同一热身次数重新跑。新编译的未签名 exe
首次运行可能被杀软扫描数十秒，之后恢复正常。

## 10. 构建与测试

```bash
npm run build:streambash          # 增量编译（有 gcc）
npm run build:streambash -- --force   # 全量重编
npm run build:streambash -- --check   # 只校验现有 exe（无 gcc 的 CI）
npm run build                     # TS → dist/，并把 bin/streambash.* 拷到 dist/streambash/
npm run bench:streambash          # 同机对比 cmd / 原生 shell / Git Bash / PowerShell
node --test test/native-shell.test.ts test/streambash.test.ts test/streambash-compat.test.ts
python scripts/check-native-cases.py
python scripts/check-git-bash.py     # 需 Git for Windows，可用 --bash 指定 usr/bin/bash.exe
```

构建使用 MinGW-w64 gcc。产物只链接 Windows 自带的 `kernel32`、`advapi32`、`shell32` 和 `msvcrt`。构建脚本按源码、头文件、编译器和参数缓存对象文件，验证临时产物后才替换正式文件。

专项差分测试在临时目录中运行，原生进程使用 `--no-fallback`，搜索路径只含 System32。对照 Git Bash 时检查退出码、标准输出字节、是否有错误输出和编辑目标的文件字节。用例刻意集中在历史缺口，不宜用作整体兼容率。

## 11. 排障

| 现象 | 处理 |
| --- | --- |
| 日志 `未找到原生 streambash 二进制` | 跑 `npm run build:streambash`；或设 `STREAMBASH_BIN=<...>\streambash.exe` |
| 工具面里仍有 `pwsh` | preset 的 `disabled` 没生效；检查是否加载了 `preset/stream` |
| 某条命令行为与 bash 不同 | 先看 stderr 是否有 `delegating to Git Bash`；再用 `--no-fallback` 暴露不支持点 |
| `python` 找不到 | 原生 shell 不做 PATH 魔法；把 Python 目录放进 PATH，或用绝对路径 |
| Windows 路径反斜杠被吃掉 | bash 语义：`\` 是转义；用正斜杠、单引号或 `workdir` 参数 |
| 首次运行很慢 | 未签名 exe 被杀软首扫；后续运行正常 |

## 12. 失败日志

非零退出且单流上限至少 256 字节时，插件会检查被截断的中段。最多记录 8 条不同的诊断行，单行最多 1024 字节。摘录最多占上限的四分之一且不超过 2048 字节，标记和摘录从头部空间扣除，尾部不变。遇到二进制、超长行或不完整行时可能无法提取。成功命令仍按首尾展示。

## 13. 已知边界

- 支持索引数组和关联数组。名称引用不支持数组本身带 `-n` 属性，递归引用会报错。扩展模式最多嵌套 64 层，访问状态表最多使用 64 MiB。只实现部分 trap 事件。select 从标准输入按行读取，菜单及 PS3 写到标准错误。
- 管道 `|&` 在显式重定向后合并 stderr。描述符范围 0–15，3–15 仅供壳内使用。coproc 使用两个空闲描述符，支持命名复合命令与匿名命令。

  `coproc X { read v; echo "got:$v"; }; echo test >&"${X[1]}"; read -u "${X[0]}" reply; echo "$reply"; wait "$X_PID"`

- `cat < <(echo ok)` 先捕获输入，`echo ok > >(cat)` 用管道输出并等待读取方。进程替换参数必须是单独的词。除内建 `tee` 直接使用管道外，普通文件路径参数使用临时文件，输出在主命令返回后传给下游。依赖双向实时握手、无限流或通过 `/dev/fd` 重新打开描述符的程序仍需完整的 Unix 环境。协进程读取至 EOF 前需要关闭写端。
- 正则引擎无反向引用（`\1`），sed 替换支持 `&` 与整段匹配；复杂 BRE 建议回退 Git Bash。
- 无作业控制（`fg`/`bg`/`jobs` 为占位）；`wait` 等待全部后台任务，wait PID 收集指定子进程状态，最多登记 128 个待回收任务。shell 退出时
  仍在运行的后台任务会随 Job Object 一起结束（工具调用是一过性的，不留下孤儿进程）。
- `set -o pipefail` 返回最右侧非零状态，默认取最后一段退出码。
- 管道内建命令通过 `--sub` 子 shell 执行：变量修改不回流（与 bash 一致），cwd 修改同样不回流。
- 输出编码按字节透传；`cmd /c dir` 这类 OEM 代码页输出不会自动转 UTF-8（现代工具均为 UTF-8）。

## 原生实现的回归检查

在仓库根目录用 PowerShell 执行。三套检查包含重叠场景，分别报告结果。

```powershell
node scripts/build-streambash.mjs --check
python scripts/native-diff.py --sb bin/streambash-host.exe --jobs 6
python scripts/check-native-cases.py bin/streambash-host.exe
python scripts/check-git-bash.py --native bin/streambash-host.exe
```

`native-diff.py` 为每个用例创建独立目录，禁用 StreamBash 的自动回退，对比退出码和输出。需要检查文件或错误输出的用例会额外声明相应断言。比较前分别统一工作目录和 HOME 的路径表示。命令超时、筛选没有命中用例时都按失败返回。
