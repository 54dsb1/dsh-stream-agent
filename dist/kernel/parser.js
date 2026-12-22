/**
 * kernel/parser.ts —— tf-* 单流协议解析器（M3 解析半边）
 *
 * 内核层纪律：零框架依赖、无 IO 副作用、不执行任何东西，只解析。
 *
 * 协议文本格式（README §5 的语义在此落成 wire format，写进系统提示）：
 *
 *   <tf-read path="src/app.ts" id="r1" depends_on="w1,w2"/>
 *   <tf-write path="src/app.ts" id="w1" depends_on="r1">
 *   文件正文（原文，直到闭合标签）
 *   </tf-write>
 *   <tf-edit path="src/app.ts" id="e1">
 *   <<<<<<< OLD
 *   被替换的原文（精确字面量，必须唯一）
 *   =======
 *   >>>>>>> NEW
 *   替换后的新文
 *   </tf-edit>
 *   <tf-append path="notes.md" id="a1" anchor="最后一节"/>
 *   追加正文（原文，直到闭合标签）
 *   </tf-append>
 *   <tf-grep pattern="TODO" path="src" include="*.ts" id="g1"/>
 *   <tf-glob pattern="src/**" id="gl1"/>
 *   <tf-bash cmd="npm test" id="b1"/>
 *   <tf-peek handle="obs:read:c3@v1" from_line="10" to_line="20" id="p1"/>
 *   <tf-final id="f1" summary="任务完成说明"/>
 *   <tf-call name="web_search" id="c1" depends_on="w1">{"query":"..."}</tf-call>
 *   <tf-ask q="选择哪种方案？" id="a1" options="方案A,方案B"/>
 *   <tf-skill name="skill-name" id="s1"/>
 *
 * 规则：
 * - 有正文的命令：tf-write / tf-edit / tf-append / tf-code；其余自闭合（`/>`）
 *   或空元素配对（`></...>`）；非 body 命令带非空正文 → malformed；
 * - 属性值用双引号，值内可含 `>`（如 shell 重定向）——头部扫描引号感知；
 * - id 可省略（自动编号 cmd1、cmd2...）；depends_on 是逗号分隔的命令 id
 *   列表，可空；重复依赖去重保序；
 * - `<tf-` 开头但命令名未知的标签按 malformed 上报（协议尝试失败，不静默）；
 *   非 tf- 前缀的 '<' 一律视为模型 prose 原样透传，绝不丢弃
 *   （代价：恰好以 "<tf-xxx" 开头且全文无 '>' 的 prose 会被判为 truncated，
 *   但内容仍在 raw 里，不丢失）；
 * - DSML 噪声（v0.3.1）：模型偶尔把原生调用格式 `<｜｜DSML｜｜ …>`（U+FF5C 全角竖线）
 *   混进文本流——协议里没有任何合法形式以 "<｜" 开头，一律按协议违规处理，
 *   绝不作为 prose 透传（透传会在桌面端渲染成乱码）。其中
 *   `<｜｜DSML｜｜ invoke name="tf-xxx" ...>` 形态改写回等价 tf-* 头部（命令不丢）；
 *   其余（calls 包装行等）以 malformed(dsml-wrapper) 上报后丢弃，只记台账不注入。
 * - 未闭合即流终止 → truncated 事件（loop 据此决定重入策略）；
 * - depends_on 环 → cycle 事件（路径首尾相同，如 [a, b, a]）。
 * - 孤立闭合标签（v0.3.1 截断修复）：ground 模式下出现的 `</tf-xxx>`（前面没有配对打开，
 *   典型是模型把自闭合命令又"关闭"了一次）一律按 malformed(stray-close-tag) 记账后丢弃，
 *   绝不作 prose 透传——0.3.1 真机证据：这类残片会以纯文本落进 assistant/message，
 *   桌面端正文里出现裸的 `</tf-bash>`。
 * - DSML 参数式调用（v0.3.2 截断修复）：模型原生调用格式还有"父标签 + parameter 子标签"
 *   形态（真机取证 session-e4b9a89c 第 6/9 步）：
 *     <｜｜DSML｜｜ invoke name="tf-read">
 *     <｜｜DSML｜｜ parameter name="path" string="true">README.md</｜｜DSML｜｜ parameter>
 *     </｜｜DSML｜｜ invoke>
 *   0.3.1 只认「invoke 头部内联属性」形态，parameter 子标签被逐条判 malformed，而标签之间的
 *   属性值（README.md / r10 / 命令行）作为 prose 漏进正文——用户侧看到的就是"截断的正文 +
 *   `README.md r10` 这种残片"，且命令根本没执行。本版把整个 invoke 块缓冲到闭合，按
 *   parameter 归集成属性后一次性发命令；块内文本不再作为 prose 透传。块未闭合即流终止时，
 *   非正文命令（属性已齐）照常发命令（能救则救），正文命令按 truncated 丢弃（不写半截文件）。
 * - 非正文命令的配对开标签（v0.3.2）：`<tf-read ...>` 少了 `/` 时，0.3.1 会进入 body 模式
 *   一直吞到流末尾（整个后续输出消失）。现在非正文命令一旦出现下一个 `<tf-` / `</tf-`
 *   即视为已闭合（命令照常派发），流末尾仍未闭合也发命令并把剩余文本按 prose 归还。
 * - 围栏（0.5.1，TF 对齐 2.1）：行首（≤3 空格缩进）的 ``` / ~~~ 围栏内的 `<tf-*>` 只是
 *   **散文**——模型在示例/补丁片段里写的命令不得被执行（真机最危险的形态：解释协议时
 *   顺手写一条 `tf-write` 示例，文件被覆盖）。围栏状态机覆盖缩进、不同标记字符、闭合行
 *   长度 ≥ 开启行；未闭合的围栏延续到流末（CommonMark 语义），整段按正文逐字节保留。
 *   围栏只在 ground 模式判定——命令正文（tf-write/tf-edit/... 的 body）里的围栏标记
 *   不改变状态（body 已由闭合标签界定）。
 *
 * 事件类型：text / command / malformed / truncated / cycle / done。
 * 命令闭合立即 emit，不等流结束；"当前可执行集合"用 readyCommands() 查询
 * （命令闭合 + markDone() 后依赖全部满足的命令）。
 */

// ---------------------------------------------------------------------------
// 协议 schema（显式定义；解析失败产出 malformed，绝不静默丢弃）
// ---------------------------------------------------------------------------

                           
                                                                            
                                                              
                                     
                                          
              
               
                                                       
                                              
                
              
                                                                        
                 

                         
                              
                              
                   
 

/** 公共属性。accepts 仅兼容旧调用，解析后不参与完成判断。 */
const COMMON_ATTRS                    = ['id', 'depends_on', 'accepts'];

/** S3-12：tf-on 兄弟段缓冲上限（8KB；分支体最多 4 条命令，正常远小于此）。 */
const TF_ON_BUF_MAX = 8 * 1024;
const TF_ON_CLOSE = '</tf-on>';

const COMMAND_SCHEMAS                                                 = {
  'tf-write': { required: ['path'], optional: [], hasBody: true },
  // 0.5.4（P7c）：投影属性 select/head/lines/count——复用 kernel/tool-batch.ts 的 projectOutput，
  // 在结果进入注入面前应用（与 tf-batch 逐操作投影同一算子、同一固定次序）。
  // `lines="a-b"` 仍同时按下方既有规则归一为 from_line/to_line（tf-peek 的行段读取语义）；
  // tf-read 上 from_line/to_line 无消费者，`lines` 由驱动器投影算子接管（P7c 行段投影）。
  // 属性值都是字符串；归一与校验（re: 正则合法性）在驱动器（kernel/tool-batch.ts）。
  'tf-read': { required: ['path'], optional: ['offset', 'limit', 'offset_chars', 'limit_chars', 'select_key', 'select', 'head', 'lines', 'count', 'expect_sha', 'where', 'aggregate'], hasBody: false },
  // F1：精确替换（body 用 OLD/NEW 标记行分隔两段字面量）与追加（body = 追加正文；
  // anchor 给出插入锚点字面量，缺省 = 追加到文件末尾）。两者都映射宿主 edit；EOF 追加
  // 由驱动器 fs.appendFileSync 处理（0.6.2：宿主无 apply_patch）。
  // v1.1.0（4.1）：offset 声明编辑目标起始行（配合 revision 守卫的范围读覆盖检查）。
  // 0.6.2：mode="append" 或 anchor="eof" = 追加到文件末尾（body 即追加正文）。
  'tf-edit': { required: ['path'], optional: ['replace_all', 'offset', 'mode', 'anchor'], hasBody: true },
  'tf-append': { required: ['path'], optional: ['anchor'], hasBody: true },
  // F2：搜索只回匹配行/路径（宿主 fs-search 的 grep/glob 映射），不回全文。
  'tf-grep': { required: ['pattern'], optional: ['path', 'include'], hasBody: false },
  'tf-glob': { required: ['pattern'], optional: ['path', 'recursive', 'max'], hasBody: false },
  // 0.5.4-P8（H1-④）：retry="N" = 模型显式声明该 bash 命令幂等——瞬时失败重试墙只对
  // 带本属性的 tf-bash 重试（maxRetries 钳制；其余语义不变，未声明时行为与现状逐字节一致）。
  'tf-bash': { required: ['cmd'], optional: ['retry', 'workdir', 'timeout', 'sandbox_permissions', 'justification'], hasBody: false },
  // v1.1.0（2.3）：offset=字符级起点、query=字面续搜串（对齐 thinkflow recall.py:34）。
  // from_line/to_line/symbol 仍为行/符号定位；offset/query 为字符级，二者可共存但以 offset 优先。
  // 0.5.4（P7c）：select/head/count 投影属性（行段取回结果的形状声明；同 tf-read，见上）。
  'tf-peek': { required: ['handle'], optional: ['from_line', 'to_line', 'symbol', 'offset', 'offset_chars', 'limit', 'limit_chars', 'query', 'select', 'head', 'count', 'expect_sha', 'where', 'aggregate'], hasBody: false },
  // v0.6.6（P1-3）：queries="a,b"（多查询）或 query（单查询）；handle + from_line/to_line
  // 按 [L#] 行号读归档原文；chronological=true 按回合序返回。
  'tf-history': { required: [], optional: ['queries', 'query', 'handle', 'from_line', 'to_line', 'from_col', 'chronological', 'limit'], hasBody: false },
  'tf-final': { required: [], optional: ['summary', 'status'], hasBody: false },
  // 可选清单由驱动器保存，更新时发送差分。
  'tf-plan': { required: [], optional: [], hasBody: true },
  // 程序体 = PTC 的 async TS 函数体（可擦除语法）；description 只进台账，timeout 为毫秒数。
  // v1.2.0（b 通道 PTC 对齐）：format=function-body|repl|script；state=命名状态域；sandbox=策略名。
  // v1.3.0（0.5.3）：sandbox_permissions + justification = 单次提权（宿主 run_code 同构，必须成对）。
  'tf-code': { required: [], optional: ['timeout', 'description', 'format', 'state', 'sandbox', 'release', 'sandbox_permissions', 'justification'], hasBody: true },
  // v0.4.0 通用调用通道（G2：净增 1）：name = 本会话冻结工具面内的宿主工具名；
  // body = JSON 对象（参数原样透传给 ctx.tools.execute）。parser 只做 schema 校验，
  // 工具名/JSON 的语义校验在驱动器（unknown-tool / bad-json-arguments 结构化失败）。
  'tf-call': { required: ['name'], optional: [], hasBody: true },
  // v0.4.0 高频例外（§6.4，命令表 12→14）：阻塞式提问与技能装载值一条专用语法——
  // tf-ask 的回答要作为问句语义在流内可见（familyHint=ask）；tf-skill 是会话级状态变更。
  // 参数刻意极简（JSON 免转义）；复杂形状（多问题/选项描述）走 tf-call body。
  'tf-ask': { required: ['q'], optional: ['header', 'options'], hasBody: false },
  'tf-skill': { required: ['name'], optional: [], hasBody: false },
  // v1.5.0（0.6.0 正式版，changes 缺口修复）：私有变更回执与守卫式回滚
  //（对齐 [TF]/changes.py list_changes/diff/revert）。change = 回执 id（32 位十六进制）；
  // expected = 该回执的 after_hash（tf-changes 输出里给出）——双重校验防覆盖外部后续编辑。
  'tf-changes': { required: [], optional: ['path'], hasBody: false },
  'tf-diff': { required: ['change'], optional: [], hasBody: false },
  'tf-revert': { required: ['change', 'expected'], optional: [], hasBody: false },
  // 0.5.4（P6）：声明式批量执行——body 是 JSON 对象（{"ops":[...],"head":N}），
  // N 个只读操作合成一次工具调用。语义校验（只读族白名单 / maxOps / 投影）在驱动器，
  // parser 只做 schema 校验（body 非空 JSON 的判定在 kernel/tool-batch.ts）。
  'tf-batch': { required: [], optional: [], hasBody: true },
  // 0.5.4-P8 批次二（H2-⑥）：内容寻址校验——path 的当前磁盘内容 sha256 前 16 位与 sha 属性
  // 比对，只回一行匹配/失配结果，不回正文（blocking；开关 contentIdentity.enabled=false 时
  // 命令级结构化失败）。语义校验（哈希格式）在驱动器。
  'tf-verify': { required: ['path', 'sha'], optional: [], hasBody: false },
  // 0.6.2：宿主不保证提供 rename/delete/mkdir/stat 工具；这四个原语由驱动器直接操作文件系统
  //（与 tf-append 同一安全闸：isSecretPath / 工作区根 / 变更台账）。
  'tf-mv': { required: ['from', 'to'], optional: ['overwrite'], hasBody: false },
  'tf-rm': { required: ['path'], optional: ['recursive', 'force'], hasBody: false },
  'tf-mkdir': { required: ['path'], optional: ['recursive'], hasBody: false },
  'tf-stat': { required: ['path'], optional: [], hasBody: false },
  'tf-yield': { required: [], optional: ['summary', 'reason'], hasBody: false },
};

const COMMAND_NAMES                           =
  ['tf-write', 'tf-read', 'tf-edit', 'tf-append', 'tf-grep', 'tf-glob', 'tf-bash', 'tf-peek', 'tf-history', 'tf-final', 'tf-code', 'tf-plan', 'tf-call', 'tf-ask', 'tf-skill', 'tf-changes', 'tf-diff', 'tf-revert', 'tf-batch', 'tf-verify', 'tf-mv', 'tf-rm', 'tf-mkdir', 'tf-stat', 'tf-yield'];

                            
                      
                                    
             
                                                           
                                          
                                                           
                
                             
                                
             
              
                                                              
                                                    
                                                
                                        
 

                         
                                  
                                           
                                                      
                                                      
                                               
                                                                          
                                                                   
                                                                        
                     

// ---------------------------------------------------------------------------
// 流式解析器
// ---------------------------------------------------------------------------

                                                                                      
                                                                                    

/** 围栏状态（0.5.1 / 2.1）：marker 字符 + 开启行长度（闭合行长度必须 ≥ 它）。 */
                      
                
              
 

export class TfStreamParser {
          buf = '';
          invalidActionDepth = 0;
          mode       = 'ground';
          ended = false;

  /**
   * P8-r1（S2-4）：tf-on 分支预写是否参与解析。缺省 **true**（既有行为：解析/剥离）。
   * 驱动器按装配开关传入 `branchPrewrite.enabled`——关闭时**不解析也不剥离**：
   *   - tf-code 程序体原样保留字面 `<tf-on …>`（不产出 cmd.on）；
   *   - tf-bash（非正文命令）的配对正文回到 0.3.2 语义（unexpected-body，正文归还 prose）；
   *   - 兄弟段 `<tf-on>…</tf-on>` 整段吞掉并记 `malformed/tf-on-disabled`（**不**把分支体
   *     漏成普通命令执行——回退开关不得把"条件写"变成"无条件写"）。
   */
                   branchPrewrite         ;

                   nextAutoId               ;

  constructor(options                                                          = {}) {
    this.branchPrewrite = options.branchPrewrite !== false;
    this.nextAutoId = options.nextAutoId;
  }

  /** 0.5.1（2.1）：围栏状态；null = 不在围栏内。 */
          fence                    = null;
  /** 开启行的剩余部分是否已消费（首个换行之后才开始判闭合行）。 */
          fenceBodyStarted = false;
  /** 下一字符是否处于行首（围栏只在此位置开启；行首判定需要跨 chunk 保持）。 */
          atLineStart = true;
  /** 0.5.2（审计 C-9）：是否处于行内代码（`…`）中——其中的 `<tf-*>` 是示例文本。 */
          inlineCode = false;

  /** DSML 参数式调用块缓冲（v0.3.2）：从无内联属性的 invoke 开标签起，缓冲到块闭合。 */
          dsmlBuf = '';
          dsmlName                       = null;

  // 0.5.4-P8（H2-⑩）：tf-on 兄弟段缓冲（自闭合 barrier 命令之后的 <tf-on ...>...</tf-on>）。
          onBuf = '';
  /** tf-on 段打开时最近一条闭合命令（仅 tf-bash / tf-code 可附着；否则 null = 孤儿段）。 */
          onAfterId                = null;
  /** 超限后进入丢弃态：持续吞到 `</tf-on>` 为止，绝不回 ground（防止分支体泄漏为普通命令）。 */
          onDiscarding = false;
  /** 最近一条闭合命令的 id / 名（tf-on 附着判据）。 */
          lastCommandId                = null;
          lastCommandName                       = null;

  // body 中间态
          bodyName                       = null;
          bodyAttrs                                = null;
          bodyDeps                           = null;
          bodyRawOpen = '';
          bodyBuf = '';

                   commands = new Map                   ();
                   doneIds = new Set        ();
                   emittedCycleKeys = new Set        ();
          autoIdCounter = 0;
          seqCounter = 0;

  /** 增量喂入；命令跨 chunk 边界闭合，闭合即产出事件。 */
  feed(delta        )                {
    if (this.ended) {
      throw new Error('parser already ended; create a new TfStreamParser for the next stream');
    }
    this.buf += delta;
    const events                = [];
    // 一种模式内的推进可能连锁（header 闭合 → body 打开 → 同一 buf 里 body 闭合）
    for (;;) {
      if (!this.step(events)) break;
    }
    return events;
  }

  /**
   * v0.6.6：当前未闭合 DSML 参数式块已缓冲的字符数（0 = 不在 DSML 块内）。
   * 驱动器用它做流中 runaway 检测——原生 DSML invoke 未闭合时模型会一路输出到 max-tokens
   *（41-47 实测单请求 65,536 output），提前中止远便宜于等流自然结束。
   */
  pendingDsmlChars()         {
    return this.mode === 'dsml' ? this.dsmlBuf.length + this.buf.length : 0;
  }

  /**
   * v0.6.6：未闭合 DSML 块是否已识别出具体 tf-* 命令名。
   * true = 已知命令的长正文（如 tf-write 的大文件），**不是** runaway——不得中止，
   * 否则会把合法的大写入腰斩。只有 `dsmlName === null`（未知 invoke 包装）才按 runaway 处理。
   */
  pendingDsmlKnownCommand()          {
    return this.mode === 'dsml' && this.dsmlName !== null;
  }

  /** 流终止：冲刷剩余文本；未闭合产出 truncated；最后必发 done。 */
  end()                {
    if (this.ended) return [];
    this.ended = true;
    const events                = [];
    if (this.mode === 'invalid-action') {
      // The unsupported opener already emitted a malformed event. Never flush
      // any unfinished payload into the answer or the command dispatcher.
      this.buf = '';
    } else if (this.mode === 'dsml') {
      // v0.3.2：DSML 参数式块未闭合即流终止。非正文命令只要属性齐全就照常发（能救则救）；
      // 正文命令（tf-write/tf-edit/tf-append/tf-code）不写半截内容——按 truncated 上报。
      const block = this.dsmlBuf + this.buf;
      const expected = this.dsmlName;
      this.dsmlBuf = '';
      this.dsmlName = null;
      this.buf = '';
      this.mode = 'ground';
      const parsed = parseDsmlBlock(block, expected, { allowIncompleteBody: false });
      for (const bad of parsed.malformed) {
        events.push({ type: 'malformed', raw: bad.raw, reason: bad.reason });
      }
      for (const cmd of parsed.commands) {
        this.emitCommand(events, cmd.name, cmd.attrs, cmd.dependsOn, cmd.body, cmd.raw);
      }
      events.push({ type: 'truncated', raw: block, reason: 'unclosed-dsml-invoke' });
    } else if (this.mode === 'header') {
      if (isDsmlTag(this.buf)) {
        // DSML 尾巴（feed 期间已进 header 模式但流终止）：malformed 上报，不进 prose
        const closer = dsmlCloserTfName(this.buf);
        events.push({
          type: 'malformed', raw: this.buf,
          reason: closer !== null ? `stray-close-tag:${closer}` : 'dsml-wrapper',
        });
        this.buf = '';
      } else {
        events.push({ type: 'truncated', raw: this.buf, reason: 'unclosed-command-tag' });
      }
    } else if (this.mode === 'fence') {
      // 0.5.1（2.1）：围栏未闭合即流终止——CommonMark 语义：围栏延续到流末，
      // 剩余内容全部是正文（逐字节保留），不发 truncated（它不是命令截断）。
      if (this.buf !== '') events.push({ type: 'text', text: this.buf });
      this.buf = '';
      this.fence = null;
      this.mode = 'ground';
    } else if (this.mode === 'on') {
      // 0.5.4-P8（H2-⑩）：tf-on 兄弟段未闭合即流终止——按 malformed 记账丢弃（与 DSML
      // 同纪律，不作为 prose 泄漏；分支体永远不写半截）。
      // 0.6.1 审计 P3：丢弃态已按 tf-on-too-large 记过一次，流终止不再重复报第二条。
      if (!this.onDiscarding) {
        events.push({ type: 'malformed', raw: this.onBuf + this.buf, reason: 'unclosed-tf-on' });
      }
      this.onBuf = '';
      this.onAfterId = null;
      this.onDiscarding = false;
      this.buf = '';
      this.mode = 'ground';
    } else if (this.mode === 'body') {
      if (!COMMAND_SCHEMAS[this.bodyName ].hasBody) {
        // v0.3.2：非正文命令的配对开标签缺闭合——命令本身是完整的（属性齐），
        // 不能因为模型少写一个 '/' 就把整条命令连同后续输出一起丢掉。
        const name = this.bodyName ;
        const attrs = this.bodyAttrs ;
        const deps = this.bodyDeps ;
        const rawOpen = this.bodyRawOpen;
        const trailing = this.bodyBuf + this.buf;
        this.buf = '';
        this.bodyName = null;
        this.bodyAttrs = null;
        this.bodyDeps = null;
        this.bodyRawOpen = '';
        this.bodyBuf = '';
        this.mode = 'ground';
        if (trailing.trim() !== '') {
          events.push({ type: 'malformed', raw: trailing, reason: 'unexpected-body' });
        }
        this.emitCommand(events, name, attrs, deps, undefined, rawOpen + trailing);
        if (trailing.trim() !== '') events.push({ type: 'text', text: trailing });
      } else {
        events.push({
          type: 'truncated',
          raw: this.bodyRawOpen + this.bodyBuf + this.buf,
          reason: `unclosed-command-body:${this.bodyName}`,
        });
      }
    } else {
      // ground：残留的 "<tf-" 片段（尚无法判定是否标签）→ truncated；
      // DSML 尾巴（协议违规，v0.3.1）→ malformed 上报后丢弃，不作为 prose 泄漏；
      // 其余（含普通 '<'）全部按 prose 透传
      const lt = this.buf.lastIndexOf('<');
      const tail = lt >= 0 ? this.buf.slice(lt) : '';
      const tailProbe = tail === '' ? 'prose' : probeTag(tail);
      if (tail.startsWith('<tf-') && tailProbe === 'need-more') {
        if (lt > 0) events.push({ type: 'text', text: this.buf.slice(0, lt) });
        events.push({ type: 'truncated', raw: tail, reason: 'unclosed-command-tag' });
      } else if (tailProbe === 'dsml') {
        if (lt > 0) events.push({ type: 'text', text: this.buf.slice(0, lt) });
        const closer = dsmlCloserTfName(tail);
        events.push({
          type: 'malformed', raw: tail,
          reason: closer !== null ? `stray-close-tag:${closer}` : 'dsml-wrapper',
        });
      } else if (tail.startsWith('</tf-') && (tailProbe === 'close-tag' || tailProbe === 'need-more')) {
        // v0.3.1：孤立闭合标签（含被流截断的半截）——记账丢弃，不进 prose
        if (lt > 0) events.push({ type: 'text', text: this.buf.slice(0, lt) });
        events.push({ type: 'malformed', raw: tail, reason: `stray-close-tag:${closeTagName(tail)}` });
      } else if (this.buf !== '') {
        events.push({ type: 'text', text: this.buf });
      }
      this.buf = '';
    }
    events.push({ type: 'done' });
    return events;
  }

  /** 标记命令执行完成（由 loop 调用）；未注册的 id 忽略。 */
  markDone(id        )       {
    this.doneIds.add(id);
  }

  /**
   * 当前可执行集合：已闭合、未完成、且 depends_on 全部完成的命令（按闭合序）。
   * 依赖指向未出现过的 id → 永不就绪（模型声明了不存在的依赖，交 loop 层处理）。
   */
  readyCommands()              {
    const out              = [];
    for (const cmd of this.commands.values()) {
      if (this.doneIds.has(cmd.id)) continue;
      if (cmd.depends_on.every((d) => this.doneIds.has(d))) out.push(cmd);
    }
    return out.sort((a, b) => a.seq - b.seq);
  }

  // -------------------------------------------------------------------------

  /** 状态机推进一步；有进展返回 true（events 可能追加 0..n 条）。 */
          step(events               )          {
    if (this.mode === 'ground') return this.stepGround(events);
    if (this.mode === 'invalid-action') return this.skipInvalidAction();
    if (this.mode === 'header') return this.stepHeader(events);
    if (this.mode === 'dsml') return this.stepDsml(events);
    if (this.mode === 'fence') return this.stepFence(events);
    if (this.mode === 'on') return this.stepOn(events);
    return this.stepBody(events);
  }

  /**
   * 推一块正文，并顺带维护"是否在行内代码里"（0.5.2 / 审计 C-9）。
   * 行内代码不跨行：遇到换行即重置；同一行里反引号奇偶翻转。
   * 围栏代码块走 fence 模式（不经过这里），两者互不干扰。
   */
          pushText(events               , text        )       {
    if (text === '') return;
    events.push({ type: 'text', text });
    let start = 0;
    for (;;) {
      const nl = text.indexOf('\n', start);
      const seg = nl === -1 ? text.slice(start) : text.slice(start, nl);
      if ((seg.match(/`/g)?.length ?? 0) % 2 === 1) this.inlineCode = !this.inlineCode;
      if (nl === -1) break;
      this.inlineCode = false; // 换行 = 行内代码边界（Markdown 行内代码不跨行）
      start = nl + 1;
    }
  }

          stepGround(events               )          {    // 0.5.1（2.1）：围栏只在这一处判定（ground + 行首）。开启行整行是正文；
    // 进入围栏后 `<tf-*>` 不再进入 header 模式（示例命令 0 执行）。
    if (this.atLineStart) {
      const opened = matchFenceOpen(this.buf);
      if (opened === 'need-more') return false;
      if (opened !== null) {
        this.pushText(events, this.buf.slice(0, opened.end));
        this.buf = this.buf.slice(opened.end);
        this.fence = { ch: opened.ch, len: opened.len };
        this.fenceBodyStarted = false;
        this.mode = 'fence';
        this.atLineStart = false;
        this.inlineCode = false;
        return true;
      }
    }
    const lt = this.buf.indexOf('<');
    // 0.6.0 复查修复（P1）：正文前缀里的围栏开启行。matchFenceOpen 只判 buf 开头——
    // 同 chunk "正文 + 围栏 + 命令"（生产 SSE 大块/整段重放常见粒度）时，`<` 之前的
    // 围栏开启行被 pushText 整体吞掉，围栏从未开启、其中的 `<tf-*>` 被真实派发
    //（示例命令 0 执行的防线失效，且行为随 feed 分块粒度漂移）。在进入 tag 分派前
    // 先对 `<` 之前（无 `<` 时对全 buf）的完整行扫围栏开启行。
    const scanEnd = lt === -1 ? this.buf.length : lt;
    const fenceAt = this.#scanFenceOpenPrefix(scanEnd);
    if (fenceAt !== null) {
      this.pushText(events, this.buf.slice(0, fenceAt));
      this.buf = this.buf.slice(fenceAt);
      // buf 开头此时必然是完整围栏开启行（行首）——复用既有进入逻辑。
      const opened = matchFenceOpen(this.buf);
      if (opened === 'need-more') return false;
      if (opened !== null) {
        this.pushText(events, this.buf.slice(0, opened.end));
        this.buf = this.buf.slice(opened.end);
        this.fence = { ch: opened.ch, len: opened.len };
        this.fenceBodyStarted = false;
        this.mode = 'fence';
        this.atLineStart = false;
        this.inlineCode = false;
        return true;
      }
    }
    if (lt === -1) {
      if (this.buf !== '') {
        this.pushText(events, this.buf);
        this.atLineStart = this.buf.endsWith('\n');
      }
      this.buf = '';
      return false;
    }
    // 0.5.2（审计 C-9）：行内代码隔离——`<tf-read .../>` 写在反引号里是**示例文本**，
    // 不是命令。此前只隔离了围栏代码块，行内反引号里的文本照样被当成命令执行
    //（模型解释协议时会无意触发一次真实工具调用）。判据：本行当前位置之前的反引号
    // 个数为奇数 = 处于行内代码中（行内代码不跨行，遇换行即重置）。
    // 0.6.0 复查修复（P3）：this.inlineCode 只反映**已 emit** 的文本——同 chunk 中
    // 反引号与 `<` 相邻时前缀尚未经过 pushText，状态是旧值（行为随分块粒度漂移）。
    // 现按"当前位置"计算：跨过换行（重置后）取当前行前缀的奇偶；同一行内则翻转基值。
    const prefix = this.buf.slice(0, lt);
    const lastNl = prefix.lastIndexOf('\n');
    const linePrefix = lastNl === -1 ? prefix : prefix.slice(lastNl + 1);
    const oddTicks = (linePrefix.match(/`/g)?.length ?? 0) % 2 === 1;
    const inlineAtLt = lastNl >= 0 ? oddTicks : (oddTicks ? !this.inlineCode : this.inlineCode);
    if (inlineAtLt) {
      this.pushText(events, this.buf.slice(0, lt + 1));
      this.buf = this.buf.slice(lt + 1);
      this.atLineStart = false;
      return true;
    }
    // 0.5.4-P8（H2-⑩）：tf-on 兄弟段（自闭合 barrier 命令之后）。必须在 probeTag 之前
    // 拦截——否则 '<tf-on' 会被判 tf-unknown 按 malformed 丢弃。缓冲到 </tf-on> 闭合后
    // 发 'on' 事件（附 afterId = 打开时最近一条闭合命令，仅 tf-bash/tf-code）。
    // P8-r1（S2-4）：branchPrewrite 关闭时**不产出分支**（stepOn 只记一条
    // malformed/tf-on-disabled）——整段仍然吞掉，不把分支体漏成普通命令
    //（关掉开关 ≠ 把"条件写"变成"无条件写"）。
    // 0.6.1 审计 P1：`<tf-on` 不是 COMMAND_NAMES 成员，probeTag 对 `<tf-o`/`<tf-on`
    // 会判 tf-unknown（块尾 lookahead 也失败）→ 分支体在 ground 被当普通命令执行，
    // "条件写"变成"无条件写"。任何 `<tf-on` 的严格前缀一律等下一 chunk。
    const atLt = this.buf.slice(lt);
    if (atLt.length <= 6 && '<tf-on'.startsWith(atLt)) return false;
    if (/^<tf-on(?=[\s/>])/.test(this.buf.slice(lt))) {
      if (lt > 0) this.pushText(events, this.buf.slice(0, lt));
      this.onBuf = this.buf.slice(lt);
      this.onAfterId = this.lastCommandName === 'tf-bash' || this.lastCommandName === 'tf-code'
        ? this.lastCommandId
        : null;
      this.buf = '';
      this.mode = 'on';
      this.atLineStart = false;
      return true;
    }
    const probe = probeTag(this.buf.slice(lt));
    if (probe === 'need-more') return false;
    if (probe === 'close-tag') {
      // v0.3.1：孤立闭合标签——前面没有配对打开（自闭合命令被多关一次、或模型手写了
      // 残片）。按协议违规记账后丢弃，绝不作为 prose 落进正文。
      // v0.4.0（自 0.3.3 回流）：token 端界用引号感知扫描——畸形闭合可能带属性，属性值里
      // 可含 '>'（如 `</tf-write cmd="a>b">`），裸 indexOf 会把 token 截半，剩余半截再次
      // 漏进正文。probe 与消费用同一 scanHeaderClose（同 buf 同切片），端界构造性一致。
      const close = scanHeaderClose(this.buf.slice(lt));
      const gt = close === null ? -1 : lt + close.end;
      const raw = gt === -1 ? this.buf.slice(lt) : this.buf.slice(lt, gt + 1);
      if (lt > 0) this.pushText(events, this.buf.slice(0, lt));
      this.buf = gt === -1 ? '' : this.buf.slice(gt + 1);
      events.push({ type: 'malformed', raw, reason: `stray-close-tag:${closeTagName(raw)}` });
      this.atLineStart = false;
      return true;
    }
    if (probe === 'prose') {
      // '<' 是普通文本的一部分：原样透传，从 '<' 之后继续扫
      this.pushText(events, this.buf.slice(0, lt + 1));
      this.buf = this.buf.slice(lt + 1);
      this.atLineStart = false;
      return true;
    }
    // tag / tf-unknown / dsml：都进入 header 模式（后两者闭合时判 malformed 或改写）
    if (lt > 0) this.pushText(events, this.buf.slice(0, lt));
    this.buf = this.buf.slice(lt);
    this.mode = 'header';
    this.atLineStart = false;
    return true;
  }

  /**
   * 0.6.0 复查修复（P1）：在正文前缀 [0, hardEnd) 内扫"行首围栏开启行"。
   * 返回第一个开启行的行首偏移；无则 null。只扫完整行（行末有 `\n` 才可信——
   * 未闭合的 ` ``` ` 片段可能还在跨 chunk 累积，留给 stepFence/need-more 处理）。
   * 行首定义：位置 0（且本 parser 处于行首）或任意 `\n` 之后。
   * 行级判定复用 matchFenceOpen（完整行必然可判定；need-more 只会来自
   * "仅 ≤3 空格"的空行形态，按非围栏跳过）。
   */
  #scanFenceOpenPrefix(hardEnd        )                {
    let lineStart = 0;
    if (!this.atLineStart) {
      const nl = this.buf.indexOf('\n');
      if (nl === -1 || nl >= hardEnd) return null;   // 首行是续行且无完整行 → 无候选
      lineStart = nl + 1;
    }
    for (;;) {
      const nl = this.buf.indexOf('\n', lineStart);
      if (nl === -1 || nl > hardEnd) {
        // 末尾不完整行（chunk 边界）：仍可能是围栏开启行（如 chunk 以 "```" 结束，
        // 下一 chunk 才给换行与正文）。此前只扫完整行，开启行被当正文发出、围栏从未
        // 开启，其后的示例命令被真实执行（0.6.1 审计 P1）。行首位置可信，直接判定。
        const tail = this.buf.slice(lineStart, hardEnd);
        if (tail === '') return null;
        const verdict = matchFenceOpen(tail);
        return verdict !== null && verdict !== 'need-more' ? lineStart : null;
      }
      const line = this.buf.slice(lineStart, nl);
      const verdict = matchFenceOpen(line);
      if (verdict !== null && verdict !== 'need-more') return lineStart;
      lineStart = nl + 1;
    }
  }

  /**
   * 0.5.1（2.1）：围栏内推进。开启行的剩余部分先当正文消费（首个换行之后才可能闭合）；
   * 之后逐行找闭合行（≤3 空格缩进、同标记字符、长度 ≥ 开启行、行内无其它字符）。
   * 找不到闭合时把"看起来可能是闭合行前缀"的尾巴扣留下来（跨 chunk 的 ``` 不会被判成正文）。
   */
          stepFence(events               )          {
    const fence = this.fence ;
    if (!this.fenceBodyStarted) {
      const nl = this.buf.indexOf('\n');
      if (nl === -1) {
        if (this.buf !== '') {
          events.push({ type: 'text', text: this.buf });
          this.buf = '';
        }
        return false;
      }
      events.push({ type: 'text', text: this.buf.slice(0, nl + 1) });
      this.buf = this.buf.slice(nl + 1);
      this.fenceBodyStarted = true;
      return true;
    }
    const close = findFenceClose(this.buf, fence);
    if (close === null) {
      const keep = fenceTailKeep(this.buf, fence);
      const emit = this.buf.slice(0, this.buf.length - keep);
      if (emit !== '') events.push({ type: 'text', text: emit });
      this.buf = this.buf.slice(this.buf.length - keep);
      return false;
    }
    events.push({ type: 'text', text: this.buf.slice(0, close.end) });
    this.buf = this.buf.slice(close.end);
    this.fence = null;
    this.mode = 'ground';
    this.atLineStart = true;
    return true;
  }
  // Former history metadata sometimes reappears as an invented XML wrapper.
  // Discard the whole block, including nested commands. Keep only a partial
  // delimiter between chunks, never the (potentially large) discarded body.
          skipInvalidAction()          {
    const marker = /<\/?tf-action(?=[\s/>])/g.exec(this.buf);
    if (!marker) {
      this.buf = this.buf.slice(-'</tf-action'.length);
      return false;
    }
    this.buf = this.buf.slice(marker.index);
    const close = scanHeaderClose(this.buf);
    if (!close) return false;
    if (this.buf.startsWith('</')) this.invalidActionDepth--;
    else if (!close.selfClosing) this.invalidActionDepth++;
    this.buf = this.buf.slice(close.end + 1);
    if (!this.invalidActionDepth) this.mode = 'ground';
    return true;
  }

          stepHeader(events               )          {
    const close = scanHeaderClose(this.buf);
    if (!close) return false; // 等更多数据
    const raw = this.buf.slice(0, close.end + 1);
    this.buf = this.buf.slice(close.end + 1);
    this.mode = 'ground';
    if (/^<tf-action(?=[\s/>])/.test(raw)) {
      events.push({ type: 'malformed', raw, reason: 'invalid-action-wrapper' });
      if (!close.selfClosing) {
        this.mode = 'invalid-action';
        this.invalidActionDepth = 1;
      }
      return true;
    }

    // DSML 噪声（v0.3.1）：先于普通解析处理——`invoke name="tf-xxx" ...` 形态改写回
    // 等价 tf-* 头部（命令不丢）；其余包装行按 malformed 上报后丢弃（不进 prose）。
    if (isDsmlTag(raw)) {
      // v0.3.2：参数式 invoke → 进入块缓冲，按 parameter 归集属性。
      // 0.3.1 只认内联属性形态，parameter 子标签之间的值会作为 prose 泄漏（真机残片
      // `README.md r10` / `Get-ChildItem ... b902` 均由此产生）。
      // v0.4.2 补充：带内联属性的 invoke 同样缓冲（parseDsmlBlock 本就合并内联属性与
      // parameter——parameter 覆盖同名内联键）。此前内联属性走 parseDsmlHeader 进 body
      // 模式，非正文命令的 DSML 包装残片会被吞到流末才以 malformed 露出
      // （真机 session-8f22c7a0 step 2：三条闭合标签残片）。
      const dsml = parseDsmlTag(raw, close.selfClosing);
      // v0.6.3（R54-F）：**认不出命令名的 invoke 也要整块吞掉**。真机 lb2 第 1 步：
      // `<｜｜DSML｜｜ invoke name="tf-bash cmd">` + `<parameter name="cmd">…`——旧实现
      // 只在 commandName 合法时进块缓冲，这条走 malformed 分支丢弃开标签，随后 parameter
      // 的值作为普通正文泄漏（命令 0 执行、白烧一个请求）。进 dsml 模式后由 parseDsmlBlock
      // 以 dsml-unknown-invoke 记账并整块丢弃，正文不再被参数值污染。
      if (dsml !== null && dsml.name === 'invoke' && !dsml.closing && dsml.commandName === null) {
        this.dsmlBuf = raw;
        this.dsmlName = null;
        this.mode = 'dsml';
        return true;
      }
      if (
        dsml !== null
        // v0.4.2：自闭合 invoke（`.../>`）同样走缓冲——mangled name 抢救后属性齐全的
        // 自闭合调用照常发命令（parseDsmlBlock 的 selfClosing 分支立即 flush）。
        && dsml.name === 'invoke'
        && !dsml.closing
        && dsml.commandName !== null
      ) {
        this.dsmlBuf = raw;
        this.dsmlName = dsml.commandName;
        this.mode = 'dsml';
        return true;
      }
      // 0.6.2（110 题归因 P1，ISSUE-4）：DSML 包裹的**命令闭合标签**先归一——
      // 真机形态 `</｜｜DSML｜｜-write>` / `</｜｜DSML｜｜ write>`（v0.6.1 探针 seq 132）。
      // 归一成 stray-close-tag:tf-write 后交给 loop 的既有口径：本流已解析同名命令 =
      // 冗余闭合（只记账），未解析 = 一次定向纠错；绝不再笼统算 dsml-wrapper。
      const dsmlCloser = dsmlCloserTfName(raw);
      if (dsmlCloser !== null) {
        events.push({ type: 'malformed', raw, reason: `stray-close-tag:${dsmlCloser}` });
        return true;
      }
      const inline = parseDsmlHeader(raw, close.selfClosing);
      if (inline === null) {
        events.push({ type: 'malformed', raw, reason: 'dsml-wrapper' });
        return true;
      }
      const parsed = parseHeader(inline.synthetic);
      if ('error' in parsed || parsed.name === null) {
        events.push({ type: 'malformed', raw, reason: 'dsml-wrapper' });
        return true;
      }
      if (close.selfClosing) {
        this.emitCommand(events, parsed.name, parsed.attrs, parsed.dependsOn, undefined, raw);
      } else {
        this.bodyName = parsed.name;
        this.bodyAttrs = parsed.attrs;
        this.bodyDeps = parsed.dependsOn;
        this.bodyRawOpen = raw;
        this.bodyBuf = '';
        this.mode = 'body';
      }
      return true;
    }

    const parsed = parseHeader(raw);
    if ('error' in parsed) {
      events.push({ type: 'malformed', raw, reason: parsed.error });
      return true;
    }
    if (parsed.name === null) {
      // <tf- 前缀但命令名未知（probeTag 已判定 tf-unknown）
      events.push({ type: 'malformed', raw, reason: 'unknown-command' });
      return true;
    }
    if (close.selfClosing) {
      this.emitCommand(events, parsed.name, parsed.attrs, parsed.dependsOn, undefined, raw);
      return true;
    }
    // 配对形式打开：进入 body 模式（body 内容是否合法在闭合时判定）
    this.bodyName = parsed.name;
    this.bodyAttrs = parsed.attrs;
    this.bodyDeps = parsed.dependsOn;
    this.bodyRawOpen = raw;
    this.bodyBuf = '';
    this.mode = 'body';
    return true;
  }

          stepBody(events               )          {
    const name = this.bodyName ;
    const schema = COMMAND_SCHEMAS[name];
    const closeTag = `</${name}>`;
    // v0.4.0（自 0.3.3 回流）：闭合标签允许空白/属性——旧实现只认逐字 `</tf-write>`，
    // 模型写成 `</tf-write >` 或 `</tf-write path="x">` 时永远找不到闭合，整段正文缓冲到
    // 流末按 truncated 丢弃（用户侧就是"写到一半没了"，真机 session-d6cd0759）。
    const close = findBodyClose(name, this.buf);
    const closeIdx = close === null ? -1 : close.index;
    // v0.3.2：非正文命令的配对开标签（少写 '/'）不得吞掉后续输出——遇到下一个
    // `<tf-` / `</tf-` 即视为本命令结束，命令照常派发，剩余文本回到 ground 继续解析。
    // v0.4.2 补充：DSML 标签同样是边界（包装残片立即露出，不吞到流末）。
    if (!schema.hasBody) {
      // P8-r1（S2-4）：broker 关闭时不把 tf-on 段当透明——边界与 0.3.2 一致
      //（tf-on 内的 tf-* 标签会提前结束本命令，正文按 unexpected-body 归还）。
      const boundary = this.branchPrewrite
        ? findNonBodyBoundarySkipOn(this.buf)
        : findNonBodyBoundaryWithDsml(this.buf);
      if (boundary !== -1 && (closeIdx === -1 || boundary < closeIdx)) {
        const body = this.bodyBuf + this.buf.slice(0, boundary);
        const raw = this.bodyRawOpen + body;
        this.buf = this.buf.slice(boundary);
        this.mode = 'ground';
        const attrs = this.bodyAttrs ;
        const deps = this.bodyDeps ;
        this.bodyName = null;
        this.bodyAttrs = null;
        this.bodyDeps = null;
        this.bodyRawOpen = '';
        this.bodyBuf = '';
        // 0.5.4-P8（H2-⑩）：body 恰好是一个完整 tf-on 段（barrier 分支预写，嵌套形态）→
        // 提取为 cmd.on，命令照常发（不算 unexpected-body）。S2-4：关闭时不提取。
        const onFromBoundary = this.branchPrewrite ? tryExtractTfOnCommandBody(name, body) : null;
        if (onFromBoundary !== null) {
          this.emitCommand(events, name, attrs, deps, undefined, raw, onFromBoundary);
          return true;
        }
        if (body.trim() !== '') {
          events.push({ type: 'malformed', raw: body, reason: 'unexpected-body' });
          // 非正文命令后面的文本是模型 prose（不是命令输入）——归还正文，避免"输出变少"。
          events.push({ type: 'text', text: body });
        }
        this.emitCommand(events, name, attrs, deps, undefined, raw);
        return true;
      }
    }
    if (close === null) {
      // 闭合标签可能被拆在 chunk 边界上：扣留末尾若干字符。
      // v0.4.0（自 0.3.3 回流）：闭合标签允许空白/属性（</tf-write > / </tf-write path="x">），
      // 扣留窗口取 64 字符，避免跨 chunk 的带属性闭合被截断后整条正文按 truncated 丢弃。
      const keep = Math.min(Math.max(closeTag.length - 1, 64), this.buf.length);
      this.bodyBuf += this.buf.slice(0, this.buf.length - keep);
      this.buf = this.buf.slice(this.buf.length - keep);
      return false;
    }
    const body = this.bodyBuf + this.buf.slice(0, close.index);
    const raw = this.bodyRawOpen + body + this.buf.slice(close.index, close.end);
    this.buf = this.buf.slice(close.end);
    this.mode = 'ground';
    const attrs = this.bodyAttrs ;
    const deps = this.bodyDeps ;
    this.bodyName = null;
    this.bodyAttrs = null;
    this.bodyDeps = null;
    this.bodyRawOpen = '';
    this.bodyBuf = '';

    if (!schema.hasBody && body !== '') {
      // 非正文命令带正文：0.5.4-P8（H2-⑩）先尝试 tf-on 段提取（barrier 分支预写，
      // 嵌套形态 `<tf-bash ...><tf-on ...>...</tf-on></tf-bash>`）——提取成功且 body 除该段
      // 外无其它内容 → 命令照常发（附 cmd.on），不算 unexpected-body；
      // 否则维持现状：正文只记账不当作命令输入（命令仍有效，0.3.2 起不丢弃）。
      // S2-4：branchPrewrite 关闭时不提取（回到 0.3.2 的 unexpected-body 语义）。
      const onFromBody = this.branchPrewrite ? tryExtractTfOnCommandBody(name, body) : null;
      if (onFromBody !== null) {
        this.emitCommand(events, name, attrs, deps, undefined, raw, onFromBody);
        return true;
      }
      // v0.3.2 起不再丢弃命令——0.3.1 会整条判 malformed，模型侧表现为"命令没执行"。
      // 0.6.1 审计 P3：正文是模型 prose（不是命令输入），必须与"遇到下一个 tf 标签"
      // 的边界分支同口径归还，否则用户侧 assistant 正文变少、下一步 digest 也丢内容。
      events.push({ type: 'malformed', raw, reason: 'unexpected-body' });
      if (body.trim() !== '') events.push({ type: 'text', text: body });
      this.emitCommand(events, name, attrs, deps, undefined, raw);
      return true;
    }
    // 0.5.4-P8（H2-⑩）：tf-code 程序体内嵌 tf-on 段 → 剥离出 cmd.on（分支体不属于程序
    // 本身）；剥离后程序体首尾各去一个换行（与嵌套写法的换行习惯对齐）。无 tf-on 段时
    // 逐字节现状。
    let emittedBody = schema.hasBody ? body : undefined;
    // v0.6.3（成本轮）：正文类命令剥离开标签后的**一个**换行。模型普遍写成
    //   <tf-write path="a.txt">
    //   342
    //   </tf-write>
    // 旧语义把标签后的换行算进正文：文件变成 "\n342\n"（long-chain-14-2 五处
    // `b'\nitem,qty…'` / needle 的 `\n342`），模型再逐个 lstrip 返工。只剥一个，
    // 想写前导空行的模型仍可写两个换行。DSML parameter 路径早已同口径。
    if (emittedBody !== undefined
      && (name === 'tf-write' || name === 'tf-edit' || name === 'tf-append' || name === 'tf-code')) {
      emittedBody = emittedBody.replace(/^\r?\n/, '');
    }
    let emittedOn                                              ;
    if (this.branchPrewrite && name === 'tf-code' && emittedBody !== undefined) {
      const ext = extractTfOnFromBody(emittedBody);
      if (ext !== null) {
        emittedBody = (emittedBody.slice(0, ext.blockStart) + emittedBody.slice(ext.blockEnd))
          .replace(/^\r?\n/, '').replace(/\r?\n$/, '');
        emittedOn = { expect: ext.expect, body: ext.inner };
      }
    }
    this.emitCommand(events, name, attrs, deps, emittedBody, raw, emittedOn);
    return true;
  }

  /**
   * v0.3.2：DSML 参数式 invoke 块。缓冲到块闭合后一次性归集为命令：
   * 块内 `<｜｜DSML｜｜ parameter name="k">value</...>` 的 value 归入属性 k，
   * 不再作为 prose 泄漏；块内裸文本按命令正文处理（hasBody 命令）。
   */
          stepDsml(events               )          {
    if (this.buf !== '') {
      this.dsmlBuf += this.buf;
      this.buf = '';
    }
    const term = findDsmlInvokeEnd(this.dsmlBuf, this.dsmlName);
    if (term === null) return false;
    const block = this.dsmlBuf.slice(0, term.end);
    const rest = this.dsmlBuf.slice(term.end);
    const expected = this.dsmlName;
    this.dsmlBuf = '';
    this.dsmlName = null;
    this.mode = 'ground';
    this.buf = rest;
    const parsed = parseDsmlBlock(block, expected, { allowIncompleteBody: true });
    for (const bad of parsed.malformed) {
      events.push({ type: 'malformed', raw: bad.raw, reason: bad.reason });
    }
    for (const cmd of parsed.commands) {
      this.emitCommand(events, cmd.name, cmd.attrs, cmd.dependsOn, cmd.body, cmd.raw);
    }
    return true;
  }

  /**
   * 0.5.4-P8（H2-⑩）：tf-on 兄弟段模式——缓冲到 `</tf-on>` 闭合，一次性解析为 'on' 事件。
   * 头部不合法（缺 expect 等）按 malformed 记账丢弃，绝不作为 prose 泄漏。
   */
          stepOn(events               )          {
    this.onBuf += this.buf;
    this.buf = '';
    const close = this.onBuf.indexOf(TF_ON_CLOSE);
    // S3-12（P8-r1）：onBuf 无上限——模型一直不发 `</tf-on>` 时缓冲随流无限增长（内存面
    // 失控）。上限 8KB；但超限后**不能回 ground**（0.6.1 审计 P2：分支体后半段会被当普通
    // 命令执行），必须进入丢弃态持续吞到闭合标签。找不到闭合时只保留可能是闭合前缀的尾巴。
    if (close === -1) {
      if (this.onBuf.length <= TF_ON_BUF_MAX) return false;
      if (!this.onDiscarding) {
        events.push({ type: 'malformed', raw: this.onBuf.slice(0, 200), reason: 'tf-on-too-large' });
        this.onDiscarding = true;
      }
      this.onBuf = this.onBuf.slice(-(TF_ON_CLOSE.length - 1));
      return true;
    }
    const end = close + TF_ON_CLOSE.length;
    const block = this.onBuf.slice(0, end);
    const rest = this.onBuf.slice(end);
    this.onBuf = '';
    const discarding = this.onDiscarding;
    this.onDiscarding = false;
    const afterId = this.onAfterId;
    this.onAfterId = null;
    this.mode = 'ground';
    this.buf = rest;
    if (discarding) {
      // 超限后的闭合：整段已按 tf-on-too-large 记账，不再产出分支。
      return true;
    }
    if (block.length > TF_ON_BUF_MAX) {
      // 闭合落在同一 chunk 里也不能绕过上限：分支体过大同样整段丢弃（不让它执行）。
      events.push({ type: 'malformed', raw: block.slice(0, 200), reason: 'tf-on-too-large' });
      return true;
    }
    // P8-r1（S2-4）：分支预写关闭 → 不产出 'on' 事件（分支不附着、不执行），整段按
    // malformed 记账丢弃（reason 供驱动器落 tf-on-ignored 台账 + 告警）。绝不作为 prose 泄漏。
    if (!this.branchPrewrite) {
      events.push({ type: 'malformed', raw: block.slice(0, 200), reason: 'tf-on-disabled' });
      return true;
    }
    const parsed = parseTfOnBlock(block);
    if (parsed === null) {
      events.push({ type: 'malformed', raw: block.slice(0, 200), reason: 'bad-tf-on' });
      return true;
    }
    events.push({ type: 'on', expect: parsed.expect, body: parsed.inner, afterId });
    return true;
  }

          emitCommand(
    events               ,
    name               ,
    attrs                        ,
    deps                   ,
    body                    ,
    _raw        ,
    on                                   ,
  )       {
    // A standalone, unmatched DSML terminator sometimes leaks into an XML
    // write. Reject the ambiguous payload rather than silently editing it.
    // Native function arguments never pass through this text parser.
    if (name==='tf-write' && body && /(?:^|\n)[ \t]*<\/[｜|]+DSML[｜|]+\s+parameter\s*>\s*$/i.test(body)
        && !/<[｜|]+DSML[｜|]+\s+parameter\b/i.test(body)) {
      events.push({ type:'malformed',raw:'</DSML parameter>',reason:'dsml-invoke:unmatched-write-parameter' });
      return;
    }
    const seq = ++this.seqCounter;
    // v0.7.5：空/纯空白 id 必须回退自动 id。宿主 v4 校验要求 toolCallId/source.callId 非空；
    // 模型写 `id=""`（或仅空白）曾让空 id 直达 advertiseToolCalls/tool-call/tool/result，
    // 整条会话日志在下一步被判 corrupt，回合被 3 次流错误终止。
    let id = attrs['id'] ?? '';
    if (id.trim() === '') {
      do { id = this.nextAutoId?.() ?? `cmd${++this.autoIdCounter}`; } while (this.commands.has(id));
    }
    // 重复 id 不在 parser 层拦截（v0.2 起移交驱动器裁决）：同 id 同内容 = 幂等返回原回执，
    // 同 id 不同内容 = 拒绝换新 id，被拒命令可用原 id 修正重发（上游 ThinkFlow 分层语义：
    // "parser 仅在语义校验成功后登记 id"，id 幂等是 context/账本层职责）。
    const { id: _ignored, ...rest } = attrs;
    const command            = { name, id, attrs: rest, body, depends_on: deps, seq, ...(on === undefined ? {} : { on }) };
    this.commands.set(id, command);
    // H2-⑩：tf-on 兄弟段附着判据（最近一条闭合命令；仅 tf-bash/tf-code 可附）。
    this.lastCommandId = id;
    this.lastCommandName = name;
    events.push({ type: 'command', command });

    // 命令闭合后立即做环检测（depends_on 图只含已闭合命令）
    const cycle = this.findCycle();
    if (cycle) {
      const key = cycle.join('>');
      if (!this.emittedCycleKeys.has(key)) {
        this.emittedCycleKeys.add(key);
        events.push({ type: 'cycle', cycle });
      }
    }
  }

  /** 在已闭合命令的依赖图中找环（DFS 三色标记），返回路径 [a, ..., a] 或 null。 */
          findCycle()                           {
    const state = new Map                   ();
    const path           = [];
    let found                  = null;
    const dfs = (id        )       => {
      if (found) return;
      const st = state.get(id) ?? 0;
      if (st === 1) {
        found = [...path.slice(path.indexOf(id)), id];
        return;
      }
      if (st === 2) return;
      state.set(id, 1);
      path.push(id);
      for (const d of this.commands.get(id) .depends_on) {
        if (this.commands.has(d)) dfs(d);
        if (found) return;
      }
      path.pop();
      state.set(id, 2);
    };
    for (const id of this.commands.keys()) {
      if (found) break;
      dfs(id);
    }
    return found;
  }
}

// ---------------------------------------------------------------------------
// 围栏（0.5.1 / 2.1）
// ---------------------------------------------------------------------------

/**
 * 行首围栏开启判定。返回标记字符与长度（长度 ≥3）以及开启行的消费终点；
 * 'need-more' = 当前缓冲还不足以判定（只有 ≤3 个空格、或 <3 个同字符标记）；
 * null = 这一行不是围栏（普通正文）。
 *
 * 缩进规则对齐 CommonMark：0–3 个空格算围栏，4 个及以上是缩进代码块（不开启围栏）。
 * 反引号围栏的 info string 不得再含反引号（否则是行内代码的畸形写法，不当作围栏）。
 */
function matchFenceOpen(buf        )                                                                   {
  let i = 0;
  while (i < 3 && buf[i] === ' ') i += 1;
  if (i === buf.length) return 'need-more'; // 只有 ≤3 个空格：可能还在围栏缩进里
  const ch = buf[i];
  if (ch !== '`' && ch !== '~') return null;
  let j = i;
  while (buf[j] === ch) j += 1;
  const len = j - i;
  if (len < 3) {
    // 只有标记字符（可能还在跨 chunk 累积）→ 等更多数据；出现其它字符 → 不是围栏
    const rest = buf.slice(i);
    return /^[`~]*$/.test(rest) ? 'need-more' : null;
  }
  if (ch === '`') {
    // 反引号围栏的 info string 不允许含反引号——含了就是行内代码的畸形写法
    const lineEnd = buf.indexOf('\n', j);
    const info = lineEnd === -1 ? buf.slice(j) : buf.slice(j, lineEnd);
    if (info.includes('`')) return null;
  }
  return { ch, len, end: j };
}

/** Detect leaked call syntax in prose, respecting the same code fences as the stream parser. */
export function hasUnparsedInvoke(text        )          {
  if (!text.includes('<')) return false;
  let fence                    = null;
  for (const line of text.split('\n')) {
    if (fence !== null) {
      if (isFenceCloseLine(line, fence)) fence = null;
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened && opened !== 'need-more') {
      fence = opened;
      continue;
    }
    if (/^\s*<\s*(?:(?:[｜|]+DSML[｜|]*|dsml[_-]?)\s*)?(?:invoke|function_calls|tool_calls?)\b/i.test(line)
        || /\s<invoke\s+name\s*=/i.test(line)) return true;
  }
  return false;
}

/** 围栏内找闭合行：≤3 空格缩进 + 同标记字符 + 长度 ≥ 开启行 + 行内无其它字符。 */
function findFenceClose(buf        , fence            )                         {
  let pos = 0;
  for (;;) {
    const nl = buf.indexOf('\n', pos);
    if (nl === -1) return null; // 未完整行：等更多数据（可能正是被拆开的闭合行）
    const line = buf.slice(pos, nl);
    if (isFenceCloseLine(line, fence)) return { end: nl + 1 };
    pos = nl + 1;
  }
}

function isFenceCloseLine(line        , fence            )          {
  // 行尾可有 \r：CRLF 流的行切片（以 \n 为界）会留下 \r；不容忍会让围栏永不闭合，
  // 其后所有 tf-* 被当正文吞掉（0.6.1 审计 P1）。
  const m = /^( {0,3})([`~]+)[ \t]*\r?$/.exec(line);
  if (m === null) return false;
  // 0.6.0 复查修复（P2，CommonMark 闭合规则）：闭合行的标记串必须**全部**由开启字符构成——
  // 此前 [`~]+ 允许混合串（` ```~~~ ` 整行被一次吃掉判闭合），围栏提前关闭、其后本应
  // 受保护的 `<tf-*>` 被真实执行。现在逐字符校验与开启字符一致。
  const run = m[2] ;
  return run[0] === fence.ch && run.length >= fence.len && run.split('').every((c) => c === fence.ch);
}

/**
 * 扣留可能是"闭合行前缀"的尾巴（跨 chunk 的 ``` 不被提前当作正文发出）。
 * 只扣留最后一行里 ≤3 空格 + 同标记字符（可带尾随空白）的形态；其余一律放行。
 */
function fenceTailKeep(buf        , fence            )         {
  const nl = buf.lastIndexOf('\n');
  const tail = nl === -1 ? buf : buf.slice(nl + 1);
  if (tail === '') return 0;
  const m = /^ {0,3}([`~]*)[ \t]*\r?$/.exec(tail);
  if (m === null) return 0;
  const markers = m[1] ;
  if (markers !== '' && markers[0] !== fence.ch) return 0;
  if (markers.length > fence.len + 3) return 0; // 明显不是闭合行，别无限扣留
  return tail.length;
}

// ---------------------------------------------------------------------------
// 头部扫描与属性解析
// ---------------------------------------------------------------------------

function headerQuoteCloses(buf        , at        )          {
  const after = buf.slice(at + 1);
  return /^\s+[a-zA-Z][a-zA-Z0-9_-]*\s*=/.test(after)
    || /^\s*\/?>/.test(after)
    || after.trim() === '';
}

/**
 * 引号感知地找头部结束 '>'。
 * 属性值（如 cmd="a > b"）里的 '>' 不终止头部。返回 null 表示需要更多数据。
 */
function scanHeaderClose(buf        )                                               {
  // A malformed name="tf-bash cmd="..." lacks the name's closing quote.
  // Start the scanner at cmd's opening quote, otherwise 2>&1 ends the header early.
  const joined = /^<[｜|]+DSML[｜|]+\s+invoke\s+name="tf-bash\s+cmd\s*=\s*(?=["'])/.exec(buf);
  let quote = '';
  for (let i = joined?.[0].length ?? 1; i < buf.length; i++) {
    const ch = buf[i];
    if (quote) {
      if (ch === '\\' && buf[i+1] === quote && buf[i+2] !== '>' && buf[i+2] !== '/') { i++; continue; }
      if (ch === quote && headerQuoteCloses(buf, i)) quote = '';
      continue;
    }
    if (ch === '"' || (ch === "'" && /=\s*$/.test(buf.slice(0,i)))) {
      quote = ch;
    } else if (ch === '>') {
      return { end: i, selfClosing: buf[i - 1] === '/' };
    }
  }
  if (joined || quote === "'") return null;
  // v0.4.2：引号不成对（mangled DSML name 值，奇数个引号——真机 session-d6cd0759
  // seq 110）时严格扫描永不闭合，header 模式等死，整条命令在流末按 malformed 丢弃。
  // 退化通道：取**第一个**满足"前驱是 ""（属性收尾）或 /"（自闭合）"的 '>' 作为
  // 标签端界——不能取最后一个 '>'：mangled 开标签后面跟着命令正文（Python 代码含
  // '>'），取最后一个会把正文整段吞进标签再丢弃（真机 seq 104：整个 selfcheck 脚本
  // 被吞）。残片形态（无端界）仍返回 null 等更多数据；正常标签引号成对，严格扫描
  // 先行命中，退化通道不触发。
  for (let i = 1; i < buf.length; i++) {
    if (buf[i] !== '>') continue;
    const prev = buf[i - 1];
    if (prev === '"' || (prev === '/' && buf[i - 2] === '"')) {
      return { end: i, selfClosing: prev === '/' };
    }
  }
  return null;
}

/**
 * v0.4.0（自 0.3.3 回流）：正文/命令闭合标签查找（允许空白与属性）。
 *
 * 旧实现只认逐字 `</tf-write>`：模型写成 `</tf-write >` 或 `</tf-write path="x">` 时
 * 永远找不到闭合，整段正文缓冲到流末按 truncated 丢弃——用户侧就是"写到一半没了"。
 * 这里按标签名找起点，再用与 header 同一个引号感知扫描取端界：
 *   - 名字后必须是空白 / `>` / `/`（`</tf-writex>` 不算）；
 *   - 属性值里含 `>` 也不会截半；
 *   - 跨 chunk 未闭合返回 null（调用方扣留尾部继续等）。
 *
 * 返回 end = 闭合标签之后的切片终点（`</tf-write>` → index+11）。
 */
function findBodyClose(name        , buf        )                                        {
  const needle = `</${name}`;
  let from = 0;
  for (;;) {
    const index = buf.indexOf(needle, from);
    if (index === -1) return null;
    const next = buf[index + needle.length];
    if (next === undefined) return null; // 闭合标签被拆在 chunk 边界：等更多数据
    if (next === '>' || next === '/' || /\s/.test(next)) {
      const close = scanHeaderClose(buf.slice(index));
      if (close !== null) return { index, end: index + close.end + 1 };
    }
    from = index + needle.length;
  }
}

// ---------------------------------------------------------------------------
// DSML 噪声归一化（v0.3.1）
// ---------------------------------------------------------------------------

/** DSML 前缀：`<` 后跟全角竖线（U+FF5C）串 + `DSML` + 竖线串，或 ASCII 竖线变体
 *  `<|DSML|>`，或普通标签名变体 `<dsml_invoke ...>` / `<dsml-invoke ...>` /
 *  `<dsml_function_calls>`。0.6.2（110 题归因 P1，ISSUE-4）：还接受任何以竖线开头的
 *  特殊 token 包裹（如 `<｜tool▁calls▁begin｜>`）——协议里不存在以 `<｜` / `<|` 开头的
 *  合法命令，这些一律是噪声，不能作为 prose 泄漏。 */
const DSML_TAG_RE = /^<\/?(?:[｜|]|dsml[_-]?)/i;

/** 从 DSML / 特殊 token 包裹里剥出前缀之后的剩余段。返回 ok=false = 不是噪声标签。 */
function stripDsmlPrefix(inner        )                                {
  // `｜｜DSML｜｜` / `||DSML||` 形态（含单竖线）
  const named = /^(?:｜+DSML｜*|\|+DSML\|*)/i.exec(inner);
  if (named !== null) return { rest: inner.slice(named[0].length), ok: true };
  // `<dsml_invoke>` / `<dsml-invoke>` / `<dsml>` 形态
  const ascii = /^dsml[_-]?/i.exec(inner);
  if (ascii !== null) return { rest: inner.slice(ascii[0].length), ok: true };
  // 通用特殊 token 包裹：`｜tool▁calls▁begin｜` / `|tool_calls_begin|`
  const generic = /^[｜|]+([\s\S]*?)[｜|]*$/.exec(inner);
  if (generic !== null) return { rest: generic[1] , ok: true };
  return { rest: inner, ok: false };
}

/** 无引号/单引号属性值归一为双引号（模型偶尔写 `name=tf-read` / `id='r1'`）。
 *  引号感知：已加引号的值整段拷贝（值内的 `=` / 空格 / 引号不参与改写），
 *  只改「等号后紧跟非引号值」与单引号值，幂等。 */
function normalizeDsmlAttrs(segment        )         {
  let out = '';
  let i = 0;
  while (i < segment.length) {
    const m = /^([A-Za-z][A-Za-z0-9_-]*)\s*=\s*/.exec(segment.slice(i));
    if (m !== null) {
      const afterEq = i + m[0].length;
      const q = segment[afterEq];
      if (q === '"' || q === "'") {
        // Keep assignments inside a quoted cmd opaque (e.g. python -c \"x=[]; ...\").
        // Close only at a real attribute boundary. A backslash can escape a quote.
        let close = afterEq + 1;
        for (; close < segment.length; close++) {
          if (segment[close] === '\\' && close + 1 < segment.length) { close++; continue; }
          if (segment[close] !== q) continue;
          if (/^(?:\s*$|\s+[A-Za-z][\w-]*\s*=)/.test(segment.slice(close + 1))) break;
        }
        if (close === segment.length) return out + segment.slice(i);
        out += `${m[1]}="${segment.slice(afterEq + 1, close)}"`;
        i = close + 1;
        continue;
      }
      let j = afterEq;
      while (j < segment.length && !/[\s>/]/.test(segment[j] )) j += 1;
      out += `${m[1]}="${segment.slice(afterEq, j)}"`;
      i = j;
      continue;
    }
    out += segment[i] ;
    i += 1;
  }
  return out;
}

/** 判定一段头部原文是否是 DSML/特殊 token 噪声标签（probeTag 'dsml' 的闭合侧复核）。 */
function isDsmlTag(raw        )          {
  return DSML_TAG_RE.test(raw);
}

/** DSML 包裹的闭合标签若是已知 tf 命令（`</｜｜DSML｜｜-write>` / `</｜｜DSML｜｜ write>`），
 *  归一成对应 tf-* 名字；`calls` / `invoke` / `parameter` 等纯包装返回 null。 */
function dsmlCloserTfName(raw        )                {
  if (!/^<\//.test(raw)) return null;
  const inner = raw.slice(2).replace(/>$/, '');
  const stripped = stripDsmlPrefix(inner).rest;
  const m = /^\s*[-_\s]*([A-Za-z][A-Za-z0-9_-]*)/.exec(stripped);
  if (m === null) return null;
  const bare = m[1] .toLowerCase();
  const tf = bare.startsWith('tf-') ? bare : `tf-${bare}`;
  return COMMAND_NAMES.includes(tf                 ) ? tf : null;
}

/** 从孤立闭合标签原文取命令名（`</tf-bash>` → `tf-bash`；通配 `</tf-*>` → `tf-*`；
 *  半截标签 → `?`）。v0.4.0：名字字符集含 `*`——通配闭合也要如实进台账。 */
function closeTagName(raw        )         {
  const m = /^<\/\s*(tf-[a-z0-9*-]*)/.exec(raw);
  return m === null ? '?' : m[1] ;
}

/**
 * 尝试把 DSML 头部改写为等价 tf-* 头部。
 * 可改写形态：`<｜｜DSML｜｜ invoke name="tf-xxx" 其余属性/>`（或配对打开），
 * 属性值允许无引号/单引号（0.6.2 归一后再判定）——返回合成头部原文
 * （`<tf-xxx 其余属性...>`）；包装行（calls 等）与无法解析的
 * 属性段返回 null（调用方按 malformed 上报丢弃，绝不作为 prose 透传）。
 */
function parseDsmlHeader(raw        , selfClosing         )                               {
  // 去掉 '<' 与结尾 '>'（或 '/>'），取 DSML 前缀之后的剩余段
  let inner = raw.slice(1);
  if (selfClosing && inner.endsWith('/>')) inner = inner.slice(0, -2);
  else if (inner.endsWith('>')) inner = inner.slice(0, -1);
  const stripped = stripDsmlPrefix(inner);
  if (!stripped.ok) return null;
  const rest = stripped.rest.trim();
  // Some streams put an entire self-closing read in a top-level parameter.
  // Only accept the exact joined form. A real nested parameter, a missing ID
  // or any extra field stays on the regular DSML validation path.
  if (selfClosing && /^<[｜|]+DSML[｜|]+\s/.test(raw)) {
    const read = /^parameter\s+name="tf-read\s+path="([^"<>\r\n]+)"\s+id="([\w.:-]+)"$/.exec(rest);
    if (read && read[1] .trim()) return { synthetic: `<tf-read path="${read[1]}" id="${read[2]}"/>` };
  }
  const invoke = /^invoke\b([\s\S]*)$/i.exec(rest);
  if (invoke === null) return null;
  const attrsPart = normalizeDsmlAttrs(invoke[1] );
  const attrs = parseAttrPairs(attrsPart);
  const name = attrs['name'];
  if (name === undefined || !COMMAND_NAMES.includes(name                 )) return null;
  // 属性段归一后拼接：交 parseHeader 统一校验（值内 '>' 仍由引号感知扫描处理）
  return { synthetic: `<${name}${attrsPart}${selfClosing ? '/>' : '>'}` };
}

// ---------------------------------------------------------------------------
// DSML 参数式 invoke（v0.3.2）
// ---------------------------------------------------------------------------

                   
                                                      
               
                   
                       
                           
                                
                                        
                                    
 

/** 解析单个 DSML 标签原文（不含前后空白）。非 DSML 形态返回 null。 */
function parseDsmlTag(raw        , selfClosing         )                 {
  if (!isDsmlTag(raw)) return null;
  let inner = raw.slice(1);
  const closing = inner.startsWith('/');
  if (closing) inner = inner.slice(1);
  if (inner.endsWith('/>')) inner = inner.slice(0, -2);
  else if (inner.endsWith('>')) inner = inner.slice(0, -1);
  const stripped = stripDsmlPrefix(inner);
  if (!stripped.ok) return null;
  const m = /^\s*([a-zA-Z][a-zA-Z0-9_▁-]*)([\s\S]*)$/i.exec(stripped.rest);
  if (m === null) return null;
  const name = m[1] ;
  // v0.4.2：mangled name 值抢救——模型把全部属性塞进了 name 值且忘了闭引号
  // （真机 session-d6cd0759 seq 110：`name="tf-peek handle="obs:bash:b3@v1"
  //  from_line="1" to_line="30" id="p3"/>`——整条 peek 丢失）。name 值以合法
  //  tf-* 命令名开头且带空格时，把 "name=\"tf-xxx " 改写为 "name=\"tf-xxx\" "，
  //  余段还原为正常属性对（引号结构本就完好）。
  // 0.6.2（ISSUE-4）：先归一单引号/无引号属性值，再走既有引号结构抢救。
  const separated = m[2] .replace(/^(\s*name="tf-bash)\s+(?=cmd\s*=\s*["'])/, '$1" ');
  let attrSegment = normalizeDsmlAttrs(separated);
  const nameAttr = /\sname\s*=\s*"(tf-[a-z]+)\s+/.exec(attrSegment);
  if (nameAttr !== null && COMMAND_NAMES.includes(nameAttr[1]                 )) {
    attrSegment = attrSegment.replace(nameAttr[0], ` name="${nameAttr[1]}" `);
  }
  const attrs = parseAttrPairs(attrSegment);
  const commandName = attrs['name'] !== undefined && COMMAND_NAMES.includes(attrs['name']                 )
    ? (attrs['name']                 )
    : null;
  return { name, closing, selfClosing, attrs, commandName };
}

/** v0.4.2：属性值的 XML 实体解码。模型带 XML 习惯输出属性（真机 session-8f22c7a0
 *  step 5：`cmd="... Write-Output &quot;EXIT=$LASTEXITCODE&quot;"`——实体原样进了
 *  PowerShell，命令解析报错，白白烧一步）。只解码有界实体集 + 数字引用；`&` 本身
 *  不在实体里的原样保留（不猜）。单遍替换：&amp;quot; 还原为 &quot; 不二次展开。 */
function decodeXmlEntities(value        )         {
  // 0.6.1 审计 P3：必须**单遍**扫描。旧实现先整体替换命名实体、再对结果跑数字引用，
  // `&amp;#65;`（字面 `&#65;`）会被二次解码成 `A`。单个正则一次吃掉实体即可。
  return value.replace(/&(lt|gt|quot|apos|amp);|&#x([0-9a-fA-F]+);|&#(\d+);/g,
    (whole        , name                    , hex                    , dec                    ) => {
      if (hex !== undefined) return safeCodePoint(whole, parseInt(hex, 16));
      if (dec !== undefined) return safeCodePoint(whole, parseInt(dec, 10));
      switch (name) {
        case 'lt': return '<';
        case 'gt': return '>';
        case 'quot': return '"';
        case 'apos': return '\'';
        default: return '&';
      }
    });
}

function safeCodePoint(raw        , code        )         {
  return Number.isFinite(code) && code >= 0 && code <= 0x10FFFF && !(code >= 0xD800 && code <= 0xDFFF)
    ? String.fromCodePoint(code)
    : raw;
}

/** 从 `k="v" k2="v2"` 属性段提取键值（引号内允许 '>'；重复键后者覆盖，交由 schema 兜底）。 */
function parseAttrPairs(segment        )                         {
  const attrs                         = {};
  const re = /([a-zA-Z][a-zA-Z0-9_-]*)\s*=\s*"/g;
  let m                        ;
  while ((m = re.exec(segment)) !== null) {
    // v0.4.2：与 parseHeader 同款的内嵌引号容忍扫描。valueStart 是**绝对**下标
    // （m.index + m[0].length）——用相对偏移会把搜索起点挪回段首，re.lastIndex
    // 不前进 = 零进度死循环。
    const valueStart = m.index + m[0].length;
    let value = '';
    let next = valueStart;
    for (let q = segment.indexOf('"', valueStart); q !== -1; q = segment.indexOf('"', q + 1)) {
      const after = segment.slice(q + 1);
      if (/^\s+[a-zA-Z][a-zA-Z0-9_-]*\s*=/.test(after) || /^\/?>/.test(after) || after.trim() === '') {
        value = segment.slice(valueStart, q);
        next = q + 1;
        break;
      }
    }
    if (next === valueStart) {
      // 没找到合法闭引号：退化取到段尾（DSML 开标签段以标签结尾界定，段尾即值尾）。
      value = segment.slice(valueStart);
      next = segment.length;
    }
    attrs[m[1] ] = decodeXmlEntities(value);
    re.lastIndex = Math.max(next, m.index + m[0].length + 1);
  }
  return attrs;
}

/**
 * 非正文命令配对开标签的恢复边界（基础版，仅 tf 标签）：下一个 `<tf-` / `</tf-` 的
 * 位置（-1 = 没有）。DSML 块缓冲的消费（findDsmlInvokeEnd）也用它——缓冲块内部的
 * DSML 标签属于块本身，绝不能当边界（否则 `<｜` 即块结束 = 解析死循环）。
 */
function findNonBodyBoundary(buf        )         {
  const a = buf.indexOf('<tf-');
  const b = buf.indexOf('</tf-');
  if (a === -1) return b;
  if (b === -1) return a;
  return Math.min(a, b);
}

/**
 * v0.4.2：body 模式的扩展边界（tf 标签 + DSML 标签）。只在 stepBody 的非正文分支
 * 使用——真机（session-8f22c7a0 step 2）里 DSML invoke 走完内联路径后，parameter/
 * invoke/closes 包装残片被 body 模式整体吞掉、到流末才以 malformed 露出；DSML 标签
 * 出现即视为本命令结束（残片按既有 malformed 纪律处理，绝不作为 prose 透传）。
 */
function findNonBodyBoundaryWithDsml(buf        )         {
  const base = findNonBodyBoundary(buf);
  const c = buf.indexOf('<｜');
  const d = buf.indexOf('</｜');
  let min = base;
  for (const v of [c, d]) {
    if (v === -1) continue;
    if (min === -1 || v < min) min = v;
  }
  return min;
}

// ---------------------------------------------------------------------------
// 0.5.4-P8（H2-⑩）：tf-on 分支段（barrier 命令 tf-bash / tf-code 可附）
// ---------------------------------------------------------------------------

/** `<tf-on` 开头且后跟空白 / '>' / '/'（完整开标签起始，与 prose 里的 `<tf-onx` 区分）。 */
function findTfOnStart(s        , from = 0)         {
  let at = s.indexOf('<tf-on', from);
  while (at !== -1) {
    const next = s[at + 6];
    if (next === undefined) return -1;
    if (next === '>' || next === '/' || /\s/.test(next)) return at;
    at = s.indexOf('<tf-on', at + 6);
  }
  return -1;
}

/** tf-on 段结束位置（`</tf-on>` 之后的切片终点）；未闭合返回 -1。 */
function tfOnSpanEnd(buf        , at        )         {
  const close = buf.indexOf('</tf-on>', at);
  if (close === -1) return -1;
  return close + '</tf-on>'.length;
}

/**
 * 非正文命令的边界查找（H2-⑩ 扩展版）：在既有 tf/DSML 边界之上，把**完整**的
 * `<tf-on ...>...</tf-on>` 段视为透明（跨过去继续找）——嵌套形态
 * `<tf-bash ...><tf-on ...>...<tf-write .../>...</tf-on></tf-bash>` 的分支体内含
 * tf-* 标签，不能被当成边界提前截断。段未闭合 → 返回 -1（body 模式继续缓冲等闭合）。
 */
function findNonBodyBoundarySkipOn(buf        )         {
  let pos = 0;
  for (;;) {
    const base = findNonBodyBoundaryWithDsml(buf.slice(pos));
    const baseAbs = base === -1 ? -1 : pos + base;
    const onAt = findTfOnStart(buf, pos);
    if (onAt === -1) return baseAbs;
    if (baseAbs !== -1 && baseAbs < onAt) return baseAbs;
    const spanEnd = tfOnSpanEnd(buf, onAt);
    if (spanEnd === -1) return -1; // tf-on 未闭合：等更多数据（不把半截分支当边界）
    pos = spanEnd;
  }
}

/** 解析一个完整 tf-on 块（`<tf-on ...>...</tf-on>`）；缺 expect 或头不合法返回 null。 */
function parseTfOnBlock(block        )                                           {
  const close = scanHeaderClose(block);
  if (close === null) return null;
  const header = block.slice(0, close.end + 1);
  if (!/^<tf-on(?=[\s/>])/.test(header)) return null;
  const innerEnd = block.length - '</tf-on>'.length;
  if (innerEnd < close.end + 1) return null;
  const attrs = parseAttrPairs(header.slice(1));
  const expect = attrs['expect'];
  if (expect === undefined || expect === '') return null;
  return { expect, inner: block.slice(close.end + 1, innerEnd) };
}

/**
 * 在任意正文（tf-code 程序体 / tf-bash 的误配对正文）里找第一个完整 tf-on 段。
 * 返回段跨度与解析结果；找不到 / 未闭合 / 头不合法返回 null（调用方维持现状语义）。
 */
function extractTfOnFromBody(body        )                                                                                 {
  const at = findTfOnStart(body);
  if (at === -1) return null;
  const spanEnd = tfOnSpanEnd(body, at);
  if (spanEnd === -1) return null;
  const parsed = parseTfOnBlock(body.slice(at, spanEnd));
  if (parsed === null) return null;
  return { expect: parsed.expect, inner: parsed.inner, blockStart: at, blockEnd: spanEnd };
}

/**
 * tf-bash（非正文命令）的 body 通路：body 恰好是一个完整 tf-on 段（允许首尾空白）时
 * 返回分支规格，否则返回 null（调用方维持 unexpected-body 现状）。
 */
function tryExtractTfOnCommandBody(name               , body        )                                          {
  if (name !== 'tf-bash' && name !== 'tf-code') return null;
  const ext = extractTfOnFromBody(body);
  if (ext === null) return null;
  if (body.slice(0, ext.blockStart).trim() !== '' || body.slice(ext.blockEnd).trim() !== '') return null;
  return { expect: ext.expect, body: ext.inner };
}

/** DSML 段结束位置（含结束标签本身）：`</invoke>` / `</tf-name>` / （非正文）下一个 tf 标签。 */
function findDsmlInvokeEnd(buf        , name                      )                         {
  // v0.4.2：缓冲分支现也接收**自闭合** invoke（mangled name 抢救后的形态）——开标签
  // 自身以 `/>` 结束时它就是块尾。end 约定 = 切片**含端点**（+1 跨过 `>` 本身，
  // 与 invokeClose/tagClose 分支的"一次过闭合标签"约定一致）。
  // 0.6.2（ISSUE-4）：ASCII 竖线变体 `<|DSML| invoke .../>` 同样识别为自闭合块尾。
  const selfEnd = scanHeaderClose(buf);
  if (selfEnd !== null && selfEnd.selfClosing && /^\s*<\s*(?:[｜|]+\s*DSML\s*[｜|]*|dsml[_-]?)\s*invoke\b/i.test(buf)) {
    return { end: selfEnd.end + 1 };
  }
  let end = -1;
  const invokeClose = /<\/\s*(?:[｜|]+\s*DSML\s*[｜|]*|dsml[_-]?)\s*invoke\s*>/gi;
  const m = invokeClose.exec(buf);
  if (m !== null) end = m.index + m[0].length;
  if (name === null && RAW_BASH_HEAD.test(buf)) {
    const closer = buf.indexOf('</tf-bash>');
    if (closer !== -1 && (end === -1 || closer < end)) end = closer + '</tf-bash>'.length;
  }
  if (name !== null) {
    // v0.4.0（自 0.3.3 回流）：闭合标签允许空白/属性（`</tf-write >` / `</tf-write path="x">`）。
    const tagClose = findBodyClose(name, buf);
    if (tagClose !== null && (end === -1 || tagClose.end < end)) {
      end = tagClose.end;
    }
    if (!COMMAND_SCHEMAS[name].hasBody) {
      if (tagClose !== null) {
        // v0.6.3（成本轮）：非正文命令以自身闭合标签收尾时（DSML invoke + `</tf-peek>`），
        // 把闭合标签**包含在块内**，由 parseDsmlBlock 剥掉；否则块在 `</tf-` 处截断，
        // 闭合标签会作为 stray-close-tag 再报一次（55085 step3：peek 三连 fault 之一）。
        if (end === -1) end = tagClose.end;
      } else {
        const boundary = findNonBodyBoundary(buf);
        if (boundary !== -1) {
          // v0.6.3（成本轮）：流式分片时闭合标签可能只到了一半（`</tf-pee`）——
          // 此时不能把块截在边界上，否则命令先发、完整闭合标签随后再以
          // stray-close-tag 报一次（真机 peek 的第三条 fault）。
          const tail = buf.slice(boundary);
          if (!tail.includes('>') && /^<\/\s*tf-[a-z0-9*-]*$/i.test(tail)) return null;
          if (end === -1 || boundary < end) end = boundary;
        }
      }
    }
  }
  return end === -1 ? null : { end };
}

// Some models combine the tool name and its only argument in name="tf-bash cmd".
// Only complete, explicitly marked raw text calls. A bare name without id and
// without the DSML string marker is ambiguous. Never repair a partial stream.
const RAW_BASH_HEAD = /^<([｜|]+DSML[｜|]+)\s+invoke\s+name="tf-bash cmd"\s+(?:id="([\w.:-]{1,128})"(?:\s+depends_on="([\w.,: -]{1,512})")?|string="true")\s*>/;
function explicitBashBody(block        )                     {
  const head = RAW_BASH_HEAD.exec(block);
  if (!head) return null;
  const close = /(?:<\/([｜|]+DSML[｜|]+)\s+invoke\s*>|<\/tf-bash>)$/.exec(block);
  if (!close || (close[1] && close[1] !== head[1])) return null;
  // A marker-only call has no explicit id. Require the exact paired DSML closer.
  if (!head[2] && !close[1]) return null;
  const cmd = trimParamValue(block.slice(head[0].length, close.index));
  if (!cmd.trim() || /[\u0000]|<\/?\s*(?:[｜|]+DSML|dsml[_-]|tf-|invoke\b|parameter\b|calls\b)/i.test(cmd)) return null;
  const attrs                         = { cmd };
  if (head[2]) attrs['id'] = head[2];
  if (head[3]) attrs['depends_on'] = head[3];
  const checked = validateCommandAttrs('tf-bash',attrs);
  return 'error' in checked ? null : {name:'tf-bash',...checked,raw:block};
}

                       
                      
                                
                               
                
              
 

                
                                              
                                   

/** 把 DSML 块切成「DSML 标签 / 文本」两类 token；非 DSML 的 '<' 留在文本里。 */
function tokenizeDsmlBlock(block        )              {
  const out              = [];
  let i = 0;
  while (i < block.length) {
    const lt = block.indexOf('<', i);
    if (lt === -1) {
      out.push({ kind: 'text', text: block.slice(i) });
      break;
    }
    if (lt > i) out.push({ kind: 'text', text: block.slice(i, lt) });
    const after = block.slice(lt);
    // v0.6.3（成本轮）：DSML invoke 内的 parameter 允许写成**无 DSML 前缀**的
    // `<parameter name="handle">…</parameter>`。真机（55085 step3）：
    //   <｜｜DSML｜｜ invoke name="tf-peek">
    //   <parameter name="handle">obs:bash:b1@v1</parameter>…
    // 旧 tokenizer 只认 `｜`/`dsml_` 前缀，parameter 被当正文 → peek 缺 handle 被丢弃，
    // 模型只好写脚本重跑（该题 374% lean 的直接起点）。
    const bareParam = /^<(\/?)parameter(?=[\s/>])/i.exec(after);
    if (bareParam !== null) {
      const close = scanHeaderClose(after);
      if (close === null) {
        out.push({ kind: 'text', text: after });
        break;
      }
      const raw = after.slice(0, close.end + 1);
      const closing = bareParam[1] === '/';
      // 去掉 `<`、可选的 `/`、标签名与结尾的 `/>`（或 `>`），剩余段交给属性解析
      let attrsPart = raw.slice(1);
      if (attrsPart.startsWith('/')) attrsPart = attrsPart.slice(1);
      attrsPart = attrsPart.slice('parameter'.length);
      if (close.selfClosing && attrsPart.endsWith('/>')) attrsPart = attrsPart.slice(0, -2);
      else if (attrsPart.endsWith('>')) attrsPart = attrsPart.slice(0, -1);
      out.push({
        kind: 'tag',
        tag: {
          name: 'parameter',
          closing,
          selfClosing: close.selfClosing,
          attrs: closing ? {} : parseAttrPairs(attrsPart),
          commandName: null,
        },
        raw,
      });
      i = lt + close.end + 1;
      continue;
    }
    if (!/^<\/?(?:[｜|]|dsml[_-]?)/i.test(after)) {
      out.push({ kind: 'text', text: '<' });
      i = lt + 1;
      continue;
    }
    const close = scanHeaderClose(after);
    if (close === null) {
      out.push({ kind: 'text', text: after });
      break;
    }
    const raw = after.slice(0, close.end + 1);
    const tag = parseDsmlTag(raw, close.selfClosing);
    if (tag === null) out.push({ kind: 'text', text: raw });
    else out.push({ kind: 'tag', tag, raw });
    i = lt + close.end + 1;
  }
  return out;
}

/**
 * 解析一个 DSML invoke 块（可能含 parameter 子标签）。
 *
 * - `parameter name="k"` 的标签间文本 → 属性 k（多行原样，去掉首尾各一个换行）；
 * - 正文类参数（content/body/code/text）→ 命令 body（hasBody 命令）；
 * - 块内裸文本 → hasBody 命令的 body；tf-final 无 summary 时兜底为最终答案；
 * - 非正文命令带正文 → malformed(unexpected-body) 但命令仍发（不丢工作）；
 * - `allowIncompleteBody=false` 时，未闭合的正文命令不回放（避免写半截文件）。
 */
function parseDsmlBlock(
  block        ,
  expected                      ,
  opts                                  ,
)                                                                                 {
  if (expected === null && opts.allowIncompleteBody) {
    const recovered = explicitBashBody(block);
    if (recovered) return {commands:[recovered],malformed:[]};
  }
  const commands                = [];
  const malformed                                         = [];
  let cur   
                               
                                  
                 
                                   
                            
                             
                       
                
                      
           = null;

  const flush = (complete         )       => {
    if (cur === null) return;
    const item = cur;
    cur = null;
    if (item.paramName !== null) item.params[item.paramName] = trimParamValue(item.paramValue);
    const name = item.name ?? expected;
    if (name === null) {
      malformed.push({ raw: item.raw, reason: 'dsml-unknown-invoke' });
      return;
    }
    const schema = COMMAND_SCHEMAS[name];
    const attrs                         = { ...item.attrs };
    const bodyKeys = ['content', 'body', 'code', 'text'];
    let bodyFromParam                    ;
    if (name === 'tf-write') {
      // A host-style write may use file_path and content. Do not silently drop
      // payloads, accept duplicate sources, or invent an empty file from a path.
      const inline = bodyKeys.filter(key => Object.hasOwn(attrs, key));
      const params = bodyKeys.filter(key => Object.hasOwn(item.params, key));
      if (item.ambiguousParam || item.paramName !== null || inline.length + params.length > 1
        || (inline.length + params.length > 0 && item.text.replace(/<\/tf-write\s*>\s*$/, '').trim() !== '')) {
        malformed.push({ raw: item.raw, reason: 'dsml-invoke:ambiguous-write' });
        return;
      }
      if (inline.length === 1) {
        bodyFromParam = attrs[inline[0] ];
        delete attrs[inline[0] ];
      }
    }
    for (const key of bodyKeys) {
      if (item.params[key] !== undefined) {
        bodyFromParam = item.params[key];
        delete item.params[key];
      }
    }
    for (const [k, v] of Object.entries(item.params)) attrs[k] = v;
    // DeepSeek occasionally uses the host parameter name in a tf-* invoke.
    // Normalize only complete, unambiguous calls, before normal schema validation.
    const alias = name === 'tf-bash' ? ['command', 'cmd']         
      : name === 'tf-read' || name === 'tf-write' ? ['file_path', 'path']          : null;
    if (alias && Object.hasOwn(attrs, alias[0])) {
      const [from, to] = alias;
      const allowed = new Set([...COMMON_ATTRS, ...schema.required, ...schema.optional, from]);
      if (!complete || item.ambiguousParam || Object.keys(attrs).some(key => !allowed.has(key))
        || !attrs[from]?.trim() || (attrs[to] !== undefined && attrs[to] !== attrs[from])
        || item.paramName !== null || (name !== 'tf-write' && (bodyFromParam !== undefined || item.text.trim() !== ''))) {
        malformed.push({ raw: item.raw, reason: 'dsml-invoke:ambiguous-' + to });
        return;
      }
      attrs[to] = attrs[from];
      delete attrs[from];
    }
    if (!complete && schema.hasBody && !opts.allowIncompleteBody) {
      malformed.push({ raw: item.raw + item.text, reason: 'unclosed-dsml-body' });
      return;
    }
    let body                    ;
    if (schema.hasBody) {
      // v0.4.2：块以命令自身的配对闭合（</name>）终止时，闭合标签会被 tokenizer 当作
      // 块内文本累积——剥掉尾部闭合，正文才干净（与 body 模式的消费语义一致）。
      // v0.4.0（自 0.3.3 回流）：闭合允许空白/属性（`</tf-write >` / `</tf-write path="x">`）。
      let text = item.text;
      if (bodyFromParam === undefined) {
        const tailClose = new RegExp(`<\\/${name}\\s*(\\s[^>]*)?>\\s*$`).exec(text);
        if (tailClose !== null) text = text.slice(0, tailClose.index);
      }
      body = bodyFromParam ?? text.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
      if (name === 'tf-write' && bodyFromParam === undefined && !body.trim()) {
        malformed.push({ raw: item.raw, reason: 'dsml-invoke:missing-write-body' });
        return;
      }
    } else {
      // v0.6.3（成本轮）：非正文命令的尾闭合可能已被 findDsmlInvokeEnd 包含进块
      //（DSML invoke + `</tf-peek>`）——先剥掉，避免误报 unexpected-body。
      let text = item.text;
      const tailClose = new RegExp(`<\\/${name}\\s*(\\s[^>]*)?>\\s*$`).exec(text);
      if (tailClose !== null) text = text.slice(0, tailClose.index);
      if (bodyFromParam !== undefined || text.trim() !== '') {
        malformed.push({ raw: item.raw + text, reason: 'unexpected-body' });
        if (name === 'tf-final' && attrs['summary'] === undefined) {
          attrs['summary'] = (bodyFromParam ?? text).trim();
        }
      }
    }
    const validated = validateCommandAttrs(name, attrs);
    if ('error' in validated) {
      malformed.push({ raw: item.raw, reason: `dsml-invoke:${validated.error}` });
      return;
    }
    commands.push({ name, attrs: validated.attrs, dependsOn: validated.dependsOn, body, raw: item.raw });
  };

  for (const token of tokenizeDsmlBlock(block)) {
    if (token.kind === 'text') {
      if (cur === null) {
        if (token.text.trim() !== '') malformed.push({ raw: token.text, reason: 'dsml-text' });
        continue;
      }
      if (cur.paramName !== null) cur.paramValue += token.text;
      else cur.text += token.text;
      continue;
    }
    const tag = token.tag;
    if (tag.name === 'calls') continue;
    if (tag.name === 'invoke') {
      if (tag.closing) {
        flush(true);
        continue;
      }
      flush(true);
      if (tag.commandName === null) {
        malformed.push({ raw: token.raw, reason: 'dsml-unknown-invoke' });
        continue;
      }
      const { name: _n, ...rest } = tag.attrs;
      cur = {
        name: tag.commandName,
        attrs: rest,
        text: '',
        params: Object.create(null),
        ambiguousParam: false,
        paramName: null,
        paramValue: '',
        raw: token.raw,
        complete: false,
      };
      if (tag.selfClosing) flush(true);
      continue;
    }
    if (tag.name === 'parameter') {
      if (tag.closing) {
        if (cur !== null && cur.paramName !== null) {
          cur.params[cur.paramName] = trimParamValue(cur.paramValue);
          cur.paramName = null;
          cur.paramValue = '';
        }
        continue;
      }
      if (cur === null) {
        malformed.push({ raw: token.raw, reason: 'dsml-stray-parameter' });
        continue;
      }
      const key = tag.attrs['name'];
      if (key === undefined) {
        malformed.push({ raw: token.raw, reason: 'dsml-parameter-without-name' });
        continue;
      }
      if (cur.paramName !== null || Object.hasOwn(cur.params, key) || Object.hasOwn(cur.attrs, key)) {
        cur.ambiguousParam = true;
      }
      cur.paramName = key;
      cur.paramValue = '';
      if (tag.selfClosing) {
        cur.params[key] = '';
        cur.paramName = null;
      }
      continue;
    }
    malformed.push({ raw: token.raw, reason: `dsml-unknown-tag:${tag.name}` });
  }
  flush(false);
  return { commands, malformed };
}

/** parameter 值：去掉首尾各一个换行（模型习惯把值写在标签下一行）。 */
function trimParamValue(value        )         {
  return value.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
}

/** 属性 schema 校验（parseHeader 与 DSML 块共用；校验失败返回结构化 error）。 */
function validateCommandAttrs(
  name               ,
  attrs                        ,
)                                                                                      {
  const schema = COMMAND_SCHEMAS[name];
  const allowed = new Set([...COMMON_ATTRS, ...schema.required, ...schema.optional]);
  // v0.4.2：未知属性**降级丢弃**而不是拒整条命令（真机 session-ec100f8a seq 91：
  // 模型写 `lines="1-20"`（schema 是 from_line/to_line），旧实现把整条 tf-peek 拒掉）。
  // `lines="N-M"` 识别为 from_line/to_line 的习惯写法并归一；其余未知属性原样丢弃。
  // 必需属性缺失仍然拒（缺 path 的 write 不能猜）。
  const kept                         = {};
  for (const key of Object.keys(attrs)) {
    if (!allowed.has(key)) continue;
    kept[key] = attrs[key] ;
  }
  // v0.7.5：id 归一——去首尾空白；空/纯空白视为未提供（emitCommand 回退唯一自动 id），
  // 绝不让空 toolCallId 进入会话工具生命周期。
  if (kept['id'] !== undefined) {
    const normalizedId = kept['id'].trim();
    if (normalizedId === '') delete kept['id'];
    else kept['id'] = normalizedId;
  }
  const lines = attrs['lines'];
  if (lines !== undefined && (name === 'tf-peek' || name === 'tf-read')) {
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(lines);
    if (range !== null) {
      if (kept['from_line'] === undefined) kept['from_line'] = range[1] ;
      if (kept['to_line'] === undefined) kept['to_line'] = range[2] ;
    }
  }
  for (const req of schema.required) {
    if (kept[req] === undefined) return { error: `missing-attribute:${req}` };
  }
  for (const key of ['from_line', 'to_line']) {
    if (kept[key] !== undefined && !/^\d+$/.test(kept[key])) {
      return { error: `bad-integer-attribute:${key}` };
    }
  }
  return { attrs: kept, dependsOn: buildDependsOn(kept) };
}

/** depends_on：逗号分隔，去空、去重、保序。 */
function buildDependsOn(attrs                        )           {
  const dependsOn           = [];
  if (attrs['depends_on'] === undefined) return dependsOn;
  const seen = new Set        ();
  for (const part of attrs['depends_on'].split(',')) {
    const d = part.trim();
    if (d === '' || seen.has(d)) continue;
    seen.add(d);
    dependsOn.push(d);
  }
  return dependsOn;
}

                  
                                                                                        
                                                                               
                      

/**
 * 无引号属性值的**安全键**白名单（v0.6.3）。
 *
 * 实测来源（dsh-bench office-ssb-55085 思考链）：模型写出
 *   `<tf-peek handle=obs:bash:b5@v1 from_line=1 to_line=107 id="p1"/>`
 * ——handle 未加引号，`parseAttrs` 只接受 `key="..."`，直接返回
 * `bad-attribute-syntax:handle=obs:bash:b5@v`。该题共 36 次 malformed-command、
 * 70 处 `&lt;tf-`；每次 fault 注入约 230 字符并诱发重试，最终模型把回执块当模板
 * 续写 57k 字符伪造回执——本轮最大的单点输出浪费。
 *
 * 只对「值无空格、且语义不敏感」的安全键放宽：这些键都是标识符/整数型
 * （句柄、命令 id、行号、偏移、条数），无引号被截断也不会改变语义。
 * cmd/path/pattern/正文等含空格或语义敏感的键**仍要求引号**——无引号值会在
 * 第一个空白处截断，半截命令被执行比直接报错更危险（如 `cmd=echo hi` 只剩 `echo`）。
 */
const SAFE_UNQUOTED_ATTR_KEYS                      = new Set([
  'handle', 'id', 'from_line', 'to_line', 'offset', 'limit', 'offset_chars', 'limit_chars',
]);

/**
 * 解析头部原文（形如 `<tf-read path="a.ts" id="r1"/>`）。
 * 自闭合与否由调用方判定，这里只取名字与属性；schema 校验失败返回 error。
 */
function parseHeader(raw        )              {
  // 去掉 '<'、结尾的 '>' 或 '/>'
  let inner = raw.slice(1);
  if (inner.endsWith('/>')) inner = inner.slice(0, -2);
  else if (inner.endsWith('>')) inner = inner.slice(0, -1);

  const nameMatch = inner.match(/^tf-[a-z]+/);
  if (!nameMatch) return { error: 'bad-command-name' };
  const nameCandidate = nameMatch[0];
  const known = COMMAND_NAMES.find((n) => n === nameCandidate) ?? null;

  let rest = inner.slice(nameCandidate.length);
  const attrs                         = {};
  for (;;) {
    const ws = rest.match(/^\s+/);
    if (ws) {
      rest = rest.slice(ws[0].length);
      continue;
    }
    if (rest === '') break;
    // v0.6.3：安全键的无引号属性值（`handle=obs:bash:b5@v1`）。必须在引号分支**之前**
    // 尝试；值字符类排除空白与 `"'`<>`，因此 `from_line=1 to_line=107` 逐对切分、
    // 自闭合 `/>` 与 `>` 也不会被吞进值里（parseHeader 已先剥离尾部 `/>`/`>`）。
    // 非安全键不匹配此分支，仍落到下面 `key="..."` 的判定（cmd 等写法不变）。
    const unquoted = rest.match(/^([a-zA-Z][a-zA-Z0-9_-]*)\s*=\s*([^\s"'`<>]+)/);
    if (unquoted !== null && SAFE_UNQUOTED_ATTR_KEYS.has(unquoted[1] )) {
      const key = unquoted[1] ;
      if (key in attrs) return { error: `duplicate-attribute:${key}` };
      attrs[key] = decodeXmlEntities(unquoted[2] );
      rest = rest.slice(unquoted[0].length);
      continue;
    }
    // v0.4.2：属性值容忍内嵌引号。简单正则 `([^"]*)` 在值含 `"` 时撑破
    // （真机 session-ec100f8a seq 134：PowerShell cmd 内嵌引号 → 整条命令丢失）。
    // 闭引号判定：`"` 后面跟（下一段 `key="` 模式 | 标签结尾 `>`/`/>` | inner 末尾）。
    // v0.6.6（41-47 冒烟归因）：同时接受单引号属性值（`cmd='python -c "…"'`）。模型在
    // 收到"python -c 用外层单引号"的纠正后，会把**属性本身**写成单引号——旧实现只认
    // `key="..."`，整条命令被判 bad-attribute-syntax（该题 6 次、约 10 个请求白跑）。
    // 闭引号判定与双引号同口径：闭合引号后必须是下一段属性 / 标签结尾 / 串末。
    const attr = rest.match(/^([a-zA-Z][a-zA-Z0-9_-]*)\s*=\s*(["'])/);
    if (!attr) return { error: `bad-attribute-syntax:${rest.slice(0, 20)}` };
    const quote = attr[2] ;
    const valueStart = attr[0].length;
    let scanned                                         = null;
    for (let q = rest.indexOf(quote, valueStart); q !== -1; q = rest.indexOf(quote, q + 1)) {
      const after = rest.slice(q + 1);
      if (/^\s+[a-zA-Z][a-zA-Z0-9_-]*\s*=/.test(after) || /^\s*\/?>/.test(after) || after.trim() === '') {
        scanned = { value: rest.slice(valueStart, q), next: q + 1 };
        break;
      }
    }
    if (scanned === null) return { error: `bad-attribute-syntax:${rest.slice(0, 20)}` };
    const key = attr[1];
    if (key in attrs) return { error: `duplicate-attribute:${key}` };
    attrs[key] = decodeXmlEntities(scanned.value);
    rest = rest.slice(scanned.next);
  }

  // depends_on：逗号分隔，去空、去重、保序
  const dependsOn = buildDependsOn(attrs);

  if (known === null) return { name: null, attrs, dependsOn };
  // Inline content belongs in the body of a tf-write tag. Unknown attributes
  // would otherwise be discarded, turning a nonempty payload into a blank write.
  if (known === 'tf-write' && ['content', 'body', 'code', 'text'].some(k => Object.hasOwn(attrs, k))) {
    return { error: 'invalid-write-body' };
  }

  const validated = validateCommandAttrs(known, attrs);
  if ('error' in validated) return { error: validated.error };
  return { name: known, attrs: validated.attrs, dependsOn: validated.dependsOn };
}

/**
 * 判定 ground 模式下 '<' 起始的文本是否是协议标签的开始。
 * need-more：数据不足以判定，等待下一个 chunk。
 */
function probeTag(s        )           {
  if (!s.startsWith('<')) return 'prose';
  if (s.length === 1) return 'need-more';
  // DSML 噪声（v0.3.1）："<" 后直接跟全角竖线（U+FF5C）——协议没有任何合法形式以
  // "<｜"（或 "</｜"）开头，无需等待更多数据即可判定（不再作为 prose 透传）。
  // 0.6.2（ISSUE-4）：ASCII 竖线 `<|DSML|>` / `<|tool▁calls▁begin|>` 同纪律；全角/ASCII
  // 竖线开头的任何 token 都只能是模型的原生调用格式，不是协议命令，也不是正文。
  if (s[1] === '｜' || s[1] === '|' || ((s[1] === '/' && (s[2] === '｜' || s[2] === '|')))) return 'dsml';
  // 0.6.1：ASCII DSML 变体（`<dsml_invoke ...>` / `<dsml-function_calls>`）同样按噪声处理，
  // 不让包装标签作为 prose 泄漏；解析器内部会把 invoke 改写回 tf-*。
  if (/^<\/?dsml[_-]/i.test(s)) {
    // 需要等到 '>' 才能判断这一行是否完整（后续可能是参数式 invoke）。
    const close = scanHeaderClose(s);
    return close === null ? (s.length > 400 ? 'dsml' : 'need-more') : 'dsml';
  }
  // 孤立闭合标签（v0.3.1 截断修复）：'</tf-xxx>' 只在 body 模式由 stepBody 消费；
  // 出现在 ground = 没有配对打开。判 'close-tag' 后调用方记账丢弃（绝不落进 prose）。
  // 必须放在已知命令名扫描之前：'</tf-' 永远不匹配 '<tf-' 候选，留到最后会被误判 prose。
  if (s.startsWith('</')) {
    if ('</tf-'.startsWith(s)) return 'need-more'; // '</' / '</t' / '</tf' / '</tf-'：闭合标签开头
    if (/^<\/tf-[a-z0-9-]*\s*>/.test(s)) return 'close-tag';
    // v0.4.0（自 0.3.3 回流）：畸形闭合变体（协议命名空间内）——通配 `</tf-*>`、带属性
    // `</tf-write path="x">` 等。判别式：`</tf-` 紧跟非空白（与"正文里提到 </tf"区分，
    // 如 `</tf 不在标签位` 仍是 prose），且引号感知地存在 '>'（闭合尝试成形）。
    // 真机证据 2026-11-20（桌面端会话）：`</tf-*>` 两度作为 prose 落进 assistant 正文
    // ——0.3.1 治理只覆盖「合法闭合形态」，畸形变体全数漏网，且模型拿不到纠错信号，
    // 同一会话内重复犯错。引号感知 '>' 的存在使 `cmd="a>b"` 这类属性值不会被误判成
    // token 端界。>200 字符仍无 '>'：按 runaway 残片记账丢弃（与 DSML 同纪律），不无限缓冲。
    if (/^<\/tf-\S/.test(s)) {
      const close = scanHeaderClose(s);
      if (close !== null) return 'close-tag';
      return s.length > 200 ? 'close-tag' : 'need-more';
    }
    if (/^<\/tf-?[a-z0-9-]*$/.test(s)) return 'need-more'; // 还没等到 '>'
    return 'prose'; // '</div>' 之类：确属正文
  }
  for (const name of COMMAND_NAMES) {
    const open = `<${name}`;
    if (s.length <= open.length) {
      // 还没长过这个候选：仍是其前缀 → 待定；已分叉 → 换下一个候选
      if (open.startsWith(s)) return 'need-more';
      continue;
    }
    if (s.startsWith(open)) {
      const c = s[open.length];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '/' || c === '>') {
        return 'tag';
      }
      // 该候选名后跟了非法字符（如 '<tf-writex'）→ 换下一个候选（实际不会命中）
    }
  }
  if (s.startsWith('<tf-')) {
    // tf- 前缀但不是已知名，且已长到足以排除所有候选 → 协议尝试失败
    //（若仍是某个已知名的前缀，上面的循环已返回 need-more）
    return 'tf-unknown';
  }
  return 'prose';
}

// ---------------------------------------------------------------------------
// 便捷入口：AsyncIterable<string> → 事件列表
// ---------------------------------------------------------------------------

/** 整流解析（测试/重放用）。生产路径走 feed()/end() 以便闭合即派发。 */
export async function parseStream(src                       )                         {
  const parser = new TfStreamParser();
  const events                = [];
  for await (const delta of src) {
    events.push(...parser.feed(delta));
  }
  events.push(...parser.end());
  return events;
}

// ---------------------------------------------------------------------------
// tf-edit body 的标记切分（F1；纯函数，映射层与测试共用）
// ---------------------------------------------------------------------------

/** tf-edit body 的三行标记（各占一行；正文里恰好出现该行时按结构化失败处理，不猜测）。 */
export const TF_EDIT_MARKERS = { old: '<<<<<<< OLD', split: '=======', end: '>>>>>>> NEW' }         ;

                                
                                         
              
                                       
              
 

/**
 * 切分 tf-edit body：`<<<<<<< OLD` 与 `>>>>>>> NEW` 两行之间以 `=======` 行为界，
 * 前段 = old、后段 = new。标记行必须各出现一次且顺序正确；正文换行结构原样保留。
 * 解析失败返回 null（调用方必须回结构化失败，不得静默改成全文重写）。
 *
 * 0.5.2（审计 C-8）：同时接受上游 thinkflow 的 `<old>…</old><new>…</new>` 写法——
 * 上游 47 模块移植过来的提示词与既有会话历史都是这个形状，只认三行标记等于把
 * 上游存量输入全判成"格式错误"。
 */
export function splitEditBody(body        )                       {
  return splitEditBodyByMarkers(body) ?? splitEditBodyByTags(body);
}

/** 标记行比较时忽略行尾 \r（CRLF 输入）；正文内容原样保留目标文件的 EOL。 */
function lineWithoutCr(line        )         {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/** 三行标记形态（0.3.0 起的原生写法）。 */
export function splitEditBodyByMarkers(body        )                       {
  const lines = body.split('\n');
  const find = (marker        , from = 0)         => lines.findIndex((line, index) => index >= from && lineWithoutCr(line) === marker);
  const idxOld = find(TF_EDIT_MARKERS.old);
  const idxSplit = find(TF_EDIT_MARKERS.split, idxOld + 1);
  const idxEnd = find(TF_EDIT_MARKERS.end, idxSplit + 1);
  if (idxOld === -1 || idxSplit === -1 || idxEnd === -1) return null;
  if (!(idxOld < idxSplit && idxSplit < idxEnd)) return null;
  if (find(TF_EDIT_MARKERS.old, idxOld + 1) !== -1) return null;
  if (find(TF_EDIT_MARKERS.split, idxSplit + 1) !== -1) return null;
  if (find(TF_EDIT_MARKERS.end, idxEnd + 1) !== -1) return null;
  // 0.6.0 审查 P2：只对标记行做 CRLF 容忍，不整段归一——否则 CRLF 仓库里的 old 字面量
  // 变成 LF，宿主 edit 永远匹配不到；new 也会把 CRLF 文件写成混合行尾。
  const old = lines.slice(idxOld + 1, idxSplit).join('\n');
  const $new = lines.slice(idxSplit + 1, idxEnd).join('\n');
  return { old, new: $new };
}

/** 上游 tag 形态：`<old>…</old>` + `<new>…</new>`（各自恰好一次，顺序不限）。 */
export function splitEditBodyByTags(body        )                       {
  const grab = (tag               )                => {
    const open = `<${tag}>`;
    const close = `</${tag}>`;
    const from = body.indexOf(open);
    if (from === -1) return null;
    const to = body.indexOf(close, from + open.length);
    if (to === -1) return null;
    if (body.indexOf(open, from + open.length) !== -1) return null;
    return body.slice(from + open.length, to);
  };
  const old = grab('old');
  const $new = grab('new');
  if (old === null || $new === null) return null;
  return { old, new: $new };
}
