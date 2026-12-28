import { ExperimentBook } from '../../kernel/experiments.js';

const ms = (value        ) => Math.max(0, Math.round(value * 10) / 10);
                                                                                                    

// Plugin and agent creation are separate lifetimes. Neither includes starting
// the desktop process or importing this module. Don't charge idle time to a turn.
export class LaunchTimer {
           #start = performance.now();
           #age = ms(process.uptime() * 1000);
  #last = this.#start;
           #durations                                 = {};

  mark(phase       )       {
    const now = performance.now();
    this.#durations[phase] = ms(now - this.#last);
    this.#last = now;
  }

  finish(kind                              , pluginSetupMs         ) {
    return { kind, processAgeAtLaunchMs: this.#age, ...(pluginSetupMs === undefined ? {} : { pluginSetupMs: ms(pluginSetupMs) }),
      agentMs: ms(this.#last - this.#start), phasesMs: { ...this.#durations } };
  }
}

                                                              

export class RunDiagnostics {
  startup                ;
  experiments = new ExperimentBook();
  #turn = 0;
  #start = 0;
  #ended         ;
  #request         ;
  #firstContent         ;
  #surface = 0;
  #prepare = 0;
  #streams = 0;
  #settle = 0;
  #openBatches = 0;
  #batchCount = 0;
  #toolSince = 0;
  #toolMs = 0;
  #intake = 0;
  #pendingIntake = 0;

  intake(elapsed        ) { this.#pendingIntake += elapsed; }

  begin(turn        , now = performance.now()) {
    this.#turn = turn;
    this.#start = now;
    this.#ended = this.#request = this.#firstContent = undefined;
    this.#surface = this.#prepare = this.#streams = this.#settle = 0;
    this.#openBatches = this.#batchCount = this.#toolSince = this.#toolMs = 0;
    this.#intake = this.#pendingIntake;
    this.#pendingIntake = 0;
    this.experiments = new ExperimentBook();
  }

  surface(elapsed        ) {
    if (this.#request === undefined) this.#surface += elapsed;
  }

  prepare(elapsed        ) {
    if (this.#request === undefined) this.#prepare += elapsed;
  }

  request(now = performance.now()) { this.#request ??= now; }
  content(now = performance.now()) { this.#firstContent ??= now; }
  stream(elapsed        ) { this.#streams += elapsed; }
  settle(elapsed        ) { this.#settle += elapsed; }

  // Measure the union of host execution intervals. Overlapping tool calls
  // must not be added together, and may also overlap text streaming.
  openBatch(now = performance.now()) {
    const turn = this.#turn;
    if (this.#openBatches++ === 0) this.#toolSince = now;
    this.#batchCount++;
    return (at = performance.now()) => {
      if (turn !== this.#turn || this.#ended !== undefined) return;
      if (--this.#openBatches === 0) this.#toolMs += at - this.#toolSince;
    };
  }

  end(now = performance.now()) {
    if (this.#ended !== undefined) return;
    if (this.#openBatches > 0) this.#toolMs += now - this.#toolSince;
    this.#ended = now;
  }

  snapshot() {
    const sinceStart = (stamp         ) => stamp === undefined ? null : ms(stamp - this.#start);
    return {
      ...(this.startup && { startup: { ...this.startup, phasesMs: { ...this.startup.phasesMs } } }),
      turn: this.#turn,
      intakeMs: ms(this.#intake),
      firstRequestMs: sinceStart(this.#request),
      firstContentMs: sinceStart(this.#firstContent),
      surfaceMs: ms(this.#surface),
      prepareMs: ms(this.#prepare),
      streamMs: ms(this.#streams),
      settleMs: ms(this.#settle),
      toolBatches: this.#batchCount,
      toolActiveMs: ms(this.#toolMs),
      wallMs: sinceStart(this.#ended),
      experiments: this.experiments.snapshot(),
    };
  }
}

                                                                
