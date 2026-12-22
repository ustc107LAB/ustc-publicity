import { nativeContext } from './context.mjs';

let sqlite;
let initializing;
let sqliteMemory;
// The build supplies the embedded engine and bytes. No host SQLite, filesystem,
// OPFS, network database service or external Node process is used here.
export function initializeSqlite(factory, bytes) {
  if (!initializing) {
    // Edge runtimes differ in when the Emscripten bootstrap reads the memory
    // handle; supply one explicitly to both the API config and the Emscripten
    // module instead of relying on its late creation.
    sqliteMemory = new WebAssembly.Memory({ initial: 128, maximum: 4096 });
    globalThis.__publicitySqliteMemory = sqliteMemory;
    globalThis.sqlite3ApiConfig = {
      memory: sqliteMemory,
      disable: {
        vfs: {
          opfs: true,
          'opfs-vfs': true,
          'opfs-sahpool': true,
          'opfs-wl': true,
        },
      },
    };
  }
  if (!initializing) {
    // The SQLite WASM compile can fail once on a constrained runtime. Retrying on
    // the next request is safe; caching the rejection would fail every request in
    // this isolate until the platform recycles it.
    const attempt = factory({
      wasmMemory: sqliteMemory,
      instantiateWasm(imports, receive) {
        WebAssembly.instantiate(bytes, imports).then((result) =>
          receive(result.instance || result, result.module || bytes),
        );
        return {};
      },
      printErr() {},
    }).then((value) => {
      sqlite = value;
    });
    initializing = attempt;
    attempt.catch(() => {
      if (initializing === attempt) initializing = undefined;
    });
  }
  return initializing;
}

function rowObject(statement) {
  return Object.assign(Object.create(null), statement.get({}));
}

const MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
// An image written in WAL mode says so in its header, and an in-memory connection
// has no -wal file to open: deserializing it fails with SQLITE_CANTOPEN on the
// first statement. Archives exported by the self-hosted deployment are WAL images,
// so the format fields are normalized to rollback journaling first. Only the header
// changes; the pages, and therefore the data, are identical.
function rollbackImage(bytes) {
  if (bytes.length < 100 || (bytes[18] !== 2 && bytes[19] !== 2)) return bytes;
  if (!Buffer.from(bytes.buffer, bytes.byteOffset, 16).equals(MAGIC)) return bytes;
  const image = Buffer.from(bytes);
  image[18] = image[19] = 1;
  return image;
}

export class DatabaseSync {
  constructor(path = ':memory:') {
    if (!sqlite) throw Error('Platform SQL engine is not initialized');
    this.filename = path;
    this.instance = new sqlite.oo1.DB(':memory:');
    this.functions = new Map();
    this.closed = false;
    this.version = 0;
    const initial = nativeContext().databaseBytes;
    if (initial?.length) this.replace(initial);
  }
  exec(sql) {
    this.instance.exec(sql);
    this.version++;
  }
  prepare(sql) {
    const execute = (args, mode) => {
      if (this.closed) throw Error('Database is closed');
      // Prepared wrappers resolve the current in-memory connection on every use,
      // so refreshing a workspace after an external model call cannot use stale
      // cached statements or bypass the original live-session write guard.
      const statement = this.instance.prepare(sql);
      try {
        if (args.length) statement.bind(args);
        if (mode === 'get') return statement.step() ? rowObject(statement) : undefined;
        if (mode === 'all') {
          const rows = [];
          while (statement.step()) rows.push(rowObject(statement));
          return rows;
        }
        statement.step();
        if (!sqlite.capi.sqlite3_stmt_readonly(statement.pointer)) this.version++;
        return {
          changes: Number(sqlite.capi.sqlite3_changes(this.instance.pointer)),
          lastInsertRowid: Number(sqlite.capi.sqlite3_last_insert_rowid(this.instance.pointer)),
        };
      } finally {
        statement.finalize();
      }
    };
    return {
      get: (...args) => execute(args, 'get'),
      all: (...args) => execute(args, 'all'),
      run: (...args) => execute(args, 'run'),
    };
  }
  function(name, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    this.functions.set(name, { options, callback });
    this.instance.createFunction(name, {
      xFunc: (_context, ...args) => callback(...args),
      arity: callback.length,
      deterministic: Boolean(options?.deterministic),
    });
  }
  export() {
    return sqlite.capi.sqlite3_js_db_export(this.instance.pointer);
  }
  replace(bytes) {
    const replacement = new sqlite.oo1.DB(':memory:');
    const image = rollbackImage(bytes);
    // Buffer inherits Uint8Array but has a distinct constructor; the engine's
    // heap selector accepts the actual Uint8Array constructor only.
    const source = new Uint8Array(image.buffer, image.byteOffset, image.byteLength);
    const pointer = sqlite.wasm.allocFromTypedArray(source);
    const result = sqlite.capi.sqlite3_deserialize(
      replacement.pointer,
      'main',
      pointer,
      image.length,
      image.length,
      1 | 2,
    );
    if (result) {
      sqlite.wasm.dealloc(pointer);
      replacement.close();
      throw Error('Invalid persisted workspace database');
    }
    this.instance.close();
    this.instance = replacement;
    for (const [name, { options, callback }] of this.functions)
      this.function(name, options, callback);
    this.instance.exec('PRAGMA foreign_keys=ON');
    this.version++;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.instance.close();
  }
}
