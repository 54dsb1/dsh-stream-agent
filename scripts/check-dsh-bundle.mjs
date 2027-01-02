import { readFileSync, mkdtempSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const modules = process.argv[2] ?? process.env.DSH_DESKTOP_MODULES;
if (!modules) throw new Error('Provide the DSH desktop node_modules/@deepseek-ai directory');
const bundle = resolve(process.argv[3] ?? '.');
const home = mkdtempSync(resolve(tmpdir(), 'dsh-stream-bundle-'));
process.env.DSH_HOME = home;
process.env.STREAM_AGENT_STATE_DIR = resolve(home, 'stream-agent');
const load = name => import(pathToFileURL(resolve(modules, name, 'lib/index.js')).href);
const host = await load('dsh-app-boot');
const manifest = dir => JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8'));
const pkg = manifest(bundle);
console.log('DSH', host.getDshRuntimeVersion());
assert.equal(host.evaluatePluginCompatibility(pkg, {}, host.getDshRuntimeVersion()), undefined);

// Compose the desktop overlays in order. The plugin may replace the loop,
// but it must leave the default preset and its scoped tool registry intact.
const desktop = resolve(modules, 'dsh-web-app');
const layers = [
  host.loadOverlayPatches('dsh', resolve(modules, 'dsh-base/cordis.patch.yml')),
  ...manifest(desktop).dsh.bundle.patch.map(file => host.loadOverlayPatches('dsh', resolve(desktop, file))),
  host.loadOverlayPatches('dsh', resolve(bundle, pkg.dsh.bundle.patch)),
];
const entries = host.composeEntries(layers, message => console.warn(message));
const find = id => entries.find(x => x.id === id);
assert.equal(find('agent-preset-registry')?.config.default, 'ptc');
assert.ok(find('preset-ptc')?.config.plugins.some(x => x.id === 'tool-registry-ptc' && !x.disabled));
for (const id of ['agent-loop', 'tool-plugin-manager', 'stream-agent', 'stream-agent-streambash']) {
  const row = find(id);
  assert.ok(row, id);
  assert.equal(!!row.disabled, !id.startsWith('stream-agent'), id);
}
assert.equal(entries.filter(x => x.id?.startsWith('stream-agent')).length, 8);

const { Context } = await load('cordis');
const ctx = new Context();
const use = async (definition, config) => {
  const fiber = ctx.use(definition.default ?? definition, config);
  await fiber;
  assert.ok(fiber.isReady, fiber.name);
  // A Cordis 4.3.1 Fiber is thenable and resolves to void. Do not let
  // the async function assimilate it and lose the teardown handle.
  return { ctx: fiber.ctx, dispose: () => fiber.dispose() };
};
ctx.provide('llm', { stream() { throw new Error('Unexpected request'); } });
ctx.provide('loader', { import: name => load(name.split('/')[1]) });
await use(await load('dsh-storage'));
await use(await load('dsh-storage-json'), { root: resolve(home, 'storage') });
await use(await load('dsh-session-persistence-jsonl'), { root: resolve(home, 'sessions') });
for (const name of ['session-data-persisted','session-projection','session-store','agent','system-prompt','tools','tool-registry-native']) {
  await use(await load('dsh-' + name));
}
const active = [];
for (const row of entries.filter(r => r.id?.startsWith('stream-agent'))) {
  const plugin = await import(row.name);
  const config = { ...row.config, announce: false, announceTakeover: false };
  if (row.id === 'stream-agent-streambash') config.enabled = process.platform === 'win32';
  active.push(await use({ name: row.id, inject: row.inject, apply: plugin.default ?? plugin.apply },config));
}
assert.ok(ctx.get('streamAgentRuntime'));
const tools = ctx.get('tools');
if (process.platform === 'win32') {
  const shell = tools.get('streambash');
  assert.ok(shell, 'StreamBash missing');
  await assert.rejects(shell.execute({ command: 'echo unconfined' }), /sandbox policy unavailable/);
}
for (const fiber of active.reverse()) await fiber.dispose();
assert.equal(ctx.get('streamAgentRuntime'), undefined);
assert.equal(tools.get('streambash'), undefined);
console.log('PASS 8 Cordis entries, tool registration, policy refusal and clean detach');
