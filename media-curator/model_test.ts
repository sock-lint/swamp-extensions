import { assertEquals } from "jsr:@std/assert@1";
import type { z } from "npm:zod@4";
import { model } from "./media-curator.ts";

type Resource = Record<string, unknown>;
type ScoreMethod = {
  execute(
    args: Record<string, never>,
    context: {
      globalArgs: Record<string, unknown>;
      writeResource(
        specName: string,
        name: string,
        body: Resource,
      ): Promise<{ name: string; specName: string; version: number }>;
    },
  ): Promise<unknown>;
};

const globalArguments = model.globalArguments as z.ZodType<
  Record<string, unknown>
>;
const score = model.methods.score as ScoreMethod;

function fixture() {
  const movie = {
    id: 1,
    tmdbId: 2,
    imdbId: "tt0000001",
    fileImdbId: "tt0000001",
    title: "Example Movie",
    year: 2020,
    folderName: "Example Movie (2020)",
    path: "/movies/example",
    sizeOnDisk: 1024 ** 3,
    hasFile: true,
    monitored: true,
    ratings: { tmdb: { value: 9, votes: 300 } },
  };
  const inventory = {
    instanceLabel: "movies",
    baseUrl: "https://radarr.example.com",
    movieCount: 1,
    withFileCount: 1,
    totalSizeBytes: movie.sizeOnDisk,
    movies: [movie],
    fetchedAt: "2026-11-09T20:00:00.000Z",
  };
  return {
    radarrDefault: inventory,
    radarr4k: {
      ...inventory,
      instanceLabel: "4k",
      movieCount: 0,
      withFileCount: 0,
      totalSizeBytes: 0,
      movies: [],
    },
    seerrRequests: {
      totalRequests: 1,
      requests: [{
        id: 1,
        mediaType: "movie",
        tmdbId: 2,
        is4k: false,
        isAutoRequest: false,
        status: 5,
        createdAt: "2026-11-01T00:00:00Z",
        requestedByUsername: "example-user",
      }],
      fetchedAt: inventory.fetchedAt,
    },
    tautulliHistory: {
      totalItems: 1,
      withAnyPlay: 1,
      withZeroPlays: 0,
      movies: [{
        sectionId: 1,
        ratingKey: "1",
        title: movie.title,
        year: movie.year,
        playCount: 2,
      }],
      fetchedAt: inventory.fetchedAt,
    },
    franchisePrefixes: [],
  };
}

async function execute(thresholds?: Record<string, number>) {
  const input = {
    ...fixture(),
    ...(thresholds === undefined ? {} : { thresholds }),
  };
  const args = globalArguments.parse(input);
  const resources: Record<string, Resource> = {};
  await score.execute({}, {
    globalArgs: args,
    writeResource(specName, name, body) {
      const spec = model.resources[specName] as { schema: z.ZodType<Resource> };
      assertEquals(specName, name);
      assertEquals(spec.schema.parse(body), body);
      const { scannedAt: _scannedAt, ...stable } = body;
      resources[specName] = stable;
      return Promise.resolve({ name, specName, version: 1 });
    },
  });
  return resources;
}

Deno.test("movie scoring applies identical defaults for omitted and empty thresholds", async () => {
  const omitted = await execute();
  const empty = await execute({});
  assertEquals(omitted, empty);
  assertEquals(Object.keys(omitted), [
    "scores",
    "drop_candidates",
    "protected_drops",
    "summary",
  ]);
  const movies = omitted.scores.movies as Resource[];
  assertEquals(movies[0].score, 130);
  assertEquals(movies[0].breakdown, {
    provenance: 50,
    watchHistory: 60,
    reviews: 20,
    collection: 0,
    recency: 0,
    monitored: 0,
    audioLanguage: 0,
    protectionTag: 0,
  });
  assertEquals(omitted.drop_candidates.threshold, -5);
});

Deno.test("movie scoring preserves explicit threshold overrides", async () => {
  const resources = await execute({
    manualSeerrBonus: 70,
    watchPerPlayBonus: 9,
    highReviewBonus: 13,
    dropCandidateMaxScore: 105,
  });
  const movies = resources.scores.movies as Resource[];
  assertEquals(movies[0].score, 101);
  assertEquals(movies[0].breakdown, {
    provenance: 70,
    watchHistory: 18,
    reviews: 13,
    collection: 0,
    recency: 0,
    monitored: 0,
    audioLanguage: 0,
    protectionTag: 0,
  });
  assertEquals(resources.drop_candidates.threshold, 105);
  assertEquals(resources.drop_candidates.count, 1);
  assertEquals(resources.drop_candidates.candidates, movies);
});

Deno.test("movie report release upgrade preserves existing global arguments", () => {
  const attributes = { ...fixture(), thresholds: { dropCandidateMaxScore: 9 } };
  const [upgrade] = model.upgrades;
  assertEquals(upgrade.toVersion, model.version);
  assertEquals(upgrade.upgradeAttributes(attributes), attributes);
});
