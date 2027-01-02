window.__ModuleLoader__.load({
  id: "@hugesb/dsh-stream-agent-ui",
  factory: (require) => {
    const React = require("react");
    const {createElement: h, useEffect, useRef, useState, useCallback} = React;
    const ROUTE = "/stream-agent/control";
    const NS = "stream-agent-ui";
    const TEXT = {zh:{}, en:{}};
    const labels = {
      online:["已接管","Active"], idle:["未接管","Inactive"], offline:["当前仅保存设置。插件接管新会话后生效。","Settings are saved for the next active session."],
      refresh:["刷新状态","Refresh"], loading:["读取状态中…","Loading…"], retry:["重试","Retry"], stale:["同步中断，显示上次数据","Offline · last snapshot"],
      lang:["切换语言","Change language"], overview:["会话概览","Overview"], limits:["参数设置","Limits"], details:["运行详情","Details"],
      perfTitle:["会话表现","Performance"], perfContext:["上下文窗口","Context window"], perfTps:["生成速度","Speed"],
      startup:["启动与执行","Startup & execution"],agentInit:["会话初始化","Agent startup"],
      firstRequest:["回合到首请求","Turn to first request"],firstContent:["回合到首个内容","Turn to first content"],
      streaming:["模型流耗时","Model streams"],toolTime:["工具活跃时间","Tool activity"],
      turnTime:["回合用时","Turn duration"],measurements:["计时步数","Measured steps"],sameResult:["重复观测步数","Repeated observations"],
      ttft:["首字延迟","First token"], requests:["本轮请求","Requests"], hit:["缓存命中","Cache hit"],
      target:["压缩目标","Target"], trigger:["触发水位","Trigger"], live:["动态压缩","Adaptive"], fixed:["固定水位","Fixed"],
      previous:["上次会话","Last session"], actual:["实测","Reported"],
      pending:["等待首个请求","Awaiting first request"], off:["压缩已关闭","Compaction off"], unavailable:["暂无数据","Unavailable"],
      modes:["工作模式","Work mode"], next:["新会话使用所选模式","Applies to new sessions"],
      a:["精简","Minimal"], b:["复核","Review"], c:["PTC 兼容","PTC"],
      aInfo:["精简工具说明，适合日常任务。","Short tool guide for everyday work."],
      bInfo:["完整工具说明和文件版本检查。","Full tool guide and file revision checks."],
      cInfo:["通过 run_code 批量调用工具。","Run tool batches through run_code."],
      handling:["上下文处理","Context handling"], contextFold:["上下文折叠","Context folding"], contextRaw:["原样上下文","Raw context"],
      foldInfo:["压缩旧记录，保留摘要和取回句柄。","Summarize older messages and keep retrieval handles."],
      rawInfo:["保留完整历史，关闭折叠与去重。","Keep full history and disable folding and deduplication."],
      locked:["已由外部配置锁定","Locked by configuration"], saved:["已保存","Saved"], notSaved:["仅当前进程生效，未能写入磁盘","Applied in memory only. Save to disk failed."],
      conflict:["设置已在其他窗口更改。请核对最新值后再保存。","Settings changed elsewhere. Review the latest values before saving."],
      invalid:["请输入非负整数。水位应满足 0 < 低水位 < 高水位 ≤ 100。","Enter whole numbers ≥ 0. Use 0 < low < high ≤ 100 for watermarks."],
      close:["关闭","Close"], search:["查找参数或键名","Find a setting or key"], all:["全部","All"], edited:["已设置","Custom"],
      save:["保存更改","Save changes"], saving:["保存中…","Saving…"], undo:["放弃更改","Discard"], clear:["恢复默认值","Reset to defaults"],
      confirm:["确认清空全部自定义值","Confirm reset of all overrides"], cancel:["取消","Cancel"], inherit:["继承","Inherit"],
      hint:["留空沿用默认值。百分比水位默认使用固定模式，装配配置优先。","Leave blank to inherit. Explicit percentages select fixed mode unless configured otherwise."],
      changed:["处更改","changes"], current:["生效值","Effective"], watermark:["压缩水位","Watermarks"], changes:["修改值","Override"], empty:["没有匹配项","No matches"],
      usage:["用量与速度","Usage & speed"], summary:["上下文统计","Context statistics"], source:["数据来源","Source"], cacheRead:["缓存读取","Cache read"],
      cacheWrite:["缓存写入","Cache write"], input:["未缓存输入","Uncached input"], output:["输出","Output"], total:["总用量","Total tokens"],
      avg:["平均速度","Average speed"], compressions:["摘要段数","Summaries"], rebases:["换基次数","Rebases"], repeated:["重复取回","Repeat retrievals"], samples:["用量样本","Usage samples"],
      overflow:["窗口溢出","Overflows"], streak:["连续大请求","Large request streak"], measured:["供应商","Provider"], estimate:["本地估算","Estimate"],
      toolTransport:["工具协议","Tool protocol"], transportReason:["协议来源","Protocol selection"],
      runtime:["运行环境","Runtime"], channel:["执行通道","Channel"], tier:["上下文档位","Context tier"], executor:["执行器","Executor"], surface:["工具面","Tools"],
      selected:["所选模式","Selected mode"], activeMode:["当前会话模式","Session mode"], file:["状态文件","State file"], time:["设置更新时间","Settings updated"],
      defaults:["默认","Default"], presets:["宿主预设","Host presets"], broken:["异常","Broken"], cli:["命令行","CLI status"],
      budget:["预算","Budget"], retrieval:["取回","Retrieval"], compaction:["压缩","Compaction"], rebase:["换基","Rebase"],
      execution:["执行","Execution"], transport:["传输","Transport"], code:["代码","Code"], config:["生效参数","Active settings"],
      tokens:["词元","Tokens"], count:["次数","Count"], chars:["字符","Chars"], bytes:["字节","Bytes"], ms:["毫秒","Milliseconds"],
      service:["控制服务暂时不可用","Control service unavailable"], custom:["自定义","Custom configuration"]
    };
    for (const [key,[zh,en]] of Object.entries(labels)) {
      TEXT.zh[key]=zh;
      TEXT.en[key]=en;
    }
    const paths = {
      logo:"M3 9 12 4l9 5-9 5-9-5Zm0 5 9 5 9-5",
      reload:"M20 6v5h-5M4 18v-5h5M5 8a8 8 0 0 1 14.6 2M19 16a8 8 0 0 1-14.6-2",
      overview:"M3 4h7v7H3zM14 4h7v4h-7zM3 15h7v5H3zM14 12h7v8h-7z",
      limits:"M3 6h4m4 0h10M3 12h10m4 0h4M3 18h6m4 0h8M7 4h4v4H7zM13 10h4v4h-4zM9 16h4v4H9z",
      details:"M3 12h4l3-8 4 16 3-8h4", a:"m14 2-11 12h8l-1 8 11-13h-8l1-7Z",
      b:"M12 3 4 6v6q0 6 8 10 8-4 8-10V6l-8-3ZM8.5 12l2.5 2.5 5-5",
      c:"m5 6 6 6-6 6m8 0h6", ok:"m5 12 4 4 10-10", close:"M6 6l12 12M6 18 18 6",
      language:"M3 5h12M9 3v2m3 0c-1 6-4 9-9 11m3-8 5 6m1 7 5-13 5 13m-8-4h6",
      search:"M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6", arrow:"m9 6 6 6-6 6"
    };
    function Icon({name,size=18}) {
      return h("svg",{viewBox:"0 0 24 24",width:size,height:size,fill:"none",stroke:"currentColor",strokeWidth:1.75,strokeLinecap:"round",strokeLinejoin:"round","aria-hidden":true},h("path",{d:paths[name]}));
    }
    const icon=(name,size)=>h(Icon,{name,size});
    const div=(className,...children)=>h("div",{className},...children);
    const button=(props,...children)=>h("button",{type:"button",...props},...children);
    const number=n=>Number.isFinite(n)?n.toLocaleString("en-US"):"—";
    const pct=n=>Number.isFinite(n)?+(n*100).toFixed(1)+"%":"—";
    const speed=n=>Number.isFinite(n)?n.toFixed(1):"—";
    const duration=n=>!Number.isFinite(n)?"—":n>=1000?(n/1000).toFixed(2)+" s":Math.round(n)+" ms";
    const locked=source=>source==="config" || source==="env";

    async function call(method,body,signal) {
      const response=await fetch(ROUTE,{method,signal,credentials:"same-origin",cache:"no-store",
        ...(body?{headers:{"content-type":"application/json"},body:JSON.stringify(body)}:{})});
      const result=await response.json();
      if (!response.ok || !result?.ok || !result.status)
        throw Object.assign(new Error(result?.error?.message || "HTTP "+response.status),{result});
      return result;
    }

    // One read at a time. Invalidate older snapshots before applying a write.
    function useControl() {
      const [data,setData]=useState(null), [busy,setBusy]=useState(false), [error,setError]=useState(null);
      const [notice,setNotice]=useState(null), reading=useRef(null), writing=useRef(false);
      const refresh=useCallback(async (force=false)=>{
        if (writing.current || (!force && (reading.current || document.hidden))) return;
        reading.current?.abort();
        const ctrl=new AbortController();
        reading.current=ctrl;
        const timer=setTimeout(()=>ctrl.abort(),10000);
        try {
          const result=await call("GET",undefined,ctrl.signal);
          if (reading.current===ctrl) { setData(result); setError(null); }
        } catch(e) {
          if (reading.current===ctrl) setError(e.message);
        } finally {
          clearTimeout(timer);
          if (reading.current===ctrl) reading.current=null;
        }
      },[]);
      useEffect(()=>{
        refresh(true);
        const timer=setInterval(()=>refresh(),2000);
        const visible=()=>{ if(!document.hidden) refresh(true); };
        document.addEventListener("visibilitychange",visible);
        return ()=>{ clearInterval(timer); document.removeEventListener("visibilitychange",visible); reading.current?.abort(); reading.current=null; };
      },[refresh]);
      useEffect(()=>{
        if (!notice?.ok) return;
        const timer=setTimeout(()=>setNotice(null),3000);
        return ()=>clearTimeout(timer);
      },[notice]);
      const status=data?.status;
      const t=TEXT[status?.lang] || TEXT.zh;
      async function mutate(patch,revision=status?.updatedAt??null) {
        if(writing.current) return false;
        writing.current=true;
        reading.current?.abort();
        reading.current=null;
        setBusy(true);setNotice(null);
        const ctrl=new AbortController();
        const timer=setTimeout(()=>ctrl.abort(),15000);
        try {
          const r=await call("POST",{...patch,expectedUpdatedAt:revision},ctrl.signal);
          setData(d=>({...d,status:r.status}));setError(null);
          const copy=TEXT[r.status.lang]||t;
          const warning=r.persisted===false?copy.notSaved:r.warnings?.join(" · ");
          setNotice({ok:!warning,text:warning||copy.saved});
          return true;
        } catch(e) {
          const r=e.result;
          if(r?.status) setData(d=>({...d,status:r.status}));
          setNotice({text:r?.error?.code==="stale"?t.conflict:e.message});
          return false;
        } finally {
          clearTimeout(timer);writing.current=false;setBusy(false);
        }
      }
      return {t,status,lang:status?.lang==="en"?"en":"zh",presets:data?.presets,error,refresh,busy,notice,setNotice,mutate};
    }

    function Overview({model,openLimits}) {
      const {t,status:s,busy,mutate}=model, r=s.runtime, ctx=r?.context??s.lastContext, perf=r?.performance;
      const used=ctx?.tokens??ctx?.providerTokens??ctx?.estimatedTokens??r?.assembly?.estimatedInputTokens;
      const capacity=ctx?.window||r?.governance?.window?.window||r?.governance?.window?.maxInput||s.effective?.maxInputTokens||null;
      const source=!r&&ctx?t.previous:ctx?.source==="provider"?t.actual:t.estimate;
      const ratio=capacity && Number.isFinite(used)?used/capacity:null;
      const wm=r?.compaction, high=r?.governance?.window?.highWaterTokens;
      const base=r?.governance?.window?.maxInput || s.effective?.maxInputTokens;
      const trigger=high??(wm&&base?Math.round(base*wm.highWater):null);
      const target=wm&&base?Math.floor(base*wm.lowWater):null;
      const enabled=s.contextFold!==false && !s.contextRaw && s.effective?.maxInputTokens!==0;
      const active=s.mode??null;
      const fixed=s.channelLocked||s.tierLocked;
      const metric=(label,value,unit)=>div("sa-value",h("span",null,label),h("strong",null,value,unit&&value!=="—"?h("small",null,unit):null));
      return h(React.Fragment,null,
        div("sa-top",
          div("sa-panel sa-context",
            div("sa-line",h("h2",null,t.perfContext),button({className:"sa-link",onClick:openLimits},!enabled?t.off:wm?(wm.mode==="feedback"?t.live:t.fixed):t.watermark,icon("arrow",14))),
            div("sa-count",h("b",{title:number(used)},number(used)),h("span",null,"/ ",number(capacity)),
              Number.isFinite(used)?h("small",null,source):null,h("em",null,pct(ratio))),
            h("div",{className:"sa-track","aria-label":t.perfContext,role:"meter","aria-valuetext":pct(ratio),"aria-valuemin":0,"aria-valuemax":100,"aria-valuenow":ratio===null?undefined:Math.min(100,Math.max(0,Math.round(ratio*1000)/10))},
              h("div",{className:"sa-fill",style:{width:Math.min(100,Math.max(0,(ratio??0)*100))+"%",minWidth:ratio>0?"2px":0}}),
              enabled&&trigger>0&&capacity>0?h("i",{style:{left:Math.min(100,100*trigger/capacity)+"%"},title:t.trigger+" "+number(trigger)}):null),
            div("sa-legend",!Number.isFinite(used)?h("span",null,t.pending):!r?null:!enabled?h("span",null,t.off):[
              h("span",{key:"hi"},h("i",{className:"sa-pin"}),t.trigger," ",h("b",null,number(trigger))),
              h("span",{key:"lo"},h("i",{className:"sa-pin sa-low"}),t.target," ",h("b",null,number(target)))])),
          h("section",{className:"sa-panel sa-metrics","aria-label":t.perfTitle},
            metric(t.perfTps,speed(perf?.lastTps),"tok/s"),metric(t.ttft,duration(perf?.ttftMs)),
            metric(t.requests,number(r?.requests)),metric(t.hit,pct(s.cache?.cacheHitRatio)))),
        div("sa-heading",h("h2",null,t.modes),h("span",null,fixed?t.locked:t.next)),
        div("sa-modes",...(s.modes||[]).map(m=>{
          const on=m.id===active;
          return button({key:m.id,className:"sa-mode",disabled:!!(busy||fixed),"aria-pressed":on,onClick:()=>!on&&mutate({mode:m.id})},
            div("sa-line",div("sa-symbol",icon(m.id,21)),div("sa-radio",on?icon("ok",14):null)),
            h("strong",null,t[m.id]||m.label[model.lang],h("small",null,m.id.toUpperCase())),
            h("span",null,t[m.id+"Info"]||m.tagline[model.lang]));
        })),
        div("sa-heading",h("h2",null,t.handling),button({className:"sa-link",onClick:openLimits},t.watermark,icon("arrow",14))),
        div("sa-panel sa-switches",...["contextFold","contextRaw"].map((key,i)=>{
          const on=i?s.contextRaw===true:s.contextFold!==false&&!s.contextRaw;
          const other=i?"contextFold":"contextRaw";
          const blocked=locked(s[key+"Source"]) || (s[key+"Source"]===undefined&&s.switchesLocked)
            || (!on&&s[other]&&locked(s[other+"Source"]));
          return button({className:"sa-toggle",key,role:"switch","aria-label":t[key],"aria-checked":on,
            disabled:!!(blocked||busy),onClick:()=>mutate({[key]:!on,...(!on&&s[other]?{[other]:false}:{})})},
            h("span",null,h("strong",null,t[key]),h("small",null,blocked?t.locked:i?t.rawInfo:t.foldInfo)),h("i",null));
        })));
    }

    function Details({model}) {
      const {status:s,t,presets}=model, r=s.runtime, c=r?.compaction, u=r?.usage, d=r?.diagnostics;
      const group=(title,rows)=>div("sa-panel sa-facts",h("h2",null,title),
        ...rows.map(([key,value],i)=>h("div",{key:i},h("span",null,key),h("b",null,value??"—"))));
      const fmt=n=>Number.isFinite(n)?number(n):"—";
      return div("sa-details",
        group(t.usage,[[t.total,fmt(u?.totalTokens)],[t.input,fmt(u?.inputTokens)],[t.output,fmt(u?.outputTokens)],
          [t.cacheRead,fmt(u?.cacheReadTokens)],[t.cacheWrite,fmt(u?.cacheWriteTokens)],[t.avg,Number.isFinite(r?.performance?.tps)?speed(r.performance.tps)+" tok/s":"—"]]),
        d && group(t.startup,[[t.agentInit,duration(d.startup?.agentMs)],[t.firstRequest,duration(d.firstRequestMs)],
          [t.firstContent,duration(d.firstContentMs)],[t.streaming,duration(d.streamMs)],
          [t.toolTime,duration(d.toolActiveMs)],[t.turnTime,duration(d.wallMs)],
          [t.measurements,fmt(d.experiments?.measuredSteps)],[t.sameResult,fmt(d.experiments?.repeatedSteps)]]),
        group(t.summary,[[t.source,({provider:t.measured,estimate:t.estimate})[(r?.context??s.lastContext)?.source]],
          [t.watermark,c?pct(c.highWater)+" → "+pct(c.lowWater):null],[t.streak,fmt(c?.sustainedRequests)],
          [t.samples,fmt(c?.samples)],[t.overflow,fmt(c?.overflows)],[t.compressions,fmt(r?.summaries)],
          [t.rebases,fmt(r?.rebases)],[t.repeated,r?.redundantPeeks?r.redundantPeeks.hits+" / "+r.redundantPeeks.total:null]]),
        group(t.runtime,[[t.selected,s.mode?.toUpperCase()||t.custom],[t.activeMode,r?.mode?.toUpperCase()],[t.channel,r?.channel??s.channel],[t.tier,r?.tier??s.tier],
          [t.toolTransport,r?.transport],[t.transportReason,r?.transportReason],
          [t.executor,r?.executor],[t.surface,r?.surface],["PTC",s.codeSource],[t.time,s.updatedAt?new Date(s.updatedAt).toLocaleString():null],
          [t.file,s.stateFile],[t.cli,"dsh-stream-agent status --json"]]),
        div("sa-stack",group(t.presets,presets?.items?.length?presets.items.map(p=>[p.id+(p.id===presets.defaultId?" · "+t.defaults:""),p.broken?t.broken:p.name||p.id]):[[presets?.error||t.unavailable,null]]),
          group(t.config,Object.entries(s.effective||{}).filter(([,v])=>["number","boolean","string"].includes(typeof v)).map(([k,v])=>[k,String(v)]))));
    }

    // Only dirty keys are staged. Untouched fields always come from the newest snapshot.
    function Limits({model,group,setGroup,changes,setChanges}) {
      const {status:s,t,busy,lang,mutate}=model;
      const [query,setQuery]=useState(""), [confirm,setConfirm]=useState(false);
      const catalog=s.limitCatalog||[], ids=Object.keys(changes);
      const value=item=>item.value==null?"":String(item.value);
      const conflict=catalog.some(it=>changes[it.key] && changes[it.key].base!==value(it));
      const filtered=catalog.filter(it=>{
        const search=query.trim().toLowerCase();
        if (search) return [it.key,it.label?.zh,it.label?.en].join(" ").toLowerCase().includes(search);
        return group==="all" || (group==="edited"?(it.value!=null||changes[it.key]):it.group===group);
      });
      const patch={};
      let invalid=false;
      for(const it of catalog) {
        const val=(changes[it.key]?.input??value(it)).trim();
        if (!val) continue;
        if(!/^\d+$/.test(val)||!Number.isSafeInteger(+val)) invalid=true;
        patch[it.key]=Number(val);
      }
      const hi=patch.compactionHighPercent,lo=patch.compactionLowPercent;
      invalid ||= hi!==undefined&&(hi<1||hi>100) || lo!==undefined&&(lo<1||lo>=(hi??100));
      const update=(item,input)=>{
        setConfirm(false);
        model.setNotice(null);
        setChanges(old=>{
          const next={...old};
          if(input===value(item)) delete next[item.key];
          else next[item.key]={input,base:value(item)};
          return next;
        });
      };
      const save=async reset=>{
        if(await mutate(reset?{limits:null}:{limits:patch,limitsReplace:true},reset?confirm.revision:s.updatedAt??null)) setChanges({});
        setConfirm(false);
      };
      const buckets=["all","edited",...new Set(catalog.map(it=>it.group))];
      return div("sa-edit",
        div("sa-tools",h("label",{className:"sa-search"},icon("search",16),h("input",{type:"search",value:query,placeholder:t.search,"aria-label":t.search,onChange:e=>setQuery(e.target.value)})),
          h("select",{value:group,"aria-label":t.limits,onChange:e=>{setQuery("");setGroup(e.target.value);}},...buckets.map(k=>h("option",{key:k,value:k},t[k]||k))),
          button({className:"sa-link",disabled:busy||!catalog.length,onClick:()=>setConfirm({revision:s.updatedAt??null})},t.clear)),
        h("p",null,t.hint),
        div("sa-panel sa-rows",...filtered.map(it=>{
          const dirty=changes[it.key], label=it.label?.[lang]??it.key;
          const water=it.key==="compactionHighPercent"?s.runtime?.compaction?.highWater:
            it.key==="compactionLowPercent"?s.runtime?.compaction?.lowWater:null;
          const current=Number.isFinite(water)?pct(water):it.effective==null||it.effective===-1?"—":number(it.effective);
          const placeholder=it.default==null||it.default===-1?t.inherit:String(it.default);
          return h("label",{className:"sa-field"+(dirty?" sa-dirty":""),key:it.key,title:it.note?.[lang]},
            h("span",null,h("strong",null,label),h("code",null,it.key)),
            h("small",null,t.current," ",current),
            h("input",{type:"text",inputMode:"numeric","aria-label":label,name:it.key,disabled:busy,placeholder,value:dirty?.input??value(it),onChange:e=>update(it,e.target.value)}));
        }),filtered.length?null:div("sa-empty",t.empty)),
        div("sa-action",confirm?h(React.Fragment,null,button({className:"sa-btn",onClick:()=>setConfirm(false)},t.cancel),
            button({className:"sa-btn sa-danger",onClick:()=>save(true),disabled:busy},t.confirm)):
          h(React.Fragment,null,h("span",{role:"status"},conflict?t.conflict:invalid?t.invalid:ids.length+" "+t.changed),
            button({className:"sa-btn",disabled:!ids.length||busy,onClick:()=>setChanges({})},t.undo),
            button({className:"sa-btn sa-primary",disabled:conflict||invalid||!ids.length||busy,onClick:()=>save(false)},busy?t.saving:t.save))));
    }

    function ControlPage() {
      const model=useControl();
      const {t,status:s,refresh,notice,setNotice,mutate,error,busy,lang}=model;
      const [tab,setTab]=useState("overview"),[group,setGroup]=useState("all"),[changes,setChanges]=useState({});
      const reload=()=>refresh(true);
      const openLimits=()=>{setGroup("compaction");setTab("limits");};
      const draft=Object.keys(changes).length;
      if(!s) return div("sa-root",div("sa-empty",error?t.service:t.loading,error?button({className:"sa-btn",onClick:reload},t.retry):null));
      return div("sa-root",div("sa-shell",
        h("header",null,div("sa-brand",div("sa-logo",icon("logo",23)),h("h1",null,"Stream Agent"),h("small",null,"v"+s.version)),
          div("sa-controls",h("span",{title:error?t.stale:s.takeover?t.online:t.idle,className:"sa-status"+(s.takeover&&!error?"":" sa-idle")},error?t.stale:s.takeover?t.online:t.idle),
            button({className:"sa-btn",title:s.langLocked?t.locked:t.lang,"aria-label":t.lang,disabled:busy||s.langLocked,onClick:()=>mutate({lang:lang==="zh"?"en":"zh"})},icon("language",16),lang==="zh"?"EN":"中文"),
            button({className:"sa-btn",title:t.refresh,"aria-label":t.refresh,onClick:reload,disabled:busy},icon("reload",17)))),
        h("nav",null,...["overview","limits","details"].map(key=>button({key,"aria-current":tab===key?"page":undefined,onClick:()=>setTab(key)},
          icon(key,16),t[key],key==="limits"&&draft?h("b",null,draft):null))),
        !s.takeover?div("sa-banner",t.offline):null,
        notice?h("div",{role:"status",className:"sa-toast"+(notice.ok?" sa-ok":"")},notice.ok?icon("ok",17):null,notice.text,
          button({"aria-label":t.close,onClick:()=>setNotice(null)},icon("close",16))):null,
        tab==="overview"?h(Overview,{model,openLimits}):tab==="details"?h(Details,{model}):h(Limits,{model,group,setGroup,changes,setChanges})));
    }

    // DSH groups the chat by (turn, step) and its collapsed group title follows
    // the latest running tool. Read the session's actual committed blocks instead.
    // No HTTP endpoint, local storage, transient deltas or provider replay data.
    function visibleReasoning(block) {
      if(block?.type!=="reasoning" || typeof block.text!=="string" || block.redacted || block.hidden) return "";
      let text=block.text.trim();
      // Match the host's signature suppression, including incomplete signatures.
      if("<signature>".startsWith(text)) return "";
      text=text.replace(/<signature>[\s\S]*?(?:<\/signature>|$)/g,"");
      return text.trim();
    }

    function reasoningStore(source) {
      let revision, turns=new Map(), snapshot=[];
      function add(entry) {
        if(entry?.type!=="event") return false;
        const event=entry.event, data=event?.data, turn=data?.turn, step=data?.step;
        if(!Number.isSafeInteger(turn)||!Number.isSafeInteger(step)) return false;
        const mark=event.type==="plugin:tf-agent/step";
        const message=event.type==="assistant/message" && event.surfaceOp==="append";
        if(!mark && !message) return false;
        let group=turns.get(turn);
        if(!group) turns.set(turn,group={turn,plugin:false,rows:new Map()});
        if(mark) {
          if(group.plugin) return false;
          group.plugin=true;
          return group.rows.size>0;
        }
        const content=data.message?.content;
        if(!Array.isArray(content) || group.rows.has(event.seq)) return false;
        const text=content.map(visibleReasoning).filter(Boolean).join("\n");
        if(!text) return false;
        group.rows.set(event.seq,{step,seq:event.seq,text});
        return group.plugin;
      }
      function read() {
        const win=source.getSnapshot();
        if(revision!==undefined && win.revision===revision) return snapshot;
        const delta=win.change;
        let entries,dirty=false;
        if(revision!==undefined && win.revision===revision+1 && delta?.kind==="append") entries=delta.entries;
        else if(revision!==undefined && win.revision===revision+1 && delta?.kind==="settle-assistant") entries=[delta.entry];
        else { turns=new Map(); entries=win.entries; dirty=true; }
        revision=win.revision;
        for(const entry of entries) if(add(entry)) dirty=true;
        if(dirty) snapshot=[...turns.values()].filter(g=>g.plugin&&g.rows.size).sort((a,b)=>a.turn-b.turn)
          .map(g=>({turn:g.turn,rows:[...g.rows.values()].sort((a,b)=>a.seq-b.seq)}));
        return snapshot;
      }
      return { read, subscribe:notify=>source.subscribe(()=>{const before=snapshot;if(read()!==before)notify();}) };
    }

    function ReasoningHistory({source,zh}) {
      const store=React.useMemo(()=>reasoningStore(source),[source]);
      const turns=React.useSyncExternalStore(store.subscribe,store.read);
      const [open,setOpen]=useState(false),[selected,select]=useState(null);
      const group=turns.find(g=>g.turn===selected)??turns.at(-1);
      if(!group) return null;
      const label=zh?"思考":"Reasoning";
      const preview=group.rows.at(-1).text.slice(0,160).split(/\r?\n/,1)[0].replaceAll("**","");
      const turnName=n=>zh?"第 "+n+" 回合":"Turn "+n;
      return h("section",{className:"sa-thoughts","aria-label":label},
        div("sa-thought-head",
          button({"aria-expanded":open,onClick:()=>setOpen(!open)},icon("details",15),label,
            h("span",{className:"sa-thought-caption"},open?turnName(group.turn):preview),
            h("span",null,group.rows.length,zh?" 段":" blocks"),icon("arrow",14)),
          open&&turns.length>1?h("select",{"aria-label":zh?"选择回合":"Select turn",value:selected===group.turn?selected:"",
            onChange:e=>select(e.target.value===""?null:Number(e.target.value))},
            h("option",{value:""},zh?"跟随最新":"Latest"),
            ...turns.map(g=>h("option",{key:g.turn,value:g.turn},turnName(g.turn)))):null),
        open?h("div",{key:group.turn,className:"sa-thought-list",tabIndex:0},
          ...group.rows.map(row=>h("div",{key:row.seq},h("strong",null,zh?"步骤 ":"Step ",row.step),
            h("p",null,row.text)))):null);
    }

    function ReasoningDock({historySource,historyId,zh}) {
      return historySource?.subscribe && historySource?.getSnapshot && React.useSyncExternalStore
        ? h(ReasoningHistory,{key:historyId,source:historySource,zh}) : null;
    }

    const CSS = `
.sa-thoughts{color:var(--dsw-alias-label-primary,inherit);margin:2px 0 6px;font-size:13px;min-width:0}
.sa-thought-head,.sa-thought-head button{display:flex;align-items:center;gap:8px}
.sa-thought-head{justify-content:space-between;flex-wrap:wrap}
.sa-thought-head button,.sa-thought-head select{font:inherit;color:inherit;background:var(--dsw-alias-bg-layer-1,transparent);border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:8px;padding:4px 9px;cursor:pointer}
.sa-thought-head button{max-width:100%;min-width:0;white-space:nowrap}
.sa-thought-head button[aria-expanded=false]{width:100%;text-align:left}
.sa-thought-head button span,.sa-thought-list strong{opacity:.72;font-size:12px}
.sa-thought-head .sa-thought-caption{flex:1;overflow:hidden;text-overflow:ellipsis}
.sa-thought-head button[aria-expanded=true] svg:last-child{transform:rotate(90deg)}
.sa-thought-list{margin-top:6px;max-height:min(28vh,290px);overflow:auto;overscroll-behavior:contain;padding:0 12px;border-left:2px solid #119d89;user-select:text}
.sa-thought-list p{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.55;margin:4px 0 12px}

.sa-root{
  --paper:var(--dsw-alias-bg-layer-1,#fff);--ink:var(--dsw-alias-label-primary,#18272c);
  --dim:color-mix(in srgb,var(--ink) 69%,var(--paper));--edge:color-mix(in srgb,var(--ink) 13%,var(--paper));
  --light:color-mix(in srgb,var(--ink) 3%,var(--paper));--sea:#08786c;--soft:color-mix(in srgb,var(--sea) 7%,var(--paper));
  container:sa/inline-size;height:100%;overflow:auto;background:var(--light);color:var(--ink);
  font:14px/1.5 var(--dsw-font-family,"Segoe UI","Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif);
  font-variant-numeric:tabular-nums;isolation:isolate;text-align:left;
}
@media(prefers-color-scheme:dark){.sa-root{--paper:var(--dsw-alias-bg-layer-1,#182326);--ink:var(--dsw-alias-label-primary,#eaf5f3);--sea:#56caba;color-scheme:dark}}
.sa-root *,.sa-root *:before,.sa-root *:after{box-sizing:border-box}
.sa-root :is(h1,h2,p){padding:0;margin:0;color:inherit;line-height:1.4}
.sa-root :is(button,input,select){font:inherit;line-height:inherit;letter-spacing:inherit;color:inherit;background:none;border:0;margin:0;padding:0;box-shadow:none}
.sa-root button{cursor:pointer;transition:background .15s,border-color .15s,color .15s;text-align:left}
.sa-root button:disabled{opacity:.62;cursor:default}.sa-root button[aria-pressed=true]:disabled{opacity:.9}
.sa-root :is(button,input,select):focus-visible{outline:2px solid var(--sea);outline-offset:3px}
.sa-root svg{flex-shrink:0;display:block}
.sa-shell{max-width:1072px;margin:0 auto;padding:30px clamp(18px,4cqw,52px) 42px}
.sa-shell :is(header,.sa-brand,.sa-controls,nav,.sa-line,.sa-heading,.sa-count,.sa-legend,.sa-btn,.sa-link,.sa-action,.sa-tools,.sa-search,.sa-toast){display:flex;align-items:center;gap:10px}
.sa-shell :is(header,.sa-line,.sa-heading){justify-content:space-between}
.sa-root h1{font-size:21px;font-weight:690;letter-spacing:-.7px}
.sa-root h2{font-size:15px;font-weight:650;letter-spacing:.01em}
.sa-logo,.sa-symbol,.sa-radio,.sa-toast button{display:grid;place-items:center}
.sa-logo{width:35px;height:35px;color:white;background:#08786c;border-radius:11px;box-shadow:inset 0 1px 0 #ffffff35}
.sa-root small,.sa-root .sa-heading>span,.sa-root .sa-edit p{font-size:12px;color:var(--dim)}
.sa-brand small{font:12px ui-monospace,Consolas,monospace}
.sa-status{font-size:12px;display:inline-flex;align-items:center;gap:7px;margin-right:8px;color:var(--sea)}
.sa-status:before{content:"";width:7px;height:7px;background:currentColor;border-radius:50%;box-shadow:0 0 0 4px var(--soft)}
.sa-status.sa-idle{color:var(--dim)}
.sa-shell .sa-btn,.sa-shell .sa-tools select,.sa-shell .sa-search,.sa-shell .sa-field input{padding:7px 11px;background:var(--paper);border:1px solid var(--edge);border-radius:8px;gap:7px;min-height:35px;font-size:13px;font-weight:500;justify-content:center}
.sa-shell .sa-btn:hover:not(:disabled),.sa-shell .sa-toggle:hover:not(:disabled){background:var(--soft);color:var(--sea)}
.sa-root .sa-shell nav{gap:26px;margin:19px 0 24px;border-bottom:1px solid var(--edge)}
.sa-shell nav button{padding:11px 1px 13px;color:var(--dim);position:relative;font-size:14px;display:flex;align-items:center;gap:8px;font-weight:550}
.sa-shell nav button:hover,.sa-shell nav button[aria-current]{color:var(--sea)}
.sa-shell nav button[aria-current]:after{content:"";height:2px;position:absolute;inset:auto 0 -1px;background:var(--sea)}
.sa-shell nav b{font-size:11px}
.sa-top,.sa-details{display:grid;grid-template-columns:minmax(0,1.23fr) minmax(0,1fr);gap:16px}
.sa-shell .sa-panel,.sa-shell .sa-mode{background:var(--paper);border:1px solid var(--edge);border-radius:15px;box-shadow:0 2px 3px #16282603;min-width:0}
.sa-context{padding:22px 24px;display:flex;flex-direction:column;justify-content:space-between;gap:15px}
.sa-shell .sa-link{color:var(--sea);gap:4px;font-size:13px;font-weight:550}
.sa-shell .sa-link:hover{text-decoration:underline;text-underline-offset:3px}
.sa-shell .sa-count{align-items:baseline;color:var(--dim);flex-wrap:wrap;gap:6px}
.sa-count b{font-size:clamp(27px,4cqw,36px);color:var(--ink);font-weight:620;letter-spacing:-1.3px;line-height:1.15}
.sa-count em{margin-left:auto;font-size:15px;font-weight:600;color:var(--sea);font-style:normal}
.sa-track{position:relative;height:22px;background:var(--edge);border-radius:4px}
.sa-fill{height:100%;background:#119d89;border-radius:4px 0 0 4px;transition:width .25s ease}
.sa-track:after{content:"";position:absolute;inset:0;background:repeating-linear-gradient(90deg,transparent 0 calc(2% - 2px),var(--paper) calc(2% - 2px) 2%)}
.sa-track i{position:absolute;background:#eb942e;width:3px;border-radius:3px;inset:-3px auto -3px 0;transform:translateX(-1px);z-index:1}
.sa-shell .sa-legend{gap:17px;font-size:12px;color:var(--dim);flex-wrap:wrap}
.sa-legend b{font-weight:600;color:var(--ink)}
.sa-pin{background:#eb942e;width:8px;height:8px;display:inline-block;border-radius:2px;margin-right:6px}
.sa-pin.sa-low{background:#119d89}
.sa-metrics{display:grid;grid-template-columns:1fr 1fr;padding:20px 24px;gap:16px 24px;align-items:center}
.sa-value{display:grid;gap:4px;color:var(--dim);font-size:13px}
.sa-value strong{font-size:23px;font-weight:620;color:var(--ink);letter-spacing:-.65px;line-height:1.25}
.sa-value small{font-weight:450;margin-left:5px;letter-spacing:0}
.sa-shell .sa-heading{margin:27px 0 12px}
.sa-modes{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}
.sa-root .sa-mode{display:flex;flex-direction:column;gap:6px;padding:18px 19px;align-items:stretch}
.sa-root .sa-mode[aria-pressed=true]{border-color:var(--sea);box-shadow:inset 0 0 0 .5px var(--sea);background:var(--soft)}
.sa-root .sa-mode:hover:not(:disabled){border-color:var(--sea)}
.sa-mode strong,.sa-toggle strong{font-size:15px;font-weight:620;color:var(--ink)}
.sa-mode strong small{margin-left:8px;font:12px ui-monospace,monospace}
.sa-mode>span{font-size:13px;color:var(--dim)}
.sa-symbol{width:34px;height:34px;background:var(--light);border-radius:10px;margin-bottom:5px}
.sa-mode[aria-pressed=true] .sa-symbol{color:var(--sea);background:var(--paper)}
.sa-radio{width:18px;height:18px;border-radius:50%;border:1px solid var(--edge)}
.sa-mode[aria-pressed=true] .sa-radio{background:#08786c;color:white;border:0}
.sa-switches{display:grid;grid-template-columns:1fr 1fr;overflow:hidden}
.sa-shell .sa-toggle{display:flex;align-items:center;justify-content:space-between;padding:18px 21px;gap:16px}
.sa-shell .sa-toggle+.sa-toggle{border-left:1px solid var(--edge)}
.sa-toggle strong{font-size:14px}
.sa-toggle small{display:block;margin-top:3px}
.sa-toggle i{width:36px;height:21px;display:block;padding:3px;border-radius:21px;background:color-mix(in srgb,var(--ink) 28%,var(--paper));flex-shrink:0}
.sa-toggle i:before{content:"";display:block;width:15px;height:15px;background:white;border-radius:50%;box-shadow:0 1px 3px #0002;transition:transform .15s}
.sa-toggle[aria-checked=true] i{background:#08786c}
.sa-toggle[aria-checked=true] i:before{transform:translateX(15px)}
.sa-root .sa-details{grid-template-columns:repeat(2,minmax(0,1fr));align-items:start}
.sa-stack{display:grid;gap:16px;min-width:0}
.sa-facts{padding:19px 21px}
.sa-facts h2{margin-bottom:10px}
.sa-facts>div{display:flex;justify-content:space-between;gap:16px;font-size:13px;color:var(--dim);padding:8px 0;overflow-wrap:anywhere}
.sa-facts b{text-align:right;font-weight:540;color:var(--ink)}
.sa-facts>div+div,.sa-field+.sa-field{border-top:1px solid var(--edge)}
.sa-shell .sa-tools{flex-wrap:wrap}
.sa-shell .sa-search{flex:1;min-width:165px;justify-content:flex-start}
.sa-search input{width:100%;outline:0;min-width:0}
.sa-search input:focus-visible{outline:none}
.sa-shell .sa-search:focus-within{border-color:var(--sea)}
.sa-shell .sa-edit p{margin:12px 0 16px}
.sa-shell .sa-tools select{max-width:100%;cursor:pointer;color:var(--ink);padding-right:20px}
.sa-field{display:grid;align-items:center;gap:12px;grid-template-columns:minmax(0,1fr) max-content 130px;padding:13px 20px}
.sa-field code{display:block;font:12px/1.6 ui-monospace,Consolas,monospace;color:var(--dim);overflow-wrap:anywhere}
.sa-field strong{font-size:13px;font-weight:550}
.sa-shell .sa-field input{width:100%;text-align:right;background:var(--light);font-variant-numeric:tabular-nums}
.sa-shell .sa-field.sa-dirty input{border-color:var(--sea);background:var(--soft)}
.sa-shell .sa-action{position:sticky;bottom:0;padding:12px 0;background:var(--paper);box-shadow:0 -1px 0 var(--edge);padding-inline:12px;justify-content:flex-end;flex-wrap:wrap}
.sa-action span{font-size:13px;margin-right:auto}
.sa-shell button.sa-primary,.sa-shell button.sa-primary:hover:not(:disabled){background:#08786c;color:white;border-color:#08786c}
.sa-shell button.sa-danger{color:#bc4533}
.sa-empty{display:flex;align-items:center;justify-content:center;gap:12px;padding:48px;color:var(--dim)}
.sa-banner{color:var(--dim);margin:-8px 0 15px;font-size:13px}
.sa-shell .sa-toast{position:sticky;top:10px;box-shadow:0 6px 25px #12262622;background:var(--paper);z-index:3;padding:11px 15px;margin-bottom:14px;border:1px solid var(--edge);border-left:3px solid #eb942e;font-size:13px;border-radius:10px;overflow-wrap:anywhere}
.sa-shell .sa-toast.sa-ok{color:var(--sea);border-left-color:var(--sea)}
.sa-toast button{margin-left:auto}
@container sa (max-width:760px){
  .sa-top,.sa-root .sa-details,.sa-switches{grid-template-columns:1fr}
  .sa-metrics{grid-template-columns:repeat(4,1fr);padding:15px 20px;gap:12px}
  .sa-value strong{font-size:19px}
  .sa-root .sa-mode{padding:14px}
  .sa-shell .sa-toggle+.sa-toggle{border-left:none;border-top:1px solid var(--edge)}
  .sa-shell .sa-toggle{padding:14px 18px}
}
@container sa (max-width:565px){
  .sa-shell{padding:19px 14px 24px}
  .sa-root h1{font-size:17px}
  .sa-brand small,.sa-shell nav svg{display:none}
  .sa-shell .sa-controls,.sa-shell .sa-brand{gap:6px}
  .sa-shell .sa-btn{padding:6px 8px;min-height:32px}
  .sa-root .sa-shell nav{gap:18px;margin:13px 0 16px}
  .sa-shell nav button{font-size:13px;gap:4px}
  .sa-root header{flex-wrap:wrap}
  .sa-modes{grid-template-columns:1fr;gap:9px}
  .sa-metrics{grid-template-columns:1fr 1fr}
  .sa-root .sa-mode{display:grid;grid-template-columns:35px minmax(0,1fr) 18px;gap:3px 12px;align-items:center}
  .sa-mode .sa-line{display:contents}
  .sa-symbol,.sa-radio{grid-row:1/3;margin:0}
  .sa-mode strong,.sa-mode>span{grid-column:2}
  .sa-radio{grid-column:3}
  .sa-context{padding:16px;gap:12px;min-width:0}
  .sa-shell .sa-heading{margin-top:20px}
  .sa-field{padding:11px 14px;grid-template-columns:minmax(0,1fr) 90px;gap:3px 10px}
  .sa-field small{grid-column:1}
  .sa-field input{grid-column:2;grid-row:1/3}
  .sa-shell .sa-legend{gap:10px}
}
@container sa (max-width:390px){.sa-status{font-size:0;gap:0;margin-right:4px}.sa-root .sa-shell nav{gap:12px}.sa-shell .sa-heading{flex-wrap:wrap}.sa-shell .sa-count{font-size:12px}}
@media(prefers-reduced-motion:reduce){.sa-root *,.sa-root *:before{transition:none!important}}
`;
    function RailIcon({ size }) {
      const edge = typeof size === "number" ? size : 20;
      return h("svg", {
        width: edge,
        height: edge,
        viewBox: "0 0 20 20",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.5,
        strokeLinecap: "round",
        "aria-hidden": "true",
      },
        h("path", { d: "M3 6h14M3 10h14M3 14h14" }),
        h("circle", { cx: 7, cy: 6, r: 2.1, fill: "var(--dsw-alias-bg-layer-1, #fff)" }),
        h("circle", { cx: 13, cy: 10, r: 2.1, fill: "var(--dsw-alias-bg-layer-1, #fff)" }),
        h("circle", { cx: 8, cy: 14, r: 2.1, fill: "var(--dsw-alias-bg-layer-1, #fff)" }),
      );
    }

    function railLabel(ctx) {
      try {
        // 可选服务只走 ctx.get：裸读 ctx.locale 会撞 Cordis 的 inject 守卫
        // （v0.2.0 装载事故的同一类错误），这里不能再犯。
        const locale = ctx.get?.("locale")?.getSnapshot?.().locale;
        if (String(locale ?? "").toLowerCase().startsWith("zh")) return "控制栏";
      } catch {
        // 语言服务不可用：退回英文标签，不影响页面本身
      }
      return "Control bar";
    }
    const inject = ["slots"];

    // On DSH 0.4.1-alpha.1 detaching an agent removes its row even when
    // persistence still owns the session. Only the host can tell a detach
    // from deletion. Reconcile the list without opening any conversations.
    function watchSessionList(ctx) {
      let sessions;
      try { sessions = ctx.get?.("sessions"); } catch { return; }
      const list = sessions?.list;
      if (typeof list?.subscribe !== "function" || typeof list.getSnapshot !== "function" || typeof sessions.refresh !== "function") return;
      let previous = list.getSnapshot();
      if (!Array.isArray(previous?.ids) || !previous.byId) return;
      let timer, busy = false, dirty = false, stopped = false;
      function schedule() {
        dirty = true;
        if (busy || timer !== undefined) return;
        timer = setTimeout(pull, 180);
      }
      async function pull() {
        timer = undefined;
        dirty = false;
        busy = true;
        try {
          await sessions.refresh();
        } catch {
          // The desktop may itself be disconnecting. It refreshes on reconnect.
        } finally {
          busy = false;
          // The host merges removals received during a pull over its result.
          if (dirty) schedule();
        }
      }
      const unsubscribe = list.subscribe(() => {
        const before = previous;
        previous = list.getSnapshot();
        if (stopped || before.phase !== "ready" || previous.phase !== "ready") return;
        if (before.ids.length > previous.ids.length ||
            (before.ids.length === previous.ids.length && before.ids.some(id => !previous.byId[id]))) schedule();
      });
      // Also recover rows removed before this plugin was enabled.
      if (previous.phase === "ready") schedule();
      return () => {
        stopped = true;
        unsubscribe();
        // UI teardown can precede backend detachment. Leave a single trailing
        // refresh on the host service, never a subscription or polling loop.
        clearTimeout(timer);
        timer = undefined;
        schedule();
      };
    }

    function apply(ctx) {
      ctx.effect(() => watchSessionList(ctx), "stream-agent-ui: session list");
      ctx.effect(() => {
        const style = document.createElement("style");
        style.dataset.dshStreamAgentUi = "control";
        style.textContent = CSS;
        document.head.appendChild(style);
        return () => style.remove();
      }, "stream-agent-ui: styles");

      ctx.effect(() => ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
        name: "sidebar.panellist",
        id: "stream-agent",
        order: 55,
        label: () => railLabel(ctx),
      }, RailIcon)), "stream-agent-ui: rail icon");

      // Optional on older desktop clients without a session event window.
      ctx.effect(() => ctx.slots.inject("conversation.input.dock", () => ctx.slots.register({
        name: "conversation.input.dock", id: "stream-agent-history", order: 10,
        inject: sessionId => {
          try {
            const binding=ctx.get?.("sessions")?.binding?.(sessionId);
            const locale=ctx.get?.("locale")?.getSnapshot?.().locale;
            return {historySource:binding?.eventSource,historyId:sessionId,zh:!locale||String(locale).startsWith("zh")};
          } catch { return {}; }
        },
      }, ReasoningDock)), "stream-agent-ui: session reasoning");

      ctx.effect(() => ctx.slots.inject("main", () => ctx.slots.register({
        name: "main",
        key: "stream-agent",
      }, ControlPage)), "stream-agent-ui: control page");
    }

    const exports={};
    exports.NS = NS;
    exports.ROUTE = ROUTE;
    exports.TEXT = TEXT;
    exports.apply = apply;
    exports.inject = inject;
    return exports;
  }
});
