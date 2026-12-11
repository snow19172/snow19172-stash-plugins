#!/usr/bin/env python3
"""Fetch recent TikTok profile posts for the TikTok Discover Stash plugin."""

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
DEFAULT_LIMIT = 10
MAX_LIMIT = 50
COMMAND_TIMEOUT_SECONDS = 45
FOLLOWING_FILENAME = "following.json"
VISIBILITY_FILENAME = "visibility.json"


def log_error(message):
    print(f"\x01e\x02[{PLUGIN_ID}] {message}", file=sys.stderr, flush=True)


def emit_result(result):
    print(json.dumps({"output": result}, ensure_ascii=True), flush=True)


def get_arg(args, key, default=None):
    value = args.get(key, default)
    if isinstance(value, dict):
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
        return {"hiddenCreators": [], "ignoredPosts": []}
    if not isinstance(data, dict):
        raise ValueError(f"{VISIBILITY_FILENAME} has an invalid format")

    hidden_values = data.get("hiddenCreators", [])
    ignored_values = data.get("ignoredPosts", [])
    if not isinstance(hidden_values, list) or not isinstance(ignored_values, list):
        raise ValueError(f"{VISIBILITY_FILENAME} has an invalid format")

    hidden_creators = {
        normalize_profile_url(value)[1] for value in hidden_values
    }
    ignored_posts = {normalize_post_url(value) for value in ignored_values}
    return {
        "hiddenCreators": sorted(hidden_creators),
        "ignoredPosts": sorted(ignored_posts),
    }


def write_visibility(hidden_values, ignored_values):
    if not isinstance(hidden_values, list) or not isinstance(ignored_values, list):
        raise ValueError("Hidden creators and ignored posts must be arrays")

    hidden_creators = {
        normalize_profile_url(value)[1] for value in hidden_values
    }
    ignored_posts = {normalize_post_url(value) for value in ignored_values}
    visibility = {
        "hiddenCreators": sorted(hidden_creators),
        "ignoredPosts": sorted(ignored_posts),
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


def get_downloader_ytdlp_path(fragment):
    url, headers = stash_connection(fragment)
    payload = json.dumps({"query": "query{configuration{plugins}}"}).encode("utf-8")
    request = urllib.request.Request(url, data=payload, headers=headers, method="POST")
    with urllib.request.urlopen(request, timeout=10) as response:
        body = json.loads(response.read().decode("utf-8"))
    if body.get("errors"):
        raise RuntimeError("Unable to read Stash plugin settings")
    plugins = (body.get("data", {}).get("configuration", {}).get("plugins") or {})
    downloader_settings = plugins.get(DOWNLOADER_ID) or {}
    return downloader_settings.get("ytdlpPath") or ""


def ytdlp_command(fragment):
    try:
        configured_path = get_downloader_ytdlp_path(fragment)
    except (OSError, ValueError, RuntimeError, urllib.error.URLError, json.JSONDecodeError) as error:
        log_error(f"Could not read Stash Downloader yt-dlp setting: {error}")
        configured_path = ""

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


def video_url(entry, handle):
    for candidate in (entry.get("webpage_url"), entry.get("original_url"), entry.get("url")):
        if isinstance(candidate, str) and candidate.startswith(("http://", "https://")):
            host = (urllib.parse.urlparse(candidate).hostname or "").lower()
            if host == "tiktok.com" or host.endswith(".tiktok.com"):
                return candidate

    video_id = entry.get("id")
    if video_id:
        return f"https://www.tiktok.com/@{urllib.parse.quote(handle, safe='._-')}/video/{urllib.parse.quote(str(video_id), safe='')}"
    return ""


def video_thumbnail(entry):
    candidates = []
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


def fetch_creator(fragment, args):
    creator_url = get_arg(args, "url", "")
    handle, profile_url = normalize_profile_url(creator_url)
    requested_limit = get_arg(args, "limit", DEFAULT_LIMIT)
    try:
        limit = max(1, min(MAX_LIMIT, int(requested_limit)))
    except (TypeError, ValueError):
        limit = DEFAULT_LIMIT

    command = ytdlp_command(fragment) + [
        "--flat-playlist",
        "--dump-single-json",
        "--no-warnings",
        "--no-progress",
        "--ignore-errors",
        "--playlist-end",
        str(limit),
        profile_url,
    ]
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
        raise RuntimeError(f"Timed out while fetching @{handle}") from error
    except OSError as error:
        raise RuntimeError(f"Could not start yt-dlp: {error}") from error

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

    videos = []
    for entry in entries[:limit]:
        if not isinstance(entry, dict):
            continue
        url = video_url(entry, handle)
        if not url:
            continue
        videos.append(
            {
                "id": str(entry.get("id") or url),
                "creator": str(get_arg(args, "creator", handle) or handle),
                "handle": handle,
                "profileUrl": profile_url,
                "url": url,
                "title": str(entry.get("title") or entry.get("description") or "TikTok video")[:500],
                "thumbnail": video_thumbnail(entry),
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
            emit_result({
                "ok": True,
                **write_visibility(hidden_creators, ignored_posts),
            })
        elif mode == "fetch_creator":
            emit_result(fetch_creator(fragment, args))
        else:
            raise ValueError(f"Unsupported mode: {mode}")
    except Exception as error:
        log_error(str(error))
        emit_result({"ok": False, "error": str(error)})


if __name__ == "__main__":
    main()
