/**
 * `@lint/plex-recommender` — build taste-matched "watch something new"
 * shelves for a single Plex Home user and pin them to the Plex home screen.
 *
 * Motivation: a viewer who rewatches the same handful of titles never sees the
 * rest of the library. This model reads that viewer's *authoritative, all-time*
 * watched state (their per-account viewCount / viewedLeafCount), builds a genre
 * profile from what they actually watch, then ranks the titles they have never
 * watched by how well those match their taste. The top picks become Plex
 * collections ("Try Something New, …") promoted to the home screen so the nudge
 * is the first thing they see.
 *
 * Why the viewer's own token: Plex retains only a few months of *history*
 * (Tautulli / `/status/sessions/history`), but every account keeps a permanent
 * per-item `viewCount`. Reading that requires the viewer's token, so the model
 * derives it fresh each run from the owner token via the Plex Home switch flow
 * (owner token → plex.tv `/home/users/{uuid}/switch` → `/resources` →
 * per-server accessToken). That token is used in-memory only, never persisted.
 *
 * Plex constraint: a collection lives in exactly one library section, so each
 * shelf targets one section (movies OR shows). Configure any number via
 * `shelves`. The viewer's whole-library taste (movies + shows) feeds every
 * shelf's ranking regardless of which section it draws candidates from.
 *
 * `buildShelves` is dry-run by default: it computes and returns the picks
 * without touching Plex. Pass `apply: true` to (re)create + pin the collections.
 */
import { z } from "npm:zod@4";

// Swamp wires args/context at runtime; the loader doesn't expose types.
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

/** Family-safe content ratings allowed on the shelves by default. */
const DEFAULT_ALLOWED_RATINGS = [
  "G",
  "PG",
  "PG-13",
  "TV-Y",
  "TV-Y7",
  "TV-Y7-FV",
  "TV-G",
  "TV-PG",
  "TV-14",
];

/** Default shelves: a movies shelf and a shows shelf (override per instance). */
const DEFAULT_SHELVES = [
  { sectionId: 1, kind: "movie", title: "Try Something New", pickCount: 12 },
  { sectionId: 2, kind: "show", title: "New Shows to Try", pickCount: 8 },
];

const GlobalArgsSchema = z.object({
  plexBaseUrl: z.string().describe(
    "Plex Media Server base URL, e.g. http://192.0.2.61:32400",
  ),
  plexToken: z.string().describe(
    "Owner X-Plex-Token. Used to write collections/pins and to derive the " +
      "viewer's token via the Plex Home switch. See " +
      "https://support.plex.tv/articles/204059436",
  ),
  machineIdentifier: z.string().describe(
    "Plex server machineIdentifier — used to pick the viewer's per-server " +
      "accessToken out of their /resources list.",
  ),
  homeUserUuid: z.string().describe(
    "The viewer's Plex Home user uuid (from plex.tv /api/v2/home/users). The " +
      "model switches to this user to read their per-account watched state.",
  ),
  plexClientId: z.string().default("swamp-plex-recommender").describe(
    "X-Plex-Client-Identifier used for the plex.tv switch/resources calls.",
  ),
  shelves: z.any().optional().describe(
    "Array (or JSON string) of shelves to build: " +
      "[{ sectionId, kind: 'movie'|'show', title, pickCount }]. " +
      "Defaults to a movies shelf + a shows shelf.",
  ),
  collectionSummary: z.string().default(
    "Fresh picks you haven't watched yet, matched to what you love.",
  ).describe("Summary set on each collection."),
  allowedRatings: z.any().optional().describe(
    "Content ratings permitted on the shelves. Array or JSON string. " +
      "Defaults to a family-safe set (G..PG-13, TV-Y..TV-14).",
  ),
  allowUnrated: z.coerce.boolean().default(true).describe(
    "Whether titles with no contentRating are eligible.",
  ),
  minMovieRuntimeMin: z.coerce.number().default(40).describe(
    "Minimum runtime (minutes) for a movie candidate — filters out shorts/extras.",
  ),
  poolSize: z.coerce.number().default(60).describe(
    "Size of the top-ranked pool each shelf's picks are sampled from (rotation).",
  ),
  pinToHome: z.coerce.boolean().default(true).describe(
    "Promote each collection to the Plex home screen (owner + shared homes).",
  ),
});

const PickSchema = z.object({
  ratingKey: z.string(),
  title: z.string(),
  year: z.number().optional(),
  contentRating: z.string().optional(),
  runtimeMin: z.number().optional(),
  audienceRating: z.number().optional(),
  score: z.number().describe("Genre-overlap score vs the viewer's profile"),
  genres: z.array(z.string()),
});

const ShelfResultSchema = z.object({
  title: z.string(),
  sectionId: z.number(),
  kind: z.string(),
  eligibleCount: z.number(),
  poolSize: z.number(),
  picks: z.array(PickSchema),
  collectionRatingKey: z.string().optional(),
  pinned: z.boolean().optional(),
  note: z.string().optional(),
});

const ShelvesSchema = z.object({
  builtAt: z.iso.datetime(),
  mode: z.enum(["dry_run", "applied"]),
  watchedMovies: z.number().describe("Movies the viewer has ever watched"),
  watchedShows: z.number().describe("Shows the viewer has ever started"),
  genreProfile: z.array(z.object({ genre: z.string(), weight: z.number() }))
    .describe("Top weighted genres derived from the viewer's watched titles"),
  shelves: z.array(ShelfResultSchema),
});

/** Coerce a CEL-passed array-or-JSON-string into a real array. */
function asArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw.trim().startsWith("[")) {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
  }
  return [];
}

/**
 * Run a curl request and return { status, body }. Headers are passed as
 * repeated -H flags. Used for both the local PMS and plex.tv.
 */
async function curlReq(
  url: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  const args = ["-sS", "-X", method];
  for (const [k, v] of Object.entries(headers)) {
    args.push("-H", `${k}: ${v}`);
  }
  args.push("-w", "\n__HTTP_STATUS__:%{http_code}", url);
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

/** A PMS request against the local server with a given token. */
function pms(
  baseUrl: string,
  token: string,
  clientId: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
): Promise<{ status: number; body: string }> {
  const sep = path.includes("?") ? "&" : "?";
  const url = `${baseUrl.replace(/\/$/, "")}${path}${sep}X-Plex-Token=${token}`;
  return curlReq(url, method, {
    "Accept": "application/json",
    "X-Plex-Client-Identifier": clientId,
  });
}

/**
 * Derive the viewer's per-server accessToken from the owner token via the Plex
 * Home switch flow. The accessToken (distinct from the account authToken) is
 * what a shared/home user presents to a specific PMS.
 */
async function deriveViewerToken(
  ownerToken: string,
  homeUserUuid: string,
  machineId: string,
  clientId: string,
): Promise<string> {
  const switchRes = await curlReq(
    `https://plex.tv/api/v2/home/users/${homeUserUuid}/switch`,
    "POST",
    {
      "Accept": "application/json",
      "X-Plex-Client-Identifier": clientId,
      "X-Plex-Token": ownerToken,
    },
  );
  if (switchRes.status < 200 || switchRes.status >= 300) {
    throw new Error(
      `Home switch -> HTTP ${switchRes.status}: ${
        switchRes.body.slice(0, 200)
      }`,
    );
  }
  const accountToken = String(JSON.parse(switchRes.body)?.authToken ?? "");
  if (!accountToken) throw new Error("Home switch returned no authToken");

  const resRes = await curlReq(
    "https://plex.tv/api/v2/resources?includeHttps=1",
    "GET",
    {
      "Accept": "application/json",
      "X-Plex-Client-Identifier": clientId,
      "X-Plex-Token": accountToken,
    },
  );
  if (resRes.status < 200 || resRes.status >= 300) {
    throw new Error(
      `/resources -> HTTP ${resRes.status}: ${resRes.body.slice(0, 200)}`,
    );
  }
  const resources = JSON.parse(resRes.body) as Array<
    { clientIdentifier?: string; accessToken?: string }
  >;
  const match = resources.find((r) => r.clientIdentifier === machineId);
  if (!match?.accessToken) {
    throw new Error(
      `No accessToken for machine ${machineId} in viewer's resources`,
    );
  }
  return match.accessToken;
}

interface LibItem {
  ratingKey: string;
  guid: string;
  title: string;
  year?: number;
  contentRating?: string;
  genres: string[];
  durationMs?: number;
  audienceRating?: number;
  /** Viewer's watch weight: movie viewCount, or show episodes watched. */
  watchWeight: number;
}

/**
 * Fetch every item in a section (paginated) with the viewer's token, so each
 * item's watched state (viewCount / viewedLeafCount) is the *viewer's*.
 */
async function fetchSectionAsViewer(
  baseUrl: string,
  viewerToken: string,
  clientId: string,
  sectionId: number,
  kind: string,
): Promise<LibItem[]> {
  const out: LibItem[] = [];
  let start = 0;
  const size = 1000;
  while (true) {
    const { status, body } = await pms(
      baseUrl,
      viewerToken,
      clientId,
      "GET",
      `/library/sections/${sectionId}/all?X-Plex-Container-Start=${start}&X-Plex-Container-Size=${size}`,
    );
    if (status < 200 || status >= 300) {
      throw new Error(
        `GET section ${sectionId} as viewer -> HTTP ${status}: ${
          body.slice(0, 200)
        }`,
      );
    }
    const md = (JSON.parse(body) as {
      MediaContainer?: { Metadata?: Array<Record<string, unknown>> };
    })
      ?.MediaContainer?.Metadata ?? [];
    for (const r of md) {
      const viewCount = Number(r.viewCount ?? 0) || 0;
      const viewedLeaf = Number(r.viewedLeafCount ?? 0) || 0;
      out.push({
        ratingKey: String(r.ratingKey),
        guid: String(r.guid ?? ""),
        title: String(r.title ?? ""),
        year: r.year ? Number(r.year) : undefined,
        contentRating: r.contentRating ? String(r.contentRating) : undefined,
        genres: Array.isArray(r.Genre)
          ? (r.Genre as Array<{ tag?: string }>).map((g) => String(g.tag))
            .filter(Boolean)
          : [],
        durationMs: r.duration ? Number(r.duration) : undefined,
        audienceRating: (r.audienceRating ?? r.rating)
          ? Number(r.audienceRating ?? r.rating)
          : undefined,
        // Movies use viewCount; shows use episodes-watched (viewedLeafCount).
        watchWeight: kind === "show" ? viewedLeaf : viewCount,
      });
    }
    if (md.length < size) break;
    start += size;
  }
  return out;
}

/** Swamp model definition for `@lint/plex-recommender`. */
export const model: {
  type: string;
  version: string;
  reports: string[];
  resources: Record<string, unknown>;
  globalArguments: unknown;
  methods: Record<string, unknown>;
} = {
  type: "@lint/plex-recommender",
  version: "2026.12.24.1",
  reports: [],
  globalArguments: GlobalArgsSchema,
  resources: {
    "shelves": {
      description:
        "The taste-matched 'watch something new' shelves from the most recent " +
        "run: the viewer's derived genre profile, all-time watched counts, and " +
        "per-shelf picks (+ created collection ratingKeys / pin state if applied)",
      schema: ShelvesSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    buildShelves: {
      description:
        "Read the viewer's all-time Plex watched state, rank their " +
        "never-watched titles by taste, and build/pin one Plex collection per " +
        "configured shelf. Dry-run by default; pass apply:true to write to Plex.",
      arguments: z.object({
        apply: z.boolean().default(false).describe(
          "If true, (re)create + pin the collections. If false (default), " +
            "just compute and return the picks.",
        ),
      }),
      execute: async (args: ExecuteArgs, context: ExecuteContext) => {
        const apply: boolean = !!args.apply;
        const g = context.globalArgs;
        const baseUrl: string = g.plexBaseUrl;
        const ownerToken: string = g.plexToken;
        const clientId: string = g.plexClientId ?? "swamp-plex-recommender";
        const machineId: string = g.machineIdentifier;
        const builtAt = new Date().toISOString();

        const allowedRatings = new Set<string>(
          asArray(g.allowedRatings).map(String).length
            ? asArray(g.allowedRatings).map(String)
            : DEFAULT_ALLOWED_RATINGS,
        );
        const allowUnrated: boolean = g.allowUnrated !== false;
        const minMovieRuntimeMin: number = Number(g.minMovieRuntimeMin ?? 40);
        const poolSize: number = Number(g.poolSize ?? 60);
        const pinToHome: boolean = g.pinToHome !== false;

        const shelfConfigs =
          (asArray(g.shelves).length
            ? asArray(g.shelves)
            : DEFAULT_SHELVES) as Array<
              {
                sectionId: number;
                kind: string;
                title: string;
                pickCount: number;
              }
            >;

        // --- derive the viewer's token (all-time watched state) ---
        const viewerToken = await deriveViewerToken(
          ownerToken,
          g.homeUserUuid,
          machineId,
          clientId,
        );

        // --- fetch every shelf's section as the viewer (one fetch per section) ---
        const sectionItems = new Map<number, LibItem[]>();
        for (const sc of shelfConfigs) {
          if (!sectionItems.has(sc.sectionId)) {
            sectionItems.set(
              sc.sectionId,
              await fetchSectionAsViewer(
                baseUrl,
                viewerToken,
                clientId,
                sc.sectionId,
                sc.kind,
              ),
            );
          }
        }

        // --- watched sets (ratingKey + guid) and genre profile, whole-library ---
        const watchedKeys = new Set<string>();
        const watchedGuids = new Set<string>();
        const profile = new Map<string, number>();
        let watchedMovies = 0;
        let watchedShows = 0;
        for (const [, items] of sectionItems) {
          for (const it of items) {
            if (it.watchWeight > 0) {
              watchedKeys.add(it.ratingKey);
              if (it.guid) watchedGuids.add(it.guid);
              for (const gen of it.genres) {
                profile.set(gen, (profile.get(gen) ?? 0) + it.watchWeight);
              }
            }
          }
        }
        const genreProfile = Array.from(profile.entries())
          .map(([genre, weight]) => ({ genre, weight }))
          .sort((a, b) => b.weight - a.weight)
          .slice(0, 15);

        // --- build each shelf ---
        const shelfResults: Array<z.infer<typeof ShelfResultSchema>> = [];
        for (const sc of shelfConfigs) {
          const items = sectionItems.get(sc.sectionId) ?? [];
          if (sc.kind === "movie") {
            watchedMovies = items.filter((i) => i.watchWeight > 0).length;
          }
          if (sc.kind === "show") {
            watchedShows = items.filter((i) => i.watchWeight > 0).length;
          }

          const eligible = items.filter((it) => {
            if (it.watchWeight > 0) return false; // watched by the viewer
            if (watchedKeys.has(it.ratingKey)) return false;
            if (it.guid && watchedGuids.has(it.guid)) return false; // other copy watched
            if (it.genres.length === 0) return false;
            if (it.contentRating) {
              if (!allowedRatings.has(it.contentRating)) return false;
            } else if (!allowUnrated) {
              return false;
            }
            if (
              sc.kind === "movie" && it.durationMs &&
              it.durationMs < minMovieRuntimeMin * 60 * 1000
            ) return false;
            return true;
          });

          const scored = eligible.map((it) => ({
            it,
            score: it.genres.reduce((s, gen) => s + (profile.get(gen) ?? 0), 0),
          }));
          scored.sort((a, b) =>
            b.score - a.score ||
            (b.it.audienceRating ?? 0) - (a.it.audienceRating ?? 0) ||
            (b.it.year ?? 0) - (a.it.year ?? 0)
          );

          // sample pickCount from the top pool for weekly rotation
          const pickCount = Number(sc.pickCount ?? 12);
          const pool = scored.slice(0, Math.max(poolSize, pickCount));
          const chosen: typeof pool = [];
          const poolCopy = [...pool];
          while (chosen.length < pickCount && poolCopy.length > 0) {
            const idx = Math.floor(Math.random() * poolCopy.length);
            chosen.push(poolCopy.splice(idx, 1)[0]);
          }
          chosen.sort((a, b) =>
            b.score - a.score ||
            (b.it.audienceRating ?? 0) - (a.it.audienceRating ?? 0)
          );

          const picks = chosen.map(({ it, score }) => ({
            ratingKey: it.ratingKey,
            title: it.title,
            year: it.year,
            contentRating: it.contentRating,
            runtimeMin: it.durationMs
              ? Math.round(it.durationMs / 60000)
              : undefined,
            audienceRating: it.audienceRating,
            score,
            genres: it.genres,
          }));

          const result: z.infer<typeof ShelfResultSchema> = {
            title: sc.title,
            sectionId: sc.sectionId,
            kind: sc.kind,
            eligibleCount: eligible.length,
            poolSize: pool.length,
            picks,
          };

          // --- apply: (re)create + pin the collection ---
          if (apply && picks.length > 0) {
            // delete any existing collection of the same title (rotation)
            const existing = await pms(
              baseUrl,
              ownerToken,
              clientId,
              "GET",
              `/library/sections/${sc.sectionId}/collections`,
            );
            if (existing.status >= 200 && existing.status < 300) {
              const cols =
                JSON.parse(existing.body)?.MediaContainer?.Metadata ?? [];
              for (
                const c of cols as Array<{ ratingKey?: string; title?: string }>
              ) {
                if (c.title === sc.title && c.ratingKey) {
                  await pms(
                    baseUrl,
                    ownerToken,
                    clientId,
                    "DELETE",
                    `/library/collections/${c.ratingKey}`,
                  );
                }
              }
            }

            const type = sc.kind === "show" ? "2" : "1";
            const keys = picks.map((p) => p.ratingKey).join(",");
            const uri =
              `server://${machineId}/com.plexapp.plugins.library/library/metadata/${keys}`;
            const createQs = new URLSearchParams({
              type,
              title: sc.title,
              smart: "0",
              sectionId: String(sc.sectionId),
              uri,
            });
            const created = await pms(
              baseUrl,
              ownerToken,
              clientId,
              "POST",
              `/library/collections?${createQs.toString()}`,
            );
            if (created.status < 200 || created.status >= 300) {
              throw new Error(
                `Create collection '${sc.title}' -> HTTP ${created.status}: ${
                  created.body.slice(0, 200)
                }`,
              );
            }
            const createdMd =
              JSON.parse(created.body)?.MediaContainer?.Metadata ?? [];
            const collectionRatingKey = String(createdMd[0]?.ratingKey ?? "");
            result.collectionRatingKey = collectionRatingKey || undefined;

            // set summary (best-effort; collection metadata type is 18)
            if (collectionRatingKey) {
              const sumQs = new URLSearchParams({
                type: "18",
                id: collectionRatingKey,
                "summary.value": g.collectionSummary ??
                  "Fresh picks you haven't watched yet.",
              });
              await pms(
                baseUrl,
                ownerToken,
                clientId,
                "PUT",
                `/library/sections/${sc.sectionId}/all?${sumQs.toString()}`,
              );
            }

            // pin to home
            if (pinToHome && collectionRatingKey) {
              const promoteQs = new URLSearchParams({
                metadataItemId: collectionRatingKey,
                promotedToRecommended: "1",
                promotedToOwnHome: "1",
                promotedToSharedHome: "1",
              });
              const promote = await pms(
                baseUrl,
                ownerToken,
                clientId,
                "POST",
                `/hubs/sections/${sc.sectionId}/manage?${promoteQs.toString()}`,
              );
              result.pinned = promote.status >= 200 && promote.status < 300;
            }
          } else if (apply && picks.length === 0) {
            result.note =
              "No eligible picks; existing collection left untouched.";
          } else if (eligible.length === 0) {
            result.note =
              "No eligible candidates — check filters / viewer token.";
          }

          shelfResults.push(result);
        }

        const handle = await context.writeResource("shelves", "shelves", {
          builtAt,
          mode: apply ? "applied" : "dry_run",
          watchedMovies,
          watchedShows,
          genreProfile,
          shelves: shelfResults,
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
