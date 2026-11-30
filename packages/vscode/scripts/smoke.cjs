// Loads the bundled extension the way VS Code does (CommonJS, outside the
// monorepo's node_modules) with a stub `vscode` module, then activates and
// deactivates it. Catches bundling mistakes that unit tests can't see, such
// as a dependency whose files weren't included, and errors thrown while
// activating.
const Module = require("node:module");
const path = require("node:path");

/** A stand-in for any VS Code API: every property and call returns another stand-in. */
function stub() {
  return new Proxy(function () {}, {
    get: (_target, key) => (key === "then" ? undefined : key === Symbol.toPrimitive ? () => "" : stub()),
    apply: () => stub(),
    construct: () => stub(),
  });
}

// The bundler copies the module's own properties, so the API's namespaces must be real keys.
const vscodeStub = Object.fromEntries(
  ["window", "workspace", "commands", "authentication", "env", "Uri", "ViewColumn", "EventEmitter", "Disposable", "extensions"].map(
    (name) => [name, stub()],
  ),
);

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "vscode") return vscodeStub;
  // Anything else must already be inside the bundle (or be a Node built-in).
  if (!request.startsWith("node:") && !Module.isBuiltin(request) && !path.isAbsolute(request) && parent?.filename?.endsWith("extension.cjs")) {
    throw new Error(`The extension bundle requires "${request}", which won't exist when installed.`);
  }
  return originalLoad.call(this, request, parent, isMain);
};

const extension = require(path.join(__dirname, "..", "dist", "extension.cjs"));
for (const name of ["activate", "deactivate"]) {
  if (typeof extension[name] !== "function") throw new Error(`The extension bundle doesn't export ${name}().`);
}

const context = { subscriptions: [], extensionUri: stub(), globalState: stub(), workspaceState: stub() };
extension.activate(context);
for (const disposable of context.subscriptions) disposable?.dispose?.();
extension.deactivate();
console.log("extension bundle loads and activates: ok");
// Timers started by activate() were disposed above; exit regardless.
process.exit(0);
