/*
 * LEO + Claude Code: runs the user's own Claude Code CLI (their Claude login / Pro plan, no API key)
 * in the background for text jobs. Claude never hears audio: Whisper still does speech-to-text.
 *
 * Exposes window.LeoClaude:
 *   getStatus()            -> { found, path, version, checking, error, fixText, srtMatch }
 *   subscribe(fn)          -> unsubscribe; fn(status) on every change
 *   check()                -> Promise<status>  looks for claude.exe and reads its version
 *   setFixText(bool) / setSrtMatch(bool)
 *   ask(prompt, opts)      -> Promise<string>  opts: { model, timeoutMs }
 *   askJson(prompt, opts)  -> Promise<any>     first JSON array/object in the reply
 *   fixWords(words, onProgress) -> Promise<words>  same words and timings, corrected text
 *   matchSrt(cues, words)  -> Promise<[[first, last] | null, ...]>  transcript word span per subtitle
 *
 * Plain ES2017 (CEF of older AE versions).
 */
(function () {
  "use strict";

  var KEY_FIX_TEXT = "leo_claude_fix_text";
  var KEY_SRT_MATCH = "leo_claude_srt_match";
  var SYSTEM =
    "You are a text tool inside a video editing panel. Reply with only the JSON that is asked for: no explanations, no markdown, no code fences.";

  var state = { found: false, path: "", version: "", checking: false, error: "" };
  var lastMatchReply = null; // for troubleshooting: window.LeoClaude.lastMatchReply()
  var listeners = [];

  function readSetting(key, fallback) {
    try {
      var v = localStorage.getItem(key);
      return v === null ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }
  function writeSetting(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch (e) {}
  }
  function getStatus() {
    return {
      found: state.found,
      path: state.path,
      version: state.version,
      checking: state.checking,
      error: state.error,
      fixText: readSetting(KEY_FIX_TEXT, "1") !== "0",
      srtMatch: readSetting(KEY_SRT_MATCH, "1") !== "0",
    };
  }
  function notify() {
    var s = getStatus();
    listeners.slice().forEach(function (fn) {
      try {
        fn(s);
      } catch (e) {}
    });
  }
  function subscribe(fn) {
    listeners.push(fn);
    return function () {
      listeners = listeners.filter(function (f) {
        return f !== fn;
      });
    };
  }
  function setFixText(on) {
    writeSetting(KEY_FIX_TEXT, on ? "1" : "0");
    notify();
  }
  function setSrtMatch(on) {
    writeSetting(KEY_SRT_MATCH, on ? "1" : "0");
    notify();
  }

  function node() {
    var req = (typeof window.require === "function" && window.require) || (window.cep_node && window.cep_node.require);
    if (!req) throw new Error("Node.js is not available in this panel.");
    return { fs: req("fs"), path: req("path"), os: req("os"), cp: req("child_process"), proc: req("process") };
  }

  // AE does not always inherit the terminal's PATH, so look in the usual install places too.
  function findClaude() {
    var n = node();
    var env = n.proc.env || {};
    var home = env.USERPROFILE || n.os.homedir();
    var spots = [
      n.path.join(home, ".local", "bin", "claude.exe"),
      n.path.join(env.APPDATA || n.path.join(home, "AppData", "Roaming"), "npm", "claude.cmd"),
      n.path.join(env.LOCALAPPDATA || n.path.join(home, "AppData", "Local"), "Programs", "claude", "claude.exe"),
    ];
    try {
      var out = n.cp.execFileSync("where", ["claude"], { windowsHide: true, encoding: "utf8", timeout: 5000 });
      String(out)
        .split(/\r?\n/)
        .map(function (s) {
          return s.trim();
        })
        .filter(Boolean)
        .forEach(function (p) {
          spots.unshift(p);
        });
    } catch (e) {}
    for (var i = 0; i < spots.length; i++) {
      try {
        if (/\.(exe|cmd)$/i.test(spots[i]) && n.fs.existsSync(spots[i])) return spots[i];
      } catch (e2) {}
    }
    return "";
  }

  function spawnClaude(exe, args, opts) {
    var n = node();
    if (/\.cmd$/i.test(exe)) {
      // npm installs a .cmd shim, which needs a shell; quote everything for cmd.exe.
      var line = ['"' + exe + '"'].concat(args.map(function (a) { return '"' + String(a).replace(/"/g, '""') + '"'; })).join(" ");
      return n.cp.spawn(line, [], Object.assign({ shell: true }, opts));
    }
    return n.cp.spawn(exe, args, opts);
  }

  function check() {
    state.checking = true;
    state.error = "";
    notify();
    return new Promise(function (resolve) {
      var exe = "";
      try {
        exe = findClaude();
      } catch (e) {
        state.error = e.message;
      }
      if (!exe) {
        state.found = false;
        state.path = "";
        state.version = "";
        state.checking = false;
        if (!state.error) state.error = "Claude Code was not found. Install it, then run claude once in a terminal and log in.";
        notify();
        return resolve(getStatus());
      }
      var out = "";
      var child;
      try {
        child = spawnClaude(exe, ["--version"], { windowsHide: true });
      } catch (e) {
        state.found = false;
        state.checking = false;
        state.error = "Could not start Claude Code: " + e.message;
        notify();
        return resolve(getStatus());
      }
      var timer = setTimeout(function () {
        try {
          child.kill();
        } catch (e) {}
      }, 15000);
      child.stdout.on("data", function (d) {
        out += d;
      });
      child.on("error", function (e) {
        state.error = "Could not start Claude Code: " + e.message;
      });
      child.on("close", function (code) {
        clearTimeout(timer);
        state.checking = false;
        state.found = code === 0;
        state.path = exe;
        state.version = String(out).trim().split(/\r?\n/)[0] || "";
        if (code !== 0 && !state.error) state.error = "Claude Code did not respond.";
        if (code === 0) state.error = "";
        notify();
        resolve(getStatus());
      });
    });
  }

  // One headless Claude Code run: no tools, no MCP servers, no saved session, prompt on stdin.
  function ask(prompt, opts) {
    opts = opts || {};
    return (state.found ? Promise.resolve(getStatus()) : check()).then(function (s) {
      if (!s.found) throw new Error(s.error || "Claude Code was not found.");
      var n = node();
      var args = [
        "-p",
        "--output-format", "json",
        "--model", opts.model || "sonnet",
        "--tools", "",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--system-prompt", SYSTEM,
      ];
      return new Promise(function (resolve, reject) {
        var child;
        try {
          // A temp folder as the working directory keeps project files and CLAUDE.md out of the job.
          child = spawnClaude(state.path, args, { cwd: n.os.tmpdir(), windowsHide: true });
        } catch (e) {
          return reject(new Error("Could not start Claude Code: " + e.message));
        }
        var out = "";
        var err = "";
        var done = false;
        var timer = setTimeout(function () {
          if (done) return;
          done = true;
          try {
            child.kill();
          } catch (e) {}
          reject(new Error("Claude took too long to answer."));
        }, opts.timeoutMs || 180000);
        child.stdout.on("data", function (d) {
          out += d;
        });
        child.stderr.on("data", function (d) {
          err += d;
        });
        child.on("error", function (e) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          reject(new Error("Could not start Claude Code: " + e.message));
        });
        child.on("close", function () {
          if (done) return;
          done = true;
          clearTimeout(timer);
          var res = null;
          try {
            res = JSON.parse(out);
          } catch (e) {}
          var text = res && typeof res.result === "string" ? res.result : "";
          if (!res || res.is_error || !text) {
            var why = text || String(err || out).trim().split(/\r?\n/).slice(-2).join(" ") || "no answer";
            if (/log ?in|auth|credential|unauthori[sz]ed|401/i.test(why))
              why = "Claude Code is not logged in. Open a terminal, run claude and log in with your Claude account. (" + why + ")";
            else if (/limit|quota|429|overloaded/i.test(why)) why = "Claude usage limit reached for now. (" + why + ")";
            return reject(new Error(why));
          }
          resolve(text);
        });
        child.stdin.on("error", function () {});
        child.stdin.end(prompt);
      });
    });
  }

  // The first complete JSON array/object in the reply (bracket-matched, so a note after it is ignored).
  function parseJsonReply(text) {
    var s = String(text || "");
    var bad = function () {
      return new Error("Claude did not reply with JSON: " + s.replace(/\s+/g, " ").slice(0, 120));
    };
    for (var a = s.search(/[\[{]/); a !== -1; a = s.slice(a + 1).search(/[\[{]/) === -1 ? -1 : a + 1 + s.slice(a + 1).search(/[\[{]/)) {
      var depth = 0;
      var inStr = false;
      for (var i = a; i < s.length; i++) {
        var ch = s.charAt(i);
        if (inStr) {
          if (ch === "\\") i++;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === "[" || ch === "{") depth++;
        else if (ch === "]" || ch === "}") {
          depth--;
          if (depth === 0) {
            try {
              return JSON.parse(s.slice(a, i + 1));
            } catch (e) {
              break; // not valid JSON from this bracket: try the next one
            }
          }
        }
      }
    }
    throw bad();
  }

  // One retry with a stricter reminder when the reply is not usable JSON.
  function askJson(prompt, opts) {
    return ask(prompt, opts)
      .then(parseJsonReply)
      .catch(function (e) {
        if (!/did not reply with JSON/.test(e.message)) throw e;
        return ask(prompt + "\n\nIMPORTANT: reply with the JSON only, nothing before or after it.", opts).then(parseJsonReply);
      });
  }

  // ---------- jobs ----------

  // Corrects transcription mistakes word by word, so every word keeps its own timing.
  async function fixWords(words, onProgress) {
    var list = (words || []).map(function (w) {
      return String(w.text || "");
    });
    if (!list.length) return words;
    var CHUNK = 350;
    var fixed = list.slice();
    var parts = Math.ceil(list.length / CHUNK);
    for (var p = 0; p < parts; p++) {
      if (onProgress) onProgress(p, parts);
      var a = p * CHUNK;
      var chunk = list.slice(a, a + CHUNK);
      // A little context on each side helps with names and sentences that cross chunk edges.
      var before = list.slice(Math.max(0, a - 25), a).join(" ");
      var after = list.slice(a + CHUNK, a + CHUNK + 25).join(" ");
      var prompt =
        "These are the words of an automatic speech-to-text transcript of a video, in order, as a JSON array of " +
        chunk.length +
        " strings.\n" +
        "Fix transcription mistakes using the context: misspellings, misheard words, names and places, slang spelling, capitalization and punctuation.\n" +
        "Rules:\n" +
        "- Reply with a JSON array of EXACTLY " + chunk.length + " strings, one for each input word, same order.\n" +
        "- Each string replaces the word at that position. Never merge, split, add, remove or reorder items.\n" +
        "- Keep the speaker's own words and language; only fix how they were written down. Do not censor.\n" +
        "- If a word is already right, return it unchanged.\n" +
        (before ? "Text just before (do not return it): " + before + "\n" : "") +
        (after ? "Text just after (do not return it): " + after + "\n" : "") +
        "Words:\n" +
        JSON.stringify(chunk);
      var reply = await askJson(prompt, { model: "sonnet" });
      if (!Array.isArray(reply) || reply.length !== chunk.length) continue; // keep this part as transcribed
      for (var i = 0; i < chunk.length; i++) {
        var t = typeof reply[i] === "string" ? reply[i].trim() : "";
        if (t) fixed[a + i] = t;
      }
    }
    return words.map(function (w, i) {
      return Object.assign({}, w, { text: fixed[i] });
    });
  }

  // For each subtitle: the [first, last] transcript word indexes it was spoken at, or null.
  async function matchSrt(cues, words) {
    var subs = cues
      .map(function (c, i) {
        return i + " | " + String(c.t).replace(/\s*\n\s*/g, " / ");
      })
      .join("\n");
    var heard = words
      .map(function (w, i) {
        return i + ":" + String(w.text || "").trim() + "@" + Number(w.start).toFixed(1);
      })
      .join(" ");
    var prompt =
      "SUBTITLES of a video (index | text):\n" +
      subs +
      "\n\nTRANSCRIPT of the same video's audio from automatic speech recognition (index:word@seconds):\n" +
      heard +
      "\n\nThe transcript can have misheard words, slang, missing parts and extra speech; the subtitles can be paraphrased or have lines that are not speech (music, sound effects).\n" +
      "For each subtitle find the transcript words where that subtitle is spoken (sound-alikes count: a subtitle \"Pikachu\" can be the words \"peek a chew\").\n" +
      "Reply with a JSON array of exactly " + cues.length + " items, one per subtitle in order. Each item is [firstWordIndex, lastWordIndex] using the transcript indexes, or null when that subtitle is not spoken anywhere in the transcript.\n" +
      "Spans must move forward through the transcript and must not overlap. Most subtitles are spoken, so use null only when there really is no match.\n" +
      "Example reply for 4 subtitles: [[0,3],[4,9],null,[10,12]]";
    var reply = await askJson(prompt, { model: "sonnet", timeoutMs: 300000 });
    lastMatchReply = reply;
    // Some replies wrap the list ({"spans": [...]}) or use objects per subtitle; accept those too.
    if (reply && !Array.isArray(reply)) {
      for (var key in reply) if (Array.isArray(reply[key])) reply = reply[key];
    }
    if (!Array.isArray(reply)) throw new Error("Claude's match had the wrong shape.");
    var out = [];
    var lastEnd = -1;
    for (var i = 0; i < cues.length; i++) {
      var r = reply[i];
      if (r && !Array.isArray(r) && typeof r === "object") {
        var s0 = r.first !== undefined ? r.first : r.start !== undefined ? r.start : r.from;
        var s1 = r.last !== undefined ? r.last : r.end !== undefined ? r.end : r.to;
        r = s0 === undefined || s0 === null ? null : [s0, s1 === undefined ? s0 : s1];
      }
      var a = r && Number(r[0]);
      var b = r && Number(r[1]);
      if (r && isFinite(a) && isFinite(b) && a >= 0 && b >= a && b < words.length && a > lastEnd) {
        out.push([a, b]);
        lastEnd = b;
      } else out.push(null);
    }
    return out;
  }

  window.LeoClaude = {
    getStatus: getStatus,
    subscribe: subscribe,
    check: check,
    setFixText: setFixText,
    setSrtMatch: setSrtMatch,
    ask: ask,
    askJson: askJson,
    fixWords: fixWords,
    matchSrt: matchSrt,
    _parseJsonReply: parseJsonReply,
    lastMatchReply: function () {
      return lastMatchReply;
    },
  };
  setTimeout(check, 0);
})();
