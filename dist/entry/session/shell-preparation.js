                                                           
                                                          
import { projectShortcut } from './program-shortcuts.js';

                                                                                          

// One response, one tool surface. Prepare only the ordinary DSH program
// envelope. No shell, FS, environment, approval, or host calls before commit.
export class ShellPreparation {
           #tools                      ;
           #ready = new Map                  ();
  #remaining = 128 * 1024;
  #attempts = 0;
  #reused = 0;
  #earliest = Infinity;
  #work = 0;

  constructor(tools                      ) { this.#tools = tools; }

  prepare(call      )       {
    if (call.name !== 'streambash' || !call.id || this.#ready.has(call.index) ||
        this.#attempts >= 16 || call.arguments.length > this.#remaining ||
        !call.arguments.trimEnd().endsWith('}')) return;
    // A '}' may also be a fragment of command text. Charge failed attempts
    // against the same bound to avoid repeatedly parsing a large script.
    this.#attempts++;
    this.#remaining -= call.arguments.length;
    const start = performance.now();
    const projected = projectShortcut(call, this.#tools);
    const ready = performance.now();
    this.#work += ready - start;
    if (projected) this.#ready.set(call.index, { id: call.id, raw: call.arguments, ...projected, ready });
  }

  reuse(call      , tools                      )                     {
    if (call.name !== 'streambash' || tools !== this.#tools || !tools.some(t => t.name === 'streambash')) return;
    const item = this.#ready.get(call.index);
    // DSH can reserialize a complete block after preserving raw delta text.
    // Compare with the exact bytes produced from the validated object. Never
    // strip whitespace from the script, or normalize an untrusted final block.
    if (!item || item.id !== call.id ||
        (item.raw !== call.arguments && item.compact !== call.arguments)) return;
    this.#reused++;
    this.#earliest = Math.min(this.#earliest, item.ready);
    return item.body;
  }

  summary(streamEnd        ) {
    if (!this.#ready.size) return;
    // The longest preparation window in this response, not elapsed time saved.
    return { prepared: this.#ready.size, reused: this.#reused, prepareUs: Math.round(this.#work * 1000),
      leadMs: Math.max(0, Math.round(streamEnd - this.#earliest)) };
  }
}
