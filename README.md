# vscode-wow-addon-toc for VS Code

[![The MIT License](https://img.shields.io/badge/license-MIT-orange.svg?style=flat-square)](http://opensource.org/licenses/MIT)
[![GitHub](https://img.shields.io/github/release/Stanzilla/vscode-wow-toc.svg?style=flat-square)](https://github.com/Stanzilla/vscode-wow-toc/releases)

This World of Warcraft addon developer toolset for VS Code includes a .toc file grammar and colorization.

## Install

Install **Zilvereyes WoW TOC** (`Zilvereyes.wow-addon-toc`) from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=Zilvereyes.wow-addon-toc).

Each version is also on the [GitHub releases](https://github.com/Zilvereyes/vscode-wow-addon-toc/releases) page. Download the `.vsix` file and run **Extensions: Install from VSIX...** in VS Code. From 0.6.1, `SHA256SUMS.txt` has the checksum and `build-provenance.json` records the commit and SDK revision. Older releases have a `.vsix.sha256` file instead.

Versions up to 0.6.1 from a GitHub VSIX had the ID `zilvereyes.vscode-wow-toc`. Uninstall such a version before installing 0.7.0 or later, so both do not highlight TOC files.

## Relationship to wow-addon-dev

This extension is public and works on its own. It has the TOC language, grammar and theme, snippets, **Check AddOn**, TOC and XML file reference warnings, and SavedVariables for LuaLS.

[Zilvereyes WoW AddOn Development Preview](https://marketplace.visualstudio.com/items?itemName=Zilvereyes.wow-addon-dev) (`Zilvereyes.wow-addon-dev`) is a separate extension. It has everything above, plus WoW API libraries for LuaLS and optional local Ollama completion, and it also works on its own. Neither extension depends on the other, so you need only one of them.

This repository is the source of the code the two extensions share: the grammar, theme and snippets, and the TOC, XML and SavedVariables code. A change to that code is made here first. wow-addon-dev is moving to copying it from a pinned commit of this repository, with a CI check that its copy matches that commit.

## Features

* `.toc` file colorization
* starting point snippet

### Grammars

#### > Toc files

Also included is a simple grammar for `.toc` files with support for keywords (like `## Interface`, `## Author` and such) and X-keywords (like `## X-Date`, `## X-Website` and such)

![WoW TOC Theme showing directives, WoW color escapes, client conditions, and file variables in Preview.toc](images/toc.png)

## Zilvereyes recovery preview

Run `.\Open-Preview.ps1` from this worktree. It opens `Preview.toc` with **WoW TOC Theme** in a fresh VS Code profile with its own extensions directory. Each preview uses a temporary, separate user profile.

- `npm ci --ignore-scripts` followed by `npm test` checks the grammar with TextMate and Oniguruma, including token colors.
- `.\Open-Preview.ps1 -Verify` checks extension discovery, theme selection and TOC language detection in VS Code.
- Use **Developer: Inspect Editor Tokens and Scopes** in the preview to verify the color and scope of an individual token.

The grammar starts from the recovered VS Code snapshot `RsU4.json` from 15 June 2026. Conditional and file variable rules come from the earlier `toc.tmLanguage.json` download and have separate scopes inside file entries. The reconstructed theme uses the 17 TOC rules in the historical settings snapshot `XfkR.json`, mapped to the merged grammar’s scopes. The backup also contains the earlier theme palette in `Rl5B.json`. These tests cover editor highlighting. The game client interprets directives according to its build.
## TOC and XML file reference warnings

Set these workspace settings for the add-on you are editing:

```json
{
  "zilvereyes.wowToc.xmlReferenceManifest": "MyAddon.toc",
  "zilvereyes.wowToc.xmlReferenceClient": "classic-era",
  "zilvereyes.wowToc.xmlReferenceTextLocale": "enUS"
}
```

The manifest is explicit. Select `classic-era` for Classic Era (Vanilla) or `retail` for Retail (Standard). The settings picker also lists the supported Classic expansions. Set the optional text locale when the add-on uses locale restrictions or `[TextLocale]`.

The check reads the TOC through the SDK, applies `AllowLoadGameType` and `ExcludeLoadGameType` on the manifest and its file lines, and supports inline `AllowLoadTextLocale` and `AllowLoad` for the in-game editor context. It expands `[Family]`, `[Game]` and `[TextLocale]` in TOC Lua and XML paths. Unknown client or locale conditions, unsupported conditions and unresolved variables suppress diagnostics for their affected entries. The XML walk follows `Include` recursively and resolves literal `Include` and `Script` paths from the referring XML file. Missing Lua or XML selected by the TOC is reported on its TOC line. A missing XML reference target is marked on the value of the referring XML `file` attribute. A reference whose upper or lower case differs from the file or folder name on disk gets its own warning in the same place, with the name as written on disk. Windows still loads such a file, but other systems and tools that compare names exactly may not. The Problems panel refreshes on client changes and when relevant files are created, removed or saved. The [TOC format reference](https://warcraft.wiki.gg/wiki/TOC_format) describes the loading directives and file variables.

### Check AddOn

Run **WoW TOC: Check AddOn** from the Command Palette in a trusted local add-on folder. Open a root-level TOC to check it explicitly. From another editor, the command uses the configured reference manifest, falls back to the SavedVariables manifest, or offers the folder's TOCs for you to choose. It uses the workspace's client and text locale settings and reads the saved files on disk.

The read-only report lists account and per-character SavedVariables, with conditional declarations labelled, followed by active Lua and XML references in traversal order. Nested Includes appear where they occur, and repeat references stay visible. Click a found path to open its file or click the source location at the end of a row to jump to its TOC entry or XML attribute. Missing paths, wrong upper/lower case, unverified paths, incomplete XML and Include cycles are labelled in place. The report describes the extension's client-aware file selection and shows how many manifest entries it skipped.

### SDK dependency

[`sdk-source.json`](sdk-source.json) pins the source revision of [wow-addon-sdk](https://github.com/Zilvereyes/wow-addon-sdk). On either laptop, check out and build that SDK revision, then bundle its public TOC, XML and SavedVariables APIs into the extension. The SDK owns parsing and source ranges. The extension supplies the client selection, file checks and VS Code diagnostics. See the SDK's [editor consumer contract](https://github.com/Zilvereyes/wow-addon-sdk/blob/33b1d803b9043132a1ade0bfc8621d3811f00684/docs/EDITOR-CONSUMERS.md) for the API responsibilities.

```powershell
git clone https://github.com/Zilvereyes/wow-addon-sdk.git
git -C wow-addon-sdk switch --detach 33b1d803b9043132a1ade0bfc8621d3811f00684
npm --prefix wow-addon-sdk ci
npm --prefix wow-addon-sdk run build

# From the extension checkout with the SDK next to it:
npm ci
npm run build:sdk -- ../wow-addon-sdk
npm test
```

LuaLS SavedVariables sync uses its own setting, `zilvereyes.wowToc.savedVariablesManifest`.

### XML frame names for LuaLS

LuaLS already knows the globals that an add-on's Lua files define, but not the names its XML frames create. Set `zilvereyes.wowToc.addonGlobalsManifest` to a TOC filename in the workspace root to generate `Editor/LuaLS/AddOnGlobals.lua`. It lists the frames, regions, fonts and named child textures of the XML files the TOC loads for the selected client, in load order, with `$parent` names and the children of templates from earlier files resolved.

The file is updated when a TOC or XML file in the folder changes, and when the client or text locale setting changes. It follows the same limits as the file reference warnings. When the check stops at a limit, or an XML file in the add-on cannot be read, has an error or has a path that cannot be verified, the file is left as it was and the Output channel **WoW TOC AddOn Globals** says why. XML paths that leave the add-on folder are noted there and left out. A file without the generated header, or one with unsaved edits in the editor, is never overwritten. Run **WoW TOC: Update AddOn Globals for LuaLS** from the Command Palette to update the file now and see the result.

The file also lists the XML frames of the add-on's dependencies (`## Dependencies`, `## RequiredDeps` and `## OptionalDeps`) that are found as folders next to the add-on folder, as in `Interface/AddOns`. Each dependency's TOC is chosen for the selected client, for example `Lib_Vanilla.toc`, then `Lib_Classic.toc`, then `Lib.toc` for Classic Era, with `-` also accepted before the suffix. A missing required dependency, or one that cannot be checked completely, is noted in the Output channel and left out, and the add-on's own names are still written. All dependencies share one time and byte limit, the same size as the limit for the add-on itself, and dependencies past it are noted and left out. A missing optional dependency is not noted. `Blizzard_` AddOns are part of the client and are skipped. The file is not updated when only a dependency changes. Sources in the file are written relative to the add-on folder, so it holds no local paths. The Lua globals of dependencies are not listed, because LuaLS reads only the workspace and its library folders.
