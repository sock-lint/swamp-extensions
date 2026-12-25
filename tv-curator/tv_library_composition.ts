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

function pct(n: number, total: number): string {
  if (total === 0) return "0%";
  return `${((n / total) * 100).toFixed(1)}%`;
}

function median(arr: number[]): number | undefined {
  if (arr.length === 0) return undefined;
  const sorted = arr.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return undefined;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

type ScoredSeries = {
  sonarrId: number;
  title: string;
  year?: number;
  sizeOnDisk: number;
  episodeCount: number;
  episodeFileCount: number;
  percentOfEpisodes: number;
  status?: string;
  added?: string;
  playCount: number;
  inSeerr: boolean;
  tagNames?: string[];
  score: number;
  breakdown: Record<string, number>;
};

type ScoresFile = {
  scannedAt: string;
  totalScored: number;
  series: ScoredSeries[];
};

const SCORE_BUCKETS = [
  { label: "Spine (≥80)", min: 80, max: Infinity },
  { label: "Strong (50 to <80)", min: 50, max: 80 },
  { label: "Solid (20 to <50)", min: 20, max: 50 },
  { label: "Neutral (0 to <20)", min: 0, max: 20 },
  { label: "Weak (>−20 to <0)", min: -20, max: 0 },
  { label: "Very weak (≤−20)", min: -Infinity, max: -20 },
] as const;

const TENURE_BUCKETS = [
  { label: "New (<30d)", minDays: 0, maxDays: 30 },
  { label: "Recent (30d–1y)", minDays: 30, maxDays: 365 },
  { label: "Tenured (1y–2y)", minDays: 365, maxDays: 730 },
  { label: "Long-tenured (≥2y)", minDays: 730, maxDays: Infinity },
] as const;

const WATCH_BUCKETS = [
  { label: "Never (0)", min: 0, max: 0 },
  { label: "Once (1)", min: 1, max: 1 },
  { label: "Few (2–3)", min: 2, max: 3 },
  { label: "Many (4+)", min: 4, max: Infinity },
] as const;

const COMPLETENESS_BUCKETS = [
  { label: "Complete (100%)", min: 100, max: Infinity },
  { label: "Near-complete (90 to <100%)", min: 90, max: 100 },
  { label: "Partial (50 to <90%)", min: 50, max: 90 },
  { label: "Sparse (>0 to <50%)", min: 0, max: 50 },
  { label: "Empty aired series (0%)", min: 0, max: 0 },
] as const;

export const report = {
  name: "@lint/tv-library-composition",
  description:
    "Library-wide composition for TV: score distribution, tenure, watch coverage, provenance, series status, completeness, protection",
  scope: "method" as const,
  labels: ["tv", "curation", "composition"],
  execute: async (context: Context) => {
    if (context.methodName !== "score") {
      return {
        markdown: "_tv-library-composition runs only after `score`_",
        json: { skipped: true, reason: "wrong_method" },
      };
    }
    if (context.executionStatus !== "succeeded") {
      return {
        markdown: "_score did not succeed; skipping_",
        json: { skipped: true, reason: "execution_failed" },
      };
    }

    const modelType = typeof context.modelType === "string"
      ? context.modelType
      : (context.modelType?.normalized ?? context.modelType?.raw ?? "");

    const handle = currentHandle(context, "scores");
    if (
      !handle ||
      !["@homelab/tv-curator", "@lint/tv-curator"].includes(modelType)
    ) {
      return {
        markdown: "_no current scores data_",
        json: { skipped: true, reason: "no_scores" },
      };
    }
    let scoresData: ScoresFile;
    try {
      const bytes = await context.dataRepository.getContent(
        modelType,
        context.modelId,
        handle.name,
        handle.version,
      );
      if (!bytes || bytes.length > 16 * 1024 * 1024) {
        throw new Error("Unreadable scores");
      }
      scoresData = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );
      if (
        !scoresData || !Array.isArray(scoresData.series) ||
        !scoresData.series.every((series) =>
          series !== null && typeof series === "object"
        ) ||
        typeof scoresData.scannedAt !== "string" ||
        !Number.isFinite(Date.parse(scoresData.scannedAt))
      ) {
        throw new Error("Invalid scores");
      }
    } catch {
      return {
        markdown: "_current scores data is unavailable_",
        json: { skipped: true, reason: "scores_invalid" },
      };
    }

    const series = scoresData.series;
    const total = series.length;
    const size = (value: number) =>
      Number.isFinite(value) && value > 0 ? value : 0;
    const totalBytes = series.reduce((s, x) => s + size(x.sizeOnDisk), 0);
    const totalEpisodes = series.reduce(
      (s, x) => s + size(x.episodeFileCount),
      0,
    );
    const scannedAt = scoresData.scannedAt;
    const scanTs = Date.parse(scannedAt);

    const scoreBuckets = SCORE_BUCKETS.map((b) => ({
      label: b.label,
      min: b.min,
      max: b.max,
      count: 0,
      bytes: 0,
    }));
    for (const s of series) {
      const b = Number.isFinite(s.score)
        ? scoreBuckets.find((b) =>
          b.max === -20
            ? s.score <= b.max
            : b.min === -20
            ? s.score > b.min && s.score < b.max
            : s.score >= b.min && s.score < b.max
        )
        : undefined;
      if (b) {
        b.count += 1;
        b.bytes += size(s.sizeOnDisk);
      }
    }

    const tenureBuckets = TENURE_BUCKETS.map((b) => ({
      label: b.label,
      minDays: b.minDays,
      maxDays: b.maxDays,
      count: 0,
      bytes: 0,
      scores: [] as number[],
    }));
    let unknownTenureCount = 0;
    for (const s of series) {
      if (!s.added) {
        unknownTenureCount += 1;
        continue;
      }
      const ageDays = (scanTs - Date.parse(s.added)) / 86400000;
      const b = tenureBuckets.find((b) =>
        ageDays >= b.minDays && ageDays < b.maxDays
      );
      if (b) {
        b.count += 1;
        b.bytes += size(s.sizeOnDisk);
        b.scores.push(s.score);
      } else unknownTenureCount += 1;
    }

    const watchBuckets = WATCH_BUCKETS.map((b) => ({
      label: b.label,
      min: b.min,
      max: b.max,
      count: 0,
      bytes: 0,
    }));
    for (const s of series) {
      const pc = s.playCount;
      const b = Number.isFinite(pc)
        ? watchBuckets.find((b) => pc >= b.min && pc <= b.max)
        : undefined;
      if (b) {
        b.count += 1;
        b.bytes += size(s.sizeOnDisk);
      }
    }

    const seerrCount = series.filter((s) => s.inSeerr).length;
    const autoCount = total - seerrCount;
    const seerrScores = series.filter((s) => s.inSeerr).map((s) => s.score);
    const autoScores = series.filter((s) => !s.inSeerr).map((s) => s.score);

    const byStatus: Record<
      string,
      { count: number; bytes: number; scores: number[] }
    > = Object.create(null);
    for (const s of series) {
      const k = typeof s.status === "string" && s.status.trim()
        ? s.status.toLowerCase()
        : "unknown";
      if (!byStatus[k]) byStatus[k] = { count: 0, bytes: 0, scores: [] };
      byStatus[k].count += 1;
      byStatus[k].bytes += size(s.sizeOnDisk);
      byStatus[k].scores.push(s.score);
    }

    const completenessBuckets = COMPLETENESS_BUCKETS.map((b) => ({
      label: b.label,
      min: b.min,
      max: b.max,
      count: 0,
      bytes: 0,
      missingEpisodes: 0,
    }));
    let noAiredEpisodesCount = 0;
    let upcomingNoAiredEpisodesCount = 0;
    let noAiredEpisodesBytes = 0;
    let unknownCompletenessCount = 0;
    for (const s of series) {
      if (s.episodeCount === 0 && s.episodeFileCount === 0) {
        noAiredEpisodesCount += 1;
        noAiredEpisodesBytes += size(s.sizeOnDisk);
        if (
          typeof s.status === "string" && s.status.toLowerCase() === "upcoming"
        ) {
          upcomingNoAiredEpisodesCount += 1;
        }
        continue;
      }
      const p = s.percentOfEpisodes;
      const b = Number.isFinite(p) && p >= 0 && p <= 100
        ? completenessBuckets.find((b) =>
          b.max === 0
            ? p === 0
            : b.min === 0
            ? p > 0 && p < b.max
            : p >= b.min && p < b.max
        )
        : undefined;
      if (b) {
        b.count += 1;
        b.bytes += size(s.sizeOnDisk);
        b.missingEpisodes += Math.max(
          0,
          size(s.episodeCount) - size(s.episodeFileCount),
        );
      } else unknownCompletenessCount += 1;
    }
    const unknownScoreCount = total -
      scoreBuckets.reduce((sum, bucket) => sum + bucket.count, 0);
    const unknownWatchCount = total -
      watchBuckets.reduce((sum, bucket) => sum + bucket.count, 0);

    const protectedSeries = series.filter(
      (s) => (s.breakdown?.protectionTag ?? 0) > 0,
    );
    const protectedScores = protectedSeries.map((s) => s.score).filter(
      Number.isFinite,
    );
    const protectedMin = protectedScores.length
      ? Math.min(...protectedScores)
      : undefined;
    const protectedMax = protectedScores.length
      ? Math.max(...protectedScores)
      : undefined;
    const protectedShielding =
      protectedSeries.filter((s) =>
        s.score - (s.breakdown?.protectionTag ?? 0) <= -5
      ).length;

    const top20 = series.filter((s) => Number.isFinite(s.score)).sort((a, b) =>
      b.score - a.score
    ).slice(0, 20);

    const biggestUnwatched = series
      .filter((s) => s.playCount === 0)
      .sort((a, b) => (b.sizeOnDisk ?? 0) - (a.sizeOnDisk ?? 0))
      .slice(0, 10);

    const lines: string[] = [];
    lines.push(`# TV Library Composition — ${cell(scannedAt)}`);
    lines.push("");
    lines.push("## Snapshot");
    lines.push("");
    lines.push(`- Series scored **${total}**`);
    lines.push(`- Episode files on disk **${totalEpisodes}**`);
    lines.push(`- Total on disk **${fmtBytes(totalBytes)}**`);
    lines.push("");

    lines.push("## Score distribution");
    lines.push("");
    lines.push("| Tier | Count | % | Storage |");
    lines.push("|---|---:|---:|---:|");
    for (const b of scoreBuckets) {
      lines.push(
        `| ${b.label} | ${b.count} | ${pct(b.count, total)} | ${
          fmtBytes(b.bytes)
        } |`,
      );
    }
    lines.push("");

    if (unknownScoreCount > 0) {
      lines.push(`Unknown score for ${unknownScoreCount} series.`);
    }
    lines.push("## Series status");
    lines.push("");
    lines.push("| Status | Count | % | Storage | Median score |");
    lines.push("|---|---:|---:|---:|---:|");
    for (const [k, v] of Object.entries(byStatus).sort()) {
      lines.push(
        `| ${cell(k)} | ${v.count} | ${pct(v.count, total)} | ${
          fmtBytes(v.bytes)
        } | ${median(v.scores) ?? "—"} |`,
      );
    }
    lines.push("");

    lines.push("## Completeness");
    lines.push("");
    lines.push(
      "How fully each series is downloaded using Sonarr’s tracked episode counts.",
    );
    lines.push("");
    lines.push("| Bucket | Count | % | Storage | Missing eps |");
    lines.push("|---|---:|---:|---:|---:|");
    for (const b of completenessBuckets) {
      lines.push(
        `| ${b.label} | ${b.count} | ${pct(b.count, total)} | ${
          fmtBytes(b.bytes)
        } | ${b.missingEpisodes} |`,
      );
    }
    lines.push(
      `| No aired episodes | ${noAiredEpisodesCount} | ${
        pct(noAiredEpisodesCount, total)
      } | ${fmtBytes(noAiredEpisodesBytes)} | — |`,
    );
    if (unknownCompletenessCount > 0) {
      lines.push(
        `| Unknown | ${unknownCompletenessCount} | ${
          pct(unknownCompletenessCount, total)
        } | — | — |`,
      );
    }
    lines.push("");
    lines.push(
      `${upcomingNoAiredEpisodesCount} upcoming series have no aired episodes. Completeness is pending for series with zero tracked episodes and zero files.`,
    );
    lines.push("");
    lines.push("## Tenure");
    lines.push("");
    lines.push("| Bucket | Count | % | Storage | Median score |");
    lines.push("|---|---:|---:|---:|---:|");
    for (const b of tenureBuckets) {
      const med = median(b.scores);
      lines.push(
        `| ${b.label} | ${b.count} | ${pct(b.count, total)} | ${
          fmtBytes(b.bytes)
        } | ${med ?? "—"} |`,
      );
    }
    if (unknownTenureCount > 0) {
      lines.push(
        `| (unknown added date) | ${unknownTenureCount} | ${
          pct(unknownTenureCount, total)
        } | — | — |`,
      );
    }
    lines.push("");

    lines.push("## Watch coverage");
    lines.push("");
    lines.push("| Plays | Count | % | Storage |");
    lines.push("|---|---:|---:|---:|");
    for (const b of watchBuckets) {
      lines.push(
        `| ${b.label} | ${b.count} | ${pct(b.count, total)} | ${
          fmtBytes(b.bytes)
        } |`,
      );
    }
    lines.push("");

    if (unknownWatchCount > 0) {
      lines.push(`Unknown watch count for ${unknownWatchCount} series.`);
    }
    lines.push("## Provenance");
    lines.push("");
    lines.push("| Source | Count | % | Median score |");
    lines.push("|---|---:|---:|---:|");
    lines.push(
      `| Seerr-requested | ${seerrCount} | ${pct(seerrCount, total)} | ${
        median(seerrScores) ?? "—"
      } |`,
    );
    lines.push(
      `| Auto-imported | ${autoCount} | ${pct(autoCount, total)} | ${
        median(autoScores) ?? "—"
      } |`,
    );
    lines.push("");

    lines.push("## Protected library");
    lines.push("");
    if (protectedSeries.length === 0) {
      lines.push("_No series carry a curator protection tag._");
    } else {
      lines.push(
        `**${protectedSeries.length}** series (${
          pct(protectedSeries.length, total)
        }) carry a protection tag. ` +
          `Score range is **${number(protectedMin)}** to **${
            number(protectedMax)
          }**.`,
      );
      if (protectedShielding > 0) {
        lines.push("");
        lines.push(
          `> ${protectedShielding} protected series have a natural score at or below the fixed −5 baseline before the tag bonus.`,
        );
      }
    }
    lines.push("");

    lines.push("## Top 20 highest-scored");
    lines.push("");
    lines.push("| Score | Title (Year) | Status | Eps | Plays | Size |");
    lines.push("|---:|---|---|---:|---:|---:|");
    for (const s of top20) {
      lines.push(
        `| ${number(s.score)} | ${cell(s.title)} (${number(s.year)}) | ${
          cell(s.status)
        } | ${number(s.episodeFileCount)}/${number(s.episodeCount)} | ${
          number(s.playCount)
        }× | ${fmtBytes(s.sizeOnDisk)} |`,
      );
    }
    lines.push("");

    lines.push("## Biggest unwatched");
    lines.push("");
    lines.push(
      "Top 10 by size with `playCount = 0` — surfaces storage hogs you haven't tried yet.",
    );
    lines.push("");
    lines.push("| Size | Score | Title (Year) | Status | Eps |");
    lines.push("|---:|---:|---|---|---:|");
    for (const s of biggestUnwatched) {
      lines.push(
        `| ${fmtBytes(s.sizeOnDisk)} | ${number(s.score)} | ${cell(s.title)} (${
          number(s.year)
        }) | ${cell(s.status)} | ${number(s.episodeFileCount)}/${
          number(s.episodeCount)
        } |`,
      );
    }

    const json = {
      scannedAt,
      totals: {
        seriesCount: total,
        episodeFilesCount: totalEpisodes,
        bytes: totalBytes,
      },
      scoreDistribution: scoreBuckets.map((b) => ({
        label: b.label,
        min: b.min,
        max: b.max,
        count: b.count,
        bytes: b.bytes,
      })),
      unknownScoreCount,
      byStatus: Object.fromEntries(
        Object.entries(byStatus).map(([k, v]) => [k, {
          count: v.count,
          bytes: v.bytes,
          medianScore: median(v.scores) ?? null,
        }]),
      ),
      completeness: completenessBuckets.map((b) => ({
        label: b.label,
        min: b.min,
        max: b.max,
        count: b.count,
        bytes: b.bytes,
        missingEpisodes: b.missingEpisodes,
      })),
      noAiredEpisodes: {
        count: noAiredEpisodesCount,
        upcomingCount: upcomingNoAiredEpisodesCount,
        bytes: noAiredEpisodesBytes,
      },
      unknownCompletenessCount,
      tenure: tenureBuckets.map((b) => ({
        label: b.label,
        minDays: b.minDays,
        maxDays: b.maxDays,
        count: b.count,
        bytes: b.bytes,
        medianScore: median(b.scores) ?? null,
      })),
      unknownTenureCount,
      watchCoverage: watchBuckets.map((b) => ({
        label: b.label,
        count: b.count,
        bytes: b.bytes,
      })),
      unknownWatchCount,
      provenance: {
        seerr: { count: seerrCount, medianScore: median(seerrScores) ?? null },
        auto: { count: autoCount, medianScore: median(autoScores) ?? null },
      },
      protected: {
        count: protectedSeries.length,
        scoreRange: protectedScores.length
          ? { min: protectedMin, max: protectedMax }
          : null,
        shieldingCount: protectedShielding,
        shieldingThreshold: -5,
      },
      top20: top20.map((s) => ({
        score: s.score,
        title: s.title,
        year: s.year,
        status: s.status,
        episodeFileCount: s.episodeFileCount,
        episodeCount: s.episodeCount,
        playCount: s.playCount,
        sizeOnDisk: s.sizeOnDisk,
      })),
      biggestUnwatched: biggestUnwatched.map((s) => ({
        sizeOnDisk: s.sizeOnDisk,
        score: s.score,
        title: s.title,
        year: s.year,
        status: s.status,
        episodeFileCount: s.episodeFileCount,
        episodeCount: s.episodeCount,
      })),
    };

    return { markdown: lines.join("\n"), json };
  },
};
