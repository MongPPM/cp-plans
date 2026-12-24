// Plans on the web: sign in, see your own plans, tick what is done.
// Talks to Supabase over its REST API. Rows are locked to their owner by the database's rules.
(function () {
  "use strict";

  var CFG = window.PLANS_CONFIG;
  var STORE = "plans-web-session";
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

  // ------------------------------------------------------------------ Rules (same as the app)

  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function dayKey(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }

  /** The plan's due moment as a local Date, or null when it has no day. */
  function when(p) {
    if (!p.day) return null;
    var a = p.day.split("-");
    var d = new Date(+a[0], +a[1] - 1, +a[2]);
    if (p.time) {
      var t = p.time.split(":");
      d.setHours(+t[0], +t[1], +(t[2] || 0), 0);
    }
    return d;
  }

  /** Late: not done, has a day, and its time (or its whole day, when it has no time) has passed. */
  function isLate(p, now) {
    if (p.done || !p.day) return false;
    if (p.time) return when(p) < now;
    return p.day < dayKey(now);
  }

  /** Today: not a big plan, due today and not late (done ones stay in the list). */
  function isToday(p, now) {
    return p.kind !== "project" && p.day === dayKey(now) && !isLate(p, now);
  }

  function byWhen(a, b) {
    var x = when(a), y = when(b);
    if (x && y && x - y !== 0) return x - y;
    if (x && !y) return -1;
    if (!x && y) return 1;
    return (a.created || "").localeCompare(b.created || "");
  }

  /** Splits the rows into what each tab shows. */
  function views(plans, groups, now) {
    var live = plans.filter(function (p) { return !p.deleted; });
    var byId = {};
    live.forEach(function (p) { byId[p.id] = p; });
    var stepsOf = {};
    live.forEach(function (p) {
      if (p.parent_id && byId[p.parent_id]) (stepsOf[p.parent_id] = stepsOf[p.parent_id] || []).push(p);
    });
    Object.keys(stepsOf).forEach(function (k) { stepsOf[k].sort(byWhen); });

    var today = live.filter(function (p) { return isToday(p, now); }).sort(function (a, b) {
      return (a.done === b.done ? 0 : a.done ? 1 : -1) || byWhen(a, b);
    });
    var late = live.filter(function (p) { return isLate(p, now); }).sort(byWhen);

    var top = live.filter(function (p) { return !p.parent_id || !byId[p.parent_id]; });
    var gs = groups.filter(function (g) { return !g.deleted; }).slice().sort(function (a, b) {
      return (a.sort - b.sort) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    });
    var known = {};
    gs.forEach(function (g) { known[g.id] = true; });
    var sections = gs.map(function (g) {
      return { id: g.id, name: g.name || "Untitled group", items: top.filter(function (p) { return p.group_id === g.id; }).sort(byWhen) };
    });
    sections.push({ id: "", name: "No group", items: top.filter(function (p) { return !p.group_id || !known[p.group_id]; }).sort(byWhen) });
    sections = sections.filter(function (s) { return s.items.length > 0; });
    var openCount = top.filter(function (p) { return !p.done; }).length;

    var groupName = {};
    gs.forEach(function (g) { groupName[g.id] = g.name || "Untitled group"; });
    return { today: today, late: late, all: sections, allOpen: openCount, byId: byId, stepsOf: stepsOf, groupName: groupName };
  }

  function whenText(p, now) {
    if (!p.day) return "";
    var d = when(p);
    var time = p.time ? p.time.slice(0, 5).replace(/^0/, "") : "";
    if (p.day === dayKey(now)) return time ? time : "Today";
    var y = new Date(now); y.setDate(y.getDate() - 1);
    var t = new Date(now); t.setDate(t.getDate() + 1);
    var label = p.day === dayKey(y) ? "Yesterday" : p.day === dayKey(t) ? "Tomorrow"
      : d.getDate() + " " + MONTHS[d.getMonth()] + (d.getFullYear() !== now.getFullYear() ? " " + d.getFullYear() : "");
    return time ? label + " " + time : label;
  }

  function shortDay(s) {
    var a = s.split("-");
    return +a[2] + " " + MONTHS[+a[1] - 1];
  }

  // ------------------------------------------------------------------ Supabase

  var session = null;

  function loadSession() {
    try { session = JSON.parse(localStorage.getItem(STORE)); } catch (e) { session = null; }
  }
  function saveSession(s) {
    session = s;
    try {
      if (s) localStorage.setItem(STORE, JSON.stringify(s)); else localStorage.removeItem(STORE);
    } catch (e) { /* private mode: stays for this visit only */ }
  }

  function call(method, path, body, token) {
    var headers = { apikey: CFG.key, "Content-Type": "application/json" };
    if (token) headers.Authorization = "Bearer " + token;
    if (method === "PATCH") headers.Prefer = "return=representation";
    return fetch(CFG.url + path, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) {
        return r.text().then(function (t) {
          var data = null;
          try { data = t ? JSON.parse(t) : null; } catch (e) { data = null; }
          if (!r.ok) {
            var err = new Error((data && (data.msg || data.error_description || data.message || data.error)) || ("HTTP " + r.status));
            err.status = r.status;
            err.code = data && (data.error_code || data.code || data.error);
            throw err;
          }
          return data;
        });
      });
  }

  function keep(d) {
    if (!d || !d.access_token) return null;
    var s = { access: d.access_token, refresh: d.refresh_token, until: Date.now() + (d.expires_in || 3600) * 1000,
      email: d.user && d.user.email || "", uid: d.user && d.user.id || "" };
    saveSession(s);
    return s;
  }

  function signIn(email, password) {
    return call("POST", "/auth/v1/token?grant_type=password", { email: email, password: password }).then(keep);
  }
  function signUp(email, password) {
    return call("POST", "/auth/v1/signup", { email: email, password: password }).then(keep);
  }
  function refreshSession() {
    return call("POST", "/auth/v1/token?grant_type=refresh_token", { refresh_token: session.refresh }).then(function (d) {
      var s = keep(d);
      if (!s) throw new Error("Signed out");
      return s;
    });
  }

  /** A fresh token: renews it a minute before it runs out; a refused renewal signs out. */
  // One renewal at a time: a renewal token works once, so calls made together share it
  var renewing = null;
  function token() {
    if (!session) return Promise.reject(signedOut());
    if (Date.now() < session.until - 60000) return Promise.resolve(session.access);
    if (!renewing) {
      renewing = refreshSession().then(function (s) { renewing = null; return s.access; }, function (e) {
        renewing = null;
        if (e.status === 400 || e.status === 401 || e.message === "Signed out") { saveSession(null); throw signedOut(); }
        throw e;
      });
    }
    return renewing;
  }
  function signedOut() { var e = new Error("Signed out"); e.signedOut = true; return e; }

  /** Calls with the token; on 401 renews once and tries again. */
  function authed(method, path, body) {
    return token().then(function (t) {
      return call(method, path, body, t).catch(function (e) {
        if (e.status !== 401) throw e;
        session.until = 0;
        return token().then(function (t2) { return call(method, path, body, t2); });
      });
    });
  }

  function loadAll() {
    return Promise.all([
      authed("GET", "/rest/v1/plans?select=*&deleted=eq.false"),
      authed("GET", "/rest/v1/plan_groups?select=*&deleted=eq.false")
    ]);
  }

  /** Ticks or unticks one plan. Only the tick fields change, so an edit made in the app is kept. */
  function setDone(id, done) {
    var now = new Date().toISOString();
    return authed("PATCH", "/rest/v1/plans?id=eq." + encodeURIComponent(id),
      { done: done, done_at: done ? now : null, done_changed_at: now });
  }

  // ------------------------------------------------------------------ Pictures

  // The app names pictures once (a long code + .png/.jpg/...), so a name is the same picture everywhere
  var SAFE_PIC = /^[A-Za-z0-9_-]{1,80}\.[A-Za-z0-9]{1,6}$/;
  var pics = {};          // name -> { url } | { missing: true } | { loading: true }

  /** The signed-in person's id (their picture folder). Sessions kept before pictures came ask once. */
  function userId() {
    if (session && session.uid) return Promise.resolve(session.uid);
    return authed("GET", "/auth/v1/user").then(function (u) {
      if (!u || !u.id) throw new Error("No user id");
      if (session) { session.uid = u.id; saveSession(session); }
      return u.id;
    });
  }

  function fetchPicture(name) {
    return userId().then(function (uid) {
      var path = "/storage/v1/object/authenticated/plan-images/" + encodeURIComponent(uid) + "/" + encodeURIComponent(name);
      var get = function (t) { return fetch(CFG.url + path, { method: "GET", headers: { apikey: CFG.key, Authorization: "Bearer " + t } }); };
      return token().then(get).then(function (r) {
        if (r.status !== 401) return r;
        session.until = 0; // Withdrawn early: renew once and ask again
        return token().then(get);
      });
    }).then(function (r) {
      if (!r.ok) return null; // Not there yet: the computer that has it has not synced it
      return r.blob();
    });
  }

  /** Starts loading the pictures of a plan that was opened; draws again as each one comes. */
  function loadPictures(names) {
    names.forEach(function (n) {
      if (pics[n] && !pics[n].stale) return;
      if (!SAFE_PIC.test(n)) { pics[n] = { missing: true }; return; }
      if (pics[n]) pics[n].stale = false; else pics[n] = { loading: true }; // Asked again: keeps "Not synced yet" meanwhile
      fetchPicture(n).then(function (b) {
        pics[n] = b ? { url: URL.createObjectURL(b) } : { missing: true };
        render();
      }, function (e) {
        if (pics[n] && pics[n].missing) pics[n].stale = true; else delete pics[n]; // Offline or signed out: tried again next time the plan is drawn open
        if (e && e.signedOut) showSignIn("You were signed out. Sign in again.");
      });
    });
  }

  /** Pictures that were not there are asked for again: the computer may have sent them since. */
  function forgetMissing() {
    Object.keys(pics).forEach(function (n) { if (pics[n].missing && SAFE_PIC.test(n)) pics[n].stale = true; });
  }

  function forgetPictures() {
    Object.keys(pics).forEach(function (n) { if (pics[n].url) URL.revokeObjectURL(pics[n].url); });
    pics = {};
    closeViewer();
  }

  function picturesBox(p) {
    var names = p.pictures || [];
    var box = el("div", "pics");
    box.dataset.for = p.id;
    loadPictures(names);
    names.forEach(function (n, i) {
      var s = pics[n] || {};
      var b = el("button", "pic");
      b.type = "button";
      if (s.url) {
        var img = el("img");
        img.src = s.url;
        img.alt = "Picture " + (i + 1) + " of " + (p.title || "plan");
        b.appendChild(img);
        b.setAttribute("aria-label", "Show picture " + (i + 1) + " large");
        b.addEventListener("click", function () { openViewer(s.url, img.alt); });
      } else {
        b.disabled = true;
        b.appendChild(el("span", null, s.missing ? "Not synced yet" : "Loading..."));
      }
      box.appendChild(b);
    });
    return box;
  }

  function openViewer(url, alt) {
    var v = $("viewer"), img = v.querySelector("img");
    img.src = url; img.alt = alt;
    v.hidden = false;
    $("viewer-close").focus();
  }
  function closeViewer() { var v = $("viewer"); if (v) v.hidden = true; }

  function signOut() {
    var t = session && session.access;
    forgetPictures();
    saveSession(null);
    // Ends the session on the server too; this device is signed out either way
    if (t) Promise.resolve().then(function () { return call("POST", "/auth/v1/logout", {}, t); }).catch(function () {});
  }

  // ------------------------------------------------------------------ Screen

  var $ = function (id) { return document.getElementById(id); };
  var state = { plans: [], groups: [], tab: "today", open: {}, busy: {}, loaded: false };
  var signUpMode = false;

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  var toastTimer = 0;
  function toast(msg) {
    var t = $("toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 4000);
  }

  function showSignIn(message) {
    $("app").hidden = true;
    $("signin").hidden = false;
    setMode(false);
    if (message) { $("signin-note").textContent = message; $("signin-note").hidden = false; }
    $("email").focus();
  }

  function setMode(up) {
    signUpMode = up;
    $("signin-title").textContent = up ? "Create an account" : "Sign in";
    $("signin-btn").textContent = up ? "Create account" : "Sign in";
    $("switch-text").textContent = up ? "Already have an account?" : "No account yet?";
    $("switch-mode").textContent = up ? "Sign in" : "Create an account";
    $("password").autocomplete = up ? "new-password" : "current-password";
    $("signin-error").hidden = true;
    $("signin-note").hidden = true;
  }

  function signInError(e) {
    var code = (e.code || "") + " " + (e.message || "");
    if (/invalid_credentials|invalid login/i.test(code)) return "That email and password don't match. Check them and try again.";
    if (/email_not_confirmed|not confirmed/i.test(code)) return "Confirm your email first, using the link Supabase sent you, then sign in.";
    if (/user_already_exists|already registered/i.test(code)) return "This email already has an account. Sign in instead.";
    if (/weak_password|password should be/i.test(code)) return "Use a password of at least 6 characters.";
    if (/Failed to fetch|NetworkError|network/i.test(code)) return "Can't reach the server. Check the internet connection and try again.";
    return "Couldn't " + (signUpMode ? "create the account" : "sign in") + ": " + e.message;
  }

  function onSubmit(ev) {
    ev.preventDefault();
    var email = $("email").value.trim(), pw = $("password").value;
    var err = $("signin-error");
    err.hidden = true;
    $("signin-note").hidden = true;
    if (!email || !pw) { err.textContent = "Write your email and password."; err.hidden = false; return; }
    var btn = $("signin-btn");
    btn.disabled = true;
    (signUpMode ? signUp(email, pw) : signIn(email, pw)).then(function (s) {
      btn.disabled = false;
      if (!s) {
        setMode(false);
        $("signin-note").textContent = "Account created. Confirm your email using the link Supabase sent you, then sign in.";
        $("signin-note").hidden = false;
        return;
      }
      $("password").value = "";
      showApp();
    }, function (e) {
      btn.disabled = false;
      err.textContent = signInError(e);
      err.hidden = false;
    });
  }

  function showApp() {
    $("signin").hidden = true;
    $("app").hidden = false;
    $("who").textContent = session.email || "";
    state.loaded = false;
    render();
    reload();
  }

  var loading = false;
  function reload() {
    if (loading || !session) return Promise.resolve();
    loading = true;
    return loadAll().then(function (r) {
      loading = false;
      state.plans = r[0] || [];
      state.groups = r[1] || [];
      state.loaded = true;
      forgetMissing();
      render();
    }, function (e) {
      loading = false;
      if (e.signedOut) { showSignIn("You were signed out. Sign in again to see your plans."); return; }
      toast("Couldn't load your plans. Check the internet connection, then press Refresh.");
      render();
    });
  }

  function find(id) {
    for (var i = 0; i < state.plans.length; i++) if (state.plans[i].id === id) return state.plans[i];
    return null;
  }

  function toggle(id) {
    var p = find(id);
    if (!p || state.busy[id]) return;
    var was = p.done, wasAt = p.done_at;
    p.done = !was;
    p.done_at = p.done ? new Date().toISOString() : null;
    state.busy[id] = true;
    render();
    setDone(id, p.done).then(function (rows) {
      delete state.busy[id];
      if (rows && rows[0]) {
        var i = state.plans.indexOf(p);
        if (i >= 0) state.plans[i] = rows[0];
      } else if (!rows || rows.length === 0) {
        // Nothing came back: the plan is gone or is not this person's
        state.plans = state.plans.filter(function (x) { return x !== p; });
        toast("That plan is no longer there. The list has been refreshed.");
        reload();
      }
      render();
    }, function (e) {
      delete state.busy[id];
      p.done = was; p.done_at = wasAt;
      render();
      if (e.signedOut) { showSignIn("You were signed out. Sign in again to see your plans."); return; }
      toast("Couldn't save the tick. Check the internet connection and try again.");
    });
  }

  function row(p, v, now, isStep) {
    var late = isLate(p, now);
    var r = el("div", "row" + (p.done ? " done" : "") + (late ? " late" : ""));
    r.dataset.id = p.id;

    var steps = v.stepsOf[p.id] || [];
    var isProject = p.kind === "project";
    if (!isProject || steps.length === 0) {
      var tick = el("button", "tick" + (p.done ? " on" : "") + (state.busy[p.id] ? " busy" : ""));
      tick.type = "button";
      tick.setAttribute("aria-pressed", p.done ? "true" : "false");
      tick.setAttribute("aria-label", (p.done ? "Mark not done: " : "Mark done: ") + p.title);
      tick.addEventListener("click", function (e) { e.stopPropagation(); toggle(p.id); });
      r.appendChild(tick);
    } else {
      var spacer = el("div", "tick" + (p.done ? " on" : ""));
      spacer.setAttribute("aria-hidden", "true");
      spacer.style.cursor = "default";
      r.appendChild(spacer);
    }

    var body = el("button", "body");
    body.type = "button";
    body.setAttribute("aria-expanded", state.open[p.id] ? "true" : "false");
    var title = el("div", "title");
    if (isProject) title.appendChild(el("span", "proj-mark", "Project"));
    title.appendChild(document.createTextNode(p.title || "Untitled"));
    body.appendChild(title);

    var bits = [];
    var w = whenText(p, now);
    var sub = el("div", "sub");
    if (isProject && p.start_day && p.day) w = shortDay(p.start_day) + " - " + whenText(p, now);
    if (w) { var ws = el("span", "when", (late ? "Late: " : "") + w); sub.appendChild(ws); }
    if (!isStep) {
      if (p.parent_id && v.byId[p.parent_id]) bits.push("In " + (v.byId[p.parent_id].title || "Untitled"));
      else if (p.group_id && v.groupName[p.group_id] && state.tab !== "all") bits.push(v.groupName[p.group_id]);
    }
    if (isProject && steps.length) {
      var doneN = steps.filter(function (s) { return s.done; }).length;
      bits.push(doneN + " of " + steps.length + " steps done");
    }
    var picN = (p.pictures || []).length;
    if (picN && !state.open[p.id]) bits.push(picN === 1 ? "1 picture" : picN + " pictures");
    if (p.details && !state.open[p.id]) bits.push("Details");
    if (bits.length) sub.appendChild(document.createTextNode((w ? " · " : "") + bits.join(" · ")));
    if (sub.childNodes.length) body.appendChild(sub);

    if (isProject && steps.length) {
      var bar = el("div", "bar"), fill = el("i");
      fill.style.width = Math.round(100 * steps.filter(function (s) { return s.done; }).length / steps.length) + "%";
      bar.appendChild(fill);
      body.appendChild(bar);
    }

    if (state.open[p.id]) {
      if (p.details) body.appendChild(el("div", "more", p.details));
    }
    body.addEventListener("click", function () {
      state.open[p.id] = !state.open[p.id];
      render();
    });
    r.appendChild(body);

    var wrap = document.createDocumentFragment();
    wrap.appendChild(r);
    if (state.open[p.id] && (p.pictures || []).length) wrap.appendChild(picturesBox(p));
    if (isProject && steps.length && state.open[p.id]) {
      var box = el("div", "steps");
      box.style.marginLeft = "36px";
      steps.forEach(function (s) { box.appendChild(row(s, v, now, true)); });
      wrap.appendChild(box);
    }
    return wrap;
  }

  function list(items, v, now, into) {
    items.forEach(function (p) { into.appendChild(row(p, v, now, false)); });
  }

  function render() {
    if ($("app").hidden) return;
    var now = new Date();
    var v = views(state.plans, state.groups, now);
    var counts = { today: v.today.filter(function (p) { return !p.done; }).length, late: v.late.length, all: v.allOpen };
    Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (t) {
      var k = t.dataset.tab;
      t.setAttribute("aria-selected", k === state.tab ? "true" : "false");
      t.querySelector(".n").textContent = state.loaded && counts[k] ? counts[k] : "";
      t.classList.toggle("late-has", k === "late" && counts.late > 0);
    });
    $("day").textContent = DAYS[now.getDay()] + ", " + now.getDate() + " " + MONTHS[now.getMonth()] + " " + now.getFullYear();

    var box = $("list");
    box.textContent = "";
    if (!state.loaded) { box.appendChild(el("div", "empty", "Loading your plans...")); return; }

    if (state.tab === "today") {
      if (!v.today.length) box.appendChild(el("div", "empty", v.late.length ? "Nothing else is due today. Some plans are late: see the Late tab." : "Nothing is due today."));
      list(v.today, v, now, box);
    } else if (state.tab === "late") {
      if (!v.late.length) box.appendChild(el("div", "empty", "Nothing is late."));
      list(v.late, v, now, box);
    } else {
      if (!v.all.length) box.appendChild(el("div", "empty", "No plans yet. Add plans in Control Panel on your computer, and they show here after it syncs."));
      v.all.forEach(function (s) {
        var open = s.items.filter(function (p) { return !p.done; });
        var done = s.items.filter(function (p) { return p.done; });
        box.appendChild(el("h2", null, s.name + (open.length ? " (" + open.length + ")" : "")));
        list(open, v, now, box);
        if (done.length) {
          var d = el("details", "done-group");
          d.open = !!state.open["done:" + s.id];
          d.addEventListener("toggle", function () { state.open["done:" + s.id] = d.open; });
          d.appendChild(el("summary", null, "Done (" + done.length + ")"));
          list(done, v, now, d);
          box.appendChild(d);
        }
      });
    }
  }

  function start() {
    $("signin").addEventListener("submit", onSubmit);
    $("switch-mode").addEventListener("click", function () { setMode(!signUpMode); $("email").focus(); });
    $("signout").addEventListener("click", function () { signOut(); state.plans = []; state.groups = []; state.tab = "today"; state.open = {}; showSignIn(); });
    $("refresh").addEventListener("click", function () { reload(); });
    $("viewer").addEventListener("click", closeViewer);
    document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeViewer(); });
    Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (t) {
      t.addEventListener("click", function () { state.tab = t.dataset.tab; render(); });
    });
    document.addEventListener("visibilitychange", function () { if (!document.hidden && session && !$("app").hidden) reload(); });
    setInterval(function () { if (!document.hidden && session && !$("app").hidden) reload(); }, 60000);

    loadSession();
    if (session && session.access) showApp(); else showSignIn();
  }

  window.PlansApp = { isLate: isLate, isToday: isToday, views: views, whenText: whenText, dayKey: dayKey,
    reload: reload, state: state, render: render, pictures: function () { return pics; } };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
