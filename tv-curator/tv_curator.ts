type Handle = {
  name: string;
  version: number;
  specName?: string;
  kind?: string;
  metadata?: { tags?: { specName?: string } };
};

type Context = {
  methodName: string;
  executionStatus: string;
  modelType: string | { normalized?: string; raw?: string };
  modelId: string;
  dataHandles?: readonly Handle[];
  dataRepository: {
    getContent(
      type: string,
      modelId: string,
      name: string,
      version: number,
    ): Promise<Uint8Array | null>;
  };
};

function cell(value: unknown): string {
  return (String(value ?? "").trim() || "—").replace(
    /[\p{Cc}\u2028\u2029]+/gu,
    " ",
  )
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replace(/[\\|`*_[\]~]/g, "\\$&");
}

function number(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? `${value}` : "—";
}

function currentHandle(context: Context, name: string): Handle | undefined {
  const matches = (context.dataHandles ?? []).filter((handle) =>
    handle.name === name
  );
  if (matches.length !== 1) return undefined;
  const [handle] = matches;
  if (
    (handle.specName ?? handle.metadata?.tags?.specName) !== name ||
    (handle.specName !== undefined &&
      handle.metadata?.tags?.specName !== undefined &&
      handle.specName !== handle.metadata.tags.specName) ||
    (handle.kind !== undefined && handle.kind !== "resource") ||
    !Number.isSafeInteger(handle.version) || handle.version < 1
  ) return undefined;
  return handle;
}

function fmtBytes(n: number): string {
  if (typeof n !== "number" || !Number.isFinite(n)) return "—";
  if (n <= 0) return "0 B";
  if (n >= 1024 ** 4) return (n / 1024 ** 4).toFixed(2) + " TiB";
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(1) + " GiB";
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + " MiB";
  return `${n} B`;
}

type Scored = {
  sonarrId: number;
  tvdbId?: number;
  title: string;
  year?: number;
  path: string;
  sizeOnDisk: number;
  episodeCount: number;
  episodeFileCount: number;
  percentOfEpisodes: number;
  status?: string;
  playCount: number;
  inSeerr: boolean;
  seerrRequestedBy?: string;
  rating?: number;
  tagNames?: string[];
  score: number;
  reasons: string[];
};

type Summary = {
  scannedAt: string;
  totalScored: number;
  endedCount: number;
  continuingCount: number;
  inSeerrCount: number;
  watchedCount: number;
  neverWatchedCount: number;
  dropCandidateCount: number;
  dropCandidateBytes: number;
  byScoreBucket: { high: number; mid: number; low: number; veryLow: number };
};

type DropCandidates = {
  scannedAt: string;
  threshold: number;
  count: number;
  totalReclaimBytes: number;
  candidates: Scored[];
};

export const report = {
  name: "@lint/tv-curator",
  description: "Score-driven keep/drop recommendations for the TV library",
  scope: "method" as const,
  labels: ["tv", "curation"],
  execute: async (context: Context) => {
    if (context.methodName !== "score") {
      return {
        markdown: "_tv-curator report only runs after `score`_",
        json: { skipped: true },
      };
    }
    if (context.executionStatus !== "succeeded") {
      return { markdown: "_score did not succeed_", json: { skipped: true } };
    }
    const modelType = typeof context.modelType === "string"
      ? context.modelType
      : (context.modelType?.normalized ?? context.modelType?.raw ?? "");

    const summaryHandle = currentHandle(context, "summary");
    const candidatesHandle = currentHandle(context, "drop_candidates");
    if (
      !summaryHandle || !candidatesHandle || ![
        "@lint/tv-curator",
        "@homelab/tv-curator",
      ].includes(modelType)
    ) {
      return {
        markdown: "_no current curator data_",
        json: { skipped: true, reason: "current_resources_missing" },
      };
    }

    let summary: Summary;
    let candidates: DropCandidates;
    try {
      const read = async (handle: Handle) => {
        const bytes = await context.dataRepository.getContent(
          modelType,
          context.modelId,
          handle.name,
          handle.version,
        );
        if (!bytes || bytes.length > 16 * 1024 * 1024) {
          throw new Error("Unreadable curator data");
        }
        return JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        );
      };
      summary = await read(summaryHandle);
      candidates = await read(candidatesHandle);
      if (
        !summary || !candidates || !summary.byScoreBucket ||
        typeof summary.scannedAt !== "string" ||
        !Number.isFinite(Date.parse(summary.scannedAt)) ||
        summary.scannedAt !== candidates.scannedAt ||
        !Array.isArray(candidates.candidates) ||
        !candidates.candidates.every((candidate) =>
          candidate !== null && typeof candidate === "object"
        )
      ) {
        throw new Error("Inconsistent curator data");
      }
    } catch {
      return {
        markdown: "_current curator data is unavailable_",
        json: { skipped: true, reason: "current_resources_invalid" },
      };
    }

    const lines: string[] = [];
    lines.push(`# TV Curator — ${cell(summary.scannedAt)}`);
    lines.push("");
    lines.push("## Library health");
    lines.push("");
    lines.push(`- Series scored **${number(summary.totalScored)}**`);
    lines.push(
      `- Ended ${number(summary.endedCount)} | Continuing ${
        number(summary.continuingCount)
      }`,
    );
    lines.push(
      `- Seerr-requested **${number(summary.inSeerrCount)}**`,
    );
    lines.push(
      `- Watched ≥1 episode in Plex **${number(summary.watchedCount)}**`,
    );
    lines.push(`- Never watched **${number(summary.neverWatchedCount)}**`);
    lines.push("");

    lines.push("### Score distribution");
    lines.push("");
    lines.push(`| Tier | Score | Count |`);
    lines.push(`|---|---|---:|`);
    lines.push(
      `| High (keep) | ≥ 50 | ${number(summary.byScoreBucket.high)} |`,
    );
    lines.push(`| Mid | 0 to <50 | ${number(summary.byScoreBucket.mid)} |`);
    lines.push(`| Low | >−20 to <0 | ${number(summary.byScoreBucket.low)} |`);
    lines.push(
      `| Very low | ≤ –20 | ${number(summary.byScoreBucket.veryLow)} |`,
    );
    lines.push("");

    lines.push("## Drop candidates");
    lines.push("");
    lines.push(
      `**${
        number(summary.dropCandidateCount)
      }** series at or below threshold (${number(candidates.threshold)}). ` +
        `Potential reclaim is **${fmtBytes(summary.dropCandidateBytes)}**.`,
    );
    lines.push("");
    const top = candidates.candidates.slice(0, 30);
    lines.push(
      "| Score | Size | Series (Year) | Status | Eps | Watched | Why |",
    );
    lines.push("|---:|---:|---|---|---|---:|---|");
    for (const c of top) {
      const eps = `${number(c.episodeFileCount)}/${number(c.episodeCount)}`;
      const watched =
        typeof c.playCount === "number" && Number.isFinite(c.playCount)
          ? `${c.playCount}×`
          : "—";
      lines.push(
        `| ${number(c.score)} | ${fmtBytes(c.sizeOnDisk)} | ${cell(c.title)} (${
          number(c.year)
        }) | ${cell(c.status)} | ${eps} | ${watched} | ${
          cell(Array.isArray(c.reasons) ? c.reasons.join(". ") : undefined)
        } |`,
      );
    }
    if (candidates.candidates.length > top.length) {
      lines.push(
        `| — | — | _${
          candidates.candidates.length - top.length
        } more_ | — | — | — | — |`,
      );
    }
    lines.push("");
    lines.push("## How to act");
    lines.push("");
    lines.push(
      "Drop a series via `@lint/tv-cleaner.applyDrops`. Dry-run by default. " +
        "Protect a show forever with the `keep-forever` tag in Sonarr.",
    );

    return { markdown: lines.join("\n"), json: { summary, candidates } };
  },
};
