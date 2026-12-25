import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { report as drops } from "./tv_curator.ts";
import { report as composition } from "./tv_library_composition.ts";

const AT = "2026-11-09T20:00:00Z";
type Context = Parameters<typeof drops.execute>[0];

function series(overrides: Record<string, unknown> = {}) {
  return {
    sonarrId: 1,
    title: "Example",
    year: 2026,
    path: "/series/example",
    sizeOnDisk: 1024 ** 3,
    episodeCount: 10,
    episodeFileCount: 5,
    percentOfEpisodes: 50,
    status: "continuing",
    added: "2025-10-01T00:00:00Z",
    playCount: 0,
    inSeerr: true,
    score: -5,
    breakdown: { protectionTag: 0 },
    reasons: ["Low score"],
    ...overrides,
  };
}

function payload(items = [series()]) {
  return {
    scores: { scannedAt: AT, totalScored: items.length, series: items },
    summary: {
      scannedAt: AT,
      totalScored: items.length,
      endedCount: 0,
      continuingCount: items.length,
      inSeerrCount: items.length,
      watchedCount: 0,
      neverWatchedCount: items.length,
      dropCandidateCount: items.length,
      dropCandidateBytes: 1024 ** 3,
      byScoreBucket: { high: 0, mid: 0, low: items.length, veryLow: 0 },
    },
    drop_candidates: {
      scannedAt: AT,
      threshold: -5,
      count: items.length,
      totalReclaimBytes: 1024 ** 3,
      candidates: items,
    },
  };
}

function fixture(
  resources: Record<string, unknown> = payload(),
  overrides: Partial<Context> = {},
) {
  const reads: unknown[][] = [];
  const context: Context = {
    methodName: "score",
    executionStatus: "succeeded",
    modelType: { normalized: "@lint/tv-curator" },
    modelId: "current-tv-instance",
    dataHandles: Object.keys(resources).map((name) => ({
      name,
      specName: name,
      version: 7,
      kind: "resource",
    })),
    dataRepository: {
      getContent(...args) {
        reads.push(args);
        return Promise.resolve(
          new TextEncoder().encode(JSON.stringify(resources[args[2]])),
        );
      },
    },
    ...overrides,
  };
  return { context, reads };
}

Deno.test("TV package exports both @lint reports", () => {
  assertEquals(drops.name, "@lint/tv-curator");
  assertEquals(composition.name, "@lint/tv-library-composition");
});

Deno.test("TV reports use native handles and exact current model, name and version", async () => {
  const { context, reads } = fixture();
  const drop = await drops.execute(context);
  const comp = await composition.execute(context);
  assertStringIncludes(drop.markdown, "TV Curator");
  assertStringIncludes(comp.markdown, "TV Library Composition");
  assertEquals(reads, [
    ["@lint/tv-curator", "current-tv-instance", "summary", 7],
    ["@lint/tv-curator", "current-tv-instance", "drop_candidates", 7],
    ["@lint/tv-curator", "current-tv-instance", "scores", 7],
  ]);
});

Deno.test("TV reports retain legacy metadata handles and other namespaces of the same model", async () => {
  const dataHandles = Object.keys(payload()).map((name) => ({
    name,
    version: 3,
    metadata: { tags: { specName: name } },
  }));
  const { context } = fixture(payload(), {
    modelType: "@homelab/tv-curator",
    dataHandles,
  });
  assert("summary" in (await drops.execute(context)).json);
  assert("totals" in (await composition.execute(context)).json);
});

Deno.test("TV reports fail closed on wrong methods, failed runs and other model types", async () => {
  for (
    const override of [
      { methodName: "sync" },
      { executionStatus: "failed" },
      { modelType: "@lint/other-model" },
    ]
  ) {
    const { context, reads } = fixture(payload(), override);
    assertEquals((await drops.execute(context)).json.skipped, true);
    assertEquals((await composition.execute(context)).json, {
      skipped: true,
      reason: context.methodName !== "score"
        ? "wrong_method"
        : context.executionStatus !== "succeeded"
        ? "execution_failed"
        : context.modelType === "@lint/other-model"
        ? "no_scores"
        : "scores_invalid",
    });
    assertEquals(reads.length, 0);
  }
});

Deno.test("TV reports reject duplicated, mislabelled and invalid resource handles", async () => {
  for (const name of ["scores", "summary", "drop_candidates"]) {
    const { context } = fixture();
    const handle = context.dataHandles!.find((item) => item.name === name)!;
    const mutations = [
      [...context.dataHandles!, handle],
      context.dataHandles!.map((item) =>
        item.name === name ? { ...item, specName: "other" } : item
      ),
      context.dataHandles!.map((item) =>
        item.name === name
          ? { ...item, metadata: { tags: { specName: "other" } } }
          : item
      ),
      context.dataHandles!.map((item) =>
        item.name === name ? { ...item, version: 0 } : item
      ),
      context.dataHandles!.map((item) =>
        item.name === name ? { ...item, version: 1.5 } : item
      ),
      context.dataHandles!.map((item) =>
        item.name === name ? { ...item, kind: "file" } : item
      ),
    ];
    for (const dataHandles of mutations) {
      const isolated = fixture(payload(), { dataHandles });
      const output = name === "scores"
        ? await composition.execute(isolated.context)
        : await drops.execute(isolated.context);
      assert("skipped" in output.json && output.json.skipped);
      assertEquals(isolated.reads.length, 0);
    }
  }
});

Deno.test("TV drop report rejects resources from different scan timestamps", async () => {
  const resources = payload();
  resources.drop_candidates.scannedAt = "2026-11-08T20:00:00Z";
  const { context } = fixture(resources);
  assertEquals((await drops.execute(context)).json.skipped, true);
});

Deno.test("TV reports handle missing, unreadable and malformed content explicitly", async () => {
  for (
    const raw of [null, new Uint8Array([255]), new TextEncoder().encode("{")]
  ) {
    const { context } = fixture();
    context.dataRepository.getContent = () => Promise.resolve(raw);
    assertEquals((await drops.execute(context)).json.skipped, true);
    assertEquals((await composition.execute(context)).json, {
      skipped: true,
      reason: context.methodName !== "score"
        ? "wrong_method"
        : context.executionStatus !== "succeeded"
        ? "execution_failed"
        : context.modelType === "@lint/other-model"
        ? "no_scores"
        : "scores_invalid",
    });
  }
  const { context } = fixture();
  context.dataRepository.getContent = () =>
    Promise.reject(new Error("unavailable"));
  assertEquals((await drops.execute(context)).json.skipped, true);
  assertEquals((await composition.execute(context)).json, {
    skipped: true,
    reason: context.methodName !== "score"
      ? "wrong_method"
      : context.executionStatus !== "succeeded"
      ? "execution_failed"
      : context.modelType === "@lint/other-model"
      ? "no_scores"
      : "scores_invalid",
  });
});

Deno.test("TV fractional score buckets account for every finite score exactly once", async () => {
  const scores = [-100, -20, -19.5, -0.5, 0, 19.5, 20, 49.5, 50, 79.5, 80, 100];
  const { context } = fixture(
    payload(scores.map((score) => series({ score }))),
  );
  const result = await composition.execute(context);
  assert("scoreDistribution" in result.json);
  assertEquals(result.json.scoreDistribution!.map((bucket) => bucket.count), [
    2,
    2,
    2,
    2,
    2,
    2,
  ]);
  assertEquals(result.json.unknownScoreCount, 0);
});

Deno.test("TV completeness separates upcoming zero-episode series from empty aired series", async () => {
  const { context } = fixture(payload([
    series({
      episodeCount: 0,
      episodeFileCount: 0,
      percentOfEpisodes: 0,
      status: "upcoming",
    }),
    series({ episodeCount: 0, episodeFileCount: 0, percentOfEpisodes: 0 }),
    series({ episodeCount: 10, episodeFileCount: 0, percentOfEpisodes: 0 }),
    series({ episodeCount: 1000, episodeFileCount: 5, percentOfEpisodes: 0.5 }),
    series({ percentOfEpisodes: 90 }),
    series({ percentOfEpisodes: 100 }),
  ]));
  const result = await composition.execute(context);
  assert("completeness" in result.json);
  assertEquals(result.json.completeness!.map((bucket) => bucket.count), [
    1,
    1,
    0,
    1,
    1,
  ]);
  assertEquals(result.json.noAiredEpisodes!.count, 2);
  assertEquals(result.json.noAiredEpisodes!.upcomingCount, 1);
  assertStringIncludes(
    result.markdown,
    "1 upcoming series have no aired episodes",
  );
  assertEquals(result.json.unknownCompletenessCount, 0);
});

Deno.test("TV unknown cells and invalid dates avoid blank or non-finite Markdown", async () => {
  const { context } = fixture(payload([series({
    score: null,
    sizeOnDisk: null,
    added: "invalid date",
    episodeFileCount: null,
    percentOfEpisodes: null,
    playCount: null,
    year: null,
    status: "",
    reasons: [],
  })]));
  const drop = await drops.execute(context);
  const comp = await composition.execute(context);
  for (const result of [drop, comp]) {
    assert(
      !/NaN|undefined|Infinity|\|[ \t]*\|/.test(result.markdown),
      result.markdown,
    );
  }
  assert("unknownScoreCount" in comp.json);
  assertEquals(comp.json.unknownScoreCount, 1);
  assertEquals(comp.json.unknownCompletenessCount, 1);
  assertEquals(comp.json.unknownTenureCount, 1);
  assertEquals(comp.json.unknownWatchCount, 1);
});

Deno.test("TV service text is escaped in both reports", async () => {
  const { context } = fixture(
    payload([
      series({
        title: "Pipe | <tag>\nTitle",
        reasons: ["bad | <script>"],
        status: "a|b",
      }),
    ]),
  );
  for (const report of [drops, composition]) {
    const result = await report.execute(context);
    assertStringIncludes(result.markdown, "Pipe \\| &lt;tag&gt; Title");
    assert(!result.markdown.includes("<script>"));
  }
});

Deno.test("TV empty library produces complete zero-valued distributions", async () => {
  const { context } = fixture(payload([]));
  const result = await composition.execute(context);
  assert("totals" in result.json);
  assertEquals(result.json.totals!.seriesCount, 0);
  assertEquals(result.json.unknownScoreCount, 0);
  assert(!/NaN|undefined|Infinity/.test(result.markdown));
});

Deno.test("TV scorer preserves defaults, threshold overrides and resource schemas", async () => {
  const { model } = await import("./tv-curator.ts");
  const previousArguments = {
    thresholds: { dropCandidateMaxScore: -8 },
    protectionTagSubstrings: ["keep"],
  };
  assertEquals(model.upgrades[0].toVersion, model.version);
  assertEquals(
    model.upgrades[0].upgradeAttributes(previousArguments),
    previousArguments,
  );
  const execute = (model.methods.score as {
    execute(
      args: Record<string, never>,
      context: {
        globalArgs: Record<string, unknown>;
        writeResource(
          spec: string,
          name: string,
          body: unknown,
        ): Promise<unknown>;
      },
    ): Promise<unknown>;
  }).execute;
  for (const thresholds of [undefined, { dropCandidateMaxScore: 0 }]) {
    const stored: Record<string, unknown> = {};
    const item = series({ added: undefined });
    await execute({}, {
      globalArgs: {
        sonarrInventory: {
          instanceLabel: "series",
          baseUrl: "https://sonarr.example.com",
          seriesCount: 1,
          totalSizeBytes: 1024 ** 3,
          fetchedAt: AT,
          series: [{ ...item, id: 1, folderName: "example" }],
        },
        seerrRequests: { totalRequests: 0, requests: [], fetchedAt: AT },
        tautulliShowHistory: {
          totalItems: 0,
          withAnyPlay: 0,
          withZeroPlays: 0,
          shows: [],
          fetchedAt: AT,
        },
        thresholds,
      },
      writeResource(spec, name, body) {
        assertEquals(spec, name);
        const resource = model.resources[spec] as {
          schema: { parse(input: unknown): unknown };
        };
        assertEquals(resource.schema.parse(body), body);
        stored[name] = body;
        return Promise.resolve({ name });
      },
    });
    assertEquals(Object.keys(stored).sort(), [
      "drop_candidates",
      "protected_drops",
      "scores",
      "summary",
    ]);
    const scores = stored.scores as { series: { score: number }[] };
    const candidates = stored.drop_candidates as {
      threshold: number;
      count: number;
    };
    assertEquals(scores.series[0].score, 0);
    assertEquals(candidates.threshold, thresholds ? 0 : -5);
    assertEquals(candidates.count, thresholds ? 1 : 0);
  }
});

Deno.test("TV protection summary labels its fixed baseline under threshold overrides", async () => {
  const resources = payload([
    series({ score: 192, breakdown: { protectionTag: 200 } }),
  ]);
  resources.drop_candidates.threshold = -10;
  resources.drop_candidates.count = 0;
  resources.drop_candidates.candidates = [];
  resources.summary.dropCandidateCount = 0;
  const { context } = fixture(resources);
  const result = await composition.execute(context);
  assert("protected" in result.json);
  assertEquals(result.json.protected.shieldingCount, 1);
  assertEquals(result.json.protected.shieldingThreshold, -5);
  assertStringIncludes(
    result.markdown,
    "fixed −5 baseline before the tag bonus",
  );
  assert(!result.markdown.includes("would land in drop candidates"));
});
