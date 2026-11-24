# FSG Mod Assistant

[![License: ISC](https://img.shields.io/github/license/Blacknight78/FSG_Mod_Assistant?color=%231182c3)](https://opensource.org/licenses/ISC) [![Latest release](https://img.shields.io/github/v/release/Blacknight78/FSG_Mod_Assistant)](https://github.com/Blacknight78/FSG_Mod_Assistant/releases/latest) [![Release date](https://img.shields.io/github/release-date/Blacknight78/FSG_Mod_Assistant)](https://github.com/Blacknight78/FSG_Mod_Assistant/releases) [![Tests](https://img.shields.io/github/actions/workflow/status/Blacknight78/FSG_Mod_Assistant/test.yml?logo=github&label=tests)](https://github.com/Blacknight78/FSG_Mod_Assistant/actions/workflows/test.yml) [![Issues](https://img.shields.io/github/issues/Blacknight78/FSG_Mod_Assistant)](https://github.com/Blacknight78/FSG_Mod_Assistant/issues)

FSG Mod Assistant helps Farming Simulator players organize, inspect, back up, and update their mod collections.

## Features

- Manage mod collections and scan them into a searchable Vault.
- Compare collection and Vault versions and review ModHub updates.
- Back up and reimport mods, including mods without a ModHub or GitHub source.
- Browse ModHub listings and download mods that are not already in the Vault.
- Review collection keybinds, identify shared assignments, and edit supported keyboard bindings.
- Inspect base-game content and mod metadata.

## Download and install

Download the Windows installer from [GitHub Releases](https://github.com/Blacknight78/FSG_Mod_Assistant/releases/latest). The installer can update an existing installation. Windows may display a SmartScreen prompt if the installer is not code-signed.

## Requirements

- Windows 10 or 11, 64-bit.
- Farming Simulator and its mod folders for collection and game-specific features.
- Internet access for ModHub catalogue scans, downloads, and update checks.

## Reporting a problem

Open an [issue](https://github.com/Blacknight78/FSG_Mod_Assistant/issues) and include the app version, what you expected, what happened, and relevant details from the in-app debug log. Do not attach private account information or game saves unless they are needed and you have removed personal data.

## Development

The project uses Node.js and the Yarn version pinned in `.yarnrc.yml`.

```powershell
node .yarn/releases/yarn-berry.cjs install
node .yarn/releases/yarn-berry.cjs test
node .yarn/releases/yarn-berry.cjs dist --win nsis --x64 --publish never
```

## Origins and license

This project is based on the FSG Mod Assistant project by FSG Modding. The source retains its original ISC license and attribution; this repository publishes releases maintained by [Blacknight78](https://github.com/Blacknight78).
