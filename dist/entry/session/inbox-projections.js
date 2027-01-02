// The bundled loop replaces dsh-agent-loop. Its two desktop queue views
// therefore have to come from our own session events, including on replay.
                                                                  

                                                  
                                                                       
                                               
                                                                                                 
                                                                 
                                                
                                                         
               
                                                                                                            
  

const queues = ()         => ({ 'next-step': [], 'next-turn': [] });
const emptyView = ()       => ({ admitting: [], settled: [] });
const emptyClaims = ()         => ({ pending: [], interrupted: [] });
const messages = (value         , legacy = false) => Array.isArray(value) &&
  value.every(item => Array.isArray(item?.content) &&
    (typeof item.id === 'string' || (legacy && item.id === undefined)));
const validQueues = (q        ) => messages(q?.['next-step']) && messages(q?.['next-turn']);
const validView = (v      ) => messages(v?.admitting) && Array.isArray(v.settled) && v.settled.length <= 16 &&
  v.settled.every(x => typeof x?.id === 'string' && Number.isSafeInteger(x.seq) &&
    (x.rpcId === undefined || typeof x.rpcId === 'string') && (x.outcome === 'committed' || x.outcome === 'canceled'));

// DSH reads persisted state and client views through schema.parse. An invalid
// cache entry must fail validation so the host can rebuild it from events.
function schema   (valid                       ) {
  return { parse(value         )    {
    if (!valid(value     )) throw new Error('Invalid inbox projection');
    return value     ;
  } };
}

function edit(current        , event     , legacy = false) {
  const splice = event.data          ;
  const count = splice?.removedCount ?? 0;
  if ((splice?.target !== 'next-step' && splice?.target !== 'next-turn') ||
      !Number.isSafeInteger(splice.start) || splice.start < 0 || !Number.isSafeInteger(count) || count < 0 ||
      splice.start + count > current[splice.target].length || !messages(splice.inserted, legacy))
    throw new Error('Invalid stored agent inbox splice');
  const queue = current[splice.target].slice();
  const removed = queue.splice(splice.start, count, ...splice.inserted);
  const next = { ...current, [splice.target]: queue };
  const ids = new Set        ();
  for (const list of Object.values(next)) for (const item of list) {
    if (item.id === undefined) continue;
    if (ids.has(item.id)) throw new Error('Duplicate stored inbox ID');
    ids.add(item.id);
  }
  const inserted = new Set(splice.inserted.map(m => m.id));
  const canceled = splice.outcome === 'canceled';
  return { queues: next, inserted, canceled, removed: canceled ? removed.filter(m => !inserted.has(m.id)) : removed };
}

function reduceInbox(state       , event     , legacy = false)        {
  const { claim } = state;
  switch (event.type) {
    case 'agent/inbox/spliced': {
      const { queues, removed, canceled } = edit(state.queues, event, legacy);
      if (!removed.length) return { queues, claim };
      if (!canceled) return { queues, claim: { ...claim, pending: claim.pending.concat(removed) } };
      const discarded = new Set(removed.map(m => m.id));
      const keep = (m              ) => !discarded.has(m.id);
      return { queues, claim: { pending: claim.pending.filter(keep), interrupted: claim.interrupted.filter(keep) } };
    }
    case 'step/start':
      return claim.pending.length ? { ...state, claim: { ...claim, pending: [] } } : state;
    case 'turn/end': {
      if (!claim.pending.length && !claim.interrupted.length) return state;
      const interrupted = (event.data                                  )?.reason?.kind === 'interrupted';
      return { ...state, claim: { pending: [], interrupted: interrupted ? claim.pending : [] } };
    }
    case 'session/end-seed':
      if ((event.data                           )?.inherited) return { ...state, claim: emptyClaims() };
  }
  return state;
}

function settle(view      , batch                , outcome                       , seq        )       {
  const ids = new Set(batch.map(m => m.id));
  const settled = view.settled.slice();
  for (const message of batch) {
    const source = message.source                                                 ;
    const receipt             = { id: message.id , seq, outcome };
    if (source?.kind === 'user' && typeof source.rpcId === 'string') receipt.rpcId = source.rpcId;
    settled.push(receipt);
  }
  return { admitting: view.admitting.filter(m => !ids.has(m.id)), settled: settled.slice(-16) };
}

function reduceAdmission(state           , event     )            {
  const { view } = state;
  switch (event.type) {
    case 'agent/inbox/spliced': {
      const { queues, inserted, canceled, removed } = edit(state.queues, event);
      if (removed.length) return { queues, view: canceled
        ? settle(view, removed, 'canceled', event.seq)
        : { ...view, admitting: view.admitting.concat(removed) } };
      // Requeue after interruption clears an obsolete receipt. Replacing
      // the text under the same ID does not cancel the user's submission.
      if (view.admitting.some(m => inserted.has(m.id)) || view.settled.some(m => inserted.has(m.id))) {
        return { queues, view: {
          admitting: view.admitting.filter(m => !inserted.has(m.id)),
          settled: view.settled.filter(m => !inserted.has(m.id)),
        } };
      }
      return { queues, view };
    }
    case 'user/message': {
      const item = view.admitting.find(m => m.id === (event.data                   )?.id);
      if (item) return { ...state, view: settle(view, [item], 'committed', event.seq) };
      break;
    }
    case 'request/context':
    case 'step/end':
    case 'turn/end':
      if (view.admitting.length) return { ...state, view: settle(view, view.admitting, 'canceled', event.seq) };
      break;
    case 'session/end-seed':
      if ((event.data                           )?.inherited) return { ...state, view: emptyView() };
  }
  return state;
}

export const inboxProjection = {
  key: 'inbox', stateVersion: 3,
  init: ()        => ({ queues: queues(), claim: emptyClaims() }),
  apply: (state       , event     ) => reduceInbox(state, event),
  stateSchema: schema       (s => validQueues(s?.queues) && messages(s.claim?.pending) && messages(s.claim?.interrupted)),
  wire: { viewSchema: schema(validQueues), view: (s       ) => s.queues },
};

export const admissionProjection = {
  key: 'admitting', stateVersion: 1,
  init: ()            => ({ queues: queues(), view: emptyView() }),
  apply: reduceAdmission,
  stateSchema: schema           (s => validQueues(s?.queues) && validView(s.view)),
  wire: { viewSchema: schema(validView), view: (s           ) => s.view, summary: false },
};

export function replayInbox(seed                    )        {
  let state = inboxProjection.init();
  // Standalone JSONL history predates DSH message IDs. Preserve those
  // messages on resume without admitting them into the desktop wire schema.
  for (const event of seed) if (event) state = reduceInbox(state, event       , true);
  return state;
}
