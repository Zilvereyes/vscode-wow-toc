const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { Script } = require("node:vm");
const { normalizeTocSelection } = require("../toc-client.cjs");
const { defaultSecurityLimits, estimateTocItems, findFileReferenceProblems, inspectAddonSources } = require("../xml-references.cjs");
const sdk = require("../dist/sdk.cjs");

test("extension entry point has valid syntax", async () => {
    const source = await fs.readFile(path.join(__dirname, "../extension.cjs"), "utf8");
    assert.doesNotThrow(() => new Script(source));
});

test("canonicalizes client and locale settings before TOC selection", () => {
    assert.deepEqual(normalizeTocSelection({ client: "retail", textLocale: "enUS" }), {
        client: "retail", textLocale: "enUS", invalidClient: false, invalidTextLocale: false,
    });
    assert.deepEqual(normalizeTocSelection({
        client: "retail\nFiles in reference order", textLocale: "enUS\u2028Locale",
    }), {
        client: undefined, textLocale: undefined, invalidClient: true, invalidTextLocale: true,
    });
    assert.deepEqual(normalizeTocSelection({ client: "", textLocale: "" }), {
        client: undefined, textLocale: undefined, invalidClient: false, invalidTextLocale: false,
    });
});

test("checks active Lua entries in the manifest without traversing them as XML", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-load-files-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const name = "Fixture.toc";
    const manifest = path.join(root, name);
    await fs.mkdir(path.join(root, "Classic"));
    await fs.writeFile(path.join(root, "Existing.lua"), "return 1\n");
    await fs.writeFile(manifest, [
        "## Interface: 11508",
        "Existing.lua",
        "[AllowLoadGameType vanilla] [AllowLoad game]\t[Family]\\Startup.LUA",
        "[Unresolved]\\Unknown.lua",
        "[AllowLoadGameType unknown-future] Foreign.lua",
        "Missing.xml",
        "",
    ].join("\n"));
    const check = async (client, report) => (await findFileReferenceProblems(root, name, sdk, report, { client })).missingByFile;
    const notes = [];
    const [initial] = await check("classic-era", note => notes.push(note));
    assert.equal(initial.file, manifest);
    assert.deepEqual(initial.missing.map(({ kind, target }) => [kind, target.value, target.source.range.start.line]), [
        ["toc-lua", "Classic\\Startup.LUA", 2], ["toc", "Missing.xml", 5],
    ]);
    const [retail] = await check("retail");
    assert.deepEqual(retail.missing.map(({ target }) => target.value), ["Missing.xml"]);
    await fs.writeFile(path.join(root, "Classic", "Startup.LUA"), "return 2\n");
    const [updated] = await check("classic-era", note => notes.push(note));
    assert.deepEqual(updated.missing.map(({ target }) => target.value), ["Missing.xml"]);
    assert.deepEqual(notes, []);
});

test("reports Includes at their reference position and keeps repeated references without looping", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-check-report-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const namespace = ' xmlns="http://www.blizzard.com/wow/ui/"';
    const xml = entries => "<Ui" + namespace + ">\n" + entries.join("\n") + "\n</Ui>\n";
    await fs.writeFile(path.join(root, "Demo.toc"), [
        "## SavedVariables: MyDB",
        "## SavedVariablesPerCharacter: MyChar",
        "Root.xml",
        "Root.xml",
        "After.lua",
        "Retail.lua [AllowLoadGameType standard]",
        "",
    ].join("\n"));
    await fs.writeFile(path.join(root, "Root.xml"), xml([
        '  <Include file="Child.xml"/>', '  <Script file="After.lua"/>',
    ]));
    await fs.writeFile(path.join(root, "Child.xml"), xml([
        '  <Script file="Missing.lua"/>', '  <Include file="Root.xml"/>',
    ]));
    await fs.writeFile(path.join(root, "After.lua"), "return\n");

    const settings = { client: "classic-era" };
    const result = await inspectAddonSources(root, "Demo.toc", sdk, settings);
    assert.equal(result.manifestStatus, "found");
    assert.equal(result.skippedTocEntries, 1);
    assert.deepEqual(result.savedVariables.map(item => [item.name, item.scope]), [
        ["MyDB", "account"], ["MyChar", "character"],
    ]);
    const branch = [
        ["Root.xml", "found", 0], ["Child.xml", "found", 1], ["Missing.lua", "missing", 2],
        ["Root.xml", "cycle", 2], ["After.lua", "found", 1],
    ];
    assert.deepEqual(result.files.map(row => [row.target.value, row.status, row.depth]),
        [...branch, ...branch, ["After.lua", "found", 0]]);
    const { missingByFile: [missing] } = await findFileReferenceProblems(root, "Demo.toc", sdk, undefined, settings);
    assert.equal(path.basename(missing.file), "Child.xml");
    assert.deepEqual(missing.missing.map(reference => reference.target.value), ["Missing.lua"]);
});

test("traverses a hard-linked XML file again from another folder", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-alias-folders-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, "A"));
    await fs.mkdir(path.join(root, "B"));
    await fs.writeFile(path.join(root, "Demo.toc"), "A\\Root.xml\nB\\Root.xml\n");
    await fs.writeFile(path.join(root, "A", "Root.xml"),
        '<Ui xmlns="http://www.blizzard.com/wow/ui/"><Script file="Local.lua"/></Ui>');
    await fs.link(path.join(root, "A", "Root.xml"), path.join(root, "B", "Root.xml"));
    await fs.writeFile(path.join(root, "A", "Local.lua"), "return 1\n");

    for (const repeatIncludes of [false, true]) {
        const result = await inspectAddonSources(root, "Demo.toc", sdk, {}, { repeatIncludes });
        const scripts = result.files.filter(row => row.kind !== "toc");
        assert.deepEqual(scripts.map(row => [path.relative(root, row.target.source.file), row.status]), [
            [path.join("A", "Root.xml"), "found"], [path.join("B", "Root.xml"), "missing"],
        ], "repeatIncludes " + repeatIncludes);
    }
});

test("expands aliases of one XML file once, so work grows linearly", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-alias-fanout-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const names = Array.from({ length: 40 }, (_, index) => "A" + index + ".xml");
    await fs.writeFile(path.join(root, "A0.xml"), '<Ui xmlns="http://www.blizzard.com/wow/ui/">'
        + names.map(name => '<Include file="' + name + '"/>').join("") + "</Ui>");
    for (const name of names.slice(1)) await fs.link(path.join(root, "A0.xml"), path.join(root, name));
    await fs.writeFile(path.join(root, "Demo.toc"), "A0.xml\n");

    // With path identities every alias was expanded again: 1,601 rows for 40 aliases.
    const result = await inspectAddonSources(root, "Demo.toc", sdk, {}, { repeatIncludes: false });
    assert.equal(result.truncated, undefined);
    assert.equal(result.files.length, 41);
    assert.ok(result.files.slice(1).every(row => row.status === "cycle"));
});

test("uses physical XML identities for aliases in diagnostic traversal", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-physical-identity-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const namespace = ' xmlns="http://www.blizzard.com/wow/ui/"';
    await fs.writeFile(path.join(root, "Demo.toc"), "Root.xml\nAlias.xml\n");
    await fs.writeFile(path.join(root, "Root.xml"),
        "<Ui" + namespace + "><Include file=\"Alias.xml\"/><Script file=\"Missing.lua\"/></Ui>");
    await fs.link(path.join(root, "Root.xml"), path.join(root, "Alias.xml"));

    const result = await inspectAddonSources(root, "Demo.toc", sdk, {}, { repeatIncludes: false });
    assert.deepEqual(result.files.map(row => [row.target.value, row.status]), [
        ["Root.xml", "found"], ["Alias.xml", "cycle"], ["Missing.lua", "missing"], ["Alias.xml", "found"],
    ]);
});

test("honors cancellation before file traversal", async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(inspectAddonSources("unused", "Unused.toc", sdk, {}, { signal: controller.signal }),
        { name: "AbortError", message: "XML reference check cancelled." });
});

test("honors cancellation during file traversal", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-abort-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, "Demo.toc"), "Root.xml\n");
    const controller = new AbortController();
    const cancellingSdk = { ...sdk, parseToc(...args) {
        const parsed = sdk.parseToc(...args);
        controller.abort();
        return parsed;
    } };
    await assert.rejects(inspectAddonSources(root, "Demo.toc", cancellingSdk, {}, { signal: controller.signal }),
        { name: "AbortError", message: "XML reference check cancelled." });
});

test("reports invalid XML text as unreadable", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-invalid-xml-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, "Demo.toc"), "Root.xml\n");
    await fs.writeFile(path.join(root, "Root.xml"), Buffer.from([0xff]));
    const result = await inspectAddonSources(root, "Demo.toc", sdk);
    assert.equal(result.files[0].status, "incomplete");
    assert.match(result.notes[0], /^Root\.xml: unable to read XML/);
});

test("keeps denied references unverifiable and skips unknown client conditions", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-reference-access-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, "Demo.toc"), [
        "Denied.lua",
        "Missing.lua",
        "[AllowLoadGameType unknown-future] Unknown.lua",
    ].join("\n"));

    const originalLstat = fs.lstat;
    const deniedLookups = [];
    const unknownConditionLookups = [];
    fs.lstat = async (target, ...args) => {
        const basename = path.basename(target).toLowerCase();
        if (basename === "denied.lua") {
            deniedLookups.push(target);
            const error = new Error("synthetic access denial");
            error.code = "EACCES";
            throw error;
        }
        if (basename === "unknown.lua") unknownConditionLookups.push(target);
        return originalLstat.call(fs, target, ...args);
    };
    try {
        const inspected = await inspectAddonSources(root, "Demo.toc", sdk, { client: "classic-era" });
        assert.deepEqual(inspected.files.map(({ target, status }) => [target.value, status]), [
            ["Denied.lua", "unverifiable"],
            ["Missing.lua", "missing"],
        ]);
        assert.equal(deniedLookups.length, 1);
        assert.equal(unknownConditionLookups.length, 0);

        const problems = await findFileReferenceProblems(root, "Demo.toc", sdk, undefined,
            { client: "classic-era" });
        assert.deepEqual(problems.missingByFile.map(({ missing }) => missing.map(({ target }) => target.value)), [
            ["Missing.lua"],
        ]);
        assert.equal(deniedLookups.length, 2);
        assert.equal(unknownConditionLookups.length, 0);
    } finally {
        fs.lstat = originalLstat;
    }
});

test("bounds automatic diagnostic traversal", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-diagnostic-limit-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const entries = Array.from({ length: 10001 }, (_, index) => "Missing" + index + ".lua");
    await fs.writeFile(path.join(root, "Demo.toc"), entries.join("\n"));

    // The SDK output limit would stop first. This test is about the file reference limit.
    const result = await inspectAddonSources(root, "Demo.toc", sdk, {},
        { repeatIncludes: false, limits: { maxParserItems: 30000 } });
    assert.equal(result.files.length, 10000);
    assert.equal(result.truncated, true);
    assert.deepEqual(result.notes, ["Reference check stopped after 10000 file references."]);
});

test("normalizes prefixed XML paths while preserving unprefixed whitespace", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-prefix-xml-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, "Demo.toc"), [
        "  [AllowLoadGameType vanilla] Root [Classic].xml",
        "[AllowLoadGameType vanilla] Root.xml",
        " Root.xml [AllowLoadGameType vanilla]",
        " Root.xml",
    ].join("\r\n"));
    await fs.writeFile(path.join(root, "Root.xml"),
        '<Ui xmlns="http://www.blizzard.com/wow/ui/"><Script file="Missing.lua"/></Ui>');
    const era = await inspectAddonSources(root, "Demo.toc", sdk, { client: "classic-era" });
    assert.deepEqual(era.files.map(row => [row.target.value, row.status]), [
        ["Root.xml", "found"], ["Missing.lua", "missing"],
        [" Root.xml", "unverifiable"], [" Root.xml", "unverifiable"],
    ]);
    assert.equal(era.skippedTocEntries, 1);
});

test("returns the TOC parser error range and suppresses derived file warnings until the TOC is fixed", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-parse-error-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const name = "Fixture.toc";
    const manifest = path.join(root, name);
    const invalid = "## Title [Unrecognized]: Test";
    const lines = ["## Interface: 11509", invalid, "[AllowLoadGameType vanilla] Missing.lua"];
    const check = () => findFileReferenceProblems(root, name, sdk, undefined, { client: "classic-era" });
    await fs.writeFile(manifest, lines.join("\r\n"));
    const { missingByFile, parserErrors: [issue, ...others] } = await check();
    assert.deepEqual(missingByFile, []);
    assert.deepEqual(others, []);
    assert.equal(issue.code, "TOC0001");
    assert.equal(issue.severity, "error");
    assert.equal(issue.source.file, manifest);
    assert.deepEqual(issue.source.range, {
        start: { line: 1, column: invalid.indexOf("[") },
        end: { line: 1, column: invalid.indexOf("]") + 1 },
    });
    lines[1] = "## Title: Test";
    await fs.writeFile(manifest, lines.join("\r\n"));
    const repaired = await check();
    assert.deepEqual(repaired.parserErrors, []);
    assert.equal(repaired.missingByFile[0].missing[0].target.value, "Missing.lua");
});

test("bounds automatic reference diagnostics without hiding earlier missing files", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-reference-limits-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const namespace = ' xmlns="http://www.blizzard.com/wow/ui/"';
    await fs.writeFile(path.join(root, "Demo.toc"), "Root.xml\n");
    await fs.writeFile(path.join(root, "Root.xml"), [
        "<Ui" + namespace + ">",
        '  <Script file="First.lua"/>',
        '  <Script file="Second.lua"/>',
        '  <Script file="Third.lua"/>',
        "</Ui>",
    ].join("\n"));

    const parsedReferences = await findFileReferenceProblems(root, "Demo.toc", sdk, undefined, {},
        { limits: { maxReferences: 2 } });
    assert.deepEqual(parsedReferences.missingByFile, []);
    assert.equal(parsedReferences.truncationMessage,
        "Reference check stopped before retaining more than 2 parsed XML references.");

    const referenceNotes = [];
    const references = await findFileReferenceProblems(root, "Demo.toc", sdk,
        note => referenceNotes.push(note), {}, { limits: { maxReferences: 3, maxDiagnostics: 10 } });
    assert.deepEqual(references.missingByFile[0].missing.map(item => item.target.value),
        ["First.lua", "Second.lua"]);
    assert.equal(references.truncated, true);
    assert.equal(references.truncationMessage, "Reference check stopped after 3 file references.");
    assert.deepEqual(referenceNotes, [references.truncationMessage]);

    const diagnosticNotes = [];
    const diagnostics = await findFileReferenceProblems(root, "Demo.toc", sdk,
        note => diagnosticNotes.push(note), {}, { limits: { maxDiagnostics: 3 } });
    assert.deepEqual(diagnostics.missingByFile[0].missing.map(item => item.target.value),
        ["First.lua", "Second.lua"]);
    assert.equal(diagnostics.truncationMessage, "Reference diagnostics stopped at the 3 diagnostic limit.");
    assert.deepEqual(diagnosticNotes, [diagnostics.truncationMessage]);
});

test("bounds XML files, depth, bytes, and cancelled scans", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-xml-limits-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const namespace = ' xmlns="http://www.blizzard.com/wow/ui/"';
    const xml = entries => "<Ui" + namespace + ">\n" + entries.join("\n") + "\n</Ui>\n";
    const manifestText = "Root.xml\n";
    await fs.writeFile(path.join(root, "Demo.toc"), manifestText);
    await fs.writeFile(path.join(root, "Root.xml"), xml(['  <Include file="Child.xml"/>']));
    await fs.writeFile(path.join(root, "Child.xml"), xml(['  <Include file="Grandchild.xml"/>']));
    await fs.writeFile(path.join(root, "Grandchild.xml"), xml([]));

    const fileLimited = await inspectAddonSources(root, "Demo.toc", sdk, {},
        { limits: { maxXmlFiles: 1 } });
    assert.deepEqual(fileLimited.files.map(item => item.target.value), ["Root.xml"]);
    assert.equal(fileLimited.truncationMessage, "Reference check stopped after 1 unique XML files.");

    const depthLimited = await inspectAddonSources(root, "Demo.toc", sdk, {},
        { limits: { maxDepth: 0 } });
    assert.deepEqual(depthLimited.files.map(item => item.target.value), ["Root.xml"]);
    assert.equal(depthLimited.truncationMessage, "Reference check stopped at the maximum XML depth of 0.");

    const rootBytes = Buffer.byteLength(await fs.readFile(path.join(root, "Root.xml")));
    const perFileLimited = await inspectAddonSources(root, "Demo.toc", sdk, {},
        { limits: { maxFileBytes: rootBytes - 1 } });
    assert.match(perFileLimited.truncationMessage, /byte per-file limit/);

    const totalLimited = await inspectAddonSources(root, "Demo.toc", sdk, {},
        { limits: { maxTotalBytes: Buffer.byteLength(manifestText) + rootBytes - 1 } });
    assert.match(totalLimited.truncationMessage, /byte total-file limit/);

    const cancelled = await findFileReferenceProblems(root, "Demo.toc", sdk, undefined, {},
        { isCancelled: () => true });
    assert.deepEqual(cancelled, { missingByFile: [], wrongCaseByFile: [], parserErrors: [], cancelled: true });
});

test("bounds elapsed time and SDK output", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-output-limits-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const namespace = ' xmlns="http://www.blizzard.com/wow/ui/"';
    await fs.writeFile(path.join(root, "Demo.toc"), "## SavedVariables: DemoDB\nRoot.xml\nCore.lua\n");
    await fs.writeFile(path.join(root, "Root.xml"), "<Ui" + namespace +
        ">\n" + ["A", "B", "C", "D", "E"].map(name => '  <Script file="' + name + '.lua"/>\n').join("") + "</Ui>\n");

    const timed = await inspectAddonSources(root, "Demo.toc", sdk, {}, { limits: { maxElapsedMs: 0 } });
    assert.deepEqual(timed.files, []);
    assert.equal(timed.truncationMessage, "Reference check stopped after the 0 ms time limit.");

    // The TOC yields two file entries and one SavedVariables declaration. Before parsing it counts as seven,
    // because a SavedVariables item can also give two warnings and a file line a whitespace warning.
    const tocBound = await inspectAddonSources(root, "Demo.toc", sdk, {}, { limits: { maxParserItems: 2 } });
    assert.deepEqual(tocBound.files, []);
    assert.equal(tocBound.truncationMessage, "Reference check stopped because parser output exceeded 2 items.");

    const xmlBound = await inspectAddonSources(root, "Demo.toc", sdk, {}, { limits: { maxParserItems: 7 } });
    assert.deepEqual(xmlBound.files.map(item => [item.target.value, item.status]), [["Root.xml", "found"]]);
    assert.equal(xmlBound.truncationMessage, "Reference check stopped because parser output exceeded 7 items.");

    const notes = [];
    const problems = await findFileReferenceProblems(root, "Demo.toc", sdk, note => notes.push(note), {},
        { limits: { maxParserItems: 2 } });
    assert.equal(problems.truncationMessage, "Reference check stopped because parser output exceeded 2 items.");
    assert.deepEqual(notes, [problems.truncationMessage]);
});

test("default limits are four times the largest measured add-on", () => {
    // Largest values measured across 263 TOC files of real Classic Era add-ons.
    const measured = { maxFileBytes: 13148506, maxTotalBytes: 13148506, maxXmlFiles: 100, maxReferences: 501,
        maxDepth: 4, maxParserItems: 517, maxElapsedMs: 835, maxTocLines: 94230,
        // Measured across 526 TOC and client checks: at most 723 folder names read in one check.
        maxListedNames: 723 };
    for (const [name, value] of Object.entries(measured)) {
        assert.ok(defaultSecurityLimits[name] >= 4 * value, name + " is below four times " + value);
    }
    assert.ok(Object.isFrozen(defaultSecurityLimits));
});

test("bounds TOC lines and file entries before the SDK parses them", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-shape-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    // An indented # line is a file name to the SDK, so it counts like one: an entry and a possible warning.
    // Blank lines count nothing.
    await fs.writeFile(path.join(root, "Demo.toc"), "## Title: Demo\r\n# Comment\r\n  \r\nA.lua\r\n  # Indented.lua\n");
    let parsed = 0;
    const counting = { ...sdk, parseToc: (...args) => (++parsed, sdk.parseToc(...args)) };

    const lineBound = await inspectAddonSources(root, "Demo.toc", counting, {}, { limits: { maxTocLines: 5 } });
    assert.deepEqual(lineBound.files, []);
    assert.equal(lineBound.truncationMessage, "Reference check stopped because Demo.toc has more than 5 lines.");

    const entryBound = await inspectAddonSources(root, "Demo.toc", counting, {}, { limits: { maxParserItems: 1 } });
    assert.deepEqual(entryBound.files, []);
    assert.equal(entryBound.truncationMessage, "Reference check stopped because parser output exceeded 1 items.");
    assert.equal(parsed, 0);

    const exact = await inspectAddonSources(root, "Demo.toc", counting, {}, { limits: { maxTocLines: 6, maxParserItems: 4 } });
    assert.equal(exact.truncationMessage, undefined);
    assert.equal(parsed, 1);
    const twoEntries = await inspectAddonSources(root, "Demo.toc", counting, {}, { limits: { maxParserItems: 1 } });
    assert.equal(twoEntries.truncationMessage, "Reference check stopped because parser output exceeded 1 items.");
    assert.equal(parsed, 1);
});

test("checks a TOC larger than the earlier 8 MiB per-file limit", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-large-toc-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const filler = "# " + "x".repeat(1021) + "\n";
    const text = filler.repeat(9 * 1024) + "Missing.lua\n";
    assert.ok(Buffer.byteLength(text) > 9 * 1024 * 1024);
    await fs.writeFile(path.join(root, "Demo.toc"), text);
    const result = await inspectAddonSources(root, "Demo.toc", sdk);
    assert.equal(result.truncated, undefined);
    assert.deepEqual(result.files.map(item => [item.target.value, item.status]), [["Missing.lua", "missing"]]);
});

test("a TOC the check stops before parsing is reported incomplete, not empty", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-unread-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, "Demo.toc"), "## SavedVariables: DemoDB\nDemo.lua\n");
    await fs.writeFile(path.join(root, "Demo.lua"), "");
    // Reading, the time limit, the line limit before parsing, and the parser-output limit after it.
    for (const limits of [{ maxFileBytes: 10 }, { maxElapsedMs: 0 }, { maxTocLines: 1 }, { maxParserItems: 1 }]) {
        const result = await inspectAddonSources(root, "Demo.toc", sdk, {}, { limits });
        assert.equal(result.truncated, true, JSON.stringify(limits));
        assert.equal(result.manifestStatus, "incomplete", JSON.stringify(limits));
    }
    const full = await inspectAddonSources(root, "Demo.toc", sdk, {});
    assert.equal(full.manifestStatus, "found");
    assert.equal(full.savedVariables.length, 1);
});

test("the pre-parse estimate is never below what the SDK's TOC parser produces", () => {
    const produced = text => {
        const parsed = sdk.parseToc(text, path.join(os.tmpdir(), "Demo.toc"));
        return parsed.diagnostics.length + parsed.metadata.fileEntries.length + parsed.metadata.savedVariableDeclarations.length;
    };
    const lines = ["## Dependencies: ,,,", "##Title", "## X-Foo", "## : x", "## SavedVariables: a,b,c,1bad",
        "## SavedVariables: a,a,,1", "## SavedVariablesPerCharacter: end,,x", "## OptionalDeps: ,", "## Interface: ,,",
        "## X-Embeds: ,", "## DepA: ,", "## Title [bad]: x", "## Title [AllowLoadGameType classic]: x",
        "## SavedVariables: " + "a,".repeat(2000), "x".repeat(3000), " Lead.lua", "File.lua", "\uFEFFFile.lua",
        "[AllowLoadGameType vanilla] Root.xml", "[AllowLoad]File.lua",
        "## Notes: a,b,c", "## Title: a", "#@retail@", "# comment", "", "##", "####  "];
    for (const line of lines) {
        const text = (line + "\n").repeat(3);
        assert.ok(estimateTocItems(text) >= produced(text), JSON.stringify(line.slice(0, 40)));
    }
    // Ordinary directives and comments are free, so a long TOC of metadata is not cut off.
    assert.equal(estimateTocItems("## Title: Demo\n## Notes: a, b\n# comment\n".repeat(50000)), 0);
});

test("directives that each produce diagnostics stop the check before the SDK parses them", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-directives-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    // 3,000 lines with four empty dependency items each would give 12,000 diagnostics.
    await fs.writeFile(path.join(root, "Demo.toc"), "## Dependencies: ,,,\n".repeat(3000));
    let parsed = 0;
    const counting = { ...sdk, parseToc: (...args) => (parsed++, sdk.parseToc(...args)) };
    const result = await inspectAddonSources(root, "Demo.toc", counting, {});
    assert.equal(parsed, 0);
    assert.equal(result.manifestStatus, "incomplete");
    assert.match(result.truncationMessage, /parser output exceeded 10000 items/);
});

test("reports references whose upper/lower case differs from the file or folder on disk", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-case-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const namespace = ' xmlns="http://www.blizzard.com/wow/ui/"';
    const xml = entries => "<Ui" + namespace + ">\n" + entries.join("\n") + "\n</Ui>\n";
    await fs.mkdir(path.join(root, "Modules"));
    await fs.writeFile(path.join(root, "Demo.toc"), ["Core.lua", "core.lua", "Modules\\Load.xml", "modules/Load.xml", ""].join("\n"));
    await fs.writeFile(path.join(root, "Core.lua"), "return\n");
    await fs.writeFile(path.join(root, "Modules", "Load.xml"), xml([
        '  <Include file="Child.XML"/>', '  <Script file="Module.lua"/>', '  <Script file="module.LUA"/>',
    ]));
    await fs.writeFile(path.join(root, "Modules", "Child.xml"), xml(['  <Script file="Module.lua"/>']));
    await fs.writeFile(path.join(root, "Modules", "Module.lua"), "return\n");

    const result = await inspectAddonSources(root, "Demo.toc", sdk, {}, { repeatIncludes: false });
    assert.equal(result.manifestStatus, "found");
    assert.deepEqual(result.files.map(row => [row.target.value, row.status, row.depth, row.actual]), [
        ["Core.lua", "found", 0, undefined],
        ["core.lua", "wrong-case", 0, "Core.lua"],
        ["Modules\\Load.xml", "found", 0, undefined],
        // The wrong-case Include still loads on Windows, so its references are checked too.
        ["Child.XML", "wrong-case", 1, "Child.xml"],
        ["Module.lua", "found", 2, undefined],
        ["Module.lua", "found", 1, undefined],
        ["module.LUA", "wrong-case", 1, "Module.lua"],
        ["modules/Load.xml", "wrong-case", 0, "Modules/Load.xml"],
    ]);

    const problems = await findFileReferenceProblems(root, "Demo.toc", sdk);
    assert.deepEqual(problems.missingByFile, []);
    assert.deepEqual(problems.wrongCaseByFile.map(({ file, wrongCase }) => [path.relative(root, file),
        wrongCase.map(({ kind, target, actual }) => [kind, target.value, actual])]), [
        ["Demo.toc", [["toc-lua", "core.lua", "Core.lua"], ["toc", "modules/Load.xml", "Modules/Load.xml"]]],
        [path.join("Modules", "Load.xml"), [["include", "Child.XML", "Child.xml"], ["script", "module.LUA", "Module.lua"]]],
    ]);
});

test("a wrong-case reference with several matching names on a case-sensitive disk is unverifiable", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-case-ambiguous-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, "Demo.toc"), "File.lua\nfile.lua\nFILE.lua\n");
    await fs.writeFile(path.join(root, "File.lua"), "return\n");
    let caseSensitive = true;
    try {
        await fs.writeFile(path.join(root, "file.lua"), "return\n", { flag: "wx" });
    } catch (error) {
        if (error.code !== "EEXIST") throw error;
        caseSensitive = false;
    }
    const result = await inspectAddonSources(root, "Demo.toc", sdk);
    const rows = result.files.map(row => [row.target.value, row.status]);
    if (caseSensitive) {
        assert.deepEqual(rows, [["File.lua", "found"], ["file.lua", "found"], ["FILE.lua", "unverifiable"]]);
    } else {
        assert.deepEqual(rows, [["File.lua", "found"], ["file.lua", "wrong-case"], ["FILE.lua", "wrong-case"]]);
    }
});

test("the manifest is looked up as the file system does, so it is parsed under an existing name", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-case-manifest-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, "Demo.toc"), "Core.lua\n");
    await fs.writeFile(path.join(root, "Core.lua"), "return\n");
    const caseSensitive = await fs.access(path.join(root, "demo.toc")).then(() => false, () => true);
    const result = await inspectAddonSources(root, "demo.toc", sdk);
    if (caseSensitive) {
        // Diagnostics and links would otherwise point at a TOC name that does not exist.
        assert.equal(result.manifestStatus, "missing");
        assert.deepEqual(result.files, []);
    } else {
        assert.equal(result.manifestStatus, "found");
        assert.deepEqual(result.files.map(row => row.status), ["found"]);
    }
});

test("keeps the case warning of an XML file that is also a cycle or incomplete", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-case-xml-status-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const namespace = ' xmlns="http://www.blizzard.com/wow/ui/"';
    await fs.writeFile(path.join(root, "Demo.toc"), "Root.xml\nbroken.XML\n");
    await fs.writeFile(path.join(root, "Root.xml"), "<Ui" + namespace + '>\n  <Include file="root.XML"/>\n</Ui>\n');
    await fs.writeFile(path.join(root, "Broken.xml"), "<Ui" + namespace + ">\n  <Include\n");
    const result = await inspectAddonSources(root, "Demo.toc", sdk, {}, { repeatIncludes: false });
    const rows = result.files.map(row => [row.target.value, row.status, row.actual]);
    // root.XML resolves to Root.xml itself on every disk, so it is a cycle as well as a wrong-case reference.
    assert.deepEqual(rows, [
        ["Root.xml", "found", undefined],
        ["root.XML", "cycle", "Root.xml"],
        ["broken.XML", "incomplete", "Broken.xml"],
    ]);
    const problems = await findFileReferenceProblems(root, "Demo.toc", sdk);
    assert.deepEqual(problems.wrongCaseByFile.flatMap(({ wrongCase }) => wrongCase.map(({ target, actual }) => [target.value, actual])),
        [["root.XML", "Root.xml"], ["broken.XML", "Broken.xml"]]);
});

test("stops comparing upper/lower case after the folder-name budget and says so", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-case-budget-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, "Big"));
    for (let index = 0; index < 20; index++) await fs.writeFile(path.join(root, "Big", "File" + index + ".lua"), "return\n");
    await fs.writeFile(path.join(root, "Demo.toc"), "core.lua\nBig\\file3.lua\n");
    await fs.writeFile(path.join(root, "Core.lua"), "return\n");
    const caseSensitive = await fs.access(path.join(root, "core.lua")).then(() => false, () => true);
    const result = await inspectAddonSources(root, "Demo.toc", sdk, {}, { limits: { maxListedNames: 10 } });
    // The root folder fits in the budget; the 20 names of Big do not.
    assert.deepEqual(result.files.map(row => [row.target.value, row.status]),
        [["core.lua", "wrong-case"], ["Big\\file3.lua", caseSensitive ? "missing" : "found"]]);
    assert.deepEqual(result.notes, ["Upper/lower case is not compared in folders read after 10 names."]);

    // The root folder's three names use the whole budget, so Big is not read and the note still appears.
    const exact = await inspectAddonSources(root, "Demo.toc", sdk, {}, { limits: { maxListedNames: 3 } });
    assert.deepEqual(exact.files.map(row => [row.target.value, row.status]),
        [["core.lua", "wrong-case"], ["Big\\file3.lua", caseSensitive ? "missing" : "found"]]);
    assert.deepEqual(exact.notes, ["Upper/lower case is not compared in folders read after 3 names."]);
});

test("says so when a folder cannot be listed, but not when it does not exist", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wow-toc-case-unlisted-"));
    t.after(async () => {
        await fs.chmod(path.join(root, "Locked"), 0o755).catch(() => {});
        await fs.rm(root, { recursive: true, force: true });
    });
    await fs.mkdir(path.join(root, "Locked"));
    await fs.writeFile(path.join(root, "Locked", "File.lua"), "return\n");
    await fs.writeFile(path.join(root, "Demo.toc"), "Gone\\File.lua\nLocked\\File.lua\n");
    const missingOnly = await inspectAddonSources(root, "Demo.toc", sdk, {}, { limits: { maxListedNames: 100 } });
    assert.deepEqual(missingOnly.files.map(row => row.status), ["missing", "found"]);
    assert.deepEqual(missingOnly.notes, []);

    // A folder that may be entered but not read. Windows has no mode bit for that, and root reads it anyway.
    if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("needs a POSIX folder without read permission");
    await fs.chmod(path.join(root, "Locked"), 0o311);
    const locked = await inspectAddonSources(root, "Demo.toc", sdk);
    assert.deepEqual(locked.files.map(row => row.status), ["missing", "found"]);
    assert.deepEqual(locked.notes, ["Upper/lower case is not compared in folders that cannot be listed."]);
});
