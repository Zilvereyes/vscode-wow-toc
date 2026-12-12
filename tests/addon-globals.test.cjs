const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { createAddonGlobals, filename, generatedHeader } = require("../addon-globals.cjs");
const { readGeneratedFile, replaceGeneratedFile } = require("../saved-variables-file.cjs");
const { frameElementNames } = require("../xml-references.cjs");
const sdk = require("../dist/sdk.cjs");

const ui = body => '<Ui xmlns="http://www.blizzard.com/wow/ui/">\n' + body + "\n</Ui>\n";

async function addon(t, files) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-globals-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    for (const [name, text] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
        await fs.writeFile(path.join(root, name), text);
    }
    return root;
}

test("lists XML frame names, $parent names, named regions and fonts", async t => {
    const root = await addon(t, {
        "Demo.toc": "## Interface: 11508\nCore.lua\nDemo.xml\n",
        "Core.lua": "DemoLuaGlobal = 1\n",
        "Demo.xml": ui([
            '  <Font name="DemoFont" font="Fonts\\FRIZQT__.TTF" height="12" virtual="true"/>',
            '  <FontFamily name="DemoFontFamily" virtual="true"><Member alphabet="roman"><Font font="Fonts\\FRIZQT__.TTF" height="12"/></Member></FontFamily>',
            '  <Frame name="DemoFrame">',
            '    <Layers><Layer><FontString name="$parentTitle"/></Layer></Layers>',
            '    <Frames><Button name="$parentClose"><NormalTexture name="$parentNormal"/></Button></Frames>',
            "  </Frame>",
        ].join("\n")),
    });
    const result = await createAddonGlobals(root, "Demo.toc", sdk);
    assert.ok(result.text.startsWith(generatedHeader));
    assert.deepEqual(result.globals,
        ["DemoFont", "DemoFontFamily", "DemoFrame", "DemoFrameClose", "DemoFrameCloseNormal", "DemoFrameTitle"]);
    // Lua globals are left to LuaLS, which reads the add-on's Lua files itself.
    assert.doesNotMatch(result.text, /DemoLuaGlobal/);
    assert.match(result.text, /\n---@type any\nDemoFrameTitle = nil\n/);
});

test("uses templates from earlier TOC files and from Includes, in load order", async t => {
    const template = '  <Frame name="DemoTemplate" virtual="true"><Layers><Layer><Texture name="$parentIcon"/></Layer></Layers></Frame>';
    const root = await addon(t, {
        "Demo.toc": "Templates.xml\nFrames.xml\nIncluding.xml\n",
        "Templates.xml": ui(template),
        "Frames.xml": ui('  <Frame name="DemoFromToc" inherits="DemoTemplate"/>'),
        "Including.xml": ui('  <Include file="Nested\\More.xml"/>\n  <Frame name="DemoFromInclude" inherits="MoreTemplate"/>'),
        "Nested/More.xml": ui('  <Frame name="MoreTemplate" virtual="true"><Layers><Layer><FontString name="$parentText"/></Layer></Layers></Frame>'),
    });
    const { globals } = await createAddonGlobals(root, "Demo.toc", sdk);
    assert.deepEqual(globals, ["DemoFromInclude", "DemoFromIncludeText", "DemoFromToc", "DemoFromTocIcon"]);
});

test("leaves out frames from TOC entries for another client", async t => {
    const root = await addon(t, {
        "Demo.toc": "Shared.xml\n[AllowLoadGameType standard] Retail.xml\n[AllowLoadGameType vanilla] Classic.xml\n",
        "Shared.xml": ui('  <Frame name="DemoShared"/>'),
        "Retail.xml": ui('  <Frame name="DemoRetail"/>'),
        "Classic.xml": ui('  <Frame name="DemoClassic"/>'),
    });
    assert.deepEqual((await createAddonGlobals(root, "Demo.toc", sdk, { client: "classic-era" })).globals,
        ["DemoClassic", "DemoShared"]);
    assert.deepEqual((await createAddonGlobals(root, "Demo.toc", sdk, { client: "retail" })).globals,
        ["DemoRetail", "DemoShared"]);
});

test("refuses to return a partial list, so an existing file keeps its names", async t => {
    const root = await addon(t, {
        "Demo.toc": "A.xml\nB.xml\n",
        "A.xml": ui('  <Frame name="DemoA"/>'),
        "B.xml": ui('  <Frame name="DemoB"/>'),
    });
    await assert.rejects(createAddonGlobals(root, "Demo.toc", sdk, {}, { limits: { maxXmlFiles: 1 } }),
        /stopped after 1 unique XML files\. AddOn globals were not updated\./);
    await assert.rejects(createAddonGlobals(root, "Missing.toc", sdk), /Missing\.toc is missing/);
    await fs.writeFile(path.join(root, "B.xml"), ui('  <Frame name="DemoB">'));
    await assert.rejects(createAddonGlobals(root, "Demo.toc", sdk), /B\.xml could not be read or contains errors, so AddOn globals were not updated\./);
    // A Ui root without the UI namespace has no error, so the other files still count.
    await fs.writeFile(path.join(root, "B.xml"), '<Ui>\n  <Frame name="DemoB"/>\n</Ui>\n');
    const partial = await createAddonGlobals(root, "Demo.toc", sdk);
    assert.deepEqual(partial.globals, ["DemoA"]);
    assert.ok(partial.notes.some(note => /^B\.xml: incomplete XML analysis/.test(note)));
    await fs.writeFile(path.join(root, "Bad.toc"), "## Interface: 11508\n## Title [Unrecognized]: Test\nA.xml\n");
    await assert.rejects(createAddonGlobals(root, "Bad.toc", sdk), /Bad\.toc is invalid, so AddOn globals were not updated\./);
});

test("an XML file that cannot be read keeps the existing file, and a cancelled check returns nothing", async t => {
    const root = await addon(t, {
        "Demo.toc": "A.xml\nB.xml\n",
        "A.xml": ui('  <Frame name="DemoA"/>'),
        "B.xml": ui('  <Frame name="DemoB"/>'),
    });
    const fsPromises = require("node:fs/promises");
    const open = fsPromises.open;
    fsPromises.open = async (file, ...rest) => {
        if (path.basename(String(file)) === "B.xml") throw Object.assign(new Error("denied"), { code: "EACCES" });
        return open(file, ...rest);
    };
    t.after(() => { fsPromises.open = open; });
    await assert.rejects(createAddonGlobals(root, "Demo.toc", sdk),
        /B\.xml could not be read or contains errors, so AddOn globals were not updated\./);
    fsPromises.open = open;
    await assert.rejects(createAddonGlobals(root, "Demo.toc", sdk, {}, { isCancelled: () => true }), { name: "AbortError" });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(createAddonGlobals(root, "Demo.toc", sdk, {}, { signal: controller.signal }), { name: "AbortError" });
});

test("an XML path that cannot be verified keeps the existing file", async t => {
    const root = await addon(t, {
        "Demo.toc": "A.xml\nB.xml\n",
        "A.xml": ui('  <Frame name="DemoA"/>'),
        "b.XML": ui('  <Frame name="DemoLower"/>'),
        "B.Xml": ui('  <Frame name="DemoMixed"/>'),
    });
    const names = await fs.readdir(root);
    // A case-sensitive file system keeps both names, and B.xml then matches two files when case is ignored.
    // A case-insensitive one keeps one of them, and B.xml is found.
    if (names.includes("b.XML") && names.includes("B.Xml")) {
        await assert.rejects(createAddonGlobals(root, "Demo.toc", sdk), /B\.xml cannot be verified, so AddOn globals were not updated\./);
    }
    await fs.rm(path.join(root, "b.XML"), { force: true });
    await fs.rm(path.join(root, "B.Xml"), { force: true });
    await fs.mkdir(path.join(root, "B.xml"));
    await assert.rejects(createAddonGlobals(root, "Demo.toc", sdk), /B\.xml cannot be verified, so AddOn globals were not updated\./);
    // A path that leaves the add-on folder is noted and left out.
    await fs.writeFile(path.join(root, "Demo.toc"), "A.xml\n..\\Other\\Frames.xml\n");
    const outside = await createAddonGlobals(root, "Demo.toc", sdk);
    assert.deepEqual(outside.globals, ["DemoA"]);
    assert.ok(outside.notes.includes("..\\Other\\Frames.xml: not checked, so its frames are not listed."));
});

test("lists the frames of dependencies next to the AddOn, with sources relative to the AddOn", async t => {
    const root = await addon(t, {
        "Demo/Demo.toc": "## Dependencies: CoreLib, MissingLib, BrokenLib\n## OptionalDeps: OptLib, NoTocLib, PartLib, NotInstalled\nDemo.xml\n",
        "Demo/Demo.xml": ui('  <Frame name="DemoFrame"/>'),
        "CoreLib/CoreLib.toc": "Sub\\Core.xml\n",
        "CoreLib/Sub/Core.xml": ui('  <Frame name="CoreLibFrame"><Frames><Button name="$parentButton"/></Frames></Frame>'),
        "OptLib/OptLib_Vanilla.toc": "Opt.xml\n",
        "OptLib/OptLib.toc": "Other.xml\n",
        "OptLib/Opt.xml": ui('  <Frame name="OptLibFrame"/>'),
        "OptLib/Other.xml": ui('  <Frame name="OptLibRetailFrame"/>'),
        "BrokenLib/BrokenLib.toc": "Broken.xml\n",
        "BrokenLib/Broken.xml": ui('  <Frame name="BrokenLibFrame">'),
        "NoTocLib/Readme.txt": "",
        // A Ui root without the UI namespace has no error, so the other files of the dependency still count.
        "PartLib/PartLib.toc": "Part.xml\nNoNamespace.xml\n..\\Elsewhere\\Frames.xml\nGone.xml\n",
        "PartLib/Part.xml": ui('  <Frame name="PartLibFrame"/>'),
        "PartLib/NoNamespace.xml": '<Ui>\n  <Frame name="PartLibHidden"/>\n</Ui>\n',
    });
    const result = await createAddonGlobals(path.join(root, "Demo"), "Demo.toc", sdk, { client: "classic-era" });
    assert.deepEqual(result.globals, ["CoreLibFrame", "CoreLibFrameButton", "DemoFrame", "OptLibFrame", "PartLibFrame"]);
    assert.deepEqual(result.notes.filter(note => !note.startsWith("PartLib: ")), [
        "MissingLib: required dependency not found next to the AddOn.",
        "BrokenLib: Broken.xml could not be read or contains errors, so its frames are not listed.",
        "NoTocLib: no TOC for the selected client, so its frames are not listed.",
    ]);
    // The notes of a dependency that is checked only in part are passed on, with its name.
    const partial = result.notes.filter(note => note.startsWith("PartLib: "));
    assert.ok(partial.some(note => /^PartLib: NoNamespace\.xml: incomplete XML analysis/.test(note)), partial.join("\n"));
    assert.ok(partial.includes("PartLib: ..\\Elsewhere\\Frames.xml: not checked, so its frames are not listed."), partial.join("\n"));
    assert.ok(partial.includes("PartLib: Gone.xml: not found, so its frames are not listed."), partial.join("\n"));
    // No local path is written into the generated file.
    assert.match(result.text, /\n-- frame, Demo\.xml:2\n---@type any\nDemoFrame = nil\n/);
    assert.match(result.text, /\n-- frame, \.\.\/CoreLib\/Sub\/Core\.xml:2\n---@type any\nCoreLibFrame = nil\n/);
    assert.ok(!result.text.includes(root), "the generated file holds no absolute path");
});

test("a dependency that cannot be read is noted and the rest is still written", async t => {
    const root = await addon(t, {
        "Demo/Demo.toc": "## Dependencies: CoreLib, OptLib\nDemo.xml\n",
        "Demo/Demo.xml": ui('  <Frame name="DemoFrame"/>'),
        "CoreLib/CoreLib.toc": "Core.xml\n",
        "CoreLib/Core.xml": ui('  <Frame name="CoreLibFrame"/>'),
        "OptLib/OptLib.toc": "Opt.xml\n",
        "OptLib/Opt.xml": ui('  <Frame name="OptLibFrame"/>'),
    });
    const fsPromises = require("node:fs/promises");
    const realpath = fsPromises.realpath;
    fsPromises.realpath = async (file, ...rest) => {
        if (path.basename(String(file)) === "CoreLib") throw Object.assign(new Error("denied " + file), { code: "EACCES" });
        return realpath(file, ...rest);
    };
    t.after(() => { fsPromises.realpath = realpath; });
    const result = await createAddonGlobals(path.join(root, "Demo"), "Demo.toc", sdk);
    assert.deepEqual(result.globals, ["DemoFrame", "OptLibFrame"]);
    assert.deepEqual(result.notes, ["CoreLib: could not be read (EACCES), so its frames are not listed."]);
    // Cancelling still stops the whole update.
    const controller = new AbortController();
    fsPromises.realpath = async (file, ...rest) => {
        if (path.basename(String(file)) === "CoreLib") controller.abort();
        return realpath(file, ...rest);
    };
    await assert.rejects(createAddonGlobals(path.join(root, "Demo"), "Demo.toc", sdk, {}, { signal: controller.signal }),
        { name: "AbortError" });
});

test("dependencies share one byte budget instead of one each", async t => {
    const pad = bytes => "<!--" + "x".repeat(bytes) + "-->\n";
    const root = await addon(t, {
        "Demo/Demo.toc": "## Dependencies: ALib, BLib\nDemo.xml\n",
        "Demo/Demo.xml": ui('  <Frame name="DemoFrame"/>'),
        "ALib/ALib.toc": "A.xml\n",
        "ALib/A.xml": ui(pad(600) + '  <Frame name="ALibFrame"/>'),
        "BLib/BLib.toc": "B.xml\n",
        "BLib/B.xml": ui(pad(600) + '  <Frame name="BLibFrame"/>'),
    });
    // Each dependency fits in 1000 bytes, but the two together do not.
    const result = await createAddonGlobals(path.join(root, "Demo"), "Demo.toc", sdk, {}, { limits: { maxTotalBytes: 1000 } });
    assert.deepEqual(result.globals, ["ALibFrame", "DemoFrame"]);
    assert.equal(result.notes.length, 1);
    assert.match(result.notes[0], /^BLib: Reference check stopped before exceeding the \d+ byte total-file limit, so its frames are not listed\.$/);
});

test("a dependency left out for an error still uses up the bytes it read", async t => {
    const pad = bytes => "<!--" + "x".repeat(bytes) + "-->\n";
    const root = await addon(t, {
        "Demo/Demo.toc": "## Dependencies: ALib, BLib\nDemo.xml\n",
        "Demo/Demo.xml": ui('  <Frame name="DemoFrame"/>'),
        "ALib/ALib.toc": "A.xml\n",
        "ALib/A.xml": ui(pad(600) + '  <Frame name="ALibFrame">'),
        "BLib/BLib.toc": "B.xml\n",
        "BLib/B.xml": ui(pad(600) + '  <Frame name="BLibFrame"/>'),
    });
    // ALib has an error and is left out, but the bytes it read count against the shared limit.
    const result = await createAddonGlobals(path.join(root, "Demo"), "Demo.toc", sdk, {}, { limits: { maxTotalBytes: 1000 } });
    assert.deepEqual(result.globals, ["DemoFrame"]);
    assert.equal(result.notes[0], "ALib: A.xml could not be read or contains errors, so its frames are not listed.");
    assert.match(result.notes[1], /^BLib: Reference check stopped before exceeding the \d+ byte total-file limit, so its frames are not listed\.$/);
});

test("the frame element list holds each name once", () => {
    assert.equal(new Set(frameElementNames).size, frameElementNames.length);
    assert.ok(Object.isFrozen(frameElementNames));
});

test("generated files take only a plain .lua name inside Editor/LuaLS", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-generated-name-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await replaceGeneratedFile(root, filename, undefined, Buffer.from(generatedHeader));
    assert.equal((await readGeneratedFile(root, filename)).bytes.toString(), generatedHeader);
    assert.equal(await fs.readFile(path.join(root, "Editor", "LuaLS", "AddOnGlobals.lua"), "utf8"), generatedHeader);
    for (const name of ["../Escape.lua", "Sub/File.lua", "Sub\\\\File.lua", "File.txt", ".Hidden.lua", "", undefined]) {
        await assert.rejects(replaceGeneratedFile(root, name, undefined, Buffer.from("x")), TypeError, String(name));
        await assert.rejects(readGeneratedFile(root, name), TypeError, String(name));
    }
});
