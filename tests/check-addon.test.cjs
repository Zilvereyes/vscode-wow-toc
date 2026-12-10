const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const { test } = require("node:test");

const file = path.join(__dirname, "..", "check-addon.cjs");

// check-addon.cjs is shared with wow-addon-dev. It gets every extension-specific name from its caller.
test("check-addon.cjs names no command, scheme, output channel or setting", () => {
    const source = fs.readFileSync(file, "utf8");
    for (const name of ["wowToc", "wowAddon", "wow-toc-report", "wow-addon-report", "WoW TOC Check", "WoW AddOn Check"]) {
        assert.ok(!source.includes(name), name);
    }
});

test("registerAddonCheck registers the command, scheme and output channel it is given", () => {
    const registered = { commands: [], schemes: [], links: [], outputs: [] };
    const disposable = { dispose() {} };
    const vscode = {
        EventEmitter: class { constructor() { this.event = () => disposable; } fire() {} dispose() {} },
        window: { createOutputChannel: name => { registered.outputs.push(name); return disposable; } },
        workspace: {
            registerTextDocumentContentProvider: scheme => { registered.schemes.push(scheme); return disposable; },
            onDidCloseTextDocument: () => disposable,
        },
        languages: { registerDocumentLinkProvider: selector => { registered.links.push(selector.scheme); return disposable; } },
        commands: { registerCommand: id => { registered.commands.push(id); return disposable; } },
    };
    const load = Module._load;
    Module._load = function (request, ...rest) {
        return request === "vscode" ? vscode : load.call(this, request, ...rest);
    };
    try {
        delete require.cache[file];
        const { registerAddonCheck } = require(file);
        const context = { subscriptions: [] };
        registerAddonCheck(context, {
            command: "example.checkAddon", scheme: "example-report", outputName: "Example Check AddOn",
            readSetting: () => undefined, setting: "a", xmlSetting: "b", xmlClient: "c", xmlLocale: "d",
            selectedManifest: () => undefined,
        });
        assert.deepEqual(registered, {
            commands: ["example.checkAddon"], schemes: ["example-report"], links: ["example-report"],
            outputs: ["Example Check AddOn"],
        });
        assert.equal(context.subscriptions.length, 6);
    } finally {
        Module._load = load;
        delete require.cache[file];
    }
});
