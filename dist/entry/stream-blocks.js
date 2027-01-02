                                                                       
                                                             

                                                                     
                                                              
                                                                

/**
 * An adapter may omit the ID on argument deltas, or supply it only at block end.
 * The index is stable for the whole block. Never key the same call by both ID
 * and index. Inconsistent IDs invalidate the batch before anything is dispatched.
 */
export class StreamBlocks {
           #calls = new Map              ();
           #indices = new Map                ();
           #text = new Map                ();
  // Display deltas and provider replay are independent. Never turn partial
  // reasoning into new wire blocks when the adapter omits block-end.
           #reasoning = new Map                ();
           #ordered = new Map                                         ();
  invalid = false;

  appendText(index        , text        )       {
    this.#text.set(index, (this.#text.get(index) ?? '') + text);
  }

  appendReasoning(index        , text        )       {
    this.#reasoning.set(index, (this.#reasoning.get(index) ?? '') + text);
  }

  matchesText(index        , full        )          {
    return this.#text.get(index) === full;
  }

  matchesReasoning(index        , full        )          {
    return this.#reasoning.get(index) === full;
  }

  endReasoning(index        , full        )         {
    const seen = this.#reasoning.get(index) ?? '';
    // A provider may redact or rewrite its final block. Never splice two
    // incompatible versions together or display a second copy.
    if (!full.startsWith(seen)) return '';
    this.#reasoning.set(index, full);
    return full.slice(seen.length);
  }

  /** Return only bytes that haven't reached the text parser yet. */
  endText(index        , full        , warn                                            )         {
    const seen = this.#text.get(index) ?? '';
    if (!full.startsWith(seen)) {
      warn('block-end 与增量不一致，保留已解析的文本', { expectedChars: seen.length, actualChars: full.length });
      return '';
    }
    this.#text.set(index, full);
    return full.slice(seen.length);
  }

  add(chunk                      , keepReasoning         )       {
    const {index} = chunk;
    if (chunk.type === 'block-end' && chunk.block.type !== 'tool-call') {
      if (keepReasoning && chunk.block.type === 'reasoning' && typeof chunk.block.text === 'string') {
        this.#ordered.set(index, {type:'reasoning', text:chunk.block.text});
      }
      return;
    }
    const block = chunk.type === 'block-end' ? chunk.block : chunk;
    const call = this.#calls.get(index) ?? {index, id:'', arguments:''};
    const id = typeof block.id === 'string' ? block.id.trim() : '';
    if (id) {
      const previous = this.#indices.get(id);
      if ((previous !== undefined && previous !== index) || (call.id && call.id !== id)) {
        this.invalid = true;
        return;
      }
      call.id = id;
      this.#indices.set(id, index);
    }
    if (block.name && call.name && block.name !== call.name) {
      this.invalid = true;
      return;
    }
    if (block.name) call.name = block.name;
    if (chunk.type === 'tool-call-delta') call.arguments += chunk.argumentsDelta;
    else if (chunk.block.arguments !== undefined) call.arguments = chunk.block.arguments;
    this.#calls.set(index, call);
  }

  callAt(index        )                             { return this.#calls.get(index); }

  get callCount()         { return this.#calls.size; }

  calls()         {
    return [...this.#calls.values()].sort((a,b) => a.index - b.index);
  }

  hostCalls(turn        , step        )         {
    if (this.invalid) return [];
    return this.calls().map(call => {
      if (call.id) return call;
      let id = `native-${turn}-${step}-${call.index}`;
      while (this.#indices.has(id)) id += '-auto';
      return {...call, id};
    });
  }

  ordered() {
    for (const [index,text] of this.#text) this.#ordered.set(index, {type:'text', text});
    return this.#ordered;
  }
}

/** Cache counters that were absent on the wire must stay absent in session events. */
export class RequestUsage {
  chunks = 0;
  #readReported = false;
  #writeReported = false;
           #tokens = {inputTokens:0, outputTokens:0, cacheReadTokens:0, cacheWriteTokens:0};

  add(part       , cumulative                 )       {
    this.chunks++;
    this.#readReported ||= part.cacheReadTokens !== undefined;
    this.#writeReported ||= part.cacheWriteTokens !== undefined;
    for (const totals of [this.#tokens, cumulative]) {
      totals.inputTokens += part.inputTokens;
      totals.outputTokens += part.outputTokens;
      totals.cacheReadTokens += part.cacheReadTokens ?? 0;
      totals.cacheWriteTokens += part.cacheWriteTokens ?? 0;
    }
  }

  get totals() { return this.chunks ? this.#tokens : null; }

  event()                    {
    if (!this.chunks) return;
    return {
      inputTokens:this.#tokens.inputTokens, outputTokens:this.#tokens.outputTokens,
      ...(this.#readReported ? {cacheReadTokens:this.#tokens.cacheReadTokens} : {}),
      ...(this.#writeReported ? {cacheWriteTokens:this.#tokens.cacheWriteTokens} : {}),
    };
  }
}
