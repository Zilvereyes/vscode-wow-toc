const fs = require("node:fs/promises");
const path = require("node:path");
const { selectTocFileEntries } = require("./toc-client.cjs");

const namespaceUri = "http://www.blizzard.com/wow/ui/";
const element = localName => ({ namespaceUri, localName });
const policy = {
    roots: [element("Ui")],
    frameElements: [],
    includeElements: [element("Include")],
    scriptElements: [element("Script")],
    handlerContainers: [],
    handlerElements: [],
};
// XML elements whose name attribute gives a global name. The frame types are the FrameType list of the
// pinned WoW API annotations (MIT). The rest are named regions, fonts, and the textures and text that
// buttons, sliders, status bars, cooldowns and colour pickers create from their own child elements.
const frameElementNames = Object.freeze([
    "Frame", "ArchaeologyDigSiteFrame", "Browser", "Button", "CheckButton", "Checkout", "CinematicModel", "ColorSelect",
    "Cooldown", "DressUpModel", "EditBox", "EventFrame", "FogOfWarFrame", "GameTooltip", "ItemButton", "MessageFrame",
    "Minimap", "Model", "ModelScene", "MovieFrame", "OffScreenFrame", "PlayerModel", "QuestPOIFrame", "ScenarioPOIFrame",
    "ScrollFrame", "ScrollingMessageFrame", "SimpleHTML", "Slider", "StatusBar", "TabardModel", "UnitPositionFrame",
    "ContainedAlertFrame", "DropdownButton", "DropDownToggleButton",
    "FontString", "Texture", "MaskTexture", "Line", "Font", "FontFamily",
    "NormalTexture", "PushedTexture", "DisabledTexture", "HighlightTexture", "CheckedTexture", "DisabledCheckedTexture",
    "ButtonText", "ThumbTexture", "BarTexture", "SwipeTexture", "EdgeTexture", "BlingTexture",
    "ColorWheelTexture", "ColorWheelThumbTexture", "ColorValueTexture", "ColorValueThumbTexture",
    "ColorAlphaTexture", "ColorAlphaThumbTexture",
]);
const framePolicy = { ...policy, frameElements: frameElementNames.map(element) };
// Fonts are global objects also when they are virtual, which the SDK treats as a template without a name.
const fontPolicy = { ...policy, frameElements: [element("Font"), element("FontFamily")] };
const decoder = new TextDecoder("utf-8", { fatal: true });
// This file is shared with wow-addon-dev. Each limit is at least four times the largest value measured
// on real add-ons; the largest single file was a 13 MB TOC.
const defaultSecurityLimits = Object.freeze({
    maxReferences: 10000,
    maxXmlFiles: 1000,
    maxDepth: 100,
    maxFileBytes: 64 * 1024 * 1024,
    maxTotalBytes: 128 * 1024 * 1024,
    maxDiagnostics: 1000,
    // TOC file entries, SavedVariables declarations and diagnostics, plus parsed XML references.
    maxParserItems: 10000,
    maxElapsedMs: 10000,
    // The SDK's TOC parser has no limits of its own, and its memory grows with the number of lines.
    maxTocLines: 400000,
    // Folder names read to compare upper/lower case. Past this, the check goes on without comparing case.
    maxListedNames: 4000,
});

function securityLimits(overrides = {}) {
    return { ...defaultSecurityLimits, ...overrides };
}

function truncate(result, message) {
    if (result.truncated) return;
    result.truncated = true;
    result.truncationMessage = message;
    result.notes.push(message);
}

// Counts lines without building anything per line, so the line limit applies before the text is split.
function countLines(text) {
    let lines = 1;
    for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);
        if (code === 10 || code === 13) {
            if (code === 13 && text.charCodeAt(index + 1) === 10) index++;
            ++lines;
        }
    }
    return lines;
}

const tocDirective = /^##\s*([Xx]-[A-Za-z0-9_][A-Za-z0-9_.-]*|[A-Za-z_][A-Za-z0-9_-]*)(\s*(?:\[[^\]]+\]\s*)*):(.*)$/;
const tocListFields = new Set(["interface", "optionaldeps", "dependencies", "requireddeps", "x-embeds"]);

function countCommas(text) {
    let count = 0;
    for (let index = text.indexOf(","); index !== -1; index = text.indexOf(",", index + 1)) count++;
    return count;
}

// An upper bound on the SDK's diagnostics, file entries and SavedVariables declarations for a TOC, so the
// parser-output limit applies before parseToc builds them. It follows the SDK's TOC parser line by line:
// the client reads 1024 characters of a line, a line over that gets a warning, a ## line without a valid
// directive or with an unknown annotation gets an error, list fields get a warning per empty item, each
// SavedVariables item can give a declaration and two warnings, and a file line gives an entry and maybe
// a leading-whitespace warning, which also follows an inline condition at its start. Comments and other
// directives give nothing.
function estimateTocItems(text) {
    let items = 0;
    let first = true;
    for (const original of text.split(/\r\n|\n|\r/)) {
        if (original.length > 1024) items++;
        // Like the SDK, only the first line drops a byte-order mark; on later lines it is leading whitespace.
        const line = first ? original.slice(0, 1024).replace(/^\uFEFF/, "") : original.slice(0, 1024);
        first = false;
        if (!line.trim() || /^#{2,}\s*$/.test(line)) continue;
        if (line.startsWith("##")) {
            const match = tocDirective.exec(line);
            if (!match) {
                items++;
                continue;
            }
            if (match[2].includes("[")) items++;
            const key = match[1].toLowerCase();
            const cells = countCommas(match[3]) + 1;
            if (key === "savedvariables" || key === "savedvariablespercharacter") items += 3 * cells;
            else if (tocListFields.has(key) || key.startsWith("dep")) items += cells;
            continue;
        }
        if (line.startsWith("#")) continue;
        items += 2;
    }
    return items;
}

function relativeParts(value) {
    if (!value || value !== value.trim() || /[\u0000-\u001f<>:"|?*\[\]]/.test(value)) return undefined;
    const parts = value.split(/[\\/]/);
    if (parts.some(part => !part || part === ".." || /[ .]$/.test(part) && part !== ".")) return undefined;
    return parts.filter(part => part !== ".");
}

function checkCancellation(signal) {
    if (!signal?.aborted) return;
    const error = new Error("XML reference check cancelled.");
    error.name = "AbortError";
    throw error;
}

// Only A-Z are folded, as in the SDK's file-references package. Other names fall back to the file system's own lookup.
const foldCase = name => name.replace(/[A-Z]/g, letter => letter.toLowerCase());

// Reads one folder within the check's budget of names. Undefined leaves the file system's own lookup to decide.
async function readNames(directory, listings) {
    if (listings.remaining <= 0) {
        listings.exhausted();
        return undefined;
    }
    const exact = new Set();
    const folded = new Map();
    try {
        // The iterator closes the folder when the loop ends early.
        for await (const entry of await fs.opendir(directory, { bufferSize: 1024 })) {
            if (--listings.remaining < 0) {
                listings.exhausted();
                return undefined;
            }
            exact.add(entry.name);
            const key = foldCase(entry.name);
            const matches = folded.get(key);
            if (matches) matches.push(entry.name);
            else folded.set(key, [entry.name]);
        }
    } catch (error) {
        // A folder that does not exist is reported as missing. Any other failure skips the case check, so say so.
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") listings.unlisted();
        return undefined;
    }
    return { exact, folded };
}

// Lists each folder once per check.
async function listNames(directory, listings, signal) {
    let listing = listings.folders.get(directory);
    if (!listing) {
        listing = readNames(directory, listings);
        listings.folders.set(directory, listing);
    }
    const result = await listing;
    checkCancellation(signal);
    return result;
}

// Returns the name as written on disk, or a status when several names differ only in upper/lower case.
async function nameOnDisk(directory, part, listings, signal) {
    const listing = await listNames(directory, listings, signal);
    if (!listing || listing.exact.has(part)) return { name: part };
    const matches = listing.folded.get(foldCase(part)) ?? [];
    if (matches.length > 1) return { status: "unverifiable" };
    return { name: matches[0] ?? part };
}

// Without listings, names are looked up as the file system does and upper/lower case is not compared.
async function lookup(root, value, relativeDirectory = ".", signal, listings) {
    checkCancellation(signal);
    const parts = relativeParts(value);
    // A path that leaves the add-on folder or that no file can have is not looked up.
    if (!parts?.length) return { status: "unverifiable", unchecked: true };
    // References are relative to the XML file. Recheck the entire path from the add-on root.
    const directoryParts = relativeDirectory.split(path.sep).filter(part => part !== ".");
    const segments = [...directoryParts, ...parts];
    const actualParts = [];
    let current = root;
    // The physical folder decides how the file's own relative references resolve.
    let folder = "root";
    for (const [index, part] of segments.entries()) {
        checkCancellation(signal);
        const onDisk = listings ? await nameOnDisk(current, part, listings, signal) : { name: part };
        if (onDisk.status) return { status: onDisk.status };
        if (index >= directoryParts.length) actualParts.push(onDisk.name);
        current = path.join(current, onDisk.name);
        let item;
        try {
            item = await fs.lstat(current, { bigint: true });
        } catch (error) {
            return { status: error.code === "ENOENT" ? "missing" : "unverifiable" };
        }
        checkCancellation(signal);
        // A link can change path resolution or leave the selected add-on.
        if (item.isSymbolicLink()) return { status: "unverifiable" };
        if (index === segments.length - 1) {
            if (!item.isFile()) return { status: "unverifiable" };
            // Device and inode collapse path aliases to one physical-file identity on every platform.
            const found = { status: "found", file: current, identity: item.dev.toString() + ":" + item.ino.toString(), folder };
            if (actualParts.some((name, position) => name !== parts[position])) found.actual = actualParts;
            return found;
        }
        if (!item.isDirectory()) return { status: "unverifiable" };
        folder = item.dev.toString() + ":" + item.ino.toString();
    }
}

// Writes the names on disk into the reference, keeping its separators and "." folders.
function spellAsOnDisk(value, actualParts) {
    let next = 0;
    return value.split(/([\\/])/).map(token => token === "\\" || token === "/" || token === "." ? token : actualParts[next++]).join("");
}

async function inspectAddonSources(directory, manifestName, sdk, settings = {}, options = {}) {
    // collectFrames: also return the global names that XML frames declare, in load order.
    const { repeatIncludes = true, collectFrames = false, signal, isCancelled = () => false } = options;
    const limits = securityLimits(options.limits);
    checkCancellation(signal);
    if (isCancelled()) return { manifestStatus: "cancelled", notes: [], parserErrors: [], savedVariables: [], files: [], skippedTocEntries: 0, cancelled: true };
    const root = await fs.realpath(directory);
    checkCancellation(signal);
    // The TOC is parsed and watched under the name it was given, so that name must exist as written.
    const manifest = await lookup(root, manifestName, ".", signal);
    const result = { manifestStatus: manifest.status, notes: [], parserErrors: [], savedVariables: [], files: [], skippedTocEntries: 0 };
    const notedOnce = message => function () {
        if (this.noted.has(message)) return;
        this.noted.add(message);
        result.notes.push(message);
    };
    const listings = { folders: new Map(), remaining: limits.maxListedNames, noted: new Set(),
        exhausted: notedOnce("Upper/lower case is not compared in folders read after " + limits.maxListedNames + " names."),
        unlisted: notedOnce("Upper/lower case is not compared in folders that cannot be listed.") };
    if (manifest.status === "cancelled") {
        result.cancelled = true;
        return result;
    }
    if (manifest.status !== "found") return result;

    const started = Date.now();
    let totalBytes = 0;
    let parserItems = 0;

    function continueScan() {
        checkCancellation(signal);
        if (!result.cancelled && isCancelled()) result.cancelled = true;
        if (!result.cancelled && Date.now() - started >= limits.maxElapsedMs) {
            truncate(result, "Reference check stopped after the " + limits.maxElapsedMs + " ms time limit.");
        }
        return !result.cancelled && !result.truncated;
    }

    function countParserItems(count) {
        if (count > limits.maxParserItems - parserItems) {
            truncate(result, "Reference check stopped because parser output exceeded " +
                limits.maxParserItems + " items.");
            return false;
        }
        parserItems += count;
        return true;
    }

    async function readText(physicalFile, displayFile) {
        if (!continueScan()) return undefined;
        const name = path.relative(directory, displayFile) || path.basename(displayFile);
        const remaining = limits.maxTotalBytes - totalBytes;
        if (remaining <= 0) {
            truncate(result, "Reference check stopped after reading " + limits.maxTotalBytes + " bytes in total.");
            return undefined;
        }

        const handle = await fs.open(physicalFile, "r");
        try {
            const stat = await handle.stat();
            if (stat.size > limits.maxFileBytes) {
                truncate(result, "Reference check stopped because " + name + " exceeds the " +
                    limits.maxFileBytes + " byte per-file limit.");
                return undefined;
            }
            if (stat.size > remaining) {
                truncate(result, "Reference check stopped before exceeding the " +
                    limits.maxTotalBytes + " byte total-file limit.");
                return undefined;
            }

            const allowed = Math.min(limits.maxFileBytes, remaining);
            const buffer = Buffer.alloc(Math.min(64 * 1024, allowed + 1));
            const chunks = [];
            let length = 0;
            while (continueScan()) {
                const { bytesRead } = await handle.read(buffer, 0,
                    Math.min(buffer.length, allowed - length + 1), null);
                if (!bytesRead) break;
                if (length + bytesRead > allowed) {
                    const message = allowed === limits.maxFileBytes
                        ? "Reference check stopped because " + name + " exceeds the " +
                            limits.maxFileBytes + " byte per-file limit."
                        : "Reference check stopped before exceeding the " +
                            limits.maxTotalBytes + " byte total-file limit.";
                    truncate(result, message);
                    return undefined;
                }
                chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
                length += bytesRead;
            }
            if (!continueScan()) return undefined;
            totalBytes += length;
            // Read by callers that share one byte budget across several checks.
            result.bytesRead = totalBytes;
            return decoder.decode(Buffer.concat(chunks, length));
        } finally {
            await handle.close();
        }
    }

    // A limit that stops the check before the TOC is parsed leaves nothing known about it, not an empty TOC.
    function unreadManifest() {
        if (result.truncated) result.manifestStatus = "incomplete";
        return result;
    }

    const manifestFile = path.join(directory, manifestName);
    const text = await readText(manifest.file, manifestFile);
    if (text === undefined) return unreadManifest();
    // Bound the parser's input before it runs, because it builds its whole output at once.
    if (countLines(text) > limits.maxTocLines) {
        truncate(result, "Reference check stopped because " + manifestName + " has more than " +
            limits.maxTocLines + " lines.");
        return unreadManifest();
    }
    if (estimateTocItems(text) > limits.maxParserItems) {
        truncate(result, "Reference check stopped because parser output exceeded " + limits.maxParserItems + " items.");
        return unreadManifest();
    }
    const parsed = sdk.parseToc(text, manifestFile);
    if (!continueScan()) return unreadManifest();
    if (!countParserItems(parsed.diagnostics.length + parsed.metadata.fileEntries.length +
        parsed.metadata.savedVariableDeclarations.length)) return unreadManifest();
    result.parserErrors = parsed.diagnostics.filter(issue => issue.severity === "error");
    if (result.parserErrors.length) {
        result.manifestStatus = "invalid";
        result.notes.push("File reference check skipped because the selected TOC contains errors.");
        return result;
    }

    result.savedVariables = parsed.metadata.savedVariableDeclarations;
    const selected = selectTocFileEntries(parsed, settings);
    result.skippedTocEntries = parsed.metadata.fileEntries.length - selected.length;
    const expandedXml = new Set();
    const ancestors = new Set();
    const xmlCache = new Map();
    // XML text kept until the file's frames are analysed, after its Includes.
    const xmlText = new Map();
    let templates = [];
    if (collectFrames) {
        result.declarations = [];
        // Names from the TOC, for frames that the add-on's dependencies declare.
        result.dependencies = { required: [...parsed.metadata.dependencies], optional: [...parsed.metadata.optionalDependencies] };
        // XML files that could not be read or have an error, such as a syntax error. Their frames are unknown.
        result.xmlErrors = [];
    }
    const maxReportEntries = 10000;
    let parsedXmlReferences = 0;

    async function readXml(identity, physicalFile, displayFile) {
        if (xmlCache.has(identity)) return xmlCache.get(identity);
        const name = path.relative(directory, displayFile);
        let text;
        try {
            text = await readText(physicalFile, displayFile);
        } catch (error) {
            checkCancellation(signal);
            result.notes.push(name + ": unable to read XML (" + (error.code || error.name) + ").");
            if (collectFrames) result.xmlErrors.push(name);
            xmlCache.set(identity, undefined);
            return undefined;
        }
        if (text === undefined) return undefined;
        if (collectFrames) xmlText.set(identity, text);
        const analysis = sdk.analyzeXml(text, displayFile, { addonId: path.basename(directory), policy });
        if (!continueScan()) return undefined;
        if (collectFrames && analysis.diagnostics.some(issue => issue.severity === "error")) result.xmlErrors.push(name);
        if (!analysis.complete) {
            result.notes.push(name + ": incomplete XML analysis. See XML diagnostics for syntax or schema issues.");
        }
        const references = analysis.complete ? analysis.references : undefined;
        if (references && references.length > limits.maxReferences - parsedXmlReferences) {
            truncate(result, "Reference check stopped before retaining more than " +
                limits.maxReferences + " parsed XML references.");
            return undefined;
        }
        if (references && !countParserItems(references.length)) return undefined;
        parsedXmlReferences += references?.length ?? 0;
        xmlCache.set(identity, references);
        return references;
    }

    async function visit(kind, target, relativeDirectory, depth) {
        if (!continueScan()) return;
        if (repeatIncludes && result.files.length >= maxReportEntries) {
            truncate(result, "Report stopped after " + maxReportEntries + " file references.");
            return;
        }
        if (result.files.length >= limits.maxReferences) {
            truncate(result, "Reference check stopped after " + limits.maxReferences + " file references.");
            return;
        }
        if (depth > limits.maxDepth) {
            truncate(result, "Reference check stopped at the maximum XML depth of " + limits.maxDepth + ".");
            return;
        }
        const resolved = await lookup(root, target.value, relativeDirectory, signal, listings);
        if (!continueScan()) return;
        const relativeFile = resolved.file && path.relative(root, resolved.file);
        const file = relativeFile && path.join(directory, relativeFile);
        const row = { kind, target, file, depth, status: resolved.status };
        if (resolved.unchecked) row.unchecked = true;
        // Windows loads the file anyway, so a wrong-case XML file is still traversed below. A later
        // cycle or incomplete status keeps `actual`, so the case warning is still reported.
        if (resolved.actual) Object.assign(row, { status: "wrong-case", actual: spellAsOnDisk(target.value, resolved.actual) });
        if (!file || (kind !== "toc" && kind !== "include") || !/\.xml$/i.test(file)) {
            result.files.push(row);
            return;
        }
        // Aliases in one folder are one file. The same file in another folder resolves its references
        // differently, so it is traversed again. The parsed references are cached per physical file.
        const identity = resolved.identity + "@" + resolved.folder;
        if (ancestors.has(identity)) {
            row.status = "cycle";
            result.files.push(row);
            return;
        }
        if (!repeatIncludes && expandedXml.has(identity)) {
            result.files.push(row);
            return;
        }
        if (!xmlCache.has(resolved.identity) && xmlCache.size >= limits.maxXmlFiles) {
            truncate(result, "Reference check stopped after " + limits.maxXmlFiles + " unique XML files.");
            return;
        }
        result.files.push(row);
        expandedXml.add(identity);
        ancestors.add(identity);
        try {
            const references = await readXml(resolved.identity, resolved.file, file);
            if (!continueScan()) return;
            if (!references) {
                row.status = "incomplete";
                return;
            }
            for (const reference of references) {
                if (!continueScan()) break;
                // The cache may hold the references of another alias. Report them under this one.
                const source = { ...reference.target.source, file };
                await visit(reference.kind, { ...reference.target, source }, path.dirname(relativeFile), depth + 1);
            }
            if (collectFrames) analyzeFrames(resolved.identity, file);
        } finally {
            ancestors.delete(identity);
            xmlText.delete(resolved.identity);
        }
    }

    // Frames are analysed after the file's Includes, so templates from included files are known.
    // A file that cannot be analysed passes the earlier templates on, as the SDK's example does.
    function analyzeFrames(identity, file) {
        const text = xmlText.get(identity);
        xmlText.delete(identity);
        if (text === undefined || !continueScan()) return;
        const analysis = sdk.analyzeXml(text, file, { addonId: path.basename(directory), policy: framePolicy, templates });
        if (!continueScan()) return;
        const added = analysis.templates.length - templates.length;
        if (!countParserItems(analysis.declarations.length + Math.max(0, added))) return;
        result.declarations.push(...analysis.declarations);
        if (!analysis.diagnostics.some(issue => issue.severity === "error")) templates = analysis.templates;
        if (/<Font(?:Family)?\b/.test(text)) result.declarations.push(...fontDeclarations(text, file));
    }

    // Only names written out in full: a $parent name of a font is not resolved here.
    function fontDeclarations(text, file) {
        const fonts = sdk.analyzeXml(text, file, { addonId: path.basename(directory), policy: fontPolicy });
        const named = fonts.frames.filter(frame => frame.name?.mappings?.every(mapping => mapping.kind === "literal"));
        if (!countParserItems(named.length)) return [];
        return named.map(frame => ({ name: frame.name.value, kind: "font", activationState: "unknown",
            addonId: path.basename(directory), source: frame.name.source }));
    }

    for (const { entry, expanded } of selected) {
        if (!continueScan()) break;
        const kind = /\.xml$/i.test(expanded) ? "toc" : "toc-lua";
        await visit(kind, { value: expanded, source: entry.source }, ".", 0);
    }
    return result;
}

async function findFileReferenceProblems(directory, manifestName, sdk, report = () => {}, settings = {}, options = {}) {
    const limits = securityLimits(options.limits);
    const result = await inspectAddonSources(directory, manifestName, sdk, settings, { ...options, repeatIncludes: false, limits });
    if (result.cancelled) return { missingByFile: [], wrongCaseByFile: [], parserErrors: [], cancelled: true };
    const maxProblemDiagnostics = Math.max(0, limits.maxDiagnostics - 1);
    const parserErrors = result.parserErrors.slice(0, maxProblemDiagnostics);
    if (parserErrors.length !== result.parserErrors.length) {
        truncate(result, "Reference diagnostics stopped at the " + limits.maxDiagnostics + " diagnostic limit.");
    }
    const missingByFile = new Map();
    const wrongCaseByFile = new Map();
    let diagnosticCount = parserErrors.length;
    for (const { kind, target, status, actual } of result.files) {
        const byFile = status === "missing" ? missingByFile : actual !== undefined ? wrongCaseByFile : undefined;
        if (!byFile) continue;
        if (diagnosticCount >= maxProblemDiagnostics) {
            truncate(result, "Reference diagnostics stopped at the " + limits.maxDiagnostics + " diagnostic limit.");
            break;
        }
        const list = byFile.get(target.source.file) ?? [];
        list.push(actual === undefined ? { kind, target } : { kind, target, actual });
        byFile.set(target.source.file, list);
        ++diagnosticCount;
    }
    for (const note of result.notes) report(note);
    return {
        missingByFile: [...missingByFile].map(([file, missing]) => ({ file, missing })),
        wrongCaseByFile: [...wrongCaseByFile].map(([file, wrongCase]) => ({ file, wrongCase })),
        parserErrors,
        truncated: result.truncated,
        truncationMessage: result.truncationMessage,
    };
}

module.exports = { defaultSecurityLimits, estimateTocItems, findFileReferenceProblems, frameElementNames, inspectAddonSources };
