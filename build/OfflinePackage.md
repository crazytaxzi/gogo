# Offline Windows x64 engineering build

These scripts publish the service and WPF desktop, author a file-only MSI and inspect its embedded payload. The tools require Windows x64, PowerShell 7.2 or newer and a locally available .NET SDK, SDK inputs and runtime archives matching a reviewed revision profile. Windows Installer database APIs and MakeCab are build tools. The two product payloads include their approved Node runtime. A release must meet its own licensing, signing, offline trust and installation requirements.

## Preparing a public revision profile

No revision profile accompanies these scripts. Before running them, an independent reviewer must verify the exact public commit and its component source files, project definitions, runtime inputs and release metadata. Keep authoritative profiles in a trusted distribution separate from unreviewed build outputs. A local hash calculated from a downloaded file is insufficient to authenticate its origin.

Place the two commit-named files under `build/revisions`. Replace `COMMIT` with the full lowercase commit ID. Supply the separate receipt by path with `-ReviewedPackage`. For the MSI destination and recovery directory, choose new directories under existing local fixed-drive parents without reparse points.

| Input | Reviewed content |
| --- | --- |
| `COMMIT.source.sha256` | Source paths and their SHA-256 values, sorted by ordinal path, UTF-8 without BOM, LF terminated. Each line contains lowercase hex, two spaces and a repository-relative path. |
| `COMMIT.json` | Schema version 1, revision, sourceSha256, sdk, runtime, nodeVersion, nodeSha256, msbuildSha256, controllerSha256, apphostSha256, archives, projects, productCode, upgradeCode and productVersion. The archives object maps required package IDs to verified archive hashes. In `projects.service` and `projects.desktop`, set `file` to the reviewed relative csproj path and `assembly` to the assembly name. |
| Independent package receipt | Schema version 1, full revision, reviewed MSI sha256 and its exact packageCode. Product, upgrade and package codes must be distinct nonzero GUIDs in uppercase brace notation. |

Publish first from verified source. Then independently verify both output inventories and add the approved integer `count` and lowercase hexadecimal `sha256` fields to their corresponding project entries in the revision profile. The MSI author and inspector reject missing output approval.

```powershell
./build/Publish-Offline.ps1 -Revision $revision -SourceDirectory $checkout -WorkDirectory $firstCleanRoot
./build/Publish-Offline.ps1 -Revision $revision -SourceDirectory $checkout -WorkDirectory $secondCleanRoot
./build/Test-PublishReproducibility.ps1 -Revision $revision -First $firstCleanRoot -Second $secondCleanRoot
./build/New-OfflineMsi.ps1 -Revision $revision -Published $firstCleanRoot -Destination $newMsiDirectory
./build/Test-OfflineMsi.ps1 -Revision $revision -Package $retainedMsi -ReviewedPackage $independentReceipt -RecoveryDirectory $newRecoveryDirectory
```

The publisher copies reviewed inputs to an isolated work root. It disables ambient source-control discovery, binds the compiler's source revision to the selected commit, and maps the transient work path to a stable compiler path. Compare both complete output trees, their generated WPF and assembly inputs and PE debug records. The process validates hashes without changing trust settings or signing a binary.

The MSI author emits a proposed receipt alongside its engineering output. Approve the actual MSI through an independent process before relying on a receipt. The read-only inspection copies the package into a fresh directory, checks its approved metadata, exact table and stream sets, action tuples and component key paths, and recovers every file against the approved inventories. Retain the complete verified original MSI as an offline repair source. Qualification of actual install, repair, upgrade, uninstall, ICE validation, service identity and permissions, bootstrap activation and signed trust requires separate evidence.

## Offline package cache and path validation

The publisher reads a NuGet global-packages-style cache. For each reviewed archive it expects `<PackageCache>/<lowercase-package-id>/<runtime-version>/<lowercase-package-id>.<runtime-version>.nupkg`. It copies the archive into a fresh flat restore feed, checks its SHA-256 and restores with an isolated packages directory and local-only NuGet configuration. The engineering reference build used versions 10.0.14 of `microsoft.netcore.app.runtime.win-x64`, `microsoft.windowsdesktop.app.runtime.win-x64` and `microsoft.aspnetcore.app.runtime.win-x64`. Those were inputs to that SDK restore; use the independently reviewed list for each new revision.

The source and project manifest hashes are SHA-256 of the canonical UTF-8 inventory file bytes, including final LF. The nodeVersion label records provenance; nodeSha256 authorizes the bytes actually consumed. Selected tool and archive hashes supplement the trust placed in the vetted local Windows SDK, compiler and build environment. The verifier compares the outer MSI hash with an independently retained receipt before structural inspection. These checks do not qualify ICE validation or installed actions.

Both MSI tools derive install directories, file names, 8.3 aliases and cabinet member IDs from the approved manifest. Each relative path uses slash-separated ASCII components. Case collisions, Windows device names, traversal, trailing dots, hard-link aliases and redirected staging directories fail validation. The author reads staged bytes through verified file handles. Before expanding each cabinet, the inspector checks its standalone header, complete member sequence and every generated member name against the reviewed layout. Run `Test-PayloadPaths.ps1 -WorkDirectory <new-local-directory>` on NTFS to exercise the synthetic controls.
