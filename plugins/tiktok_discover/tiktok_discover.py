#!/usr/bin/env python3
"""Fetch recent TikTok profile posts for the TikTok Discover Stash plugin."""

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone


PLUGIN_ID = "tiktok_discover"
DOWNLOADER_ID = "stash-downloader"
DEFAULT_LIMIT = 50
COMMAND_TIMEOUT_SECONDS = 45
FOLLOWING_FILENAME = "following.json"
VISIBILITY_FILENAME = "visibility.json"
DEBUG_LOG_FILENAME = "tiktok_discover.debug.log"
MAX_DEBUG_LOG_BYTES = 1_048_576
DEFAULT_CREATOR_POSTS_SETTINGS = {
    "postsPerCreator": 50,
    "startDate": None,
    "stopDate": None,
    "viewAll": True,
    "saveDatesPerPerformer": False,
    "performerDateRanges": {},
    "showDownloadedPosts": False,
    "thumbnailSize": 240,
    "showIgnoredPosts": False,
}


def log_error(message):
    print(f"\x01e\x02[{PLUGIN_ID}] {message}", file=sys.stderr, flush=True)


def emit_result(result):
    print(json.dumps({"output": result}, ensure_ascii=True), flush=True)


def get_arg(args, key, default=None):
    value = args.get(key, default)
    if isinstance(value, dict) and ("str" in value or "int" in value):
        return value.get("str", value.get("int", default))
    return value


def normalize_profile_url(value):
    if not isinstance(value, str):
        raise ValueError("TikTok profile URL must be a string")
    parsed = urllib.parse.urlparse(value.strip())
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https") or not (
        host == "tiktok.com" or host.endswith(".tiktok.com")
    ):
        raise ValueError("Only TikTok profile URLs are supported")

    segments = [part for part in parsed.path.split("/") if part]
    if not segments or not segments[0].startswith("@"):
        raise ValueError("URL must point to a TikTok creator profile")
    handle = urllib.parse.unquote(segments[0][1:])
    if not handle or any(char in handle for char in "/?#"):
        raise ValueError("Invalid TikTok creator handle")
    return handle, f"https://www.tiktok.com/@{urllib.parse.quote(handle, safe='._-')}"


def following_file_path():
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), FOLLOWING_FILENAME)


def visibility_file_path():
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), VISIBILITY_FILENAME)


def debug_log_file_path():
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), DEBUG_LOG_FILENAME)


def debug_log(enabled, message):
    if not enabled:
        return
    path = debug_log_file_path()
    backup_path = path + ".1"
    if os.path.exists(path) and os.path.getsize(path) >= MAX_DEBUG_LOG_BYTES:
        if os.path.exists(backup_path):
            os.unlink(backup_path)
        os.replace(path, backup_path)
    safe_message = str(message).replace("\r", " ").replace("\n", " ")
    with open(path, "a", encoding="utf-8") as file:
        timestamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
        file.write(f"{timestamp} {safe_message}\n")


def normalize_creator_posts_settings(value):
    if not isinstance(value, dict):
        raise ValueError("Creator posts settings must be an object")
    settings = dict(DEFAULT_CREATOR_POSTS_SETTINGS)
    settings.update(value)
    settings.pop("recentDays", None)
    for key, minimum, maximum in (("thumbnailSize", 120, 480),):
        setting_value = settings[key]
        if type(setting_value) is not int or not minimum <= setting_value <= maximum:
            raise ValueError(f"Creator posts setting {key} must be an integer from {minimum} to {maximum}")
    if type(settings["postsPerCreator"]) is not int or settings["postsPerCreator"] < 1:
        raise ValueError("Creator posts setting postsPerCreator must be a positive integer")
    for key in ("viewAll", "saveDatesPerPerformer", "showDownloadedPosts", "showIgnoredPosts"):
        if not isinstance(settings[key], bool):
            raise ValueError(f"Creator posts setting {key} must be a boolean")
    settings["startDate"] = normalize_date(settings["startDate"], "startDate")
    settings["stopDate"] = normalize_date(settings["stopDate"], "stopDate")
    if (
        settings["startDate"]
        and settings["stopDate"]
        and settings["startDate"] > settings["stopDate"]
    ):
        raise ValueError("Creator posts start date must not be after the stop date")
    date_ranges = settings["performerDateRanges"]
    if not isinstance(date_ranges, dict):
        raise ValueError("Creator posts performer date ranges must be an object")
    normalized_ranges = {}
    for profile_url, date_range in date_ranges.items():
        _, normalized_url = normalize_profile_url(profile_url)
        normalized_url = normalized_url.lower()
        if not isinstance(date_range, dict):
            raise ValueError("Creator posts performer date range must be an object")
        start_date = normalize_date(date_range.get("startDate"), "startDate")
        stop_date = normalize_date(date_range.get("stopDate"), "stopDate")
        if start_date and stop_date and start_date > stop_date:
            raise ValueError("Creator posts start date must not be after the stop date")
        normalized_ranges[normalized_url] = {
            "startDate": start_date,
            "stopDate": stop_date,
            "viewAll": date_range.get("viewAll", not (start_date or stop_date)),
        }
        if not isinstance(normalized_ranges[normalized_url]["viewAll"], bool):
            raise ValueError("Creator posts viewAll setting must be a boolean")
    settings["performerDateRanges"] = normalized_ranges
    return settings


def normalize_date(value, setting_name):
    if value is None or value == "":
        return None
    if not isinstance(value, str):
        raise ValueError(f"Creator posts {setting_name} must be a YYYY-MM-DD date or null")
    try:
        parsed = datetime.strptime(value, "%Y-%m-%d")
    except ValueError as error:
        raise ValueError(
            f"Creator posts {setting_name} must be a YYYY-MM-DD date or null"
        ) from error
    if parsed.strftime("%Y-%m-%d") != value:
        raise ValueError(f"Creator posts {setting_name} must be a YYYY-MM-DD date or null")
    return value


def normalize_post_url(value):
    if not isinstance(value, str):
        raise ValueError("Ignored post URL must be a string")
    parsed = urllib.parse.urlsplit(value.strip())
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https") or not (
        host == "tiktok.com" or host.endswith(".tiktok.com")
    ):
        raise ValueError("Only TikTok post URLs can be ignored")
    path = parsed.path.rstrip("/")
    if not path:
        raise ValueError("TikTok post URL must include a post path")
    path = urllib.parse.quote(urllib.parse.unquote(path), safe="/@._~-")
    return "https://www.tiktok.com" + path


def write_plugin_json(path, data):
    temporary_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=os.path.dirname(path),
            prefix=f".{os.path.basename(path)}.",
            suffix=".tmp",
            delete=False,
        ) as file:
            temporary_path = file.name
            json.dump(data, file, ensure_ascii=True, indent=2)
            file.write("\n")
        os.replace(temporary_path, path)
    finally:
        if temporary_path and os.path.exists(temporary_path):
            os.unlink(temporary_path)


def read_following():
    path = following_file_path()
    try:
        with open(path, "r", encoding="utf-8") as file:
            data = json.load(file)
    except FileNotFoundError:
        return []
    if not isinstance(data, dict) or not isinstance(data.get("following"), list):
        raise ValueError(f"{FOLLOWING_FILENAME} has an invalid format")

    following = set()
    for value in data["following"]:
        _, profile_url = normalize_profile_url(value)
        following.add(profile_url)
    return sorted(following)


def write_following(values):
    if not isinstance(values, list):
        raise ValueError("Following list must be an array of TikTok profile URLs")

    following = set()
    for value in values:
        _, profile_url = normalize_profile_url(value)
        following.add(profile_url)

    write_plugin_json(following_file_path(), {"following": sorted(following)})
    return sorted(following)


def read_visibility():
    try:
        with open(visibility_file_path(), "r", encoding="utf-8") as file:
            data = json.load(file)
    except FileNotFoundError:
        return {
            "hiddenCreators": [],
            "ignoredPosts": [],
            "showDownloadedPosts": False,
            "debugLogging": False,
            "creatorPostsSettings": dict(DEFAULT_CREATOR_POSTS_SETTINGS),
        }
    if not isinstance(data, dict):
        raise ValueError(f"{VISIBILITY_FILENAME} has an invalid format")

    hidden_values = data.get("hiddenCreators", [])
    ignored_values = data.get("ignoredPosts", [])
    show_downloaded_posts = data.get("showDownloadedPosts", False)
    debug_logging = data.get("debugLogging", False)
    creator_posts_settings = normalize_creator_posts_settings(
        data.get("creatorPostsSettings", DEFAULT_CREATOR_POSTS_SETTINGS)
    )
    if (
        not isinstance(hidden_values, list)
        or not isinstance(ignored_values, list)
        or not isinstance(show_downloaded_posts, bool)
        or not isinstance(debug_logging, bool)
    ):
        raise ValueError(f"{VISIBILITY_FILENAME} has an invalid format")

    hidden_creators = {
        normalize_profile_url(value)[1] for value in hidden_values
    }
    ignored_posts = {normalize_post_url(value) for value in ignored_values}
    return {
        "hiddenCreators": sorted(hidden_creators),
        "ignoredPosts": sorted(ignored_posts),
        "showDownloadedPosts": show_downloaded_posts,
        "debugLogging": debug_logging,
        "creatorPostsSettings": creator_posts_settings,
    }


def write_visibility(
    hidden_values,
    ignored_values,
    show_downloaded_posts=None,
    debug_logging=None,
    creator_posts_settings=None,
):
    if not isinstance(hidden_values, list) or not isinstance(ignored_values, list):
        raise ValueError("Hidden creators and ignored posts must be arrays")
    existing = None
    if show_downloaded_posts is None or debug_logging is None or creator_posts_settings is None:
        existing = read_visibility()
    if show_downloaded_posts is None:
        if existing is None:
            raise RuntimeError("Visibility settings were not loaded")
        show_downloaded_posts = existing["showDownloadedPosts"]
    if not isinstance(show_downloaded_posts, bool):
        raise ValueError("Show downloaded posts must be a boolean")
    if debug_logging is None:
        if existing is None:
            raise RuntimeError("Visibility settings were not loaded")
        debug_logging = existing["debugLogging"]
    if not isinstance(debug_logging, bool):
        raise ValueError("Debug logging must be a boolean")
    if creator_posts_settings is None:
        if existing is None:
            raise RuntimeError("Visibility settings were not loaded")
        creator_posts_settings = existing["creatorPostsSettings"]
    creator_posts_settings = normalize_creator_posts_settings(creator_posts_settings)

    hidden_creators = {
        normalize_profile_url(value)[1] for value in hidden_values
    }
    ignored_posts = {normalize_post_url(value) for value in ignored_values}
    visibility = {
        "hiddenCreators": sorted(hidden_creators),
        "ignoredPosts": sorted(ignored_posts),
        "showDownloadedPosts": show_downloaded_posts,
        "debugLogging": debug_logging,
        "creatorPostsSettings": creator_posts_settings,
    }
    write_plugin_json(visibility_file_path(), visibility)
    return visibility


def stash_connection(fragment):
    connection = fragment.get("server_connection") or {}
    scheme = connection.get("scheme") or connection.get("Scheme") or "http"
    host = connection.get("host") or connection.get("Host") or "localhost"
    if host in ("0.0.0.0", "::", "[::]", ""):
        host = "127.0.0.1"
    port = connection.get("port") or connection.get("Port") or 9999
    cookie = connection.get("SessionCookie") or connection.get("sessionCookie") or {}
    cookie_name = cookie.get("name") or cookie.get("Name") or ""
    cookie_value = cookie.get("value") or cookie.get("Value") or ""
    api_key = connection.get("apikey") or connection.get("ApiKey") or ""
    headers = {"Content-Type": "application/json"}
    if cookie_name and cookie_value:
        headers["Cookie"] = f"{cookie_name}={cookie_value}"
    if api_key:
        headers["ApiKey"] = api_key
    return f"{scheme}://{host}:{port}/graphql", headers


def get_downloader_settings(fragment):
    url, headers = stash_connection(fragment)
    payload = json.dumps({"query": "query{configuration{plugins}}"}).encode("utf-8")
    request = urllib.request.Request(url, data=payload, headers=headers, method="POST")
    with urllib.request.urlopen(request, timeout=10) as response:
        body = json.loads(response.read().decode("utf-8"))
    if body.get("errors"):
        raise RuntimeError("Unable to read Stash plugin settings")
    plugins = (body.get("data", {}).get("configuration", {}).get("plugins") or {})
    return plugins.get(DOWNLOADER_ID) or {}


def ytdlp_command(downloader_settings):
    configured_path = downloader_settings.get("ytdlpPath") or ""
    if configured_path:
        if os.path.isfile(configured_path):
            return [configured_path]
        found = shutil.which(configured_path)
        if found:
            return [found]
        log_error("Configured Stash Downloader yt-dlp path was not found; trying PATH")

    executable = shutil.which("yt-dlp")
    if executable:
        return [executable]
    return [sys.executable, "-m", "yt_dlp"]


def gallery_dl_command(downloader_settings):
    configured_path = downloader_settings.get("galleryDlPath") or ""
    if configured_path:
        if os.path.isfile(configured_path):
            return [configured_path]
        found = shutil.which(configured_path)
        if found:
            return [found]
        log_error("Configured Stash Downloader gallery-dl path was not found; trying PATH")

    try:
        if importlib.util.find_spec("gallery_dl") is not None:
            return [sys.executable, "-m", "gallery_dl"]
    except (ImportError, ValueError):
        pass

    executable = shutil.which("gallery-dl")
    return [executable] if executable else []


def gallery_post_metadata(command, profile_url, limit, proxy=""):
    if not command or limit < 1:
        return {}
    arguments = command + [
        "--dump-json",
        "--no-colors",
        "-o",
        f"tiktok-range=1-{limit}",
    ]
    if proxy:
        arguments.extend(["--proxy", proxy])
    arguments.append(f"{profile_url}/posts")
    try:
        result = subprocess.run(
            arguments,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=COMMAND_TIMEOUT_SECONDS,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        log_error(f"gallery-dl could not identify TikTok post types: {error}")
        return {}

    post_metadata = {}

    def collect_metadata(value):
        if isinstance(value, dict):
            post_id = value.get("id")
            post_type = value.get("post_type")
            if post_id is not None and post_type in ("image", "video"):
                metadata = {"mediaType": "photo" if post_type == "image" else "video"}
                image_post = value.get("imagePost")
                images = []
                if isinstance(image_post, dict):
                    images = image_post.get("images") or []
                for image in images:
                    image_data = image.get("imageURL") if isinstance(image, dict) else None
                    image_urls = image_data.get("urlList") if isinstance(image_data, dict) else None
                    if isinstance(image_urls, list) and image_urls and isinstance(image_urls[0], str):
                        metadata["thumbnail"] = image_urls[0]
                        break
                post_metadata[str(post_id)] = metadata
            for child in value.values():
                collect_metadata(child)
        elif isinstance(value, list):
            for child in value:
                collect_metadata(child)

    try:
        collect_metadata(json.loads(result.stdout))
    except json.JSONDecodeError:
        for line in result.stdout.splitlines():
            try:
                collect_metadata(json.loads(line))
            except json.JSONDecodeError:
                continue

    if not post_metadata and result.returncode != 0:
        detail = result.stderr.strip().splitlines()
        if detail:
            log_error(f"gallery-dl could not identify TikTok post types: {detail[-1][:300]}")
    elif not post_metadata:
        log_error("gallery-dl returned no TikTok post type metadata; using yt-dlp fallback")
    return post_metadata


def video_timestamp(entry):
    timestamp = entry.get("timestamp")
    if isinstance(timestamp, (int, float)):
        return int(timestamp)
    upload_date = entry.get("upload_date")
    if isinstance(upload_date, str) and len(upload_date) == 8 and upload_date.isdigit():
        try:
            return int(datetime.strptime(upload_date, "%Y%m%d").replace(tzinfo=timezone.utc).timestamp())
        except ValueError:
            pass
    return None


def media_type(entry, gallery_metadata=None):
    post_id = str(entry.get("id") or "")
    post_metadata = (gallery_metadata or {}).get(post_id) or {}
    if post_metadata.get("mediaType") in ("photo", "video"):
        return post_metadata["mediaType"]
    if "imagePost" in entry or entry.get("post_type") == "image":
        return "photo"
    if entry.get("post_type") == "video":
        return "video"

    for candidate in (entry.get("webpage_url"), entry.get("original_url"), entry.get("url")):
        if not isinstance(candidate, str):
            continue
        path_segments = urllib.parse.urlsplit(candidate).path.split("/")
        if "photo" in path_segments:
            return "photo"

    duration = entry.get("duration")
    if isinstance(duration, (int, float)) and duration > 0:
        return "video"
    return "photo"


def post_url(entry, handle, post_type="video"):
    candidate_fallback = ""
    for candidate in (entry.get("webpage_url"), entry.get("original_url"), entry.get("url")):
        if isinstance(candidate, str) and candidate.startswith(("http://", "https://")):
            host = (urllib.parse.urlparse(candidate).hostname or "").lower()
            if host == "tiktok.com" or host.endswith(".tiktok.com"):
                parsed = urllib.parse.urlsplit(candidate)
                path_segments = parsed.path.split("/")
                for index, segment in enumerate(path_segments[:-1]):
                    if segment in ("video", "photo") and path_segments[index + 1]:
                        path_segments[index] = "photo" if post_type == "photo" else "video"
                        return urllib.parse.urlunsplit(
                            (parsed.scheme, parsed.netloc, "/".join(path_segments), "", "")
                        )
                candidate_fallback = candidate

    video_id = entry.get("id")
    if video_id:
        route = "photo" if post_type == "photo" else "video"
        return (
            f"https://www.tiktok.com/@{urllib.parse.quote(handle, safe='._-')}"
            f"/{route}/{urllib.parse.quote(str(video_id), safe='')}"
        )
    return candidate_fallback


def video_thumbnail(entry, gallery_thumbnail=""):
    candidates = []
    if isinstance(gallery_thumbnail, str) and gallery_thumbnail:
        candidates.append((gallery_thumbnail, float("inf")))
    thumbnail = entry.get("thumbnail")
    if isinstance(thumbnail, str):
        candidates.append((thumbnail, 0))
    for item in entry.get("thumbnails") or []:
        if not isinstance(item, dict):
            continue
        url = item.get("url")
        if not isinstance(url, str):
            continue
        width = item.get("width") or 0
        height = item.get("height") or 0
        try:
            size = int(width) * int(height)
        except (TypeError, ValueError):
            size = 0
        candidates.append((url, size))

    for url, _ in sorted(candidates, key=lambda candidate: candidate[1], reverse=True):
        parsed = urllib.parse.urlparse(url)
        host = (parsed.hostname or "").lower()
        allowed_host = any(
            host == suffix or host.endswith("." + suffix)
            for suffix in ("tiktokcdn.com", "tiktokcdn-us.com", "tiktok.com", "tiktokv.com")
        )
        if parsed.scheme == "https" and allowed_host:
            return url
    return ""


def fetch_creator(fragment, args, debug_logging=False):
    creator_url = get_arg(args, "url", "")
    handle, profile_url = normalize_profile_url(creator_url)
    requested_limit = get_arg(args, "limit", DEFAULT_LIMIT)
    try:
        limit_value = (
            int(requested_limit)
            if isinstance(requested_limit, (int, str))
            else DEFAULT_LIMIT
        )
        limit = max(1, limit_value)
    except (TypeError, ValueError):
        limit = DEFAULT_LIMIT

    try:
        downloader_settings = get_downloader_settings(fragment)
    except (OSError, ValueError, RuntimeError, urllib.error.URLError, json.JSONDecodeError) as error:
        log_error(f"Could not read Stash Downloader settings: {error}")
        downloader_settings = {}

    command = ytdlp_command(downloader_settings) + [
        "--flat-playlist",
        "--dump-single-json",
        "--no-warnings",
        "--no-progress",
        "--ignore-errors",
        "--playlist-end",
        str(limit),
        profile_url,
    ]
    debug_log(
        debug_logging,
        f"Starting feed fetch for @{handle}: limit={limit}, executable={command[0]}",
    )
    try:
        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=COMMAND_TIMEOUT_SECONDS,
            check=False,
        )
    except subprocess.TimeoutExpired as error:
        debug_log(debug_logging, f"Feed fetch timed out for @{handle}: {error}")
        raise RuntimeError(f"Timed out while fetching @{handle}") from error
    except OSError as error:
        debug_log(
            debug_logging,
            f"Feed fetch I/O failure for @{handle}: errno={error.errno}, error={error}",
        )
        raise RuntimeError(f"Could not start yt-dlp: {error}") from error
    debug_log(
        debug_logging,
        f"Feed fetch completed for @{handle}: returncode={result.returncode}, stdout_chars={len(result.stdout)}",
    )

    if result.returncode != 0 and not result.stdout.strip():
        detail = result.stderr.strip().splitlines()
        message = detail[-1] if detail else "yt-dlp returned no results"
        if "No module named yt_dlp" in message:
            message = "yt-dlp is unavailable. Configure its path in Stash Downloader settings."
        raise RuntimeError(message[:300])

    try:
        data = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError("yt-dlp returned invalid profile data") from error
    entries = data.get("entries") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        entries = [data] if isinstance(data, dict) and data.get("id") else []
    debug_log(debug_logging, f"Feed fetch returned {len(entries)} entries for @{handle}")

    post_metadata = gallery_post_metadata(
        gallery_dl_command(downloader_settings),
        profile_url,
        min(limit, len(entries)),
        downloader_settings.get("httpProxy") or "",
    )
    videos = []
    for entry in entries[:limit]:
        if not isinstance(entry, dict):
            continue
        gallery_item = post_metadata.get(str(entry.get("id") or ""), {})
        post_type = media_type(entry, post_metadata)
        url = post_url(entry, handle, post_type)
        if not url:
            continue
        videos.append(
            {
                "id": str(entry.get("id") or url),
                "creator": str(get_arg(args, "creator", handle) or handle),
                "handle": handle,
                "profileUrl": profile_url,
                "url": url,
                "mediaType": post_type,
                "title": str(
                    entry.get("title")
                    or entry.get("description")
                    or f"TikTok {post_type}"
                )[:500],
                "thumbnail": video_thumbnail(entry, gallery_item.get("thumbnail", "")),
                "timestamp": video_timestamp(entry),
                "viewCount": entry.get("view_count"),
                "duration": entry.get("duration"),
            }
        )
    return {"ok": True, "handle": handle, "videos": videos}


def main():
    try:
        fragment = json.loads(sys.stdin.read())
        args = fragment.get("args") or {}
        mode = get_arg(args, "mode", "")
        if mode == "read_following":
            emit_result({"ok": True, "following": read_following()})
        elif mode == "write_following":
            following = get_arg(args, "following", [])
            emit_result({"ok": True, "following": write_following(following)})
        elif mode == "read_visibility":
            emit_result({"ok": True, **read_visibility()})
        elif mode == "write_visibility":
            hidden_creators = get_arg(args, "hiddenCreators", [])
            ignored_posts = get_arg(args, "ignoredPosts", [])
            show_downloaded_posts = get_arg(args, "showDownloadedPosts")
            debug_logging = get_arg(args, "debugLogging")
            creator_posts_settings = get_arg(args, "creatorPostsSettings")
            emit_result({
                "ok": True,
                **write_visibility(
                    hidden_creators,
                    ignored_posts,
                    show_downloaded_posts,
                    debug_logging,
                    creator_posts_settings,
                ),
            })
        elif mode == "debug_log":
            debug_logging = read_visibility()["debugLogging"]
            if debug_logging:
                message = get_arg(args, "message", "")
                debug_log(True, str(message)[:10000])
            emit_result({"ok": True, "enabled": debug_logging})
        elif mode == "fetch_creator":
            debug_logging = read_visibility()["debugLogging"]
            debug_log(
                debug_logging,
                f"Fetch creator request received for {get_arg(args, 'creator', 'unknown')}",
            )
            emit_result(fetch_creator(fragment, args, debug_logging))
        else:
            raise ValueError(f"Unsupported mode: {mode}")
    except Exception as error:
        log_error(str(error))
        emit_result({"ok": False, "error": str(error)})


if __name__ == "__main__":
    main()
