# Configuration reference

All keys below are read from the composition layer (`cordis.patch.yml`) unless marked **hot**: those live in `<DSH_HOME>/memory.json`, are served by the panel's `/api/memory/config` routes and take effect immediately.

| Key | Default | Meaning |
|---|---|---|
| `enabled` **hot** | `true` | Master switch: off means no boot injection and no `memory` skill |
| `memoryDir` **hot** | `~/.memory` | Store directory (`~`, `~\`, `%USERPROFILE%`, `$HOME` expanded) |
| `autoInject` **hot** | `true` | Inject the boot block at session start |
| `deferUntilUserSpeaks` **hot** | `true` | Inject only after the user's first real message |
| `activeSessionOnly` **hot** | `true` | Inject only into the most recently spoken-to session |
| `registerSkill` **hot** | `true` | Register the embedded `memory` skill |
| `recallEnabled` **hot** | `true` | Proactive recall switch |
| `recallIntervalMinMinutes` **hot** | `30` | Lower bound of the random recall interval |
| `recallIntervalMaxMinutes` **hot** | `240` | Upper bound of the random recall interval |
| `recallMaxPerSession` **hot** | `3` | Per-session recall cap |
| `proactiveCooldownSeconds` **hot** | `180` | Shared speech floor against other proactive plugins (`0` = off) |
| `toneGuideEnabled` **hot** | `true` | Inject the context-sensitive tone section after SOUL |
| `toneIntensity` **hot** | `low` | `low` / `medium` / `off` |
| `growthRecapEnabled` **hot** | `true` | Weekly growth recap on the recall channel |
| `growthRecapIntervalDays` **hot** | `7` | Days between growth recaps |
| `disabledWorkspaces` **hot** | `[]` | Session cwd patterns that default to memory off (`~` expanded, path-boundary match, case-insensitive on Windows) |
| `bootSnapshot` **hot** | `live` | `live` re-reads the store every turn; `session` freezes the boot block for the session (mid-session writes apply from the next session) so the prompt-prefix cache stays hit |
| `retrievalEnabled` **hot** | `true` | Also inject the top 2-3 pages related to the latest user message (BM25F, `lib/retrieval.js`); off keeps the fixed boot block alone |
| `bootFiles` | `[SOUL.md, MEMORY.md, index.md]` | Files injected at session start |
| `bootMaxChars` | `12000` | Total boot-block character budget |
| `bootFileBudgets` | — | Per-file caps, e.g. `{ index.md: 3500 }` |
| `trackPageAccess` | `true` | Stamp `last_access` on every page the boot block actually injected |
| `scaffold` | `true` | Create missing store templates (never overwrites) |
| `configFile` | `<DSH_HOME>/memory.json` | Hot config file |
| `sessionStateFile` | `<DSH_HOME>/memory-sessions.json` | Per-session overrides |
| `sessionTtlDays` | `7` | Override lifetime before pruning |
| `digestNudgeEnabled` | `true` | Anti-laziness digest reminder |
| `digestNudgeAfterMinutes` | `120` | Store-unwritten threshold |
| `digestNudgeCooldownMinutes` | `180` | Minimum gap between reminders |
| `digestNudgeMaxPerSession` | `2` | Per-session reminder cap |
| `autoCommit` | `true` | Git auto-commit for the store |
| `autoCommitQuietSeconds` | `60` | Debounce before committing |
| `autoCommitIntervalSeconds` | `60` | Change polling interval |
| `senderScoping` **hot** | `false` | Route boot, retrieval, page-access, digest, and recall per `senderId` (off by default for backward compatibility) |
| `senderDirName` **hot** | `users` | Subdirectory under `memoryDir` holding per-sender stores (`<memoryDir>/<senderDirName>/<senderId>/`) |
| `sharedFiles` **hot** | `[SOUL.md, BOOTSTRAP.md]` | Meta files kept in the global root and shared across all senders (`MEMORY.md` stays per-sender by default to prevent accidental cross-user writes or legacy data leaks) |
| `senderAutoCreate` **hot** | `true` | Auto-create a sender store on first message; when `false`, unknown senders fall back to the global store |
| `senderAliases` **hot** | `{}` | Map raw sender IDs (e.g. platform IDs) to canonical directory IDs (also supports `channel:senderId` keys) |
| `senderGroupMode` **hot** | `skip` | Group-chat policy when `senderScoping: true`: `skip` (default, avoids shared-session history leakage), `global` (use global store), or `sender` (route per sender) |
| `unknownSenderMode` **hot** | `global` | Policy when `senderId` is missing/invalid/unknown: `global` (default fallback) or `skip` (stay silent instead of risking global pollution) |
| `senderNamespaceByChannel` **hot** | `false` | Prefix sender directories with channel (`users/<channel>_<senderId>/`) to avoid cross-channel ID collisions |

## Per-sender scoping & migration

When `senderScoping: true`, the plugin extracts `senderId` (plus optional `channel` / `conversationType` / `chatId`) from structured message fields (`source.*`, `senderId`, `sender.id`, `metadata.*`) or leading `dsh-im` `<dsh_im_source>` JSON blocks. Concurrent IM sessions automatically bypass `activeSessionOnly` so parallel DMs do not mute each other. Messages without a valid `senderId` (or unknown senders when `senderAutoCreate: false`) follow `unknownSenderMode`, and global reads exclude `senderDirName/`.

Recommended config for trusted multi-user DMs via `dsh-im` (`<DSH_HOME>/memory.json`):

```json
{
  "senderScoping": true,
  "senderGroupMode": "skip",
  "unknownSenderMode": "skip",
  "senderNamespaceByChannel": true,
  "senderAliases": {
    "feishu:ou_xxx": "bowie",
    "wecom:bowie": "bowie"
  }
}
```

Migrate an existing single-store memory directory to a sender store with the CLI:

```sh
dsh-memory migrate-sender alice --dry-run   # preview copy plan
dsh-memory migrate-sender alice --copy      # copy private data, keep original
dsh-memory migrate-sender alice --move      # move private data (incl. MEMORY.md), leave shared SOUL/BOOTSTRAP + clean global fallback
dsh-memory senders                          # list sender stores
dsh-memory --sender alice lint              # operate on alice's store
```

## Settings panel

Eighteen **hot** keys are editable under **Settings → Memory** and apply immediately: `enabled`, `memoryDir`, `autoInject`, `bootSnapshot`, `deferUntilUserSpeaks`, `activeSessionOnly`, `registerSkill`, `recallEnabled`, `recallIntervalMinMinutes`, `recallIntervalMaxMinutes`, `recallMaxPerSession`, `proactiveCooldownSeconds`, `toneGuideEnabled`, `toneIntensity`, `growthRecapEnabled`, `growthRecapIntervalDays`, `disabledWorkspaces`, `retrievalEnabled`. Changing `memoryDir` scaffolds the new store automatically (when `scaffold: true`). Everything else is composition-layer and needs a restart.

The panel also has a **Review now** button (a control, not a setting): it sends one growth recap immediately, still respecting the shared speech floor, and reports the outcome (sending / sent / deferred / session busy / no content / disabled / failed) for 5 seconds.

![Memory settings panel](../assets/settings-panel.png)

## Overriding a composition key

Write an **id override entry without `insert`** in your profile's `cordis.patch.yml`:

```yaml
- id: dsh-memory
  config:
    bootMaxChars: 12000
```

> Never hand-write `- insert: {id: dsh-memory, ...}`: that duplicates the bundle manifest's automatic mount and the whole profile fails to start with `duplicate loader entry id "dsh-memory"`.

## Boot budget allocation

`bootMaxChars` is a total budget, allocated per file:

1. files with a `bootFileBudgets` entry take their allowance first;
2. the rest share the remainder equally, capped by each file's real size (a short file returns its unused allowance to the pool);
3. the pool tops up files that still have content left (up to 2× the equal share): **`index.md` first**, then by descending size.

When every file fits inside its equal share this is byte-for-byte the old even-split rule. Treat `index.md` as a routing table, not a summary table — it is injected in full.

> **How is the "currently active session" decided?** The host has no "focused session" signal, so the plugin uses "the live root agent that most recently received a real user message" as a proxy. Switching away without sending a message is invisible to the host.

## Compatibility

`package.json` declares `engines.dsh: "^0.2.1-rc.5 || ^0.2.2-rc.2"` and the host enforces it with `semver.satisfies(..., { includePrerelease: true })` — `^0.2.1` or `>=0.2.0` do **not** match the prerelease. The `locale` service (0.11+) and session projections (0.12+) are load-bearing. On older hosts the gate refuses the plugin instead of running it half-broken; at runtime a missing projection degrades gracefully.

## Language

The panel and its sidebar label follow DSH's own language setting (**Settings → General → Language**) and switch live: Chinese shows 「记忆」, English shows "Memory". The dashboard's check labels and details are rebuilt client-side from locale-neutral data; user content (page titles, `log.md`) and the CLI's Chinese output are content, not UI copy.
