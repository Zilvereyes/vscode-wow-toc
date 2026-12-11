const fs = require("node:fs/promises");
const path = require("node:path");
const { clientTocSuffixes } = require("./toc-client.cjs");
const { estimateTocItems, defaultSecurityLimits } = require("./xml-references.cjs");

// This file is shared with wow-addon-dev. It finds the folders of an AddOn's dependencies, which the client
// loads before the AddOn. A dependency is looked up as a folder next to the AddOn folder, as in Interface/AddOns.

// More dependencies than this are left out with a note.
const maxDependencies = 50;
const maxTocBytes = 1024 * 1024;
// A TOC name is a folder name. Anything that could leave the AddOns folder is refused.
const folderName = /^[^\\/:*?"<>|\x00-\x1f]+$/;

function abortError(message) {
    const error = new Error(message);
    error.name = "AbortError";
    return error;
}

function checkCancellation(signal, isCancelled) {
    if (signal?.aborted || isCancelled()) throw abortError("Dependency lookup cancelled.");
}

async function listNames(folder) {
    try {
        return await fs.readdir(folder);
    } catch {
        return undefined;
    }
}

// The name as written, or the only name that matches when case is ignored, as on Windows and macOS.
function pickName(names, wanted) {
    if (names.includes(wanted)) return { name: wanted };
    const folded = wanted.toLowerCase();
    const matches = names.filter(name => name.toLowerCase() === folded);
    if (matches.length === 1) return { name: matches[0] };
    return { ambiguous: matches.length > 1 };
}

// Required names first. A name listed as both is required. Blizzard_ AddOns are part of the client.
function dependencyNames({ required = [], optional = [] } = {}, ownName, notes) {
    const list = [];
    const seen = new Set([ownName.toLowerCase()]);
    for (const [names, isRequired] of [[required, true], [optional, false]]) {
        for (const raw of names) {
            const name = String(raw).trim();
            const folded = name.toLowerCase();
            if (!name || seen.has(folded) || /^blizzard_/.test(folded)) continue;
            seen.add(folded);
            if (!folderName.test(name) || name === "." || name === "..") {
                notes.push(name + ": not a folder name, so this dependency is not looked up.");
                continue;
            }
            if (list.length === maxDependencies) {
                notes.push("Only the first " + maxDependencies + " dependencies are looked up.");
                return list;
            }
            list.push({ name, required: isRequired });
        }
    }
    return list;
}

/**
 * Finds the dependency folders next to directory.
 * names: { required, optional } from the TOC; settings: { client } selects each dependency's TOC.
 * Returns { found: [{ name, folder, manifest, required }], missing: [name], notes }.
 * A missing optional dependency is normal and is not noted. manifest is undefined when the folder has no
 * TOC for the client.
 */
async function findAddonDependencies(directory, names, settings = {}, options = {}) {
    const { signal, isCancelled = () => false } = options;
    const notes = [];
    const found = [];
    const missing = [];
    const absolute = path.resolve(directory);
    const list = dependencyNames(names, path.basename(absolute), notes);
    if (!list.length) return { found, missing, notes };
    checkCancellation(signal, isCancelled);
    const parent = path.dirname(absolute);
    const siblings = await listNames(parent);
    if (!siblings) notes.push("The folder that holds the AddOn cannot be listed, so no dependency was found.");
    const suffixes = clientTocSuffixes(settings.client);
    for (const dependency of list) {
        checkCancellation(signal, isCancelled);
        const match = siblings ? pickName(siblings, dependency.name) : {};
        const folder = match.name && path.join(parent, match.name);
        const stat = folder && await fs.stat(folder).catch(() => undefined);
        if (!stat?.isDirectory()) {
            if (!dependency.required) continue;
            missing.push(dependency.name);
            if (siblings) {
                notes.push(dependency.name + (match.ambiguous
                    ? ": more than one folder matches this required dependency when case is ignored."
                    : ": required dependency not found next to the AddOn."));
            }
            continue;
        }
        const files = await listNames(folder) ?? [];
        let manifest;
        // Installed AddOns also use "-" before the suffix, such as Lib-Classic.toc.
        const bases = suffixes.flatMap(suffix => [match.name + "_" + suffix, match.name + "-" + suffix]);
        for (const base of [...bases, match.name]) {
            const toc = pickName(files, base + ".toc");
            if (toc.name || toc.ambiguous) {
                manifest = toc.name;
                break;
            }
        }
        found.push({ name: match.name, folder, manifest, required: dependency.required });
    }
    return { found, missing, notes };
}

/**
 * Reads manifestName in directory and finds its dependencies. Throws when the TOC cannot be read or has errors.
 */
async function readAddonDependencies(directory, manifestName, sdk, settings = {}, options = {}) {
    const file = path.join(directory, manifestName);
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error(manifestName + " is not a file.");
    if (stat.size > maxTocBytes) throw new Error(manifestName + " is larger than " + maxTocBytes + " bytes.");
    const text = await fs.readFile(file, "utf8");
    if (estimateTocItems(text) > defaultSecurityLimits.maxParserItems) {
        throw new Error(manifestName + " has more than " + defaultSecurityLimits.maxParserItems + " entries.");
    }
    const { metadata, diagnostics } = sdk.parseToc(text, file);
    if (diagnostics.some(issue => issue.severity === "error")) throw new Error(manifestName + " contains errors.");
    return findAddonDependencies(directory,
        { required: metadata.dependencies, optional: metadata.optionalDependencies }, settings, options);
}

module.exports = { findAddonDependencies, maxDependencies, readAddonDependencies };
