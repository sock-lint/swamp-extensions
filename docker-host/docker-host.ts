/**
 * `@lint/docker-host` — agentless docker container discovery + autoheal
 * across LXCs on a Proxmox cluster.
 *
 * Methods:
 *
 *   - `sync` — read a cluster snapshot, iterate every LXC tagged `docker`,
 *     ssh to its hosting PVE node, `pct exec <vmid> -- docker ps`. Emits
 *     `inventory` (per-container) and `summary` (counts per host).
 *
 *   - `autoheal` — same fan-out, but acts: restart containers whose
 *     healthcheck reports unhealthy. Guardrails mirror @homelab/image-updater:
 *     dry-run by default, deny list for stateful/critical containers,
 *     per-run cap, per-container cooldown + 24h escalation ledger (sticky
 *     give-up until observed recovery), a fleet-level mass-unhealthy circuit
 *     breaker, and a Discord embed when something was actually done (or given
 *     up on). Crash-looping containers (docker already restarting them) are
 *     reported, never restarted — another restart wouldn't change the loop.
 *     Ledger state is self-read from the model's own latest `heal_ledger`
 *     data; callers never need to wire it in (and a bare manual run can't
 *     wipe it).
 *
 * NOTE on shell safety: commands pass through `ssh <node> pct exec … sh -c "<cmd>"`,
 * so the PVE node's shell expands `$(...)`/`$var` BEFORE the guest sees the
 * command. Any script that needs `$` must go through pveExecShellSafe (base64
 * wrap) so it reaches the guest expansion-inert.
 */
import { z } from "npm:zod@4";

const GlobalArgsSchema = z.object({
  nodeIpMap: z.any().describe(
    "Map of PVE node name → IP. Pass as JSON: " +
      '\'{"proxmox-1":"192.168.4.31","proxmox-2":"192.168.4.32","proxmox-3":"192.168.4.33","proxmox-4":"192.168.4.34","proxmox-5":"192.168.4.35"}\'.',
  ),
  sshUser: z.string().default("root"),
  identityFile: z.string().default("/root/.ssh/id_ed25519"),
  clusterModelName: z.string().default("cluster")
    .describe(
      "Cluster model to read guest tags from; we filter to LXCs tagged 'docker'.",
    ),
  filterTag: z.string().default("docker")
    .describe("Cluster guest tag to consider as docker hosts"),
  // --- autoheal ---
  selfModelName: z.string().default("docker-hosts")
    .describe(
      "This instance's own name — used to self-read the latest heal_ledger via the swamp CLI.",
    ),
  excludeHealHosts: z.any().optional().describe(
    "LXC names autoheal must never touch (JSON array). For hosts whose containers " +
      "are supervised by another system (e.g. Coolify) — two healers fighting over " +
      "the same container is worse than none. Discovery (sync) still covers them.",
  ),
  denyHealPatterns: z.any().optional().describe(
    "Substrings: if any matches a container name or image, autoheal will not restart it. " +
      "Default covers stateful/critical services and network providers whose restart " +
      "silently breaks dependent containers (gluetun-style VPN sidecars). " +
      "Pass as JSON array to override.",
  ),
  healCooldownMinutes: z.number().default(30)
    .describe("Minimum gap between autoheal restarts of the same container"),
  maxHealsPerDay: z.number().default(3)
    .describe(
      "Per-container: restarts in a trailing 24h window before autoheal gives up and escalates instead",
    ),
  maxHealsPerRun: z.number().default(3)
    .describe(
      "Global per-run restart cap. Mass-unhealthy usually means host-level trouble (Ceph stall, OOM) — a restart storm makes it worse.",
    ),
  massUnhealthyThreshold: z.number().default(8)
    .describe(
      "Circuit breaker: if MORE than this many containers are unhealthy fleet-wide, restart nothing and escalate once — that's host-level trouble, not container trouble.",
    ),
  minUptimeMinutes: z.number().default(10)
    .describe(
      "Container must have been up this long before 'unhealthy' is trusted — lets slow starters and generous start_periods settle",
    ),
  healWaitTimeoutSec: z.number().default(120)
    .describe(
      "How long to wait after a restart for running+healthy before flagging still_unhealthy",
    ),
  discordWebhookUrl: z.string().nullable().default(null).describe(
    "Discord webhook for autoheal actions/escalations (vault-resolved). null = no posts.",
  ),
  discordUsername: z.string().default("docker-autoheal")
    .describe("Bot name shown on Discord posts"),
});

const ContainerSchema = z.object({
  hostName: z.string().describe("The LXC's name, e.g. 'media-docker'"),
  hostVmid: z.number(),
  hostNode: z.string(),
  containerId: z.string(),
  name: z.string(),
  image: z.string(),
  state: z.string(),
  status: z.string(),
  composeProject: z.string().optional(),
  composeService: z.string().optional(),
  ports: z.string().optional(),
  created: z.string().optional(),
});

const HostSummarySchema = z.object({
  name: z.string(),
  vmid: z.number(),
  node: z.string(),
  reachable: z.boolean(),
  containerCount: z.number(),
  runningCount: z.number(),
  error: z.string().optional(),
});

const InventorySchema = z.object({
  fetchedAt: z.iso.datetime(),
  hosts: z.array(HostSummarySchema),
  containers: z.array(ContainerSchema),
});

const SummarySchema = z.object({
  fetchedAt: z.iso.datetime(),
  hostsScanned: z.number(),
  hostsReachable: z.number(),
  totalContainers: z.number(),
  runningContainers: z.number(),
  byHost: z.array(z.object({
    host: z.string(),
    running: z.number(),
    total: z.number(),
  })),
});

// --- autoheal schemas ---

/** Every decision the autoheal gate chain can produce, in gate order. */
export const HEAL_DECISIONS = [
  "skipped_by_user",
  "skipped_by_denylist",
  "skipped_min_uptime",
  "gave_up",
  "skipped_cooldown",
  "skipped_over_cap",
  "skipped_mass_unhealthy",
  "would_heal",
  "healed",
  "still_unhealthy",
  "failed_restart",
  "crash_loop",
  "error",
] as const;
/** One decision from {@linkcode HEAL_DECISIONS}. */
export type HealDecision = (typeof HEAL_DECISIONS)[number];

const HealActionSchema = z.object({
  hostName: z.string(),
  hostVmid: z.number(),
  hostNode: z.string(),
  containerName: z.string(),
  containerId: z.string().optional(),
  image: z.string().optional(),
  composeProject: z.string().optional(),
  composeService: z.string().optional(),
  healthStatus: z.string().describe('"unhealthy" | "restarting" | "unknown"'),
  restartCount: z.number().optional().describe(
    "docker's own RestartCount at inspect time",
  ),
  uptimeMinutes: z.number().optional(),
  healsInLast24h: z.number().describe(
    "autoheal restarts of this container in the trailing 24h (including this run's, for healed/still_unhealthy)",
  ),
  decision: z.enum(HEAL_DECISIONS),
  errorMessage: z.string().optional(),
  restartDurationMs: z.number().optional(),
});

/** A single per-container autoheal decision + outcome, as stored in `heal_log`. */
export interface HealAction {
  /** Name of the LXC hosting the container. */
  hostName: string;
  /** Proxmox vmid of the hosting LXC. */
  hostVmid: number;
  /** PVE node the LXC runs on. */
  hostNode: string;
  /** Docker container name. */
  containerName: string;
  /** Docker container id, when known. */
  containerId?: string;
  /** Image reference, when known. */
  image?: string;
  /** Compose project label, when compose-managed. */
  composeProject?: string;
  /** Compose service label, when compose-managed. */
  composeService?: string;
  /** Condition at inspect time: "unhealthy" | "restarting" | "unknown". */
  healthStatus: string;
  /** Docker's own RestartCount at inspect time. */
  restartCount?: number;
  /** Container uptime at decision time, in minutes. */
  uptimeMinutes?: number;
  /** Autoheal restarts of this container in the trailing 24h (including this run's). */
  healsInLast24h: number;
  /** Outcome of the gate chain / execution. */
  decision: HealDecision;
  /** Human explanation for skips, give-ups, and failures. */
  errorMessage?: string;
  /** Wall time of the `docker restart` call, when one was made. */
  restartDurationMs?: number;
}

const HealLogSchema = z.object({
  ranAt: z.iso.datetime(),
  mode: z.enum(["dry_run", "applied"]),
  hostsScanned: z.number(),
  hostsReachable: z.number(),
  suspectCount: z.number().describe(
    "containers confirmed unhealthy or crash-looping at inspect time",
  ),
  stoodDown: z.boolean().describe(
    "true when the mass-unhealthy circuit breaker tripped",
  ),
  healedCount: z.number(),
  stillUnhealthyCount: z.number(),
  failedCount: z.number(),
  gaveUpCount: z.number(),
  crashLoopCount: z.number(),
  skippedCount: z.number(),
  wouldHealCount: z.number(),
  actions: z.array(HealActionSchema),
  notify: z.object({
    attempted: z.boolean(),
    httpStatus: z.number().optional(),
    reason: z.string().optional(),
  }),
});

const HealLedgerEntrySchema = z.object({
  key: z.string().describe(
    '"<hostName>:<containerName>" (":: mass ::"-style sentinel keys carry fleet-level suppression marks)',
  ),
  restarts: z.array(z.iso.datetime())
    .describe(
      "autoheal restarts of this container, pruned to a trailing 24h window",
    ),
  notifiedAt: z.iso.datetime().optional()
    .describe(
      "last Discord post about a report-only finding (gave_up/crash_loop/error) for this key — repeats are suppressed for 24h",
    ),
  gaveUpAt: z.iso.datetime().optional()
    .describe(
      "set when autoheal gave up on this container; sticky until the container is observed recovered (absent from the problem set on a reachable host)",
    ),
});

const HealLedgerSchema = z.object({
  updatedAt: z.iso.datetime(),
  entries: z.array(HealLedgerEntrySchema),
});

/**
 * Default deny list: stateful/critical containers autoheal must not restart,
 * plus network providers (VPN sidecars, meshes) whose restart silently severs
 * the networking of containers joined to them via `network_mode: container:…`.
 * Same taxonomy as `@homelab/image-updater`'s update deny list.
 */
export const DEFAULT_HEAL_DENY = [
  "postgres",
  "postgresql",
  "mariadb",
  "mysql",
  "mssql",
  "redis",
  "vaultwarden",
  "bitwarden",
  "authentik",
  "plex",
  "crowdsec",
  "nginx",
  "gluetun",
  "wireguard",
  "tailscale",
  "vpn",
];

/** Docker's allowed container-name charset — anything else never reaches a shell. */
export const CONTAINER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** Ledger sentinel key for fleet-level (not per-container) suppression marks. */
export const MASS_UNHEALTHY_KEY = ":: mass-unhealthy ::";

const DAY_MS = 24 * 60 * 60 * 1000;

async function pveExec(
  nodeIp: string,
  sshUser: string,
  identityFile: string,
  vmid: number,
  innerCmd: string,
  timeoutMs = 120_000,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const args = [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-i",
    identityFile,
    `${sshUser}@${nodeIp}`,
    `pct exec ${vmid} -- sh -c ${JSON.stringify(innerCmd)}`,
  ];
  try {
    const cmd = new Deno.Command("ssh", {
      args,
      stdout: "piped",
      stderr: "piped",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const { code, stdout, stderr } = await cmd.output();
    return {
      ok: code === 0,
      stdout: new TextDecoder().decode(stdout),
      stderr: new TextDecoder().decode(stderr),
    };
  } catch (e) {
    // AbortSignal fired (wedged guest / dead node) or spawn failed. A hung
    // ssh must never hold the per-model lock past the next scheduled run.
    return {
      ok: false,
      stdout: "",
      stderr: `command aborted after ${Math.round(timeoutMs / 1000)}s: ${
        String(e).slice(0, 160)
      }`,
    };
  }
}

function toBase64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/**
 * Run a script inside the guest with NO shell expansion on the PVE node.
 * The script travels base64-encoded (expansion-inert through the node's
 * shell) and is decoded + executed by the guest's own sh. Required for
 * anything containing `$` — see the header note.
 */
async function pveExecShellSafe(
  nodeIp: string,
  sshUser: string,
  identityFile: string,
  vmid: number,
  script: string,
  timeoutMs = 120_000,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return await pveExec(
    nodeIp,
    sshUser,
    identityFile,
    vmid,
    `echo ${toBase64(script)} | base64 -d | sh`,
    timeoutMs,
  );
}

async function listDockerGuestsFromCluster(
  modelName: string,
  filterTag: string,
) {
  // Use the swamp CLI to enumerate cluster data, then filter to LXCs with the filterTag.
  const list = await new Deno.Command("swamp", {
    args: ["data", "list", modelName, "--json"],
    stdout: "piped",
    stderr: "piped",
  }).output();
  const data = JSON.parse(new TextDecoder().decode(list.stdout));
  const names: string[] = (data.groups ?? [])
    // deno-lint-ignore no-explicit-any
    .flatMap((g: any) => g.items ?? [])
    // deno-lint-ignore no-explicit-any
    .map((i: any) => i.name as string)
    .filter((n: string) => /^lxc-/.test(n));
  const guests: {
    name: string;
    vmid: number;
    node: string;
    status: string;
    tags: string;
  }[] = [];
  for (const n of names) {
    const r = await new Deno.Command("swamp", {
      args: ["data", "get", modelName, n, "--json"],
      stdout: "piped",
      stderr: "piped",
    }).output();
    const c = JSON.parse(new TextDecoder().decode(r.stdout))?.content;
    if (!c) continue;
    const tags: string = c.tags ?? "";
    if (!tags.split(";").map((t: string) => t.trim()).includes(filterTag)) {
      continue;
    }
    if (c.status !== "running") continue;
    guests.push({
      name: c.name,
      vmid: c.vmid,
      node: c.node,
      status: c.status,
      tags,
    });
  }
  return guests;
}

/**
 * Self-read this instance's latest heal_ledger via the swamp CLI (read-only;
 * same pattern as the cluster read above). Returns null when no ledger data
 * exists yet — the very first run starts from an empty ledger, no bootstrap
 * step required.
 */
async function readOwnLedger(selfModelName: string): Promise<unknown | null> {
  try {
    const r = await new Deno.Command("swamp", {
      args: ["data", "get", selfModelName, "heal_ledger", "--json"],
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (r.code !== 0) return null;
    return JSON.parse(new TextDecoder().decode(r.stdout))?.content ?? null;
  } catch (_e) {
    return null;
  }
}

// --- autoheal pure logic (unit-tested in docker_host_test.ts) ---

/**
 * Tolerant list-arg parsing: real array → as-is; JSON-string array → parsed;
 * a plain non-empty string → single-element list (fail-SAFE: a YAML scalar
 * where a list was meant must not silently disable an exclusion); else
 * fallback.
 */
export function parseListArg(raw: unknown, fallback: string[]): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === "string") {
    const s = raw.trim();
    if (s.startsWith("[")) {
      try {
        const parsed = JSON.parse(s);
        if (Array.isArray(parsed)) return parsed.map(String);
      } catch { /* fall through to plain-string handling */ }
    }
    if (s.length > 0) return [s];
  }
  return fallback;
}

/** Is this `docker ps` row worth a closer look (docker inspect)? */
export function isSuspect(state: string, status: string): boolean {
  if (state === "restarting") return true;
  return state === "running" && status.includes("(unhealthy)");
}

/** Keep only ISO timestamps within the trailing window ending at nowMs. */
export function pruneIsoTimestamps(
  timestamps: string[],
  nowMs: number,
  windowMs: number,
): string[] {
  return timestamps.filter((t) => {
    const ms = Date.parse(t);
    return !Number.isNaN(ms) && nowMs - ms < windowMs;
  });
}

/** Parsed, pruned ledger state as consumed by the gate chain. */
export interface LedgerState {
  /** Per-key autoheal restart timestamps within the trailing 24h. */
  restartsByKey: Map<string, string[]>;
  /** Per-key last report-only Discord post (24h repeat suppression). */
  notifiedAtByKey: Map<string, string>;
  /** Keys autoheal has given up on — sticky until observed recovery. */
  gaveUpByKey: Map<string, string>;
}

/**
 * Parse a prior heal_ledger (object, JSON string, or garbage → empty),
 * pruning restarts and notification marks to the trailing 24h. Give-up
 * marks are NOT time-pruned — they clear only on observed recovery
 * ({@linkcode clearRecoveredGiveUps}).
 */
export function parseLedger(raw: unknown, nowMs: number): LedgerState {
  const restartsByKey = new Map<string, string[]>();
  const notifiedAtByKey = new Map<string, string>();
  const gaveUpByKey = new Map<string, string>();
  // deno-lint-ignore no-explicit-any
  let obj: any = raw;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      obj = null;
    }
  }
  if (obj && Array.isArray(obj.entries)) {
    for (const e of obj.entries) {
      if (typeof e?.key !== "string") continue;
      const restarts = Array.isArray(e.restarts)
        ? e.restarts.filter((t: unknown) => typeof t === "string")
        : [];
      const pruned = pruneIsoTimestamps(restarts, nowMs, DAY_MS);
      if (pruned.length) restartsByKey.set(e.key, pruned);
      if (
        typeof e.notifiedAt === "string" &&
        !Number.isNaN(Date.parse(e.notifiedAt)) &&
        nowMs - Date.parse(e.notifiedAt) < DAY_MS
      ) {
        notifiedAtByKey.set(e.key, e.notifiedAt);
      }
      if (
        typeof e.gaveUpAt === "string" && !Number.isNaN(Date.parse(e.gaveUpAt))
      ) {
        gaveUpByKey.set(e.key, e.gaveUpAt);
      }
    }
  }
  return { restartsByKey, notifiedAtByKey, gaveUpByKey };
}

/**
 * Serialize ledger state back to the stored form (sorted, empty entries
 * dropped). Used both for the write and for change detection.
 */
export function serializeLedger(
  state: LedgerState,
  nowMs: number,
): {
  key: string;
  restarts: string[];
  notifiedAt?: string;
  gaveUpAt?: string;
}[] {
  const keys = new Set([
    ...state.restartsByKey.keys(),
    ...state.notifiedAtByKey.keys(),
    ...state.gaveUpByKey.keys(),
  ]);
  return [...keys].sort().map((key) => ({
    key,
    restarts: pruneIsoTimestamps(
      state.restartsByKey.get(key) ?? [],
      nowMs,
      DAY_MS,
    ),
    notifiedAt: state.notifiedAtByKey.get(key),
    gaveUpAt: state.gaveUpByKey.get(key),
  })).filter((e) => e.restarts.length > 0 || e.notifiedAt || e.gaveUpAt);
}

/**
 * Clear sticky give-up marks for containers observed recovered: their host
 * was scanned successfully this run AND they no longer appear in the problem
 * set. Keys on unreachable/excluded hosts are left untouched — absence of
 * evidence there is not recovery. Sentinel keys (no "host:" shape match
 * against reachable hosts) are also left untouched. Returns a new map.
 */
export function clearRecoveredGiveUps(
  gaveUpByKey: Map<string, string>,
  problemKeys: Set<string>,
  reachableHosts: Set<string>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, at] of gaveUpByKey) {
    const host = key.split(":")[0];
    if (problemKeys.has(key) || !reachableHosts.has(host)) out.set(key, at);
    // else: host was scanned, container no longer a problem → recovered, drop.
  }
  return out;
}

/** A container confirmed (via `docker inspect`) as unhealthy or crash-looping. */
export interface HealCandidate {
  /** Name of the LXC hosting the container. */
  hostName: string;
  /** Proxmox vmid of the hosting LXC. */
  hostVmid: number;
  /** PVE node the LXC runs on. */
  hostNode: string;
  /** Docker container name (validated against {@linkcode CONTAINER_NAME_RE}). */
  containerName: string;
  /** Docker container id, when known. */
  containerId?: string;
  /** Image reference from `docker inspect .Config.Image`. */
  image?: string;
  /** Compose project label, when compose-managed. */
  composeProject?: string;
  /** Compose service label, when compose-managed. */
  composeService?: string;
  /** Confirmed condition: healthcheck-unhealthy, or docker restart-looping. */
  healthStatus: "unhealthy" | "restarting";
  /** Docker's own RestartCount at inspect time. */
  restartCount?: number;
  /** ISO start time from `docker inspect .State.StartedAt`. */
  startedAt?: string;
}

/** Guardrail configuration consumed by {@linkcode planHeals}. */
export interface HealGates {
  /** Container names spared for this run only. */
  skipContainers: Set<string>;
  /** Lowercased substrings matched against container name and image. */
  denyPatterns: string[];
  /** Minimum gap between autoheal restarts of the same container. */
  cooldownMinutes: number;
  /** Per-container restarts in a trailing 24h window before giving up. */
  maxHealsPerDay: number;
  /** Global per-run restart cap; 0 disables the cap. */
  maxHealsPerRun: number;
  /** Minimum container uptime before an unhealthy verdict is trusted. */
  minUptimeMinutes: number;
}

/** {@linkcode planHeals} output: one gate decision per candidate. */
export interface PlannedHeal {
  /** The candidate this decision is about. */
  candidate: HealCandidate;
  /** Outcome of the gate chain (pre-execution: never healed/failed). */
  decision: HealDecision;
  /** Human explanation for skip/give-up/report decisions. */
  errorMessage?: string;
  /** Prior autoheal restarts of this container in the trailing 24h. */
  healsInLast24h: number;
  /** Container uptime at decision time; undefined when StartedAt is unknown. */
  uptimeMinutes?: number;
}

/**
 * Gate every confirmed candidate. Order: crash loops are report-only and
 * bypass gates; for unhealthy containers: user skip → deny list → min
 * uptime → sticky give-up → give-up (24h cap) → cooldown → per-run cap →
 * would_heal. `ledger` must already be pruned (see {@linkcode parseLedger}).
 */
export function planHeals(
  candidates: HealCandidate[],
  ledger: Pick<LedgerState, "restartsByKey" | "gaveUpByKey">,
  gates: HealGates,
  nowMs: number,
): PlannedHeal[] {
  const out: PlannedHeal[] = [];
  let attempts = 0;
  for (const c of candidates) {
    const key = `${c.hostName}:${c.containerName}`;
    const priorRestarts = ledger.restartsByKey.get(key) ?? [];
    const healsInLast24h = priorRestarts.length;
    const startedMs = c.startedAt ? Date.parse(c.startedAt) : NaN;
    const uptimeMinutes = Number.isNaN(startedMs)
      ? undefined
      : Math.max(0, Math.floor((nowMs - startedMs) / 60000));
    const base = { candidate: c, healsInLast24h, uptimeMinutes };

    if (c.healthStatus === "restarting") {
      out.push({
        ...base,
        decision: "crash_loop",
        errorMessage:
          `restart-looping (docker RestartCount ${c.restartCount ?? "?"}) — ` +
          "restarting it again would not change the loop; needs a human",
      });
      continue;
    }
    if (gates.skipContainers.has(c.containerName)) {
      out.push({ ...base, decision: "skipped_by_user" });
      continue;
    }
    const nameL = c.containerName.toLowerCase();
    const imageL = (c.image ?? "").toLowerCase();
    const denyHit = gates.denyPatterns.find((p) =>
      nameL.includes(p) || imageL.includes(p)
    );
    if (denyHit) {
      out.push({
        ...base,
        decision: "skipped_by_denylist",
        errorMessage: `matches deny pattern "${denyHit}"`,
      });
      continue;
    }
    if (uptimeMinutes !== undefined && uptimeMinutes < gates.minUptimeMinutes) {
      out.push({
        ...base,
        decision: "skipped_min_uptime",
        errorMessage:
          `up only ${uptimeMinutes}m; trusting an unhealthy verdict needs ${gates.minUptimeMinutes}m`,
      });
      continue;
    }
    if (ledger.gaveUpByKey.has(key)) {
      out.push({
        ...base,
        decision: "gave_up",
        errorMessage: `gave up on ${
          ledger.gaveUpByKey.get(key)
        } and it has not recovered since — needs a human`,
      });
      continue;
    }
    if (healsInLast24h >= gates.maxHealsPerDay) {
      out.push({
        ...base,
        decision: "gave_up",
        errorMessage:
          `${healsInLast24h} autoheal restarts in 24h didn't stick — needs a human`,
      });
      continue;
    }
    const lastRestartMs = priorRestarts.length
      ? Math.max(...priorRestarts.map((t) => Date.parse(t)))
      : undefined;
    if (
      lastRestartMs !== undefined &&
      nowMs - lastRestartMs < gates.cooldownMinutes * 60000
    ) {
      const agoMin = Math.floor((nowMs - lastRestartMs) / 60000);
      out.push({
        ...base,
        decision: "skipped_cooldown",
        errorMessage:
          `last autoheal restart ${agoMin}m ago; cooldown is ${gates.cooldownMinutes}m`,
      });
      continue;
    }
    if (gates.maxHealsPerRun > 0 && attempts >= gates.maxHealsPerRun) {
      out.push({ ...base, decision: "skipped_over_cap" });
      continue;
    }
    attempts += 1;
    out.push({ ...base, decision: "would_heal" });
  }
  return out;
}

/** One human line per action for the Discord embed. */
export function healOutcomeLine(a: HealAction): string {
  switch (a.decision) {
    case "healed":
      return `restarted → healthy again` +
        (a.healsInLast24h > 1 ? ` (restart #${a.healsInLast24h} in 24h)` : "");
    case "still_unhealthy":
      return `restarted → STILL unhealthy — ${a.errorMessage ?? "no detail"}`;
    case "failed_restart":
      return `docker restart FAILED — ${a.errorMessage ?? "no detail"}`;
    default:
      return a.errorMessage ?? a.decision;
  }
}

/**
 * Build the Discord embed for noteworthy actions, or null when there is
 * nothing to say. Color: red if anything failed or was given up on,
 * orange if degraded (still unhealthy / crash loop), green if all healed.
 */
export function buildHealEmbed(
  included: HealAction[],
  ranAt: string,
): {
  title: string;
  color: number;
  fields: { name: string; value: string; inline: boolean }[];
  timestamp: string;
} | null {
  if (!included.length) return null;
  const color =
    included.some((a) =>
        ["failed_restart", "gave_up", "error"].includes(a.decision)
      )
      ? 0xe74c3c
      : included.some((a) =>
          ["still_unhealthy", "crash_loop"].includes(a.decision)
        )
      ? 0xe67e22
      : 0x2ecc71;
  const healed = included.filter((a) => a.decision === "healed").length;
  const attention = included.length - healed;
  const parts: string[] = [];
  if (healed) parts.push(`${healed} healed`);
  if (attention) {
    parts.push(`${attention} need${attention === 1 ? "s" : ""} attention`);
  }
  const fields = included.slice(0, 20).map((a) => ({
    name: `${a.hostName} / ${a.containerName}`,
    value: healOutcomeLine(a).slice(0, 1000),
    inline: false,
  }));
  if (included.length > 20) {
    fields.push({
      name: "…",
      value: `+${included.length - 20} more — see heal_log`,
      inline: false,
    });
  }
  return {
    title: `docker-autoheal — ${parts.join(", ")}`,
    color,
    fields,
    timestamp: ranAt,
  };
}

/**
 * Build the mass-unhealthy stand-down embed: one fleet-level escalation,
 * not per-container noise.
 */
export function buildStandDownEmbed(
  unhealthyCount: number,
  threshold: number,
  byHost: Map<string, number>,
  ranAt: string,
): {
  title: string;
  color: number;
  fields: { name: string; value: string; inline: boolean }[];
  timestamp: string;
} {
  const dist = [...byHost.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([h, n]) => `${h}: ${n}`)
    .join(", ");
  return {
    title:
      `docker-autoheal — standing down: ${unhealthyCount} unhealthy (> ${threshold})`,
    color: 0xe74c3c,
    fields: [{
      name: "This looks like host-level trouble, not container trouble",
      value:
        `Refusing to restart anything — a restart storm during a Ceph stall/OOM makes it worse.\nUnhealthy by host: ${dist}`
          .slice(0, 1000),
      inline: false,
    }],
    timestamp: ranAt,
  };
}

/** The `@lint/docker-host` model: discovery (`sync`) + autoheal (`autoheal`). */
export const model = {
  type: "@lint/docker-host",
  version: "2026.08.09.1",
  reports: [] as string[],
  globalArguments: GlobalArgsSchema,
  resources: {
    "inventory": {
      description:
        "All docker containers across docker-tagged LXCs (via PVE pct exec)",
      schema: InventorySchema,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
    "summary": {
      description: "Counts grouped by docker host LXC",
      schema: SummarySchema,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
    "heal_log": {
      description:
        "Per-run autoheal decisions and outcomes (dry-run or applied)",
      schema: HealLogSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    "heal_ledger": {
      description:
        "Autoheal restart history per container — cooldown, sticky give-up, and Discord-suppression state",
      schema: HealLedgerSchema,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
  },
  methods: {
    sync: {
      description:
        "For each docker-tagged LXC, SSH to its PVE node and pct exec docker ps",
      arguments: z.object({}),
      // deno-lint-ignore no-explicit-any
      execute: async (_args: unknown, context: any) => {
        const { sshUser, identityFile, clusterModelName, filterTag } =
          context.globalArgs;
        const fetchedAt = new Date().toISOString();

        const rawMap = context.globalArgs.nodeIpMap;
        const nodeIpMap: Record<string, string> = typeof rawMap === "string"
          ? JSON.parse(rawMap)
          : (rawMap as Record<string, string>);

        const guests = await listDockerGuestsFromCluster(
          clusterModelName,
          filterTag,
        );

        const hosts: z.infer<typeof HostSummarySchema>[] = [];
        const containers: z.infer<typeof ContainerSchema>[] = [];

        for (const g of guests) {
          const nodeIp = nodeIpMap[g.node];
          if (!nodeIp) {
            hosts.push({
              name: g.name,
              vmid: g.vmid,
              node: g.node,
              reachable: false,
              containerCount: 0,
              runningCount: 0,
              error: `no IP in nodeIpMap for ${g.node}`,
            });
            continue;
          }

          const cmd =
            "docker ps -a --no-trunc --format '{{json .}}' 2>/dev/null || echo __DOCKER_MISSING__";
          const { ok, stdout, stderr } = await pveExec(
            nodeIp,
            sshUser,
            identityFile,
            g.vmid,
            cmd,
          );
          if (!ok) {
            hosts.push({
              name: g.name,
              vmid: g.vmid,
              node: g.node,
              reachable: false,
              containerCount: 0,
              runningCount: 0,
              error: stderr.slice(0, 300),
            });
            continue;
          }
          if (stdout.includes("__DOCKER_MISSING__")) {
            hosts.push({
              name: g.name,
              vmid: g.vmid,
              node: g.node,
              reachable: true,
              containerCount: 0,
              runningCount: 0,
              error: "docker not installed or socket unreachable",
            });
            continue;
          }

          const lines = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
          let running = 0;
          for (const line of lines) {
            try {
              const c = JSON.parse(line);
              const labels: Record<string, string> = {};
              // docker ps --format json gives a "Labels" field as comma-separated key=value string
              if (typeof c.Labels === "string") {
                for (const pair of c.Labels.split(",")) {
                  const eq = pair.indexOf("=");
                  if (eq > 0) labels[pair.slice(0, eq)] = pair.slice(eq + 1);
                }
              }
              const state = c.State ??
                (String(c.Status ?? "").startsWith("Up")
                  ? "running"
                  : "exited");
              if (state === "running") running += 1;
              containers.push({
                hostName: g.name,
                hostVmid: g.vmid,
                hostNode: g.node,
                containerId: c.ID,
                name: c.Names,
                image: c.Image,
                state,
                status: c.Status,
                composeProject: labels["com.docker.compose.project"],
                composeService: labels["com.docker.compose.service"],
                ports: c.Ports,
                created: c.CreatedAt,
              });
            } catch (_e) { /* skip malformed line */ }
          }

          hosts.push({
            name: g.name,
            vmid: g.vmid,
            node: g.node,
            reachable: true,
            containerCount: lines.length,
            runningCount: running,
          });
        }

        const inventory = { fetchedAt, hosts, containers };
        const summary = {
          fetchedAt,
          hostsScanned: hosts.length,
          hostsReachable: hosts.filter((h) => h.reachable).length,
          totalContainers: containers.length,
          runningContainers:
            containers.filter((c) => c.state === "running").length,
          byHost: hosts.map((h) => ({
            host: h.name,
            running: h.runningCount,
            total: h.containerCount,
          })),
        };

        const h1 = await context.writeResource(
          "inventory",
          "inventory",
          inventory,
        );
        const h2 = await context.writeResource("summary", "summary", summary);
        return { dataHandles: [h1, h2] };
      },
    },

    autoheal: {
      description:
        "Restart unhealthy containers across docker-tagged LXCs (docker-autoheal). " +
        "Dry-run by default. Deny-list-aware, per-run cap, per-container cooldown + sticky give-up ledger, " +
        "mass-unhealthy circuit breaker, Discord escalation. Ledger state is self-read — no wiring needed.",
      arguments: z.object({
        apply: z.boolean().default(false)
          .describe(
            "If true, actually restart. If false (default), plan only.",
          ),
        priorLedger: z.any().optional().describe(
          "Override the ledger for this run (testing/simulation). Normally OMIT — " +
            "the method self-reads its latest heal_ledger; passing an empty value here would reset cooldown/give-up state.",
        ),
        skipContainers: z.any().optional().describe(
          'Container names to spare this run. JSON: \'["homebox","dozzle"]\'.',
        ),
      }),
      // deno-lint-ignore no-explicit-any
      execute: async (args: any, context: any) => {
        const apply: boolean = !!args.apply;
        const g = context.globalArgs;
        const { sshUser, identityFile, clusterModelName, filterTag } = g;

        const rawMap = g.nodeIpMap;
        const nodeIpMap: Record<string, string> = typeof rawMap === "string"
          ? JSON.parse(rawMap)
          : (rawMap as Record<string, string>);

        const denyPatterns = parseListArg(g.denyHealPatterns, DEFAULT_HEAL_DENY)
          .map((p) => p.toLowerCase());
        const excludeHosts = new Set(parseListArg(g.excludeHealHosts, []));
        const skipContainers = new Set(parseListArg(args.skipContainers, []));

        const ranAt = new Date().toISOString();
        const nowMs = Date.now();

        // Ledger: self-read unless explicitly overridden. A bare manual run
        // must never wipe cooldown/give-up state (adversarial-review finding).
        const rawLedger =
          args.priorLedger !== undefined && args.priorLedger !== null
            ? args.priorLedger
            : await readOwnLedger(g.selfModelName);
        const ledger = parseLedger(rawLedger, nowMs);
        const ledgerBefore = JSON.stringify(serializeLedger(ledger, nowMs));

        const guests =
          (await listDockerGuestsFromCluster(clusterModelName, filterTag))
            .filter((gu) => !excludeHosts.has(gu.name));

        let hostsScanned = 0;
        let hostsReachable = 0;
        const reachableHosts = new Set<string>();
        const candidates: HealCandidate[] = [];
        const actions: HealAction[] = [];

        for (const gu of guests) {
          hostsScanned += 1;
          const nodeIp = nodeIpMap[gu.node];
          if (!nodeIp) continue; // sync reports missing node IPs; autoheal just moves on

          const listCmd =
            "docker ps -a --no-trunc --format '{{json .}}' 2>/dev/null || echo __DOCKER_MISSING__";
          const listing = await pveExec(
            nodeIp,
            sshUser,
            identityFile,
            gu.vmid,
            listCmd,
            45_000,
          );
          if (!listing.ok || listing.stdout.includes("__DOCKER_MISSING__")) {
            continue;
          }
          hostsReachable += 1;
          reachableHosts.add(gu.name);

          const suspects: { name: string; id?: string; image?: string }[] = [];
          for (
            const line of listing.stdout.split("\n").map((l) => l.trim())
              .filter(Boolean)
          ) {
            try {
              const c = JSON.parse(line);
              const state = String(c.State ?? "");
              const status = String(c.Status ?? "");
              if (isSuspect(state, status)) {
                suspects.push({
                  name: String(c.Names ?? ""),
                  id: c.ID,
                  image: c.Image,
                });
              }
            } catch (_e) { /* skip malformed line */ }
          }

          for (const s of suspects) {
            const errBase = {
              hostName: gu.name,
              hostVmid: gu.vmid,
              hostNode: gu.node,
              containerName: s.name || "(unnamed)",
              containerId: s.id,
              image: s.image,
              healthStatus: "unknown",
              healsInLast24h: 0,
            };
            if (!CONTAINER_NAME_RE.test(s.name)) {
              actions.push({
                ...errBase,
                decision: "error",
                errorMessage:
                  "container name fails the safety pattern; refusing to shell out with it",
              });
              continue;
            }
            // Confirm with docker inspect — ps status strings are a pre-filter only.
            const insp = await pveExecShellSafe(
              nodeIp,
              sshUser,
              identityFile,
              gu.vmid,
              `docker container inspect ${s.name} --format '{{json .}}' 2>/dev/null`,
              30_000,
            );
            if (!insp.ok || !insp.stdout.trim()) {
              actions.push({
                ...errBase,
                decision: "error",
                errorMessage: `docker inspect failed: ${
                  (insp.stderr || insp.stdout).slice(0, 200)
                }`,
              });
              continue;
            }
            // deno-lint-ignore no-explicit-any
            let d: any;
            try {
              d = JSON.parse(insp.stdout.trim());
            } catch (_e) {
              actions.push({
                ...errBase,
                decision: "error",
                errorMessage: "docker inspect returned unparseable JSON",
              });
              continue;
            }
            const st = d?.State ?? {};
            const stateStatus = String(st.Status ?? "");
            const health = st.Health?.Status ?? "none";
            const labels = d?.Config?.Labels ?? {};
            const restartCount = typeof d?.RestartCount === "number"
              ? d.RestartCount
              : undefined;

            let healthStatus: "unhealthy" | "restarting" | null = null;
            if (stateStatus === "restarting") {
              // Only report as a crash loop once docker has looped a few times —
              // a single in-flight restart is normal churn.
              if ((restartCount ?? 0) >= 3) healthStatus = "restarting";
            } else if (stateStatus === "running" && health === "unhealthy") {
              healthStatus = "unhealthy";
            }
            if (!healthStatus) continue; // recovered between ps and inspect

            candidates.push({
              hostName: gu.name,
              hostVmid: gu.vmid,
              hostNode: gu.node,
              containerName: s.name,
              containerId: s.id,
              image: d?.Config?.Image ?? s.image,
              composeProject: labels["com.docker.compose.project"] || undefined,
              composeService: labels["com.docker.compose.service"] || undefined,
              healthStatus,
              restartCount,
              startedAt: typeof st.StartedAt === "string"
                ? st.StartedAt
                : undefined,
            });
          }
        }

        // Sticky give-up bookkeeping: recovery = absent from the problem set
        // on a host we actually scanned this run.
        const problemKeys = new Set(
          candidates.map((c) => `${c.hostName}:${c.containerName}`),
        );
        if (apply) {
          ledger.gaveUpByKey = clearRecoveredGiveUps(
            ledger.gaveUpByKey,
            problemKeys,
            reachableHosts,
          );
        }

        // Fleet circuit breaker: mass-unhealthy is host-level trouble.
        const unhealthy = candidates.filter((c) =>
          c.healthStatus === "unhealthy"
        );
        const stoodDown = unhealthy.length > g.massUnhealthyThreshold;

        const toGate = stoodDown
          ? candidates.filter((c) => c.healthStatus === "restarting")
          : candidates;
        if (stoodDown) {
          for (const c of unhealthy) {
            const key = `${c.hostName}:${c.containerName}`;
            actions.push({
              hostName: c.hostName,
              hostVmid: c.hostVmid,
              hostNode: c.hostNode,
              containerName: c.containerName,
              containerId: c.containerId,
              image: c.image,
              composeProject: c.composeProject,
              composeService: c.composeService,
              healthStatus: c.healthStatus,
              restartCount: c.restartCount,
              healsInLast24h: (ledger.restartsByKey.get(key) ?? []).length,
              decision: "skipped_mass_unhealthy",
              errorMessage:
                `${unhealthy.length} containers unhealthy fleet-wide (> ${g.massUnhealthyThreshold}) — standing down`,
            });
          }
        }

        const planned = planHeals(toGate, ledger, {
          skipContainers,
          denyPatterns,
          cooldownMinutes: g.healCooldownMinutes,
          maxHealsPerDay: g.maxHealsPerDay,
          maxHealsPerRun: g.maxHealsPerRun,
          minUptimeMinutes: g.minUptimeMinutes,
        }, nowMs);

        for (const p of planned) {
          const c = p.candidate;
          const key = `${c.hostName}:${c.containerName}`;
          const base = {
            hostName: c.hostName,
            hostVmid: c.hostVmid,
            hostNode: c.hostNode,
            containerName: c.containerName,
            containerId: c.containerId,
            image: c.image,
            composeProject: c.composeProject,
            composeService: c.composeService,
            healthStatus: c.healthStatus,
            restartCount: c.restartCount,
            uptimeMinutes: p.uptimeMinutes,
            healsInLast24h: p.healsInLast24h,
            errorMessage: p.errorMessage,
          };
          if (p.decision !== "would_heal") {
            actions.push({ ...base, decision: p.decision });
            // First time we give up on a container, make it sticky (applied runs only).
            if (
              apply && p.decision === "gave_up" && !ledger.gaveUpByKey.has(key)
            ) {
              ledger.gaveUpByKey.set(key, ranAt);
            }
            continue;
          }
          if (!apply) {
            actions.push({ ...base, decision: "would_heal" });
            continue;
          }

          const nodeIp = nodeIpMap[c.hostNode];
          const t0 = Date.now();
          const restart = await pveExecShellSafe(
            nodeIp,
            sshUser,
            identityFile,
            c.hostVmid,
            `docker restart -t 30 ${c.containerName} 2>&1`,
            120_000,
          );
          const restartMs = Date.now() - t0;
          // Ledger the attempt whether or not it worked — failed restarts
          // must also count toward cooldown/give-up, or we'd hammer a broken one.
          ledger.restartsByKey.set(key, [
            ...(ledger.restartsByKey.get(key) ?? []),
            new Date().toISOString(),
          ]);
          if (!restart.ok) {
            actions.push({
              ...base,
              decision: "failed_restart",
              errorMessage: (restart.stderr || restart.stdout).slice(0, 400),
              restartDurationMs: restartMs,
              healsInLast24h: p.healsInLast24h + 1,
            });
            continue;
          }

          const iters = Math.max(1, Math.floor(g.healWaitTimeoutSec / 2));
          const waitScript = [
            "i=0",
            `while [ $i -lt ${iters} ]; do`,
            `  st=$(docker container inspect ${c.containerName} --format '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' 2>/dev/null)`,
            '  if [ "$st" = "running|healthy" ] || [ "$st" = "running|none" ]; then echo OK; exit 0; fi',
            "  i=$((i+1))",
            "  sleep 2",
            "done",
            'echo "STILL:$st"',
            "exit 1",
          ].join("\n");
          const wait = await pveExecShellSafe(
            nodeIp,
            sshUser,
            identityFile,
            c.hostVmid,
            waitScript,
            (g.healWaitTimeoutSec + 30) * 1000,
          );
          actions.push({
            ...base,
            decision: wait.ok ? "healed" : "still_unhealthy",
            errorMessage: wait.ok
              ? undefined
              : `not running+healthy after ${g.healWaitTimeoutSec}s (${
                wait.stdout.trim().slice(0, 120)
              })`,
            restartDurationMs: restartMs,
            healsInLast24h: p.healsInLast24h + 1,
          });
        }

        // Discord: only in applied mode. Attempted restarts always post;
        // report-only findings (gave_up / crash_loop / error) are suppressed
        // for 24h per container; the stand-down escalation is fleet-level
        // and suppressed via a sentinel key.
        let notify: z.infer<typeof HealLogSchema>["notify"] = {
          attempted: false,
          reason: apply ? "nothing noteworthy" : "dry_run",
        };
        if (apply && g.discordWebhookUrl) {
          const reportOnly = new Set<HealDecision>([
            "gave_up",
            "crash_loop",
            "error",
          ]);
          const included = actions.filter((a) => {
            if (
              ["healed", "still_unhealthy", "failed_restart"].includes(
                a.decision,
              )
            ) {
              return true;
            }
            if (reportOnly.has(a.decision)) {
              return !ledger.notifiedAtByKey.has(
                `${a.hostName}:${a.containerName}`,
              );
            }
            return false;
          });
          const embeds: NonNullable<ReturnType<typeof buildHealEmbed>>[] = [];
          const perContainer = buildHealEmbed(included, ranAt);
          if (perContainer) embeds.push(perContainer);
          if (stoodDown && !ledger.notifiedAtByKey.has(MASS_UNHEALTHY_KEY)) {
            const byHost = new Map<string, number>();
            for (const c of unhealthy) {
              byHost.set(c.hostName, (byHost.get(c.hostName) ?? 0) + 1);
            }
            embeds.push(
              buildStandDownEmbed(
                unhealthy.length,
                g.massUnhealthyThreshold,
                byHost,
                ranAt,
              ),
            );
          }
          if (embeds.length) {
            try {
              const res = await fetch(g.discordWebhookUrl, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ username: g.discordUsername, embeds }),
              });
              await res.body?.cancel();
              notify = { attempted: true, httpStatus: res.status };
              if (res.ok) {
                for (const a of included) {
                  if (reportOnly.has(a.decision)) {
                    ledger.notifiedAtByKey.set(
                      `${a.hostName}:${a.containerName}`,
                      ranAt,
                    );
                  }
                }
                if (stoodDown) {
                  ledger.notifiedAtByKey.set(MASS_UNHEALTHY_KEY, ranAt);
                }
              }
            } catch (e) {
              notify = { attempted: true, reason: String(e).slice(0, 200) };
            }
          }
        } else if (apply && !g.discordWebhookUrl) {
          notify = { attempted: false, reason: "discordWebhookUrl is null" };
        }

        const count = (d: HealDecision) =>
          actions.filter((a) => a.decision === d).length;
        const log: z.infer<typeof HealLogSchema> = {
          ranAt,
          mode: apply ? "applied" : "dry_run",
          hostsScanned,
          hostsReachable,
          suspectCount: candidates.length,
          stoodDown,
          healedCount: count("healed"),
          stillUnhealthyCount: count("still_unhealthy"),
          failedCount:
            actions.filter((a) =>
              ["failed_restart", "error"].includes(a.decision)
            ).length,
          gaveUpCount: count("gave_up"),
          crashLoopCount: count("crash_loop"),
          skippedCount:
            actions.filter((a) => a.decision.startsWith("skipped_")).length,
          wouldHealCount: count("would_heal"),
          actions,
          notify,
        };

        const dataHandles = [
          await context.writeResource("heal_log", "heal_log", log),
        ];
        // Ledger churn guard: only version the ledger when its content moved.
        const entries = serializeLedger(ledger, nowMs);
        if (JSON.stringify(entries) !== ledgerBefore) {
          dataHandles.push(
            await context.writeResource("heal_ledger", "heal_ledger", {
              updatedAt: ranAt,
              entries,
            }),
          );
        }
        return { dataHandles };
      },
    },
  },
};
