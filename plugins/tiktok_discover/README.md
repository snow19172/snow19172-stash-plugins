# TikTok Discover

TikTok Discover adds a page to Stash's main navigation with recent posts from
creators in your Stash library. It pulls TikTok profile URLs from Stash performers,
regardless of Stash favorites, and supports additional creator URLs in the plugin
settings. Its creator list is grouped by performer and shows each performer's
small Stash image.

## Requirements

- Stash with plugin support
- Python 3
- A writable TikTok Discover plugin directory (used to store the local follow list)
- [snow19172's TikTok-enabled Stash Downloader fork](https://github.com/snow19172/Stash-Downloader-fork) installed
- `yt-dlp` available to the plugin, either on `PATH` or through the yt-dlp path
  configured in Stash Downloader

## Setup

1. Install the [Stash Downloader fork](https://github.com/snow19172/Stash-Downloader-fork)
   and enable it. It uses the same Stash plugin ID as the upstream downloader,
   so uninstall the upstream plugin before installing the fork.
2. Configure its download path and yt-dlp executable. TikTok downloads can use
   the fork's optional gallery-dl fallback; configure **gallery-dl Path** if it
   is not installed in the downloader's Python environment. **gallery-dl
   Download Path** can optionally direct fallback downloads to a separate
   directory.
3. Install TikTok Discover in Stash and enable it.
4. Add a public TikTok profile URL to the URL field of each Stash performer you
   want to follow. These creators are discovered automatically, regardless of
   their Stash favorite status.
5. Open **TikTok Discover Settings** on the TikTok page to edit all plugin
   settings. Add more profile URLs under **Additional TikTok Creator URLs**;
   enter one URL per line, optionally with a display name as `Name | URL`.
6. Open **TikTok** from Stash's main navigation and refresh the page to load
   recent posts.

Use **Save Settings** to apply the in-page values for Additional TikTok Creator
URLs, **Recent Window (days)**, **Show Following Only**, and **Videos Per
Creator**. The recent window controls which fetched posts are displayed; set it
to `0` to show all fetched posts. Videos Per Creator accepts values from 1 to
50. Follows are saved in `following.json` in the TikTok Discover plugin
directory and are independent of Stash favorites. Enable **Show Following
Only** to fetch and display posts only from followed creators. Turn it off to
browse all creators and manage the follow list.

Use **Download** on a post to queue its TikTok URL with
the fork's **Download Video** task. TikTok downloads are processed by the fork,
which can use yt-dlp and fall back to gallery-dl. TikTok plugin settings for
the download path, quality, proxy, yt-dlp path, gallery-dl path, and
gallery-dl download path are forwarded to that task.

Creator feeds are fetched server-side with yt-dlp using the configured
Stash Downloader yt-dlp path when available. TikTok cover thumbnails are
loaded directly when possible, with the downloader's server-side image fetch
as a fallback when browser content restrictions block them. The gallery-dl
fallback applies to queued downloads; it does not fetch creator feeds. If a
creator feed cannot be loaded, the panel reports the number of failed feeds
and the Stash plugin log contains the individual error.
