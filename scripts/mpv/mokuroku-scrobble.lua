-- Mokuroku MPV Auto-Scrobble Script
-- Automatically marks the current anime episode as watched on Bangumi via local Mokuroku webhook
-- once playback progress reaches 85% (configurable via script-opts/mokuroku.conf).

local mp = require("mp")
local options = require("mp.options")
local utils = require("mp.utils")

local opts = {
    endpoint = "http://127.0.0.1:4173/api/scrobble",
    threshold = 85,
    check_interval = 5,
    secret = "",
    osd = true
}

options.read_options(opts, "mokuroku")

local state = {
    current_path = nil,
    scrobbled = false,
    in_flight = false
}

local function notify_osd(text)
    if opts.osd then
        mp.osd_message("[Mokuroku] " .. text, 3.5)
    end
end

local function compute_progress_pct()
    local pct = mp.get_property_number("percent-pos")
    if pct ~= nil and pct >= 0 then
        return pct
    end
    local pos = mp.get_property_number("time-pos")
    local dur = mp.get_property_number("duration")
    if pos ~= nil and dur ~= nil and dur > 0 then
        return (pos / dur) * 100.0
    end
    return 0
end

local function trigger_scrobble(progress_pct)
    if state.scrobbled or state.in_flight then
        return
    end

    local path = mp.get_property("path")
    if not path or path == "" then
        return
    end

    -- Skip pure web URLs unless they carry a recognizable media filename
    if path:match("^https?://") and not path:match("%.%w+$") then
        return
    end

    local media_title = mp.get_property("media-title") or ""
    local pos_sec = mp.get_property_number("time-pos") or 0
    local dur_sec = mp.get_property_number("duration") or 0

    local payload_tbl = {
        filename = path,
        mediaTitle = media_title,
        progress = progress_pct,
        positionSec = pos_sec,
        durationSec = dur_sec,
        thresholdPct = opts.threshold
    }

    local payload_json = utils.format_json(payload_tbl)
    if not payload_json then
        return
    end

    state.in_flight = true

    local args = {
        "curl",
        "-sS",
        "--max-time", "8",
        "-X", "POST",
        "-H", "Content-Type: application/json"
    }

    if opts.secret and opts.secret ~= "" then
        table.insert(args, "-H")
        table.insert(args, "X-Mokuroku-Token: " .. opts.secret)
    end

    table.insert(args, "--data-raw")
    table.insert(args, payload_json)
    table.insert(args, opts.endpoint)

    mp.command_native_async({
        name = "subprocess",
        playback_only = false,
        capture_stdout = true,
        capture_stderr = true,
        args = args
    }, function(success, result)
        state.in_flight = false
        if not success or not result or result.status ~= 0 then
            mp.msg.warn("Mokuroku webhook unreachable: " .. ((result and result.stderr) or "curl error"))
            return
        end

        local parsed = utils.parse_json(result.stdout or "")
        if not parsed then
            return
        end

        if parsed.action == "watched" then
            state.scrobbled = true
            local title = (parsed.subject and (parsed.subject.nameCn ~= "" and parsed.subject.nameCn or parsed.subject.name)) or "番剧"
            local ep_sort = (parsed.episode and parsed.episode.sort) or "?"
            notify_osd(string.format("已自动点格子: %s EP.%s", title, tostring(ep_sort)))
        elseif parsed.action == "already_watched" or parsed.action == "skipped_bonus" then
            state.scrobbled = true
        end
    end)
end

local function check_progress()
    if state.scrobbled or state.in_flight then
        return
    end
    local paused = mp.get_property_bool("pause")
    if paused then
        return
    end
    local pct = compute_progress_pct()
    if pct >= opts.threshold then
        trigger_scrobble(pct)
    end
end

mp.register_event("file-loaded", function()
    state.current_path = mp.get_property("path")
    state.scrobbled = false
    state.in_flight = false
end)

mp.observe_property("eof-reached", "bool", function(_, val)
    if val == true and not state.scrobbled then
        local pct = compute_progress_pct()
        if pct >= opts.threshold then
            trigger_scrobble(pct)
        end
    end
end)

mp.add_periodic_timer(opts.check_interval, check_progress)
