(function () {
  "use strict";

  const PLUGIN_ID = "tiktok_discover";
  const DOWNLOADER_ID = "stash-downloader";
  const PANEL_ID = "tiktok-discover-panel";
  const ROUTE_PATH = "/plugins/tiktok_discover";
  const DEFAULT_VIDEOS_PER_CREATOR = 10;
  const DEFAULT_RECENT_DAYS = 30;
  const MAX_VIDEOS_PER_CREATOR = 50;
  const coverCache = new Map();
  let settingsPromise;
  let currentCreators = [];
  let currentFollowing = new Set();
  let currentHiddenCreators = new Set();
  let currentIgnoredPosts = new Set();
  let currentVideos = [];
  let currentSettings = {};
  let currentDownloaderSettings = {};
  let followingWriteInProgress = false;
  let visibilityWriteInProgress = false;

  function gql(query, variables) {
    return fetch("/graphql", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: query, variables: variables || {} }),
    }).then(function (response) {
      return response.text().then(function (text) {
        let result;
        try {
          result = text ? JSON.parse(text) : {};
        } catch (error) {
          if (!response.ok) throw new Error("Stash request failed (" + response.status + "): " + text);
          throw new Error("Stash returned an invalid response");
        }
        if (!response.ok) {
          const messages = (result.errors || []).map(function (item) { return item.message; });
          throw new Error(
            "Stash request failed (" + response.status + ")" +
            (messages.length ? ": " + messages.join("; ") : ""),
          );
        }
        return result;
      });
    }).then(function (result) {
      if (result.errors && result.errors.length) {
        throw new Error(result.errors.map(function (item) { return item.message; }).join("; "));
      }
      return result.data || {};
    });
  }

  function getSettings() {
    if (!settingsPromise) {
      settingsPromise = gql("query{configuration{plugins}}").then(function (data) {
        return (data.configuration || {}).plugins || {};
      });
    }
    return settingsPromise;
  }

  function tiktokProfile(value) {
    try {
      const parsed = new URL(String(value || "").trim());
      const host = parsed.hostname.toLowerCase();
      if (host !== "tiktok.com" && !host.endsWith(".tiktok.com")) return null;
      const match = parsed.pathname.match(/^\/(@[^/]+)/);
      if (!match) return null;
      const handle = decodeURIComponent(match[1].slice(1));
      if (!handle) return null;
      return {
        handle: handle,
        url: "https://www.tiktok.com/@" + encodeURIComponent(handle),
      };
    } catch (error) {
      return null;
    }
  }

  function manualCreators(setting) {
    const creators = [];
    String(setting || "").split(/[\n,;]+/).forEach(function (line) {
      const item = line.trim();
      if (!item) return;
      const separator = item.indexOf("|");
      const label = separator >= 0 ? item.slice(0, separator).trim() : "";
      const value = separator >= 0 ? item.slice(separator + 1).trim() : item;
      const profile = tiktokProfile(value);
      if (profile) creators.push({ name: label || ("@" + profile.handle), url: profile.url });
    });
    return creators;
  }

  function creatorKey(url) {
    const profile = tiktokProfile(url);
    if (!profile) throw new Error("Saved TikTok creator URL is invalid");
    return profile.url.toLowerCase();
  }

  function postKey(url) {
    try {
      const parsed = new URL(String(url || "").trim());
      const host = parsed.hostname.toLowerCase();
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
          (host !== "tiktok.com" && !host.endsWith(".tiktok.com"))) {
        throw new Error("Ignored post URL is not from TikTok");
      }
      const path = parsed.pathname.replace(/\/+$/, "");
      if (!path) throw new Error("Ignored TikTok post URL has no path");
      return ("https://www.tiktok.com" + path).toLowerCase();
    } catch (error) {
      throw new Error("Saved TikTok post URL is invalid");
    }
  }

  function getCreators(settings) {
    return gql(
      "query{findPerformers(filter:{per_page:-1}){performers{id name urls image_path}}}",
    ).then(function (data) {
      const performers = (((data.findPerformers || {}).performers) || []);
      const creators = [];
      const byUrl = Object.create(null);

      performers.forEach(function (performer) {
        const urls = Array.isArray(performer.urls) ? performer.urls : [];
        urls.forEach(function (sourceUrl) {
          const profile = tiktokProfile(sourceUrl);
          if (!profile || byUrl[profile.url]) return;
          const creator = {
            id: performer.id,
            name: performer.name || ("@" + profile.handle),
            image: performer.image_path || "",
            handle: profile.handle,
            url: profile.url,
          };
          byUrl[creator.url] = creator;
          creators.push(creator);
        });
      });

      manualCreators(settings.creatorUrls).forEach(function (creator) {
        if (byUrl[creator.url]) return;
        creator.handle = tiktokProfile(creator.url).handle;
        creator.image = "";
        byUrl[creator.url] = creator;
        creators.push(creator);
      });
      return creators;
    });
  }

  function renderCreators(panel) {
    const list = panel.querySelector(".tiktok-creator-list");
    list.replaceChildren();
    if (!currentCreators.length) {
      list.appendChild(element("div", "tiktok-creator-empty", "No TikTok creator URLs found."));
      return;
    }
    const creatorsToShow = currentCreators.filter(function (creator) {
      return showHiddenCreators(currentSettings) ||
        !currentHiddenCreators.has(creatorKey(creator.url));
    });
    if (!creatorsToShow.length) {
      list.appendChild(element(
        "div",
        "tiktok-creator-empty",
        "All creators are hidden. Enable Show Hidden Creators in TikTok Discover Settings to restore them.",
      ));
      return;
    }

    const groups = new Map();
    creatorsToShow.forEach(function (creator) {
      const key = creator.id ? "performer:" + creator.id : "additional-creators";
      if (!groups.has(key)) {
        groups.set(key, {
          id: creator.id || "",
          name: creator.id ? creator.name : "Additional creators",
          image: creator.image || "",
          creators: [],
        });
      }
      groups.get(key).creators.push(creator);
    });

    groups.forEach(function (group) {
      const performer = element("section", "tiktok-performer-group");
      const heading = element("div", "tiktok-performer-heading");
      if (group.id && group.image) {
        const avatar = element("img", "tiktok-performer-avatar");
        avatar.src = "/performer/" + encodeURIComponent(group.id) + "/image";
        avatar.alt = "";
        avatar.loading = "lazy";
        avatar.onerror = function () {
          avatar.replaceWith(makePerformerAvatarFallback(group.name));
        };
        heading.appendChild(avatar);
      } else {
        heading.appendChild(makePerformerAvatarFallback(group.name));
      }
      const title = element("strong", "tiktok-performer-name", group.name);
      const count = element(
        "span",
        "tiktok-performer-count",
        group.creators.length + (group.creators.length === 1 ? " TikTok profile" : " TikTok profiles"),
      );
      heading.append(title, count);
      const profiles = element("div", "tiktok-performer-profiles");

      group.creators.forEach(function (creator) {
        const row = element("div", "tiktok-creator-row");
        const hidden = currentHiddenCreators.has(creatorKey(creator.url));
        row.classList.toggle("tiktok-creator-hidden", hidden);
        const profileLink = element("a", "tiktok-creator-profile", "@" + creator.handle);
        profileLink.href = creator.url;
        profileLink.target = "_blank";
        profileLink.rel = "noopener noreferrer";
        const creatorActions = element("div", "tiktok-creator-actions");
        const followButton = element(
          "button",
          "tiktok-follow-button",
          currentFollowing.has(creatorKey(creator.url)) ? "Following" : "Follow",
        );
        followButton.type = "button";
        followButton.disabled = followingWriteInProgress;
        followButton.classList.toggle(
          "tiktok-following",
          currentFollowing.has(creatorKey(creator.url)),
        );
        followButton.addEventListener("click", function () {
          if (followingWriteInProgress) return;
          followingWriteInProgress = true;
          const key = creatorKey(creator.url);
          const nextFollowing = new Set(currentFollowing);
          if (nextFollowing.has(key)) nextFollowing.delete(key);
          else nextFollowing.add(key);
          followButton.disabled = true;
          followButton.textContent = "Saving…";
          runPluginOperation(PLUGIN_ID, {
            mode: "write_following",
            following: Array.from(nextFollowing),
          }).then(function (result) {
            if (!Array.isArray(result.following)) {
              throw new Error("TikTok follow list could not be saved");
            }
            currentFollowing = new Set(result.following.map(creatorKey));
            renderCreators(panel);
            if (isFollowingOnly(currentSettings)) refresh(panel);
          }).catch(function (error) {
            showStatus(error.message || "Could not save TikTok follows", true);
          }).finally(function () {
            followingWriteInProgress = false;
            renderCreators(panel);
          });
        });
        const hideButton = element("button", "tiktok-hide-button", hidden ? "Restore" : "Hide");
        hideButton.type = "button";
        hideButton.disabled = visibilityWriteInProgress;
        hideButton.title = hidden ? "Restore this creator" : "Hide this creator and their posts";
        hideButton.addEventListener("click", function () {
          toggleCreatorHidden(panel, creator);
        });
        creatorActions.append(followButton, hideButton);
        row.append(profileLink, creatorActions);
        profiles.appendChild(row);
      });

      performer.append(heading, profiles);
      list.appendChild(performer);
    });
  }

  function makePerformerAvatarFallback(name) {
    const initials = String(name || "?").trim().split(/\s+/).slice(0, 2)
      .map(function (part) { return part.charAt(0); }).join("").toUpperCase();
    return element("div", "tiktok-performer-avatar-fallback", initials || "?");
  }

  function parseOperationResult(value) {
    let result = value;
    if (typeof result === "string") {
      try {
        result = JSON.parse(result);
      } catch (error) {
        throw new Error("TikTok discovery returned an unreadable response");
      }
    }
    if (result && result.output) result = result.output;
    if (!result || typeof result !== "object") {
      throw new Error("TikTok discovery returned no result");
    }
    if (result.ok === false) throw new Error(result.error || "TikTok discovery failed");
    if (result.success === false || result.result_error) {
      throw new Error(result.result_error || "Plugin operation failed");
    }
    return result;
  }

  function runPluginOperation(pluginId, args) {
    return gql(
      "mutation($plugin_id:ID!,$args:Map!){runPluginOperation(plugin_id:$plugin_id,args:$args)}",
      { plugin_id: pluginId, args: args },
    ).then(function (data) {
      return parseOperationResult(data.runPluginOperation);
    });
  }

  function readFollowing() {
    return runPluginOperation(PLUGIN_ID, { mode: "read_following" }).then(function (result) {
      if (!Array.isArray(result.following)) {
        throw new Error("TikTok follow list has an invalid format");
      }
      return new Set(result.following.map(creatorKey));
    });
  }

  function readVisibility() {
    return runPluginOperation(PLUGIN_ID, { mode: "read_visibility" }).then(function (result) {
      if (!Array.isArray(result.hiddenCreators) || !Array.isArray(result.ignoredPosts)) {
        throw new Error("TikTok hidden-item list has an invalid format");
      }
      return {
        hiddenCreators: new Set(result.hiddenCreators.map(creatorKey)),
        ignoredPosts: new Set(result.ignoredPosts.map(postKey)),
      };
    });
  }

  function fetchCreatorVideos(creator, limit) {
    return runPluginOperation(PLUGIN_ID, {
      mode: "fetch_creator",
      creator: creator.name,
      url: creator.url,
      limit: limit,
    }).then(function (result) {
      return result.videos || [];
    });
  }

  function isSettingEnabled(value) {
    return value === true || value === "true";
  }

  function isFollowingOnly(settings) {
    return isSettingEnabled(settings.showFollowingOnly);
  }

  function showHiddenCreators(settings) {
    return isSettingEnabled(settings.showHiddenCreators);
  }

  function showIgnoredPosts(settings) {
    return isSettingEnabled(settings.showIgnoredPosts);
  }

  function saveVisibilityLists(hiddenCreators, ignoredPosts) {
    return runPluginOperation(PLUGIN_ID, {
      mode: "write_visibility",
      hiddenCreators: Array.from(hiddenCreators),
      ignoredPosts: Array.from(ignoredPosts),
    }).then(function (result) {
      if (!Array.isArray(result.hiddenCreators) || !Array.isArray(result.ignoredPosts)) {
        throw new Error("TikTok hidden-item list could not be saved");
      }
      currentHiddenCreators = new Set(result.hiddenCreators.map(creatorKey));
      currentIgnoredPosts = new Set(result.ignoredPosts.map(postKey));
    });
  }

  function toggleCreatorHidden(panel, creator) {
    if (visibilityWriteInProgress) return;
    visibilityWriteInProgress = true;
    const hiddenCreators = new Set(currentHiddenCreators);
    const key = creatorKey(creator.url);
    if (hiddenCreators.has(key)) hiddenCreators.delete(key);
    else hiddenCreators.add(key);

    saveVisibilityLists(hiddenCreators, currentIgnoredPosts).then(function () {
      renderCreators(panel);
      refresh(panel);
    }).catch(function (error) {
      showStatus(error.message || "Could not update hidden TikTok creators", true);
    }).finally(function () {
      visibilityWriteInProgress = false;
      renderCreators(panel);
    });
  }

  function togglePostIgnored(panel, video) {
    if (visibilityWriteInProgress) return;
    visibilityWriteInProgress = true;
    const ignoredPosts = new Set(currentIgnoredPosts);
    const key = postKey(video.url);
    if (ignoredPosts.has(key)) ignoredPosts.delete(key);
    else ignoredPosts.add(key);

    saveVisibilityLists(currentHiddenCreators, ignoredPosts).catch(function (error) {
      showStatus(error.message || "Could not update ignored TikTok posts", true);
    }).finally(function () {
      visibilityWriteInProgress = false;
      renderCreators(panel);
      renderVideos(panel, currentVideos, currentSettings, currentDownloaderSettings);
    });
  }

  function updatePluginSettings(updatedSettings) {
    return gql("query{configuration{plugins}}").then(function (data) {
      const plugins = (data.configuration || {}).plugins || {};
      const current = plugins[PLUGIN_ID] || {};
      const input = Object.assign({}, current, updatedSettings);
      return gql(
        "mutation($id:ID!,$input:Map!){configurePlugin(plugin_id:$id,input:$input)}",
        { id: PLUGIN_ID, input: input },
      );
    }).then(function (data) {
      if (data.configurePlugin === false) {
        throw new Error("Stash did not save TikTok Discover settings");
      }
      settingsPromise = null;
    });
  }

  function validateCreatorUrls(value) {
    String(value || "").split(/[\n,;]+/).forEach(function (line, index) {
      const item = line.trim();
      if (!item) return;
      const separator = item.indexOf("|");
      const url = separator >= 0 ? item.slice(separator + 1).trim() : item;
      if (!tiktokProfile(url)) {
        throw new Error("Additional TikTok Creator URLs: invalid TikTok profile on line " + (index + 1));
      }
    });
  }

  function populateSettings(page, settings) {
    page.querySelector(".tiktok-creator-urls-input").value = settings.creatorUrls || "";
    page.querySelector(".tiktok-recent-days-input").value =
      settings.recentDays === undefined || settings.recentDays === null || settings.recentDays === ""
        ? DEFAULT_RECENT_DAYS
        : settings.recentDays;
    page.querySelector(".tiktok-videos-per-creator-input").value =
      Number(settings.videosPerCreator) || DEFAULT_VIDEOS_PER_CREATOR;
    page.querySelector(".tiktok-following-only-input").checked = isFollowingOnly(settings);
    page.querySelector(".tiktok-show-hidden-creators-input").checked = showHiddenCreators(settings);
    page.querySelector(".tiktok-show-ignored-posts-input").checked = showIgnoredPosts(settings);
  }

  function savePageSettings(page) {
    const saveButton = page.querySelector(".tiktok-save-settings");
    const creatorUrls = page.querySelector(".tiktok-creator-urls-input").value;
    const recentDaysValue = page.querySelector(".tiktok-recent-days-input").value.trim();
    const videosPerCreatorValue = page.querySelector(".tiktok-videos-per-creator-input").value.trim();
    const recentDays = Number(recentDaysValue);
    const videosPerCreator = Number(videosPerCreatorValue);
    const showFollowingOnly = page.querySelector(".tiktok-following-only-input").checked;
    const showHiddenCreatorsValue = page.querySelector(".tiktok-show-hidden-creators-input").checked;
    const showIgnoredPostsValue = page.querySelector(".tiktok-show-ignored-posts-input").checked;

    try {
      validateCreatorUrls(creatorUrls);
      if (!recentDaysValue || !Number.isInteger(recentDays) || recentDays < 0) {
        throw new Error("Recent Window must be a whole number greater than or equal to 0");
      }
      if (!videosPerCreatorValue || !Number.isInteger(videosPerCreator) || videosPerCreator < 1 ||
          videosPerCreator > MAX_VIDEOS_PER_CREATOR) {
        throw new Error("Videos Per Creator must be between 1 and " + MAX_VIDEOS_PER_CREATOR);
      }
    } catch (error) {
      showStatus(error.message, true);
      return;
    }

    saveButton.disabled = true;
    saveButton.textContent = "Saving…";
    const settings = {
      creatorUrls: creatorUrls,
      recentDays: recentDays,
      videosPerCreator: videosPerCreator,
      showFollowingOnly: showFollowingOnly,
      showHiddenCreators: showHiddenCreatorsValue,
      showIgnoredPosts: showIgnoredPostsValue,
    };
    updatePluginSettings(settings).then(function () {
      currentSettings = Object.assign({}, currentSettings, settings);
      refresh(page);
      showStatus("Settings saved", false);
      saveButton.textContent = "Saved";
    }).catch(function (error) {
      showStatus(error.message || "Could not save TikTok Discover settings", true);
      saveButton.textContent = "Save Settings";
    }).finally(function () {
      saveButton.disabled = false;
    });
  }

  function fetchCoverImage(url, proxy) {
    if (coverCache.has(url)) return coverCache.get(url);
    const request = runPluginOperation(DOWNLOADER_ID, {
      mode: "fetch_image",
      url: url,
      proxy: proxy || "",
    }).then(function (result) {
      if (!result.image_base64 || !result.image_base64.startsWith("data:image/")) {
        throw new Error("Downloader returned no cover image");
      }
      return result.image_base64;
    });
    if (coverCache.size >= 32) coverCache.delete(coverCache.keys().next().value);
    coverCache.set(url, request);
    request.catch(function () {
      if (coverCache.get(url) === request) coverCache.delete(url);
    });
    return request;
  }

  function enqueueDownloaderUrl(url) {
    const key = "stash-downloader-external-queue";
    const stored = window.localStorage.getItem(key);
    const queue = stored ? JSON.parse(stored) : [];
    if (!Array.isArray(queue)) {
      throw new Error("Stash Downloader's external queue has an invalid format");
    }
    if (!queue.some(function (item) { return item && item.url === url; })) {
      queue.push({ url: url, contentType: "auto" });
      window.localStorage.setItem(key, JSON.stringify(queue));
    }
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function formatDate(timestamp) {
    if (!timestamp) return "";
    const date = new Date(timestamp * 1000);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleDateString();
  }

  function formatViews(value) {
    if (typeof value !== "number") return "";
    return new Intl.NumberFormat(undefined, { notation: "compact" }).format(value) + " views";
  }

  function showStatus(message, isError) {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    const status = panel.querySelector(".tiktok-status");
    status.textContent = message;
    status.classList.toggle("tiktok-error", !!isError);
    status.hidden = !message;
  }

  function makeCard(panel, video, downloaderSettings) {
    const card = element("article", "tiktok-card");
    const ignored = currentIgnoredPosts.has(postKey(video.url));
    card.classList.toggle("tiktok-card-ignored", ignored);
    const mediaLabel = video.mediaType === "photo" ? "Photo" : "Video";
    const thumbnailLink = element("a", "tiktok-thumbnail-link");
    thumbnailLink.href = video.url;
    thumbnailLink.target = "_blank";
    thumbnailLink.rel = "noopener noreferrer";
    thumbnailLink.setAttribute("aria-label", "Open TikTok " + mediaLabel.toLowerCase());
    if (video.thumbnail) {
      const image = element("img", "tiktok-thumbnail");
      image.alt = "";
      image.loading = "lazy";
      image.onerror = function () {
        image.onerror = null;
        fetchCoverImage(video.thumbnail, downloaderSettings.httpProxy).then(function (dataUrl) {
          image.src = dataUrl;
        }).catch(function (error) {
          console.warn("[TikTok Discover] Cover image could not be loaded", error);
          thumbnailLink.replaceChildren(
            element("div", "tiktok-no-thumbnail", "TikTok"),
            element("span", "tiktok-media-type", mediaLabel),
          );
        });
      };
      image.src = video.thumbnail;
      thumbnailLink.appendChild(image);
    } else {
      thumbnailLink.appendChild(element("div", "tiktok-no-thumbnail", "TikTok"));
    }
    thumbnailLink.appendChild(element("span", "tiktok-media-type", mediaLabel));

    const body = element("div", "tiktok-card-body");
    const creator = element("a", "tiktok-creator", video.creator || ("@" + video.handle));
    creator.href = video.profileUrl || ("https://www.tiktok.com/@" + encodeURIComponent(video.handle));
    creator.target = "_blank";
    creator.rel = "noopener noreferrer";
    const title = element("p", "tiktok-title", video.title || ("TikTok " + mediaLabel.toLowerCase()));
    const details = [formatDate(video.timestamp), formatViews(video.viewCount)].filter(Boolean).join(" · ");
    const metadata = element("div", "tiktok-metadata", details);
    if (ignored) metadata.appendChild(element("span", "tiktok-ignored-label", "Ignored"));
    const actions = element("div", "tiktok-actions");
    const openLink = element("a", "tiktok-open-link", "Open TikTok");
    openLink.href = video.url;
    openLink.target = "_blank";
    openLink.rel = "noopener noreferrer";
    const downloadButton = element("a", "tiktok-download-button", "Send to Downloader");
    downloadButton.href = "/downloader";
    downloadButton.target = "_blank";
    downloadButton.rel = "noopener noreferrer";
    downloadButton.setAttribute("aria-label", "Send TikTok URL to Stash Downloader");
    downloadButton.addEventListener("click", function (event) {
      try {
        enqueueDownloaderUrl(video.url);
      } catch (error) {
        event.preventDefault();
        showStatus(error.message || "Could not send URL to Stash Downloader", true);
      }
    });
    const ignoreButton = element("button", "tiktok-ignore-button", ignored ? "Restore" : "Ignore");
    ignoreButton.type = "button";
    ignoreButton.disabled = visibilityWriteInProgress;
    ignoreButton.title = ignored ? "Restore this post" : "Ignore this video or photo";
    ignoreButton.addEventListener("click", function () {
      togglePostIgnored(panel, video);
    });

    actions.append(openLink, downloadButton, ignoreButton);
    body.append(creator, title, metadata, actions);
    card.append(thumbnailLink, body);
    return card;
  }

  function renderVideos(panel, videos, settings, downloaderSettings) {
    const grid = panel.querySelector(".tiktok-grid");
    grid.replaceChildren();
    currentVideos = videos.slice();
    currentSettings = settings;
    currentDownloaderSettings = downloaderSettings;
    const configuredDays = settings.recentDays;
    const recentDays = configuredDays === undefined || configuredDays === null || configuredDays === ""
      ? DEFAULT_RECENT_DAYS
      : Math.max(0, Number(configuredDays) || 0);
    const cutoff = recentDays > 0 ? Date.now() - recentDays * 86400000 : 0;
    const recent = videos.filter(function (video) {
      return !cutoff || !video.timestamp || video.timestamp * 1000 >= cutoff;
    });
    const visible = recent.filter(function (video) {
      return showIgnoredPosts(settings) || !currentIgnoredPosts.has(postKey(video.url));
    });
    if (!visible.length) {
      const message = recent.length
        ? "All recent posts are ignored. Enable Show Ignored Videos/Photos in TikTok Discover Settings to restore them."
        : "No recent TikToks found for these creators.";
      grid.appendChild(element("div", "tiktok-empty", message));
      return;
    }
    visible.sort(function (a, b) { return (b.timestamp || 0) - (a.timestamp || 0); });
    visible.forEach(function (video) {
      grid.appendChild(makeCard(panel, video, downloaderSettings));
    });
  }

  function runWithConcurrency(items, concurrency, callback) {
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, function () {
      return (async function () {
        while (nextIndex < items.length) {
          const index = nextIndex++;
          await callback(items[index], index);
        }
      })();
    });
    return Promise.all(workers);
  }

  function refresh(panel) {
    const grid = panel.querySelector(".tiktok-grid");
    const refreshButton = panel.querySelector(".tiktok-refresh-button");
    refreshButton.disabled = true;
    grid.replaceChildren(element("div", "tiktok-empty", "Finding TikTok creators in Stash…"));
    showStatus("", false);

    getSettings().then(function (plugins) {
      const settings = plugins[PLUGIN_ID] || {};
      const downloaderSettings = plugins[DOWNLOADER_ID] || {};
      currentSettings = settings;
      currentDownloaderSettings = downloaderSettings;
      populateSettings(panel, settings);
      return Promise.all([getCreators(settings), readFollowing(), readVisibility()]).then(function (results) {
        const creators = results[0];
        currentCreators = creators;
        currentFollowing = results[1];
        currentHiddenCreators = results[2].hiddenCreators;
        currentIgnoredPosts = results[2].ignoredPosts;
        renderCreators(panel);
        if (!creators.length) {
          grid.replaceChildren(element("div", "tiktok-empty", "No TikTok creator URLs found. Add a TikTok URL to a Stash performer, or use the plugin’s Additional TikTok Creator URLs setting."));
          return;
        }
        const creatorsToFetch = creators.filter(function (creator) {
          return showHiddenCreators(settings) ||
            !currentHiddenCreators.has(creatorKey(creator.url));
        });
        if (!creatorsToFetch.length) {
          grid.replaceChildren(element("div", "tiktok-empty", "All creators are hidden. Enable Show Hidden Creators in TikTok Discover Settings to restore them."));
          return;
        }
        const onlyFollowing = isFollowingOnly(settings);
        const selectedCreators = onlyFollowing
          ? creatorsToFetch.filter(function (creator) { return currentFollowing.has(creatorKey(creator.url)); })
          : creatorsToFetch;
        if (!selectedCreators.length) {
          grid.replaceChildren(element("div", "tiktok-empty", "No creators are followed yet. Use Follow above, or disable Show Following Only in the plugin settings."));
          return;
        }
        const limit = Math.max(1, Math.min(50, Number(settings.videosPerCreator) || DEFAULT_VIDEOS_PER_CREATOR));
        const allVideos = [];
        let failures = 0;
        let completed = 0;
        grid.replaceChildren(element("div", "tiktok-empty", "Loading recent posts from " + selectedCreators.length + " creators…"));
        return runWithConcurrency(selectedCreators, 3, function (creator) {
          return fetchCreatorVideos(creator, limit).then(function (videos) {
            allVideos.push.apply(allVideos, videos);
          }).catch(function (error) {
            failures += 1;
            console.error("[TikTok Discover] Could not fetch " + creator.name, error);
          }).finally(function () {
            completed += 1;
            grid.replaceChildren(element("div", "tiktok-empty", "Loaded " + completed + " of " + selectedCreators.length + " creators…"));
          });
        }).then(function () {
          renderVideos(panel, allVideos, settings, downloaderSettings);
          if (failures) {
            showStatus(failures + " creator feed(s) could not be loaded. Check the Stash plugin log for details.", true);
          }
        });
      });
    }).catch(function (error) {
      console.error("[TikTok Discover]", error);
      showStatus(error.message || "Could not load TikTok feeds", true);
      grid.replaceChildren(element("div", "tiktok-empty", "Unable to load TikTok feeds."));
    }).finally(function () {
      refreshButton.disabled = false;
    });
  }

  function createPage() {
    const panel = element("main", "tiktok-page");
    panel.id = PANEL_ID;
    panel.setAttribute("aria-label", "TikTok Discover");

    const header = element("header", "tiktok-header");
    const heading = element("div", "tiktok-heading");
    heading.append(
      element("h2", "", "TikTok Discover"),
      element("p", "", "Performer TikTok URLs are listed independently of Stash favorites."),
    );
    const controls = element("div", "tiktok-header-controls");
    const refreshButton = element("button", "tiktok-refresh-button", "Refresh");
    refreshButton.type = "button";
    refreshButton.addEventListener("click", function () { refresh(panel); });
    controls.append(refreshButton);
    header.append(heading, controls);

    const settingsSection = element("details", "tiktok-settings");
    settingsSection.appendChild(element("summary", "", "TikTok Discover Settings"));
    const settingsGrid = element("div", "tiktok-settings-grid");

    const creatorUrlsLabel = element("label", "tiktok-settings-field");
    creatorUrlsLabel.appendChild(element("span", "", "Additional TikTok Creator URLs"));
    const creatorUrlsInput = element("textarea", "tiktok-creator-urls-input");
    creatorUrlsInput.rows = 4;
    creatorUrlsInput.placeholder = "https://www.tiktok.com/@creator\nCreator Name | https://www.tiktok.com/@another";
    creatorUrlsLabel.appendChild(creatorUrlsInput);

    const recentDaysLabel = element("label", "tiktok-settings-field");
    recentDaysLabel.appendChild(element("span", "", "Recent Window (days)"));
    const recentDaysInput = element("input", "tiktok-recent-days-input");
    recentDaysInput.type = "number";
    recentDaysInput.min = "0";
    recentDaysInput.step = "1";
    recentDaysLabel.appendChild(recentDaysInput);

    const videosPerCreatorLabel = element("label", "tiktok-settings-field");
    videosPerCreatorLabel.appendChild(element("span", "", "Videos Per Creator (1–50)"));
    const videosPerCreatorInput = element("input", "tiktok-videos-per-creator-input");
    videosPerCreatorInput.type = "number";
    videosPerCreatorInput.min = "1";
    videosPerCreatorInput.max = String(MAX_VIDEOS_PER_CREATOR);
    videosPerCreatorInput.step = "1";
    videosPerCreatorLabel.appendChild(videosPerCreatorInput);

    const followingLabel = element("label", "tiktok-settings-checkbox");
    const followingInput = element("input", "tiktok-following-only-input");
    followingInput.type = "checkbox";
    followingLabel.append(
      followingInput,
      element("span", "", "Show Following Only"),
    );

    const showHiddenCreatorsLabel = element("label", "tiktok-settings-checkbox");
    const showHiddenCreatorsInput = element("input", "tiktok-show-hidden-creators-input");
    showHiddenCreatorsInput.type = "checkbox";
    showHiddenCreatorsLabel.append(
      showHiddenCreatorsInput,
      element("span", "", "Show Hidden Creators"),
    );

    const showIgnoredPostsLabel = element("label", "tiktok-settings-checkbox");
    const showIgnoredPostsInput = element("input", "tiktok-show-ignored-posts-input");
    showIgnoredPostsInput.type = "checkbox";
    showIgnoredPostsLabel.append(
      showIgnoredPostsInput,
      element("span", "", "Show Ignored Videos/Photos"),
    );

    const saveButton = element("button", "tiktok-save-settings", "Save Settings");
    saveButton.type = "button";
    saveButton.addEventListener("click", function () { savePageSettings(panel); });
    settingsGrid.append(
      creatorUrlsLabel,
      recentDaysLabel,
      videosPerCreatorLabel,
      followingLabel,
      showHiddenCreatorsLabel,
      showIgnoredPostsLabel,
      saveButton,
    );
    settingsSection.appendChild(settingsGrid);

    const status = element("div", "tiktok-status");
    status.hidden = true;
    const creatorSection = element("section", "tiktok-creator-section");
    creatorSection.append(
      element("h3", "", "Creators — follow independently of Stash favorites"),
      element("div", "tiktok-creator-list"),
    );
    const grid = element("div", "tiktok-grid");
    panel.append(header, settingsSection, status, creatorSection, grid);
    return panel;
  }

  function TikTokDiscoverRoute() {
    const React = window.PluginApi.React;
    const hostRef = React.useRef(null);
    React.useEffect(function () {
      const page = createPage();
      hostRef.current.appendChild(page);
      refresh(page);
      return function () {
        page.remove();
      };
    }, []);
    return React.createElement("div", {
      className: "tiktok-route-host",
      ref: hostRef,
    });
  }

  function registerPage() {
    const Api = window.PluginApi;
    const React = Api && Api.React;
    const Nav = Api && Api.libraries && Api.libraries.Bootstrap && Api.libraries.Bootstrap.Nav;
    const NavLink = Api && Api.libraries && Api.libraries.ReactRouterDOM && Api.libraries.ReactRouterDOM.NavLink;
    if (!Api || !Api.register || typeof Api.register.route !== "function" ||
        !Api.patch || typeof Api.patch.before !== "function" || !React || !Nav || !NavLink) {
      console.error("[TikTok Discover] Stash navigation APIs are unavailable");
      return;
    }

    function TikTokNavItem() {
      return React.createElement(
        Nav.Link,
        { as: "div", eventKey: ROUTE_PATH, className: "col-4 col-sm-3 col-md-2 col-lg-auto" },
        React.createElement(
          NavLink,
          {
            exact: true,
            to: ROUTE_PATH,
            activeClassName: "active",
            className: "btn minimal p-4 p-xl-2 d-flex d-xl-inline-block flex-column justify-content-between align-items-center tiktok-nav-item",
          },
          React.createElement("span", { className: "tiktok-nav-glyph", "aria-hidden": true }, "TT"),
          React.createElement("span", null, "TikTok"),
        ),
      );
    }

    try {
      Api.register.route(ROUTE_PATH, TikTokDiscoverRoute);
      Api.patch.before("MainNavBar.MenuItems", function (props) {
        try {
          if (!props) return [props];
          const children = React.Children.toArray(props.children);
          if (children.some(function (child) { return child && child.type === TikTokNavItem; })) {
            return [props];
          }
          children.push(React.createElement(TikTokNavItem, { key: "tiktok-discover" }));
          return [Object.assign({}, props, { children: children })];
        } catch (error) {
          console.error("[TikTok Discover] Navigation patch failed", error);
          return [props];
        }
      });
    } catch (error) {
      console.error("[TikTok Discover] Could not register the Discover page", error);
    }
  }

  registerPage();
})();
