import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { report as publishedDrop } from "./media_curator.ts";
import { report as publishedComposition } from "./media_library_composition.ts";

const AT = "2026-11-09T20:00:00.000Z";
const movie = {
  instanceLabel: "Movies | <main>",
  radarrId: 1,
  title: "A | [Movie]\n<extra>",
  year: 2020,
  path: "/movies/one",
  sizeOnDisk: 1024 ** 3,
  added: "2025-01-01T00:00:00Z",
  monitored: false,
  playCount: 0,
  inSeerr: true,
  seerrRequestedBy: "User | <one>",
  collectionSiblingCount: 1,
  score: -20,
  breakdown: { protectionTag: 0 },
  reasons: ["Weak | <reviews>"],
};

type Context = Parameters<typeof publishedDrop.execute>[0];
type Handle = NonNullable<Context["dataHandles"]>[number];
type FixtureMovie = Omit<typeof movie, "added"> & { added?: string };

function fixture(style: "current" | "legacy", empty = false) {
  const movies: FixtureMovie[] = empty ? [] : [movie];
  const resources = {
    scores: { scannedAt: AT, totalMoviesScored: movies.length, movies },
    summary: {
      scannedAt: AT,
      totalScored: movies.length,
      inSeerrCount: movies.length,
      watchedCount: 0,
      neverWatchedCount: movies.length,
      unmonitoredCount: movies.length,
      dropCandidateCount: movies.length,
      dropCandidateBytes: empty ? 0 : movie.sizeOnDisk,
      byScoreBucket: { high: 0, mid: 0, low: 0, veryLow: movies.length },
    },
    drop_candidates: {
      scannedAt: AT,
      threshold: -5,
      count: movies.length,
      totalReclaimBytes: empty ? 0 : movie.sizeOnDisk,
      candidates: movies,
    },
  };
  const reads: unknown[][] = [];
  const context: Context = {
    methodName: "score",
    executionStatus: "succeeded",
    modelType: { normalized: "@lint/media-curator" },
    modelId: "curator-fixture",
    dataHandles: Object.keys(resources).map((name) => ({
      name,
      version: 7,
      ...(style === "current"
        ? { specName: name }
        : { metadata: { tags: { specName: name } } }),
    })),
    dataRepository: {
      getContent(...args) {
        reads.push(args);
        const data = resources[args[2] as keyof typeof resources];
        return Promise.resolve(new TextEncoder().encode(JSON.stringify(data)));
      },
    },
  };
  return { context, reads, resources };
}

for (
  const [label, report, specs] of [
    ["published drop", publishedDrop, ["summary", "drop_candidates"]],
    ["published composition", publishedComposition, ["scores"]],
  ] as const
) {
  Deno.test(`${label} reads exact current and legacy resource versions`, async () => {
    for (const style of ["current", "legacy"] as const) {
      const { context, reads } = fixture(style);
      const result = await report.execute(context);
      assertEquals("skipped" in result.json, false);
      assertStringIncludes(result.markdown, "2026-11-09");
      assertStringIncludes(result.markdown, "A \\| \\[Movie\\] &lt;extra&gt;");
      assertStringIncludes(result.markdown, "Movies \\| &lt;main&gt;");
      assertEquals(
        reads,
        specs.map((
          name,
        ) => ["@lint/media-curator", "curator-fixture", name, 7]),
      );
    }
  });

  Deno.test(`${label} rejects conflicting spec metadata before any resource reads`, async () => {
    const { context, reads } = fixture("current");
    context.dataHandles = (context.dataHandles ?? []).map((handle) => ({
      ...handle,
      specName: "unrelated",
      metadata: { tags: { specName: handle.name } },
    }));
    const result = await report.execute(context);
    assertEquals("skipped" in result.json && result.json.skipped, true);
    assertEquals(reads, []);
  });

  Deno.test(`${label} rejects wrong-domain models and keeps both movie namespaces`, async () => {
    for (
      const modelType of [
        "@lint/tv-curator",
        "@homelab/tv-curator",
        "@other/media-curator",
      ]
    ) {
      const { context, reads } = fixture("current");
      const result = await report.execute({ ...context, modelType });
      assertEquals("skipped" in result.json && result.json.skipped, true);
      assertEquals(reads, []);
    }
    for (const modelType of ["@lint/media-curator", "@homelab/media-curator"]) {
      const { context, reads } = fixture("current");
      const result = await report.execute({ ...context, modelType });
      assertEquals("skipped" in result.json, false);
      assertEquals(reads.map((read) => read[0]), specs.map(() => modelType));
    }
  });

  Deno.test(`${label} rejects ambiguous and invalid current handles before reading`, async () => {
    const target = specs[0];
    const changes: Array<(handle: Handle) => Handle[]> = [
      (handle) => [{ ...handle, name: "wrong-name" }],
      (handle) => [handle, { ...handle, version: 8 }],
      (handle) => [{ ...handle, specName: "wrong-spec" }],
      (
        handle,
      ) => [{ ...handle, metadata: { tags: { specName: "wrong-spec" } } }],
      (handle) => [{ ...handle, kind: "file" }],
      ...[0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(
        (version) => (handle: Handle) => [{ ...handle, version }],
      ),
    ];
    for (const change of changes) {
      const { context, reads } = fixture("current");
      context.dataHandles = (context.dataHandles ?? []).flatMap((handle) =>
        handle.name === target ? change(handle) : [handle]
      );
      const result = await report.execute(context);
      assertEquals("skipped" in result.json && result.json.skipped, true);
      assertEquals(reads, []);
    }
    for (const dataHandles of [undefined, []]) {
      const { context, reads } = fixture("current");
      const result = await report.execute({ ...context, dataHandles });
      assertEquals("skipped" in result.json && result.json.skipped, true);
      assertEquals(reads, []);
    }
  });

  Deno.test(`${label} rejects unreadable current resources`, async () => {
    for (
      const raw of [
        null,
        new TextEncoder().encode("{bad json"),
        new TextEncoder().encode("null"),
      ]
    ) {
      const { context } = fixture("current");
      context.dataRepository.getContent = () => Promise.resolve(raw);
      const result = await report.execute(context);
      assertEquals("skipped" in result.json && result.json.skipped, true);
    }
  });

  Deno.test(`${label} handles an empty library`, async () => {
    const { context } = fixture("current", true);
    const result = await report.execute(context);
    assertEquals("skipped" in result.json, false);
    assertEquals(result.markdown.includes("NaN"), false);
    assertEquals(result.markdown.includes("undefined"), false);
    assertStringIncludes(result.markdown, "**0** movies scored");
  });

  Deno.test(`${label} skips failed and unrelated methods without resource reads`, async () => {
    for (
      const overrides of [
        { methodName: "sync" },
        { executionStatus: "failed" },
      ]
    ) {
      const { context, reads } = fixture("current");
      const result = await report.execute({ ...context, ...overrides });
      assertEquals("skipped" in result.json && result.json.skipped, true);
      assertEquals(reads, []);
    }
  });
}

Deno.test("published reports use the package namespace", () => {
  assertEquals(publishedDrop.name, "@lint/media-curator");
  assertEquals(publishedComposition.name, "@lint/media-library-composition");
});

for (
  const [label, report] of [["published drop", publishedDrop]] as const
) {
  Deno.test(`${label} rejects summary and candidate data from different scans`, async () => {
    const { context, resources } = fixture("current");
    resources.drop_candidates.scannedAt = "2026-11-08T20:00:00.000Z";
    const result = await report.execute(context);
    assertEquals(result.json.skipped, true);
    assertEquals(result.json.reason, "current_resources_invalid");
  });
}

for (
  const [label, report] of [[
    "published composition",
    publishedComposition,
  ]] as const
) {
  Deno.test(`${label} assigns every finite fractional score to exactly one bucket`, async () => {
    const { context, resources } = fixture("current");
    const scores = [
      -100,
      -20,
      -19.5,
      -1,
      -0.5,
      0,
      19.5,
      20,
      49.5,
      50,
      79.5,
      80,
      100,
    ];
    resources.scores.movies = scores.map((score, index) => ({
      ...movie,
      radarrId: index + 1,
      score,
    }));
    resources.scores.totalMoviesScored = scores.length;
    const result = await report.execute(context);
    if (!("scoreDistribution" in result.json)) {
      throw new Error("Composition unexpectedly skipped");
    }
    assertEquals(result.json.scoreDistribution.map((bucket) => bucket.count), [
      2,
      2,
      2,
      2,
      3,
      2,
    ]);
    assertEquals(
      result.json.scoreDistribution.reduce(
        (sum, bucket) => sum + bucket.count,
        0,
      ),
      scores.length,
    );
    assertEquals(
      result.json.scoreDistribution.reduce(
        (sum, bucket) => sum + bucket.bytes,
        0,
      ),
      scores.length * movie.sizeOnDisk,
    );
  });

  Deno.test(`${label} counts missing, invalid and future added dates as unknown tenure`, async () => {
    const { context, resources } = fixture("current");
    resources.scores.movies = [
      { ...movie, added: undefined },
      { ...movie, added: "not-a-date" },
      { ...movie, added: "2026-11-10T20:00:00.000Z" },
      { ...movie, added: AT },
      { ...movie, added: "2026-11-08T20:00:00.000Z" },
    ];
    resources.scores.totalMoviesScored = resources.scores.movies.length;
    const result = await report.execute(context);
    if (!("tenure" in result.json)) {
      throw new Error("Composition unexpectedly skipped");
    }
    assertEquals(result.json.unknownTenureCount, 3);
    assertEquals(
      result.json.tenure.reduce((sum, bucket) => sum + bucket.count, 0),
      2,
    );
    assertEquals(
      result.json.tenure.reduce((sum, bucket) => sum + bucket.count, 0) +
        result.json.unknownTenureCount,
      5,
    );
    assertStringIncludes(result.markdown, "Unknown added date | 3");
  });
}
