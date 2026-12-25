/**
 * `@lint/plex` — Plex Media Server library-refresh helper for swamp.
 *
 * Triggers Plex to rescan one or more library sections via the
 * `/library/sections/{id}/refresh` endpoint. Useful as the tail end of a
 * media-management pipeline — after Radarr/Sonarr removes a file on disk,
 * or after a curator/cleaner job reclaims space, run this model so the
 * Plex catalog stops advertising entries that no longer exist.
 *
 * If `sectionIds` is omitted, the model fetches `/library/sections` and
 * refreshes every section of type `movie` or `show`. Other section types
 * (music, photo) are skipped by default — pass an explicit `sectionIds`
 * list to include them.
 *
 * Auth uses the standard `X-Plex-Token` query parameter. Get a token from
 * the Plex Web app: https://support.plex.tv/articles/204059436
 *
 * Transport is `curl` via `Deno.Command`, so any failing call can be
 * reproduced as a one-liner from a shell with the same baseUrl + token.
 */
import { z } from "npm:zod@4";

// Swamp wires args/context at runtime; the model loader doesn't expose types.
// deno-lint-ignore no-explicit-any
type ExecuteArgs = any;
interface ExecuteContext {
  // deno-lint-ignore no-explicit-any
  globalArgs: any;
  writeResource(
    resource: string,
    name: string,
    // deno-lint-ignore no-explicit-any
    body: any,
    // deno-lint-ignore no-explicit-any
  ): Promise<any>;
}

const GlobalArgsSchema = z.object({
  baseUrl: z.string().describe(
    "Plex Media Server base URL, e.g. http://192.168.4.61:32400",
  ),
  token: z.string().describe(
    "X-Plex-Token; see https://support.plex.tv/articles/204059436",
  ),
  instanceLabel: z.string().describe(
    "Human label for this Plex server, e.g. 'living-room-plex'",
  ),
  sectionIds: z.any().optional().describe(
    "Optional list of section IDs to refresh. If omitted, refreshes every " +
      "movie/show section returned by /library/sections. Accepts either a " +
      "native array or a JSON-encoded string (useful when wired via CEL): '[1, 3]'.",
  ),
  // --- selfUpdate-only args (ignored by refreshLibraries) ---
  pveNodeIp: z.string().optional().describe(
    "selfUpdate only: IP of the Proxmox node hosting the Plex LXC, e.g. " +
      "192.168.4.32. Required for selfUpdate; unused by refreshLibraries.",
  ),
  lxcVmid: z.coerce.number().optional().describe(
    "selfUpdate only: VMID of the LXC running Plex (apt-managed .deb install), " +
      "e.g. 114. Required for selfUpdate.",
  ),
  sshUser: z.string().default("root").describe(
    "selfUpdate only: SSH user on the Proxmox node.",
  ),
  identityFile: z.string().default("/root/.ssh/id_ed25519").describe(
    "selfUpdate only: SSH private key for reaching the Proxmox node.",
  ),
  coolingDays: z.coerce.number().default(3).describe(
    "selfUpdate only: days a new Plex version must be available before " +
      "selfUpdate will install it (lets point-release regressions surface first).",
  ),
  previousUpdateHistory: z.any().optional().describe(
    "selfUpdate only: prior self_update_history for cooling-period gating, via " +
      "CEL: `${{ data.latest('plex', 'self_update_history').attributes }}`. " +
      "Empty on first run.",
  ),
});

const SectionRefreshSchema = z.object({
  sectionId: z.number(),
  httpStatus: z.number(),
  ok: z.boolean(),
});

const RefreshResultSchema = z.object({
  instanceLabel: z.string(),
  baseUrl: z.string(),
  refreshedAt: z.iso.datetime(),
  sectionsRefreshed: z.array(SectionRefreshSchema),
});

/**
 * Cooling-period ledger for selfUpdate. Records the version that was pending
 * and when it was first observed, so an update only fires once it has been
 * available for `coolingDays`. Reset whenever the pending version changes.
 */
const SelfUpdateHistorySchema = z.object({
  updatedAt: z.iso.datetime(),
  candidateVersion: z.string().describe(
    "apt Candidate version pending at last check, or '' if up to date",
  ),
  firstSeenAt: z.iso.datetime().describe(
    "When candidateVersion was first observed available",
  ),
});

/** Per-run outcome of a selfUpdate invocation. */
const SelfUpdateLogSchema = z.object({
  ranAt: z.iso.datetime(),
  instanceLabel: z.string(),
  mode: z.enum(["dry_run", "applied"]),
  installedVersionBefore: z.string(),
  candidateVersion: z.string(),
  updateAvailable: z.boolean(),
  activeStreams: z.number().describe(
    "Plex sessions playing at decision time; >0 defers an apply",
  ),
  firstSeenAt: z.string().optional(),
  ageDays: z.number().optional(),
  decision: z.enum([
    "up_to_date",
    "skipped_awaiting_cooling",
    "skipped_active_streams",
    "would_update",
    "updated",
    "failed_apt_query",
    "failed_install",
    "verify_mismatch",
    "error",
  ]),
  installedVersionAfter: z.string().optional(),
  errorMessage: z.string().optional(),
  installDurationMs: z.number().optional(),
});

/**
 * Run a shell command inside an LXC by ssh-ing to its Proxmox host and using
 * `pct exec`. The payload is base64-wrapped so the PVE host's login shell
 * can't expand `$(...)`/`$var` before `pct exec` enters the container —
 * apt and the package live inside the LXC, not on the host. (Same gotcha the
 * image-updater hit with docker.)
 */
async function pveSshExec(
  nodeIp: string,
  sshUser: string,
  identityFile: string,
  vmid: number,
  innerCmd: string,
  timeoutSec = 120,
): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number }> {
  const b64 = btoa(innerCmd);
  const args = [
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${timeoutSec}`,
    "-i",
    identityFile,
    `${sshUser}@${nodeIp}`,
    `pct exec ${vmid} -- sh -c ${
      JSON.stringify(`echo ${b64} | base64 -d | sh`)
    }`,
  ];
  const cmd = new Deno.Command("ssh", {
    args,
    stdout: "piped",
    stderr: "piped",
  });
  const { code, stdout, stderr } = await cmd.output();
  return {
    ok: code === 0,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
    exitCode: code,
  };
}

/**
 * Parse `apt-cache policy <pkg>` output into installed + candidate versions.
 * Returns empty strings for either if not parseable.
 */
function parseAptPolicy(
  out: string,
): { installed: string; candidate: string } {
  const inst = out.match(/Installed:\s*(\S+)/);
  const cand = out.match(/Candidate:\s*(\S+)/);
  const installed = inst && inst[1] !== "(none)" ? inst[1] : "";
  const candidate = cand && cand[1] !== "(none)" ? cand[1] : "";
  return { installed, candidate };
}

/**
 * Count Plex sessions currently playing media via `/status/sessions`. Failures
 * are treated as "unknown" and surfaced as -1 so callers can refuse to apply
 * rather than guess zero.
 */
async function getActiveStreams(
  baseUrl: string,
  token: string,
): Promise<number> {
  try {
    const { status, body } = await plexRequest(
      baseUrl,
      token,
      "/status/sessions",
    );
    if (status < 200 || status >= 300) return -1;
    const parsed = JSON.parse(body) as {
      MediaContainer?: { size?: number };
    };
    const size = parsed?.MediaContainer?.size;
    return typeof size === "number" ? size : 0;
  } catch {
    return -1;
  }
}

/**
 * Issue a request to Plex via curl, appending `X-Plex-Token` to the query
 * string. Returns the HTTP status and response body verbatim — callers
 * decide how to parse / surface errors.
 */
async function plexRequest(
  baseUrl: string,
  token: string,
  path: string,
): Promise<{ status: number; body: string }> {
  const sep = path.includes("?") ? "&" : "?";
  const url = `${baseUrl.replace(/\/$/, "")}${path}${sep}X-Plex-Token=${token}`;
  const args = [
    "-sS",
    "-H",
    "Accept: application/json",
    "-w",
    "\n__HTTP_STATUS__:%{http_code}",
    url,
  ];
  const cmd = new Deno.Command("curl", {
    args,
    stdout: "piped",
    stderr: "piped",
  });
  const { code, stdout, stderr } = await cmd.output();
  if (code !== 0) {
    throw new Error(`curl exit ${code}: ${new TextDecoder().decode(stderr)}`);
  }
  const raw = new TextDecoder().decode(stdout);
  const m = raw.match(/\n__HTTP_STATUS__:(\d+)$/);
  const status = m ? parseInt(m[1], 10) : 0;
  const body = m && typeof m.index === "number" ? raw.slice(0, m.index) : raw;
  return { status, body };
}

/**
 * Resolve the section-ID list. Accepts a native array, a JSON-encoded
 * string (CEL pass-through), or nothing (auto-discover movie/show sections).
 */
async function resolveSectionIds(
  baseUrl: string,
  token: string,
  raw: unknown,
): Promise<number[]> {
  let configured: number[] = [];
  if (Array.isArray(raw)) {
    configured = raw.map((n) => Number(n)).filter((n) => Number.isFinite(n));
  } else if (typeof raw === "string" && raw.trim().startsWith("[")) {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      configured = parsed.map((n) => Number(n)).filter((n) =>
        Number.isFinite(n)
      );
    }
  }
  if (configured.length > 0) return configured;

  const { status, body } = await plexRequest(
    baseUrl,
    token,
    "/library/sections",
  );
  if (status < 200 || status >= 300) {
    throw new Error(
      `GET /library/sections -> HTTP ${status}: ${body.slice(0, 400)}`,
    );
  }
  const parsed = JSON.parse(body) as {
    MediaContainer?: { Directory?: Array<{ type?: string; key?: string }> };
  };
  const dirs = parsed?.MediaContainer?.Directory ?? [];
  return dirs
    .filter((d) => d.type === "movie" || d.type === "show")
    .map((d) => Number(d.key))
    .filter((n) => Number.isFinite(n));
}

/** Internal helpers exposed for unit testing only. */
export const _internal = { parseAptPolicy };

/** Swamp model definition for `@lint/plex`. */
export const model: {
  type: string;
  version: string;
  reports: string[];
  resources: Record<string, unknown>;
  globalArguments: unknown;
  methods: Record<string, unknown>;
} = {
  type: "@lint/plex",
  version: "2026.06.22.1",
  reports: [],
  globalArguments: GlobalArgsSchema,
  resources: {
    "refresh_result": {
      description:
        "Per-section refresh outcomes from the most recent refreshLibraries run",
      schema: RefreshResultSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "self_update_log": {
      description:
        "Per-run outcome of selfUpdate (dry-run or applied), including the " +
        "update decision and active-stream count at decision time",
      schema: SelfUpdateLogSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    "self_update_history": {
      description:
        "Cooling-period ledger: which Plex version is pending and since when",
      schema: SelfUpdateHistorySchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    refreshLibraries: {
      description:
        "Trigger Plex to rescan the given library sections (or all movie/show sections if sectionIds is unspecified)",
      arguments: z.object({}),
      execute: async (_args: ExecuteArgs, context: ExecuteContext) => {
        const { baseUrl, token, instanceLabel } = context.globalArgs;
        const refreshedAt = new Date().toISOString();

        const sectionIds = await resolveSectionIds(
          baseUrl,
          token,
          context.globalArgs.sectionIds,
        );

        const sectionsRefreshed: Array<{
          sectionId: number;
          httpStatus: number;
          ok: boolean;
        }> = [];
        for (const id of sectionIds) {
          const { status } = await plexRequest(
            baseUrl,
            token,
            `/library/sections/${id}/refresh`,
          );
          sectionsRefreshed.push({
            sectionId: id,
            httpStatus: status,
            ok: status >= 200 && status < 300,
          });
        }

        const handle = await context.writeResource(
          "refresh_result",
          "refresh_result",
          {
            instanceLabel,
            baseUrl,
            refreshedAt,
            sectionsRefreshed,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    selfUpdate: {
      description:
        "Update the apt-managed Plex Media Server package in its LXC " +
        "(dry-run by default). Gates on a cooling period and refuses to apply " +
        "while anything is streaming. apt is the source of truth for versions.",
      arguments: z.object({
        apply: z.boolean().default(false).describe(
          "If true, actually run apt-get install. If false (default), dry-run.",
        ),
        force: z.boolean().default(false).describe(
          "Bypass the cooling-period gate (still respects the active-stream " +
            "gate). For deliberate manual updates.",
        ),
      }),
      execute: async (args: ExecuteArgs, context: ExecuteContext) => {
        const apply: boolean = !!args.apply;
        const force: boolean = !!args.force;
        const {
          baseUrl,
          token,
          instanceLabel,
          pveNodeIp,
          lxcVmid,
          sshUser,
          identityFile,
          coolingDays,
        } = context.globalArgs;

        const ranAt = new Date().toISOString();
        const nowMs = Date.now();

        if (!pveNodeIp || lxcVmid === undefined || lxcVmid === null) {
          throw new Error(
            "selfUpdate requires globalArgs.pveNodeIp and globalArgs.lxcVmid",
          );
        }
        const vmid = Number(lxcVmid);

        const writeLog = async (
          log: Omit<z.infer<typeof SelfUpdateLogSchema>, never>,
          candidateForLedger: string,
          firstSeenForLedger: string,
        ) => {
          const h1 = await context.writeResource(
            "self_update_log",
            "self_update_log",
            log,
          );
          const h2 = await context.writeResource(
            "self_update_history",
            "self_update_history",
            {
              updatedAt: ranAt,
              candidateVersion: candidateForLedger,
              firstSeenAt: firstSeenForLedger,
            },
          );
          return { dataHandles: [h1, h2] };
        };

        // 1. Ask apt what's installed and what's available. apt is authoritative
        //    (the in-app Plex updater reports canInstall=0 for .deb installs).
        const policy = await pveSshExec(
          pveNodeIp,
          sshUser,
          identityFile,
          vmid,
          "apt-get update -qq >/dev/null 2>&1; LANG=C apt-cache policy plexmediaserver 2>/dev/null",
          180,
        );
        if (!policy.ok) {
          return await writeLog(
            {
              ranAt,
              instanceLabel,
              mode: apply ? "applied" : "dry_run",
              installedVersionBefore: "",
              candidateVersion: "",
              updateAvailable: false,
              activeStreams: -1,
              decision: "failed_apt_query",
              errorMessage: (policy.stderr || policy.stdout).slice(0, 400),
            },
            "",
            ranAt,
          );
        }
        const { installed, candidate } = parseAptPolicy(policy.stdout);
        const updateAvailable = !!candidate && !!installed &&
          candidate !== installed;

        if (!updateAvailable) {
          return await writeLog(
            {
              ranAt,
              instanceLabel,
              mode: apply ? "applied" : "dry_run",
              installedVersionBefore: installed,
              candidateVersion: candidate,
              updateAvailable: false,
              activeStreams: 0,
              decision: "up_to_date",
            },
            "",
            ranAt,
          );
        }

        // 2. Cooling-period gate, keyed on the pending candidate version.
        const prev = context.globalArgs.previousUpdateHistory;
        let firstSeenAt = ranAt;
        if (
          prev && prev.candidateVersion === candidate &&
          typeof prev.firstSeenAt === "string"
        ) {
          firstSeenAt = prev.firstSeenAt;
        }
        const ageDays = Math.floor(
          (nowMs - Date.parse(firstSeenAt)) / 86400000,
        );

        // 3. Active-stream gate (always measured, for visibility).
        const activeStreams = await getActiveStreams(baseUrl, token);

        const baseLog = {
          ranAt,
          instanceLabel,
          mode: (apply ? "applied" : "dry_run") as "applied" | "dry_run",
          installedVersionBefore: installed,
          candidateVersion: candidate,
          updateAvailable: true,
          activeStreams,
          firstSeenAt,
          ageDays,
        };

        if (coolingDays > 0 && ageDays < coolingDays && !force) {
          return await writeLog(
            {
              ...baseLog,
              decision: "skipped_awaiting_cooling",
              errorMessage:
                `Available ${ageDays}d; cooling requires ${coolingDays}d.`,
            },
            candidate,
            firstSeenAt,
          );
        }

        if (!apply) {
          return await writeLog(
            {
              ...baseLog,
              decision: "would_update",
            },
            candidate,
            firstSeenAt,
          );
        }

        // activeStreams === -1 means we couldn't read sessions — refuse rather
        // than risk interrupting a stream we can't see.
        if (activeStreams !== 0) {
          return await writeLog(
            {
              ...baseLog,
              decision: "skipped_active_streams",
              errorMessage: activeStreams < 0
                ? "Could not read /status/sessions; refusing to apply."
                : `${activeStreams} active stream(s); deferring.`,
            },
            candidate,
            firstSeenAt,
          );
        }

        // 4. Apply: apt-get install restarts Plex via its postinst.
        const installStart = Date.now();
        const inst = await pveSshExec(
          pveNodeIp,
          sshUser,
          identityFile,
          vmid,
          "DEBIAN_FRONTEND=noninteractive apt-get install -y plexmediaserver 2>&1",
          600,
        );
        const installMs = Date.now() - installStart;
        if (!inst.ok) {
          return await writeLog(
            {
              ...baseLog,
              decision: "failed_install",
              errorMessage: (inst.stderr || inst.stdout).slice(-400),
              installDurationMs: installMs,
            },
            candidate,
            firstSeenAt,
          );
        }

        // 5. Verify via apt (host-side, reliable even while Plex restarts).
        const verify = await pveSshExec(
          pveNodeIp,
          sshUser,
          identityFile,
          vmid,
          "LANG=C apt-cache policy plexmediaserver 2>/dev/null",
          60,
        );
        const after = parseAptPolicy(verify.stdout).installed;
        if (after !== candidate) {
          return await writeLog(
            {
              ...baseLog,
              decision: "verify_mismatch",
              installedVersionAfter: after,
              errorMessage:
                `Expected ${candidate} after install, apt reports ${after}.`,
              installDurationMs: installMs,
            },
            candidate,
            firstSeenAt,
          );
        }

        return await writeLog(
          {
            ...baseLog,
            mode: "applied",
            decision: "updated",
            installedVersionAfter: after,
            installDurationMs: installMs,
          },
          "",
          ranAt,
        );
      },
    },
  },
};
