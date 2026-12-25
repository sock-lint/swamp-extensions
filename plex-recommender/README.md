# @lint/plex-recommender

A swamp model that nudges one [Plex](https://www.plex.tv/) viewer toward content
they haven't seen. It's built for someone who rewatches the same handful of
titles and never discovers the rest of the library: it reads what they've
*actually* watched, learns their taste, and pins rotating "watch something new"
collections to their Plex home screen.

- **`buildShelves`** — for each configured shelf (one Plex library section each,
  since collections are section-scoped), ranks the titles the viewer has never
  watched by how well they match the viewer's genre profile, then (re)creates and
  pins a collection of the top picks. Dry-run by default (`apply: false` returns
  the picks without touching Plex); `apply: true` writes the collections. Records
  a `shelves` resource with the derived genre profile, all-time watched counts,
  and per-shelf picks.

## How it knows what they've watched

Plex retains only a few months of playback *history* (via Tautulli or
`/status/sessions/history`), but every account keeps a permanent per-item
`viewCount` (movies) and `viewedLeafCount` (episodes watched, for shows). That
persistent per-account state is the authoritative "have they ever watched this"
signal, and reading it requires the *viewer's* token — not the owner's.

So the model derives the viewer's token fresh each run from the owner token via
the Plex Home switch flow:

```
owner token → POST plex.tv/api/v2/home/users/{homeUserUuid}/switch → authToken
            → GET  plex.tv/api/v2/resources → the per-server accessToken
              (the entry whose clientIdentifier == your machineIdentifier)
```

A shared/home user authenticates to a specific server with that **per-server
accessToken**, not the account authToken (the account token 401s the PMS). The
token is used in-memory only and never persisted.

## Ranking

- **Taste profile** — the genres of everything the viewer has watched, weighted
  by watch count (a show binged 20× counts more than a one-off).
- **Candidates** — items the viewer has never watched, de-duped across copies by
  Plex `guid` (so watching the 4K copy also excludes the 1080p one).
- **Filters** — `allowedRatings` (a family-safe set by default), a movie runtime
  floor (`minMovieRuntimeMin`, drops shorts/extras), and drops items with no
  genres.
- **Rotation** — picks are sampled from the top `poolSize` ranked candidates, so
  the shelves refresh each run instead of showing the same list forever.

## Install

```bash
swamp extension pull @lint/plex-recommender
```

## Create an instance

```bash
swamp model create @lint/plex-recommender new-picks \
  --global-arg plexBaseUrl=http://192.0.2.61:32400 \
  --global-arg plexToken='owner-x-plex-token' \
  --global-arg machineIdentifier='your-server-machine-id' \
  --global-arg homeUserUuid='viewer-home-user-uuid'
```

Find `machineIdentifier` at `GET {plexBaseUrl}/identity`, and the viewer's
`homeUserUuid` at `GET https://plex.tv/api/v2/home/users`. See the
[Plex token docs](https://support.plex.tv/articles/204059436-finding-an-authentication-token-x-plex-token/).

By default it builds a movies shelf (section 1) and a shows shelf (section 2).
Override with the `shelves` global-arg:

```bash
  --global-arg shelves='[{"sectionId":1,"kind":"movie","title":"Try Something New","pickCount":12},{"sectionId":2,"kind":"show","title":"New Shows to Try","pickCount":8}]'
```

## Run

```bash
# preview the picks without touching Plex
swamp model method run new-picks buildShelves --input apply=false

# build + pin the collections
swamp model method run new-picks buildShelves --input apply=true
```

## Notes

- **Home-screen scope.** Plex promotes a collection to the owner's home and/or
  *all* shared users' homes — there is no per-user home targeting in the API. A
  shelf named for the viewer on every home is usually fine in a household.
- **Collections are section-scoped**, so movies and shows are separate shelves.
- Collection writes and home-pinning require the **owner** token (admin); the
  viewer token is used only to read watched state.
