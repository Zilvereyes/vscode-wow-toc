// This file is shared with wow-addon-dev. Extension-specific names, settings and the vscode module come from
// the caller, so the same file works in both extensions and in tests.
const path = require("node:path");
const { findFileReferenceProblems } = require("./xml-references.cjs");

/**
 * Runs only the latest request. Requests within delayMs start one run. A new request aborts the running one,
 * and isCurrent() tells a run whether its result is still wanted.
 */
function createLatestRun(run, { delayMs = 200 } = {}) {
    let timer;
    let controller;
    let revision = 0;
    let disposed = false;
    return {
        schedule() {
            if (disposed) return;
            const requested = ++revision;
            clearTimeout(timer);
            controller?.abort();
            const current = new AbortController();
            controller = current;
            timer = setTimeout(async () => {
                try {
                    await run({
                        signal: current.signal,
                        isCurrent: () => !disposed && requested === revision && !current.signal.aborted,
                    });
                } finally {
                    if (controller === current) controller = undefined;
                }
            }, delayMs);
        },
        dispose() {
            disposed = true;
            ++revision;
            clearTimeout(timer);
            controller?.abort();
            controller = undefined;
        },
    };
}

/**
 * Runs requests one at a time. Requests within delayMs start one run, which waits for the previous run to finish.
 * An error goes to onError and does not stop later runs.
 */
function createSerialRun(run, { delayMs = 200, onError = () => {} } = {}) {
    let timer;
    let pending = Promise.resolve();
    let disposed = false;
    return {
        schedule() {
            if (disposed) return;
            clearTimeout(timer);
            timer = setTimeout(() => {
                pending = pending.then(async () => {
                    if (disposed) return;
                    try {
                        await run();
                    } catch (error) {
                        onError(error);
                    }
                });
            }, delayMs);
        },
        dispose() {
            disposed = true;
            clearTimeout(timer);
        },
    };
}

const referenceLabels = { include: "Include", script: "Script", toc: "TOC XML", "toc-lua": "TOC Lua" };

/**
 * Checks the selected TOC and its XML files when they change, and shows missing and wrong-case files as diagnostics.
 * options: source (diagnostic source name), settings ({ client, textLocale }), sdk, onStatus, delayMs, findProblems.
 */
function watchXmlReferences(vscode, folder, manifest, output, options) {
    const { source, settings = {}, sdk, onStatus = () => {}, delayMs = 200,
        findProblems = findFileReferenceProblems } = options;
    const diagnostics = vscode.languages.createDiagnosticCollection("wow-toc-xml-references");
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, "**/*"));
    const manifestName = manifest.path.split("/").pop();

    function diagnostic(range, message, severity, code) {
        const { start, end } = range;
        const item = new vscode.Diagnostic(new vscode.Range(start.line, start.column, end.line, end.column),
            message, severity);
        item.source = source;
        item.code = code;
        return item;
    }

    const runner = createLatestRun(async ({ signal, isCurrent }) => {
        const notes = [];
        try {
            const { missingByFile, wrongCaseByFile = [], parserErrors, truncationMessage } = await findProblems(folder.uri.fsPath,
                manifestName, sdk, message => notes.push(message), settings, { signal });
            if (!isCurrent()) return;
            for (const note of notes) output.appendLine(folder.name + ": " + note);
            const entries = missingByFile.map(({ file, missing }) => [vscode.Uri.file(file), missing.map(reference =>
                diagnostic(reference.target.source.range,
                    "Missing " + referenceLabels[reference.kind] + " file: " + reference.target.value,
                    vscode.DiagnosticSeverity.Warning, "WOWTOC001"))]);
            for (const { file, wrongCase } of wrongCaseByFile) {
                const items = wrongCase.map(reference => diagnostic(reference.target.source.range,
                    "Upper/lower case differs in " + referenceLabels[reference.kind] + " file: " + reference.target.value +
                    " is named " + reference.actual, vscode.DiagnosticSeverity.Warning, "WOWTOC003"));
                const uri = vscode.Uri.file(file);
                const existing = entries.find(([entry]) => entry.toString() === uri.toString());
                if (existing) existing[1].push(...items);
                else entries.push([uri, items]);
            }
            const manifestDiagnostics = parserErrors.map(issue =>
                diagnostic(issue.source.range, issue.message, vscode.DiagnosticSeverity.Error, issue.code));
            if (truncationMessage) {
                const start = { line: 0, column: 0 };
                manifestDiagnostics.push(diagnostic({ start, end: start }, truncationMessage,
                    vscode.DiagnosticSeverity.Warning, "WOWTOC002"));
            }
            if (manifestDiagnostics.length) {
                const existing = entries.find(([uri]) => uri.toString() === manifest.toString());
                if (existing) existing[1].push(...manifestDiagnostics);
                else entries.push([manifest, manifestDiagnostics]);
            }
            const current = new Set(entries.map(([uri]) => uri.toString()));
            diagnostics.forEach(uri => {
                if (!current.has(uri.toString())) entries.push([uri, undefined]);
            });
            diagnostics.set(entries);
            onStatus({ status: "finished",
                warnings: missingByFile.reduce((count, item) => count + item.missing.length, 0) +
                    wrongCaseByFile.reduce((count, item) => count + item.wrongCase.length, 0), notes: notes.length });
        } catch (error) {
            if (!isCurrent()) return;
            diagnostics.clear();
            onStatus({ status: "unavailable" });
            output.appendLine(folder.name + ": " + error.message);
        }
    }, { delayMs });

    function schedule() {
        onStatus({ status: "checking" });
        runner.schedule();
    }

    function sourceChanged(uri) {
        if (uri.scheme !== "file") return;
        const relative = path.relative(folder.uri.fsPath, uri.fsPath);
        if (!relative || path.isAbsolute(relative) || relative.startsWith(".." + path.sep)) return;
        if (uri.toString() === manifest.toString() || /\.xml$/i.test(relative)) schedule();
    }

    const events = [
        watcher.onDidCreate(schedule),
        watcher.onDidDelete(schedule),
        watcher.onDidChange(sourceChanged),
        vscode.workspace.onDidSaveTextDocument(document => sourceChanged(document.uri)),
    ];
    schedule();
    return {
        dispose() {
            runner.dispose();
            for (const event of events) event.dispose();
            watcher.dispose();
            diagnostics.dispose();
        },
    };
}

module.exports = { createLatestRun, createSerialRun, watchXmlReferences };
