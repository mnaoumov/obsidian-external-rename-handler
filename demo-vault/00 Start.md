# Start here

%% docs-site: vault-only %%

Welcome to the [External Rename Handler](https://github.com/mnaoumov/obsidian-external-rename-handler/) demo vault.

%% docs-site: end %%

By default, when a file is renamed or moved **outside** of Obsidian - by your OS file manager, a terminal command, `git`, a sync client, or any other app - Obsidian sees it as an unrelated **delete** plus **create**, so every link that pointed at the old path silently breaks. **`External Rename Handler`** watches the vault while Obsidian is running and recognizes that delete/create pair as a single **rename**, so the file keeps its identity instead of arriving as a stranger. A rename made while Obsidian was closed is recognized the next time it starts.

Rewriting the links is a separate job, and since **4.0.0** a separate plugin does it: [Advanced Rename and Delete Handler](https://github.com/mnaoumov/obsidian-advanced-rename-and-delete-handler). `External Rename Handler` offers to install it for you - one click on the notice, or on the banner at the top of its settings tab - and every walkthrough here assumes you accepted.

**How to try it:** install the companion plugin, keep Obsidian open, then use your operating system's file manager or a terminal to rename [Rename me externally](<./Materials/01 External renames/Rename me externally.md>) to something else (for example `Renamed externally.md`). Watch the links in [References/Link A](<./Materials/01 External renames/References/Link A.md>) and [References/Link B](<./Materials/01 External renames/References/Link B.md>) follow the file to its new name. Full steps are in [01 External renames](<./01 External renames.md>).

%% docs-site: vault-only %%

If you would rather not leave Obsidian, every walkthrough has a button that does the same thing through Node's `fs` - which is genuinely outside Obsidian's own API, so the plugin sees a real external rename - plus a reset button, since each attempt changes the vault.

%% docs-site: end %%

## Feature

- [01 External renames](<./01 External renames.md>)
- [02 Moving and folders](<./02 Moving and folders.md>)
- [03 How it works](<./03 How it works.md>)
- [04 Settings](<./04 Settings.md>)
- [05 File systems](<./05 File systems.md>)

## Materials

`Materials/` holds the notes the walkthroughs operate on, one folder per note that needs them — `Materials/01 External renames/` has the note you rename from outside Obsidian and the two notes linking to it. Expect its contents to change as you follow the steps; renaming things is the point.
