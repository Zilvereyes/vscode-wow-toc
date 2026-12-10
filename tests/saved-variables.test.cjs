const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { generateSavedVariables, generatedHeader } = require("../saved-variables.cjs");
const { readSavedVariablesManifest, readSavedVariablesFile, replaceSavedVariablesFile } = require("../saved-variables-file.cjs");
const sdk = require("../dist/sdk.cjs");

const name = "Fixture.toc";
test("SDK groups account and character SavedVariables and updates additions and removals", () => {
    const initial = generateSavedVariables(name, "## SavedVariables: ZUI, Counter\n## SavedVariablesPerCharacter: LocalState, ZUI\n", sdk);
    assert.deepEqual(initial.names, ["ZUI", "Counter", "LocalState"]);
    assert.ok(initial.text.startsWith(generatedHeader));
    const changed = generateSavedVariables(name, "## SavedVariables: ZUI, NewValue\n", sdk);
    assert.deepEqual(changed.names, ["ZUI", "NewValue"]);
    assert.doesNotMatch(changed.text, /Counter|LocalState/);
    assert.equal(generateSavedVariables(name, "# Empty manifest\n", sdk).text, generatedHeader);
});
test("declarations cannot introduce Lua keywords or malformed Lua identifiers", () => {
    assert.throws(() => generateSavedVariables(name, "## SavedVariables: end\n", sdk), /Lua global/);
    assert.throws(() => generateSavedVariables(name, "## SavedVariables: a-b\n", sdk));
});

async function workspace(t) {
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-saved-variables-"));
    t.after(() => fs.rm(parent, { recursive: true, force: true }));
    const root = path.join(parent, "workspace");
    const outside = path.join(parent, "outside");
    await fs.mkdir(root);
    await fs.mkdir(outside);
    return { root, outside };
}

async function linkOrSkip(t, target, link, type) {
    try {
        await fs.symlink(target, link, type);
        return true;
    } catch (error) {
        if (!["EACCES", "EPERM", "ENOTSUP"].includes(error.code)) throw error;
        t.skip("This platform does not permit symbolic links for the regression test.");
        return false;
    }
}

test("generated file creation and replacement stay in a regular workspace directory", async t => {
    const { root } = await workspace(t);
    const first = Buffer.from(generatedHeader + "First = nil\n");
    const second = Buffer.from(generatedHeader + "Second = nil\n");
    const empty = await readSavedVariablesFile(root);
    assert.equal(empty.bytes, undefined);
    await replaceSavedVariablesFile(root, undefined, first);
    assert.deepEqual((await readSavedVariablesFile(root)).bytes, first);
    const replaced = await replaceSavedVariablesFile(root, first, second);
    assert.deepEqual((await readSavedVariablesFile(root)).bytes, second);
    assert.deepEqual(await fs.readFile(replaced.backup), first);
});

test("generated file writes reject linked parents and targets", async t => {
    const payload = Buffer.from(generatedHeader + "Outside = nil\n");
    for (const linkedPart of ["Editor", "LuaLS", "SavedVariables.lua"]) {
        const { root, outside } = await workspace(t);
        const editor = path.join(root, "Editor");
        const library = path.join(editor, "LuaLS");
        const target = path.join(library, "SavedVariables.lua");
        const outsideTarget = path.join(outside, linkedPart === "Editor" ? "LuaLS" : "", "SavedVariables.lua");
        if (linkedPart === "Editor") {
            if (!await linkOrSkip(t, outside, editor, process.platform === "win32" ? "junction" : "dir")) return;
        } else {
            await fs.mkdir(editor);
            if (linkedPart === "LuaLS") {
                if (!await linkOrSkip(t, outside, library, process.platform === "win32" ? "junction" : "dir")) return;
            } else {
                await fs.mkdir(library);
                if (!await linkOrSkip(t, outsideTarget, target, "file")) return;
            }
        }
        await assert.rejects(() => replaceSavedVariablesFile(root, undefined, payload), /symbolic link/);
        await assert.rejects(() => fs.stat(outsideTarget), { code: "ENOENT" });
        assert.deepEqual(await fs.readdir(outside), []);
    }
});

test("generated file writes reject links to existing generated files", async t => {
    const { root, outside } = await workspace(t);
    const library = path.join(root, "Editor", "LuaLS");
    const target = path.join(library, "SavedVariables.lua");
    const outsideTarget = path.join(outside, "SavedVariables.lua");
    const original = Buffer.from(generatedHeader + "External = nil\n");
    await fs.mkdir(library, { recursive: true });
    await fs.writeFile(outsideTarget, original);
    if (!await linkOrSkip(t, outsideTarget, target, "file")) return;
    await assert.rejects(() => replaceSavedVariablesFile(root, original, Buffer.from(generatedHeader)), /symbolic link/);
    assert.deepEqual(await fs.readFile(outsideTarget), original);
});

test("the manifest is read only from a regular file in the workspace root", async t => {
    const { root } = await workspace(t);
    await fs.writeFile(path.join(root, name), "## SavedVariables: Initial\n");
    const manifest = await readSavedVariablesManifest(root, name);
    assert.equal(manifest.root, await fs.realpath(root));
    assert.equal(manifest.bytes.toString(), "## SavedVariables: Initial\n");
    await fs.mkdir(path.join(root, "Sub"));
    await fs.writeFile(path.join(root, "Sub", name), "## SavedVariables: Nested\n");
    for (const outsideName of ["../" + name, "Sub/" + name, "Sub\\" + name]) {
        await assert.rejects(readSavedVariablesManifest(root, outsideName), { code: "UnsafeWorkspacePath" }, outsideName);
    }
});

test("a linked manifest is rejected without reading the file it points to", async t => {
    const { root, outside } = await workspace(t);
    const external = path.join(outside, "Outside.toc");
    await fs.writeFile(external, "## SavedVariables: Outside\n");
    if (!await linkOrSkip(t, external, path.join(root, name), "file")) return;
    await assert.rejects(readSavedVariablesManifest(root, name), { code: "UnsafeWorkspacePath" });
});

test("a dangling link at the generated file cannot create an external target", async t => {
    const { root, outside } = await workspace(t);
    const library = path.join(root, "Editor", "LuaLS");
    await fs.mkdir(library, { recursive: true });
    const missing = path.join(outside, "Missing.lua");
    if (!await linkOrSkip(t, missing, path.join(library, "SavedVariables.lua"), "file")) return;
    await assert.rejects(replaceSavedVariablesFile(root, undefined, Buffer.from(generatedHeader)),
        { code: "UnsafeWorkspacePath" });
    await assert.rejects(fs.lstat(missing), { code: "ENOENT" });
});

test("a folder swapped for a link while a new file is opened receives no bytes", async t => {
    const linkType = process.platform === "win32" ? "junction" : "dir";
    for (const suffix of [".bak", ".tmp"]) {
        const { root, outside } = await workspace(t);
        const library = path.join(root, "Editor", "LuaLS");
        const moved = path.join(root, "Moved");
        const original = Buffer.from(generatedHeader + "Original = nil\n");
        await fs.mkdir(library, { recursive: true });
        await fs.writeFile(path.join(library, "SavedVariables.lua"), original);

        // The swap happens after the folder checks and before the new file is opened.
        const open = fs.open;
        let swapped;
        fs.open = async (file, ...rest) => {
            if (swapped === undefined && String(file).endsWith(suffix)) {
                await fs.rename(library, moved);
                swapped = await linkOrSkip(t, outside, library, linkType);
            }
            return open(file, ...rest);
        };
        try {
            await assert.rejects(() => replaceSavedVariablesFile(root, original, Buffer.from(generatedHeader + "New = nil\n")),
                /symbolic link|changed during synchronization/);
        } finally {
            fs.open = open;
        }
        if (!swapped) return;
        for (const name of await fs.readdir(outside)) {
            assert.equal((await fs.stat(path.join(outside, name))).size, 0, suffix + ": " + name);
        }
        assert.deepEqual(await fs.readFile(path.join(moved, "SavedVariables.lua")), original);
    }
});

test("beforeReplace runs before the backup and right before the rename, and can cancel either", async t => {
    const { root } = await workspace(t);
    const library = path.join(root, "Editor", "LuaLS");
    const first = Buffer.from(generatedHeader + "First = nil\n");
    const second = Buffer.from(generatedHeader + "Second = nil\n");
    await replaceSavedVariablesFile(root, undefined, first);
    const backups = async () => (await fs.readdir(library)).filter(name => name.endsWith(".bak"));

    await assert.rejects(() => replaceSavedVariablesFile(root, first, second,
        { beforeReplace: async () => { throw new Error("unsaved edit"); } }), /unsaved edit/);
    assert.deepEqual(await backups(), []);

    let calls = 0;
    await assert.rejects(() => replaceSavedVariablesFile(root, first, second, {
        beforeReplace: async () => {
            if (++calls === 2) throw new Error("unsaved edit");
        },
    }), /unsaved edit/);
    assert.equal(calls, 2);
    assert.deepEqual((await readSavedVariablesFile(root)).bytes, first);
    assert.equal((await backups()).length, 1);
    assert.deepEqual((await fs.readdir(library)).filter(name => name.endsWith(".tmp")), []);

    calls = 0;
    await replaceSavedVariablesFile(root, first, second, { beforeReplace: async () => { calls++; } });
    assert.equal(calls, 2);
    assert.deepEqual((await readSavedVariablesFile(root)).bytes, second);
});

test("the last beforeReplace check is the final step before the rename", async t => {
    const { root } = await workspace(t);
    const first = Buffer.from(generatedHeader + "First = nil\n");
    await replaceSavedVariablesFile(root, undefined, first);
    // Record every file-system call, so nothing may wait between the editor check and the rename.
    const log = [];
    const originals = {};
    for (const name of ["lstat", "realpath", "open", "mkdir", "rename", "unlink"]) {
        originals[name] = fs[name];
        fs[name] = (...args) => {
            log.push(name);
            return originals[name](...args);
        };
    }
    let calls = 0;
    try {
        await replaceSavedVariablesFile(root, first, Buffer.from(generatedHeader + "Second = nil\n"), {
            beforeReplace: async () => {
                if (++calls === 2) log.push("check");
            },
        });
    } finally {
        Object.assign(fs, originals);
    }
    assert.equal(calls, 2);
    assert.equal(log[log.indexOf("check") + 1], "rename");
});
