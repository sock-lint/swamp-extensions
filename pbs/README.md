# @lint/pbs

A swamp model that wraps the [Proxmox Backup Server](https://www.proxmox.com/en/proxmox-backup-server)
API. Classifies every guest in a PBS datastore as **fresh**, **stale**, or
**missing** against a configurable freshness threshold.

Single method:

- **`check`** — read the newest snapshot per backup group from
  `/api2/json/admin/datastore/<store>/groups` and classify each guest:
  - `fresh` — newest snapshot is within `freshHours` (default 28)
  - `stale` — older than that
  - `missing` — no snapshot found at all

Emits `summary` (counts per bucket) and `status` (per-guest details).

## Install

```bash
swamp extension pull @lint/pbs
```

## Create an instance

```bash
swamp model create @lint/pbs backup \
  --global-arg pbsBaseUrl=https://192.168.4.40:8007 \
  --global-arg 'pbsTokenId=${{ vault.get(pbs, token_id) }}' \
  --global-arg 'pbsTokenSecret=${{ vault.get(pbs, token_secret) }}' \
  --global-arg datastore=synology-backups
```

`pbsTokenId` is the `user@realm!token-name` identifier and `pbsTokenSecret`
is its secret value. Keep both in the vault.

## Run the check

```bash
swamp model method run backup check --stdin < check-input.json
swamp data get backup summary --json | jq '.content | {freshCount, staleCount, missingCount}'
```

`check-input.json` takes a `clusterInventory` object with one entry in
`summaries` (`qemuCount`, `lxcCount`, `timestamp`) and the matching `guests`
(`kind`, `vmid`, `name`, `status`, `timestamp`). In a workflow, scope both
queries to the inventory step and current workflow run. Counts and timestamps
must agree, and guest VMIDs must be unique.

Existing callers with `pveBaseUrl`, `pveTicket`, and `pveCsrfToken` can still
run `check` without an inventory input.

## Resources

| Resource  | Lifetime | Description                                                |
| --------- | -------- | ---------------------------------------------------------- |
| `summary` | infinite | Guest counts by classification and datastore usage.        |
| `status`  | infinite | Per-guest classification and orphaned backup groups.        |

## Compatibility

Tested against PBS 3.x. Uses the `/api2/json/admin/datastore/*/groups`
surface. Transport is `curl` via `Deno.Command` with `-k` (PBS often runs
with a self-signed cert in homelabs). If your PBS is fronted by a real cert,
that's harmless; if not, the model would otherwise refuse to connect.

## License

MIT — see [LICENSE.txt](./LICENSE.txt).
