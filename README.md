<p align="center">
  <img src="readme_assets/openprotonsync-header.png" alt="OpenProtonSync — Reliable Proton Drive backup and sync" width="100%">
</p>

# OpenProtonSync — personal fork

**English** · [Français](#français)

A fork of [OpenProtonSync](https://github.com/Robje007/OpenProtonSync) that fixes two-way sync, adds an
**add-only** mode, and brings a French dashboard and a storage bar. It syncs local folders to Proton Drive.

> **Status: under trial.** Automated tests use a fake Drive; a real-account trial on throwaway folders is in
> progress. Do not trust it with your only copy of anything. It has been developed and tried on macOS only;
> Docker, Linux and Windows are untested in this fork. Not affiliated with or endorsed by Proton AG, which
> describes its SDK as not ready for third-party production use.

## Thank you

This fork stands entirely on two projects:

- **[proton-drive-sync](https://github.com/DamianB-BitFlipper/proton-drive-sync)** by
  [Damian Barabonkov](https://github.com/DamianB-BitFlipper) and
  [its contributors](https://github.com/DamianB-BitFlipper/proton-drive-sync/graphs/contributors): the original
  Proton Drive synchronization foundation.
- **[OpenProtonSync](https://github.com/Robje007/OpenProtonSync)** by [Robje007](https://github.com/Robje007)
  and its contributors: the dashboard, the safety features, the two-way beta and the current SDK integration
  this fork starts from (v1.2.0). If it is useful to you, you can
  [support its author on Ko-fi](https://ko-fi.com/robje007).

Thank you both for sharing your work under GPL-3.0. Please report problems with this fork
[here](https://github.com/kraftpunkapp/OpenProtonSync), not to either upstream project.

## What this fork changes (compared with OpenProtonSync v1.2.0)

**Add-only mode (`upload_add`)**, for photos and archives

- New and modified files are sent; nothing is ever deleted on Drive, even with queued deletions or a mode change.
- A new file reusing the name of a different Drive file does not overwrite it: the old one is renamed
  `name (kept date time).ext` first.
- A Drive folder used by an add-only mapping cannot overlap one used by a mapping that can delete.

**Two-way sync repairs**

- The SDK is given the event-id provider it requires, so live Drive events work.
- A failure no longer stops other mappings or the periodic check, and is shown on the dashboard.
- A local deletion is told apart from a file never seen: deletions are no longer undone, and a modified version
  wins over a deletion.
- A local version whose upload is still pending is never overwritten by a download.
- Deletions always go to the Proton trash.
- Care for macOS specifics: letter-case and accent variants, broken symlinks, unmounted folders.
- Live events are also received when the Drive folder did not exist at first start.

**Dashboard and everyday use**

- English and French, chosen in Settings.
- A Proton Drive storage bar (used / free).
- Built-in exclusion of macOS system files such as `.DS_Store`.
- A rejected configuration is reported on the dashboard; a stale settings page cannot silently turn add-only into
  mirroring.
- A refreshed Proton session is saved at startup, avoiding forced sign-ins.

**Not included:** there is no protection against mass deletion. In upload-only and two-way mappings, emptying a
synced folder empties it on Drive too (to the trash by default).

## Install (macOS, from source)

No packaged release or Docker image is published by this fork.

```bash
brew tap oven-sh/bun && brew install oven-sh/bun/bun
git clone https://github.com/kraftpunkapp/OpenProtonSync.git
cd OpenProtonSync
make install
make build
cp dist/openprotonsync ~/.local/bin/openprotonsync   # any folder on your PATH
openprotonsync auth
openprotonsync config sync-dir --add ~/Photos --remote /Backups/Photos --add-only
openprotonsync start
```

Open `http://localhost:4242` for the dashboard.

## Upload-only, add-only or two-way beta

Every mapping has its own direction:

- **Local → Drive** is the default. Local additions, changes, moves, and deletes are sent to Drive.
- **Local → Drive (add only)** (`upload_add`) sends additions and changes but never deletes
  anything on Drive: a file deleted locally stays on Drive, and a local rename adds the new name
  next to the old one.
- **Two-way (beta)** also downloads changes made in Proton Drive.

Enable two-way in **Settings → Backup configuration → Direction**. A mapping without a direction is upload-only.

From the command line, add `--two-way` (or `--add-only`):

```bash
openprotonsync config sync-dir --add ~/Documents --remote /Backups/Documents --two-way
```

### Add-only and reused names

In an add-only mapping, an edit of a file already sent creates a new revision of it on Drive (older
revisions stay in the Drive history). A **new** local file whose name is already used on Drive by a
different file (for example `IMG_0001.JPG` deleted locally, kept on Drive, then a new photo with the
same name, or a first sync towards a Drive folder that already holds files) never replaces it:

- the existing Drive file is first renamed to `<name> (kept YYYY-MM-DD HHMMSS).<ext>` (local time,
  with ` 2`, ` 3`… added if that name is taken), then the new file is uploaded under the original
  name;
- if the rename fails, nothing is uploaded and the job is retried later;
- a file with the same content as the Drive file is not sent again and nothing is renamed.

A file is "new" when OpenProtonSync has no stored state for its path, whatever the kind of event
that reported it. A file replaced under the same name while the program was stopped cannot be told
from an edit: it becomes a new revision, and the previous one stays in the Drive history.

The first two-way scan is deliberately conservative:

- Equal files are adopted without another transfer.
- If different local and remote files already have the same path, the remote version is downloaded
  to `.proton-sync-conflicts/<timestamp>/...`.
- If both sides change after the baseline, both versions are kept in the same way.
- A remote delete moves the local version to `.proton-sync-recovery/<timestamp>/...`.
- Safety and temporary folders are never uploaded.

After a conflict, the local version stays at its normal path and is uploaded as a new revision of
the Drive file; the remote version remains in `.proton-sync-conflicts` and in the Drive history.
Until that upload has succeeded, a further Drive edit is copied to `.proton-sync-conflicts` too:
the local version is never replaced by a download. Keep whichever version you want at the normal
path: a later edit is uploaded as usual.

Two-way limits to know:

- Each pass lists the whole remote tree and checks every local file of the mapping. Unchanged files
  are not hashed again, but very large trees (tens of thousands of entries) make passes slow and
  API-heavy; prefer several smaller two-way mappings, or upload-only for large archives.
- A local rename that only changes letter case (`photo.jpg` → `Photo.jpg`) is reverted to the
  Drive spelling on a case-insensitive volume; rename on Drive instead.
- Drive names that the local volume cannot hold apart (differing only by case or Unicode
  normalization) are not synced at all and are reported on the dashboard: rename one of them on
  Drive.
- Two-way deletes always move Drive items to the trash, whatever `remote_delete_behavior` says.

Two-way sync is OpenProtonSync's own beta implementation, built on the official SDK's download
and Drive-event APIs. Upgrading the SDK does not make this sync engine production-stable. Proton
still describes the SDK as not ready for third-party production use; its separate high-level
Sync module is listed as coming soon. See the [SDK upgrade notes](docs/sdk-0.21-upgrade.md) for
upstream changes, compatibility details and validation limits.

## Dashboard language

The web dashboard is available in English and French (**Settings → Language**, saved as
`ui_language`: `"en"` or `"fr"`; French when unset, English for an unknown value). The command line
and the logs stay in English, and so do some messages of the sync engine shown on the dashboard.

If the configuration file is edited by hand into an invalid state (for example overlapping Drive
folders), the running program keeps its previous configuration and shows the reason at the top of
the dashboard until a valid configuration is saved. A settings page left open while the mappings
changed elsewhere refuses to save; reload it and try again.

## Menu bar (macOS, SwiftBar)

With [SwiftBar](https://github.com/swiftbar/SwiftBar), a menu bar icon shows the state at a glance (green: all
good, blinking blue: syncing, orange: paused or to check, red: sign-in failed or blocked files, grey: stopped),
the storage bar, the latest uploads, pause/resume and a link to the dashboard. The plugin expects the program in
`~/.local/bin`. Copy it into a folder of its own, then choose that folder in SwiftBar:

```bash
mkdir -p ~/.config/openprotonsync/swiftbar
cp swiftbar/openprotonsync.sh ~/.config/openprotonsync/swiftbar/
```

## Exclusions

The configurable exclusion list starts empty: OpenProtonSync does not decide which of your regular
folders or files should be skipped. Add only the patterns you want, for example:

```text
node_modules
.npm
.pnpm-store
.yarn/cache
__pycache__
.venv
venv
```

Existing configurations containing exactly the former automatically generated list are cleared on
upgrade. Customized lists are preserved. Your source, dotfiles, and `.git` directory remain included
unless you exclude them yourself. Consider excluding large generated directories when appropriate.

Platform recycle folders such as `#recycle`, `$RECYCLE.BIN`, `.Trash`, and `.Trashes` are always
excluded, including when an older configuration contains an explicitly empty exclusion list.

macOS metadata is always excluded too, in every mode and in both directions: `.DS_Store`,
AppleDouble files (`._*`), `.Spotlight-V100`, `.fseventsd` and `.TemporaryItems`. By the
AppleDouble convention, any name starting with `._` holds the attributes of the file named after
it and is treated as metadata: rename a real file whose name starts with `._` if you want it synced.

- Metadata synced by an older version is left where it is: the Drive copy is neither trashed nor
  downloaded again, and the local copy is never moved to recovery when the Drive copy disappears.
- Unlike your own exclusions, which keep a two-way folder on Drive when you delete it locally,
  metadata does not block folder deletes: a folder deleted locally is trashed on Drive with its
  `.DS_Store`, and a folder deleted on Drive is moved to `.proton-sync-recovery` with the
  `.DS_Store` Finder left in it. A Drive `._name` file with no `name` beside it may be a user file:
  it still keeps its folder on Drive.

Exclusions can be scoped to one selected backup mapping. Patterns are relative globs and apply at
every depth within that mapping:

```bash
openprotonsync config exclude --path /data/photos --add private '*.tmp' '**/*.raw'
openprotonsync config exclude --path /data/photos --list
openprotonsync config exclude --path /data/photos --remove '*.tmp'
```

Use `/` as the path to apply a pattern to every configured backup mapping.

## Protecting the dashboard

The web interface can optionally require a username and password. Open **Settings → Dashboard
security**, enable protection, and enter a username and a password of at least 12 characters. The
setting protects dashboard pages, assets, event streams, and API endpoints.

Only a salted scrypt password hash is stored in the configuration. HTTP Basic credentials are not
encrypted in transit, so place the dashboard behind HTTPS when accessing it over a network.

## Signing in

`openprotonsync auth` asks for your Proton username, password and, if enabled, your two-factor code
(security keys are not supported) and mailbox password. The session is kept in the macOS Keychain.
`openprotonsync auth --logout` removes it from this Mac.

## Troubleshooting

- **Nothing happens after installing a new build:** macOS asks again for Keychain access because the binary
  changed. Answer the dialog (“Always Allow”), then check `openprotonsync status`.
- **“Another instance is already running”:** stop it with `openprotonsync stop`.
- **“Refresh token expired”:** run `openprotonsync auth` again.

## Development

```bash
make install
bun test          # run from the repository root; uses a fake Drive and temporary directories
make pre-commit
make build
```

One upstream test about Windows paths fails on macOS. The Docker, packaging and release automation files of
OpenProtonSync are not kept in this fork; see the [upstream repository](https://github.com/Robje007/OpenProtonSync).

## License

GPL-3.0, like both projects it comes from. See [LICENSE](LICENSE).

---

# Français

[English](#openprotonsync--personal-fork) · **Français**

Un fork d'[OpenProtonSync](https://github.com/Robje007/OpenProtonSync) qui répare la synchronisation double
sens, ajoute un mode **« ajout seul »**, un tableau de bord en français et une barre d'espace. Il synchronise des
dossiers locaux avec Proton Drive.

> **État : à l'essai.** Les tests automatiques utilisent un faux Drive ; un essai sur un vrai compte, avec des
> dossiers jetables, est en cours. Ne lui confiez pas la seule copie de quoi que ce soit. Développé et essayé
> uniquement sur macOS : Docker, Linux et Windows ne sont pas testés dans ce fork. Sans lien avec Proton AG, qui
> juge son SDK pas encore prêt pour un usage tiers en production.

## Merci

Ce fork repose entièrement sur deux projets :

- **[proton-drive-sync](https://github.com/DamianB-BitFlipper/proton-drive-sync)** de
  [Damian Barabonkov](https://github.com/DamianB-BitFlipper) et
  [ses contributeurs](https://github.com/DamianB-BitFlipper/proton-drive-sync/graphs/contributors) : la base
  d'origine de la synchronisation avec Proton Drive.
- **[OpenProtonSync](https://github.com/Robje007/OpenProtonSync)** de [Robje007](https://github.com/Robje007) et
  ses contributeurs : le tableau de bord, les protections, la bêta double sens et l'intégration actuelle du SDK,
  point de départ de ce fork (v1.2.0). S'il vous est utile, vous pouvez
  [soutenir son auteur sur Ko-fi](https://ko-fi.com/robje007).

Merci à vous deux d'avoir partagé votre travail sous GPL-3.0. Signalez les problèmes de ce fork
[ici](https://github.com/kraftpunkapp/OpenProtonSync), pas aux projets d'origine.

## Ce que ce fork change (par rapport à OpenProtonSync v1.2.0)

**Mode « ajout seul » (`upload_add`)**, pour les photos et les archives

- Les nouveautés et modifications sont envoyées ; rien n'est jamais supprimé sur le Drive, même avec des
  suppressions en attente ou un changement de mode.
- Un nouveau fichier qui reprend le nom d'un fichier différent du Drive ne l'écrase pas : l'ancien est d'abord
  renommé `nom (kept date heure).ext`.
- Un dossier Drive utilisé en ajout seul ne peut pas recouvrir celui d'un dossier qui peut supprimer.

**Réparation du double sens**

- Le SDK reçoit le fournisseur d'identifiant d'événement qu'il exige : les changements du Drive arrivent en direct.
- Un échec n'arrête plus les autres dossiers ni la vérification périodique, et s'affiche sur le tableau de bord.
- Une suppression locale est distinguée d'un fichier jamais vu : les suppressions ne sont plus annulées, et une
  version modifiée l'emporte sur une suppression.
- Une version locale pas encore envoyée n'est jamais écrasée par un téléchargement.
- Les suppressions vont toujours dans la corbeille Proton.
- Les particularités de macOS sont prises en compte : majuscules et accents, liens symboliques cassés, dossiers
  démontés.
- Les changements en direct arrivent aussi quand le dossier Drive n'existait pas au premier démarrage.

**Tableau de bord et usage quotidien**

- Anglais et français, au choix dans les réglages.
- Une barre « Espace Proton Drive » (utilisé / libre).
- Exclusion intégrée des fichiers système de macOS (`.DS_Store`, etc.).
- Une configuration refusée s'affiche sur le tableau de bord ; une page de réglages périmée ne peut plus
  transformer sans le dire un ajout seul en miroir.
- La session Proton renouvelée est enregistrée au démarrage, ce qui évite des reconnexions forcées.

**Absent :** aucune protection contre les suppressions massives. En envoi seul et en double sens, vider un dossier
synchronisé le vide aussi sur le Drive (vers la corbeille par défaut).

## Installation (macOS, depuis les sources)

Ce fork ne publie ni paquet ni image Docker.

```bash
brew tap oven-sh/bun && brew install oven-sh/bun/bun
git clone https://github.com/kraftpunkapp/OpenProtonSync.git
cd OpenProtonSync
make install
make build
cp dist/openprotonsync ~/.local/bin/openprotonsync   # un dossier de votre PATH
openprotonsync auth
openprotonsync config sync-dir --add ~/Photos --remote /Sauvegardes/Photos --add-only
openprotonsync start
```

Le tableau de bord est sur `http://localhost:4242`.

## Les trois modes

| Mode                    | Option       | Ce qui se passe                                                                                            |
| ----------------------- | ------------ | ---------------------------------------------------------------------------------------------------------- |
| Envoi seul (par défaut) |              | Ajouts, modifications, déplacements et suppressions du Mac sont envoyés au Drive.                          |
| Ajout seul              | `--add-only` | Ajouts et modifications sont envoyés ; rien n'est supprimé sur le Drive. Un renommage garde les deux noms. |
| Double sens (bêta)      | `--two-way`  | Les changements du Drive sont aussi rapportés sur le Mac.                                                  |

En double sens :

- si les deux côtés ont changé, la version du Mac reste en place et est envoyée ; celle du Drive est copiée dans
  `.proton-sync-conflicts` ;
- une suppression faite sur le Drive déplace la copie du Mac dans `.proton-sync-recovery` ;
- les très grosses arborescences sont lentes : préférez plusieurs petits dossiers ;
- un renommage local qui ne change que les majuscules est annulé : renommez sur le Drive ;
- des noms du Drive que le Mac ne distingue pas (majuscules, accents) ne sont pas synchronisés et sont signalés ;
- en ajout seul, un fichier remplacé sous le même nom pendant que le programme est arrêté devient une nouvelle
  version ; l'ancienne reste dans l'historique du Drive.

## Barre des menus (macOS, SwiftBar)

Avec [SwiftBar](https://github.com/swiftbar/SwiftBar), une icône dans la barre des menus montre l'état d'un coup
d'œil (vert : tout va bien, bleu clignotant : synchro en cours, orange : en pause ou à vérifier, rouge :
connexion impossible ou fichiers bloqués, gris : arrêté), l'espace Drive, les derniers envois, la pause et un
lien vers le tableau de bord. Le plugin attend le programme dans `~/.local/bin`. Copiez-le dans un dossier à
lui, puis choisissez ce dossier dans SwiftBar :

```bash
mkdir -p ~/.config/openprotonsync/swiftbar
cp swiftbar/openprotonsync.sh ~/.config/openprotonsync/swiftbar/
```

## Exclusions

La liste configurable est vide au départ, mais les fichiers système de macOS sont toujours exclus : `.DS_Store`,
`._*`, `.Spotlight-V100`, `.fseventsd`, `.TemporaryItems` (et les corbeilles comme `.Trashes`). Tout nom commençant
par `._` est traité comme tel : renommez un vrai fichier qui commencerait ainsi.

```bash
openprotonsync config exclude --path /chemin/du/dossier --add node_modules '*.tmp'
openprotonsync config exclude --path /chemin/du/dossier --list
```

## En cas de souci

- **Rien ne se passe après une nouvelle compilation :** macOS redemande l'accès au Trousseau, car le programme a
  changé. Répondez à la fenêtre (« Toujours autoriser »), puis vérifiez avec `openprotonsync status`.
- **« Another instance is already running » :** `openprotonsync stop`.
- **« Refresh token expired » :** relancez `openprotonsync auth`.

La ligne de commande, les journaux et certains messages du moteur restent en anglais.

## Licence

GPL-3.0, comme les deux projets dont il est issu. Voir [LICENSE](LICENSE).
