import type { DshScopeLike } from './agent-contracts.ts';
import { getService } from '../cordis-compat.ts';

interface Loader {
  import?(specifier: string): Promise<unknown>;
  internal?: { import?(id: string, base?: unknown, opts?: unknown): Promise<unknown> };
}

// The host must see its own copy of Cordis services. Share in-flight imports
// only within that loader and allow retry after a plugin was mounted later.
const modules = new WeakMap<object, Map<string, Promise<unknown>>>();
const standalone = {};

async function resolveModule(loader: Loader | undefined, id: string): Promise<unknown> {
  const sources = [() => loader?.import?.(id), () => loader?.internal?.import?.(id, undefined, {}), () => import(id)];
  for (const load of sources) {
    try {
      const result = await load();
      if (result != null) return result;
    } catch {
      /* Optional host module. Try the next resolver. */
    }
  }
  return undefined;
}

export async function acquireHostModule(ctx: unknown, specifier: string): Promise<unknown | undefined> {
  const loader = getService<Loader>(ctx, 'loader');
  const owner = loader && (typeof loader === 'object' || typeof loader === 'function') ? loader : standalone;
  let cache = modules.get(owner);
  if (!cache) modules.set(owner, (cache = new Map()));
  const existing = cache.get(specifier);
  if (existing) return existing;
  const pending = resolveModule(loader, specifier);
  cache.set(specifier, pending);
  try {
    const mod = await pending;
    if (mod === undefined) cache.delete(specifier);
    return mod;
  } catch (error) {
    cache.delete(specifier);
    throw error;
  }
}

export async function acquireDshScope(ctx: unknown): Promise<DshScopeLike | undefined> {
  const mod = (await acquireHostModule(ctx, '@deepseek-ai/dsh-scope')) as
    | (Partial<DshScopeLike> & { default?: Partial<DshScopeLike> })
    | undefined;
  if (typeof mod?.createScope === 'function') return mod as DshScopeLike;
  if (typeof mod?.default?.createScope === 'function') return mod.default as DshScopeLike;
  return undefined;
}
