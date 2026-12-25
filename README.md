# muster-social

A [muster](https://github.com/ZacxDev/muster) plugin that posts
**owner-approved** outbound drafts to social sites, from the owner's own
signed-in browser.

A muster officer writes a post (or a reply). You approve the exact text and
the exact images/videos in muster's **Asks → Reply drafts** tab. This plugin,
running on your machine, claims the approved draft, types it into the site in
a browser profile you signed into yourself, checks the page holds exactly what
you approved, clicks **Post** once, reads the post back, and tells muster what
happened. It needs no site API keys and holds no site passwords.

> **Status: v0, not yet run against the live sites.** The site adapters are
> tested only against fixture pages and a fake browser. See
> [Unverified live](#unverified-live) before pointing it at a real account.

Sites in v0:

| site | new post | reply |
|---|---|---|
| X (x.com) | yes, text and up to 4 images or 1 video | yes, under any status |
| LinkedIn | yes, on your own feed, text and up to 4 images or 1 video | yes, a comment on **your own** posts only |
| Instagram (Graph API, no browser) | yes, 1 JPEG, a carousel of up to 10, or a Reel (1 MP4) | no |
| Facebook Page (Graph API, no browser) | yes, text and up to 10 images, or a Page Reel (1 MP4) | no |

New sites plug in through one of two adapter interfaces (`src/sites/types.ts`):
a browser adapter (X, LinkedIn), or an API adapter that needs no browser
(Instagram and Facebook, [below](#instagram-and-facebook-graph-api)).

## Pacing

It posts only what you approved, one post at a time, with a minimum gap per
site (15 minutes on X and 30 on LinkedIn by default), and it never browses,
follows, likes, scrapes or messages.

## How a post goes out

```
officer --officer_post_draft--> muster --GET /drafts/checks--> plugin: rules, media upload, session check
                                       <--POST /drafts/{id}/check--
you approve exact text + media hashes in muster
plugin --POST /drafts/claim--> muster        (long-poll; muster never calls the plugin)
plugin: re-check the rules, re-hash the media, pacing, unresolved attempts
plugin: open the site, type, attach, PRE-CLICK CHECKS
plugin: write the attempt journal's "open" record (fsync), click once
plugin: read back -> posted | unknown
plugin --POST /drafts/{id}/result--> muster  (posted: ok + URL; unknown: nothing, see below)
```

### What keeps it from double-posting or posting the wrong thing

- **Only claimed drafts are posted.** There is no command that posts arbitrary
  text. The poster takes a muster claim and nothing else, and refuses one whose
  body does not hash to the approved `body_sha256`.
- **The sending rules run twice:** once before you can approve (the
  `draft_checks` verdict) and again on the claim, before a browser opens.
- **Media are re-hashed** from the files on your machine. A file whose SHA-256
  is not the approved one posts nothing (`media changed since approval`). The
  bytes that were hashed are copied to a private staging file and that copy is
  attached, so editing the original afterwards cannot reach the post.
- **Pre-click checks**, each its own refusal code: signed in as the configured
  account; for a reply, the target loaded (and on LinkedIn, the post is yours);
  no identical post of yours already there (the page must show it loaded: a
  list of posts or its empty-state marker; an empty read without one refuses
  with `page_not_loaded`); the editor's text equals the approved text **line by
  line** (line breaks and blank lines kept; only trailing spaces on a line and
  leading or trailing blank lines are ignored); no mention link you did not
  approve (with mentions allowed, no more links than the approved text has
  `@names`); the exact media count; the submit button is enabled.
- **One gate to the click.** Every driver action an adapter makes (a click,
  typing, attaching files, a file-chooser click) first resolves its selector to
  one element in the page and checks **that element**. It is refused if it is,
  sits inside or contains one of the site's submit controls, or sits in a button
  that is `type=submit` or labelled like one ("Post", "Reply", "Comment", …).
  The selector's spelling does not matter. Only the poster's gate may click a
  submit control. The gate opens once per draft, resolves the element, checks
  it IS a submit control, writes the journal's `open` record and fsyncs it, and
  then clicks that same element.
- **The attempt journal** (`<state_dir>/journal.jsonl`, append-only, fsynced on
  every record) means a draft is clicked **at most once**, across crashes and
  restarts. A draft that ever had an `open` record is never tried again.
- **After the click there is no "failed".** The read-back finds the post
  (`posted`, reported to muster with its URL) or it does not (`unknown`). An
  `open` record with no outcome, which is what a crash mid-click leaves, also
  counts as `unknown`.
- **An unknown outcome pauses that site.** It is **not reported to muster**:
  reporting `ok: false` would ask the officer to draft again, and the first
  post may be live. muster marks the claim unconfirmed after its 2-minute
  lease and never offers it again. Until you resolve it, the plugin claims
  **nothing**, on any site: muster's claim is not scoped to a site, and a
  claimed draft it could not post would be refused and sent back for a
  redraft. Pre-approval checks keep running, and the log says why it is
  holding. (A draft already claimed for a paused site is still refused without
  a click.)
- **Never too late for the lease.** muster leases a claimed draft for 2
  minutes, then shows it **unconfirmed** ("may already have been sent"). The
  gate refuses to click once a claim is more than 90 s old, leaving 30 s for
  the click and the read-back. It reports the draft as not sent (`lease`), and
  muster then hands it back to the officer. Pacing mostly happens before
  claiming: a claim waits in-process for at most 30 s of its site's gap. A
  media post that takes long to upload is therefore refused rather than
  clicked late. A result can still arrive after the lease (the read-back of a
  click made in time). If muster shows a draft as unconfirmed, wait for the
  plugin's result before drafting it again.
- **Read-back tolerates link rewriting, but not a different URL.** X shows a
  URL through `t.co`, displaying the URL itself (often truncated). A link
  stands for an approved URL only when its shown text is a prefix of it, so
  `blog.example.com/post-1…` never matches `…/post-2`. LinkedIn may show the
  `lnkd.in/…` short link itself. That target cannot be read from the page, so
  such a link is accepted for any URL: two LinkedIn posts differing only in
  their URL look identical to the duplicate check. Everything else must match
  exactly (whitespace-tolerant). It only accepts a post by your account whose
  id dates from at most a minute before the click, and on LinkedIn a comment on
  the target post only.

Resolve an unknown attempt after looking at the site yourself:

```sh
systemctl --user stop muster-social          # the journal admits one process
muster-social status                         # lists unresolved attempts (read-only; safe beside the service)
muster-social resolve 42 --posted https://x.com/you/status/1234567890
muster-social resolve 42 --not-posted        # muster then hands it back to the officer
systemctl --user start muster-social
```

## Install

Requirements: Node.js 22.18 or newer, and an installed Chrome, Edge or Chromium.
`playwright-core` is used, which downloads no browser of its own.

```sh
git clone https://github.com/ZacxDev/muster-social && cd muster-social
npm ci && npm run build
npm install -g --prefix ~/.local .   # ~/.local/bin/muster-social (the path the service files use)
```

The install links to this checkout, so keep the checkout where it is. Put
`~/.local/bin` on your `PATH`.

## Set up

### 1. In muster

The muster side is described in muster's
[officers-builtin.md §5b](https://github.com/ZacxDev/muster/blob/main/docs/officers-builtin.md#5b-outbound-drafts-through-a-bound-plugin):

- the server runs with plugins on (`MUSTER_PLUGINS=1`), the built-in officer
  store on (`MUSTER_OFFICERS`), and file attachments configured (media are
  uploaded to muster's object store so you can see them before approving);
- an officer type that grants `outbound_drafts`, and an officer of that type.

### 2. On your machine

```sh
muster-social init --server https://muster.example.com
$EDITOR ~/.config/muster-social/config.json     # enable sites, set each account
muster-social pair --owner you@example.com --deliver-to officer:marketing:main
```

`pair` prints a code like `ABCD-EFGH`. Approve the request on muster's
`/plugins` page (or in Attention) by typing that code. The plugin then receives
its token directly and stores it at `~/.config/muster-social/token` (mode 0600).
You never see, copy or paste the token. The pairing asks for the `messages` and
`draft_checks` capabilities; outbound drafts need both. Post metrics (see
"Post metrics") also need `post_metrics`, which pairing does not ask for (an
older muster may not know it): grant it to the plugin in muster.

```sh
muster-social login        # opens the plugin's own browser profile: sign in to each site, close the window
muster-social check-once   # one pre-approval check sweep, to see it work
```

### 3. Run it as a user service

**Linux (systemd --user):**

```sh
cp contrib/muster-social.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now muster-social
journalctl --user -u muster-social -f
```

**macOS (launchd):** in `contrib/com.github.muster-social.plist`, replace
`YOU` in the two log paths (launchd does not expand `~`). Logs go to
`~/Library/Logs/muster-social.log`. The plist runs `~/.local/bin/muster-social`
through `/bin/sh`, which turns exit code 3 into a clean exit so launchd does not
restart it. Then

```sh
cp contrib/com.github.muster-social.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.github.muster-social.plist
```

The service stops only between steps, never mid-post. Exit code 3 means muster
refused the token (revoked, or missing a capability). Neither unit restarts on
it: systemd through `RestartPreventExitStatus=3`, launchd through the wrapper
above.

## Run it in a container

For Instagram and Facebook only: those venues use the Graph API and need no
browser, so they run on a server. The image carries **no browser**; X and
LinkedIn drive a signed-in browser profile and run on your own machine
(above).

**The image** is `ghcr.io/zacxdev/muster-social:<version>`, published by
`.github/workflows/image.yml` when a `v<version>` tag is pushed (the tag must
equal `package.json`'s version; there is no `latest`). Pin it by version, or
by digest. It runs as uid/gid 1000, has `muster-social` on `PATH` as its
entrypoint, and keeps `/bin/sh`. `docker run IMAGE run --config <path>` is the
daemon; every other command (`pair`, `status`, `resolve`, `check-once`) runs
the same way, e.g. with `kubectl exec`.

**The config** is mounted read-only (a ConfigMap) and passed with `--config`.
[`contrib/config.meta.example.json`](contrib/config.meta.example.json) is a
complete one in this layout:

| path | what | |
|---|---|---|
| `/etc/muster-social/config.json` | the config | read-only |
| `/state` (`state_dir`) | the attempt journal and the lock | **a persistent volume**: the journal is the at-most-once record, so a pod that loses it can post twice |
| `/state/token` (`token_file`) | the plugin's muster token | written by `pair`, mode 0600 |
| `/state/media` (`media_root`) | where `<angle>/<id>` refs resolve | only for media muster does not hold: a content entry's media are read from muster (below) |

Run **one replica**, with the `Recreate` strategy: two daemons on one journal
would both post. The lock also refuses a second one on the same volume, for as
long as the first keeps it fresh. A lock left by a crash is taken over: at once
when the same pod restarts, after two minutes from another pod.

**Secrets come from environment variables**, never the config:

- `meta.token_env` (e.g. `META_GRAPH_TOKEN`): the Page access token.
- `meta.media_host.auth_env` (e.g. `MEDIA_HOST_AUTH`): the **whole value** of
  the `auth_header` header, e.g. `Bearer <key>` for `Authorization`. When the
  media host's key is stored on its own (one secret that the media host also
  reads), build the header from it with a Kubernetes dependent variable, so
  the key is stored once:

  ```yaml
  env:
    - name: MEDIA_HOST_KEY
      valueFrom: { secretKeyRef: { name: media-host-key, key: token } }
    - name: MEDIA_HOST_AUTH
      value: "Bearer $(MEDIA_HOST_KEY)"   # must come after MEDIA_HOST_KEY
  ```

**Pair inside the pod**, so the plugin token is written straight to the state
volume and nobody handles it. Until it exists `run` exits (no token), so let
the container wait for it:

```yaml
command: ["/bin/sh", "-c"]
args:
  - until [ -s /state/token ]; do echo "waiting for pairing (/state/token)"; sleep 30; done;
    exec muster-social run --config /etc/muster-social/config.json
```

```sh
kubectl exec deploy/muster-social -- muster-social pair --config /etc/muster-social/config.json \
  --owner you@example.com --name social --label "Social posts" --deliver-to officer:social:main
```

Approve the request by its code (above). Without `--deliver-to`, bind it
afterwards with `muster plugins deliver-to <plugin-id> officer:<type>:<area>`.

🔴 **The token file must stay 0600**: `run` refuses a token file with any
group or other bit. Kubernetes' `fsGroup` re-chmods a volume's files
group-readable on mount unless `fsGroupChangePolicy: OnRootMismatch` is set
(it then changes only a volume whose root does not match yet). Set that, or
no `fsGroup` at all.

Exit code 3 means muster refused the token (revoked, or a capability
missing): restarting cannot fix it, so look at the log before the pod's
restart backoff hides it.

**A content entry's media come from muster.** A draft filed for an entry of
an [approved content
set](https://github.com/ZacxDev/muster/blob/main/docs/plugins.md#approved-content-sets)
names the entry (`content_entry: {"id", "key"}` in the check and claim
listings), and its refs are the entry's, `<entry key>/1` … `<entry key>/<n>` in order. The plugin
reads each medium with its own token from `GET
/plugin/v1/content-entries/{id}/media/{n}`, and uses the bytes only if they
hash to the SHA-256 muster names for them (`X-Content-SHA256`) and are the
type it names; at the claim they must also be the approved bytes. A mismatch,
refs that are not the entry's own in order, a 404 (no such medium, or a muster
without the route) or a 409 refuses the draft; a 5xx or a network error only
defers the check (at the claim the draft is reported not sent, journaled
as `media_unavailable`). Nothing of an entry is read from `media_root`; any other
draft's refs (a one-off post) still are.

**Egress** it needs: muster's URL, `graph.facebook.com:443` (or your
`meta.graph_url`), and the media host's `put_url` and `public_url`.

## The browser

The plugin launches your installed browser (`browser.channel`: `chrome`,
`msedge`, …, or `browser.executable_path`) on a **dedicated profile
directory** (`browser.user_data_dir`) that you sign into once with
`muster-social login`. It never attaches to your everyday browser, and your
everyday browser is untouched. Chrome cannot open one profile directory twice,
so do not point `user_data_dir` at your everyday profile.

## Drafts

- **Body**: the exact text. Mentions (`@name`, including fullwidth `＠name`) are
  refused unless `allow_mentions` is on for the site, because a typed `@word`
  tags whoever holds that name. Invisible characters (zero-width, bidi
  controls) are refused.
- **Target**: `{"kind": "post", "ref": ""}`, or `{"kind": "reply", "ref": …}`:
  - X: a status id, or `https://x.com/<user>/status/<id>`;
  - LinkedIn: an activity id, `urn:li:activity:<id>`, or the post's URL. It
    must be your own post.
- **Media**: muster names each medium `<angle>/<id>`. The plugin resolves it to
  `<media_root>/<angle>/<id>.<png|jpg|jpeg|webp|mp4>`. Exactly one matching file
  must exist, it must stay inside `media_root` (symlinks are resolved), and its
  bytes must be the type its extension says.

### Sending rules (`draft_checks`)

| rule | X | LinkedIn |
|---|---|---|
| length | 280 weighted characters (CJK counts 2, each URL 23; emoji are counted per code point, so the count can only run long). Override with `max_length` | post 3000, comment 1250 characters |
| media types | png, jpeg, webp, mp4 | post: png, jpeg, mp4. Comment: png, jpeg |
| media count | ≤ 4 images or 1 video, never both | post: ≤ 4 images or 1 video. Comment: 1 image |
| media size | image ≤ 5 MiB (muster caps video at 100 MiB) | image ≤ 5 MiB |
| empty body | allowed with media | refused |

A refusal goes back to the officer with the rule in its detail. Two conditions
only you can fix do **not** refuse a draft. The verdict waits, and the draft
with it: the browser signed out or signed in as another account (with
`check_session` on), and muster not taking an upload right now.

## Commands

```
muster-social init --server <url>
muster-social pair --owner <login> [--name muster-social] [--label <label>] [--deliver-to officer:<type>:<area>]
muster-social login
muster-social run
muster-social check-once
muster-social status
muster-social resolve <draft> --posted <url> | --not-posted [--note <text>]
```

## Configuration

`~/.config/muster-social/config.json` (see `contrib/config.example.json`;
for the Graph API venues in a container, `contrib/config.meta.example.json`).
Unknown keys are an error, so a typo cannot silently turn a guard off.

| key | default | |
|---|---|---|
| `server_url` | required | `https://` (plain `http://` only for loopback, or with `allow_insecure_http`) |
| `token_file` | `~/.config/muster-social/token` | written by `pair`, must be mode 0600 |
| `state_dir` | `~/.local/state/muster-social` | the attempt journal and the lock |
| `media_root` | `~/.local/share/muster-social/media` | where `<angle>/<id>` refs resolve |
| `claim_wait_seconds` | 25 | long-poll length (0–25) |
| `check_session` | true | confirm the signed-in account before saying a draft is sendable |
| `check_interval_seconds` | 30 | between pre-approval check sweeps |
| `browser.user_data_dir` | `~/.local/share/muster-social/profile` | the plugin's own browser profile |
| `browser.channel`, `browser.executable_path`, `browser.headless` | (none), (none), false | which installed browser to launch |
| `sites.<x\|linkedin>.account` | required | X handle, or LinkedIn profile slug (the part after `/in/`) |
| `sites.*.min_gap_seconds` | 900 / 1800 | minimum time between two posts on the site |
| `sites.*.allow_mentions` | false | |
| `sites.*.max_length` | site limit | |
| `sites.<instagram\|facebook>.account` | required | the numeric Instagram user id, or the Page id |
| `sites.<instagram_story\|facebook_story>.account` | required | the same numeric ids: a **story-only** venue on that account (see "Story-only venues"). Off unless configured |
| `meta.graph_version` | required | the pinned Graph API version, e.g. `v24.0` |
| `meta.graph_url` | `https://graph.facebook.com` | |
| `meta.token_file` or `meta.token_env` | one required | the access token's file (mode 0600) or environment variable |
| `meta.app_token_file` or `meta.app_token_env` | none | an app access token, used only for `debug_token` |
| `meta.media_host.put_url`, `.public_url` | required | URL templates with `{sha256}` (and `{ext}`) |
| `meta.media_host.auth_header` | `Authorization` | |
| `meta.media_host.auth_file` or `.auth_env` | none | the header's value |
| `meta.rupload_url` | `https://rupload.facebook.com` | where a Facebook Reel's video is uploaded from its hosted URL (the token is sent there) |
| `meta.label_ai_generated` | false | mark every Instagram post (image, carousel, Reel) and every Facebook Reel as made with AI (Meta's `is_ai_generated`; on a carousel it is set on the carousel, as Meta does not take it on carousel items). Facebook photo and text posts are not labelled: Meta's `/photos` and `/feed` take no such field |
| `meta.insights_token_env` or `meta.insights_token_file` | none | a read-only token (`read_insights`) for **post metrics** (see "Post metrics"): the NAME of the environment variable holding it (e.g. `META_INSIGHTS_TOKEN`), or a mode-0600 file. Without it, or when it is empty, post metrics are read with `meta.token` and carry only likes, comments and shares |
| `meta.share_to_story` | false | after each Instagram and Facebook post or Reel is read back as posted, also publish a **story** of it on the same network: the post's first image, or its video (see "Sharing each post to a story"). A story never changes the post's result. Off: nothing about posting changes. Never applies to the story-only venues |

## Instagram and Facebook (Graph API)

These two venues use Meta's Graph API instead of a browser. Nothing opens a
browser for them, so they also run where there is none (a server).

### What it needs

- **A token** with, per venue, these scopes (`debug_token` must list each):
  - `instagram`: `instagram_basic`, `instagram_content_publish`,
    `pages_read_engagement`;
  - `facebook`: `pages_manage_posts`, `pages_read_engagement`.

  Use a Page access token for the Page your Instagram professional account is
  linked to. It is read from a file (`meta.token_file`, mode 0600) or an
  environment variable (`meta.token_env`) each time it is used, never from the
  config or the command line, and it is never logged: it goes only in the
  `Authorization` header, and is cut out of every error text. The one place it
  appears in a URL is `debug_token`'s `input_token`, which that endpoint
  requires.
- **Optionally, an app access token** (`meta.app_token_file` or
  `meta.app_token_env`), used for nothing but calling `debug_token` on the
  token above, the caller Meta documents for it. Without one, the token
  inspects itself.
- **A media host.** The Graph API fetches each image by URL, so the plugin
  first PUTs the approved bytes to `meta.media_host.put_url` (with the header
  `auth_header`, its value from `auth_file` or `auth_env`), then GETs them back
  from `public_url` and requires the approved SHA-256. Both are templates:
  `{sha256}` and `{ext}` (`jpg`, `png` or `mp4`) are filled in, e.g.
  `https://media.example.com/admin/social/{sha256}.{ext}` and
  `https://media.example.com/social/{sha256}.{ext}`. Serve the public URL
  without authentication; the names are content hashes.
- **A pinned API version**, `meta.graph_version` (e.g. `"v24.0"`). There is no
  default: an API version change is a config change you make on purpose.

```json
"sites": {
  "instagram": { "enabled": true, "account": "<instagram user id>" },
  "facebook":  { "enabled": true, "account": "<page id>" }
},
"meta": {
  "graph_version": "v24.0",
  "token_env": "META_GRAPH_TOKEN",
  "app_token_env": "META_APP_TOKEN",
  "insights_token_env": "META_INSIGHTS_TOKEN",
  "media_host": {
    "put_url": "https://media.example.com/admin/social/{sha256}.{ext}",
    "public_url": "https://media.example.com/social/{sha256}.{ext}",
    "auth_header": "Authorization",
    "auth_env": "MEDIA_HOST_AUTH"
  }
}
```

### How a post goes out

The check (`draft_checks`) runs the sending rules, then `debug_token`: a
token that is missing, invalid, expired or lacks a scope **refuses** the draft
and names what is missing; a Graph API that cannot be reached only defers the
verdict. On the claim, before anything is made:

1. the token check again; on Instagram, the account's publishing quota
   (`content_publishing_limit`, 100 posts per 24 hours as Meta reports it): at
   the quota, or when it cannot be read, the draft is refused
   (`publish_limit`); and no post with exactly this text on the account since
   the start of the day (UTC). One there refuses the draft
   (`duplicate_present`); a listing that cannot be read in full refuses it too
   (`page_not_loaded`). Listings are read newest first by cursor, with no
   `since` (with it the Graph API pages by time and offers no cursor), and
   filtered by time here;
2. each image is PUT to the media host and read back;
3. **Instagram**: one container per image (`is_carousel_item` for a
   carousel), then the carousel container with the caption, each polled until
   `FINISHED` (every 5 s, for up to 5 minutes). A set with an `ERROR` or `EXPIRED` container is rebuilt from
   scratch (twice at most), else refused (`container_error`).
   **Facebook**: one unpublished photo per image (`/photos`, `published=false`).
   **A Reel** (the post's one medium is an MP4): on Instagram one `REELS`
   container (`video_url`, the caption, `share_to_feed=true`), polled and
   rebuilt like a carousel; on Facebook `/{page}/video_reels` with
   `upload_phase=start`, then the hosted URL is handed to Meta's rupload host
   (`file_url`, the token as `Authorization: OAuth …`), and the video is polled
   until its upload is `complete`. A start, upload or video in `error` is made
   again from scratch (twice at most), else refused (`container_error`). No
   cover is set: Meta uses the first frame.
4. the gate: the journal's `open` record is written and fsynced, then the one
   irreversible call is made: `media_publish`, `/feed` with `message` and
   `attached_media`, or (a Facebook Reel) `video_reels` with
   `upload_phase=finish`, `video_state=PUBLISHED` and the body as its
   `description`;
5. read back: the new post by the id the call returned (that post is ours,
   so it is `posted` even if Meta shows its text differently; the difference
   is logged), else, when the call failed or returned no id, by its text.
   A Facebook Reel is read back by the video id its start returned, polled
   until Meta calls it `published`; anything else after the call is
   `unknown`, never failed.

Everything before step 4 is reversible: unpublished containers and photos are
never shown. The media PUT never follows a redirect. While steps 2, 3 and 5
run, the claim's lease is renewed (`/plugin/v1/drafts/{id}/renew`, at most
every 45 s), so a slow carousel is not refused for its lease.

### Sharing each post to a story (`meta.share_to_story`)

Meta's API has no "share this post to your story" (the phone's sticker), so
with `meta.share_to_story: true` each post is followed by a **separate**
story made from the post's own media: the same hosted URL the post was made
from, whose bytes were checked against the approved hash (no other source).
Stories carry no caption.

| post | story |
|---|---|
| Instagram image or carousel | its **first** image: a container with `media_type=STORIES` and `image_url`, polled to `FINISHED`, then `media_publish` |
| Instagram Reel | the same video: `media_type=STORIES` and `video_url`, polled to `FINISHED`, then `media_publish` |
| Facebook photo post | its **first** image: an unpublished photo (`/photos`, `published=false`), then `/{page}/photo_stories` with its `photo_id` |
| Facebook Reel | the same video: `/{page}/video_stories` with `upload_phase=start`, the rupload of the hosted URL (as for a Reel), the upload polled to `complete`, then `upload_phase=finish` with the `video_id` |
| Facebook text post | none (nothing to show) |

The rules:

- The story is made only **after** the post is read back as posted and that
  outcome is journaled. A post that is unknown gets no story; one adopted
  later gets none either, and its result says so.
- A story never fails, pauses or re-sends its post. Its outcome is added to
  the result's detail: `instagram post <id> read back; story <id>`, or
  `; story FAILED: <why>` (nothing was published), or
  `; story outcome UNKNOWN (not retried): <why>` (its publishing call was made
  but did not answer with an id).
- At most one story per draft, never retried: the journal's `story_open` record
  is fsynced before the story's publishing call, and a story is made only in
  the run that made the post. A crash between the post and its story is
  reported as `; story not published: the plugin stopped between the post and
  its story`; a crash during the story call as an unknown story.
- The story's publishing call is not made when under 30 s of the claim's
  lease is left (the post's result is reported after its story).

The token needs no scope beyond the posts' own (`instagram_content_publish`,
`pages_manage_posts`) as far as Meta's reference reads; unverified live.
Also untested live: whether Instagram takes the 4:5 feed images as stories as
they are (nothing is cropped or resized here), and whether `is_ai_generated`
applies to a story (it is not sent on one).

### Story-only venues (`instagram_story`, `facebook_story`)

A draft filed for the venue `instagram_story` or `facebook_story` is published
as a **story only**, on the same account as `instagram` / `facebook`, with no
feed post (e.g. a 9:16 WhatsApp Status image that should also be an Instagram
and a Facebook story). Each venue is off unless it has its own `sites` entry:

```json
"sites": {
  "instagram_story": { "enabled": true, "account": "<instagram user id>" },
  "facebook_story":  { "enabled": true, "account": "<page id>" }
}
```

They need the `meta` block and the same token scopes as `instagram` and
`facebook`. A story venue paces, pauses and resolves on its own (an unknown
story pauses `instagram_story`, not `instagram`).

- **Exactly one medium**, target kind `post`: on `instagram_story` a JPEG or an
  MP4; on `facebook_story` a JPEG, a PNG or an MP4 (video up to 100 MiB, as a
  Reel). More, none, or another type is refused at the check. 9:16 shows full
  screen; no aspect ratio is refused here. muster has no venue rules for these
  names, so its generic ones apply when the draft is filed and its media
  uploaded: at most 4 media, a video at most 16 MiB, images at most 5 MiB.
- **The body is not published.** Meta's story calls take no text, so muster's
  required body is sent nowhere (not as a caption, not in a URL). Its text
  rules (length, hashtags, mentions, whitespace) do not apply. The result says
  so: `instagram story <id> (text not published)`, `facebook story <id> (text
  not published)`, with the story's id as `external_ref`.
- **Publishing** is the story path of `meta.share_to_story` (the table above),
  from the draft's own medium, hosted and hash-checked like a post's — but
  behind the **post's** gate: the token check, Instagram's publishing quota,
  then the journal's `open` record before the one publishing call
  (`media_publish` of a `STORIES` container, `photo_stories`, or
  `video_stories` finish), refused when under 30 s of the lease is left.
  There is no duplicate check (a story has no text to find).
- **Before** that call any failure refuses the draft with `nothing_sent: true`
  (only the story venues send it yet). **After** it, an answer with the
  story's id is `posted`; anything else is `unknown`: not reported, the venue
  paused, never retried.
- **An unknown story is never adopted.** `GET /{ig-user}/stories` lists the
  live stories, but by Meta's own media URL, and a story carries no text, so
  nothing ties one to a draft: rather than guess, it stays unknown until you
  resolve it (`muster-social resolve <draft> --posted <id>|--not-posted`).
- `meta.share_to_story` does not apply (no story of a story), and no AI label
  is sent (as on any story).

### Post metrics

muster can ask for each post's engagement counters a while after it went out
(its post-metric reads: +24 h, +72 h and +7 days after the send). The plugin
needs muster's `post_metrics` capability for it; without it (403), or on a
muster with no such routes (404), it logs once, asks again every 30 minutes,
and posting is not affected.

**The post id.** On every Instagram or Facebook post (a feed post, a
carousel, a Reel) the plugin reports the venue's own id of the post as the
result's `post_id`, beside `external_ref` (the permalink, unchanged): the
Instagram media id, the Facebook post id (`<page>_<post>`) or a Reel's video
id. A read is made by that id, never by URL. muster schedules reads only for
a post sent with a `post_id`, so **posts sent by an older version (or by
hand, through `resolve --posted`) are never read**, and a story (which
reports none) is never read either.

Every 5 minutes the daemon claims up to 10 due reads
(`POST /plugin/v1/post-metrics/claim`), reads each from Meta and answers
(`POST /plugin/v1/post-metrics/{read_id}/answer`) with `measured` and the
counters Meta returned, or `unavailable` with the reason in `detail`.

| post | read with `meta.insights_token` (`source: graph_insights`) | without it (`source: graph_fields`) |
|---|---|---|
| Instagram post, carousel or Reel | `GET /{media}/insights?metric=reach,views,likes,comments,saved,shares,total_interactions` | `like_count`, `comments_count` |
| Facebook post | `comments.summary`, `shares` fields, plus `GET /{post}/insights?metric=post_media_view,post_total_media_view_unique,post_reactions_like_total&period=lifetime` | `comments.summary`, `shares` |
| Facebook Reel | `GET /{video}/video_insights?metric=fb_reels_total_plays&period=lifetime` (views; Meta offers a Reel no reach metric, and one unknown metric name fails the whole request) | unavailable |
| any other venue | unavailable | unavailable |

- A counter is sent only when Meta returned it: a metric missing from Meta's
  answer is left out, never sent as 0. A post that cannot be found (Meta says
  the id does not exist, or the id is not a media / post / video id) is
  `unavailable` with no counters. One exception, by Meta's own semantics:
  a Facebook post's `shares` field is left out when it was never shared, so it
  is read as 0 when the same answer carries the comments summary.
- Rate limits (Meta codes 4, 17, 32, 613), 5xx and network errors are not
  answered: the read's lease lapses and muster hands it out again (it gives up
  on its own a day after the read was due). So is a token Meta refuses.
- Instagram insights that Meta refuses (a permission, or its "unknown error"
  for a metric a media type does not support) fall back to the fields read.

### An unknown outcome is adopted, or stays unknown

After the call, as for the browser sites, only `posted` or `unknown` exist. A
call that failed or whose answer was lost is read back by its text; an
attempt left `open` by a crash is looked up when the plugin starts again, and
every minute while claiming is held. The account's posts since the start of
the attempt's UTC day are listed (Instagram `/{ig-user}/media`, Facebook
`/{page}/posts`, then `/{page}/videos` for a Reel, which counts only once Meta
calls it published), and a post whose text is **exactly** the approved body (by
SHA-256) is adopted: the draft becomes `posted` and is reported with the
post's link. No match, more than one match, or a listing that cannot be read
in full leaves it `unknown`: not reported, claiming held, until it is adopted
or you resolve it (`muster-social resolve`). muster marks the claim
unconfirmed when its lease lapses and escalates it to you.

The text is posted exactly as approved: nothing is appended, so adoption can
match it. For the same reason a body must not be empty, start or end with
whitespace, or hold a carriage return.

### Rules

| rule | Instagram | Facebook |
|---|---|---|
| length | 2,200 characters | 63,206 characters |
| hashtags | at most 30 | |
| media | 1 to 10 JPEG images, each at most 8 MiB, aspect ratio 4:5 to 1.91:1; or 1 MP4 (a Reel) up to 100 MiB | 0 to 10 JPEG or PNG images, each at most 10 MiB; or 1 MP4 (a Reel) up to 100 MiB |
| text | not empty; no leading or trailing whitespace; no `\r` | same |
| target | new posts only | new posts only |

The story-only venues: see "Story-only venues" above.

Images and a video never share a post. A Reel's duration and shape (3 to
90 seconds, 9:16) are muster's rules, checked when the video is uploaded to the
draft; Meta's own checks refuse anything else before the gate
(`container_error`). muster's own upload cap (5 MiB per image) also applies. muster's venue rules
(`internal/plugins/venue_rules.go`), which refuse a draft when it is filed,
own these limits; the plugin keeps its copy as the last word at send time.

## Unverified live

Nothing here has been run against the live x.com, linkedin.com or Meta's
Graph API. For Instagram and Facebook, the request shapes follow Meta's
reference and are tested against a fake (`test/helpers/fakeGraph.ts`); the
first live post should be watched. For X and LinkedIn in particular:

- **Every selector** in `src/sites/selectors.ts`. These are attributes and
  class names observed on the sites' pages, not a documented interface: X's
  `data-testid`s and LinkedIn's class names, which change more often. The least
  certain are the share box's media flow ("Add media", then a confirm step
  inside the media editor), the comment box (assumed to sit inside its post's
  `[data-urn]` element), the comment file input, and the two empty-state
  markers.
- That typing keeps line breaks, and that the X composer's and the LinkedIn
  editor's serialised DOM reads back as the typed text: one block per line,
  emoji as image `alt` text. Fixtures model that structure
  (`test/fixtures/*/…-multiline.html`). If a live editor differs, the
  pre-click check refuses.
- That LinkedIn activity and comment ids carry a millisecond timestamp in
  their top bits, as X status ids do. The read-back relies on it to ignore
  older posts.
- Playwright's file-chooser handling on LinkedIn's "Add media".

All of these fail **closed**. A selector that matches nothing refuses before
the click. An empty duplicate-check read counts only beside the page's
empty-state marker; otherwise it is `page_not_loaded`. LinkedIn comments are
polled like posts, and an empty list is trusted only once the post's own
comment box has loaded. A read-back that finds nothing, or a page that does
not load after the click, is `unknown`, which pauses claiming and is never
reported as failed. Expect the first live runs to
refuse more drafts than they should. Fix the selector table and add a fixture
for what the live page really looks like.

## Architecture

```
src/
  cli.ts              commands
  daemon.ts           the loop: check sweep, claim, post, reconcile results
  muster/client.ts    the plugin protocol (claim, result, checks, check, media, post metrics, pairing)
  pairing.ts          pairing: code, poll, token to a 0600 file
  checker.ts          draft_checks verdicts (rules, media upload, session)
  poster.ts           one claim end to end; the journaled submit gate; the guarded driver
  journal.ts          the attempt journal and the process lock
  rules.ts            the sending rules (pure)
  text.ts             normalisation, mentions, hidden characters, URL-tolerant matching, X length
  media.ts            ref resolution, sniffing, hashing, staging
  sites/types.ts      BrowserDriver and SiteAdapter interfaces
  sites/selectors.ts  every selector, one table per site
  sites/target.ts     the element check every driver action runs in the page
  sites/x.ts, sites/linkedin.ts   the browser adapters
  sites/meta.ts       the Graph API adapter (instagram, facebook): no browser
  sites/metaMetrics.ts  post metrics from the Graph API (insights, or fields)
  postMetrics.ts      the post-metric reads loop: claim, read, answer
  sites/dom.ts        HTML parsing (the same code reads live pages and fixtures)
  browser/playwright.ts   the real driver
```

Every read of a page goes through `driver.html()` and is parsed in-process, so
an adapter's checks and read-back run the same code against a fixture as
against a live page. The only things a driver does to a page are `goto`,
`insertText`, `attachFiles` and `click`.

### Adding a site

Write `src/sites/<site>.ts` implementing `SiteAdapter`: limits, target parsing,
a session check, and `post()`, which runs its pre-click checks, calls
`ctx.submit(<selector>)` exactly once, and reads back. Put its selectors in
`selectors.ts`, list its submit selectors in `submitSelectors` and its post-button labels in `submitLabels`, add a fake site
to `test/helpers/fakeBrowser.ts`, and add the site's mutants to
`scripts/mutation-check.mjs`.

## Development

```sh
npm ci
npm run typecheck
npm test                             # no network, no browser, no live accounts
node scripts/mutation-check.mjs      # break each safety guard, expect its named test to fail
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT
