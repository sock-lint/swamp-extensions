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

function pct(n: number, total: number): string {
  if (total === 0) return "0%";
  return `${((n / total) * 100).toFixed(1)}%`;
}

function median(arr: number[]): number | undefined {
  if (arr.length === 0) return undefined;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

type ScoredMovie = {
  instanceLabel: string;
  radarrId: number;
  title: string;
  year?: number;
  sizeOnDisk: number;
  added?: string;
  playCount: number;
  inSeerr: boolean;
  tagNames?: string[];
  score: number;
  breakdown: Record<string, number>;
};

type ScoresFile = {
  scannedAt: string;
  totalMoviesScored: number;
  movies: ScoredMovie[];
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

export const report = {
  name: "@lint/media-library-composition",
  description:
    "Library-wide score distribution, tenure, watch coverage, provenance, and protection",
  scope: "method" as const,
  labels: ["media", "curation", "composition"],
  execute: async (context: ReportContext) => {
    if (context.methodName !== "score") {
      return {
        markdown: "_media-library-composition runs only after `score`_",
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

    const handle = currentHandle(context, "scores");
    if (
      !handle ||
      !["@lint/media-curator", "@homelab/media-curator"].includes(modelType)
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
        !scoresData || !Array.isArray(scoresData.movies) ||
        !scoresData.movies.every((movie) =>
          movie !== null && typeof movie === "object" &&
          typeof movie.title === "string" &&
          typeof movie.instanceLabel === "string" &&
          Number.isFinite(movie.score)
        ) ||
        typeof scoresData.scannedAt !== "string" ||
        !Number.isFinite(Date.parse(scoresData.scannedAt))
      ) throw new Error("Invalid scores");
    } catch {
      return {
        markdown: "_current scores data is unavailable_",
        json: { skipped: true, reason: "scores_invalid" },
      };
    }

    const movies = scoresData.movies;
    const total = movies.length;
    const totalBytes = movies.reduce((s, m) => s + (m.sizeOnDisk ?? 0), 0);
    const scannedAt = scoresData.scannedAt;
    const scanTs = Date.parse(scannedAt);

    const byInstance: Record<string, { count: number; bytes: number }> = {};
    for (const m of movies) {
      const k = m.instanceLabel || "unknown";
      if (!byInstance[k]) byInstance[k] = { count: 0, bytes: 0 };
      byInstance[k].count += 1;
      byInstance[k].bytes += m.sizeOnDisk ?? 0;
    }

    const scoreBuckets = SCORE_BUCKETS.map((b) => ({
      label: b.label,
      min: b.min,
      max: b.max,
      count: 0,
      bytes: 0,
    }));
    for (const m of movies) {
      const b = scoreBuckets.find((b) =>
        b.max === -20
          ? m.score <= -20
          : m.score > -20 && m.score >= b.min && m.score < b.max
      );
      if (b) {
        b.count += 1;
        b.bytes += m.sizeOnDisk ?? 0;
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
    for (const m of movies) {
      const addedTs = typeof m.added === "string" ? Date.parse(m.added) : NaN;
      if (!Number.isFinite(addedTs) || addedTs > scanTs) {
        unknownTenureCount += 1;
        continue;
      }
      const ageDays = (scanTs - addedTs) / 86400000;
      const b = tenureBuckets.find((b) =>
        ageDays >= b.minDays && ageDays < b.maxDays
      );
      if (b) {
        b.count += 1;
        b.bytes += m.sizeOnDisk ?? 0;
        b.scores.push(m.score);
      }
    }

    const watchBuckets = WATCH_BUCKETS.map((b) => ({
      label: b.label,
      min: b.min,
      max: b.max,
      count: 0,
      bytes: 0,
    }));
    for (const m of movies) {
      const pc = m.playCount ?? 0;
      const b = watchBuckets.find((b) => pc >= b.min && pc <= b.max);
      if (b) {
        b.count += 1;
        b.bytes += m.sizeOnDisk ?? 0;
      }
    }

    const seerrCount = movies.filter((m) => m.inSeerr).length;
    const autoCount = total - seerrCount;
    const seerrScores = movies.filter((m) => m.inSeerr).map((m) => m.score);
    const autoScores = movies.filter((m) => !m.inSeerr).map((m) => m.score);

    // protectionTag > 0 is the canonical curator signal (see media_curator.ts: 200 when matched)
    const protectedMovies = movies.filter(
      (m) => (m.breakdown?.protectionTag ?? 0) > 0,
    );
    const protectedScores = protectedMovies.map((m) => m.score);
    const protectedMin = protectedScores.length
      ? Math.min(...protectedScores)
      : undefined;
    const protectedMax = protectedScores.length
      ? Math.max(...protectedScores)
      : undefined;
    // "Natural" score (score minus the protection bonus) tells us how many would otherwise drop
    const protectedShielding =
      protectedMovies.filter((m) =>
        m.score - (m.breakdown?.protectionTag ?? 0) <= -5
      ).length;

    const top20 = [...movies].sort((a, b) => b.score - a.score).slice(0, 20);

    const biggestUnwatched = movies
      .filter((m) => (m.playCount ?? 0) === 0)
      .sort((a, b) => (b.sizeOnDisk ?? 0) - (a.sizeOnDisk ?? 0))
      .slice(0, 10);

    const lines: string[] = [];
    lines.push(`# Media Library Composition — ${scannedAt}`);
    lines.push("");
    lines.push("## Snapshot");
    lines.push("");
    lines.push(`- **${total}** movies scored`);
    lines.push(`- **${fmtBytes(totalBytes)}** total on disk`);
    lines.push("");
    lines.push("| Instance | Count | Storage |");
    lines.push("|---|---:|---:|");
    for (const [k, v] of Object.entries(byInstance).sort()) {
      lines.push(`| ${cell(k)} | ${v.count} | ${fmtBytes(v.bytes)} |`);
    }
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
        `| Unknown added date | ${unknownTenureCount} | ${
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
    if (protectedMovies.length === 0) {
      lines.push("_No movies carry a curator protection tag._");
    } else {
      lines.push(
        `**${protectedMovies.length}** movies (${
          pct(protectedMovies.length, total)
        }) carry a protection tag. ` +
          `Scores range from **${protectedMin}** to **${protectedMax}**.`,
      );
      if (protectedShielding > 0) {
        lines.push("");
        lines.push(
          `> ${protectedShielding} protected movies have a natural score at or below the fixed −5 baseline before the tag bonus.`,
        );
      }
    }
    lines.push("");

    lines.push("## Top 20 highest-scored");
    lines.push("");
    lines.push("| Score | Title (Year) | Inst | Plays | Size |");
    lines.push("|---:|---|---|---:|---:|");
    for (const m of top20) {
      lines.push(
        `| ${m.score} | ${cell(m.title)} (${m.year ?? "?"}) | ${
          cell(m.instanceLabel)
        } | ${m.playCount}× | ${fmtBytes(m.sizeOnDisk)} |`,
      );
    }
    lines.push("");

    lines.push("## Biggest unwatched");
    lines.push("");
    lines.push(
      "Top 10 by size with `playCount = 0` — surfaces storage hogs you haven't tried yet (high-score titles can still be here).",
    );
    lines.push("");
    lines.push("| Size | Score | Title (Year) | Inst |");
    lines.push("|---:|---:|---|---|");
    for (const m of biggestUnwatched) {
      lines.push(
        `| ${fmtBytes(m.sizeOnDisk)} | ${m.score} | ${cell(m.title)} (${
          m.year ?? "?"
        }) | ${cell(m.instanceLabel)} |`,
      );
    }

    const json = {
      scannedAt,
      totals: { count: total, bytes: totalBytes },
      byInstance,
      scoreDistribution: scoreBuckets.map((b) => ({
        label: b.label,
        min: b.min,
        max: b.max,
        count: b.count,
        bytes: b.bytes,
      })),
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
      provenance: {
        seerr: { count: seerrCount, medianScore: median(seerrScores) ?? null },
        auto: { count: autoCount, medianScore: median(autoScores) ?? null },
      },
      protected: {
        count: protectedMovies.length,
        scoreRange: protectedScores.length
          ? { min: protectedMin, max: protectedMax }
          : null,
        shieldingCount: protectedShielding,
        shieldingThreshold: -5,
      },
      top20: top20.map((m) => ({
        score: m.score,
        title: m.title,
        year: m.year,
        instanceLabel: m.instanceLabel,
        playCount: m.playCount,
        sizeOnDisk: m.sizeOnDisk,
      })),
      biggestUnwatched: biggestUnwatched.map((m) => ({
        sizeOnDisk: m.sizeOnDisk,
        score: m.score,
        title: m.title,
        year: m.year,
        instanceLabel: m.instanceLabel,
      })),
    };

    return { markdown: lines.join("\n"), json };
  },
};
