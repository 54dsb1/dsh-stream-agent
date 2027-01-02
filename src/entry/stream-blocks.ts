import type { Call, StepFunctions } from '../kernel/function-tools.ts';
import type { StreamChunkLike } from './stream-contracts.ts';

type ToolDelta = Extract<StreamChunkLike, {type: 'tool-call-delta'}>;
type BlockEnd = Extract<StreamChunkLike, {type: 'block-end'}>;
type Usage = Extract<StreamChunkLike, {type: 'usage'}>['usage'];

/**
 * An adapter may omit the ID on argument deltas, or supply it only at block end.
 * The index is stable for the whole block. Never key the same call by both ID
 * and index. Inconsistent IDs invalidate the batch before anything is dispatched.
 */
export class StreamBlocks {
  readonly #calls = new Map<number, Call>();
  readonly #indices = new Map<string, number>();
  readonly #text = new Map<number, string>();
  // Display deltas and provider replay are independent. Never turn partial
  // reasoning into new wire blocks when the adapter omits block-end.
  readonly #reasoning = new Map<number, string>();
  readonly #ordered = new Map<number, StepFunctions['blocks'][number]>();
  invalid = false;

  appendText(index: number, text: string): void {
    this.#text.set(index, (this.#text.get(index) ?? '') + text);
  }

  appendReasoning(index: number, text: string): void {
    this.#reasoning.set(index, (this.#reasoning.get(index) ?? '') + text);
  }

  matchesText(index: number, full: string): boolean {
    return this.#text.get(index) === full;
  }

  matchesReasoning(index: number, full: string): boolean {
    return this.#reasoning.get(index) === full;
  }

  endReasoning(index: number, full: string): string {
    const seen = this.#reasoning.get(index) ?? '';
    // A provider may redact or rewrite its final block. Never splice two
    // incompatible versions together or display a second copy.
    if (!full.startsWith(seen)) return '';
    this.#reasoning.set(index, full);
    return full.slice(seen.length);
  }

  /** Return only bytes that haven't reached the text parser yet. */
  endText(index: number, full: string, warn: (message: string, detail: unknown) => void): string {
    const seen = this.#text.get(index) ?? '';
    if (!full.startsWith(seen)) {
      warn('block-end 与增量不一致，保留已解析的文本', { expectedChars: seen.length, actualChars: full.length });
      return '';
    }
    this.#text.set(index, full);
    return full.slice(seen.length);
  }

  add(chunk: ToolDelta | BlockEnd, keepReasoning: boolean): void {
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

  callAt(index: number): Readonly<Call> | undefined { return this.#calls.get(index); }

  get callCount(): number { return this.#calls.size; }

  calls(): Call[] {
    return [...this.#calls.values()].sort((a,b) => a.index - b.index);
  }

  hostCalls(turn: number, step: number): Call[] {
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
  readonly #tokens = {inputTokens:0, outputTokens:0, cacheReadTokens:0, cacheWriteTokens:0};

  add(part: Usage, cumulative: Required<Usage>): void {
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

  event(): Usage | undefined {
    if (!this.chunks) return;
    return {
      inputTokens:this.#tokens.inputTokens, outputTokens:this.#tokens.outputTokens,
      ...(this.#readReported ? {cacheReadTokens:this.#tokens.cacheReadTokens} : {}),
      ...(this.#writeReported ? {cacheWriteTokens:this.#tokens.cacheWriteTokens} : {}),
    };
  }
}
