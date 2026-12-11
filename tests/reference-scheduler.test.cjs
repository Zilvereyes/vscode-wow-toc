const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { test } = require("node:test");
const { createLatestRun, createSerialRun, watchXmlReferences } = require("../reference-scheduler.cjs");

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function gate() {
    let open;
    const promise = new Promise(resolve => { open = resolve; });
    return { promise, open };
}

async function until(check, label) {
    for (let attempt = 0; attempt < 200; attempt++) {
        if (check()) return;
        await wait(5);
    }
    throw new Error("Timed out waiting for " + label);
}

test("the shared scheduler contains no extension names", async () => {
    const source = await fs.readFile(path.join(__dirname, "../reference-scheduler.cjs"), "utf8");
    for (const name of ["wowToc", "wowAddon", "Zilvereyes WoW TOC", "WoW AddOn Development", "require(\"vscode\")"]) {
        assert.ok(!source.includes(name), name);
    }
});

test("the latest run aborts and replaces the previous one", async () => {
    const runs = [];
    const gates = [gate(), gate()];
    const runner = createLatestRun(async context => {
        runs.push(context);
        await gates[runs.length - 1].promise;
    }, { delayMs: 5 });
    runner.schedule();
    runner.schedule();
    await until(() => runs.length === 1, "first run");
    await wait(20);
    assert.equal(runs.length, 1, "requests within the delay start one run");

    runner.schedule();
    assert.equal(runs[0].signal.aborted, true);
    assert.equal(runs[0].isCurrent(), false);
    await until(() => runs.length === 2, "second run");
    assert.equal(runs[1].isCurrent(), true);
    gates[0].open();
    gates[1].open();

    runner.dispose();
    assert.equal(runs[1].signal.aborted, true);
    assert.equal(runs[1].isCurrent(), false);
    runner.schedule();
    await wait(20);
    assert.equal(runs.length, 2, "a disposed runner starts nothing");
});

test("disposing cancels a run that has not started", async () => {
    let started = 0;
    const runner = createLatestRun(async () => { ++started; }, { delayMs: 5 });
    runner.schedule();
    runner.dispose();
    await wait(20);
    assert.equal(started, 0);
});

test("serial runs never overlap and survive errors", async () => {
    const events = [];
    const errors = [];
    const first = gate();
    let count = 0;
    const runner = createSerialRun(async () => {
        const index = ++count;
        events.push("start " + index);
        if (index === 1) await first.promise;
        if (index === 2) throw new Error("second failed");
        events.push("end " + index);
    }, { delayMs: 5, onError: error => errors.push(error.message) });
    runner.schedule();
    await until(() => events.length === 1, "first run");
    runner.schedule();
    await wait(20);
    assert.deepEqual(events, ["start 1"], "the second run waits for the first");
    first.open();
    await until(() => events.length === 3, "second run");
    assert.deepEqual(errors, ["second failed"]);
    runner.schedule();
    await until(() => events.length === 5, "third run");
    assert.deepEqual(events, ["start 1", "end 1", "start 2", "start 3", "end 3"]);

    runner.schedule();
    runner.dispose();
    await wait(20);
    assert.equal(count, 3, "a disposed runner starts nothing");
});

function fakeVscode() {
    const disposables = [];
    const disposable = () => {
        const item = { disposed: false, dispose() { item.disposed = true; } };
        disposables.push(item);
        return item;
    };
    const listeners = { create: [], delete: [], change: [], save: [] };
    const on = name => listener => (listeners[name].push(listener), disposable());
    const uri = file => ({ scheme: "file", fsPath: file, path: file.replace(/\\/g, "/"), toString: () => "file://" + file });
    const collection = { entries: new Map(), cleared: 0, disposed: false,
        set(entries) {
            for (const [key, value] of entries) {
                if (value) collection.entries.set(key.toString(), value);
                else collection.entries.delete(key.toString());
            }
        },
        clear() { collection.entries.clear(); ++collection.cleared; },
        forEach(callback) { for (const key of collection.entries.keys()) callback({ toString: () => key }); },
        dispose() { collection.disposed = true; },
    };
    const watcher = { disposed: false, onDidCreate: on("create"), onDidDelete: on("delete"), onDidChange: on("change"),
        dispose() { watcher.disposed = true; } };
    return {
        listeners, collection, watcher, disposables, uri,
        vscode: {
            Uri: { file: uri },
            Range: class { constructor(...args) { this.args = args; } },
            Diagnostic: class { constructor(range, message, severity) { Object.assign(this, { range, message, severity }); } },
            DiagnosticSeverity: { Error: 0, Warning: 1 },
            RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }); } },
            languages: { createDiagnosticCollection: () => collection },
            workspace: { createFileSystemWatcher: () => watcher, onDidSaveTextDocument: on("save") },
        },
    };
}

test("reference diagnostics use the caller's names and show truncation", async () => {
    const fake = fakeVscode();
    const root = path.resolve("/addon");
    const folder = { name: "Demo", uri: fake.uri(root) };
    const manifest = fake.uri(path.join(root, "Demo.toc"));
    const output = [];
    const statuses = [];
    const range = { start: { line: 1, column: 2 }, end: { line: 1, column: 9 } };
    const calls = [];
    const findProblems = async (directory, manifestName, sdk, report, settings, options) => {
        calls.push({ directory, manifestName, sdk, settings, options });
        report("a note");
        return {
            missingByFile: [{ file: path.join(root, "Root.xml"), missing: [{ kind: "script", target: { value: "A.lua", source: { range } } }] }],
            wrongCaseByFile: [
                { file: path.join(root, "Root.xml"), wrongCase: [{ kind: "include", target: { value: "b.xml", source: { range } }, actual: "B.xml" }] },
                { file: path.join(root, "Demo.toc"), wrongCase: [{ kind: "toc-lua", target: { value: "c.lua", source: { range } }, actual: "C.lua" }] },
            ],
            parserErrors: [{ code: "TOC0001", message: "bad line", source: { range } }],
            truncationMessage: "Reference check stopped after 1 file references.",
        };
    };
    const watch = watchXmlReferences(fake.vscode, folder, manifest, { appendLine: line => output.push(line) }, {
        source: "Test Source", settings: { client: "classic" }, sdk: "sdk", onStatus: status => statuses.push(status),
        delayMs: 5, findProblems,
    });
    await until(() => statuses.length === 2, "first check");
    assert.deepEqual(calls.map(call => [call.directory, call.manifestName, call.sdk, call.settings.client]),
        [[root, "Demo.toc", "sdk", "classic"]]);
    assert.deepEqual(statuses, [{ status: "checking" }, { status: "finished", warnings: 3, notes: 1 }]);
    assert.deepEqual(output, ["Demo: a note"]);
    const xml = fake.collection.entries.get(fake.uri(path.join(root, "Root.xml")).toString());
    assert.deepEqual(xml.map(item => [item.source, item.code, item.message]),
        [["Test Source", "WOWTOC001", "Missing Script file: A.lua"],
            ["Test Source", "WOWTOC003", "Upper/lower case differs in Include file: b.xml is named B.xml"]]);
    const toc = fake.collection.entries.get(manifest.toString());
    assert.deepEqual(toc.map(item => [item.source, item.code, item.message]), [
        ["Test Source", "WOWTOC003", "Upper/lower case differs in TOC Lua file: c.lua is named C.lua"],
        ["Test Source", "TOC0001", "bad line"],
        ["Test Source", "WOWTOC002", "Reference check stopped after 1 file references."],
    ]);

    watch.dispose();
    assert.equal(fake.collection.disposed, true);
    assert.equal(fake.watcher.disposed, true);
    assert.ok(fake.disposables.every(item => item.disposed));
});

test("a stale or failed reference check does not overwrite the latest result", async () => {
    const fake = fakeVscode();
    const root = path.resolve("/addon");
    const folder = { name: "Demo", uri: fake.uri(root) };
    const manifest = fake.uri(path.join(root, "Demo.toc"));
    const output = [];
    const statuses = [];
    const slow = gate();
    let call = 0;
    const findProblems = async (directory, manifestName, sdk, report, settings, { signal }) => {
        const index = ++call;
        if (index === 1) {
            await slow.promise;
            return { missingByFile: [{ file: path.join(root, "Stale.xml"), missing: [] }], parserErrors: [] };
        }
        if (index === 2) return { missingByFile: [], parserErrors: [] };
        assert.equal(signal.aborted, false);
        throw new Error("read failed");
    };
    const watch = watchXmlReferences(fake.vscode, folder, manifest, { appendLine: line => output.push(line) }, {
        source: "Test Source", sdk: "sdk", onStatus: status => statuses.push(status.status), delayMs: 5, findProblems,
    });
    await until(() => call === 1, "first check");
    fake.listeners.change[0](fake.uri(path.join(root, "Ignored.lua")));
    fake.listeners.change[0](fake.uri(path.join(root, "Other.xml")));
    await until(() => call === 2, "second check");
    slow.open();
    await until(() => statuses.at(-1) === "finished", "second result");
    await wait(20);
    assert.equal(fake.collection.entries.size, 0, "the stale first result is dropped");
    assert.deepEqual(statuses, ["checking", "checking", "finished"]);

    fake.listeners.save[0]({ uri: manifest });
    await until(() => statuses.at(-1) === "unavailable", "failed check");
    assert.equal(fake.collection.cleared, 1);
    assert.deepEqual(output, ["Demo: read failed"]);
    watch.dispose();
});
