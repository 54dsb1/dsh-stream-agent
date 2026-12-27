                                                             

                                                                               

function choice(value                              )                        {
  if (!value?.provider || !value.model) return;
  const { provider, model, reasoningEffort } = value;
  return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
}

function same(a                       , b           )          {
  return a?.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort;
}

// Match the host's pending selection and last-used route. A request on an
// older route cannot silently undo a selection made while it was in flight.
function recordedChoice(seed                    )                        {
  let pending                       ;
  let last                       ;
  for (const row of seed) {
    const event = row                                                
                                                                                              
             ;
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
           #options                  ;
           #apply                                ;
           #record                                ;
  #recorded            ;

  constructor(options                  , seed                    , apply                                , record                                ) {
    this.#options = options;
    this.#record = record;
    this.#apply = apply;
    this.#recorded = recordedChoice(seed);
    if (this.#recorded) this.#apply(this.#recorded);
  }

  current()                        {
    return this.#recorded ? { ...this.#recorded } : choice(this.#options);
  }

  select(selection           )       {
    const next = choice(selection);
    if (!next) throw new TypeError('Model selection requires both provider and model');
    if (same(this.#recorded, next)) return;
    this.#record(next);
    this.#recorded = next;
    this.#apply(next);
  }
}
