const path = require("node:path");
const { TextDecoder, TextEncoder } = require("node:util");
const { readGeneratedFile, replaceGeneratedFile } = require("./saved-variables-file.cjs");

// This file is shared with wow-addon-dev. It writes a generated file in Editor/LuaLS without losing
// a hand-written file or an edit that is open in the editor.

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

function changed() {
    return new Error("The generated editor file changed during synchronization.");
}

/**
 * Returns true when the file was written, false when it already held text.
 * isCurrent() is checked again right before the file is written, so a run that is no longer wanted writes nothing.
 */
async function syncGeneratedFile(vscode, folder, filename, header, text, { isCurrent = () => true } = {}) {
    const stale = () => {
        if (!isCurrent()) throw Object.assign(new Error("A newer update replaced this one."), { name: "AbortError" });
    };
    stale();
    if (folder.uri.scheme !== "file") throw new Error("Editor files can only be generated in a local file workspace.");
    const current = await readGeneratedFile(folder.uri.fsPath, filename);
    const previousBytes = current.bytes;
    const previous = previousBytes === undefined ? undefined : decoder.decode(previousBytes);
    const normalized = previous?.replace(/\r\n/g, "\n");
    if (normalized === text) return false;
    if (normalized !== undefined && !normalized.startsWith(header)) {
        throw new Error("Editor/LuaLS/" + filename + " already contains a hand-written file.");
    }
    const target = vscode.Uri.joinPath(folder.uri, "Editor", "LuaLS", filename);
    if (previous === undefined) {
        // An open editor may hold unsaved text for a file that was deleted on disk. That text wins.
        const unsaved = () => vscode.workspace.textDocuments.some(document => document.isDirty &&
            document.uri.scheme === "file" && path.relative(document.uri.fsPath, target.fsPath) === "");
        if (unsaved()) throw changed();
        await replaceGeneratedFile(folder.uri.fsPath, filename, undefined, encoder.encode(text), {
            beforeReplace: async () => {
                stale();
                if (unsaved()) throw changed();
            },
        });
        return true;
    }
    const document = await vscode.workspace.openTextDocument(target);
    if (document.isDirty || document.getText().replace(/\r\n/g, "\n") !== normalized) throw changed();
    const version = document.version;
    const disk = (await readGeneratedFile(folder.uri.fsPath, filename)).bytes;
    if (document.isDirty || document.version !== version || !disk || !Buffer.from(disk).equals(previousBytes)) {
        throw changed();
    }
    // Checked again by the writer before the backup and right before the rename,
    // so an edit made while the files are written is not lost.
    const beforeReplace = async () => {
        stale();
        if (document.isDirty || document.version !== version) throw changed();
    };
    await replaceGeneratedFile(folder.uri.fsPath, filename, previousBytes, encoder.encode(text), { beforeReplace });
    return true;
}

module.exports = { syncGeneratedFile };
