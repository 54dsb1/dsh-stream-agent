                                                                                
                                                           
import { sha256Text } from '../compaction-runtime.js';

                        
                       
                                                                  
 
                                                                
                                                                                                               
const object = (value         )                                   =>
  !!value && typeof value === 'object' && !Array.isArray(value);

// Capture only the new events for a single opaque program. Never snapshot the
// conversation. The official in-memory reader resolves immediately. A slower
// or missing adapter cannot hold up the command or the next model request.
export function programWindow(agent         ) {
  try {
    const session = (agent                                        )?.session;
    if (!session || typeof session.readEvents !== 'function') return;
    const from = session.seq;
    if (!Number.isSafeInteger(from) || from < 0) return;
    return async (id        , turn        , step        )                                => {
      try {
        const to = session.seq;
        if (!Number.isSafeInteger(to) || to <= from || to - from > 128) return;
        const events = await Promise.race([session.readEvents(from, to),
          new Promise           (resolve => setImmediate(resolve))]);
        if (!events || events.length !== to - from) return;
        return programActions(events, id, turn, step);
      } catch { return; }
    };
  } catch { return; }
}

// Trust only completed dispatches for this exact host owner, bounded by the
// paired outer call/result. Ignore plugin notes and untrusted program text.
export function programActions(events                  , id        , turn        , step        )                       {
  let open = false;
  const actions           = [];
  const seen = new Set        ();
  for (const {type, data} of events) {
    if (!data) continue;
    if (type === 'tool/call' && data.callId === id) {
      if (open || data.name !== 'run_code' || data.turn !== turn || data.step !== step) return;
      open = true;
    } else if (open && type === 'tool/result' && object(data.message) && data.message.toolCallId === id) {
      return data.turn === turn && data.step === step && actions.length ? actions : undefined;
    } else if (open && type === 'tool/ptc-dispatch' && data.rootCallId === id && data.parentCallId === id) {
      const sub = data.subCallId;
      if (typeof sub !== 'string' || !sub || seen.has(sub) || typeof data.name !== 'string' ||
          typeof data.isError !== 'boolean' || !object(data.arguments)) return;
      seen.add(sub);
      actions.push({name:data.name, args:data.arguments, failed:data.isError,
        meta: object(data.meta) ? data.meta : undefined });
    }
  }
}

                  
             
                 
                
                 
                  
                              
                       
                         
                                  
 

// A script may read different ranges or options on every pass. A literal
// table source is a grouping signal only. Never cache or suppress a call.
function observeTable(shell        , command        , output        , evidence              ) {
  if (!/(?:^|\n)[ \t]*(?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)?[ \t]+-[ \t]*<</i.test(command) ||
      /(?:Traceback \(most recent call last\)|\[exit code: [1-9]|\[timed out)/.test(output)) return;
  if (/\.(?:save|to_excel|to_csv|to_parquet)\s*\(/.test(command)) {
    evidence.tableSave = true;
    return;
  }
  const loads = /^[ \t]*(?:\w+[ \t]*=[ \t]*)?(?:\w+\.)?(?:load_workbook|read_excel|read_csv|read_parquet|read_table)\([ \t]*(["'])([^'"\r\n]{1,512})\1[ \t]*[,)]/gm;
  const first = loads.exec(command);
  if (!first) return;
  // Workbooks are often opened twice for formulas and cached values. Only
  // combine literal reads of the same source, never unrelated files.
  for (let next = loads.exec(command); next; next = loads.exec(command)) {
    if (next[2] !== first[2]) return;
  }
  const dir = shell.args.workdir ?? shell.args.cwd;
  evidence.tableSource = sha256Text(JSON.stringify([shell.name,dir,first[2]]));
}

export function recordProgram(sample        )       {
  const { request, code, output, failed, book, evidence } = sample;
  // Count the outer response once, before storage replaces large text with
  // a preview. Never count uninspected inner dispatches or failed actions.
  if (!failed) evidence.programResultChars += output.length;
  let actions = sample.actions;
  // A projected action already has validated arguments. It needs no session read.
  if (!actions && !failed && request && request.name && request.name !== 'run_code') {
    actions = [{name:request.name, args:JSON.parse(request.arguments), failed:false}];
  }
  // A nested write can succeed even when a later statement throws. Never
  // display any inner result that the program didn't choose to inspect.
  const writes = new Map                            ();
  let unknown = false;
  for (const { name, args, meta, failed: rejected } of actions ?? []) {
    if (name === 'apply_patch') {
      const diffs = meta?.diffs;
      if (!Array.isArray(diffs)) { if (!rejected) unknown = true; continue; }
      if (diffs.length > 128) { unknown = true; continue; }
      for (const diff of diffs) {
        if (!object(diff) || typeof diff.path !== 'string' || !diff.path) unknown = true;
        else writes.set(diff.path, undefined);
      }
    } else if (!rejected && (name === 'write' || name === 'edit')) {
      if (typeof args.file_path !== 'string' || !args.file_path) { unknown = true; continue; }
      const path = args.file_path;
      const content = name === 'write' && typeof args.content === 'string' ? args.content : undefined;
      writes.set(path, content);
      if (name === 'write') evidence.programWrites.set(path, sample.id);
    }
  }
  if (unknown || writes.size) evidence.programChanged = true;
  if (unknown) {
    book.invalidateScripts();
    sample.invalidate();
  } else for (const [path,content] of writes) {
    book.noteScript(path, content);
    sample.invalidate(path);
  }

  if (failed || typeof code !== 'string' || code.length > 32768 || output.length > 65536 || !output.trim()) return;
  const shells = actions?.filter(a => ['streambash','bash','pwsh'].includes(a.name));
  const shell = shells?.length === 1 ? shells[0] : undefined;
  const command = shell?.args.command;
  // Inspect the executed command, not scripts embedded in write content or
  // comments. Do not attribute a combined output to one of several commands.
  if (shell && typeof command === 'string' && command.length <= 32768) {
    // A Python process per case can dominate a small correctness check. Only
    // retain the outer call id, never the script or an inferred case count.
    if (!shell.failed && /\bsubprocess\.(?:run|call|check_call|check_output|Popen)\s*\(/.test(command) &&
        /(?:^|\n)[ \t]*(?:for\b[^\n:]+\bin\b|while\b)[^\n:]+:/.test(command)) evidence.processLoopId = sample.id;
    if (shell.name === 'pwsh' && /\b(?:python|py)(?:\.exe)?\s+(?:-\s*<<|-c\s+")/i.test(command) &&
        /(?:ParserError:|SyntaxError: unterminated string literal)/.test(output) &&
        /\[exit code: [1-9]/.test(output)) evidence.pwshQuoting = true;
    if (!shell.failed) {
      // The native PTC host exposes pwsh streams as objects and StreamBash
      // streams as strings. Never recover uninspected data or rerun a script.
      if (shell.name === 'streambash' && actions?.length === 1 && request?.name === 'run_code' &&
          output.length <= 128 && /^(?:0\s+)?undefined(?:\s+undefined)*$/.test(output.trim()) &&
          /\btools\.streambash\s*\(/.test(code) && /\.(?:stdout|stderr)\??\.text\b/.test(code)) {
        evidence.shellTextMismatch = true;
      }
      observeTable(shell,command,output,evidence);
      const measured = evidence.add(command, output);
      const profiled = evidence.programTiming(command, output);
      const script = shell.args.workdir === undefined && shell.args.cwd === undefined && book.executedScript(command, output);
      evidence.profile ||= script;
      if ((measured || profiled || script) && evidence.measuredCommands.size < 16) {
        evidence.measuredCommands.add(sha256Text(JSON.stringify([shell.name, shell.args.workdir, shell.args.cwd, command])));
      }
    }
  }
  const key = sha256Text(JSON.stringify([code, output]));
  if (actions) {
    evidence.result(key, output);
  } else {
    // Compatibility path for hosts that do not expose PTC dispatches.
    if (request?.name === 'run_code') evidence.profile ||= book.scriptMeasurement(code, output);
    evidence.program(code, output, key);
  }
}
