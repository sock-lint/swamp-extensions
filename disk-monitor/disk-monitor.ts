/**
 * `@lint/disk-monitor` — filesystem free-space monitor for NAS boxes.
 *
 * Two methods, one per transport:
 *
 *   - `check` — ssh into the target host, run `df -P`, parse, and classify
 *     every mount as `ok`, `warn`, or `crit` against per-mount thresholds
 *     (with global defaults for unconfigured mounts). Emits a `disk_usage`
 *     resource with full per-mount detail plus `anyWarning` / `anyCritical`
 *     booleans for cheap downstream gating.
 *   - `checkDsm` — same snapshot over the Synology DSM web API, for boxes
 *     with SSH disabled. Additionally reports storage-pool health (status,
 *     rebuild/reshape progress + ETA) in an optional `pools` field.
 *
 * Auth: `check` uses an SSH key (set up `authorized_keys` on the target
 * first); `checkDsm` uses a DSM account — wire `dsmPassword` from a vault.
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
  sshHost: z.string().describe(
    "Hostname/IP of the box to query, e.g. 192.168.4.52",
  ),
  sshUser: z.string().default("root").describe("SSH user"),
  identityFile: z.string().default("/root/.ssh/id_ed25519").describe(
    "Path to SSH private key on this host",
  ),
  paths: z.any().optional()
    .describe(
      'Mountpoints to check. Pass as JSON: \'["/volume1","/volume2"]\'. Defaults to /volume1+/volume2.',
    ),
  warnPercent: z.number().default(80)
    .describe("Usage % at which a volume is considered 'warning'"),
  criticalPercent: z.number().default(90)
    .describe("Usage % at which a volume is considered 'critical'"),
  dsmPort: z.number().default(5001).describe(
    "DSM HTTPS port, used by checkDsm",
  ),
  dsmUser: z.string().optional().describe(
    "DSM account for checkDsm; defaults to sshUser",
  ),
  dsmPassword: z.string().optional().describe(
    "DSM password for checkDsm — wire from a vault, required for checkDsm",
  ),
  skipTlsVerify: z.boolean().default(true).describe(
    "curl -k for self-signed DSM certs",
  ),
});

const VolumeUsageSchema = z.object({
  path: z.string(),
  totalBytes: z.number(),
  usedBytes: z.number(),
  availBytes: z.number(),
  usePercent: z.number(),
  status: z.enum(["ok", "warning", "critical"]),
});

const PoolStatusSchema = z.object({
  id: z.string(),
  status: z.string(),
  percentDone: z.number().nullable(),
  remainingSeconds: z.number().nullable(),
});

const DiskUsageSchema = z.object({
  checkedAt: z.iso.datetime(),
  host: z.string(),
  volumes: z.array(VolumeUsageSchema),
  anyWarning: z.boolean(),
  anyCritical: z.boolean(),
  pools: z.array(PoolStatusSchema).optional()
    .describe(
      "Storage-pool health (checkDsm only): status is 'normal' when healthy, e.g. 'background_optimizing' during a reshape",
    ),
});

function parseDfHumanLine(
  line: string,
): {
  totalBytes: number;
  usedBytes: number;
  availBytes: number;
  usePercent: number;
} | null {
  // df --output=size,used,avail,pcent,target -B1 emits:
  // <size> <used> <avail> <pcent> <target>
  const parts = line.trim().split(/\s+/);
  if (parts.length < 5) return null;
  const totalBytes = Number(parts[0]);
  const usedBytes = Number(parts[1]);
  const availBytes = Number(parts[2]);
  const usePercent = Number(parts[3].replace("%", ""));
  if (Number.isNaN(totalBytes) || Number.isNaN(usePercent)) return null;
  return { totalBytes, usedBytes, availBytes, usePercent };
}

/**
 * POST to the DSM `entry.cgi` webapi via curl, form body on stdin so
 * credentials never appear in argv. Throws on transport or API-level errors.
 */
async function dsmCall(
  base: string,
  skipTlsVerify: boolean,
  form: Record<string, string>,
  // deno-lint-ignore no-explicit-any
): Promise<any> {
  const args = [
    "-sS",
    "--max-time",
    "30",
    "--data",
    "@-",
    `${base}/webapi/entry.cgi`,
  ];
  if (skipTlsVerify) args.unshift("-k");
  const cmd = new Deno.Command("curl", {
    args,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const proc = cmd.spawn();
  const writer = proc.stdin.getWriter();
  const body = new URLSearchParams(form).toString();
  await writer.write(new TextEncoder().encode(body));
  await writer.close();
  const { code, stdout, stderr } = await proc.output();
  if (code !== 0) {
    throw new Error(`curl exit=${code}: ${new TextDecoder().decode(stderr)}`);
  }
  const parsed = JSON.parse(new TextDecoder().decode(stdout));
  if (!parsed.success) {
    throw new Error(
      `DSM API error for ${form.api}.${form.method}: ${
        JSON.stringify(parsed.error)
      }`,
    );
  }
  return parsed.data;
}

/** Swamp model definition for `@lint/disk-monitor`. */
export const model: {
  type: string;
  version: string;
  reports: string[];
  resources: Record<string, unknown>;
  globalArguments: unknown;
  methods: Record<string, unknown>;
} = {
  type: "@lint/disk-monitor",
  version: "2026.08.09.1",
  reports: [] as string[],
  globalArguments: GlobalArgsSchema,
  resources: {
    "disk_usage": {
      description: "Per-volume usage snapshot with warning/critical flags",
      schema: DiskUsageSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
  },
  methods: {
    check: {
      description:
        "SSH to the target host, run df, compute usage %, flag warnings",
      arguments: z.object({}),
      execute: async (_args: ExecuteArgs, context: ExecuteContext) => {
        const { sshHost, sshUser, identityFile, warnPercent, criticalPercent } =
          context.globalArgs;
        const checkedAt = new Date().toISOString();

        const rawPaths = context.globalArgs.paths;
        const paths: string[] = Array.isArray(rawPaths)
          ? rawPaths
          : (typeof rawPaths === "string" && rawPaths.trim().startsWith("[")
            ? JSON.parse(rawPaths)
            : ["/volume1", "/volume2"]);
        const pathList = paths.join(" ");
        const cmd = `df --output=size,used,avail,pcent,target -B1 ${pathList}`;
        const args = [
          "-o",
          "BatchMode=yes",
          "-o",
          "StrictHostKeyChecking=accept-new",
          "-o",
          "ConnectTimeout=10",
          "-i",
          identityFile,
          `${sshUser}@${sshHost}`,
          cmd,
        ];
        const sshCmd = new Deno.Command("ssh", {
          args,
          stdout: "piped",
          stderr: "piped",
        });
        const { code, stdout, stderr } = await sshCmd.output();
        if (code !== 0) {
          throw new Error(`ssh failed: ${new TextDecoder().decode(stderr)}`);
        }
        const out = new TextDecoder().decode(stdout);
        const lines = out.trim().split("\n").slice(1); // drop header

        const volumes: z.infer<typeof VolumeUsageSchema>[] = [];
        for (const line of lines) {
          const parsed = parseDfHumanLine(line);
          if (!parsed) continue;
          const target = line.trim().split(/\s+/).slice(4).join(" ");
          let status: "ok" | "warning" | "critical" = "ok";
          if (parsed.usePercent >= criticalPercent) status = "critical";
          else if (parsed.usePercent >= warnPercent) status = "warning";
          volumes.push({
            path: target,
            totalBytes: parsed.totalBytes,
            usedBytes: parsed.usedBytes,
            availBytes: parsed.availBytes,
            usePercent: parsed.usePercent,
            status,
          });
        }

        const anyWarning = volumes.some((v) => v.status === "warning");
        const anyCritical = volumes.some((v) => v.status === "critical");

        const handle = await context.writeResource("disk_usage", "disk_usage", {
          checkedAt,
          host: sshHost,
          volumes,
          anyWarning,
          anyCritical,
        });
        return { dataHandles: [handle] };
      },
    },
    checkDsm: {
      description:
        "Query volume usage + pool health over the DSM web API — for boxes with SSH disabled",
      arguments: z.object({}),
      execute: async (_args: ExecuteArgs, context: ExecuteContext) => {
        const {
          sshHost,
          sshUser,
          warnPercent,
          criticalPercent,
          dsmPort,
          skipTlsVerify,
        } = context.globalArgs;
        const dsmUser = context.globalArgs.dsmUser ?? sshUser;
        const dsmPassword = context.globalArgs.dsmPassword;
        if (!dsmPassword) {
          throw new Error(
            "checkDsm needs globalArgs.dsmPassword (wire it from a vault)",
          );
        }
        const checkedAt = new Date().toISOString();
        const base = `https://${sshHost}:${dsmPort}`;

        const rawPaths = context.globalArgs.paths;
        const wantPaths: string[] | null = Array.isArray(rawPaths)
          ? rawPaths
          : (typeof rawPaths === "string" && rawPaths.trim().startsWith("[")
            ? JSON.parse(rawPaths)
            : null); // null = every volume DSM reports

        const auth = await dsmCall(base, skipTlsVerify, {
          api: "SYNO.API.Auth",
          version: "6",
          method: "login",
          account: dsmUser,
          passwd: dsmPassword,
          session: "DiskMonitor",
          format: "sid",
        });
        try {
          const info = await dsmCall(base, skipTlsVerify, {
            api: "SYNO.Storage.CGI.Storage",
            version: "1",
            method: "load_info",
            _sid: auth.sid,
          });

          const volumes: z.infer<typeof VolumeUsageSchema>[] = [];
          for (const v of info.volumes ?? []) {
            const path = v.vol_path ?? v.id;
            if (wantPaths && !wantPaths.includes(path)) continue;
            const totalBytes = Number(v.size?.total ?? 0);
            const usedBytes = Number(v.size?.used ?? 0);
            if (!totalBytes) continue;
            const usePercent = Math.round((usedBytes / totalBytes) * 10000) /
              100;
            let status: "ok" | "warning" | "critical" = "ok";
            if (usePercent >= criticalPercent) status = "critical";
            else if (usePercent >= warnPercent) status = "warning";
            volumes.push({
              path,
              totalBytes,
              usedBytes,
              availBytes: totalBytes - usedBytes,
              usePercent,
              status,
            });
          }

          // deno-lint-ignore no-explicit-any
          const pools = (info.storagePools ?? []).map((p: any) => ({
            id: p.id ?? "?",
            status: p.status ?? "unknown",
            percentDone: p.progress?.percent != null &&
                p.progress.percent !== "-1"
              ? Number(p.progress.percent)
              : null,
            remainingSeconds: p.progress?.remaining_time ?? null,
          }));

          const anyWarning = volumes.some((v) => v.status === "warning");
          const anyCritical = volumes.some((v) => v.status === "critical");

          const handle = await context.writeResource(
            "disk_usage",
            "disk_usage",
            {
              checkedAt,
              host: sshHost,
              volumes,
              anyWarning,
              anyCritical,
              pools,
            },
          );
          return { dataHandles: [handle] };
        } finally {
          await dsmCall(base, skipTlsVerify, {
            api: "SYNO.API.Auth",
            version: "6",
            method: "logout",
            session: "DiskMonitor",
            _sid: auth.sid,
          }).catch(() => {});
        }
      },
    },
  },
};
