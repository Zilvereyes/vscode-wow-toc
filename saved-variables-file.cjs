const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const directoryParts = ["Editor", "LuaLS"];
const savedVariablesFilename = "SavedVariables.lua";

// This file is shared with wow-addon-dev. Generated files live in Editor/LuaLS, where LuaLS finds them
// without a settings change. A filename is one plain Lua file name, so it cannot leave that folder.

function checkFilename(filename) {
    if (typeof filename !== "string" || !/^[A-Za-z][A-Za-z0-9]*\.lua$/.test(filename)) {
        throw new TypeError("A generated editor file needs a plain .lua file name.");
    }
    return filename;
}

function unsafePath(message = "Refusing to generate a file in Editor/LuaLS because its path contains " +
    "a symbolic link, reparse point, or non-directory component.") {
    const error = new Error(message);
    error.code = "UnsafeWorkspacePath";
    return error;
}

function changedFile() {
    return new Error("The generated editor file changed during synchronization.");
}

function isInside(root, candidate) {
    const relative = path.relative(root, candidate);
    return relative === "" || !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

async function lstatIfPresent(file) {
    try {
        return await fs.lstat(file);
    } catch (error) {
        if (error.code === "ENOENT") return undefined;
        throw error;
    }
}

async function inspectDirectory(root, directory) {
    const item = await fs.lstat(directory);
    if (item.isSymbolicLink() || !item.isDirectory()) throw unsafePath();
    const resolved = await fs.realpath(directory);
    if (!isInside(root, resolved)) throw unsafePath();
}

async function prepareLayout(rootPath, filename) {
    const root = await fs.realpath(rootPath);
    await inspectDirectory(root, root);
    let library = root;
    for (const part of directoryParts) {
        await inspectDirectory(root, library);
        library = path.join(library, part);
        if (!await lstatIfPresent(library)) {
            try {
                await fs.mkdir(library);
            } catch (error) {
                if (error.code !== "EEXIST") throw error;
            }
        }
        await inspectDirectory(root, library);
    }
    return { root, library, filename, target: path.join(library, filename) };
}

function sameFile(left, right) {
    return left.dev === right.dev && left.ino === right.ino;
}

async function inspectTarget(layout) {
    const item = await lstatIfPresent(layout.target);
    if (!item) return undefined;
    if (item.isSymbolicLink() || !item.isFile()) throw unsafePath();
    const resolved = await fs.realpath(layout.target);
    if (!isInside(layout.root, resolved)) throw unsafePath();
    return item;
}

async function readTarget(layout) {
    const before = await inspectTarget(layout);
    if (!before) return undefined;
    let handle;
    try {
        const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
        handle = await fs.open(layout.target, flags);
    } catch (error) {
        if (error.code === "ENOENT") throw changedFile();
        if (error.code === "ELOOP") throw unsafePath();
        throw error;
    }
    let opened;
    let bytes;
    try {
        opened = await handle.stat();
        if (!opened.isFile() || !sameFile(before, opened)) throw changedFile();
        bytes = await handle.readFile();
    } finally {
        await handle.close();
    }
    const after = await inspectTarget(layout);
    if (!after || !sameFile(opened, after)) throw changedFile();
    return { bytes, stat: after };
}

async function refreshedLayout(rootPath, expectedRoot, filename) {
    const layout = await prepareLayout(rootPath, filename);
    if (layout.root !== expectedRoot) throw changedFile();
    return layout;
}

async function expectedTarget(layout, expectedBytes) {
    const current = await readTarget(layout);
    if (expectedBytes === undefined) {
        if (current) throw changedFile();
    } else if (!current || !Buffer.from(current.bytes).equals(Buffer.from(expectedBytes))) {
        throw changedFile();
    }
    return current;
}

// Before anything is written, the new file must still be the entry in the checked folder inside the workspace,
// so a folder swapped for a link between the check and the open cannot receive the bytes.
async function verifyCreated(rootPath, layout, file, handle) {
    const current = await refreshedLayout(rootPath, layout.root, layout.filename);
    if (current.library !== layout.library) throw changedFile();
    const opened = await handle.stat();
    const linked = await fs.lstat(file);
    if (!opened.isFile() || linked.isSymbolicLink() || !linked.isFile() || !sameFile(opened, linked)) throw unsafePath();
    if (!isInside(layout.root, await fs.realpath(file))) throw unsafePath();
}

async function writeExclusive(rootPath, layout, file, bytes, mode) {
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    let handle;
    try {
        handle = await fs.open(file, flags, mode ?? 0o666);
    } catch (error) {
        if (error.code === "EEXIST" || error.code === "ELOOP") throw unsafePath();
        throw error;
    }
    try {
        await verifyCreated(rootPath, layout, file, handle);
        await handle.writeFile(bytes);
        if (mode !== undefined) await handle.chmod(mode);
        await handle.sync();
    } finally {
        await handle.close();
    }
}

/** Reads the TOC file only when it is a regular file directly in the workspace root. */
async function readSavedVariablesManifest(rootPath, manifestName) {
    const root = await fs.realpath(rootPath);
    await inspectDirectory(root, root);
    const refused = () => unsafePath("Refusing to read " + manifestName + " for SavedVariables because it is not " +
        "a regular file in the workspace root, or it is a symbolic link or reparse point.");
    if (typeof manifestName !== "string" || !manifestName || /[\\/]/.test(manifestName) ||
        manifestName === "." || manifestName === "..") throw refused();
    const file = path.join(root, manifestName);
    const before = await fs.lstat(file);
    if (before.isSymbolicLink() || !before.isFile()) throw refused();
    let handle;
    try {
        handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
        if (error.code === "ELOOP") throw refused();
        throw error;
    }
    let bytes;
    try {
        const opened = await handle.stat();
        if (!opened.isFile() || !sameFile(before, opened)) throw changedFile();
        if (!isInside(root, await fs.realpath(file))) throw refused();
        bytes = await handle.readFile();
    } finally {
        await handle.close();
    }
    return { root, bytes };
}

async function readGeneratedFile(rootPath, filename) {
    const layout = await prepareLayout(rootPath, checkFilename(filename));
    const current = await readTarget(layout);
    return { path: layout.target, bytes: current?.bytes };
}

function readSavedVariablesFile(rootPath) {
    return readGeneratedFile(rootPath, savedVariablesFilename);
}

/**
 * Replaces the generated file when it still holds expectedBytes (undefined: when it does not exist yet).
 * beforeReplace runs before the backup is written and again right before the rename; it throws to cancel,
 * for example when an editor holds unsaved changes to the file.
 */
async function replaceGeneratedFile(rootPath, filename, expectedBytes, replacementBytes, { beforeReplace } = {}) {
    const initial = await prepareLayout(rootPath, checkFilename(filename));
    const current = await expectedTarget(initial, expectedBytes);
    const mode = current ? current.stat.mode & 0o777 : undefined;
    let backup;
    if (expectedBytes !== undefined) {
        await beforeReplace?.();
        const layout = await refreshedLayout(rootPath, initial.root, filename);
        await expectedTarget(layout, expectedBytes);
        backup = layout.target + "." + randomUUID() + ".bak";
        await writeExclusive(rootPath, layout, backup, expectedBytes, mode);
    }

    const stagedLayout = await refreshedLayout(rootPath, initial.root, filename);
    await expectedTarget(stagedLayout, expectedBytes);
    const staged = path.join(stagedLayout.library, "." + filename + "." + randomUUID() + ".tmp");
    try {
        await writeExclusive(rootPath, stagedLayout, staged, replacementBytes, mode);
        const finalLayout = await refreshedLayout(rootPath, initial.root, filename);
        await expectedTarget(finalLayout, expectedBytes);
        if (finalLayout.library !== stagedLayout.library) throw changedFile();
        // Last, so an edit made while the checks above wait on the file system is still caught.
        await beforeReplace?.();
        // Renaming a same-directory staged file replaces the final entry instead of following it.
        await fs.rename(staged, finalLayout.target);
        const completed = await readTarget(finalLayout);
        if (!completed || !Buffer.from(completed.bytes).equals(Buffer.from(replacementBytes))) throw changedFile();
        return { path: finalLayout.target, backup };
    } finally {
        try {
            await fs.unlink(staged);
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
        }
    }
}

function replaceSavedVariablesFile(rootPath, expectedBytes, replacementBytes, options) {
    return replaceGeneratedFile(rootPath, savedVariablesFilename, expectedBytes, replacementBytes, options);
}

module.exports = {
    readGeneratedFile, readSavedVariablesManifest, readSavedVariablesFile, replaceGeneratedFile, replaceSavedVariablesFile,
};
