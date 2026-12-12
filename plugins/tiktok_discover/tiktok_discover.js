(function () {
  "use strict";

  const PLUGIN_ID = "tiktok_discover";
  const DOWNLOADER_ID = "stash-downloader";
  const PANEL_ID = "tiktok-discover-panel";
  const ROUTE_PATH = "/plugins/tiktok_discover";
  const DEFAULT_VIDEOS_PER_CREATOR = 50;
  const CREATOR_IMAGE_SIZE_MIN = 32;
  const CREATOR_IMAGE_SIZE_MAX = 128;
  const CREATOR_IMAGE_SIZE_STEP = 8;
  const DEFAULT_CREATOR_IMAGE_SIZE = 56;
  const DEFAULT_CREATOR_POSTS_SETTINGS = {
    postsPerCreator: 50,
    startDate: null,
    stopDate: null,
    viewAll: true,
    saveDatesPerPerformer: false,
    performerDateRanges: {},
    showDownloadedPosts: false,
    thumbnailSize: 240,
    showIgnoredPosts: false,
  };
  const CREATOR_GENDERS = [
    { value: "FEMALE", label: "Female" },
    { value: "MALE", label: "Male" },
    { value: "TRANSGENDER_FEMALE", label: "Transgender Female" },
    { value: "TRANSGENDER_MALE", label: "Transgender Male" },
    { value: "INTERSEX", label: "Intersex" },
    { value: "NON_BINARY", label: "Non-binary" },
    { value: "UNKNOWN", label: "Unknown / Unspecified" },
  ];
  const coverCache = new Map();
  let settingsPromise;
  let currentCreators = [];
  let currentFollowing = new Set();
  let currentHiddenCreators = new Set();
  let currentIgnoredPosts = new Set();
  let currentVideos = [];
  let currentFetchedCreators = new Set();
  let currentVideosLoaded = false;
  let currentDownloadedPosts = new Set();
  let downloadedLookupPromise;
  let downloadedLookupLoaded = false;
  let currentShowDownloadedPosts = false;
  let currentCreatorImageSize = DEFAULT_CREATOR_IMAGE_SIZE;
  let creatorPostsSettings = Object.assign({}, DEFAULT_CREATOR_POSTS_SETTINGS);
  let debugLoggingEnabled = false;
  let selectedCreatorPostUrl = "";
  let selectedCreatorPosts = [];
  let selectedCreatorPostsDownloaded = new Set();
  let selectedCreatorPostsDownloadedLoaded = false;
  let selectedCreatorPostsLoaded = false;
  let selectedCreatorPostsLoadInProgress = false;
  let selectedCreatorPostsRequestId = 0;
  let currentSettings = {};
  let currentDownloaderSettings = {};
  let creatorsLoaded = false;
  let creatorLoadPromise;
  let videoLoadInProgress = false;
  let followingWriteInProgress = false;
  let visibilityWriteInProgress = false;
  let pluginSettingsWriteInProgress = false;
  let performerPageId = "";
  let performerPageRequestId = 0;
  let performerPageLoadInProgress = false;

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
      "query{findPerformers(filter:{per_page:-1}){performers{id name urls image_path gender}}}",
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
            gender: performer.gender || "UNKNOWN",
          };
          byUrl[creator.url] = creator;
          creators.push(creator);
        });
      });

      manualCreators(settings.creatorUrls).forEach(function (creator) {
        if (byUrl[creator.url]) return;
        creator.handle = tiktokProfile(creator.url).handle;
        creator.image = "";
        creator.gender = "UNKNOWN";
        byUrl[creator.url] = creator;
        creators.push(creator);
      });
      return creators;
    });
  }

  function creatorsVisibleToSelector(settings) {
    return creatorsMatchingGender(settings).filter(function (creator) {
      return showHiddenCreators(settings) ||
        !currentHiddenCreators.has(creatorKey(creator.url));
    });
  }

  function populateCreatorPostsSelector(panel) {
    const select = panel.querySelector(".tiktok-individual-creator-select");
    if (!select) return;
    const visibleCreators = creatorsVisibleToSelector(currentSettings);
    const selectedUrl = selectedCreatorPostUrl;
    select.replaceChildren();
    const placeholder = element("option", "", "Select a creator");
    placeholder.value = "";
    select.appendChild(placeholder);
    visibleCreators.forEach(function (creator) {
      const option = element("option", "", creator.name + " (@" + creator.handle + ")");
      option.value = creatorKey(creator.url);
      select.appendChild(option);
    });
    if (visibleCreators.some(function (creator) {
      return creatorKey(creator.url) === selectedUrl;
    })) {
      select.value = selectedUrl;
    } else {
      select.value = "";
      if (selectedUrl) {
        selectedCreatorPostUrl = "";
        selectedCreatorPosts = [];
        selectedCreatorPostsDownloaded = new Set();
        selectedCreatorPostsLoaded = false;
        selectedCreatorPostsLoadInProgress = false;
        selectedCreatorPostsRequestId += 1;
      }
    }
  }

  function renderCreators(panel) {
    const list = panel.querySelector(".tiktok-creator-list");
    list.replaceChildren();
    populateCreatorPostsSelector(panel);
    if (!creatorsMatchingGender(currentSettings).length) {
      list.appendChild(element(
        "div",
        "tiktok-creator-empty",
        currentCreators.length
          ? "No creators match the selected genders."
          : "No TikTok creator URLs found.",
      ));
      return;
    }
    const creatorsToShow = creatorsVisibleToSelector(currentSettings);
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
      const title = group.id
        ? element("a", "tiktok-performer-name tiktok-performer-link", group.name)
        : element("strong", "tiktok-performer-name", group.name);
      if (group.id) {
        title.href = "/performers/" + encodeURIComponent(group.id);
        title.target = "_blank";
        title.rel = "noopener noreferrer";
        title.title = "Open performer in Stash";
      }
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
            updateVideoCacheState(false);
            renderCreators(panel);
            renderVideos(panel);
            showStatus("Follow list updated. Use Refresh in Videos to fetch changed creator feeds.", false);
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
        const postsButton = element("button", "tiktok-view-creator-posts", "Posts");
        postsButton.type = "button";
        postsButton.addEventListener("click", function () {
          openCreatorPosts(panel, creator);
        });
        creatorActions.append(followButton, hideButton, postsButton);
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

  function creatorGenderLabel(value) {
    const gender = CREATOR_GENDERS.find(function (item) {
      return item.value === value;
    });
    return gender ? gender.label : "Unknown / Unspecified";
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

  function writeDebugLog(message) {
    if (!debugLoggingEnabled) return Promise.resolve();
    return runPluginOperation(PLUGIN_ID, {
      mode: "debug_log",
      message: String(message || "").slice(0, 10000),
    }).then(function (result) {
      if (result.enabled !== true) {
        throw new Error("TikTok Discover debug logging is disabled");
      }
    });
  }

  function recordDebugFailure(message) {
    if (!debugLoggingEnabled) return;
    writeDebugLog(message).catch(function (error) {
      console.error("[TikTok Discover] Could not write the debug log", error);
      showStatus("Debug logging failed: " + (error.message || "unknown file error"), true);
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
      if (!Array.isArray(result.hiddenCreators) || !Array.isArray(result.ignoredPosts) ||
          typeof result.showDownloadedPosts !== "boolean" ||
          typeof result.debugLogging !== "boolean" ||
          !result.creatorPostsSettings ||
          !Number.isInteger(result.creatorPostsSettings.postsPerCreator) ||
          result.creatorPostsSettings.postsPerCreator < 1 ||
          !isNullableDate(result.creatorPostsSettings.startDate) ||
          !isNullableDate(result.creatorPostsSettings.stopDate) ||
          typeof result.creatorPostsSettings.viewAll !== "boolean" ||
          typeof result.creatorPostsSettings.saveDatesPerPerformer !== "boolean" ||
          !result.creatorPostsSettings.performerDateRanges ||
          typeof result.creatorPostsSettings.performerDateRanges !== "object" ||
          Array.isArray(result.creatorPostsSettings.performerDateRanges) ||
          typeof result.creatorPostsSettings.showDownloadedPosts !== "boolean" ||
          !Number.isInteger(result.creatorPostsSettings.thumbnailSize) ||
          result.creatorPostsSettings.thumbnailSize < 120 ||
          result.creatorPostsSettings.thumbnailSize > 480 ||
          typeof result.creatorPostsSettings.showIgnoredPosts !== "boolean") {
        throw new Error("TikTok hidden-item list has an invalid format");
      }
      return {
        hiddenCreators: new Set(result.hiddenCreators.map(creatorKey)),
        ignoredPosts: new Set(result.ignoredPosts.map(postKey)),
        showDownloadedPosts: result.showDownloadedPosts,
        debugLogging: result.debugLogging,
        creatorPostsSettings: result.creatorPostsSettings,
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

  function isNullableDate(value) {
    if (value === null) return true;
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(value + "T00:00:00");
    const parts = value.split("-").map(Number);
    return !Number.isNaN(parsed.getTime()) &&
      parsed.getFullYear() === parts[0] &&
      parsed.getMonth() + 1 === parts[1] &&
      parsed.getDate() === parts[2];
  }

  function creatorPostDateRange(creator) {
    if (creatorPostsSettings.saveDatesPerPerformer && creator) {
      const savedRange = creatorPostsSettings.performerDateRanges[creatorKey(creator.url)];
      if (savedRange) return savedRange;
    }
    return creatorPostsSettings;
  }

  function postIsWithinDateRange(video, dateRange) {
    if (dateRange.viewAll) return true;
    const hasStart = !!dateRange.startDate;
    const hasStop = !!dateRange.stopDate;
    if (!hasStart && !hasStop) return true;
    if (!video.timestamp) return true;
    const timestamp = video.timestamp * 1000;
    if (hasStart) {
      const start = new Date(dateRange.startDate + "T00:00:00").getTime();
      if (timestamp < start) return false;
    }
    if (hasStop) {
      const stopExclusive = new Date(dateRange.stopDate + "T00:00:00");
      stopExclusive.setDate(stopExclusive.getDate() + 1);
      if (timestamp >= stopExclusive.getTime()) return false;
    }
    return true;
  }

  function tiktokPostId(url) {
    try {
      const parsed = new URL(String(url || ""));
      const host = parsed.hostname.toLowerCase();
      if (host !== "tiktok.com" && !host.endsWith(".tiktok.com")) return "";
      const segments = parsed.pathname.split("/").filter(Boolean);
      for (let index = 0; index < segments.length - 1; index += 1) {
        if ((segments[index] === "video" || segments[index] === "photo") &&
            /^\d+$/.test(segments[index + 1])) {
          return segments[index + 1];
        }
      }
    } catch (error) {
      return "";
    }
    return "";
  }

  function stashDateTimestamp(value) {
    if (typeof value !== "string" || !value) return null;
    const date = /^\d{4}-\d{2}-\d{2}$/.test(value)
      ? new Date(value + "T12:00:00")
      : new Date(value);
    return Number.isNaN(date.getTime()) ? null : Math.floor(date.getTime() / 1000);
  }

  function fetchStashCreatorPosts(creator) {
    if (!creator.id) return Promise.resolve([]);
    return gql(
      "query($scene_filter:SceneFilterType,$image_filter:ImageFilterType,$filter:FindFilterType){" +
      "findScenes(scene_filter:$scene_filter,filter:$filter){" +
      "scenes{id title details urls date paths{screenshot}}}" +
      "findImages(image_filter:$image_filter,filter:$filter){" +
      "images{id title details urls date paths{thumbnail}}}}",
      {
        scene_filter: {
          performers: { value: [String(creator.id)], modifier: "INCLUDES" },
        },
        image_filter: {
          performers: { value: [String(creator.id)], modifier: "INCLUDES" },
        },
        filter: { per_page: -1 },
      },
    ).then(function (data) {
      function mapStashItems(items, mediaType, thumbnailPath) {
        const mapped = [];
        const seen = new Set();
        (items || []).forEach(function (item) {
          const urls = Array.isArray(item.urls) ? item.urls : [];
          const sourceUrl = urls.find(function (url) { return !!tiktokPostId(url); });
          const id = tiktokPostId(sourceUrl);
          if (!sourceUrl || !id || seen.has(id)) return;
          seen.add(id);
          const date = stashDateTimestamp(item.date);
          mapped.push({
            id: id,
            stashId: String(item.id),
            creator: creator.name,
            handle: creator.handle,
            profileUrl: creator.url,
            url: postKey(sourceUrl),
            mediaType: mediaType,
            title: item.title || item.details || ("TikTok " + mediaType),
            thumbnail: item.paths && item.paths[thumbnailPath]
              ? item.paths[thumbnailPath]
              : "",
            stashPath: stashRecordPath(mediaType === "photo" ? "image" : "scene", item.id),
            timestamp: date,
            viewCount: null,
            duration: null,
            stashOnly: true,
          });
        });
        return mapped;
      }
      return mapStashItems(
        (data.findScenes || {}).scenes,
        "video",
        "screenshot",
      ).concat(mapStashItems(
        (data.findImages || {}).images,
        "photo",
        "thumbnail",
      ));
    });
  }

  function mergeStashOnlyPosts(feedPosts, stashPosts) {
    const feedKeys = new Set(feedPosts.map(function (post) { return postKey(post.url); }));
    const feedIds = new Set(feedPosts.map(function (post) {
      return tiktokPostId(post.url) || String(post.id || "");
    }));
    const stashOnly = stashPosts.filter(function (post) {
      const key = postKey(post.url);
      const id = tiktokPostId(post.url) || String(post.id || "");
      return !feedKeys.has(key) && !feedIds.has(id);
    });
    return stashOnly;
  }

  function compareCreatorPostsByDateAndOfflineId(a, b) {
    const dateDifference = (b.timestamp || 0) - (a.timestamp || 0);
    if (dateDifference) return dateDifference;
    if (a.stashOnly && b.stashOnly && /^\d+$/.test(a.id) && /^\d+$/.test(b.id)) {
      const left = a.id.replace(/^0+/, "") || "0";
      const right = b.id.replace(/^0+/, "") || "0";
      if (left.length !== right.length) return right.length - left.length;
      if (left !== right) return left > right ? -1 : 1;
    }
    return 0;
  }

  function localDateString(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return year + "-" + month + "-" + day;
  }

  function videosPerCreatorLimit(settings) {
    const limit = Number(settings.videosPerCreator);
    return Number.isSafeInteger(limit) && limit > 0
      ? limit
      : DEFAULT_VIDEOS_PER_CREATOR;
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

  function normalizedCreatorImageSize(value) {
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue)) return DEFAULT_CREATOR_IMAGE_SIZE;
    const steppedValue = Math.round(numericValue / CREATOR_IMAGE_SIZE_STEP) *
      CREATOR_IMAGE_SIZE_STEP;
    return Math.max(
      CREATOR_IMAGE_SIZE_MIN,
      Math.min(CREATOR_IMAGE_SIZE_MAX, steppedValue),
    );
  }

  function applyCreatorImageSize(panel, size) {
    const list = panel.querySelector(".tiktok-creator-list");
    const output = panel.querySelector(".tiktok-creator-image-size-value");
    if (list) {
      list.style.setProperty("--tiktok-performer-image-size", size + "px");
    }
    if (output) output.textContent = size + " px";
  }

  function selectedCreatorGenders(settings) {
    const raw = settings.creatorGenders;
    const values = Array.isArray(raw)
      ? raw
      : String(raw || "ALL").split(",");
    const valid = new Set(values.map(function (value) {
      return String(value).trim().toUpperCase();
    }).filter(function (value) {
      return value === "ALL" || CREATOR_GENDERS.some(function (gender) {
        return gender.value === value;
      });
    }));
    return valid.size ? valid : new Set(["ALL"]);
  }

  function creatorsMatchingGender(settings) {
    const genders = selectedCreatorGenders(settings);
    return currentCreators.filter(function (creator) {
      return genders.has("ALL") || genders.has(creator.gender || "UNKNOWN");
    });
  }

  function creatorsEligibleForFeed(settings) {
    return creatorsMatchingGender(settings).filter(function (creator) {
      return (showHiddenCreators(settings) ||
        !currentHiddenCreators.has(creatorKey(creator.url))) &&
        (!isFollowingOnly(settings) ||
          currentFollowing.has(creatorKey(creator.url)));
    });
  }

  function updateVideoCacheState(forceReload) {
    if (forceReload) {
      currentVideosLoaded = false;
      return;
    }
    currentVideosLoaded = creatorsEligibleForFeed(currentSettings).every(function (creator) {
      return currentFetchedCreators.has(creatorKey(creator.url));
    });
  }

  function videoMatchesStashItem(video, item) {
    const id = String(video.id || "");
    const idIsNumeric = /^\d+$/.test(id);
    const idPattern = idIsNumeric
      ? new RegExp("(^|\\D)" + id + "(\\D|$)")
      : null;
    if (idPattern && [item.title, item.details].some(function (value) {
      return typeof value === "string" && idPattern.test(value);
    })) {
      return true;
    }
    const urls = Array.isArray(item.urls)
      ? item.urls
      : (item.url ? [item.url] : []);
    return urls.some(function (value) {
      if (typeof value !== "string") return false;
      try {
        const pathSegments = new URL(value).pathname.split("/").filter(Boolean);
        return (idIsNumeric && pathSegments.includes(id)) ||
          postKey(value) === postKey(video.url);
      } catch (error) {
        return false;
      }
    });
  }

  function stashRecordPath(type, id) {
    if (id === null || id === undefined || String(id).trim() === "") return "";
    return "/" + (type === "image" ? "images" : "scenes") + "/" +
      encodeURIComponent(String(id));
  }

  function combineUrlCriteriaWithOr(criteria) {
    let combined = null;
    for (let index = criteria.length - 1; index >= 0; index -= 1) {
      combined = combined
        ? Object.assign({}, criteria[index], { OR: combined })
        : criteria[index];
    }
    return combined;
  }

  function findDownloadedPostsForBatch(videos) {
    const criteria = [];
    videos.forEach(function (video) {
      const id = String(video.id || "");
      if (/^\d+$/.test(id)) {
        criteria.push({ url: { value: id, modifier: "INCLUDES" } });
      } else if (video.url) {
        criteria.push({ url: { value: video.url, modifier: "EQUALS" } });
      }
    });
    if (!criteria.length) return Promise.resolve([]);
    return gql(
      "query($scene_filter:SceneFilterType,$image_filter:ImageFilterType,$filter:FindFilterType){" +
      "findScenes(scene_filter:$scene_filter,filter:$filter){scenes{id urls title details}}" +
      "findImages(image_filter:$image_filter,filter:$filter){images{id urls}}}",
      {
        scene_filter: combineUrlCriteriaWithOr(criteria),
        image_filter: combineUrlCriteriaWithOr(criteria),
        filter: { per_page: -1 },
      },
    ).then(function (data) {
      const scenes = ((data.findScenes || {}).scenes || []).map(function (item) {
        return Object.assign({}, item, { stashPath: stashRecordPath("scene", item.id) });
      });
      const images = ((data.findImages || {}).images || []).map(function (item) {
        return Object.assign({}, item, { stashPath: stashRecordPath("image", item.id) });
      });
      return scenes.concat(images);
    });
  }

  function findDownloadedPostKeys(videos) {
    if (!videos.length) return Promise.resolve(new Set());
    videos.forEach(function (video) {
      if (!video.stashOnly) delete video.stashPath;
    });
    const batches = [];
    for (let index = 0; index < videos.length; index += 10) {
      batches.push(videos.slice(index, index + 10));
    }
    const downloaded = new Set();
    return runWithConcurrency(batches, 3, function (batch) {
      return findDownloadedPostsForBatch(batch).then(function (scenes) {
        batch.forEach(function (video) {
          const stashItem = scenes.find(function (item) {
            return videoMatchesStashItem(video, item);
          });
          if (stashItem) {
            downloaded.add(postKey(video.url));
            video.stashPath = stashItem.stashPath;
          }
        });
      });
    }).then(function () {
      return downloaded;
    });
  }

  function updateDownloadedPostLookup(videos) {
    if (downloadedLookupPromise) return downloadedLookupPromise;
    if (!videos.length) {
      currentDownloadedPosts = new Set();
      downloadedLookupLoaded = true;
      return Promise.resolve();
    }
    downloadedLookupPromise = findDownloadedPostKeys(videos).then(function (downloaded) {
      currentDownloadedPosts = downloaded;
      downloadedLookupLoaded = true;
    }).finally(function () {
      downloadedLookupPromise = null;
    });
    return downloadedLookupPromise;
  }

  function saveVisibilityLists(
    hiddenCreators,
    ignoredPosts,
    showDownloadedPosts,
    nextCreatorPostsSettings,
    nextDebugLogging,
  ) {
    return runPluginOperation(PLUGIN_ID, {
      mode: "write_visibility",
      hiddenCreators: Array.from(hiddenCreators),
      ignoredPosts: Array.from(ignoredPosts),
      showDownloadedPosts: showDownloadedPosts === undefined
        ? currentShowDownloadedPosts
        : showDownloadedPosts,
      debugLogging: nextDebugLogging === undefined
        ? debugLoggingEnabled
        : nextDebugLogging,
      creatorPostsSettings: nextCreatorPostsSettings || creatorPostsSettings,
    }).then(function (result) {
      if (!Array.isArray(result.hiddenCreators) || !Array.isArray(result.ignoredPosts) ||
          typeof result.showDownloadedPosts !== "boolean" ||
          typeof result.debugLogging !== "boolean" ||
          !result.creatorPostsSettings) {
        throw new Error("TikTok hidden-item list could not be saved");
      }
      currentHiddenCreators = new Set(result.hiddenCreators.map(creatorKey));
      currentIgnoredPosts = new Set(result.ignoredPosts.map(postKey));
      currentShowDownloadedPosts = result.showDownloadedPosts;
      debugLoggingEnabled = result.debugLogging;
      creatorPostsSettings = result.creatorPostsSettings;
    });
  }

  function performerIdFromPath() {
    const match = window.location.pathname.match(/^\/performers\/(\d+)/);
    return match ? match[1] : "";
  }

  function performerEditButton() {
    return Array.from(document.querySelectorAll("button")).find(function (button) {
      return /^edit$/i.test((button.textContent || "").trim());
    });
  }

  function creatorPostsPageHref(creator) {
    const destination = new URL(ROUTE_PATH, window.location.origin);
    destination.searchParams.set("view", "creator-posts");
    destination.searchParams.set("creatorUrl", creator.url);
    return destination.href;
  }

  function renderPerformerPageActions(performer, profiles, anchor) {
    if (!anchor.isConnected) {
      const currentEditButton = performerEditButton();
      if (!currentEditButton || !currentEditButton.parentElement) return;
      anchor = currentEditButton.parentElement;
    }
    document.querySelectorAll(".tiktok-performer-discover-actions").forEach(function (item) {
      item.remove();
    });
    const group = element("div", "tiktok-performer-discover-actions");
    group.dataset.performerId = performer.id;
    if (!profiles.length) {
      group.appendChild(element(
        "span",
        "tiktok-performer-discover-note",
        "TikTok Discover: add a TikTok profile URL to use follow and hide controls.",
      ));
    }

    profiles.forEach(function (creator) {
      const actions = element("div", "tiktok-performer-discover-profile");
      actions.appendChild(element("span", "tiktok-performer-action-handle", "@" + creator.handle));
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
      followButton.setAttribute(
        "aria-label",
        (currentFollowing.has(creatorKey(creator.url)) ? "Unfollow " : "Follow ") +
        creator.name + " on TikTok",
      );
      followButton.addEventListener("click", function () {
        if (followingWriteInProgress) return;
        followingWriteInProgress = true;
        let saved = false;
        const nextFollowing = new Set(currentFollowing);
        const key = creatorKey(creator.url);
        if (nextFollowing.has(key)) nextFollowing.delete(key);
        else nextFollowing.add(key);
        group.querySelectorAll("button").forEach(function (button) {
          button.disabled = true;
        });
        runPluginOperation(PLUGIN_ID, {
          mode: "write_following",
          following: Array.from(nextFollowing),
        }).then(function (result) {
          if (!Array.isArray(result.following)) {
            throw new Error("TikTok follow list could not be saved");
          }
          currentFollowing = new Set(result.following.map(creatorKey));
          saved = true;
          const panel = document.getElementById(PANEL_ID);
          if (panel) renderCreators(panel);
        }).catch(function (error) {
          group.querySelectorAll("button").forEach(function (button) {
            button.disabled = false;
          });
          console.error("[TikTok Discover] Could not update performer follow state", error);
          showPerformerPageActionError(group, error);
        }).finally(function () {
          followingWriteInProgress = false;
          if (saved) renderPerformerPageActions(performer, profiles, anchor);
        });
      });

      const hidden = currentHiddenCreators.has(creatorKey(creator.url));
      const hideButton = element(
        "button",
        "tiktok-hide-button",
        hidden ? "Restore" : "Hide",
      );
      hideButton.type = "button";
      hideButton.disabled = visibilityWriteInProgress;
      hideButton.setAttribute(
        "aria-label",
        (hidden ? "Restore " : "Hide ") + creator.name + " in TikTok Discover",
      );
      hideButton.addEventListener("click", function () {
        if (visibilityWriteInProgress) return;
        visibilityWriteInProgress = true;
        let saved = false;
        const nextHidden = new Set(currentHiddenCreators);
        const key = creatorKey(creator.url);
        if (nextHidden.has(key)) nextHidden.delete(key);
        else nextHidden.add(key);
        group.querySelectorAll("button").forEach(function (button) {
          button.disabled = true;
        });
        saveVisibilityLists(nextHidden, currentIgnoredPosts).then(function () {
          saved = true;
          const panel = document.getElementById(PANEL_ID);
          if (panel) {
            renderCreators(panel);
            renderVideos(panel);
            renderCreatorPosts(panel);
          }
        }).catch(function (error) {
          group.querySelectorAll("button").forEach(function (button) {
            button.disabled = false;
          });
          console.error("[TikTok Discover] Could not update performer hidden state", error);
          showPerformerPageActionError(group, error);
        }).finally(function () {
          visibilityWriteInProgress = false;
          if (saved) renderPerformerPageActions(performer, profiles, anchor);
        });
      });
      const postsLink = element("a", "tiktok-view-creator-posts", "Posts");
      postsLink.href = creatorPostsPageHref(creator);
      postsLink.target = "_blank";
      postsLink.rel = "noopener noreferrer";
      postsLink.setAttribute(
        "aria-label",
        "Open Creator Posts for " + creator.name + " in a new tab",
      );
      postsLink.title = "Open this creator's posts in TikTok Discover";
      actions.append(followButton, hideButton, postsLink);
      group.appendChild(actions);
    });
    anchor.insertAdjacentElement("afterend", group);
  }

  function showPerformerPageActionError(group, error) {
    let message = group.querySelector(".tiktok-performer-action-error");
    if (!message) {
      message = element("span", "tiktok-performer-action-error");
      group.appendChild(message);
    }
    message.textContent = error.message || "Could not update TikTok Discover settings.";
  }

  function syncPerformerPageActions() {
    const id = performerIdFromPath();
    if (id !== performerPageId) {
      performerPageId = id;
      performerPageRequestId += 1;
      performerPageLoadInProgress = false;
      document.querySelectorAll(".tiktok-performer-discover-actions").forEach(function (item) {
        item.remove();
      });
    }
    if (!id || performerPageLoadInProgress ||
        document.querySelector('.tiktok-performer-discover-actions[data-performer-id="' + id + '"]')) {
      return;
    }
    const editButton = performerEditButton();
    if (!editButton || !editButton.parentElement) return;
    const anchor = editButton.parentElement;
    performerPageLoadInProgress = true;
    const requestId = performerPageRequestId;
    gql(
      "query($id:ID!){findPerformer(id:$id){id name urls}}",
      { id: id },
    ).then(function (data) {
      const performer = data.findPerformer;
      if (!performer || requestId !== performerPageRequestId) return;
      const profiles = (performer.urls || []).map(function (url) {
        const profile = tiktokProfile(url);
        return profile
          ? {
            id: performer.id,
            name: performer.name || ("@" + profile.handle),
            handle: profile.handle,
            url: profile.url,
          }
          : null;
      }).filter(Boolean);
      return Promise.all([readFollowing(), readVisibility()]).then(function (results) {
        if (requestId !== performerPageRequestId) return;
        currentFollowing = results[0];
        currentHiddenCreators = results[1].hiddenCreators;
        currentIgnoredPosts = results[1].ignoredPosts;
        currentShowDownloadedPosts = results[1].showDownloadedPosts;
        debugLoggingEnabled = results[1].debugLogging;
        creatorPostsSettings = results[1].creatorPostsSettings;
        renderPerformerPageActions(performer, profiles, anchor);
      });
    }).catch(function (error) {
      if (requestId !== performerPageRequestId) return;
      console.error("[TikTok Discover] Could not load performer actions", error);
      const retryGroup = element("div", "tiktok-performer-discover-actions");
      retryGroup.dataset.performerId = id;
      const retry = element("button", "tiktok-hide-button", "Retry TikTok Discover controls");
      retry.type = "button";
      retry.addEventListener("click", function () {
        retryGroup.remove();
        syncPerformerPageActions();
      });
      retryGroup.append(retry, element(
        "span",
        "tiktok-performer-action-error",
        error.message || "Could not load TikTok Discover controls.",
      ));
      anchor.insertAdjacentElement("afterend", retryGroup);
    }).finally(function () {
      if (requestId === performerPageRequestId) performerPageLoadInProgress = false;
    });
  }

  function installPerformerPageActions() {
    const observer = new MutationObserver(syncPerformerPageActions);
    observer.observe(document.documentElement, { childList: true, subtree: true });
    window.addEventListener("popstate", syncPerformerPageActions);
    syncPerformerPageActions();
  }

  function toggleCreatorHidden(panel, creator) {
    if (visibilityWriteInProgress) return;
    visibilityWriteInProgress = true;
    const hiddenCreators = new Set(currentHiddenCreators);
    const key = creatorKey(creator.url);
    if (hiddenCreators.has(key)) hiddenCreators.delete(key);
    else hiddenCreators.add(key);

    saveVisibilityLists(hiddenCreators, currentIgnoredPosts).then(function () {
      updateVideoCacheState(false);
      renderCreators(panel);
      renderVideos(panel);
      renderCreatorPosts(panel);
      showStatus("Creator visibility updated. Use Refresh in Videos to fetch changed creator feeds.", false);
    }).catch(function (error) {
      showStatus(error.message || "Could not update hidden TikTok creators", true);
    }).finally(function () {
      visibilityWriteInProgress = false;
      renderCreators(panel);
      renderCreatorPosts(panel);
    });
  }

  function togglePostIgnored(panel, video, onUpdated) {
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
      renderVideos(panel);
      if (onUpdated) onUpdated();
    });
  }

  function visibleCreatorPosts() {
    if (!selectedCreatorPostsLoaded || !selectedCreatorPostsDownloadedLoaded ||
        selectedCreatorPostsLoadInProgress) {
      return [];
    }
    const creator = currentCreators.find(function (item) {
      return creatorKey(item.url) === selectedCreatorPostUrl;
    });
    if (!creator) return [];
    const dateRange = creatorPostDateRange(creator);
    return selectedCreatorPosts.filter(function (video) {
      return postIsWithinDateRange(video, dateRange) &&
        (creatorPostsSettings.showIgnoredPosts ||
          !currentIgnoredPosts.has(postKey(video.url))) &&
        (creatorPostsSettings.showDownloadedPosts ||
          video.stashOnly ||
          !selectedCreatorPostsDownloaded.has(postKey(video.url)));
    }).sort(compareCreatorPostsByDateAndOfflineId);
  }

  function ignoreAllShownCreatorPosts(panel) {
    if (visibilityWriteInProgress) return;
    const visible = visibleCreatorPosts();
    const nextIgnoredPosts = new Set(currentIgnoredPosts);
    visible.forEach(function (post) {
      nextIgnoredPosts.add(postKey(post.url));
    });
    const addedCount = nextIgnoredPosts.size - currentIgnoredPosts.size;
    if (!addedCount) {
      showStatus("All currently shown Creator Posts are already ignored.", false);
      return;
    }

    visibilityWriteInProgress = true;
    renderCreatorPosts(panel);
    saveVisibilityLists(currentHiddenCreators, nextIgnoredPosts).then(function () {
      showStatus(
        "Ignored " + addedCount + " currently shown Creator Posts.",
        false,
      );
    }).catch(function (error) {
      showStatus(error.message || "Could not ignore the currently shown posts", true);
    }).finally(function () {
      visibilityWriteInProgress = false;
      renderCreators(panel);
      renderVideos(panel);
      renderCreatorPosts(panel);
    });
  }

  function toggleShowDownloadedPosts(panel, checkbox) {
    if (!creatorsLoaded || visibilityWriteInProgress || videoLoadInProgress) return;
    visibilityWriteInProgress = true;
    checkbox.disabled = true;
    const showDownloadedPosts = checkbox.checked;
    saveVisibilityLists(currentHiddenCreators, currentIgnoredPosts, showDownloadedPosts)
      .then(function () {
        return updateDownloadedPostLookup(currentVideos).catch(function (error) {
          currentDownloadedPosts = new Set();
          downloadedLookupLoaded = true;
          const warning = showDownloadedPosts
            ? "Downloaded badges may be missing."
            : "Downloaded posts may still appear.";
          showStatus(
            "Preference saved, but Stash duplicate detection failed; " +
            warning + " " + (error.message || ""),
            true,
          );
        });
      }).then(function () {
        renderVideos(panel);
      }).catch(function (error) {
        checkbox.checked = currentShowDownloadedPosts;
        showStatus(error.message || "Could not save the downloaded-post setting", true);
      }).finally(function () {
        visibilityWriteInProgress = false;
        checkbox.disabled = false;
      });
  }

  function toggleShowIgnoredPosts(panel, checkbox) {
    if (!creatorsLoaded || videoLoadInProgress || pluginSettingsWriteInProgress) return;
    pluginSettingsWriteInProgress = true;
    checkbox.disabled = true;
    const showIgnored = checkbox.checked;
    const previousValue = showIgnoredPosts(currentSettings);
    updatePluginSettings({ showIgnoredPosts: showIgnored }).then(function () {
      currentSettings = Object.assign({}, currentSettings, { showIgnoredPosts: showIgnored });
      renderVideos(panel);
      showStatus("Ignored post visibility preference saved.", false);
    }).catch(function (error) {
      checkbox.checked = previousValue;
      showStatus(error.message || "Could not save ignored-post visibility", true);
    }).finally(function () {
      pluginSettingsWriteInProgress = false;
      renderVideos(panel);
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
    page.querySelector(".tiktok-videos-per-creator-input").value =
      videosPerCreatorLimit(settings);
    page.querySelector(".tiktok-following-only-input").checked = isFollowingOnly(settings);
    page.querySelector(".tiktok-show-hidden-creators-input").checked = showHiddenCreators(settings);
    page.querySelector(".tiktok-show-ignored-posts-input").checked = showIgnoredPosts(settings);
    currentCreatorImageSize = normalizedCreatorImageSize(settings.creatorImageSize);
    const imageSizeInput = page.querySelector(".tiktok-creator-image-size-input");
    imageSizeInput.value = String(currentCreatorImageSize);
    applyCreatorImageSize(page, currentCreatorImageSize);
    const genders = selectedCreatorGenders(settings);
    page.querySelectorAll(".tiktok-gender-input").forEach(function (input) {
      input.checked = input.value === "ALL"
        ? genders.has("ALL")
        : !genders.has("ALL") && genders.has(input.value);
    });
  }

  function savePageSettings(page) {
    if (pluginSettingsWriteInProgress) return;
    const saveButton = page.querySelector(".tiktok-save-settings");
    const creatorUrls = page.querySelector(".tiktok-creator-urls-input").value;
    const videosPerCreatorValue = page.querySelector(".tiktok-videos-per-creator-input").value.trim();
    const videosPerCreator = Number(videosPerCreatorValue);
    const showFollowingOnly = page.querySelector(".tiktok-following-only-input").checked;
    const showHiddenCreatorsValue = page.querySelector(".tiktok-show-hidden-creators-input").checked;

    try {
      validateCreatorUrls(creatorUrls);
      if (!videosPerCreatorValue || !Number.isSafeInteger(videosPerCreator) || videosPerCreator < 1) {
        throw new Error("Videos Per Creator must be a positive whole number");
      }
    } catch (error) {
      showStatus(error.message, true);
      return;
    }

    saveButton.disabled = true;
    saveButton.textContent = "Saving…";
    pluginSettingsWriteInProgress = true;
    page.querySelector(".tiktok-show-ignored-posts-input").disabled = true;
    const settings = {
      creatorUrls: creatorUrls,
      videosPerCreator: videosPerCreator,
      showFollowingOnly: showFollowingOnly,
      showHiddenCreators: showHiddenCreatorsValue,
    };
    const creatorUrlsChanged = (currentSettings.creatorUrls || "") !== creatorUrls;
    const videosPerCreatorChanged =
      Number(currentSettings.videosPerCreator) !== videosPerCreator;
    updatePluginSettings(settings).then(function () {
      currentSettings = Object.assign({}, currentSettings, settings);
      populateSettings(page, currentSettings);
      const creatorsPromise = creatorUrlsChanged
        ? getCreators(currentSettings).then(function (creators) {
          currentCreators = creators;
          creatorsLoaded = true;
        })
        : Promise.resolve();
      return creatorsPromise.then(function () {
        updateVideoCacheState(videosPerCreatorChanged);
        renderCreators(page);
        renderVideos(page);
        renderCreatorPosts(page);
        showStatus(
          "Settings saved. Creator changes will load when you open Videos; use Refresh Videos to update feeds.",
          false,
        );
      });
    }).then(function () {
      saveButton.textContent = "Saved";
    }).catch(function (error) {
      showStatus(error.message || "Could not save TikTok Discover settings", true);
      saveButton.textContent = "Save Settings";
    }).finally(function () {
      pluginSettingsWriteInProgress = false;
      saveButton.disabled = false;
      renderVideos(page);
    });
  }

  function saveCreatorGenders(panel, choices, saveButton) {
    const values = Array.from(choices.querySelectorAll(".tiktok-gender-input:checked"))
      .map(function (input) { return input.value; });
    const setting = values.includes("ALL") || !values.length
      ? "ALL"
      : values.sort().join(",");
    saveButton.disabled = true;
    saveButton.textContent = "Saving…";
    updatePluginSettings({ creatorGenders: setting }).then(function () {
      currentSettings = Object.assign({}, currentSettings, { creatorGenders: setting });
      populateSettings(panel, currentSettings);
      updateVideoCacheState(false);
      renderCreators(panel);
      renderVideos(panel);
      renderCreatorPosts(panel);
      showStatus(
        "Gender filter saved. Open Videos to load any newly selected creators.",
        false,
      );
      saveButton.textContent = "Saved";
    }).catch(function (error) {
      showStatus(error.message || "Could not save the creator gender filter", true);
      saveButton.textContent = "Save Gender Filter";
    }).finally(function () {
      saveButton.disabled = false;
    });
  }

  function saveCreatorImageSize(panel, input) {
    const size = normalizedCreatorImageSize(input.value);
    input.disabled = true;
    input.value = String(size);
    applyCreatorImageSize(panel, size);
    updatePluginSettings({ creatorImageSize: size }).then(function () {
      currentSettings = Object.assign({}, currentSettings, { creatorImageSize: size });
      currentCreatorImageSize = size;
      showStatus("Performer image size saved.", false);
    }).catch(function (error) {
      input.value = String(currentCreatorImageSize);
      applyCreatorImageSize(panel, currentCreatorImageSize);
      showStatus(error.message || "Could not save performer image size", true);
    }).finally(function () {
      input.disabled = false;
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

  function formatPostCounts(posts) {
    const photos = posts.filter(function (post) { return post.mediaType === "photo"; }).length;
    const videos = posts.length - photos;
    return videos + (videos === 1 ? " video" : " videos") + " and " +
      photos + (photos === 1 ? " photo" : " photos");
  }

  function loadingIndicator(message, completed, total) {
    const container = element("div", "tiktok-loading-state");
    container.setAttribute("role", "status");
    container.setAttribute("aria-live", "polite");
    container.appendChild(element("div", "tiktok-loading-message", message));
    const progress = element("progress", "tiktok-loading-progress");
    progress.setAttribute("aria-label", "TikTok feed loading progress");
    if (Number.isFinite(total) && total > 0) {
      progress.max = total;
      progress.value = Math.max(0, Math.min(completed || 0, total));
    } else {
      progress.removeAttribute("value");
    }
    container.appendChild(progress);
    return container;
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

  function makeCard(panel, video, downloaderSettings, displayOptions) {
    const options = displayOptions || {};
    const card = element("article", "tiktok-card");
    const ignored = currentIgnoredPosts.has(postKey(video.url));
    const downloadedPosts = options.downloadedPosts || currentDownloadedPosts;
    const alreadyDownloaded = downloadedPosts.has(postKey(video.url));
    card.classList.toggle("tiktok-card-ignored", ignored);
    card.classList.toggle("tiktok-card-downloaded", alreadyDownloaded);
    const mediaLabel = video.mediaType === "photo" ? "Photo" : "Video";
    const showIgnoredBanner = Object.prototype.hasOwnProperty.call(options, "showIgnoredBanner")
      ? options.showIgnoredBanner
      : showIgnoredPosts(currentSettings);
    const thumbnailLink = element("a", "tiktok-thumbnail-link");
    thumbnailLink.href = video.stashPath || video.url;
    if (video.stashPath) {
      thumbnailLink.target = "_blank";
      thumbnailLink.rel = "noopener noreferrer";
      thumbnailLink.setAttribute(
        "aria-label",
        "Open Stash " + (video.mediaType === "photo" ? "image" : "scene"),
      );
      thumbnailLink.title = "Open in Stash";
    } else {
      thumbnailLink.target = "_blank";
      thumbnailLink.rel = "noopener noreferrer";
      thumbnailLink.setAttribute("aria-label", "Open TikTok " + mediaLabel.toLowerCase());
    }
    const downloadedBanner = alreadyDownloaded
      ? element(
        "span",
        "tiktok-post-banner " +
          (video.stashOnly
            ? "tiktok-post-banner-removed"
            : "tiktok-post-banner-downloaded"),
        "Downloaded",
      )
      : null;
    if (downloadedBanner) {
      downloadedBanner.setAttribute("aria-label", "Already downloaded to Stash");
    }
    const ignoredBanner = ignored && showIgnoredBanner
      ? element("span", "tiktok-post-banner tiktok-post-banner-ignored", "Ignored")
      : null;
    if (ignoredBanner) ignoredBanner.setAttribute("aria-label", "Ignored post");
    if (downloadedBanner && ignoredBanner) {
      thumbnailLink.classList.add("tiktok-multiple-banners");
    }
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
          const fallbackElements = [
            element("div", "tiktok-no-thumbnail", "TikTok"),
            element("span", "tiktok-media-type", mediaLabel),
          ];
          if (downloadedBanner) fallbackElements.push(downloadedBanner);
          if (ignoredBanner) fallbackElements.push(ignoredBanner);
          thumbnailLink.replaceChildren.apply(thumbnailLink, fallbackElements);
        });
      };
      image.src = video.thumbnail;
      thumbnailLink.appendChild(image);
    } else {
      thumbnailLink.appendChild(element("div", "tiktok-no-thumbnail", "TikTok"));
    }
    thumbnailLink.appendChild(element("span", "tiktok-media-type", mediaLabel));
    if (downloadedBanner) thumbnailLink.appendChild(downloadedBanner);
    if (ignoredBanner) thumbnailLink.appendChild(ignoredBanner);

    const body = element("div", "tiktok-card-body");
    const creator = element("a", "tiktok-creator", video.creator || ("@" + video.handle));
    creator.href = video.profileUrl || ("https://www.tiktok.com/@" + encodeURIComponent(video.handle));
    creator.target = "_blank";
    creator.rel = "noopener noreferrer";
    const title = element("p", "tiktok-title", video.title || ("TikTok " + mediaLabel.toLowerCase()));
    const details = [formatDate(video.timestamp), formatViews(video.viewCount)].filter(Boolean).join(" · ");
    const metadata = element("div", "tiktok-metadata", details);
    if (ignored) metadata.appendChild(element("span", "tiktok-ignored-label", "Ignored"));
    if (video.stashOnly) {
      metadata.appendChild(element(
        "span",
        "tiktok-stash-only-label",
        "In Stash; not returned by TikTok",
      ));
    }
    const actions = element("div", "tiktok-actions");
    const openLink = element("a", "tiktok-open-link", "Open TikTok Page");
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
      if (options.onIgnore) options.onIgnore();
      else togglePostIgnored(panel, video);
    });

    actions.append(openLink, downloadButton, ignoreButton);
    body.append(creator, title, metadata, actions);
    card.append(thumbnailLink, body);
    return card;
  }

  function renderVideos(panel) {
    const grid = panel.querySelector(".tiktok-videos-grid");
    grid.replaceChildren();
    const showIgnoredInput = panel.querySelector(".tiktok-show-ignored-posts-input");
    if (showIgnoredInput) {
      showIgnoredInput.checked = showIgnoredPosts(currentSettings);
      showIgnoredInput.disabled =
        !creatorsLoaded || pluginSettingsWriteInProgress || videoLoadInProgress;
    }
    const showDownloadedInput = panel.querySelector(".tiktok-show-downloaded-input");
    if (showDownloadedInput) {
      showDownloadedInput.checked = currentShowDownloadedPosts;
      showDownloadedInput.disabled =
        !creatorsLoaded || visibilityWriteInProgress || videoLoadInProgress;
    }
    const refreshButton = panel.querySelector(".tiktok-refresh-videos");
    if (refreshButton) {
      refreshButton.disabled = !creatorsLoaded || visibilityWriteInProgress || videoLoadInProgress;
    }
    if (!creatorsLoaded) {
      grid.appendChild(loadingIndicator("Loading creators from Stash…"));
      return;
    }
    if (!currentVideosLoaded && !currentVideos.length) {
      if (videoLoadInProgress) {
        const creators = creatorsEligibleForFeed(currentSettings);
        const limit = videosPerCreatorLimit(currentSettings);
        grid.appendChild(loadingIndicator(
          "Preparing feeds for " + creators.length + " creators; up to " +
          creators.length * limit + " posts. 0 videos and 0 photos received so far.",
          0,
          creators.length,
        ));
      } else {
        grid.appendChild(element("div", "tiktok-empty", "Open Videos to load recent posts."));
      }
      return;
    }
    const selectedCreators = creatorsEligibleForFeed(currentSettings);
    if (!selectedCreators.length) {
      grid.appendChild(element("div", "tiktok-empty", "No creators match the current gender, follow, and visibility filters."));
      return;
    }
    const selectedCreatorKeys = new Set(selectedCreators.map(function (creator) {
      return creatorKey(creator.url);
    }));
    const missingCreators = selectedCreators.filter(function (creator) {
      return !currentFetchedCreators.has(creatorKey(creator.url));
    });
    if (missingCreators.length) {
      grid.appendChild(element(
        "div",
        "tiktok-empty tiktok-refresh-notice",
        "Some selected creators are not loaded. Click Refresh Videos to fetch their posts.",
      ));
    }
    if (currentVideos.length && !downloadedLookupLoaded) {
      grid.replaceChildren(element("div", "tiktok-empty", "Checking Stash for previously downloaded posts…"));
      return;
    }
    const videos = currentVideos.filter(function (video) {
      return selectedCreatorKeys.has(creatorKey(video.profileUrl));
    });
    const dateRange = {
      startDate: panel.querySelector(".tiktok-discover-start-date").value || null,
      stopDate: panel.querySelector(".tiktok-discover-stop-date").value || null,
      viewAll: panel.querySelector(".tiktok-discover-view-all").checked,
    };
    if (dateRange.startDate && dateRange.stopDate &&
        dateRange.startDate > dateRange.stopDate) {
      grid.replaceChildren(element(
        "div",
        "tiktok-empty",
        "Videos Start Date must not be after Videos Stop Date.",
      ));
      return;
    }
    const recent = videos.filter(function (video) {
      return postIsWithinDateRange(video, dateRange);
    });
    const visible = recent.filter(function (video) {
      return (showIgnoredPosts(currentSettings) ||
        !currentIgnoredPosts.has(postKey(video.url))) &&
        (currentShowDownloadedPosts ||
          !currentDownloadedPosts.has(postKey(video.url)));
    });
    if (!visible.length) {
      const message = !currentVideos.length
        ? "No posts are loaded yet. Click Refresh Videos to fetch the selected creators."
        : "No posts match the current filters. Check ignored/downloaded visibility settings or Refresh Videos.";
      grid.appendChild(element("div", "tiktok-empty", message));
      return;
    }
    visible.sort(function (a, b) { return (b.timestamp || 0) - (a.timestamp || 0); });
    visible.forEach(function (video) {
      grid.appendChild(makeCard(panel, video, currentDownloaderSettings));
    });
  }

  function populateCreatorPostsSettings(panel) {
    const settings = creatorPostsSettings;
    const selectedCreator = currentCreators.find(function (creator) {
      return creatorKey(creator.url) === selectedCreatorPostUrl;
    });
    const dateRange = creatorPostDateRange(selectedCreator);
    panel.querySelector(".tiktok-individual-post-limit").value = settings.postsPerCreator;
    panel.querySelector(".tiktok-individual-start-date").value =
      dateRange.viewAll ? "" : (dateRange.startDate || "");
    panel.querySelector(".tiktok-individual-stop-date").value =
      dateRange.viewAll ? "" : (dateRange.stopDate || "");
    panel.querySelector(".tiktok-individual-view-all").checked = dateRange.viewAll;
    panel.querySelector(".tiktok-individual-start-date").disabled = dateRange.viewAll;
    panel.querySelector(".tiktok-individual-stop-date").disabled = dateRange.viewAll;
    panel.querySelector(".tiktok-individual-save-dates-per-performer").checked =
      settings.saveDatesPerPerformer;
    panel.querySelector(".tiktok-individual-show-downloaded").checked =
      settings.showDownloadedPosts;
    panel.querySelector(".tiktok-individual-thumbnail-size").value = settings.thumbnailSize;
    panel.querySelector(".tiktok-individual-thumbnail-size-value").textContent =
      settings.thumbnailSize + " px";
    panel.querySelector(".tiktok-individual-show-ignored").checked =
      settings.showIgnoredPosts;
    panel.querySelector(".tiktok-debug-logging").checked = debugLoggingEnabled;
    panel.querySelector(".tiktok-save-individual-settings").disabled =
      !creatorsLoaded || visibilityWriteInProgress;
  }

  function renderCreatorPosts(panel) {
    const grid = panel.querySelector(".tiktok-creator-post-grid");
    const select = panel.querySelector(".tiktok-individual-creator-select");
    const creatorHeader = panel.querySelector(".tiktok-individual-creator-profile");
    const refreshButton = panel.querySelector(".tiktok-individual-refresh");
    const ignoreAllButton = panel.querySelector(".tiktok-ignore-all-shown");
    const saveButton = panel.querySelector(".tiktok-save-individual-settings");
    grid.replaceChildren();
    creatorHeader.replaceChildren();
    creatorHeader.hidden = true;
    refreshButton.disabled =
      !creatorsLoaded || visibilityWriteInProgress || selectedCreatorPostsLoadInProgress;
    const visible = visibleCreatorPosts();
    ignoreAllButton.disabled = visibilityWriteInProgress || !visible.some(function (post) {
      return !currentIgnoredPosts.has(postKey(post.url));
    });
    saveButton.disabled = !creatorsLoaded || visibilityWriteInProgress;
    grid.style.setProperty(
      "--tiktok-creator-post-size",
      creatorPostsSettings.thumbnailSize + "px",
    );
    if (!selectedCreatorPostUrl) {
      grid.appendChild(element("div", "tiktok-empty", "Select a creator to view their recent posts."));
      return;
    }
    const creator = currentCreators.find(function (item) {
      return creatorKey(item.url) === selectedCreatorPostUrl;
    });
    if (!creator) {
      grid.appendChild(element("div", "tiktok-empty", "The selected creator is no longer available."));
      return;
    }
    select.value = selectedCreatorPostUrl;
    populateCreatorPostsSettings(panel);
    creatorHeader.hidden = false;
    const avatar = creator.id && creator.image
      ? element("img", "tiktok-individual-creator-image")
      : makePerformerAvatarFallback(creator.name);
    if (avatar.tagName === "IMG") {
      avatar.src = "/performer/" + encodeURIComponent(creator.id) + "/image";
      avatar.alt = "";
      avatar.loading = "lazy";
      avatar.onerror = function () {
        const fallback = makePerformerAvatarFallback(creator.name);
        fallback.classList.add("tiktok-individual-creator-image-fallback");
        avatar.replaceWith(fallback);
      };
    } else {
      avatar.classList.add("tiktok-individual-creator-image-fallback");
    }
    const profileDetails = element("div", "tiktok-individual-creator-details");
    const creatorName = creator.id
      ? element("a", "tiktok-individual-creator-name tiktok-individual-creator-profile-link", creator.name)
      : element("h3", "tiktok-individual-creator-name", creator.name);
    if (creator.id) {
      creatorName.href = "/performers/" + encodeURIComponent(creator.id);
      creatorName.target = "_blank";
      creatorName.rel = "noopener noreferrer";
      creatorName.title = "Open performer in Stash";
    }
    profileDetails.append(
      creatorName,
      element("div", "tiktok-individual-creator-gender", "Gender: " + creatorGenderLabel(creator.gender)),
    );
    creatorHeader.append(avatar, profileDetails);
    if (selectedCreatorPostsLoadInProgress) {
      const feedLoaded = selectedCreatorPostsLoaded;
      const message = feedLoaded
        ? "Loaded 1 creator feed: " + formatPostCounts(selectedCreatorPosts) +
          ". Checking Stash for downloaded posts…"
        : "Loading 1 creator feed for @" + creator.handle + "; up to " +
          creatorPostsSettings.postsPerCreator + " posts. 0 videos and 0 photos received so far.";
      grid.appendChild(loadingIndicator(message, feedLoaded ? 1 : 0, 1));
      return;
    }
    if (!selectedCreatorPostsLoaded) {
      grid.appendChild(element("div", "tiktok-empty", "Select Posts on a creator to load their feed."));
      return;
    }
    if (selectedCreatorPosts.length &&
        !selectedCreatorPostsDownloadedLoaded) {
      grid.appendChild(element("div", "tiktok-empty", "Checking Stash for downloaded posts…"));
      return;
    }
    if (!visible.length) {
      grid.appendChild(element(
        "div",
        "tiktok-empty",
        "No posts match this creator's local display settings.",
      ));
      return;
    }
    visible.sort(compareCreatorPostsByDateAndOfflineId);
    visible.forEach(function (video) {
      grid.appendChild(makeCard(panel, video, currentDownloaderSettings, {
        downloadedPosts: selectedCreatorPostsDownloaded,
        showIgnoredBanner: creatorPostsSettings.showIgnoredPosts,
        onIgnore: function () {
          togglePostIgnored(panel, video, function () {
            renderCreatorPosts(panel);
          });
        },
      }));
    });
  }

  function loadCreatorPosts(panel, creator, force) {
    const creatorUrl = creatorKey(creator.url);
    if (!force && creatorUrl === selectedCreatorPostUrl &&
        (selectedCreatorPostsLoaded || selectedCreatorPostsLoadInProgress)) {
      renderCreatorPosts(panel);
      return Promise.resolve(true);
    }
    selectedCreatorPostUrl = creatorUrl;
    populateCreatorPostsSettings(panel);
    selectedCreatorPostsRequestId += 1;
    const requestId = selectedCreatorPostsRequestId;
    selectedCreatorPosts = [];
    selectedCreatorPostsDownloaded = new Set();
    selectedCreatorPostsDownloadedLoaded = false;
    selectedCreatorPostsLoaded = false;
    selectedCreatorPostsLoadInProgress = true;
    showStatus("", false);
    renderCreatorPosts(panel);
    const stashPostsPromise = fetchStashCreatorPosts(creator).catch(function (error) {
      recordDebugFailure(
        "Could not load Stash posts for " + creator.name + ": " +
        (error.message || "Stash query failed"),
      );
      showStatus(
        "Could not check Stash posts for " + creator.name + ": " +
        (error.message || "Stash query failed"),
        true,
      );
      return [];
    });
    let feedError = null;
    const feedPostsPromise = fetchCreatorVideos(
      creator,
      creatorPostsSettings.postsPerCreator,
    ).catch(function (error) {
      feedError = error;
      recordDebugFailure(
        "Individual creator feed failed for " + creator.name + ": " +
        (error.message || "unknown feed error"),
      );
      return [];
    });
    return Promise.all([
      feedPostsPromise,
      stashPostsPromise,
    ]).then(function (results) {
      if (requestId !== selectedCreatorPostsRequestId) return false;
      const posts = results[0];
      const stashOnlyPosts = mergeStashOnlyPosts(posts, results[1]);
      selectedCreatorPosts = posts.concat(stashOnlyPosts);
      selectedCreatorPostsDownloaded = new Set(stashOnlyPosts.map(function (post) {
        return postKey(post.url);
      }));
      selectedCreatorPostsLoaded = true;
      const dateRange = creatorPostDateRange(creator);
      const dateMatchedCount = posts.filter(function (video) {
        return postIsWithinDateRange(video, dateRange);
      }).length;
      const missingTimestampCount = posts.filter(function (video) {
        return !video.timestamp;
      }).length;
      recordDebugFailure(
        "Creator Posts for @" + creator.handle + ": webpage returned " +
        posts.length + " posts, " + stashOnlyPosts.length +
        " additional Stash-only posts; date-filter matched " + dateMatchedCount +
        " webpage posts, missing timestamps " + missingTimestampCount +
        ", start=" + (dateRange.startDate || "none") +
        ", stop=" + (dateRange.stopDate || "none") + ", viewAll=" + dateRange.viewAll,
      );
      renderCreatorPosts(panel);
      if (feedError) {
        showStatus(
          "Could not load TikTok feed for " + creator.name + ": " +
          (feedError.message || "unknown feed error") +
          (stashOnlyPosts.length
            ? " Stash-only posts are still shown."
            : " No Stash-only posts were found."),
          true,
        );
      }
      return findDownloadedPostKeys(posts).then(function (downloaded) {
        if (requestId !== selectedCreatorPostsRequestId) return false;
        selectedCreatorPostsDownloaded.forEach(function (key) {
          downloaded.add(key);
        });
        selectedCreatorPostsDownloaded = downloaded;
        selectedCreatorPostsDownloadedLoaded = true;
        return true;
      }).catch(function (error) {
        if (requestId !== selectedCreatorPostsRequestId) return false;
        selectedCreatorPostsDownloadedLoaded = true;
        recordDebugFailure(
          "Creator-post duplicate lookup failed for " + creator.name + ": " +
          (error.message || "Stash query failed"),
        );
        showStatus(
          "Could not check Stash for downloaded posts from " + creator.name +
          "; duplicates may be shown: " + (error.message || ""),
          true,
        );
        return false;
      });
    }).catch(function (error) {
      if (requestId !== selectedCreatorPostsRequestId) return false;
      selectedCreatorPosts = [];
      selectedCreatorPostsLoaded = true;
      selectedCreatorPostsDownloadedLoaded = true;
      recordDebugFailure(
        "Individual creator feed failed for " + creator.name + ": " +
        (error.message || "unknown feed error"),
      );
      showStatus(
        "Could not load posts for " + creator.name + ": " +
        (error.message || "unknown feed error"),
        true,
      );
      return false;
    }).finally(function () {
      if (requestId !== selectedCreatorPostsRequestId) return;
      selectedCreatorPostsLoadInProgress = false;
      renderCreatorPosts(panel);
    });
  }

  function setCreatorSubtab(panel, tabName) {
    const managePane = panel.querySelector("#tiktok-creator-manage-pane");
    const postsPane = panel.querySelector("#tiktok-creator-posts-pane");
    const manageTab = panel.querySelector('[aria-controls="tiktok-creator-manage-pane"]');
    const postsTab = panel.querySelector('[aria-controls="tiktok-creator-posts-pane"]');
    const showManage = tabName === "manage";
    managePane.hidden = !showManage;
    postsPane.hidden = showManage;
    manageTab.classList.toggle("tiktok-subtab-active", showManage);
    manageTab.setAttribute("aria-selected", showManage ? "true" : "false");
    postsTab.classList.toggle("tiktok-subtab-active", !showManage);
    postsTab.setAttribute("aria-selected", showManage ? "false" : "true");
    if (!showManage) {
      populateCreatorPostsSettings(panel);
      renderCreatorPosts(panel);
    }
  }

  function openCreatorPosts(panel, creator) {
    const select = panel.querySelector(".tiktok-individual-creator-select");
    const key = creatorKey(creator.url);
    if (!Array.from(select.options).some(function (option) {
      return option.value === key;
    })) {
      const option = element("option", "", creator.name + " (@" + creator.handle + ")");
      option.value = key;
      select.appendChild(option);
    }
    select.value = key;
    setCreatorSubtab(panel, "posts");
    loadCreatorPosts(panel, creator, false);
  }

  function openRequestedCreatorPosts(panel) {
    const query = new URLSearchParams(window.location.search);
    if (query.get("view") !== "creator-posts") return;
    const requestedUrl = query.get("creatorUrl");
    let requestedKey;
    try {
      requestedKey = creatorKey(requestedUrl);
    } catch (error) {
      showStatus("Could not select the requested TikTok creator: " + error.message, true);
      return;
    }
    const creator = currentCreators.find(function (item) {
      return creatorKey(item.url) === requestedKey;
    });
    if (!creator) {
      showStatus("The requested TikTok creator is no longer available.", true);
      return;
    }
    openCreatorPosts(panel, creator);
  }

  function saveCreatorPostsSettings(panel) {
    if (!creatorsLoaded || visibilityWriteInProgress) return;
    const saveButton = panel.querySelector(".tiktok-save-individual-settings");
    const postsPerCreator = Number(panel.querySelector(".tiktok-individual-post-limit").value);
    const startDate = panel.querySelector(".tiktok-individual-start-date").value || null;
    const stopDate = panel.querySelector(".tiktok-individual-stop-date").value || null;
    const viewAll = panel.querySelector(".tiktok-individual-view-all").checked;
    const thumbnailSize = Number(panel.querySelector(".tiktok-individual-thumbnail-size").value);
    if (!Number.isSafeInteger(postsPerCreator) || postsPerCreator < 1) {
      showStatus("Posts Per Creator must be a positive whole number.", true);
      return;
    }
    if ((startDate && !isNullableDate(startDate)) || (stopDate && !isNullableDate(stopDate))) {
      showStatus("Creator Posts dates must be valid calendar dates.", true);
      return;
    }
    if (startDate && stopDate && startDate > stopDate) {
      showStatus("Creator Posts start date must not be after the stop date.", true);
      return;
    }
    if (!viewAll && !startDate && !stopDate) {
      showStatus("Choose a start or stop date, or enable View All.", true);
      return;
    }
    if (!Number.isInteger(thumbnailSize) || thumbnailSize < 120 || thumbnailSize > 480) {
      showStatus("Creator Posts thumbnail size must be between 120 and 480 pixels.", true);
      return;
    }

    const previousSettings = creatorPostsSettings;
    const saveDatesPerPerformer =
      panel.querySelector(".tiktok-individual-save-dates-per-performer").checked;
    const performerDateRanges = Object.assign({}, previousSettings.performerDateRanges);
    const selectedCreatorForDates = currentCreators.find(function (creator) {
      return creatorKey(creator.url) === selectedCreatorPostUrl;
    });
    if (saveDatesPerPerformer && selectedCreatorForDates) {
      performerDateRanges[creatorKey(selectedCreatorForDates.url)] = {
        startDate: startDate,
        stopDate: stopDate,
        viewAll: viewAll,
      };
    }
    const nextSettings = {
      postsPerCreator: postsPerCreator,
      startDate: saveDatesPerPerformer && selectedCreatorForDates
        ? previousSettings.startDate
        : startDate,
      stopDate: saveDatesPerPerformer && selectedCreatorForDates
        ? previousSettings.stopDate
        : stopDate,
      viewAll: saveDatesPerPerformer && selectedCreatorForDates
        ? previousSettings.viewAll
        : viewAll,
      saveDatesPerPerformer: saveDatesPerPerformer,
      performerDateRanges: performerDateRanges,
      showDownloadedPosts: panel.querySelector(".tiktok-individual-show-downloaded").checked,
      thumbnailSize: thumbnailSize,
      showIgnoredPosts: panel.querySelector(".tiktok-individual-show-ignored").checked,
    };
    const nextDebugLogging = panel.querySelector(".tiktok-debug-logging").checked;
    let statusHasDetails = false;
    saveButton.disabled = true;
    visibilityWriteInProgress = true;
    saveVisibilityLists(
      currentHiddenCreators,
      currentIgnoredPosts,
      currentShowDownloadedPosts,
      nextSettings,
      nextDebugLogging,
    ).then(function () {
      populateCreatorPostsSettings(panel);
      const selectedCreator = currentCreators.find(function (creator) {
        return creatorKey(creator.url) === selectedCreatorPostUrl;
      });
      if (selectedCreator && previousSettings.postsPerCreator !== nextSettings.postsPerCreator) {
        statusHasDetails = true;
        const refresh = loadCreatorPosts(panel, selectedCreator, true);
        showStatus("Creator Posts settings saved locally; refreshing posts…", false);
        return refresh.then(function (loaded) {
          if (loaded) showStatus("Creator Posts display settings saved locally.", false);
        });
      }
      if (selectedCreator && previousSettings.showDownloadedPosts &&
          !nextSettings.showDownloadedPosts && selectedCreatorPostsLoaded) {
        statusHasDetails = true;
        return findDownloadedPostKeys(selectedCreatorPosts).then(function (downloaded) {
          selectedCreatorPostsDownloaded = downloaded;
          selectedCreatorPostsDownloadedLoaded = true;
          showStatus("Creator Posts display settings saved locally.", false);
        }).catch(function (error) {
          selectedCreatorPostsDownloaded = new Set();
          selectedCreatorPostsDownloadedLoaded = true;
          statusHasDetails = true;
          recordDebugFailure(
            "Creator-post duplicate lookup failed for " + selectedCreator.name + ": " +
            (error.message || "Stash query failed"),
          );
          showStatus("Could not check Stash for downloaded posts: " + (error.message || ""), true);
        });
      }
      renderCreatorPosts(panel);
      return Promise.resolve();
    }).then(function () {
      if (!statusHasDetails) {
        showStatus("Creator Posts display settings saved locally.", false);
      }
    }).catch(function (error) {
      showStatus(error.message || "Could not save Creator Posts settings", true);
    }).finally(function () {
      visibilityWriteInProgress = false;
      saveButton.disabled = false;
      renderCreators(panel);
      renderVideos(panel);
      renderCreatorPosts(panel);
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

  function loadCreatorData(panel, force) {
    if (creatorLoadPromise) return creatorLoadPromise;
    if (creatorsLoaded && !force) return Promise.resolve();
    if (force) settingsPromise = null;
    creatorsLoaded = false;
    const list = panel.querySelector(".tiktok-creator-list");
    if (list) list.replaceChildren(element("div", "tiktok-creator-empty", "Loading creators from Stash…"));
    creatorLoadPromise = getSettings().then(function (plugins) {
      currentSettings = plugins[PLUGIN_ID] || {};
      currentDownloaderSettings = plugins[DOWNLOADER_ID] || {};
      populateSettings(panel, currentSettings);
      return Promise.all([
        getCreators(currentSettings),
        readFollowing(),
        readVisibility(),
      ]);
    }).then(function (results) {
      currentCreators = results[0];
      currentFollowing = results[1];
      currentHiddenCreators = results[2].hiddenCreators;
      currentIgnoredPosts = results[2].ignoredPosts;
      currentShowDownloadedPosts = results[2].showDownloadedPosts;
      debugLoggingEnabled = results[2].debugLogging;
      creatorPostsSettings = results[2].creatorPostsSettings;
      creatorsLoaded = true;
      populateCreatorPostsSettings(panel);
      updateVideoCacheState(false);
      renderCreators(panel);
      renderVideos(panel);
      renderCreatorPosts(panel);
      showStatus("", false);
    }).catch(function (error) {
      console.error("[TikTok Discover]", error);
      showStatus(error.message || "Could not load TikTok creators", true);
      if (list) {
        list.replaceChildren(element("div", "tiktok-creator-empty", "Unable to load creators."));
      }
      throw error;
    }).finally(function () {
      creatorLoadPromise = null;
    });
    return creatorLoadPromise;
  }

  function setActiveTab(panel, tabName) {
    const creatorsPane = panel.querySelector("#tiktok-creators-pane");
    const videosPane = panel.querySelector("#tiktok-videos-pane");
    const creatorsTab = panel.querySelector('[aria-controls="tiktok-creators-pane"]');
    const videosTab = panel.querySelector('[aria-controls="tiktok-videos-pane"]');
    const showCreators = tabName === "creators";
    creatorsPane.hidden = !showCreators;
    videosPane.hidden = showCreators;
    creatorsTab.classList.toggle("tiktok-tab-active", showCreators);
    creatorsTab.setAttribute("aria-selected", showCreators ? "true" : "false");
    videosTab.classList.toggle("tiktok-tab-active", !showCreators);
    videosTab.setAttribute("aria-selected", showCreators ? "false" : "true");
    if (!showCreators) {
      loadCreatorData(panel, false).then(function () {
        if (!currentVideosLoaded && !videoLoadInProgress) refreshVideos(panel);
        else renderVideos(panel);
      }).catch(function (error) {
        console.error("[TikTok Discover] Could not open the Videos tab", error);
        showStatus(error.message || "Could not load creator data", true);
      });
    }
  }

  function refreshVideos(panel) {
    if (videoLoadInProgress || visibilityWriteInProgress) return Promise.resolve();
    videoLoadInProgress = true;
    let refreshFailed = false;
    const grid = panel.querySelector(".tiktok-videos-grid");
    const refreshButton = panel.querySelector(".tiktok-refresh-videos");
    refreshButton.disabled = true;
    showStatus("", false);
    grid.replaceChildren(loadingIndicator("Loading creator list from Stash…"));

    return loadCreatorData(panel, false).then(function () {
      const creators = creatorsEligibleForFeed(currentSettings);
      if (!creators.length) {
        currentVideos = [];
        currentFetchedCreators = new Set();
        currentVideosLoaded = true;
        downloadedLookupLoaded = true;
        currentDownloadedPosts = new Set();
        renderVideos(panel);
        return;
      }

      const limit = videosPerCreatorLimit(currentSettings);
      const fetchedVideos = [];
      const fetchedCreators = new Set();
      const feedErrors = [];
      let failures = 0;
      let completed = 0;
      const maximumPosts = creators.length * limit;
      grid.replaceChildren(loadingIndicator(
        "Loading feeds from " + creators.length + " creators; up to " + maximumPosts +
        " posts. 0 videos and 0 photos received so far.",
        completed,
        creators.length,
      ));
      return runWithConcurrency(creators, 3, function (creator) {
        return fetchCreatorVideos(creator, limit).then(function (videos) {
          fetchedVideos.push.apply(fetchedVideos, videos);
          fetchedCreators.add(creatorKey(creator.url));
        }).catch(function (error) {
          failures += 1;
          feedErrors.push(
            creator.name + ": " + (error.message || "unknown feed error").slice(0, 200),
          );
          recordDebugFailure(
            "Creator feed failed for " + creator.name + ": " +
            (error.message || "unknown feed error"),
          );
          console.error("[TikTok Discover] Could not fetch " + creator.name, error);
        }).finally(function () {
          completed += 1;
          grid.replaceChildren(loadingIndicator(
            "Completed " + completed + " of " + creators.length +
            " creator feeds (" + fetchedCreators.size + " loaded, " + failures +
            " failed); " + formatPostCounts(fetchedVideos) + " received (up to " +
            maximumPosts + " requested).",
            completed,
            creators.length,
          ));
        });
      }).then(function () {
        currentVideos = fetchedVideos;
        currentFetchedCreators = fetchedCreators;
        currentVideosLoaded = fetchedCreators.size === creators.length;
        currentDownloadedPosts = new Set();
        downloadedLookupLoaded = false;
        grid.replaceChildren(loadingIndicator(
          "Completed " + creators.length + " creator feeds; " +
          formatPostCounts(currentVideos) + " received. Checking Stash for downloaded posts…",
          creators.length,
          creators.length,
        ));
        let duplicateCheckError = "";
        const duplicateCheck = updateDownloadedPostLookup(currentVideos).catch(function (error) {
          currentDownloadedPosts = new Set();
          downloadedLookupLoaded = true;
          duplicateCheckError = error.message || "Stash query failed";
          recordDebugFailure("Downloaded-post lookup failed: " + duplicateCheckError);
        });
        return duplicateCheck.then(function () {
          renderVideos(panel);
          const warnings = [];
          if (failures) {
            warnings.push(
              failures + " creator feed(s) could not be loaded (" +
              feedErrors.slice(0, 3).join("; ") + ").",
            );
          }
          if (duplicateCheckError) {
            warnings.push(
              "Could not check Stash for previously downloaded posts; duplicates may be shown: " +
              duplicateCheckError,
            );
          }
          if (warnings.length) {
            showStatus(warnings.join(" "), true);
          }
        });
      });
    }).catch(function (error) {
      refreshFailed = true;
      console.error("[TikTok Discover]", error);
      showStatus(error.message || "Could not load TikTok feeds", true);
      grid.replaceChildren(element("div", "tiktok-empty", "Unable to load TikTok feeds."));
    }).finally(function () {
      refreshButton.disabled = false;
      videoLoadInProgress = false;
      if (!refreshFailed) renderVideos(panel);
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
      element("p", "", "Browse and manage creators separately from recent posts."),
    );
    header.appendChild(heading);

    const tabs = element("div", "tiktok-tabs");
    tabs.setAttribute("role", "tablist");
    const creatorsTab = element("button", "tiktok-tab tiktok-tab-active", "Creators");
    creatorsTab.type = "button";
    creatorsTab.setAttribute("role", "tab");
    creatorsTab.setAttribute("aria-selected", "true");
    creatorsTab.setAttribute("aria-controls", "tiktok-creators-pane");
    const videosTab = element("button", "tiktok-tab", "Videos");
    videosTab.type = "button";
    videosTab.setAttribute("role", "tab");
    videosTab.setAttribute("aria-selected", "false");
    videosTab.setAttribute("aria-controls", "tiktok-videos-pane");

    const status = element("div", "tiktok-status");
    status.hidden = true;

    const creatorsPane = element("section", "tiktok-tab-pane tiktok-creators-pane");
    creatorsPane.id = "tiktok-creators-pane";
    creatorsPane.setAttribute("role", "tabpanel");
    creatorsPane.setAttribute("aria-label", "TikTok creators");
    const creatorSubtabs = element("div", "tiktok-creator-subtabs");
    creatorSubtabs.setAttribute("role", "tablist");
    const manageCreatorsTab = element(
      "button",
      "tiktok-creator-subtab tiktok-subtab-active",
      "Manage Creators",
    );
    manageCreatorsTab.type = "button";
    manageCreatorsTab.setAttribute("role", "tab");
    manageCreatorsTab.setAttribute("aria-selected", "true");
    manageCreatorsTab.setAttribute("aria-controls", "tiktok-creator-manage-pane");
    const individualPostsTab = element("button", "tiktok-creator-subtab", "Creator Posts");
    individualPostsTab.type = "button";
    individualPostsTab.setAttribute("role", "tab");
    individualPostsTab.setAttribute("aria-selected", "false");
    individualPostsTab.setAttribute("aria-controls", "tiktok-creator-posts-pane");
    creatorSubtabs.append(manageCreatorsTab, individualPostsTab);

    const creatorManagePane = element("section", "tiktok-creator-subpane tiktok-creator-manage-pane");
    creatorManagePane.id = "tiktok-creator-manage-pane";
    creatorManagePane.setAttribute("role", "tabpanel");
    creatorManagePane.setAttribute("aria-label", "Manage TikTok creators");

    const creatorPostsPane = element("section", "tiktok-creator-subpane tiktok-individual-posts-pane");
    creatorPostsPane.id = "tiktok-creator-posts-pane";
    creatorPostsPane.hidden = true;
    creatorPostsPane.setAttribute("role", "tabpanel");
    creatorPostsPane.setAttribute("aria-label", "Individual creator posts");
    const individualCreatorProfile = element(
      "section",
      "tiktok-individual-creator-profile",
    );
    individualCreatorProfile.hidden = true;
    individualCreatorProfile.setAttribute("aria-label", "Selected creator profile");

    const genderFilter = element("section", "tiktok-gender-filter");
    genderFilter.appendChild(element("h3", "", "Creator genders"));
    const genderChoices = element("div", "tiktok-gender-options");
    const genderOptions = [{ value: "ALL", label: "All genders" }].concat(CREATOR_GENDERS);
    genderOptions.forEach(function (gender) {
      const label = element("label", "tiktok-gender-choice");
      const input = element("input", "tiktok-gender-input");
      input.type = "checkbox";
      input.value = gender.value;
      input.addEventListener("change", function () {
        const allInput = genderChoices.querySelector('[value="ALL"]');
        if (input.value === "ALL" && input.checked) {
          genderChoices.querySelectorAll(".tiktok-gender-input").forEach(function (item) {
            if (item !== input) item.checked = false;
          });
        } else if (input.value !== "ALL" && input.checked) {
          allInput.checked = false;
        } else if (!genderChoices.querySelector(".tiktok-gender-input:checked")) {
          allInput.checked = true;
        }
      });
      label.append(input, element("span", "", gender.label));
      genderChoices.appendChild(label);
    });
    const saveGendersButton = element("button", "tiktok-save-genders", "Save Gender Filter");
    saveGendersButton.type = "button";
    saveGendersButton.addEventListener("click", function () {
      saveCreatorGenders(panel, genderChoices, saveGendersButton);
    });
    genderFilter.append(genderChoices, saveGendersButton);

    const settingsSection = element("details", "tiktok-settings");
    settingsSection.appendChild(element("summary", "", "TikTok Discover Settings"));
    const settingsGrid = element("div", "tiktok-settings-grid");

    const creatorUrlsLabel = element("label", "tiktok-settings-field");
    creatorUrlsLabel.appendChild(element("span", "", "Additional TikTok Creator URLs"));
    const creatorUrlsInput = element("textarea", "tiktok-creator-urls-input");
    creatorUrlsInput.rows = 4;
    creatorUrlsInput.placeholder = "https://www.tiktok.com/@creator\nCreator Name | https://www.tiktok.com/@another";
    creatorUrlsLabel.appendChild(creatorUrlsInput);

    const today = localDateString(new Date());
    const discoverStartDateLabel = element("label", "tiktok-settings-field");
    discoverStartDateLabel.appendChild(element("span", "", "Videos Start Date"));
    const discoverStartDateInput = element("input", "tiktok-discover-start-date");
    discoverStartDateInput.type = "date";
    discoverStartDateInput.value = today;
    discoverStartDateInput.addEventListener("change", function () {
      renderVideos(panel);
    });
    discoverStartDateLabel.appendChild(discoverStartDateInput);

    const discoverStopDateLabel = element("label", "tiktok-settings-field");
    discoverStopDateLabel.appendChild(element("span", "", "Videos Stop Date"));
    const discoverStopDateInput = element("input", "tiktok-discover-stop-date");
    discoverStopDateInput.type = "date";
    discoverStopDateInput.value = today;
    discoverStopDateInput.addEventListener("change", function () {
      renderVideos(panel);
    });
    discoverStopDateLabel.appendChild(discoverStopDateInput);

    const discoverViewAllLabel = element("label", "tiktok-settings-checkbox");
    const discoverViewAllInput = element("input", "tiktok-discover-view-all");
    discoverViewAllInput.type = "checkbox";
    discoverViewAllInput.addEventListener("change", function () {
      discoverStartDateInput.disabled = discoverViewAllInput.checked;
      discoverStopDateInput.disabled = discoverViewAllInput.checked;
      if (discoverViewAllInput.checked) {
        discoverStartDateInput.value = "";
        discoverStopDateInput.value = "";
      } else {
        discoverStartDateInput.value = today;
        discoverStopDateInput.value = today;
      }
      renderVideos(panel);
    });
    discoverViewAllLabel.append(
      discoverViewAllInput,
      element("span", "", "View All Videos"),
    );
    const discoverDateNote = element(
      "small",
      "tiktok-settings-note",
      "Temporary filter for Videos only; resets when leaving or refreshing this page.",
    );

    const videosPerCreatorLabel = element("label", "tiktok-settings-field");
    videosPerCreatorLabel.appendChild(element("span", "", "Videos Per Creator"));
    const videosPerCreatorInput = element("input", "tiktok-videos-per-creator-input");
    videosPerCreatorInput.type = "number";
    videosPerCreatorInput.min = "1";
    videosPerCreatorInput.step = "1";
    videosPerCreatorLabel.appendChild(
      element("small", "tiktok-settings-note", "Recommended: 50; no fixed maximum."),
    );
    videosPerCreatorLabel.appendChild(videosPerCreatorInput);

    const followingLabel = element("label", "tiktok-settings-checkbox");
    const followingInput = element("input", "tiktok-following-only-input");
    followingInput.type = "checkbox";
    followingLabel.append(followingInput, element("span", "", "Show Following Only"));

    const showHiddenCreatorsLabel = element("label", "tiktok-settings-checkbox");
    const showHiddenCreatorsInput = element("input", "tiktok-show-hidden-creators-input");
    showHiddenCreatorsInput.type = "checkbox";
    showHiddenCreatorsLabel.append(
      showHiddenCreatorsInput,
      element("span", "", "Show Hidden Creators"),
    );

    const saveButton = element("button", "tiktok-save-settings", "Save Settings");
    saveButton.type = "button";
    saveButton.addEventListener("click", function () { savePageSettings(panel); });
    settingsGrid.append(
      creatorUrlsLabel,
      discoverStartDateLabel,
      discoverStopDateLabel,
      discoverViewAllLabel,
      discoverDateNote,
      videosPerCreatorLabel,
      followingLabel,
      showHiddenCreatorsLabel,
      saveButton,
    );
    settingsSection.appendChild(settingsGrid);

    const creatorSection = element("section", "tiktok-creator-section");
    const creatorSectionHeading = element("div", "tiktok-creator-section-heading");
    creatorSectionHeading.appendChild(
      element("h3", "", "Creators — follow independently of Stash favorites"),
    );
    const creatorImageSizeLabel = element("label", "tiktok-creator-image-size-control");
    creatorImageSizeLabel.appendChild(element("span", "", "Performer picture size"));
    const creatorImageSizeInput = element("input", "tiktok-creator-image-size-input");
    creatorImageSizeInput.type = "range";
    creatorImageSizeInput.min = String(CREATOR_IMAGE_SIZE_MIN);
    creatorImageSizeInput.max = String(CREATOR_IMAGE_SIZE_MAX);
    creatorImageSizeInput.step = String(CREATOR_IMAGE_SIZE_STEP);
    creatorImageSizeInput.value = String(DEFAULT_CREATOR_IMAGE_SIZE);
    creatorImageSizeInput.setAttribute("aria-label", "Performer picture size");
    const creatorImageSizeOutput = element("output", "tiktok-creator-image-size-value");
    creatorImageSizeOutput.textContent = DEFAULT_CREATOR_IMAGE_SIZE + " px";
    creatorImageSizeInput.addEventListener("input", function () {
      applyCreatorImageSize(panel, Number(creatorImageSizeInput.value));
    });
    creatorImageSizeInput.addEventListener("change", function () {
      saveCreatorImageSize(panel, creatorImageSizeInput);
    });
    creatorImageSizeLabel.append(creatorImageSizeInput, creatorImageSizeOutput);
    creatorSectionHeading.appendChild(creatorImageSizeLabel);
    creatorSection.append(
      creatorSectionHeading,
      element("div", "tiktok-creator-list"),
    );
    creatorManagePane.append(genderFilter, settingsSection, creatorSection);

    const individualPostToolbar = element("div", "tiktok-individual-post-toolbar");
    const creatorSelectLabel = element("label", "tiktok-settings-field tiktok-individual-creator-select-label");
    creatorSelectLabel.appendChild(element("span", "", "Creator"));
    const creatorSelect = element("select", "tiktok-individual-creator-select");
    creatorSelect.appendChild(element("option", "", "Select a creator"));
    creatorSelect.addEventListener("change", function () {
      const creator = currentCreators.find(function (item) {
        return creatorKey(item.url) === creatorSelect.value;
      });
      if (creator) {
        loadCreatorPosts(panel, creator, false);
      } else {
        selectedCreatorPostUrl = "";
        selectedCreatorPosts = [];
        selectedCreatorPostsDownloaded = new Set();
        selectedCreatorPostsDownloadedLoaded = false;
        selectedCreatorPostsLoaded = false;
        selectedCreatorPostsLoadInProgress = false;
        selectedCreatorPostsRequestId += 1;
        populateCreatorPostsSettings(panel);
        renderCreatorPosts(panel);
      }
    });
    creatorSelectLabel.appendChild(creatorSelect);
    const refreshIndividualPostsButton = element(
      "button",
      "tiktok-refresh-button tiktok-individual-refresh",
      "Refresh Creator Posts",
    );
    refreshIndividualPostsButton.type = "button";
    refreshIndividualPostsButton.addEventListener("click", function () {
      const creator = currentCreators.find(function (item) {
        return creatorKey(item.url) === selectedCreatorPostUrl;
      });
      if (!creator) {
        showStatus("Select a creator before refreshing their posts.", true);
        return;
      }
      loadCreatorPosts(panel, creator, true);
    });
    const ignoreAllShownButton = element(
      "button",
      "tiktok-refresh-button tiktok-ignore-all-shown",
      "Ignore All Shown",
    );
    ignoreAllShownButton.type = "button";
    ignoreAllShownButton.disabled = true;
    ignoreAllShownButton.addEventListener("click", function () {
      ignoreAllShownCreatorPosts(panel);
    });
    individualPostToolbar.append(
      creatorSelectLabel,
      refreshIndividualPostsButton,
      ignoreAllShownButton,
    );

    const individualSettings = element("details", "tiktok-settings tiktok-individual-settings");
    individualSettings.appendChild(element("summary", "", "Creator Posts Display Settings"));
    const individualSettingsGrid = element("div", "tiktok-settings-grid");
    const individualLimitLabel = element("label", "tiktok-settings-field");
    individualLimitLabel.appendChild(element("span", "", "Posts Per Creator"));
    const individualLimitInput = element("input", "tiktok-individual-post-limit");
    individualLimitInput.type = "number";
    individualLimitInput.min = "1";
    individualLimitInput.step = "1";
    individualLimitLabel.appendChild(
      element("small", "tiktok-settings-note", "Recommended: 50; no fixed maximum."),
    );
    individualLimitLabel.appendChild(individualLimitInput);
    const individualStartDateLabel = element("label", "tiktok-settings-field");
    individualStartDateLabel.appendChild(element("span", "", "Start Date"));
    const individualStartDateInput = element("input", "tiktok-individual-start-date");
    individualStartDateInput.type = "date";
    individualStartDateLabel.appendChild(individualStartDateInput);
    const individualStopDateLabel = element("label", "tiktok-settings-field");
    individualStopDateLabel.appendChild(element("span", "", "Stop Date"));
    const individualStopDateInput = element("input", "tiktok-individual-stop-date");
    individualStopDateInput.type = "date";
    individualStopDateLabel.appendChild(individualStopDateInput);
    const individualViewAllLabel = element("label", "tiktok-settings-checkbox");
    const individualViewAllInput = element("input", "tiktok-individual-view-all");
    individualViewAllInput.type = "checkbox";
    individualViewAllInput.addEventListener("change", function () {
      individualStartDateInput.disabled = individualViewAllInput.checked;
      individualStopDateInput.disabled = individualViewAllInput.checked;
      if (individualViewAllInput.checked) {
        individualStartDateInput.value = "";
        individualStopDateInput.value = "";
      }
    });
    individualViewAllLabel.append(
      individualViewAllInput,
      element("span", "", "View All"),
    );
    const individualSaveDatesLabel = element("label", "tiktok-settings-checkbox");
    const individualSaveDatesInput =
      element("input", "tiktok-individual-save-dates-per-performer");
    individualSaveDatesInput.type = "checkbox";
    individualSaveDatesLabel.append(
      individualSaveDatesInput,
      element("span", "", "Save Date Range Per Performer"),
    );
    const individualDownloadedLabel = element("label", "tiktok-settings-checkbox");
    const individualDownloadedInput = element("input", "tiktok-individual-show-downloaded");
    individualDownloadedInput.type = "checkbox";
    individualDownloadedLabel.append(
      individualDownloadedInput,
      element("span", "", "Show Already Downloaded Posts"),
    );
    const individualIgnoredLabel = element("label", "tiktok-settings-checkbox");
    const individualIgnoredInput = element("input", "tiktok-individual-show-ignored");
    individualIgnoredInput.type = "checkbox";
    individualIgnoredLabel.append(
      individualIgnoredInput,
      element("span", "", "Show Ignored Posts"),
    );
    const thumbnailSizeLabel = element("label", "tiktok-settings-field tiktok-thumbnail-size-setting");
    thumbnailSizeLabel.appendChild(element("span", "", "Post Thumbnail Size"));
    const thumbnailSizeInput = element("input", "tiktok-individual-thumbnail-size");
    thumbnailSizeInput.type = "range";
    thumbnailSizeInput.min = "120";
    thumbnailSizeInput.max = "480";
    thumbnailSizeInput.step = "20";
    thumbnailSizeInput.addEventListener("input", function () {
      panel.querySelector(".tiktok-individual-thumbnail-size-value").textContent =
        thumbnailSizeInput.value + " px";
      panel.querySelector(".tiktok-creator-post-grid").style.setProperty(
        "--tiktok-creator-post-size",
        thumbnailSizeInput.value + "px",
      );
    });
    const thumbnailSizeValue = element("output", "tiktok-individual-thumbnail-size-value");
    thumbnailSizeLabel.append(thumbnailSizeInput, thumbnailSizeValue);
    const debugLoggingLabel = element("label", "tiktok-settings-checkbox");
    const debugLoggingInput = element("input", "tiktok-debug-logging");
    debugLoggingInput.type = "checkbox";
    debugLoggingLabel.append(
      debugLoggingInput,
      element("span", "", "Write debug log in plugin directory"),
    );
    const saveIndividualSettings = element(
      "button",
      "tiktok-save-settings tiktok-save-individual-settings",
      "Save Local Settings",
    );
    saveIndividualSettings.type = "button";
    saveIndividualSettings.addEventListener("click", function () {
      saveCreatorPostsSettings(panel);
    });
    individualSettingsGrid.append(
      individualLimitLabel,
      individualStartDateLabel,
      individualStopDateLabel,
      individualViewAllLabel,
      individualSaveDatesLabel,
      individualDownloadedLabel,
      individualIgnoredLabel,
      thumbnailSizeLabel,
      debugLoggingLabel,
      saveIndividualSettings,
    );
    individualSettings.appendChild(individualSettingsGrid);
    const individualPostGrid = element("div", "tiktok-grid tiktok-creator-post-grid");
    creatorPostsPane.append(
      individualCreatorProfile,
      individualPostToolbar,
      individualSettings,
      individualPostGrid,
    );
    creatorsPane.append(creatorSubtabs, creatorManagePane, creatorPostsPane);

    const videosPane = element("section", "tiktok-tab-pane");
    videosPane.id = "tiktok-videos-pane";
    videosPane.hidden = true;
    videosPane.setAttribute("role", "tabpanel");
    videosPane.setAttribute("aria-label", "Recent TikTok videos and photos");
    const videoToolbar = element("div", "tiktok-video-toolbar");
    const refreshButton = element(
      "button",
      "tiktok-refresh-button tiktok-refresh-videos",
      "Refresh Videos",
    );
    refreshButton.type = "button";
    refreshButton.addEventListener("click", function () {
      refreshVideos(panel);
    });
    const showDownloadedLabel = element("label", "tiktok-settings-checkbox");
    const showDownloadedInput = element("input", "tiktok-show-downloaded-input");
    showDownloadedInput.type = "checkbox";
    showDownloadedInput.addEventListener("change", function () {
      toggleShowDownloadedPosts(panel, showDownloadedInput);
    });
    showDownloadedLabel.append(
      showDownloadedInput,
      element("span", "", "Show Already Downloaded Posts"),
    );
    const showIgnoredPostsLabel = element("label", "tiktok-settings-checkbox");
    const showIgnoredPostsInput = element("input", "tiktok-show-ignored-posts-input");
    showIgnoredPostsInput.type = "checkbox";
    showIgnoredPostsInput.addEventListener("change", function () {
      toggleShowIgnoredPosts(panel, showIgnoredPostsInput);
    });
    showIgnoredPostsLabel.append(
      showIgnoredPostsInput,
      element("span", "", "Show Ignored Videos/Photos"),
    );
    videoToolbar.append(refreshButton, showDownloadedLabel, showIgnoredPostsLabel);
    const grid = element("div", "tiktok-grid tiktok-videos-grid");
    videosPane.append(videoToolbar, grid);

    tabs.append(creatorsTab, videosTab);
    panel.append(header, tabs, status, creatorsPane, videosPane);
    creatorsTab.addEventListener("click", function () {
      setActiveTab(panel, "creators");
    });
    manageCreatorsTab.addEventListener("click", function () {
      setCreatorSubtab(panel, "manage");
    });
    individualPostsTab.addEventListener("click", function () {
      setCreatorSubtab(panel, "posts");
    });
    videosTab.addEventListener("click", function () {
      setActiveTab(panel, "videos");
    });
    return panel;
  }

  function TikTokDiscoverRoute() {
    const React = window.PluginApi.React;
    const hostRef = React.useRef(null);
    React.useEffect(function () {
      const page = createPage();
      hostRef.current.appendChild(page);
      loadCreatorData(page, true).then(function () {
        renderCreators(page);
        renderVideos(page);
        openRequestedCreatorPosts(page);
      }).catch(function (error) {
        console.error("[TikTok Discover] Initial creator load failed", error);
      });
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
  installPerformerPageActions();
})();
