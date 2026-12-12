# TikTok Discover

See [CHANGELOG.md](./CHANGELOG.md) for recent changes.

TikTok Discover adds a page to Stash's main navigation with recent posts from
creators in your Stash library. It pulls TikTok profile URLs from Stash performers,
regardless of Stash favorites, and supports additional creator URLs in the plugin
settings. Its **Creators** and **Videos** tabs load independently, so changing
creator follows, visibility, or filters does not automatically refetch post feeds.
The creator list is grouped by performer and shows each performer's small Stash
image; performer names link to their Stash pages.
Performer pages also provide compact Follow/Following and Hide/Restore controls
for their TikTok profile URLs, plus a **Posts** link that opens TikTok Discover
in a new tab with that creator's Creator Posts selected.

## Requirements

- Stash with plugin support
- Python 3
- A writable TikTok Discover plugin directory (used to store local follow and visibility lists)
- [snow19172's TikTok-enabled Stash Downloader fork](https://github.com/snow19172/Stash-Downloader-fork) installed
- `yt-dlp` available to the plugin, either on `PATH` or through the yt-dlp path
  configured in Stash Downloader

## Setup

1. Install the [Stash Downloader fork](https://github.com/snow19172/Stash-Downloader-fork)
   and enable it. It uses the same Stash plugin ID as the upstream downloader,
   so uninstall the upstream plugin before installing the fork.
2. Configure its download path and yt-dlp executable. TikTok downloads can use
   the fork's optional gallery-dl fallback; configure **gallery-dl Path** if it
   is not installed in the downloader's Python environment. TikTok Discover
   also uses that gallery-dl executable, when available, to distinguish photo
   carousels from videos in creator feeds and create the correct `/photo/` or
   `/video/` link. **gallery-dl Download Path** can optionally direct fallback
   downloads to a separate directory.
3. Install TikTok Discover in Stash and enable it.
4. Add a public TikTok profile URL to the URL field of each Stash performer you
   want to follow. These creators are discovered automatically, regardless of
   their Stash favorite status.
5. Open the **Creators** tab. Select the creator genders to include and save
   the filter. **All genders** is the default; creators without a gender can be
   included by selecting **Unknown / Unspecified**.
6. Open **TikTok Discover Settings** on the Creators tab to edit the remaining
   settings. Add more profile URLs under **Additional TikTok Creator URLs**;
   enter one URL per line, optionally with a display name as `Name | URL`.
7. Open the **Videos** tab to fetch posts for the selected creators. Returning
   to this tab uses the cached results; click **Refresh Videos** when you want
   to fetch updated feeds.

Use **Save Gender Filter** on the Creators tab to persist the selected performer
genders in the Stash plugin settings. The **Performer picture size** slider
adjusts and saves grouped creator images from 32 to 128 pixels (default 56).
Use **Save Settings** for
Additional TikTok Creator URLs, **Show Following Only**, **Videos Per Creator**,
and **Show Hidden Creators**. Videos Per Creator accepts any positive number;
50 is recommended and is the default. The Videos start/stop dates in TikTok
Discover Settings default to today and filter the Videos tab only. **View All
Videos** disables that date filter. These dates are temporary: they persist
while the page remains open, then reset when you leave or refresh it. They are
independent of Creator Posts' locally saved date range. Follows are
saved in `following.json` and creator/post visibility choices in
`visibility.json`, both in the TikTok Discover plugin directory. Follows remain
independent of Stash favorites. Enable **Show Following Only** to fetch and
display posts only from followed creators. Turn it off to browse all creators
and manage the follow list.

Use **Hide** beside a creator to remove them from the creator selection area
and their posts from the feed. Enable **Show Hidden Creators** to list hidden
creators with a **Restore** action. Use **Ignore** on a video or photo card to
hide that post. In the **Videos** toolbar, toggle **Show Ignored Videos/Photos**
next to **Show Already Downloaded Posts** to display ignored cards with a
**Restore** action.

Open the **Creator Posts** subtab in the Creators page, or click **Posts** on a
creator row, to load that creator's feed by itself. Its post limit, start/stop
date range, downloaded/ignored visibility, and thumbnail size are saved locally
in `visibility.json` and do not change the Discover feed settings. **Posts Per
Creator** accepts any positive number (50 is recommended and is the default).
Enable **View All** to ignore the date range. **Save Date Range Per Performer**
stores the selected creator's dates locally and restores them when that creator
is selected again.
The Creator Posts view shows the selected creator's Stash image and gender.
When matched to a Stash performer, their name links back to that performer page.
It also includes TikTok scenes and images attached to that performer in Stash
when the current TikTok feed no longer returns them; these cards are marked
**In Stash; not returned by TikTok** and ordered by date, using numeric TikTok
IDs only to break ties between Stash-only posts.
If TikTok's current feed cannot be fetched, matching Stash-only posts are still
shown with a warning.
When a matching Stash scene or image is available, clicking a post's cover
opens that Stash record; **Open TikTok Page** remains available on the card.
Stash-only posts remain visible even when showing other downloaded posts is
disabled, and use a yellow Downloaded banner to distinguish them from posts
still returned by TikTok. **Ignore All Shown** adds the Creator Posts currently
visible under the selected date and display settings to the ignore list.
Loading progress shows creator feeds completed and the requested post maximum;
video and photo totals update as each feed returns.

Videos and Creator Posts check Stash scene and image URLs for each post's TikTok
URL or ID, including photo galleries. The Videos tab hides matching posts by
default; turn on **Show Already Downloaded Posts** to include them. Downloaded
posts shown in either view have a
translucent green **Downloaded** banner over the right edge of their thumbnail.
Stash-only posts use a yellow banner because TikTok no longer returns them.
When ignored posts are shown, they have a matching translucent red **Ignored**
banner. Both badges sit diagonally at the top-right of the cover. Visibility
preferences are stored locally in `visibility.json`.

Enable **Write debug log in plugin directory** under Creator Posts display
settings to record feed and Stash lookup errors in
`tiktok_discover.debug.log`. The log rotates at 1 MiB, keeping one previous
file as `tiktok_discover.debug.log.1`.

Use **Send to Downloader** on a post to add the original TikTok post URL to the
fork's cross-tab queue and open its default `/downloader` route in a new tab.
The downloader handles its own persistent queue and metadata rather than
TikTok Discover invoking a backend download task directly. This lets the fork
route videos and photo galleries through its normal import flow. Review and
import the queued item in Stash Downloader; its Auto-Import option can be used
for batch importing pending items.

Creator feeds are fetched server-side with yt-dlp using the configured
Stash Downloader yt-dlp path when available. TikTok cover thumbnails are
loaded directly when possible, with the downloader's server-side image fetch
as a fallback when browser content restrictions block them. The downloader's
gallery handling applies to queued post URLs; it does not fetch creator feeds.
If gallery-dl is unavailable, TikTok Discover falls back to the metadata
yt-dlp provides, which may not identify every photo carousel correctly. If a
creator feed cannot be loaded, the panel reports the number of failed feeds
and the failing creator's error. Enable the local debug log for detailed
feed-fetch and Stash lookup diagnostics.
