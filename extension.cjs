const vscode = require("vscode");
const path = require("node:path");
const { TextDecoder } = require("node:util");
const { generateSavedVariables, generatedHeader } = require("./saved-variables.cjs");
const { readSavedVariablesManifest } = require("./saved-variables-file.cjs");
const { syncGeneratedFile } = require("./editor-file.cjs");
const addonGlobals = require("./addon-globals.cjs");

const { createSerialRun, watchXmlReferences } = require("./reference-scheduler.cjs");
const { registerAddonCheck } = require("./check-addon.cjs");

const setting = "zilvereyes.wowToc.savedVariablesManifest";
const xmlSetting = "zilvereyes.wowToc.xmlReferenceManifest";
const xmlClient = "zilvereyes.wowToc.xmlReferenceClient";
const xmlLocale = "zilvereyes.wowToc.xmlReferenceTextLocale";
const globalsSetting = "zilvereyes.wowToc.addonGlobalsManifest";
const decoder = new TextDecoder("utf-8", { fatal: true });

function selectedManifest(folder, output, key = setting) {
    const name = vscode.workspace.getConfiguration(undefined, folder.uri).get(key, "");
    if (!name) return undefined;
    if (typeof name !== "string" || !/^[^/\\:*?"<>|]+\.toc$/i.test(name)) {
        output.appendLine(folder.name + ": select a .toc filename in the workspace root.");
        return undefined;
    }
    return vscode.Uri.joinPath(folder.uri, name);
}

async function updateEditorGlobals(folder, manifest, output) {
    if (folder.uri.scheme !== "file") {
        throw new Error("SavedVariables generation requires a local file workspace.");
    }
    const { bytes } = await readSavedVariablesManifest(folder.uri.fsPath, path.basename(manifest.fsPath));
    const source = decoder.decode(bytes);
    const result = generateSavedVariables(manifest.fsPath, source, require("./dist/sdk.cjs"));
    if (!await syncGeneratedFile(vscode, folder, "SavedVariables.lua", generatedHeader, result.text)) return;
    output.appendLine(folder.name + ": " + result.names.length + " globals from " + manifest.path.split("/").pop());
    if (result.conditional) output.appendLine("Conditional declarations awaiting client selection: " + result.conditional);
}

async function updateAddonGlobals(folder, manifest, output, { signal, isCurrent }) {
    const configuration = vscode.workspace.getConfiguration(undefined, folder.uri);
    const settings = { client: configuration.get(xmlClient), textLocale: configuration.get(xmlLocale) };
    const result = await addonGlobals.createAddonGlobals(folder.uri.fsPath, path.basename(manifest.fsPath),
        require("./dist/sdk.cjs"), settings, { signal, isCancelled: () => !isCurrent() });
    if (!isCurrent()) return undefined;
    for (const note of result.notes) output.appendLine(folder.name + ": " + note);
    const text = result.text;
    const written = await syncGeneratedFile(vscode, folder, addonGlobals.filename, addonGlobals.generatedHeader, text, { isCurrent });
    if (written) {
        output.appendLine(folder.name + ": " + result.globals.length + " XML frame globals from " + manifest.path.split("/").pop());
    }
    return { written, globals: result.globals.length };
}

// Updates Editor/LuaLS/AddOnGlobals.lua when the TOC or an XML file of the folder changes.
// queue is shared by the watchers of one folder, so the run of a watcher replaced after a settings change
// ends before the next one starts. A replaced watcher's run is cancelled and writes nothing.
function watchAddonGlobals(folder, manifest, output, queue) {
    // All files are watched and filtered here, because file watcher globs match case-sensitively on Linux.
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, "**/*"));
    const controller = new AbortController();
    const isCurrent = () => !controller.signal.aborted;
    const run = () => {
        const next = queue.pending.then(() => isCurrent()
            ? updateAddonGlobals(folder, manifest, output, { signal: controller.signal, isCurrent }) : undefined);
        queue.pending = next.catch(() => {});
        return next;
    };
    const runner = createSerialRun(run, {
        onError: error => { if (isCurrent()) output.appendLine(folder.name + ": " + error.message); },
    });
    const inFolder = uri => {
        if (uri.scheme !== "file" || !/\.(?:toc|xml)$/i.test(uri.path)) return false;
        const relative = path.relative(folder.uri.fsPath, uri.fsPath);
        // ".." only as a whole path segment: a name such as "..shared" is inside the folder.
        return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
    };
    const schedule = uri => { if (!uri || inFolder(uri)) runner.schedule(); };
    const events = [
        watcher.onDidCreate(schedule),
        watcher.onDidChange(schedule),
        watcher.onDidDelete(schedule),
        vscode.workspace.onDidSaveTextDocument(document => schedule(document.uri)),
    ];
    schedule();
    return {
        // Runs the update once, after any queued run, and returns its result or throws its error.
        runNow: run,
        dispose() {
            controller.abort();
            runner.dispose();
            for (const event of events) event.dispose();
            watcher.dispose();
        },
    };
}

function activate(context) {
    const output = vscode.window.createOutputChannel("WoW TOC SavedVariables");
    const xmlOutput = vscode.window.createOutputChannel("WoW TOC XML References");
    const globalsOutput = vscode.window.createOutputChannel("WoW TOC AddOn Globals");
    const folders = new Map();
    const xmlWatchers = [];
    // One queue per folder for AddOnGlobals.lua, kept across settings changes.
    const globalsQueues = new Map();
    const globalsWatchers = new Map();

    function disposeWatchers() {
        for (const watcher of folders.values()) watcher.dispose();
        folders.clear();
        for (const watcher of xmlWatchers.splice(0)) watcher.dispose();
        globalsWatchers.clear();
    }

    function watch(folder) {
        const manifest = selectedManifest(folder, output);
        if (!manifest) return;
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, "*.toc"));
        const runner = createSerialRun(() => updateEditorGlobals(folder, manifest, output),
            { onError: error => output.appendLine(folder.name + ": " + error.message) });

        function schedule(uri) {
            if (uri && uri.toString() !== manifest.toString()) return;
            runner.schedule();
        }

        const events = [
            watcher.onDidCreate(schedule),
            watcher.onDidChange(schedule),
            watcher.onDidDelete(schedule),
            vscode.workspace.onDidSaveTextDocument(document => schedule(document.uri)),
        ];
        folders.set(folder.uri.toString(), {
            dispose() {
                runner.dispose();
                for (const event of events) event.dispose();
                watcher.dispose();
            },
        });
        schedule();
    }

    function rebuild() {
        disposeWatchers();
        if (vscode.workspace.isTrusted) {
            for (const folder of vscode.workspace.workspaceFolders ?? []) {
                watch(folder);
                if (folder.uri.scheme !== "file") continue;
                const globalsManifest = selectedManifest(folder, globalsOutput, globalsSetting);
                if (globalsManifest) {
                    const key = folder.uri.toString();
                    if (!globalsQueues.has(key)) globalsQueues.set(key, { pending: Promise.resolve() });
                    const globalsWatcher = watchAddonGlobals(folder, globalsManifest, globalsOutput, globalsQueues.get(key));
                    xmlWatchers.push(globalsWatcher);
                    globalsWatchers.set(key, globalsWatcher);
                }
                const manifest = selectedManifest(folder, xmlOutput, xmlSetting);
                if (!manifest) continue;
                const configuration = vscode.workspace.getConfiguration(undefined, folder.uri);
                xmlWatchers.push(watchXmlReferences(vscode, folder, manifest, xmlOutput, {
                    source: "Zilvereyes WoW TOC",
                    settings: { client: configuration.get(xmlClient), textLocale: configuration.get(xmlLocale) },
                    sdk: require("./dist/sdk.cjs"),
                }));
            }
        }
    }

    context.subscriptions.push(output, xmlOutput, globalsOutput,
        vscode.workspace.onDidGrantWorkspaceTrust(rebuild),
        vscode.workspace.onDidChangeWorkspaceFolders(rebuild),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration(setting) || event.affectsConfiguration(xmlSetting) ||
                event.affectsConfiguration(globalsSetting) ||
                event.affectsConfiguration(xmlClient) || event.affectsConfiguration(xmlLocale)) rebuild();
        }),
        { dispose: disposeWatchers });
    // Updates the file now for the folder of the active editor, the only folder, or a folder the user picks.
    // Returns { written, globals } for tests and other callers.
    async function updateAddonGlobalsNow() {
        if (!vscode.workspace.isTrusted) {
            vscode.window.showWarningMessage("Trust this workspace to generate AddOn globals for LuaLS.");
            return undefined;
        }
        const folders = vscode.workspace.workspaceFolders ?? [];
        const editor = vscode.window.activeTextEditor;
        const folder = (editor && vscode.workspace.getWorkspaceFolder(editor.document.uri)) ??
            (folders.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick());
        if (!folder) return undefined;
        const watcher = globalsWatchers.get(folder.uri.toString());
        if (!watcher) {
            vscode.window.showInformationMessage(folder.uri.scheme === "file"
                ? "Set zilvereyes.wowToc.addonGlobalsManifest to a TOC filename in " + folder.name + " first."
                : "AddOn globals can only be generated in a local file workspace.");
            return undefined;
        }
        try {
            const result = await watcher.runNow();
            if (!result) return undefined;
            vscode.window.showInformationMessage(result.written
                ? folder.name + ": wrote " + result.globals + " XML frame globals to Editor/LuaLS/" + addonGlobals.filename + "."
                : folder.name + ": Editor/LuaLS/" + addonGlobals.filename + " is up to date (" + result.globals + " XML frame globals).");
            return result;
        } catch (error) {
            if (error.name === "AbortError") return undefined;
            globalsOutput.appendLine(folder.name + ": " + error.message);
            vscode.window.showErrorMessage(folder.name + ": " + error.message);
            return undefined;
        }
    }

    context.subscriptions.push(vscode.commands.registerCommand("zilvereyes.wowToc.updateAddonGlobals", updateAddonGlobalsNow));
    registerAddonCheck(context, {
        command: "zilvereyes.wowToc.checkAddon",
        scheme: "wow-toc-report",
        outputName: "WoW TOC Check AddOn",
        readSetting: (uri, name) => vscode.workspace.getConfiguration(undefined, uri).get(name),
        setting, xmlSetting, xmlClient, xmlLocale, selectedManifest,
    });
    rebuild();
}

module.exports = { activate };
