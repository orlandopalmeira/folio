// Loads the bundled extension the way VS Code does (CommonJS, outside the
// monorepo's node_modules) with a stub `vscode` module, and checks it
// exposes activate/deactivate. Catches bundling mistakes that unit tests
// can't see, such as a dependency whose files weren't included.
const Module = require("node:module");
const path = require("node:path");

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "vscode") return new Proxy({}, { get: () => new Proxy(function () {}, { get: () => undefined }) });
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
console.log("extension bundle loads: ok");
