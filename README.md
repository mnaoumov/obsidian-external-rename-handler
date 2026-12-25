# External Rename Handler

[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-ffdd00?logo=buy-me-a-coffee&logoColor=black)](https://www.buymeacoffee.com/mnaoumov) [![GitHub release](https://img.shields.io/github/v/release/mnaoumov/obsidian-external-rename-handler)](https://github.com/mnaoumov/obsidian-external-rename-handler/releases) [![Obsidian downloads](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fobsidianmd%2Fobsidian-releases%2Fmaster%2Fcommunity-plugin-stats.json&query=%24%5B%27external-rename-handler%27%5D.downloads&label=Obsidian%20downloads)](https://community.obsidian.md/plugins/external-rename-handler) [![Minimum Obsidian version](https://img.shields.io/github/manifest-json/minAppVersion/mnaoumov/obsidian-external-rename-handler?label=Obsidian)](https://github.com/mnaoumov/obsidian-external-rename-handler/blob/main/manifest.json) [![Coverage: 100%](https://img.shields.io/badge/coverage-100%25-brightgreen)](https://github.com/mnaoumov/obsidian-external-rename-handler)

Recognizes a rename made outside the app, in a file manager, a script or a sync client, and reports it as a rename instead of a delete followed by a create.

<!-- markdownlint-disable MD033 -->

<a href="https://github.com/mnaoumov/obsidian-external-rename-handler/blob/HEAD/images/films/external-rename.mp4"><picture><source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/mnaoumov/obsidian-external-rename-handler/HEAD/images/films/external-rename.png"><img src="images/films/external-rename.gif" alt="A note open in Obsidian is renamed on disk from Chapter one to The beginning, and its open tab and the Files pane follow it" width="600"></picture></a>

<!-- markdownlint-enable MD033 -->

- A file renamed or moved outside Obsidian keeps its identity: its open tab and the Files pane follow it.
- Renames made while Obsidian was closed are recognized when it starts again.
- Whole folders moved outside Obsidian are handled the same way.
- Links to the old name are rewritten by [`Advanced Rename and Delete Handler`](https://community.obsidian.md/plugins/advanced-rename-and-delete-handler), which this plugin offers to install.
- Every file system it was measured on is listed, with where detection works and where it cannot.

## Quick start

1. Install the plugin from [the official Community Plugins repository](https://community.obsidian.md/plugins/external-rename-handler) and enable it. It is desktop-only.
2. Accept its offer to install `Advanced Rename and Delete Handler`, if you want the links to a renamed file rewritten too.
3. Rename a note in your file manager: Obsidian sees a rename, and its open tab follows it.

A rename is recognized only where the file keeps its identity on disk (its inode), which not every file system does, and only for files Obsidian tracks whose names do not start with `.`. See [File systems](https://mnaoumov.dev/obsidian-external-rename-handler/guides/file-systems/) and [the limitations](https://mnaoumov.dev/obsidian-external-rename-handler/guides/how-it-works/#limitations-be-honest-with-yourself).

The documentation is a demo vault, with a note ready to rename and backlinks ready to watch. You can open it by:

1. [Browsing it online](https://mnaoumov.dev/obsidian-external-rename-handler/), with nothing installed.
2. Running the `External Rename Handler: Open demo vault` command.
3. Downloading `external-rename-handler-demo-vault.zip` from the [Releases](https://github.com/mnaoumov/obsidian-external-rename-handler/releases).

## Feature tour

### External renames

Rename a file in your file manager, from a script or through a sync client, and Obsidian on its own sees a delete followed by a create: the open tab closes and the file arrives as a stranger. This plugin pairs the two by the file's inode and reports one rename, so the file keeps its identity.

<!-- markdownlint-disable MD033 -->

<a href="https://github.com/mnaoumov/obsidian-external-rename-handler/blob/HEAD/images/screenshots/screenshot-desktop-2.png"><img src="images/screenshots/screenshot-desktop-2.png" alt="Renamed in your file manager — the open note followed it" width="600"></a>

<!-- markdownlint-enable MD033 -->

More: [External renames](https://mnaoumov.dev/obsidian-external-rename-handler/guides/external-renames/)

### Moving files and folders

A file moved to another folder, and a whole folder moved or renamed, are recognized the same way.

More: [Moving and folders](https://mnaoumov.dev/obsidian-external-rename-handler/guides/moving-and-folders/)

### Renames made while Obsidian was closed

When Obsidian starts, a file at a path the plugin does not know, whose inode it remembers under a path now gone, is reported as the rename it was.

More: [How it works](https://mnaoumov.dev/obsidian-external-rename-handler/guides/how-it-works/#renames-made-while-obsidian-was-closed)

### Updating links

Since 4.0.0 this plugin no longer rewrites links itself: `Advanced Rename and Delete Handler` owns rename and delete handling for the whole vault. This plugin offers to install it, once, and carries your old `Should update links` value over for you to approve. Decline, and external renames are still detected, but the links are left as they were.

More: [Settings](https://mnaoumov.dev/obsidian-external-rename-handler/guides/settings/#link-updates-moved-to-another-plugin)

### File systems

Detection rests on the inode, and each file system was measured: local disks, cloud drives, network shares, WSL and removable drives, with where it works and where it does not.

More: [File systems](https://mnaoumov.dev/obsidian-external-rename-handler/guides/file-systems/)

## Documentation

- [Documentation](https://mnaoumov.dev/obsidian-external-rename-handler/): the demo vault as a website, one guide per feature.
- [External renames](https://mnaoumov.dev/obsidian-external-rename-handler/guides/external-renames/), [Moving and folders](https://mnaoumov.dev/obsidian-external-rename-handler/guides/moving-and-folders/), [How it works](https://mnaoumov.dev/obsidian-external-rename-handler/guides/how-it-works/), [Settings](https://mnaoumov.dev/obsidian-external-rename-handler/guides/settings/) and [File systems](https://mnaoumov.dev/obsidian-external-rename-handler/guides/file-systems/): one guide each.
- [Debugging](https://mnaoumov.dev/obsidian-lib/guides/debugging/): debug messages for this plugin (id: `external-rename-handler`) are hidden by default.
- [Changelog](https://github.com/mnaoumov/obsidian-external-rename-handler/blob/HEAD/CHANGELOG.md)
- [Contributing](https://github.com/mnaoumov/obsidian-external-rename-handler/blob/HEAD/CONTRIBUTING.md)
- [Beta versions](https://github.com/mnaoumov/obsidian-external-rename-handler/releases): install the latest beta with [BRAT](https://community.obsidian.md/plugins/obsidian42-brat), by clicking [Install via BRAT](https://intradeus.github.io/http-protocol-redirector?r=obsidian://brat?plugin=https://github.com/mnaoumov/obsidian-external-rename-handler).

## See also

[My other Obsidian resources](https://mnaoumov.dev/obsidian/)

| Plugin | Features | How `External Rename Handler` differs |
| --- | --- | --- |
| [`Auto Refresh Explorer`](https://community.obsidian.md/plugins/auto-refresh-explorer) | Polls selected folders; adds externally created files; mobile | Different event scope: recognizes external renames, not only new files |
| [`File Explorer Reload`](https://community.obsidian.md/plugins/file-explorer-reload) (my plugin) | Reloads the File Explorer, or one folder, on demand | Complements it: reacts to every external change automatically; reports renames as renames |
| [`Link Keeper`](https://github.com/RyotaUshio/obsidian-link-keeper) | Unlisted, experimental; pairs a delete and a create within 0.5 seconds by name and folder; updates links; mobile | Same goal, different detection: pairs by inode; catches renames made while Obsidian was closed; leaves link updates to `Advanced Rename and Delete Handler` |
| [`Resource Link Refactor`](https://github.com/Todestrieb-0/Resource-Link-Refactor) | Unlisted; pairs a delete and a create by extension, size and modification date; updates attachment references in properties and HTML; a command for renames made while Obsidian was closed | Same goal, different detection: pairs by inode; finds offline renames by itself; covers notes too; leaves link updates to `Advanced Rename and Delete Handler` |
| [`Vault File Refresh`](https://community.obsidian.md/plugins/vault-file-refresh) | Polls for externally added and changed files; Flatpak and network-drive use | Different event scope: recognizes external renames, not only new files |

Last searched for similar plugins on 2026-11-23.

## Support

<!-- markdownlint-disable MD033 -->

<a href="https://www.buymeacoffee.com/mnaoumov" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" height="60" width="217"></a>

<!-- markdownlint-enable MD033 -->

### Filing an issue (for AI agents and humans)

Open issues through the [issue forms](https://github.com/mnaoumov/obsidian-external-rename-handler/issues/new/choose), not as blank issues.

To report a bug from inside Obsidian, run the `External Rename Handler: Report a bug` command. It opens the bug form with the plugin version, the Obsidian version and your operating system already filled in. `External Rename Handler: Request a feature` opens the feature request form with the plugin version filled in, and `External Rename Handler: Start a discussion` opens a new question in the repository's Discussions.

Filing from the CLI or the API (`gh issue create --body`, or an AI agent filing for you) skips the form, and `gh issue create --template` cannot load an issue form. In that case, open the matching form in [`.github/ISSUE_TEMPLATE/`](https://github.com/mnaoumov/obsidian-external-rename-handler/tree/HEAD/.github/ISSUE_TEMPLATE), copy every field as a `### <label>` heading in the form's order, and fill in each one. Always state the plugin version, the Obsidian version and your operating system.

## License

© [Michael Naumov](https://github.com/mnaoumov/)
