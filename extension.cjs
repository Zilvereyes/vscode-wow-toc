const vscode = require("vscode");
const path = require("node:path");
const { TextDecoder, TextEncoder } = require("node:util");
const { generateSavedVariables, generatedHeader } = require("./saved-variables.cjs");
const { readSavedVariablesManifest, readSavedVariablesFile, replaceSavedVariablesFile } = require("./saved-variables-file.cjs");

const { createSerialRun, watchXmlReferences } = require("./reference-scheduler.cjs");
const { registerAddonCheck } = require("./check-addon.cjs");

const setting = "zilvereyes.wowToc.savedVariablesManifest";
const xmlSetting = "zilvereyes.wowToc.xmlReferenceManifest";
const xmlClient = "zilvereyes.wowToc.xmlReferenceClient";
const xmlLocale = "zilvereyes.wowToc.xmlReferenceTextLocale";
const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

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
    const current = await readSavedVariablesFile(folder.uri.fsPath);
    const target = vscode.Uri.joinPath(folder.uri, "Editor", "LuaLS", "SavedVariables.lua");
    const previousBytes = current.bytes;
    const previous = previousBytes === undefined ? undefined : decoder.decode(previousBytes);
    const normalized = previous?.replace(/\r\n/g, "\n");
    if (normalized === result.text) return;
    if (normalized !== undefined && !normalized.startsWith(generatedHeader)) {
        throw new Error("Editor/LuaLS/SavedVariables.lua already contains a hand-written file.");
    }
    if (previous === undefined) {
        await replaceSavedVariablesFile(folder.uri.fsPath, undefined, encoder.encode(result.text));
    } else {
        const document = await vscode.workspace.openTextDocument(target);
        if (document.isDirty || document.getText().replace(/\r\n/g, "\n") !== normalized) {
            throw new Error("The generated editor file changed during synchronization.");
        }
        const version = document.version;
        const disk = (await readSavedVariablesFile(folder.uri.fsPath)).bytes;
        if (document.isDirty || document.version !== version || !disk || !Buffer.from(disk).equals(previousBytes)) {
            throw new Error("The generated editor file changed during synchronization.");
        }
        // Checked again by the writer before the backup and right before the rename,
        // so an edit made while the files are written is not lost.
        const beforeReplace = async () => {
            if (document.isDirty || document.version !== version) {
                throw new Error("The generated editor file changed during synchronization.");
            }
        };
        await replaceSavedVariablesFile(folder.uri.fsPath, previousBytes, encoder.encode(result.text), { beforeReplace });
    }
    output.appendLine(folder.name + ": " + result.names.length + " globals from " + manifest.path.split("/").pop());
    if (result.conditional) output.appendLine("Conditional declarations awaiting client selection: " + result.conditional);
}

function activate(context) {
    const output = vscode.window.createOutputChannel("WoW TOC SavedVariables");
    const xmlOutput = vscode.window.createOutputChannel("WoW TOC XML References");
    const folders = new Map();
    const xmlWatchers = [];

    function disposeWatchers() {
        for (const watcher of folders.values()) watcher.dispose();
        folders.clear();
        for (const watcher of xmlWatchers.splice(0)) watcher.dispose();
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

    context.subscriptions.push(output, xmlOutput,
        vscode.workspace.onDidGrantWorkspaceTrust(rebuild),
        vscode.workspace.onDidChangeWorkspaceFolders(rebuild),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration(setting) || event.affectsConfiguration(xmlSetting) ||
                event.affectsConfiguration(xmlClient) || event.affectsConfiguration(xmlLocale)) rebuild();
        }),
        { dispose: disposeWatchers });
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
