/**
 * hledger-anywhere, main-thread WASI bridge.
 *
 * Publishes `window.hledgerWasi`, which is the entire surface `src/hledger/
 * bridge.rs` talks to:
 *
 *   init()                                  -> Promise<{ wasmPath }>
 *   configure({ wasmPath, ledgerFile, columns, lines })
 *                                         -> Promise<{ wasmPath, ledgerFile }>
 *   run(argv, files)                      -> Promise<{ argv, stdout, stderr,
 *                                                        exitCode, ms, written }>
 *   cancel()                                -> Promise<void>
 *
 * where `argv` is a string array and `files` is an array of `[path, contents]`
 * pairs (objects with `path`/`contents` are accepted too).
 *
 * A `window` global rather than an ES module import on the Rust side is a
 * deliberate choice: it avoids coupling wasm-bindgen's generated module
 * specifiers to Trunk's output layout, and it keeps the boundary debuggable:
 * `window.hledgerWasi.run([...], [...])` works from the browser console.
 *
 * Requests are serialised through a queue. hledger runs synchronously inside the
 * worker, but `run` awaits the initial module compile, so without a queue a
 * second request could interleave with the first and both would appear to run at
 * once in the Console log.
 */

const WORKER_URL = '/js/hledger-worker.js';
const DEFAULT_WASM_PATH = '/wasm/hledger.wasm';

function cancelled() {
  const error = new Error('cancelled');
  error.code = 'cancelled';
  return error;
}

class HledgerWasi {
  constructor() {
    this.worker = null;
    this.nextId = 1;
    this.pending = new Map();
    /** Tail of the request chain; keeps runs strictly sequential. */
    this.queue = Promise.resolve();
    /** Counts cancels, so a task queued before one knows not to start after it. */
    this.cancels = 0;
    /**
     * The last `configure`, which every new worker is told first: it starts with no journal
     * and hledger's default width, whatever ended the one before it.
     */
    this.configuration = null;
    this.wasmPath = DEFAULT_WASM_PATH;
    /**
     * The last `WebAssembly.Module` a worker compiled, with the URL it compiled
     * it for. A worker dies on cancel but the compiled module does not: posting
     * it up here is what lets the next worker instantiate instead of fetching
     * and compiling it all again. One slot — a share replaces the previous —
     * so a changed engine URL can never be answered with a stale module.
     */
    this.compiled = null;
  }

  static isSupported() {
    return typeof Worker !== 'undefined';
  }

  _ensureWorker() {
    if (this.worker !== null) {
      return this.worker;
    }
    if (!HledgerWasi.isSupported()) {
      const error = new Error('this browser does not support Web Workers');
      error.code = 'unsupported';
      throw error;
    }

    let worker;
    try {
      worker = new Worker(WORKER_URL, { type: 'module' });
    } catch (cause) {
      // Module workers are unsupported in some browsers; make that explicit
      // rather than letting panels show a blank engine error.
      const error = new Error(
        `could not start the hledger worker (module workers may be unsupported): ${
          cause && cause.message ? cause.message : cause
        }`,
      );
      error.code = 'unsupported';
      throw error;
    }

    worker.onmessage = (event) => {
      const message = event.data || {};
      // The compiled-module share: unsolicited (no `id`), so it is read before
      // the pending map. Keyed by the URL it was compiled for, which is the
      // worker's own view of what it fetched — a deploy changes that URL, and a
      // module compiled for the old one must never be handed to the new worker.
      if (message.type === 'compiled') {
        if (message.module instanceof WebAssembly.Module && typeof message.wasmPath === 'string') {
          this.compiled = { url: message.wasmPath, module: message.module };
        }
        return;
      }
      const entry = this.pending.get(message.id);
      if (entry === undefined) {
        return;
      }
      this.pending.delete(message.id);

      if (message.type === 'error') {
        const error = new Error(message.error || 'hledger worker reported an error');
        if (message.code) {
          error.code = message.code;
        }
        entry.reject(error);
      } else {
        entry.resolve(message);
      }
    };

    worker.onerror = (event) => {
      // The worker failed at the module level (bad import, syntax error). Every
      // in-flight request has to fail, and the worker must not be reused.
      const error = new Error(
        event && event.message
          ? `hledger worker failed: ${event.message}`
          : 'hledger worker failed to start',
      );
      error.code = 'worker-crashed';
      for (const entry of this.pending.values()) {
        entry.reject(error);
      }
      this.pending.clear();
      this.worker = null;
    };

    this.worker = worker;
    if (this.configuration !== null) {
      // Without waiting: the worker takes its messages in order, and the id is nobody's.
      worker.postMessage({ id: 0, type: 'configure', ...this.configuration });
    }
    return worker;
  }

  _send(type, payload) {
    const worker = this._ensureWorker();
    const id = this.nextId;
    this.nextId += 1;

    // Hand the compiled module along with the request when — and only when — it
    // was compiled for the URL this worker is about to see. The worker repeats
    // the check against its own `wasmPath` (a `configure` for a new URL may
    // still be in flight), so a module is only ever used against the exact URL
    // it came from; anything else falls back to fetch and compile.
    const shared =
      this.compiled !== null && this.compiled.url === this.wasmPath
        ? { module: this.compiled.module, moduleUrl: this.compiled.url }
        : {};

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ id, type, ...shared, ...payload });
    });
  }

  /** Run `task` after every previously queued task has settled. */
  _enqueue(task) {
    const cancels = this.cancels;
    const result = this.queue.then(() => {
      if (cancels !== this.cancels) throw cancelled();
      return task();
    });
    // Keep the chain alive regardless of individual failures.
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  init() {
    return this._enqueue(() => this._send('init', {}));
  }

  /**
   * Stop the command that is running, and everything queued behind it.
   *
   * The engine is one synchronous `_start()` inside the worker, so there is
   * nothing to signal and no way to ask it to stop: the only way is to throw the
   * worker away. The next run creates a new one, which starts from the compiled
   * module the last one shared (see `this.compiled`) when its URL still matches
   * — instantiate only, no fetch and no compile — and is given the last
   * configuration before anything else.
   */
  cancel() {
    this.cancels += 1;
    const worker = this.worker;
    this.worker = null;
    if (worker !== null) {
      worker.terminate();
    }

    for (const entry of this.pending.values()) {
      entry.reject(cancelled());
    }
    this.pending.clear();
    return Promise.resolve();
  }

  /**
   * Tell the engine about its world: which journal to read, and how big the
   * terminal is.
   *
   * `ledgerFile` becomes `$LEDGER_FILE` inside the engine, which is what makes a
   * bare `hledger balance` work; `columns`/`lines` become `$COLUMNS`/`$LINES`,
   * which is how hledger learns the report width. Pass `undefined` to clear any of
   * them.
   */
  configure(options = {}) {
    if (typeof options.wasmPath === 'string') {
      this.wasmPath = options.wasmPath;
    }
    const configuration = {
      wasmPath: this.wasmPath,
      ledgerFile: options.ledgerFile,
      columns: options.columns,
      lines: options.lines,
    };
    this.configuration = configuration;
    return this._enqueue(() => this._send('configure', configuration));
  }

  /**
   * Run one hledger invocation.
   *
   * Resolves with `{ argv, stdout, stderr, exitCode, ms }`. A non-zero exit code
   * is *not* a rejection: a failed report is a normal outcome that the caller
   * needs to display, including its stderr. Rejection is reserved for transport
   * failures (missing wasm, worker crash).
   */
  run(argv, files) {
    const safeArgv = Array.isArray(argv) ? argv.map(String) : [];
    const safeFiles = Array.isArray(files) ? files : [];
    return this._enqueue(() => this._send('run', { argv: safeArgv, files: safeFiles }));
  }
}

const bridge = new HledgerWasi();

if (typeof window !== 'undefined') {
  window.hledgerWasi = {
    isSupported: () => HledgerWasi.isSupported(),
    init: () => bridge.init(),
    configure: (options) => bridge.configure(options),
    run: (argv, files) => bridge.run(argv, files),
    cancel: () => bridge.cancel(),
  };
}

export default bridge;
