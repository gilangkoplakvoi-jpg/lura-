"""LURA - backend aplikasi musik bergaya YouTube Music, memakai ytmusicapi.

Jalankan:  python app.py   ->  buka http://localhost:5000
"""
import collections
import concurrent.futures as cf
import functools
import datetime
import hashlib
import json
import os
import re
import secrets
import shutil
import sqlite3
import threading
import time
from contextlib import closing

from concurrent.futures import ThreadPoolExecutor

import requests
from urllib.parse import urlencode

from flask import Flask, Response, jsonify, redirect, request, session, stream_with_context
from werkzeug.exceptions import HTTPException
from werkzeug.middleware.proxy_fix import ProxyFix
from werkzeug.security import check_password_hash, generate_password_hash
from ytmusicapi import YTMusic

try:  # opsional: tanpa yt-dlp, LURA tetap jalan memakai pemutar YouTube
    import yt_dlp
except ImportError:
    yt_dlp = None

def _load_env_file():
    """Baca lura.env / .env di folder app.py (KEY=VALUE per baris). Variabel yang sudah diset di sistem tidak ditimpa."""
    here = os.path.dirname(os.path.abspath(__file__))
    for name in ("lura.env", ".env"):
        try:
            with open(os.path.join(here, name), encoding="utf-8-sig") as f:
                for line in f:
                    line = line.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    k, v = line.split("=", 1)
                    k, v = k.strip(), v.strip().strip('"').strip("'")
                    if k and v and k not in os.environ:
                        os.environ[k] = v
        except OSError:
            pass


_load_env_file()
app = Flask(__name__, static_folder="public", static_url_path="")

# Mode tanpa login (cukup untuk search, album, artis, playlist, lirik, chart).
# Bahasa Indonesia belum didukung ytmusicapi, jadi bahasa 'en' + lokasi ID.
yt = YTMusic(language="en", location="ID")


def cached(ttl=300):
    """Cache sederhana di memori supaya tidak membebani YouTube."""
    def deco(fn):
        store = {}

        @functools.wraps(fn)
        def wrap(*args):
            now = time.time()
            if args in store and now - store[args][0] < ttl:
                return store[args][1]
            value = fn(*args)
            store[args] = (now, value)
            return value
        return wrap
    return deco


@app.after_request
def _fresh_static(resp):
    # halaman & file statis: browser wajib cek versi terbaru (mencegah JS/HTML lama tersangkut di cache)
    if request.endpoint in ("static", "index"):
        resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.errorhandler(Exception)
def on_error(e):
    if isinstance(e, HTTPException):
        return jsonify(error=e.description), e.code
    return jsonify(error=str(e)), 500


@app.route("/")
def index():
    return app.send_static_file("index.html")


# ---------------------------------------------------------------------------
# Akun & penyimpanan playlist/favorit di server (SQLite, folder data/).
# Tanpa akun, LURA tetap jalan memakai localStorage browser seperti biasa.
# Opsional: set LURA_INVITE=kode agar pendaftaran butuh kode undangan.
# ---------------------------------------------------------------------------
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
INVITE = os.environ.get("LURA_INVITE", "").strip()
USER_RE = re.compile(r"^[A-Za-z0-9._-]{3,24}$")
PW_METHOD = "pbkdf2:sha256:600000"
ON_VERCEL = bool(os.environ.get("VERCEL"))

# Penyimpanan: Postgres bila ada DATABASE_URL (wajib di Vercel, filesystem-nya read-only),
# selain itu SQLite di folder data/ (untuk dijalankan di komputer/HP sendiri).
def _find_database_url():
    for k in ("LURA_DATABASE_URL", "DATABASE_URL_UNPOOLED", "POSTGRES_URL_NON_POOLING", "DATABASE_URL", "POSTGRES_URL"):
        if os.environ.get(k, "").strip():
            return os.environ[k].strip()
    # Vercel bisa memberi awalan nama lain (mis. STORAGE_URL): cari nilai apa pun yang berbentuk URL Postgres
    found = sorted(((0 if ("UNPOOLED" in k or "NON_POOLING" in k) else 1, k, v.strip()) for k, v in os.environ.items()
                    if v.strip().startswith(("postgres://", "postgresql://"))))
    return found[0][2] if found else ""


DATABASE_URL = _find_database_url()
USE_PG = DATABASE_URL.startswith(("postgres://", "postgresql://"))
DATA_DIR = os.environ.get("LURA_DATA") or os.path.join(BASE_DIR, "data")
DB_PATH = os.path.join(DATA_DIR, "lura.db")


def _load_secret():
    env = os.environ.get("LURA_SECRET", "").strip()
    if env:
        return env.encode()
    if USE_PG:  # tanpa file: turunkan dari URL database (stabil di semua instance, tidak publik)
        return hashlib.sha256(("lura-secret|" + DATABASE_URL).encode()).digest()
    if ON_VERCEL:  # tidak ada database pun -> akun memang tidak aktif
        return secrets.token_bytes(48)
    os.makedirs(DATA_DIR, exist_ok=True)
    path = os.path.join(DATA_DIR, "secret.key")
    try:
        with open(path, "rb") as f:
            key = f.read()
        if len(key) >= 32:
            return key
    except OSError:
        pass
    key = secrets.token_bytes(48)
    with open(path, "wb") as f:
        f.write(key)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return key


app.secret_key = _load_secret()
app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)  # di balik proxy Vercel: https & IP asli
app.config.update(
    SESSION_COOKIE_NAME="lura_session",
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=ON_VERCEL or os.environ.get("LURA_SECURE_COOKIE") == "1",
    PERMANENT_SESSION_LIFETIME=datetime.timedelta(days=90),
    MAX_CONTENT_LENGTH=6 * 1024 * 1024,
)


class _Conn:
    """Pembungkus tipis agar SQLite dan Postgres (pg8000) dipakai dengan cara yang sama."""

    def __init__(self, raw, pg):
        self.raw, self.pg = raw, pg

    def execute(self, sql, params=()):
        if not self.pg:
            return self.raw.execute(sql, params)
        cur = self.raw.cursor()
        cur.execute(sql.replace("?", "%s"), tuple(params))
        rows = []
        if cur.description:
            cols = [d[0] for d in cur.description]
            rows = [dict(zip(cols, r)) for r in cur.fetchall()]
        cur.close()
        return _Rows(rows)

    def insert_id(self, sql, params=()):
        if self.pg:
            return self.execute(sql + " RETURNING id", params).fetchone()["id"]
        return self.execute(sql, params).lastrowid

    def begin(self):  # SQLite: kunci tulis di awal; Postgres: transaksi otomatis dimulai
        if not self.pg:
            self.raw.execute("BEGIN IMMEDIATE")

    def commit(self):
        if self.pg:
            self.raw.commit()
        elif self.raw.in_transaction:
            self.raw.execute("COMMIT")

    def rollback(self):
        try:
            self.raw.rollback() if self.pg else (self.raw.in_transaction and self.raw.execute("ROLLBACK"))
        except Exception:
            pass

    def close(self):
        try:
            self.raw.close()
        except Exception:
            pass


class _Rows:
    def __init__(self, rows):
        self.rows = rows

    def fetchone(self):
        return self.rows[0] if self.rows else None

    def fetchall(self):
        return self.rows


def _open():
    if USE_PG:
        import ssl
        from urllib.parse import parse_qs, unquote, urlparse
        import pg8000.dbapi as pg
        u = urlparse(DATABASE_URL)
        sslmode = (parse_qs(u.query).get("sslmode") or ["require"])[0]
        raw = pg.connect(user=unquote(u.username or ""), password=unquote(u.password or ""),
                         host=u.hostname, port=u.port or 5432, database=(u.path or "/").lstrip("/"),
                         ssl_context=None if sslmode == "disable" else ssl.create_default_context(), timeout=15)
        return _Conn(raw, True)
    if ON_VERCEL:
        print("[LURA] Tidak ada URL database Postgres di environment variables.", flush=True)
        raise RuntimeError("Database belum disiapkan di server. Hubungkan database Neon di tab Storage Vercel, lalu Redeploy.")
    os.makedirs(DATA_DIR, exist_ok=True)
    raw = sqlite3.connect(DB_PATH, timeout=10, isolation_level=None)  # autocommit; transaksi lewat begin()
    raw.row_factory = sqlite3.Row
    return _Conn(raw, False)


_db_ready = False


def _db():
    global _db_ready
    c = _open()
    if not _db_ready:
        try:
            _init_db(c)
            _db_ready = True
        except Exception:
            c.close()
            raise
    return c


def _init_db(c):
    if USE_PG:
        c.execute("""CREATE TABLE IF NOT EXISTS users(
            id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL, pw TEXT NOT NULL, created BIGINT NOT NULL,
            display TEXT, avatar TEXT, sver INTEGER NOT NULL DEFAULT 0)""")
        c.execute("CREATE UNIQUE INDEX IF NOT EXISTS users_name_ci ON users(lower(name))")
        c.execute("""CREATE TABLE IF NOT EXISTS identities(
            provider TEXT NOT NULL, sub TEXT NOT NULL, user_id BIGINT NOT NULL, email TEXT, label TEXT,
            PRIMARY KEY(provider, sub))""")
        c.execute("""CREATE TABLE IF NOT EXISTS userdata(
            user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            favs TEXT NOT NULL, pls TEXT NOT NULL, updated BIGINT NOT NULL)""")
        c.commit()
        return
    c.execute("PRAGMA journal_mode=WAL")
    c.execute("""CREATE TABLE IF NOT EXISTS users(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        pw TEXT NOT NULL,
        created INTEGER NOT NULL,
        display TEXT,
        avatar TEXT,
        sver INTEGER NOT NULL DEFAULT 0)""")
    cols = {r[1] for r in c.execute("PRAGMA table_info(users)").fetchall()}
    for col, ddl in (("display", "TEXT"), ("avatar", "TEXT"), ("sver", "INTEGER NOT NULL DEFAULT 0")):
        if col not in cols:  # migrasi dari versi lama
            c.execute(f"ALTER TABLE users ADD COLUMN {col} {ddl}")
    c.execute("""CREATE TABLE IF NOT EXISTS identities(
        provider TEXT NOT NULL, sub TEXT NOT NULL, user_id INTEGER NOT NULL, email TEXT, label TEXT,
        PRIMARY KEY(provider, sub))""")
    c.execute("""CREATE TABLE IF NOT EXISTS userdata(
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        favs TEXT NOT NULL, pls TEXT NOT NULL, updated INTEGER NOT NULL)""")


def _is_dup(e):
    t = str(e).lower()
    return isinstance(e, sqlite3.IntegrityError) or "23505" in t or "unique" in t or "duplicate" in t


_fails = {}  # percobaan masuk yang gagal: (ip, nama) -> (jumlah, waktu pertama)


def _locked(key):
    rec = _fails.get(key)
    if not rec:
        return False
    if time.time() - rec[1] > 600:
        _fails.pop(key, None)
        return False
    return rec[0] >= 6


def _note_fail(key):
    n, t0 = _fails.get(key, (0, time.time()))
    if time.time() - t0 > 600:
        n, t0 = 0, time.time()
    if len(_fails) > 2000:
        _fails.clear()
    _fails[key] = (n + 1, t0)


def _current_user():
    uid = session.get("uid")
    if not uid:
        return None
    with closing(_db()) as c:
        row = c.execute("SELECT id, name, display, avatar, pw, sver, created FROM users WHERE id=?", (uid,)).fetchone()
    if not row or row["sver"] != session.get("sv", 0):  # "keluar dari semua perangkat" menaikkan sver
        return None
    return row


def _login_session(uid, sver=0):
    session.clear()
    session["uid"] = uid
    session["sv"] = sver
    session.permanent = True


def _user_json(u):
    return {"name": u["name"], "display": u["display"] or u["name"], "avatar": u["avatar"] or ""}


@app.route("/api/auth/me")
def auth_me():
    u = _current_user()
    return jsonify(user=_user_json(u) if u else None, invite=bool(INVITE),
                   providers={k: bool(_provider(k)) for k in PROVIDERS})


@app.route("/api/auth/register", methods=["POST"])
def auth_register():
    b = request.get_json(silent=True) or {}
    name, pw = str(b.get("username", "")).strip(), str(b.get("password", ""))
    if not USER_RE.match(name):
        return jsonify(error="Nama pengguna 3-24 karakter: huruf, angka, titik, garis bawah, atau strip."), 400
    if not 6 <= len(pw) <= 100:
        return jsonify(error="Kata sandi minimal 6 karakter."), 400
    if INVITE and not secrets.compare_digest(str(b.get("code", "")).encode(), INVITE.encode()):
        return jsonify(error="Kode undangan salah."), 403
    try:
        with closing(_db()) as c:
            uid = c.insert_id("INSERT INTO users(name, pw, created) VALUES(?,?,?)",
                              (name, generate_password_hash(pw, method=PW_METHOD), int(time.time())))
            c.commit()
    except Exception as e:
        if _is_dup(e):
            return jsonify(error="Nama pengguna itu sudah dipakai."), 409
        raise
    _login_session(uid, 0)
    return jsonify(user={"name": name, "display": name, "avatar": ""})


@app.route("/api/auth/login", methods=["POST"])
def auth_login():
    b = request.get_json(silent=True) or {}
    name, pw = str(b.get("username", "")).strip()[:40], str(b.get("password", ""))[:200]
    key = (request.remote_addr or "?", name.lower())
    if _locked(key):
        return jsonify(error="Terlalu banyak percobaan. Coba lagi sekitar 10 menit."), 429
    with closing(_db()) as c:
        row = c.execute("SELECT id, name, pw, sver, display, avatar FROM users WHERE lower(name)=lower(?)", (name,)).fetchone()
    if not row or not row["pw"] or not check_password_hash(row["pw"], pw):
        _note_fail(key)
        return jsonify(error="Nama pengguna atau kata sandi salah."), 401
    _fails.pop(key, None)
    _login_session(row["id"], row["sver"])
    return jsonify(user=_user_json(row))


@app.route("/api/auth/logout", methods=["POST"])
def auth_logout():
    session.clear()
    return jsonify(ok=True)


def _s(v, n):
    return str(v if v is not None else "")[:n]


def _clean_track(t):
    if not isinstance(t, dict):
        return None
    vid = t.get("videoId")
    if not isinstance(vid, str) or not VID_RE.match(vid):
        return None
    return {"videoId": vid, "title": _s(t.get("title"), 200), "artist": _s(t.get("artist"), 200),
            "thumb": _s(t.get("thumb"), 600), "dur": _s(t.get("dur"), 12), "vtype": _s(t.get("vtype"), 40)}


def _clean_tracks(lst, limit):
    out, seen = [], set()
    for t in (lst if isinstance(lst, list) else [])[: limit * 2]:
        c = _clean_track(t)
        if c and c["videoId"] not in seen:
            seen.add(c["videoId"])
            out.append(c)
            if len(out) >= limit:
                break
    return out


def _clean_pls(lst):
    out, ids = [], set()
    for p in (lst if isinstance(lst, list) else [])[:300]:
        if not isinstance(p, dict):
            continue
        pid = _s(p.get("id"), 40)
        if not pid or pid in ids:
            continue
        ids.add(pid)
        out.append({"id": pid, "name": _s(p.get("name"), 60) or "Playlist", "tracks": _clean_tracks(p.get("tracks"), 2000)})
    return out


@app.route("/api/userdata", methods=["GET", "PUT"])
def userdata():
    u = _current_user()
    if not u:
        return jsonify(error="Belum masuk."), 401
    if request.method == "GET":
        with closing(_db()) as c:
            row = c.execute("SELECT favs, pls, updated FROM userdata WHERE user_id=?", (u["id"],)).fetchone()
        if not row:
            return jsonify(favs=[], pls=[], updated=0)
        return jsonify(favs=json.loads(row["favs"]), pls=json.loads(row["pls"]), updated=row["updated"])

    b = request.get_json(silent=True)
    if not isinstance(b, dict):
        return jsonify(error="Data tidak valid."), 400
    favs, pls = _clean_tracks(b.get("favs"), 5000), _clean_pls(b.get("pls"))
    base = b.get("base")
    conn = _db()
    try:
        conn.begin()
        row = conn.execute("SELECT favs, pls, updated FROM userdata WHERE user_id=?" + (" FOR UPDATE" if USE_PG else ""),
                           (u["id"],)).fetchone()
        cur = row["updated"] if row else 0
        if base is not None and cur and base != cur:  # perangkat lain sudah menyimpan lebih baru
            conn.rollback()
            return jsonify(error="Data di server lebih baru.", favs=json.loads(row["favs"]),
                           pls=json.loads(row["pls"]), updated=cur), 409
        new = max(int(time.time() * 1000), cur + 1)
        conn.execute("""INSERT INTO userdata(user_id, favs, pls, updated) VALUES(?,?,?,?)
                        ON CONFLICT(user_id) DO UPDATE SET favs=excluded.favs, pls=excluded.pls, updated=excluded.updated""",
                     (u["id"], json.dumps(favs, ensure_ascii=False), json.dumps(pls, ensure_ascii=False), new))
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    return jsonify(ok=True, updated=new)


# ---------------------------------------------------------------------------
# Masuk dengan Google (OAuth 2.0 authorization code, dari sisi server)
# Isi lewat variabel lingkungan (lihat README):
#   LURA_GOOGLE_ID / LURA_GOOGLE_SECRET   (boleh ditaruh di file lura.env di samping app.py)
#   LURA_BASE_URL (opsional, mis. http://localhost:5000) = alamat yang didaftarkan di Google
# ---------------------------------------------------------------------------
PROVIDERS = {
    "google": {
        "label": "Google", "env": ("LURA_GOOGLE_ID", "LURA_GOOGLE_SECRET"),
        "auth": "https://accounts.google.com/o/oauth2/v2/auth",
        "token": "https://oauth2.googleapis.com/token",
        "info": "https://openidconnect.googleapis.com/v1/userinfo",
        "scope": "openid profile email",
    },
}


def _provider(name):
    cfg = PROVIDERS.get(name)
    if not cfg:
        return None
    cid, secret = (os.environ.get(k, "").strip() for k in cfg["env"])
    return dict(cfg, id=cid, secret=secret) if cid and secret else None


def _base_url():
    return os.environ.get("LURA_BASE_URL", "").strip().rstrip("/") or request.host_url.rstrip("/")


def _back(kind, msg):
    return redirect("/?" + urlencode({"auth": kind, "msg": msg}) + "#/account")


def _oauth_profile(name, cfg, code, redirect_uri):
    tok = requests.post(cfg["token"], data={
        "code": code, "client_id": cfg["id"], "client_secret": cfg["secret"],
        "redirect_uri": redirect_uri, "grant_type": "authorization_code"}, timeout=12)
    tok.raise_for_status()
    access = tok.json()["access_token"]
    j = requests.get(cfg["info"], headers={"Authorization": "Bearer " + access}, timeout=12).json()
    return {"sub": str(j["sub"]), "name": j.get("name") or j.get("given_name") or "",
            "avatar": j.get("picture") or "", "email": j.get("email") or ""}


def _unique_username(c, display):
    base = re.sub(r"[^A-Za-z0-9._-]+", "_", display).strip("._-")[:18] or "pengguna"
    if len(base) < 3:
        base += "_user"
    cand = base
    while c.execute("SELECT 1 FROM users WHERE lower(name)=lower(?)", (cand,)).fetchone():
        cand = f"{base[:18]}{secrets.randbelow(9000) + 1000}"
    return cand


@app.route("/api/auth/start/<prov>")
def oauth_start(prov):
    cfg = _provider(prov)
    if not cfg:
        label = PROVIDERS.get(prov, {}).get("label", prov)
        return _back("err", f"Masuk dengan {label} belum disiapkan di server. Lihat README bagian Login Google.")
    mode = "link" if request.args.get("mode") == "link" and _current_user() else "login"
    state = secrets.token_urlsafe(24)
    session["oauth"] = {"s": state, "p": prov, "m": mode, "t": int(time.time())}
    params = {"client_id": cfg["id"], "redirect_uri": f"{_base_url()}/api/auth/callback/{prov}",
              "response_type": "code", "scope": cfg["scope"], "state": state}
    if prov == "google":
        params["prompt"] = "select_account"  # selalu tampilkan pemilih akun: mudah ganti akun
    return redirect(cfg["auth"] + "?" + urlencode(params))


@app.route("/api/auth/callback/<prov>")
def oauth_callback(prov):
    cfg = _provider(prov)
    o = session.pop("oauth", None)
    if not cfg:
        return _back("err", "Masuk dengan akun luar belum disiapkan di server.")
    if request.args.get("error") or not request.args.get("code"):
        return _back("err", "Masuk dibatalkan.")
    if (not o or o.get("p") != prov or time.time() - o.get("t", 0) > 600
            or not secrets.compare_digest(str(o.get("s", "")), request.args.get("state", ""))):
        return _back("err", "Sesi masuk kedaluwarsa. Coba lagi. (Buka LURA lewat alamat yang sama dengan yang didaftarkan.)")
    try:
        info = _oauth_profile(prov, cfg, request.args["code"], f"{_base_url()}/api/auth/callback/{prov}")
    except Exception:
        return _back("err", f"Gagal menghubungi {cfg['label']}. Periksa Client ID/Secret dan alamat callback.")
    label = cfg["label"]
    cur = _current_user()
    with closing(_db()) as c:
        ident = c.execute("SELECT user_id FROM identities WHERE provider=? AND sub=?", (prov, info["sub"])).fetchone()
        if o["m"] == "link" and cur:
            if ident and ident["user_id"] != cur["id"]:
                return _back("err", f"Akun {label} itu sudah terhubung ke akun LURA lain.")
            c.begin()
            if not ident:
                c.execute("INSERT INTO identities(provider, sub, user_id, email, label) VALUES(?,?,?,?,?)",
                          (prov, info["sub"], cur["id"], info["email"], info["name"]))
            if info["avatar"] and not cur["avatar"]:
                c.execute("UPDATE users SET avatar=? WHERE id=?", (info["avatar"], cur["id"]))
            c.commit()
            return _back("ok", f"Akun {label} terhubung.")
        row = None
        if ident:
            row = c.execute("SELECT id, sver, avatar FROM users WHERE id=?", (ident["user_id"],)).fetchone()
            if not row:  # sisa identitas dari akun yang sudah dihapus
                c.execute("DELETE FROM identities WHERE provider=? AND sub=?", (prov, info["sub"]))
                ident = None
        if ident:
            if row and info["avatar"] and not row["avatar"]:
                c.execute("UPDATE users SET avatar=? WHERE id=?", (info["avatar"], row["id"]))
                c.commit()
            msg = f"Masuk dengan {label}."
        else:
            display = (info["name"] or "Pengguna")[:40]
            c.begin()
            new_id = c.insert_id("INSERT INTO users(name, pw, created, display, avatar) VALUES(?,?,?,?,?)",
                                 (_unique_username(c, display), "", int(time.time()), display, info["avatar"]))
            c.execute("INSERT INTO identities(provider, sub, user_id, email, label) VALUES(?,?,?,?,?)",
                      (prov, info["sub"], new_id, info["email"], info["name"]))
            c.commit()
            row = {"id": new_id, "sver": 0}
            msg = f"Akun dibuat dengan {label}."
    _login_session(row["id"], row["sver"])
    return _back("ok", msg)


# ---------------------------------------------------------------------------
# Pengaturan akun: profil, kata sandi, akun tertaut, sesi, hapus akun
# ---------------------------------------------------------------------------
def _need_user():
    u = _current_user()
    return (u, None) if u else (None, (jsonify(error="Belum masuk."), 401))


@app.route("/api/account")
def account_info():
    u, bad = _need_user()
    if bad:
        return bad
    with closing(_db()) as c:
        ids = [i for i in c.execute("SELECT provider, email, label FROM identities WHERE user_id=?", (u["id"],)).fetchall()
               if i["provider"] in PROVIDERS]
    return jsonify(user=_user_json(u), hasPassword=bool(u["pw"]), created=u["created"],
                   identities=[{"provider": i["provider"], "email": i["email"] or "", "label": i["label"] or ""} for i in ids])


@app.route("/api/account/profile", methods=["POST"])
def account_profile():
    u, bad = _need_user()
    if bad:
        return bad
    display = re.sub(r"\s+", " ", str((request.get_json(silent=True) or {}).get("display", ""))).strip()
    if not 1 <= len(display) <= 40 or any(ord(ch) < 32 for ch in display):
        return jsonify(error="Nama harus 1-40 karakter."), 400
    with closing(_db()) as c:
        c.execute("UPDATE users SET display=? WHERE id=?", (display, u["id"]))
        c.commit()
    return jsonify(user={"name": u["name"], "display": display, "avatar": u["avatar"] or ""})


@app.route("/api/account/password", methods=["POST"])
def account_password():
    u, bad = _need_user()
    if bad:
        return bad
    b = request.get_json(silent=True) or {}
    new = str(b.get("new", ""))
    if not 6 <= len(new) <= 100:
        return jsonify(error="Kata sandi baru minimal 6 karakter."), 400
    if u["pw"]:
        key = (request.remote_addr or "?", f"pw:{u['id']}")
        if _locked(key):
            return jsonify(error="Terlalu banyak percobaan. Coba lagi sekitar 10 menit."), 429
        if not check_password_hash(u["pw"], str(b.get("current", ""))[:200]):
            _note_fail(key)
            return jsonify(error="Kata sandi saat ini salah."), 403
    with closing(_db()) as c:  # sesi di perangkat lain dicabut; sesi ini dilanjutkan
        c.execute("UPDATE users SET pw=?, sver=sver+1 WHERE id=?", (generate_password_hash(new, method=PW_METHOD), u["id"]))
        c.commit()
    _login_session(u["id"], u["sver"] + 1)
    return jsonify(ok=True)


@app.route("/api/account/signout-all", methods=["POST"])
def account_signout_all():
    u, bad = _need_user()
    if bad:
        return bad
    with closing(_db()) as c:
        c.execute("UPDATE users SET sver=sver+1 WHERE id=?", (u["id"],))
        c.commit()
    _login_session(u["id"], u["sver"] + 1)
    return jsonify(ok=True)


@app.route("/api/account/unlink", methods=["POST"])
def account_unlink():
    u, bad = _need_user()
    if bad:
        return bad
    prov = str((request.get_json(silent=True) or {}).get("provider", ""))
    with closing(_db()) as c:
        n = c.execute("SELECT COUNT(*) AS n FROM identities WHERE user_id=?", (u["id"],)).fetchone()["n"]
        has = c.execute("SELECT 1 FROM identities WHERE user_id=? AND provider=?", (u["id"], prov)).fetchone()
        if not has:
            return jsonify(error="Akun itu tidak terhubung."), 404
        if not u["pw"] and n <= 1:
            return jsonify(error="Atur kata sandi dulu, supaya Anda tetap bisa masuk setelah memutuskan akun ini."), 400
        c.execute("DELETE FROM identities WHERE user_id=? AND provider=?", (u["id"], prov))
        c.commit()
    return jsonify(ok=True)


@app.route("/api/account/delete", methods=["POST"])
def account_delete():
    u, bad = _need_user()
    if bad:
        return bad
    if str((request.get_json(silent=True) or {}).get("confirm", "")).strip().lower() != u["name"].lower():
        return jsonify(error="Nama pengguna konfirmasi tidak cocok."), 400
    with closing(_db()) as c:
        c.begin()
        for q in ("DELETE FROM userdata WHERE user_id=?", "DELETE FROM identities WHERE user_id=?", "DELETE FROM users WHERE id=?"):
            c.execute(q, (u["id"],))
        c.commit()
    session.clear()
    return jsonify(ok=True)


# ---------------------------------------------------------------------------
# Audio langsung (opsional, butuh yt-dlp). Hanya untuk pemakaian pribadi.
# Server mengambil alamat audio lalu meneruskannya (proxy) ke browser,
# lengkap dengan dukungan seek (Range).
# ---------------------------------------------------------------------------
VID_RE = re.compile(r"^[A-Za-z0-9_-]{6,20}$")
MIME = {"m4a": "audio/mp4", "mp4": "audio/mp4", "webm": "audio/webm", "opus": "audio/ogg"}
_stream_cache = {}


def _ydl_opts(fast=False):
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "skip_download": True,
        "format": "bestaudio[ext=m4a]/bestaudio/best",
    }
    # yt-dlp terbaru butuh runtime JavaScript untuk YouTube (deno atau node)
    if not shutil.which("deno") and shutil.which("node"):
        opts["js_runtimes"] = {"node": {}}
    if fast:  # klien tanpa tantangan JavaScript: jauh lebih cepat di HP
        opts["extractor_args"] = {"youtube": {"player_client": ["android_vr"]}}
    return opts


STREAM_TTL = 4 * 3600  # alamat audio YouTube berlaku sekitar 6 jam
_extract_pool = cf.ThreadPoolExecutor(2, thread_name_prefix="lura-ydl")
_ydl_local = threading.local()  # YoutubeDL dipakai ulang per thread, bukan dibuat tiap lagu
_inflight = {}
_inflight_lock = threading.Lock()
_diag = {"fast_fail": 0, "fast_off": False, "recent": collections.deque(maxlen=12)}


def _run_extract(vid, fast):
    attr = "fast" if fast else "std"
    ydl = getattr(_ydl_local, attr, None)
    if ydl is None:
        ydl = yt_dlp.YoutubeDL(_ydl_opts(fast))
        setattr(_ydl_local, attr, ydl)
    info = ydl.extract_info(f"https://www.youtube.com/watch?v={vid}", download=False)
    return {
        "url": info["url"],
        "headers": dict(info.get("http_headers") or {}),
        "ext": info.get("ext", "m4a"),
    }


def _url_ok(data):
    """Pastikan alamat audio benar-benar bisa dibuka sebelum dipakai."""
    try:
        h = dict(data["headers"])
        h["Range"] = "bytes=0-1"
        r = requests.get(data["url"], headers=h, stream=True, timeout=8)
        ok = r.status_code in (200, 206)
        r.close()
        return ok
    except Exception:
        return False


def _extract(vid, std_only=False):
    t0 = time.time()
    data, route, err = None, "biasa", ""
    if not _diag["fast_off"] and not std_only:
        try:
            data = _run_extract(vid, True)
            if not _url_ok(data):
                raise RuntimeError("alamat ditolak")
            route = "cepat"
        except Exception as e:  # jalur cepat gagal -> jalur biasa
            data, err = None, str(e)[:80]
            _diag["fast_fail"] += 1
            if _diag["fast_fail"] >= 3:  # gagal 3x berturut-turut: matikan sampai server dimulai ulang
                _diag["fast_off"] = True
    if data is None:
        data = _run_extract(vid, False)
    data["route"] = route
    took = time.time() - t0
    if len(_stream_cache) > 200:
        _stream_cache.clear()
    _stream_cache[vid] = (time.time(), data)
    _diag["recent"].append({"id": vid, "detik": round(took, 1), "jalur": route, "jalur_cepat_error": err})
    print(f"[LURA] audio {vid} siap dalam {took:.1f} detik (jalur {route})", flush=True)
    return data


def _stream_future(vid):
    """Ambil alamat audio; permintaan ganda untuk lagu yang sama digabung jadi satu."""
    hit = _stream_cache.get(vid)
    if hit and time.time() - hit[0] < STREAM_TTL:
        f = cf.Future()
        f.set_result(hit[1])
        return f
    with _inflight_lock:
        f = _inflight.get(vid)
        if f is None:
            f = _extract_pool.submit(_extract, vid)
            _inflight[vid] = f
            f.add_done_callback(lambda _f, v=vid: _inflight.pop(v, None))
        return f


_last_err = {}


def _stream_info(vid):
    try:
        return _stream_future(vid).result(timeout=90)
    except Exception as e:
        _last_err[vid] = str(e).replace("\n", " ")[:200]
        raise


@app.route("/api/prefetch/<vid>")
def prefetch(vid):
    """Siapkan alamat audio lagu berikutnya di latar belakang (tidak ditunggu)."""
    if yt_dlp is None or not VID_RE.match(vid):
        return jsonify(ok=False), 400
    _stream_future(vid)
    return jsonify(ok=True), 202


@app.route("/api/diag")
def diag():
    ver = None
    if yt_dlp is not None:
        try:
            ver = yt_dlp.version.__version__
        except Exception:
            pass
    return jsonify(
        yt_dlp=ver, node=shutil.which("node"), deno=shutil.which("deno"),
        jalur_cepat_nonaktif=_diag["fast_off"], gagal_beruntun=_diag["fast_fail"],
        cache=len(_stream_cache), terakhir=list(_diag["recent"]),
    )


@app.route("/api/capabilities")
def capabilities():
    return jsonify(ytdlp=yt_dlp is not None)


CHUNK = 4 * 1024 * 1024  # YouTube sering menolak rentang besar/terbuka pada alamat dari klien cepat


def _clamp_range(rng):
    rng = rng or "bytes=0-"
    m = re.match(r"bytes=(\d*)-(\d*)$", rng)
    if not m or m.group(1) == "":
        return rng
    start = int(m.group(1))
    upper = start + CHUNK - 1
    end = upper if m.group(2) == "" else min(int(m.group(2)), upper)
    return f"bytes={start}-{end}"


def _open_upstream(data, rng):
    headers = dict(data["headers"])
    headers["Range"] = _clamp_range(rng)
    return requests.get(data["url"], headers=headers, stream=True, timeout=20)


@app.route("/api/why/<vid>")
def why(vid):
    """Alasan gagal terakhir untuk sebuah lagu (tanpa mengulang ekstraksi)."""
    return jsonify(error=_last_err.get(vid))


@app.route("/api/audio/<vid>")
def audio(vid):
    if yt_dlp is None:
        return jsonify(error="yt-dlp belum terpasang"), 501
    if not VID_RE.match(vid):
        return jsonify(error="id video tidak valid"), 400
    rng = request.headers.get("Range")
    data = _stream_info(vid)
    up = _open_upstream(data, rng)
    if up.status_code >= 400 and data.get("route") == "cepat":
        # jalur cepat ditolak saat dipakai -> catat, lalu ulangi sekali dengan jalur biasa
        up.close()
        _stream_cache.pop(vid, None)
        _diag["fast_fail"] += 1
        if _diag["fast_fail"] >= 3:
            _diag["fast_off"] = True
        data = _extract_pool.submit(_extract, vid, True).result(timeout=90)
        up = _open_upstream(data, rng)
    if up.status_code >= 400:
        _stream_cache.pop(vid, None)
        up.close()
        msg = f"sumber menolak ({up.status_code})"
        _last_err[vid] = msg
        return jsonify(error=msg), 502
    if data.get("route") == "cepat":
        _diag["fast_fail"] = 0
    _last_err.pop(vid, None)
    out = {
        "Accept-Ranges": "bytes",
        "Content-Type": up.headers.get("Content-Type") or MIME.get(data["ext"], "audio/mp4"),
    }
    for h in ("Content-Length", "Content-Range"):
        if h in up.headers:
            out[h] = up.headers[h]

    def gen():
        try:
            for chunk in up.iter_content(64 * 1024):
                yield chunk
        finally:
            up.close()

    return Response(stream_with_context(gen()), status=up.status_code, headers=out)


# ---------------------------------------------------------------------------
# Terjemahan lirik (endpoint publik Google Translate, tanpa kunci API)
# ---------------------------------------------------------------------------
GT_URL = "https://translate.googleapis.com/translate_a/single"


def _gt(text, target):
    r = requests.post(
        GT_URL,
        params={"client": "gtx", "sl": "auto", "tl": target, "dt": "t"},
        data={"q": text},
        headers={"User-Agent": "Mozilla/5.0"},
        timeout=12,
    )
    r.raise_for_status()
    d = r.json()
    out = "".join(seg[0] for seg in (d[0] or []) if seg and seg[0])
    return out, (d[2] if len(d) > 2 else None)


@cached(3600)
def _translate(lines, target):
    idx = [i for i, t in enumerate(lines) if t.strip()]
    texts = [lines[i].strip() for i in idx]
    result = [""] * len(lines)
    chunks, cur, size = [], [], 0
    for k, t in enumerate(texts):
        if cur and size + len(t) > 3500:
            chunks.append(cur)
            cur, size = [], 0
        cur.append(k)
        size += len(t) + 1
    if cur:
        chunks.append(cur)
    lang = None
    for ch in chunks:
        out, lg = _gt("\n".join(texts[k] for k in ch), target)
        lang = lang or lg
        if lang == target:  # sudah berbahasa target, tidak perlu diterjemahkan
            return {"lang": lang, "lines": None}
        parts = out.split("\n")
        if len(parts) != len(ch):  # jumlah baris tidak cocok -> terjemahkan per baris
            with ThreadPoolExecutor(6) as ex:
                parts = [p for p, _ in ex.map(lambda k: _gt(texts[k], target), ch)]
        for k, p in zip(ch, parts):
            result[idx[k]] = p.strip()
    return {"lang": lang, "lines": result}


@app.route("/api/translate", methods=["POST"])
def translate():
    body = request.get_json(silent=True) or {}
    lines = tuple(str(x)[:300] for x in (body.get("lines") or [])[:400])
    target = str(body.get("target") or "id")
    if not re.fullmatch(r"[a-z]{2,3}(-[A-Za-z]{2,4})?", target):
        target = "id"
    if not any(x.strip() for x in lines):
        return jsonify(lang=None, lines=None)
    return jsonify(_translate(lines, target))


# ---------------------------------------------------------------------------
# Impor playlist Spotify: daftar lagu (judul + artis) dicocokkan ke YouTube Music
# ---------------------------------------------------------------------------
STOP = {"official", "audio", "video", "lyrics", "lyric", "lirik", "feat", "ft", "featuring",
        "remastered", "remaster", "version", "live", "mv", "hd", "clip", "with", "the"}


def _tokens(text):
    text = re.sub(r"\(.*?\)|\[.*?\]", " ", (text or "").lower())
    return {w for w in re.findall(r"[^\W_]+", text) if w not in STOP}


def _track_of(r):
    thumbs = r.get("thumbnails") or []
    return {
        "videoId": r["videoId"],
        "title": r.get("title", ""),
        "artist": ", ".join(a.get("name", "") for a in (r.get("artists") or []) if a.get("name")),
        "thumb": thumbs[-1]["url"] if thumbs else "",
        "dur": r.get("duration") or "",
    }


def _score(title, artist, dur, r):
    tt = _tokens(title)
    rtitle = _tokens(r.get("title", ""))
    if tt and len(tt & rtitle) / len(tt) < 0.5:  # judul harus mirip, bukan sekadar artis yang sama
        return 0.0
    q = tt | _tokens(artist)
    rt = rtitle | _tokens(" ".join(a.get("name", "") for a in (r.get("artists") or [])))
    if not q:
        return 0.0
    score = len(q & rt) / len(q)
    ds = r.get("duration_seconds")
    if dur and ds:
        diff = abs(ds - dur)
        score += 0.25 if diff <= 4 else (0.1 if diff <= 10 else -0.2)
    return score


@cached(3600)
def _match_one(title, artist, dur):
    best, best_score = None, 0.0
    for flt in ("songs", "videos"):
        try:
            found = yt.search(f"{title} {artist}".strip(), filter=flt, limit=5)
        except Exception:
            found = []
        for r in found:
            if not r.get("videoId"):
                continue
            sc = _score(title, artist, dur, r)
            if sc > best_score:
                best, best_score = r, sc
        if best_score >= 0.6:
            break
    return {"match": _track_of(best) if best and best_score >= 0.5 else None}


@app.route("/api/match", methods=["POST"])
def match():
    items = (request.get_json(silent=True) or {}).get("items") or []
    items = items[:25]

    def run(it):
        try:
            dur = int(float(it.get("dur") or 0))
        except (TypeError, ValueError):
            dur = 0
        return _match_one(str(it.get("title", ""))[:150], str(it.get("artist", ""))[:120], dur)

    with cf.ThreadPoolExecutor(4) as ex:
        return jsonify(results=list(ex.map(run, items)))


SP_RE = re.compile(r"(?:open\.spotify\.com/(?:intl-[a-z]{2}/)?playlist/|spotify:playlist:)([A-Za-z0-9]{10,30})")


def _walk(o):
    if isinstance(o, dict):
        yield o
        for v in o.values():
            yield from _walk(v)
    elif isinstance(o, list):
        for v in o:
            yield from _walk(v)


@app.route("/api/spotify")
def spotify():
    """Ambil daftar lagu dari tautan playlist Spotify PUBLIK (halaman embed, tidak resmi)."""
    m = SP_RE.search(request.args.get("url", ""))
    if not m:
        return jsonify(error="Tautan playlist Spotify tidak dikenali"), 400
    r = requests.get(
        f"https://open.spotify.com/embed/playlist/{m.group(1)}",
        headers={"User-Agent": "Mozilla/5.0", "Accept-Language": "en"}, timeout=12,
    )
    if not r.ok:
        return jsonify(error=f"Spotify menolak permintaan ({r.status_code}). Pastikan playlist publik."), 502
    blob = re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', r.text, re.S)
    if not blob:
        return jsonify(error="Format halaman Spotify berubah, tautan tidak bisa dibaca."), 502
    data = json.loads(blob.group(1))
    tracks, name = [], None
    for node in _walk(data):
        tl = node.get("trackList")
        if isinstance(tl, list) and tl:
            for t in tl:
                if isinstance(t, dict) and t.get("title"):
                    tracks.append({
                        "title": str(t["title"]).replace("\xa0", " "),
                        "artist": str(t.get("subtitle") or "").replace("\xa0", " "),
                        "dur": int((t.get("duration") or 0) / 1000),
                    })
            name = node.get("name") or node.get("title")
            break
    if not tracks:
        return jsonify(error="Tidak ada lagu yang terbaca dari tautan itu."), 502
    return jsonify(name=name or "Playlist Spotify", tracks=tracks, truncated=len(tracks) >= 100)


FILTERS = {"songs", "videos", "albums", "artists", "playlists"}


@cached(120)
def _search(q, f):
    return yt.search(q, filter=f or None, limit=30)


@app.route("/api/search")
def search():
    q = request.args.get("q", "").strip()
    f = request.args.get("filter", "")
    if not q:
        return jsonify([])
    return jsonify(_search(q, f if f in FILTERS else ""))


@app.route("/api/suggest")
def suggest():
    q = request.args.get("q", "").strip()
    return jsonify(yt.get_search_suggestions(q) if q else [])


@cached(600)
def _home():
    try:
        sections = yt.get_home(limit=4)
        if sections:
            return {"sections": sections}
    except Exception:
        pass
    charts = yt.get_charts("ID")
    sections = []
    for key, title in (("songs", "Lagu teratas"), ("videos", "Video teratas"),
                       ("artists", "Artis teratas"), ("trending", "Sedang tren")):
        block = charts.get(key)
        items = block.get("items") if isinstance(block, dict) else block
        if items:
            sections.append({"title": title, "contents": items})
    return {"sections": sections}


@app.route("/api/home")
def home():
    return jsonify(_home())


DEFAULT_RECS = [
    ("Hits Indonesia", "top hits indonesia"),
    ("Santai", "lagu santai chill"),
    ("Semangat olahraga", "workout semangat"),
    ("Fokus belajar", "fokus belajar instrumental"),
]


@cached(900)
def _recommend(seeds):
    """Rekomendasi playlist: artis favorit pengguna + pilihan umum (dicari paralel)."""
    jobs = [(f"Karena Anda suka {sd}", f"{sd} playlist") for sd in seeds]
    jobs += [(f"Pilihan LURA: {lb}", q) for lb, q in DEFAULT_RECS[: max(0, 4 - len(seeds)) + 1]]

    def run(job):
        try:
            return yt.search(job[1], filter="playlists", limit=10)
        except Exception:
            return []

    with cf.ThreadPoolExecutor(5) as ex:
        results = list(ex.map(run, jobs))
    sections = [{"title": j[0], "contents": r} for j, r in zip(jobs, results) if r]
    return {"sections": sections[:4]}


@app.route("/api/recommend")
def recommend():
    seeds = tuple(x.strip() for x in request.args.get("seeds", "").split("|") if x.strip())[:3]
    return jsonify(_recommend(seeds))


@cached(600)
def _album(bid):
    return yt.get_album(bid)


@app.route("/api/album/<bid>")
def album(bid):
    return jsonify(_album(bid))


@cached(600)
def _artist(cid):
    return yt.get_artist(cid)


@app.route("/api/artist/<cid>")
def artist(cid):
    return jsonify(_artist(cid))


@cached(600)
def _playlist(pid):
    return yt.get_playlist(pid, limit=100)


@app.route("/api/playlist/<pid>")
def playlist(pid):
    return jsonify(_playlist(pid))


@cached(600)
def _watch(vid):
    return yt.get_watch_playlist(videoId=vid, limit=25)


@app.route("/api/watch/<vid>")
def watch(vid):
    return jsonify(_watch(vid))


def _field(obj, name, default=None):
    return obj.get(name, default) if isinstance(obj, dict) else getattr(obj, name, default)


@cached(1800)
def _lyrics(bid):
    """Lirik dari YouTube Music; bila tersedia, lengkap dengan penanda waktu (ms)."""
    try:
        res = yt.get_lyrics(bid, timestamps=True)
    except TypeError:  # ytmusicapi lama tanpa parameter timestamps
        res = yt.get_lyrics(bid)
    if not res:
        return {"lyrics": None, "lines": None}
    body, source = res.get("lyrics"), res.get("source")
    if isinstance(body, list):
        lines = [{"t": int(_field(x, "start_time", 0) or 0), "text": _field(x, "text", "") or ""} for x in body]
        return {"lyrics": "\n".join(x["text"] for x in lines), "lines": lines, "source": source, "synced": True}
    return {"lyrics": body, "lines": None, "source": source, "synced": False}


@app.route("/api/lyrics/<bid>")
def lyrics(bid):
    data = dict(_lyrics(bid))
    try:
        dur = int(request.args.get("dur") or 0)
    except ValueError:
        dur = 0
    lines = data.get("lines")
    if lines and dur:
        # penanda waktu yang melewati durasi lagu / baru mulai di tengah lagu = kemungkinan versi lain
        if lines[-1]["t"] / 1000 > dur + 8 or lines[0]["t"] / 1000 > dur * 0.6:
            data["suspect"] = True
    return jsonify(data)


# Cadangan: lirik berpenanda waktu dari LRCLIB (gratis, tanpa kunci API)
LRC_TS = re.compile(r"\[(\d+):(\d+(?:\.\d+)?)\]")


def _parse_lrc(text):
    lines = []
    for raw in text.splitlines():
        stamps = LRC_TS.findall(raw)
        if not stamps:
            continue
        content = LRC_TS.sub("", raw).strip()
        for m, sec in stamps:
            lines.append({"t": int((int(m) * 60 + float(sec)) * 1000), "text": content})
    lines.sort(key=lambda x: x["t"])
    return lines


def _lrc_pack(item):
    lines = _parse_lrc(item["syncedLyrics"])
    if not lines:
        return None
    return {"lines": lines, "lyrics": "\n".join(x["text"] for x in lines), "source": "LRCLIB", "synced": True}


@cached(3600)
def _lrclib(title, artist, dur):
    headers = {"User-Agent": "LURA personal music player"}
    if dur:  # pencocokan persis berdasarkan judul + artis + durasi
        try:
            r = requests.get(
                "https://lrclib.net/api/get",
                params={"track_name": title, "artist_name": artist, "duration": dur},
                headers=headers, timeout=8,
            )
            if r.ok:
                it = r.json()
                if it.get("syncedLyrics") and abs((it.get("duration") or 0) - dur) <= 3:
                    out = _lrc_pack(it)
                    if out:
                        return out
        except Exception:
            pass
    tt = _tokens(title)
    for params in ({"track_name": title, "artist_name": artist}, {"q": f"{artist} {title}".strip()}):
        try:
            r = requests.get("https://lrclib.net/api/search", params=params, headers=headers, timeout=8)
            items = r.json() if r.ok else []
        except Exception:
            continue
        cands = [i for i in items if i.get("syncedLyrics")]
        # judul harus mirip, supaya tidak mengambil lirik lagu lain dari artis yang sama
        cands = [i for i in cands if not tt or len(tt & _tokens(i.get("trackName", ""))) / len(tt) >= 0.5]
        if dur:  # versi dengan durasi jauh berbeda hampir pasti waktunya bergeser
            cands = [i for i in cands if abs((i.get("duration") or 0) - dur) <= 5]
            cands.sort(key=lambda i: abs((i.get("duration") or 0) - dur))
        for it in cands:
            out = _lrc_pack(it)
            if out:
                return out
    return {"lines": None, "lyrics": None}


@app.route("/api/lrc")
def lrc():
    title = request.args.get("title", "").strip()
    artist = request.args.get("artist", "").strip()
    try:
        dur = int(float(request.args.get("dur") or 0))
    except ValueError:
        dur = 0
    if not title:
        return jsonify({"lines": None, "lyrics": None})
    return jsonify(_lrclib(title, artist, dur))


# ---------------------------------------------------------------------------
# Lirik cerdas untuk lagu cover / live / akustik / remix / versi bukan rilisan asli.
# Urutan (versi lain): lirik YT Music video itu -> lirik YT Music "lagu asli"
# (dicari lewat judul saja, tanpa nama pengcover) -> LRCLIB -> lirik tanpa waktu.
# ---------------------------------------------------------------------------
LRC_HEADERS = {"User-Agent": "LURA personal music player"}
NOISE = {"official", "video", "music", "mv", "audio", "lyrics", "lyric", "lirik", "hd", "hq", "4k",
         "clip", "full", "cover", "covered", "live", "acoustic", "akustik", "remix", "karaoke",
         "version", "versi", "reprise", "slowed", "reverb", "sped", "up", "nightcore", "lagu",
         "by", "feat", "ft", "featuring", "session", "mashup", "medley"}
SEP_RE = re.compile(r"\s+[|/~\u2013\u2014-]+\s+")  # " - ", " | ", " / " (tidak memecah "Hati-Hati")
CUT_RE = re.compile(r"\s+(?:cover(?:ed)?(?:\s+by)?|ft\.?|feat\.?|featuring)\b.*$", re.I)
TAIL_RE = re.compile(r"(?:\s+(?:live|acoustic|akustik|karaoke|remix|lyrics?|lirik|official|audio|video|mv|hd|cover|version|versi))+$", re.I)
VARIANT_RE = re.compile(r"\b(cover|covered|live|acoustic|akustik|remix|karaoke|reprise|session|version|versi|"
                        r"slowed|reverb|sped up|nightcore|mashup|medley)\b", re.I)
SYNC_TOL = 0.25  # lirik berwaktu dari versi lain masih dipakai bila durasi selisih <= 25%


def _title_parts(title):
    """Bersihkan judul video: buang kurung, 'cover by ...', 'live', dll. 'Artis - Judul' jadi dua bagian."""
    t = re.sub(r"\(.*?\)|\[.*?\]|\{.*?\}", " ", title or "")
    parts = []
    for p in SEP_RE.split(t):
        p = p.strip()
        if re.match(r"^(cover|covered)\b", p, re.I):
            continue
        p = CUT_RE.sub("", p)
        p = TAIL_RE.sub("", p).strip(" -|/~\u2013\u2014\"'")
        words = re.findall(r"[^\W_]+", p.lower())
        if words and not all(w in NOISE for w in words):
            parts.append(re.sub(r"\s+", " ", p))
    return parts or [re.sub(r"\s+", " ", re.sub(r"\(.*?\)|\[.*?\]", " ", title or "")).strip() or (title or "")]


def _is_variant(title, vtype):
    return vtype == "MUSIC_VIDEO_TYPE_UGC" or bool(VARIANT_RE.search(title or ""))


def _title_match(ct, qt):
    """Judul kandidat (ct) harus hampir seluruhnya ada di judul video (qt), tapi bukan kebetulan satu kata."""
    if not ct or not qt:
        return False
    inter = len(ct & qt)
    return inter / len(ct) >= 0.75 and inter / len(qt) >= 0.4


def _timing_ok(lines, dur, strict=False):
    """Apakah penanda waktu lirik masuk akal untuk durasi lagu ini."""
    if not lines or not dur:
        return True
    first, last = lines[0]["t"] / 1000, lines[-1]["t"] / 1000
    if last > dur + (3 if strict else 8):
        return False
    if first > dur * (0.35 if strict else 0.6):
        return False
    if strict and last < dur * 0.45:  # lirik berhenti jauh sebelum lagu selesai
        return False
    return True


def _dur_close(d, dur, tol):
    return not d or not dur or abs(d - dur) <= dur * tol


def _finish(pack, kind, approx, warn=False):
    out = dict(pack)
    out.update(kind=kind, approx=bool(approx), synced=bool(out.get("synced") and out.get("lines")))
    if warn:
        out["warn"] = True
    return out


def _as_plain(pack):
    return {"lines": None, "lyrics": pack.get("lyrics"), "source": pack.get("source"),
            "synced": False, "match": pack.get("match")}


def _yt_lyrics_of(vid):
    """Lirik YouTube Music untuk satu videoId (atau None)."""
    try:
        bid = _watch(vid).get("lyrics")
        d = _lyrics(bid) if bid else None
    except Exception:
        return None
    return dict(d) if d and d.get("lyrics") else None


def _yt_original_candidates(vid, parts, qt, dur):
    """Cari rilisan lagu (kategori Songs) berdasarkan judul saja: biasanya itu versi asli."""
    found = []
    # gabungan dulu; kalau kosong coba tiap bagian sendiri (bisa jadi salah satunya nama channel pengcover)
    for q in [" ".join(parts)] + (parts if len(parts) > 1 else []):
        try:
            found = [r for r in yt.search(q, filter="songs", limit=8) if _title_match(_tokens(r.get("title")), qt)]
        except Exception:
            found = []
        if found:
            break
    scored = []
    for i, r in enumerate(found):
        v = r.get("videoId")
        if not v or v == vid or not _title_match(_tokens(r.get("title")), qt):
            continue
        names = ", ".join(a.get("name", "") for a in (r.get("artists") or []) if a.get("name"))
        sc = 1.0 - i * 0.02
        if _tokens(names) & qt:  # nama artis asli ikut tertulis di judul video ("Artis - Judul")
            sc += 0.5
        ds = r.get("duration_seconds") or 0
        if dur and ds:
            sc += 0.3 if abs(ds - dur) <= 3 else (0.15 if abs(ds - dur) <= 10 else 0)
        scored.append((sc, {"videoId": v, "title": r.get("title", ""), "artist": names, "dur": ds}))
    scored.sort(key=lambda x: -x[0])
    return [c for _, c in scored[:3]]


def _lrc_search(params):
    try:
        r = requests.get("https://lrclib.net/api/search", params=params, headers=LRC_HEADERS, timeout=8)
        data = r.json() if r.ok else []
        return data if isinstance(data, list) else []
    except Exception:
        return []


def _lrc_item_pack(it):
    match = {"title": it.get("trackName"), "artist": it.get("artistName"), "dur": int(it.get("duration") or 0)}
    if it.get("syncedLyrics"):
        p = _lrc_pack(it)
        if p:
            p["match"] = match
            return p
    if it.get("plainLyrics"):
        return {"lines": None, "lyrics": it["plainLyrics"].strip(), "source": "LRCLIB", "synced": False, "match": match}
    return None


def _lrc_find(parts, artist, dur, loose):
    """-> (lirik berwaktu | None, lirik tanpa waktu | None). loose=True: abaikan artis, toleransi durasi 25%."""
    qt = _tokens(" ".join(parts))
    atok = _tokens(artist)
    tol = max(8, dur * SYNC_TOL) if loose else 5
    searches = []
    if artist and not loose:
        searches += [{"track_name": p, "artist_name": artist} for p in parts]
    searches += [{"track_name": p} for p in parts] + [{"q": " ".join(parts)}]
    seen, plain = set(), None
    for params in searches:
        cands = []
        for it in _lrc_search(params):
            if it.get("id") in seen or not _title_match(_tokens(it.get("trackName")), qt):
                continue
            seen.add(it.get("id"))
            d = it.get("duration") or 0
            fits = not (dur and d) or abs(d - dur) <= tol
            if it.get("syncedLyrics") and fits:
                cands.append((not (atok & _tokens(it.get("artistName"))), abs(d - dur) if dur and d else 0, it))
            elif plain is None and (it.get("plainLyrics") or it.get("syncedLyrics")):
                plain = _lrc_item_pack({**it, "syncedLyrics": None}) if it.get("plainLyrics") else None
        cands.sort(key=lambda c: (c[0], c[1]))
        for _, diff, it in cands:
            p = _lrc_item_pack(it)
            if p and p.get("synced"):
                p["approx"] = (diff > 3) if dur and it.get("duration") else True
                return p, plain
    return None, plain


def _resolve(vid, title, artist, dur, vtype):
    parts = _title_parts(title)
    qt = _tokens(" ".join(parts))
    variant = _is_variant(title, vtype)
    keep = {"plain": None, "weak": None}

    own = _yt_lyrics_of(vid)
    if own:
        if own.get("synced") and own.get("lines"):
            if _timing_ok(own["lines"], dur, strict=variant):
                return _finish(own, "yt", variant)
            keep["weak"] = own  # berwaktu tapi waktunya mencurigakan: simpan sebagai pilihan terakhir
        else:
            keep["plain"] = own

    def step_original():
        cands = _yt_original_candidates(vid, parts, qt, dur)
        if not cands:
            return None
        with cf.ThreadPoolExecutor(3) as ex:
            packs = list(ex.map(lambda c: _yt_lyrics_of(c["videoId"]), cands))
        for c, p in zip(cands, packs):
            if not p:
                continue
            p["match"] = {"title": c["title"], "artist": c["artist"], "dur": c["dur"]}
            if p.get("synced") and p.get("lines") and _dur_close(c["dur"], dur, SYNC_TOL):
                approx = abs(c["dur"] - dur) > 3 if c["dur"] and dur else True
                return _finish(p, "original", approx)
            if keep["plain"] is None:
                keep["plain"] = _as_plain(p)
        return None

    def step_lrc(loose):
        def run():
            s, p = _lrc_find(parts, artist, dur, loose)
            if s:
                return _finish(s, "lrclib", s.get("approx"))
            if p and keep["plain"] is None:
                keep["plain"] = p
            return None
        return run

    steps = [step_original, step_lrc(False), step_lrc(True)] if variant else \
            [step_lrc(False), step_original, step_lrc(True)]
    for step in steps:
        try:
            r = step()
        except Exception:
            r = None
        if r:
            return r
    if keep["weak"]:
        return _finish(keep["weak"], "yt", True, warn=True)
    if keep["plain"]:
        return _finish(keep["plain"], "plain", True)
    return {"lines": None, "lyrics": None}


_resolve_store = {}


def _resolve_cached(*args):
    hit = _resolve_store.get(args)
    if hit and time.time() - hit[0] < 1800:
        return hit[1]
    out = _resolve(*args)
    if out.get("lyrics"):  # hasil kosong tidak disimpan (mungkin cuma gangguan jaringan)
        if len(_resolve_store) > 300:
            _resolve_store.clear()
        _resolve_store[args] = (time.time(), out)
    return out


def _int(v):
    try:
        return int(float(v or 0))
    except (TypeError, ValueError):
        return 0


@app.route("/api/lyr/auto")
def lyr_auto():
    vid = request.args.get("vid", "")
    if not VID_RE.match(vid):
        return jsonify(error="id video tidak valid"), 400
    return jsonify(_resolve_cached(
        vid, request.args.get("title", "")[:200], request.args.get("artist", "")[:120],
        _int(request.args.get("dur")), request.args.get("vtype", "")[:40]))


@app.route("/api/lyr/options")
def lyr_options():
    """Daftar kandidat lirik untuk dipilih manual (LRCLIB + lagu YouTube Music)."""
    q = request.args.get("q", "").strip()[:150] or request.args.get("title", "")
    dur = _int(request.args.get("dur"))
    query = " ".join(_title_parts(q))
    qt = _tokens(query)
    items = []
    for it in _lrc_search({"q": query})[:10]:
        if it.get("syncedLyrics") or it.get("plainLyrics"):
            items.append({"src": "lrclib", "id": it.get("id"), "title": it.get("trackName", ""),
                          "artist": it.get("artistName", ""), "dur": int(it.get("duration") or 0),
                          "synced": bool(it.get("syncedLyrics"))})
    try:
        for r in yt.search(query, filter="songs", limit=5):
            if r.get("videoId"):
                items.append({"src": "yt", "id": r["videoId"], "title": r.get("title", ""),
                              "artist": ", ".join(a.get("name", "") for a in (r.get("artists") or []) if a.get("name")),
                              "dur": r.get("duration_seconds") or 0, "synced": None})
    except Exception:
        pass

    def key(x):
        return (not _title_match(_tokens(x["title"]), qt), abs(x["dur"] - dur) if dur and x["dur"] else 999)

    items.sort(key=key)
    return jsonify(items[:12])


@app.route("/api/lyr/pick")
def lyr_pick():
    src = request.args.get("src", "")
    if src == "lrclib":
        lid = _int(request.args.get("id"))
        r = requests.get(f"https://lrclib.net/api/get/{lid}", headers=LRC_HEADERS, timeout=8) if lid else None
        if r is None or not r.ok:
            return jsonify(error="lirik tidak ditemukan"), 502
        pack = _lrc_item_pack(r.json())
    elif src == "yt":
        vid = request.args.get("id", "")
        if not VID_RE.match(vid):
            return jsonify(error="id video tidak valid"), 400
        pack = _yt_lyrics_of(vid)
    else:
        return jsonify(error="sumber tidak dikenal"), 400
    return jsonify(_finish(pack, "pick", False) if pack else {"lines": None, "lyrics": None})


if __name__ == "__main__":
    print("[LURA] data akun: " + ("Postgres (DATABASE_URL)" if USE_PG else f"SQLite di {DATA_DIR}"), flush=True)
    app.run(host="127.0.0.1", port=5000, debug=False, threaded=True)
