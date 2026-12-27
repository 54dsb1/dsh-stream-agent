import type { AgentOptionsLike } from './agent-contracts.ts';

type Selection = { provider: string; model: string; reasoningEffort?: string };

function choice(value: AgentOptionsLike | undefined): Selection | undefined {
  if (!value?.provider || !value.model) return;
  const { provider, model, reasoningEffort } = value;
  return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
}

function same(a: Selection | undefined, b: Selection): boolean {
  return a?.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort;
}

// Match the host's pending selection and last-used route. A request on an
// older route cannot silently undo a selection made while it was in flight.
function recordedChoice(seed: readonly unknown[]): Selection | undefined {
  let pending: Selection | undefined;
  let last: Selection | undefined;
  for (const row of seed) {
    const event = row as { type?: string; data?: AgentOptionsLike & {
      header?: { config?: AgentOptionsLike; adapterDefaults?: { reasoningEffort?: boolean } };
    }} | null;
    if (event?.type === 'model/selection') pending = choice(event.data);
    if (event?.type !== 'request/header') continue;
    const header = event.data?.header;
    const route = choice(header?.config);
    if (!route) continue;
    if (header?.adapterDefaults?.reasoningEffort) delete route.reasoningEffort;
    last = route;
    if (same(pending, last)) pending = undefined;
  }
  return pending ?? last;
}

export class AgentModel {
  readonly #options: AgentOptionsLike;
  readonly #apply: (selection: Selection) => void;
  readonly #record: (selection: Selection) => void;
  #recorded?: Selection;

  constructor(options: AgentOptionsLike, seed: readonly unknown[], apply: (selection: Selection) => void, record: (selection: Selection) => void) {
    this.#options = options;
    this.#record = record;
    this.#apply = apply;
    this.#recorded = recordedChoice(seed);
    if (this.#recorded) this.#apply(this.#recorded);
  }

  current(): Selection | undefined {
    return this.#recorded ? { ...this.#recorded } : choice(this.#options);
  }

  select(selection: Selection): void {
    const next = choice(selection);
    if (!next) throw new TypeError('Model selection requires both provider and model');
    if (same(this.#recorded, next)) return;
    this.#record(next);
    this.#recorded = next;
    this.#apply(next);
  }
}
