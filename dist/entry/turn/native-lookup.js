import { flatObject } from '../session/program-shortcuts.js';
                                                           
import { secretPathInObject } from '../../kernel/security.js';
import { asyncArgs } from './stream-probes.js';

// This is deliberately not a JavaScript evaluator. Accept only a flat record
// of strings and positive decimal integers. Consume every character, including
// the wrapper. Always generate the executable program from the checked data.
function literalRecord(source        )                                      {
  const record                          = Object.create(null);
  const property = /\s*(?:"([a-z_]+)"|'([a-z_]+)'|([a-z_]+))\s*:\s*("(?:[^"\\\x00-\x1f]|\\["\\\/bfnrt])*"|'[^'\\\x00-\x1f]*'|[1-9]\d*)\s*(,|$)/y;
  let pos = 0;
  while (pos < source.length) {
    property.lastIndex = pos;
    const part = property.exec(source);
    if (!part) return;
    const field = (part[1] ?? part[2] ?? part[3]) ;
    if (Object.hasOwn(record, field) || field.startsWith('_')) return;
    const value = part[4] ;
    record[field] = value.startsWith("'") ? value.slice(1,-1) : JSON.parse(value);
    pos = property.lastIndex;
  }
  return record;
}

                                                                                       

export function lookup(call      , allowed                     , workspace         )                     {
  if (call.arguments.length > 4096 || !call.arguments.trimEnd().endsWith('}')) return;
  if (call.name !== 'run_code' && !allowed.has(call.name ?? '')) return;
  const input = flatObject(call.arguments);
  if (!input) return;
  let name = call.name;
  const throughProgram = name === 'run_code';
  let raw = call.arguments;
  if (throughProgram) {
    if (typeof input.code !== 'string' || typeof input.description !== 'string' || !input.description.trim() ||
        Object.keys(input).some(k => k !== 'code' && k !== 'description')) return;
    const match = /^\s*inspect\s*\(\s*await\s+tools\.(read|grep|glob)\s*\(\s*\{([^]*)\}\s*\)\s*\)\s*;?\s*$/.exec(input.code);
    if (!match) return;
    name = match[1] ;
    const args = literalRecord(match[2] );
    if (!args || secretPathInObject(args)) return;
    raw = JSON.stringify(args);
  }
  if ((name !== 'read' && name !== 'grep' && name !== 'glob') || !allowed.has(name)) return;
  const args = asyncArgs(name, raw, workspace, true);
  if (!args) return;
  return { tool: name, key: name + ':' + args, ...(throughProgram ? { program: JSON.stringify({
    code: 'inspect(await tools.' + name + '(' + args + '))', description: input.description,
  }) } : {}) };
}
