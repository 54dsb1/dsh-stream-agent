import { createHash } from 'node:crypto';
import { FUNCTION_TOOLS, parseFunctions, type Call } from '../../kernel/function-tools.ts';
import { secretPathInObject } from '../../kernel/security.ts';
import type { ProgramStep } from '../stream-contracts.ts';

// The wire names match the scoped SDK. They are projections, not new
// host registrations. A single scoped run_code remains the execution root.
const standard = new Map([
  ['read', 'read_file'], ['write', 'write_file'], ['edit', 'edit_file'],
  ['streambash', 'shell'], ['grep', 'grep'],
]);
// Keep permission changes on the host's explicit run_code approval path.
const shellOptions = { workdir:'string', cwd:'string', timeoutMs:'number', description:'string' } as const;
const firstParty = new Set([
  ...standard.keys(), 'apply_patch', 'create_goal', 'get_goal', 'glob', 'job_kill', 'job_list',
  'job_output', 'list_agents', 'pwsh', 'read_image', 'send_message', 'skill', 'subagent',
  'subagent_fork', 'todo_write', 'update_goal', 'wait_agent',
]);
const marker = 'Available \x60run_code\x60 tool ';
const only = '\x60run_code\x60 is the only tool you can call directly — a tool call naming any other tool fails. ' +
  'Reach every tool the SDK declares below from inside the program.';

// Compact the duplicated 0.4.1 TypeScript REPL introduction only as a pair.
// A host edit, custom tool description or different SDK keeps both originals.
// Preserve the parameter schema and the full module, environment, lifetime,
// permission, recovery and cancellation instructions after the introduction.
function nativeGuide(header: string, tool: ProgramStep['tools'][number]) {
  const boundary = header.indexOf('Program-only SDK bindings:');
  const modules = tool.description.indexOf('Use await import');
  const digest = (s: string) => createHash('sha256').update(s).digest('hex');
  if (boundary < 0 || modules < 0 ||
      digest(header.slice(0, boundary).trim()) !== 'd2f589e24a311f6e60dd04113d1f59160c122212701241acae8f3dbd0110a0ed' ||
      digest(tool.description) !== '0495d3de8e85890dc12933185178c6eb6a91e4a689e2b2d0ec77eec6e4101b32') return;
  const intro = [
    'Inside run_code, use await tools.name(args) with lossless JSON, or tools["my-tool"](args). Only separate function schemas are directly callable.',
    'Promise.all can overlap independent reads. Mutations run alone in order. Await dependencies. Catch ToolCallError (toolName, message) to continue after failure.',
    'Only inspect(...values) reaches the conversation. Select relevant text or images. For the normal line-numbered view use inspect(await tools.read({file_path:"README.md"})).',
  ].join(' ');
  const description = [
    'Execute strict TypeScript REPL code with a short description. Use erasable syntax, top-level await and inspect, no enums, namespaces, top-level return, console, eval or new Function. Types are advisory.',
    'Use ordinary strings for commands and files. Join quoted lines with newlines for file contents. Reserve raw templates for short literal backslashes.',
    'Use globalThis for explicit globals. Each call receives copies of prior top-level bindings including imports. Redeclare or reuse each name, never both. Avoid block var. Assignment even to a copied const passes forward, while earlier closures retain their own copies. Share mutations via objects. A failed redeclaration preserves the previous value.',
  ].join(' ') + ' ' + tool.description.slice(modules);
  return { header: intro + '\n\n' + header.slice(boundary), tool: { ...tool, description } };
}

/** Recognize only the generated 0.4.1 TypeScript SDK. Preserve other host
 * sections and third-party tool guides byte for byte. Do not derive tools
 * from user messages, workspace rules or the model's own output. */
export function projectProgram(program: ProgramStep, restriction: string, nativeReads = false): ProgramStep | undefined {
  const { sdk, prompt, tools } = program;
  if (!sdk || restriction !== only || !prompt.includes(only) || !prompt.includes(sdk) ||
      tools.length !== 1 || tools[0]?.name !== 'run_code' || !sdk.includes('declare function inspect(')) return;
  const [header, ...blocks] = sdk.split(marker);
  const available = new Set<string>();
  const declarations: string[] = [];
  let stringStreams = false;
  let replaceAll = false;
  const shellProperties: Record<string, { type: string }> = {};
  for (const block of blocks) {
    const match = /^\x60(\w+)\x60:\n+([\s\S]*?)\x60\x60\x60ts\ntools\.(\w+): \(args: ([\s\S]*?)\) => Promise<([\s\S]*?)>\n\x60\x60\x60\s*$/.exec(block);
    if (!match || !firstParty.has(match[1]!)) {
      declarations.push(marker + block);
      continue;
    }
    const [, name, description, binding, input, output] = match;
    if (name !== binding || available.has(name!)) return;
    available.add(name!);
    // Keep input types including permission flags. Preserve patch syntax
    // examples, which the host places in a parameter comment.
    const compact = (type: string) => type.replace(/\/\*\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim();
    const args = name === 'apply_patch' ? input!.trim() : compact(input!);
    // Mirror only top-level optional fields of a recognized flat SDK record.
    if (nativeReads && (name === 'streambash' || name === 'edit') && /^\{[^{}]*\}$/.test(args)) {
      const members = new Set(args.slice(1,-1).split(';').map(m => m.trim()));
      if (name === 'edit') replaceAll = members.has('replace_all?: boolean');
      else for (const [key,type] of Object.entries(shellOptions)) {
        if (members.has(key + '?: ' + type)) shellProperties[key] = { type };
      }
    }
    const returns = compact(output!);
    if (nativeReads && name === 'streambash') {
      stringStreams = /[;{] stdout: string; stderr: string;/.test(returns);
    }
    const detail = (['read', 'streambash', 'pwsh'].includes(name!) || (nativeReads && (name === 'grep' || name === 'glob'))) ? ' => Promise<' + returns + '>' : '';
    const guide = ['apply_patch','pwsh','streambash','skill','subagent','subagent_fork','send_message'].includes(name!)
      ? '\n' + description!.trim() : '';
    declarations.push('tools.' + name + ': (args: ' + args + ')' + detail + guide);
  }
  const aliases: Array<ProgramStep['tools'][number]> = [];
  for (const [name, canonical] of standard) {
    if (!available.has(name)) continue;
    const spec = FUNCTION_TOOLS.find(t => t.name === canonical)!;
    const { properties, required } = spec.parameters;
    const file = ['read','write','edit'].includes(name);
    const field = (k: string) => file && k === 'path' ? 'file_path' : k;
    const shellGuide = nativeReads
      ? "Run POSIX commands directly. For multiline Python use a single heredoc, e.g. python - <<'PY'\nprint(42)\nPY"
      : 'Run a POSIX shell command or multi-line script. Use python for Python 3 on Windows.';
    aliases.push({ name, description: name === 'streambash' ? shellGuide :
      name === 'edit' && replaceAll ? 'Replace an exact match. Set replace_all only to change every occurrence.' : spec.description,
      parameters: { ...spec.parameters, required: required.map(field),
        properties: { ...Object.fromEntries(Object.entries(properties).map(([k,v]) => [field(k),v])),
          ...(name === 'edit' && replaceAll ? { replace_all: { type: 'boolean' } } : {}),
          ...(name === 'streambash' ? shellProperties : {}) } } });
  }
  if (nativeReads && available.has('glob')) aliases.push({
    name:'glob', description:'Find files matching a glob in the workspace. Patterns without a slash match at any depth.',
    parameters:{ type:'object', properties:{ pattern:{ type:'string' }, path:{ type:'string' } }, required:['pattern'], additionalProperties:false },
  });
  if (!aliases.length) return;
  const guide = nativeReads && available.has('streambash')
    ? 'Use the supplied functions directly. For a single command or Python heredoc call streambash({command}) directly. ' +
      'Use run_code for TypeScript or other SDK tools.' +
      (stringStreams ? ' Inside run_code, tools.streambash returns plain strings: inspect(r.stdout, r.stderr, r.exitCode).' : '')
    : 'Use the supplied functions directly for ordinary actions. For combined operations use run_code with the SDK below.';
  const compact = nativeReads ? nativeGuide(header!.trim(), tools[0]!) : undefined;
  const compactSdk = [compact?.header ?? header!.trim(), ...declarations].join('\n\n');
  // Literal replacements: SDK text may contain dollar signs and replacement metacharacters.
  return { ...program, prompt: prompt.replace(only, () => guide).replace(sdk, () => compactSdk),
    tools: [...aliases, compact?.tool ?? tools[0]!] };
}

// A provider can revise JSON while streaming. Never speculate or merge on
// an ambiguous object (including two keys with different JSON escapes).
// Only flat literal records are eligible. JSON.parse validates the syntax.
export function flatObject(raw: string, allowReplaceAll = false): Record<string, unknown> | undefined {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  const fields = Object.keys(record);
  if (fields.some(key => !(allowReplaceAll && key === 'replace_all' && typeof record[key] === 'boolean') &&
      !['string', 'number'].includes(typeof record[key]))) return;
  // Only flat objects survive the checks above. Count separators outside
  // strings in one bounded-stack pass, including escaped property names.
  let count = 0, quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quoted && ch === '\\') i++;
    else if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === ':') count++;
  }
  return count === fields.length ? record : undefined;
}

/** Validate the whole batch before submitting any program. The caller
 * preserves the original request bytes for provider replay and pairing. */
export function asProgram(call: Call, tools: ProgramStep['tools']): string | undefined {
  return projectShortcut(call, tools)?.body;
}

export function projectShortcut(call: Call, tools: ProgramStep['tools']) {
  const tool = tools.find(t => t.name === call.name);
  if (!call.name || !tool) return;
  const canonical = standard.get(call.name);
  if (!canonical && call.name !== 'glob') return;
  const replaceAll = call.name === 'edit' && (tool.parameters.properties as { replace_all?: { type?: string } } | undefined)?.replace_all?.type === 'boolean';
  const args = flatObject(call.arguments, replaceAll);
  if (!args || secretPathInObject(args)) return;
  let normalized = args;
  if (call.name === 'streambash') {
    const { command, ...options } = args;
    const fields = tool.parameters.properties;
    if (Object.hasOwn(options,'workdir') && Object.hasOwn(options,'cwd')) return;
    for (const [key,value] of Object.entries(options)) {
      if (!fields || !Object.hasOwn(fields,key) || !Object.hasOwn(shellOptions,key)) return;
      if (key === 'timeoutMs') {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return;
      } else if (typeof value !== 'string' || !value.trim() || value.includes('\0')) return;
    }
    // parseFunctions validates the command. Keep the full object for DSH,
    // which resolves the workdir, clamps timeouts and enforces permissions.
    normalized = { command };
  } else if (['read','write','edit'].includes(call.name)) {
    if (!Object.hasOwn(args,'file_path') || Object.hasOwn(args,'path')) return;
    const { file_path, ...rest } = args;
    if (Object.hasOwn(rest, 'replace_all')) {
      if (!replaceAll || typeof rest.replace_all !== 'boolean') return;
      delete rest.replace_all; // Keep the flag in args for DSH, validate the remaining fields as edit_file.
    }
    normalized = { path: file_path, ...rest };
  }
  const compact = JSON.stringify(args);
  if (call.name === 'glob') {
    if (typeof args.pattern !== 'string' || !args.pattern.trim() ||
        (args.path !== undefined && typeof args.path !== 'string') ||
        Object.keys(args).some(k => k !== 'path' && k !== 'pattern')) return;
  } else if (!parseFunctions([{ ...call, name:canonical, arguments:normalized === args ? compact : JSON.stringify(normalized) }])) return;
  const code = 'inspect(await tools.' + call.name + '(' + compact + '))';
  return { compact, body: JSON.stringify({ code, description: 'Workspace ' + call.name }) };
}
