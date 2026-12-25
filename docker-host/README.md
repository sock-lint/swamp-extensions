# @lint/docker-host

A swamp model that discovers docker containers running **inside LXCs on a
Proxmox cluster** without requiring an agent inside the LXC. SSHes to each
PVE node and uses `pct exec <vmid> -- docker ps` to enumerate containers on
every LXC tagged `docker` in the Proxmox cluster.

Useful when you have docker workloads distributed across many LXCs — Portainer
edge agents work too, but this model needs zero install inside the guests.

Methods:

- **`sync`** — for every node in the cluster inventory, ssh to it, then for
  every LXC marked with the `docker` tag, run `pct exec <vmid> -- docker ps
  --format json` and `docker inspect` per container. Emits `inventory` (every
  container's host, vmid, image, state, labels, mounts) and `summary` (counts
  per host + total).

- **`autoheal`** — same fan-out, but acts: restart containers whose docker
  healthcheck reports unhealthy (the docker-autoheal pattern, agentless).
  Dry-run by default (`apply: true` to act). Guardrails:
  - **deny list** — substrings matched against container name and image;
    default covers stateful/critical (DBs, auth, plex, nginx, …) plus
    network providers (gluetun/wireguard/tailscale/vpn) whose restart
    silently severs containers joined via `network_mode: container:…`
  - **min-uptime gate** — an unhealthy verdict from a container up less than
    `minUptimeMinutes` (default 10) is not trusted yet
  - **cooldown + sticky give-up ledger** — at most one restart per container
    per `healCooldownMinutes` (default 30); after `maxHealsPerDay` (default 3)
    restarts in a trailing 24h window it stops restarting and escalates, and
    the give-up is *sticky* until the container is observed recovered — no
    quiet resumption of a restart campaign the next day
  - **per-run cap** — `maxHealsPerRun` (default 3)
  - **mass-unhealthy circuit breaker** — more than `massUnhealthyThreshold`
    (default 8) unhealthy containers fleet-wide means host-level trouble
    (storage stall, OOM): restart nothing, escalate once
  - **crash loops are report-only** — a `restarting` container is already
    being restarted by docker; autoheal reports it instead of piling on
  - **`excludeHealHosts`** — LXCs whose containers another supervisor owns
    (e.g. Coolify) are never touched
  - **command deadlines** — every remote exec is bounded (a wedged guest
    cannot hang the run or the model lock)
  - optional **Discord webhook** — posts actions/escalations; quiet runs are
    silent and repeat escalations are suppressed for 24h per container

  Ledger state (cooldown / give-up / suppression) is **self-read** from the
  model's own latest `heal_ledger` — no CEL wiring, no bootstrap step needed.
  Set `selfModelName` to your instance name if it isn't the default.

## Install

```bash
swamp extension pull @lint/docker-host
```

You'll typically chain this after `@keeb/proxmox` (cluster sync) — its output
gives you the node list + docker-tagged LXC inventory.

## Create an instance

```bash
swamp model create @lint/docker-host fleet \
  --global-arg "nodeIpMap=$(jq -nc '
    {
      "pve1":"192.168.4.11",
      "pve2":"192.168.4.12"
    }')" \
  --global-arg "cluster={{ data.latest('@keeb/proxmox', 'cluster') }}" \
  --global-arg sshUser=root \
  --global-arg instanceLabel=fleet
```

`nodeIpMap` maps PVE node names to their SSH-reachable IPs; `cluster` is the
proxmox cluster resource (or any object with a list of LXCs and their tags).

## Snapshot the fleet

```bash
swamp model method run fleet sync
swamp data get summary --json | jq '.totalContainers, .byHost'
```

## Wiring downstream

The intended consumer is `@lint/image-updates`, which reads the inventory
to compare each container's image digest against the upstream registry.

## Resources

| Resource      | Lifetime | Description                                                |
| ------------- | -------- | ---------------------------------------------------------- |
| `inventory`   | infinite | Per-container details: host, vmid, image, state, labels.   |
| `summary`     | infinite | Per-host container count, total, unique image count.       |
| `heal_log`    | infinite | Per-run autoheal decisions + outcomes (dry-run or applied). |
| `heal_ledger` | infinite | Restart history per container — cooldown/give-up state.    |

## Auth

SSH key auth to each PVE node. Distribute your public key to every PVE
`~/.ssh/authorized_keys` before running.

## Compatibility

Tested against Proxmox VE 8.x with docker installed inside LXCs (privileged
or unprivileged both work as long as docker is functional). Transport is
`ssh` via `Deno.Command`.

## License

MIT — see [LICENSE.txt](./LICENSE.txt).
