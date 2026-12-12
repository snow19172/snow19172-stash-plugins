# Changelog

No releases have been published. This log groups the changes from the available
history; exact dates for earlier requests were not retained.

## Earlier history (dates not retained)

### Major changes

- Created TikTok Discover as a Stash navigation page, sourcing TikTok URLs from
  Stash performers and optional manually configured creators. Creator following
  remains independent of Stash favorites.
- Integrated post downloads with the TikTok-capable Stash Downloader fork,
  including its external queue handoff.
- Split creator management and post browsing into separate views to avoid
  unnecessary feed refreshes. Added gender filtering, following-only browsing,
  and independently persisted follow and visibility preferences.
- Added a per-creator **Creator Posts** view with its own local date range,
  post limit, downloaded/ignored visibility, and thumbnail-size settings.
- Added Stash duplicate detection for TikTok URLs and IDs, including scenes and
  images. Creator Posts can include matching Stash-only records missing from
  the current TikTok feed.
- Added performer-page Follow/Following and Hide/Restore actions.

### Minor changes and fixes

- Fixed downloader queue integration, including the fork's task argument shape
  and the later browser-side queue handoff.
- Added video/photo classification, `/video/` versus `/photo/` URLs, carousel
  thumbnail handling, and visible media-type labels.
- Fixed plugin loading issues reported on 2026-12-10: removed unsupported CSP
  configuration and prevented the reference manifest from loading as a duplicate
  plugin.
- Corrected Stash GraphQL filter usage and bounded duplicate lookups to avoid
  oversized SQL queries. Added feed error detail and opt-in rotating debug logs.
- Improved creator and post layouts with responsive sizing, image-size controls,
  scrolling, and fixes for compressed covers and misplaced feed rendering.
- Added loading progress and video/photo counts for feed requests.
- Added independent date filtering: Videos dates are page-local and default to
  today; Creator Posts dates can be saved per performer. Removed the fixed post
  limit and documented 50 as the recommended default.
- Added downloaded and ignored banners, visibility toggles, and creator/post
  hide, ignore, and restore controls.
- Restored date filters, post-limit behavior, toolbar controls, and banner
  styling after changes were lost during branch cleanup.
- Assessed archive and local-cache options. No cache was added; an archive does
  not speed feed listing, while a local snapshot would mainly improve initial
  display until fresh upstream results arrive.

## 2026-12-12

### Major changes

- Added **Ignore All Shown** to Creator Posts. It adds the posts currently
  visible under the selected date and display settings to the ignore list.
- Added a performer-page **Posts** link that opens TikTok Discover in a new tab
  with that creator selected in Creator Posts.

### Minor changes

- Stash-only posts remain visible when other downloaded posts are hidden and use
  a yellow Downloaded banner to distinguish posts no longer returned by TikTok.
- Post covers open the matching Stash scene or image when available; the card
  retains a separate **Open TikTok Page** link.
- Updated Stash performer and post links to open in a new tab.
