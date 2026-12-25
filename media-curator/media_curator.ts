type Handle = {
  name: string;
  version: number;
  specName?: string;
  kind?: string;
  metadata?: { tags?: Record<string, string> };
};

type ReportContext = {
  methodName: string;
  executionStatus: string;
  modelType: string | { normalized?: string; raw?: string };
  modelId: string;
  dataHandles?: readonly Handle[];
  dataRepository: {
    getContent(
      modelType: string,
      modelId: string,
      name: string,
      version: number,
    ): Promise<Uint8Array | null>;
  };
};

function currentHandle(
  context: ReportContext,
  name: string,
): Handle | undefined {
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

function cell(value: string): string {
  return value.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim()
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replace(/[\\|`*_[\]~]/g, "\\$&");
}

function fmtBytes(n: number): string {
  if (!n || n <= 0) return "0";
  if (n >= 1024 ** 4) return (n / 1024 ** 4).toFixed(2) + " TiB";
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(1) + " GiB";
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + " MiB";
  return `${n} B`;
}

type ScoredMovie = {
  instanceLabel: string;
  radarrId: number;
  tmdbId?: number;
  title: string;
  year?: number;
  path: string;
  sizeOnDisk: number;
  added?: string;
  monitored?: boolean;
  playCount: number;
  lastPlayedUnix?: number;
  inSeerr: boolean;
  seerrRequestedBy?: string;
  bestReviewScore?: number;
  collectionTitle?: string;
  collectionSiblingCount: number;
  score: number;
  breakdown: Record<string, number>;
  reasons: string[];
};

type Summary = {
  scannedAt: string;
  totalScored: number;
  inSeerrCount: number;
  watchedCount: number;
  neverWatchedCount: number;
  unmonitoredCount: number;
  dropCandidateCount: number;
  dropCandidateBytes: number;
  byScoreBucket: { high: number; mid: number; low: number; veryLow: number };
};

type DropCandidates = {
  scannedAt: string;
  threshold: number;
  count: number;
  totalReclaimBytes: number;
  candidates: ScoredMovie[];
};

export const report = {
  name: "@lint/media-curator",
  description: "Score-driven keep/drop recommendations for the media library",
  scope: "method" as const,
  labels: ["media", "curation", "recommendation"],
  execute: async (context: ReportContext) => {
    if (context.methodName !== "score") {
      return {
        markdown: "_media-curator report only runs after `score`_",
        json: { skipped: true, reason: "wrong_method" },
      };
    }
    if (context.executionStatus !== "succeeded") {
      return {
        markdown: "_score failed. Report skipped._",
        json: { skipped: true, reason: "execution_failed" },
      };
    }
    const modelType = typeof context.modelType === "string"
      ? context.modelType
      : (context.modelType?.normalized ?? context.modelType?.raw ?? "");

    const summaryHandle = currentHandle(context, "summary");
    const candidatesHandle = currentHandle(context, "drop_candidates");
    if (
      !summaryHandle || !candidatesHandle ||
      !["@lint/media-curator", "@homelab/media-curator"].includes(modelType)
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
          candidate !== null && typeof candidate === "object" &&
          typeof candidate.title === "string" &&
          typeof candidate.instanceLabel === "string" &&
          Array.isArray(candidate.reasons) &&
          candidate.reasons.every((reason) => typeof reason === "string")
        )
      ) throw new Error("Inconsistent curator data");
    } catch {
      return {
        markdown: "_current curator data is unavailable_",
        json: { skipped: true, reason: "current_resources_invalid" },
      };
    }

    const lines: string[] = [];
    lines.push(`# Media Curator — ${summary.scannedAt}`);
    lines.push("");
    lines.push("## Library health");
    lines.push("");
    lines.push(`- **${summary.totalScored}** movies scored`);
    lines.push(`- **${summary.inSeerrCount}** movies requested via Seerr`);
    lines.push(
      `- **${summary.watchedCount}** movies watched at least once in Plex`,
    );
    lines.push(`- **${summary.neverWatchedCount}** movies never watched`);
    lines.push(
      `- **${summary.unmonitoredCount}** movies unmonitored in Radarr`,
    );
    lines.push("");
    lines.push("### Score distribution");
    lines.push("");
    lines.push(`| Tier | Score range | Count |`);
    lines.push(`|---|---|---:|`);
    lines.push(`| High (keep) | ≥ 50 | ${summary.byScoreBucket.high} |`);
    lines.push(`| Mid | 0 to <50 | ${summary.byScoreBucket.mid} |`);
    lines.push(`| Low | >−20 to <0 | ${summary.byScoreBucket.low} |`);
    lines.push(
      `| Very low (drop?) | ≤ –20 | ${summary.byScoreBucket.veryLow} |`,
    );
    lines.push("");

    lines.push("## Drop candidates");
    lines.push("");
    lines.push(
      `**${summary.dropCandidateCount}** movies scored at or below the threshold (${candidates.threshold}). ` +
        `Removing all candidates would reclaim **${
          fmtBytes(summary.dropCandidateBytes)
        }**.`,
    );
    lines.push("");
    lines.push(
      "Sorted by score (lowest first), tie-broken by size (largest first). " +
        "Each row lists the contributing signals. Their total is the score.",
    );
    lines.push("");

    const top = candidates.candidates.slice(0, 30);
    lines.push(
      "| Score | Size | Title (Year) | Inst | In Seerr | Watched | Why |",
    );
    lines.push("|---:|---:|---|---|---|---:|---|");
    for (const c of top) {
      const reasons = cell(c.reasons.join(" · "));
      const seerr = c.inSeerr
        ? `✓${c.seerrRequestedBy ? ` (${cell(c.seerrRequestedBy)})` : ""}`
        : "—";
      const watched = c.playCount > 0 ? `${c.playCount}×` : "—";
      lines.push(
        `| ${c.score} | ${fmtBytes(c.sizeOnDisk)} | ${cell(c.title)} (${
          c.year ?? "?"
        }) | ${cell(c.instanceLabel)} | ${seerr} | ${watched} | ${reasons} |`,
      );
    }
    if (candidates.candidates.length > top.length) {
      lines.push(
        `| … | | _${candidates.candidates.length - top.length} more_ | | | | |`,
      );
    }
    lines.push("");

    lines.push("## Candidate review");
    lines.push("");
    lines.push(
      "Review each candidate's request provenance, watch history, protection tags, " +
        "and score breakdown before approving removal through the configured cleaner.",
    );

    return {
      markdown: lines.join("\n"),
      json: { summary, dropCandidates: candidates },
    };
  },
};
