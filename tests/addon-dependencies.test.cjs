const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { findAddonDependencies, maxDependencies, readAddonDependencies } = require("../addon-dependencies.cjs");
const { clientTocSuffixes } = require("../toc-client.cjs");
const sdk = require("../dist/sdk.cjs");

// Creates an AddOns folder with the given files and returns it.
async function addons(t, files) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-deps-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    for (const [name, text] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
        await fs.writeFile(path.join(root, name), text);
    }
    return root;
}

const names = result => result.found.map(({ name, manifest, required }) => [name, manifest, required]);

test("finds required and optional dependencies next to the AddOn, ignoring case", async t => {
    const root = await addons(t, {
        "Demo/Demo.toc": "## Dependencies: CoreLib, Blizzard_Calendar, Demo\n## OptionalDeps: OptLib, NotInstalled, corelib\nDemo.lua\n",
        "CoreLib/CoreLib.toc": "CoreLib.lua\n",
        "optlib/optlib.toc": "OptLib.lua\n",
    });
    const result = await readAddonDependencies(path.join(root, "Demo"), "Demo.toc", sdk);
    // Blizzard_ AddOns and the AddOn itself are left out. A name listed twice counts once, as required.
    assert.deepEqual(names(result), [["CoreLib", "CoreLib.toc", true], ["optlib", "optlib.toc", false]]);
    assert.equal(result.found[0].folder, path.join(root, "CoreLib"));
    // A missing optional dependency is normal.
    assert.deepEqual(result.missing, []);
    assert.deepEqual(result.notes, []);
});

test("notes a missing required dependency and refuses names that leave the folder", async t => {
    const root = await addons(t, {
        "Demo/Demo.toc": "Demo.lua\n",
        "Outside/Outside.toc": "Outside.lua\n",
        "NotAFolder": "",
    });
    const result = await findAddonDependencies(path.join(root, "Demo"),
        { required: ["MissingLib", "NotAFolder", "..", "../Outside", "Sub\\Lib", ""] });
    assert.deepEqual(result.found, []);
    assert.deepEqual(result.missing, ["MissingLib", "NotAFolder"]);
    assert.deepEqual(result.notes, [
        "..: not a folder name, so this dependency is not looked up.",
        "../Outside: not a folder name, so this dependency is not looked up.",
        "Sub\\Lib: not a folder name, so this dependency is not looked up.",
        "MissingLib: required dependency not found next to the AddOn.",
        "NotAFolder: required dependency not found next to the AddOn.",
    ]);
});

test("selects the dependency's TOC for the client, most specific suffix first", async t => {
    const root = await addons(t, {
        "Demo/Demo.toc": "Demo.lua\n",
        "Lib/Lib.toc": "",
        "Lib/Lib_Vanilla.toc": "",
        "Lib/Lib_Classic.toc": "",
        "Lib/lib_mainline.TOC": "",
        "Only/Only_Mists.toc": "",
        "Dash/Dash-Classic.toc": "",
        "Dash/Dash-Forever.toc": "",
    });
    const find = client => findAddonDependencies(path.join(root, "Demo"), { required: ["Lib", "Only"] }, { client });
    assert.deepEqual(names(await find("classic-era")), [["Lib", "Lib_Vanilla.toc", true], ["Only", undefined, true]]);
    assert.deepEqual(names(await find("tbc-classic")), [["Lib", "Lib_Classic.toc", true], ["Only", undefined, true]]);
    assert.deepEqual(names(await find("retail")), [["Lib", "lib_mainline.TOC", true], ["Only", undefined, true]]);
    assert.deepEqual(names(await find("mists-classic")), [["Lib", "Lib_Classic.toc", true], ["Only", "Only_Mists.toc", true]]);
    assert.deepEqual(names(await find(undefined)), [["Lib", "Lib.toc", true], ["Only", undefined, true]]);
    assert.deepEqual(names(await findAddonDependencies(path.join(root, "Demo"), { required: ["Dash"] }, { client: "classic-era" })),
        [["Dash", "Dash-Classic.toc", true]]);
    assert.deepEqual(clientTocSuffixes("classic-era"), ["Vanilla", "Classic"]);
    assert.deepEqual(clientTocSuffixes("unknown"), []);
});

test("looks up at most the first dependencies and stops when cancelled", async t => {
    const root = await addons(t, { "Demo/Demo.toc": "" });
    const many = Array.from({ length: maxDependencies + 5 }, (_, index) => "Lib" + index);
    const result = await findAddonDependencies(path.join(root, "Demo"), { optional: many });
    assert.deepEqual(result.notes, ["Only the first " + maxDependencies + " dependencies are looked up."]);
    await assert.rejects(findAddonDependencies(path.join(root, "Demo"), { required: ["Lib"] }, {},
        { isCancelled: () => true }), { name: "AbortError" });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(findAddonDependencies(path.join(root, "Demo"), { required: ["Lib"] }, {},
        { signal: controller.signal }), { name: "AbortError" });
});

test("refuses a TOC with errors", async t => {
    const root = await addons(t, { "Demo/Demo.toc": "## Title [Unrecognized]: Test\n" });
    await assert.rejects(readAddonDependencies(path.join(root, "Demo"), "Demo.toc", sdk), /Demo\.toc contains errors\./);
    await assert.rejects(readAddonDependencies(path.join(root, "Demo"), "Missing.toc", sdk), { code: "ENOENT" });
});
