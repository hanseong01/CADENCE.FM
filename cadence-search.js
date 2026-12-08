// CADENCE.FM 전용 Worker (Cloudflare Workers) — 장소 검색 · BPM 조회 · 러닝 코스(순환 경로) 계산
//
// ※ 비트밥스용 Worker(naver-search, song-meal-api)와는 별개로, Cloudflare에 "새 Worker"로 만들어 붙여 넣습니다.
//    비트밥스 Worker는 건드리지 않습니다.
//
// 설정: Worker → Settings → Variables and Secrets (모두 "Secret" 종류로 저장)
//   NAVER_CLIENT_ID, NAVER_CLIENT_SECRET  네이버 개발자센터 '검색' API 키 (장소 검색)
//   GETSONGBPM_KEY                        GetSongBPM API 키 (BPM 조회, 없어도 됨 — 없으면 ReccoBeats 만 씀)
//   ORS_API_KEY                           openrouteservice API 키 (러닝 코스 계산)
//   YOUTUBE_API_KEY                       Google Cloud YouTube Data API v3 키 (풀버전 재생용 영상 검색)
//   SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET  Spotify 개발자 앱 키 (Spotify 플레이어에 띄울 곡 번호 찾기. 이용자 로그인 없음)
// 선택(Text 변수):
//   EXTRA_ORIGIN  추가로 허용할 사이트 주소. 여러 개면 쉼표로 구분 (예: https://cadence-fm.pages.dev)
//   DEV_ORIGIN    테스트용 주소 하나 (예: http://localhost:8080)
//
// 주소:
//   GET  /?query=여의도 공원              → 네이버 지역 검색 (기존 PROXY 와 같은 형식이라 index.html 은 주소만 바꾸면 됨)
//   GET  /bpm?title=Dynamite&artist=BTS   → GetSongBPM(키 있을 때) → ReccoBeats 순으로 BPM 조회 (제목·가수가 모두 맞을 때만 값을 돌려줌)
//   POST /route  {"lat":37.52,"lng":126.93,"km":5}            → 출발점에서 돌아오는 순환 코스 후보
//        또는    {"lat":..,"lng":..,"minutes":30,"pace":6}    → 시간 ÷ 페이스(분/km)로 거리를 계산해서 같은 일
//   POST /route/via {"points":[[37.53,127.06],[37.52,127.08]]}  → 정해진 경유지(공개 명소)를 잇는 걷기 경로 (추천 코스용)
//   GET  /yt?title=&artist=               → 곡에 가장 비슷한 YouTube 영상 1개의 videoId (검색 한 번 = 할당량 100점)
//   GET  /sp?title=&artist=&dur=           → 같은 곡의 Spotify 곡 번호(제목·가수가 모두 맞을 때만, dur=곡 길이 ms 가 있으면 ±10초 안). 찾음 30일·못 찾음 3일 기억
//   GET  /splist?country=kr&part=0       → Spotify 에서 나라별 곡 목록(가수 12명 묶음 하나·가수당 최대 20곡, part 는 묶음 수로 나눈 나머지)
//   (예약 작업) 10분마다 → 빈 곡 목록 묶음 하나를 미리 채움 + ReccoBeats BPM·분위기 값. BPM 없는 곡은 뺌. 하루 기억
//   GET  /songs?term=k-pop%20energy        → 예비 곡 검색(Deezer 공개 플레이리스트). 화면에서 Apple 이 막힐 때만 씀. 6시간 기억
//   GET  /health                          → 버전과 키 설정 여부(참/거짓)만
//   GET  /health?check=1                  → 네이버 검색이 실제로 되는지 확인 (1분 동안 기억)
//
// 개인정보 원칙 (privacy.html 과 맞춰 둔 내용 — 바꾸면 처리방침도 같이 바꿀 것)
//   - 위치 좌표·경로는 저장·캐시·로그 하지 않음. /route 는 POST 본문으로만 받음(주소창·접속 기록에 좌표가 남지 않게)
//   - 좌표는 소수 넷째 자리(약 10m)로 줄여서 경로 서비스에 보냄
//   - 기억(캐시)하는 것은 '장소 검색어 → 검색 결과'(30분, Worker 메모리)와 '곡 → BPM', '곡 → Spotify 곡 번호'(Worker 메모리 + D1 cadence-cache, 찾음 30일·못 찾음 3일)뿐.
//     D1 에는 곡 제목·가수를 줄인 키와 BPM 결과만 넣고, 누가 물어봤는지(IP 등)는 넣지 않음
//   - 요청 횟수 제한을 위해 접속 IP 를 1분 동안만 메모리에 둠. 파일·DB·로그에 남기지 않음

const VERSION = "1.11";
const ALLOWED = ["https://hanseong01.github.io"]; // 끝에 "/" 나 /CADENCE.FM 을 붙이지 않음

const NAVER_LOCAL = "https://openapi.naver.com/v1/search/local.json";
const GSB = "https://api.getsong.co/";
const RB = "https://api.reccobeats.com/v1/"; // ReccoBeats: 키 없음, 개인·상업 무료 (약관 2026-05-25판 확인)
const SP_TOKEN = "https://accounts.spotify.com/api/token";
const SP_SEARCH = "https://api.spotify.com/v1/search";
const SP_HOURLY = 2000; // Spotify 개발자 모드 한도는 공개되지 않음. 인스턴스당 시간당 2,000회에서 멈춤
const YT_SEARCH = "https://www.googleapis.com/youtube/v3/search";
const ORS_ROUTE = "https://api.heigit.org/openrouteservice/v2/directions/foot-walking/geojson";

const RB_HOURLY = 3000; // ReccoBeats 는 한도를 공개하지 않음. 과하게 부르지 않도록 인스턴스당 시간당 3,000회에서 멈춤
const GSB_HOURLY = 2500; // GetSongBPM 한도는 시간당 3,000회. 여유를 두고 이 Worker 인스턴스 하나당 2,500회에서 멈춤
const MIN_KM = 1, MAX_KM = 42.2, TOLERANCE = 0.1; // 목표 거리 ±10% 안이면 '목표에 맞음'

// ───────── 작은 도구들 ─────────
function allowedList(env) {
  const extra = String(env.EXTRA_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
  return [...ALLOWED, ...extra, ...(env.DEV_ORIGIN ? [env.DEV_ORIGIN] : [])];
}
const isAllowed = (o, env) => !!o && allowedList(env).includes(o);

const MEMO = new Map();
function remember(key, body, ms) {
  if (MEMO.size > 1000) MEMO.delete(MEMO.keys().next().value);
  MEMO.set(key, { body, until: Date.now() + ms });
}
function recall(key) {
  const m = MEMO.get(key);
  if (!m) return null;
  if (m.until < Date.now()) { MEMO.delete(key); return null; }
  return m.body;
}

const HITS = new Map();
function tooMany(key, limit) {
  const t = Date.now();
  const h = (HITS.get(key) || []).filter((x) => t - x < 60e3);
  h.push(t);
  HITS.set(key, h);
  if (HITS.size > 1000) for (const [k, v] of HITS) if (!v.length || t - v[v.length - 1] > 60e3) HITS.delete(k);
  return h.length > limit;
}

let rbHour = -1, rbCount = 0;
function rbBudgetOk() {
  const h = Math.floor(Date.now() / 3600e3);
  if (h !== rbHour) { rbHour = h; rbCount = 0; }
  if (rbCount >= RB_HOURLY) return false;
  rbCount++;
  return true;
}

let gsbHour = -1, gsbCount = 0;
function gsbBudgetOk() {
  const h = Math.floor(Date.now() / 3600e3);
  if (h !== gsbHour) { gsbHour = h; gsbCount = 0; }
  if (gsbCount >= GSB_HOURLY) return false;
  gsbCount++;
  return true;
}

// ───────── 곡 정보 비교 ─────────
// 비교용 글자 정리: 대소문자·전각문자 통일, (feat. ...) 같은 참여 표기만 빼고, 기호·띄어쓰기 제거
// "Butter (Hotter Remix)" 같은 버전 표기는 남겨 둠 → 원곡과 리믹스를 같은 곡으로 보지 않게
function norm(s) {
  return String(s || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\(\[]\s*(feat|ft|with|prod)\.?\s[^\)\]]*[\)\]]/g, " ")
    .replace(/\s(feat|ft)\.?\s.*$/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}
function sameTitle(a, b) {
  const x = norm(a), y = norm(b);
  return !!x && x === y;
}
function sameArtist(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  // "BTS" ↔ "BTS (방탄소년단)", "IU" ↔ "IU, 아이유" 처럼 한쪽이 다른 쪽을 포함하면 같은 가수로 봄 (2글자 이상일 때만)
  const [s, l] = x.length <= y.length ? [x, y] : [y, x];
  return s.length >= 2 && l.includes(s);
}
function parseTempo(t) {
  if (t === null || t === undefined || t === "") return null;
  const n = Number(String(t).trim().replace(",", "."));
  return Number.isFinite(n) && n >= 30 && n <= 300 ? Math.round(n * 10) / 10 : null;
}
function parsePercent(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

// ───────── Worker 본체 ─────────
export default {
  // [꺼 둠] cron 트리거가 없어 호출되지 않음(지우지 않고 보관). 위 '가수당 2쪽' 설명 참고
  async scheduled(event, env, ctx) {
    ctx.waitUntil(spWarm(env).then((r) => console.log("warm", r), () => console.log("warm error")));
  },
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const cors = {
      "Access-Control-Allow-Origin": isAllowed(origin, env) ? origin : ALLOWED[0],
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
    };
    const json = (body, status = 200, extra = {}) =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), {
        status,
        headers: { ...cors, "Content-Type": "application/json; charset=utf-8", ...extra },
      });

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (path === "/health") return health(url, env, json);

    if (!isAllowed(origin, env)) return json({ error: "허용되지 않은 사이트예요." }, 403);
    const ip = request.headers.get("CF-Connecting-IP") || "?";

    try {
      if ((path === "/" || path === "/search") && request.method === "GET") {
        if (tooMany("s" + ip, 30)) return json({ error: "검색이 너무 잦아요. 1분 뒤에 다시 해 주세요." }, 429);
        return await search(url, env, json);
      }
      if (path === "/bpm" && request.method === "GET") {
        // 추천 한 번에 곡 최대 40개를 조회하므로 여유 있게
        if (tooMany("b" + ip, 90)) return json({ bpm: null, reason: "busy", error: "조회가 너무 잦아요. 1분 뒤에 다시 해 주세요." }, 429);
        return await bpm(url, env, json);
      }
      if (path === "/songs" && request.method === "GET") {
        if (tooMany("m" + ip, 20)) return json({ results: [], reason: "busy", error: "조회가 너무 잦아요. 1분 뒤에 다시 해 주세요." }, 429);
        return await songs(url, json);
      }
      if (path === "/splist" && request.method === "GET") {
        if (tooMany("l" + ip, 20)) return json({ results: [], reason: "busy", error: "조회가 너무 잦아요. 1분 뒤에 다시 해 주세요." }, 429);
        return await spList(url, env, json);
      }
      if (path === "/sp" && request.method === "GET") {
        if (tooMany("p" + ip, 90)) return json({ found: false, reason: "busy", error: "조회가 너무 잦아요. 1분 뒤에 다시 해 주세요." }, 429);
        return await sp(url, env, json);
      }
      if (path === "/yt" && request.method === "GET") {
        if (tooMany("y" + ip, 40)) return json({ found: false, reason: "busy", error: "조회가 너무 잦아요. 1분 뒤에 다시 해 주세요." }, 429);
        return await yt(url, env, json);
      }
      if (path === "/route/via" && request.method === "POST") {
        if (tooMany("v" + ip, 10)) return json({ error: "코스 요청이 너무 잦아요. 1분 뒤에 다시 해 주세요." }, 429);
        return await routeVia(request, env, json);
      }
      if (path === "/route" && request.method === "POST") {
        if (tooMany("r" + ip, 6)) return json({ error: "코스 요청이 너무 잦아요. 1분 뒤에 다시 해 주세요." }, 429);
        return await route(request, env, json);
      }
      return json({ error: "없는 주소예요." }, 404);
    } catch (e) {
      console.log("error", path, e && e.name); // 검색어·좌표·곡 이름은 로그에 남기지 않음
      return json({ error: "서버에서 문제가 생겼어요. 잠시 후 다시 시도해 주세요." }, 500);
    }
  },
};

// ───────── /health ─────────
async function health(url, env, json) {
  const info = {
    ok: true,
    version: VERSION,
    naver: !!(env.NAVER_CLIENT_ID && env.NAVER_CLIENT_SECRET),
    bpm: !!env.GETSONGBPM_KEY,
    reccobeats: true,
    route: !!env.ORS_API_KEY,
    yt: !!env.YOUTUBE_API_KEY,
    spotify: !!(env.SPOTIFY_CLIENT_ID && env.SPOTIFY_CLIENT_SECRET),
  };
  if (url.searchParams.get("check") !== "1") return json(info);
  let local = recall("health");
  if (!local) {
    local = await naverLocal(env, "여의도한강공원", 1).then(
      async (r) => { try { await r.arrayBuffer(); } catch {} return r.ok ? "ok" : String(r.status); },
      () => "network"
    );
    if (local === "ok") local = "ok(" + naverMode + ")";
    remember("health", local, 60e3);
  }
  return json({ ...info, local });
}

// ───────── 장소 검색 (네이버 지역 검색) ─────────
// 키 두 종류를 모두 받음: 개발자센터 키(옛 방식, 2027-06-30 종료 예정) 와 NAVER API HUB 키(새 방식, 유료 종량제)
// 옛 방식이 인증 실패(401)하면 HUB 방식으로 한 번 더 시도하고, 성공한 방식을 기억함
const NAVER_HUB_LOCAL = "https://naverapihub.apigw.ntruss.com/search/v1/local";
let naverMode = null; // "legacy" | "hub"
const naverHeaders = (env) => ({ "X-Naver-Client-Id": env.NAVER_CLIENT_ID || "", "X-Naver-Client-Secret": env.NAVER_CLIENT_SECRET || "" });
const hubHeaders = (env) => ({ "X-NCP-APIGW-API-KEY-ID": env.NAVER_CLIENT_ID || "", "X-NCP-APIGW-API-KEY": env.NAVER_CLIENT_SECRET || "" });
async function naverLocal(env, query, display) {
  const qs = "?display=" + display + "&sort=random&query=" + encodeURIComponent(query);
  const legacy = () => fetch(NAVER_LOCAL + qs, { headers: naverHeaders(env) });
  const hub = () => fetch(NAVER_HUB_LOCAL + qs + "&start=1&format=json", { headers: hubHeaders(env) });
  if (naverMode === "hub") return hub();
  const r = await legacy();
  if (r.status !== 401) { if (r.ok) naverMode = "legacy"; return r; }
  try { await r.arrayBuffer(); } catch {}
  const h = await hub();
  if (h.ok) naverMode = "hub";
  return h;
}

async function search(url, env, json) {
  const query = (url.searchParams.get("query") || "").trim();
  if (!query || query.length > 100) return json({ error: "검색어를 1~100자로 넣어 주세요." }, 400);
  if (!env.NAVER_CLIENT_ID || !env.NAVER_CLIENT_SECRET) return json({ error: "서버에 네이버 키가 설정되지 않았어요." }, 503);

  const key = "q|" + query;
  const hit = recall(key);
  if (hit) return json(hit, 200, { "Cache-Control": "public, max-age=300", "X-Cache": "HIT" });

  let res;
  try {
    res = await naverLocal(env, query, 5);
  } catch {
    return json({ error: "네이버에 연결하지 못했어요." }, 502);
  }
  const body = await res.text();
  if (res.ok) remember(key, body, 30 * 60e3);
  return json(body, res.ok ? 200 : 502, { "Cache-Control": "public, max-age=300" });
}

// ───────── BPM (GetSongBPM → ReccoBeats) ─────────
// 돌려주는 값: { found, bpm, title, artist, danceability, acousticness, source:{name,url} }
// 순서: GetSongBPM(키가 있을 때) → ReccoBeats(키 없음). 둘 다 없으면 found:false 와 reason. 값을 만들어 내지 않음.
const BUSY_MSG = "BPM 조회 한도에 걸렸어요. 잠시 후 다시 해 주세요.";
async function bpm(url, env, json) {
  const title = (url.searchParams.get("title") || "").trim();
  const artist = (url.searchParams.get("artist") || "").trim();
  if (!title || !artist || title.length > 100 || artist.length > 100)
    return json({ bpm: null, reason: "bad_request", error: "곡 제목과 가수를 모두 넣어 주세요." }, 400);

  const key = "b|" + norm(title) + "|" + norm(artist);
  const hit = recall(key);
  if (hit) return json(hit, 200, { "X-Cache": "HIT" });
  const saved = await dbGet(env, key);
  if (saved) { remember(key, saved.body, Math.min(saved.left, 7 * 24 * 3600e3)); return json(saved.body, 200, { "X-Cache": "DB" }); }

  // 검색어에서는 (feat. ...) 같은 참여 표기를 빼야 찾히는 경우가 많음. 비교는 원래 제목으로 함
  const lookTitle = title.replace(/\s*[\(\[]\s*(feat|ft|with)\.?\s[^\)\]]*[\)\]]/gi, "").trim() || title;
  const misses = [], errors = [];
  const sources = [];
  if (env.GETSONGBPM_KEY) sources.push(() => gsbLookup(title, lookTitle, artist, env));
  sources.push(() => rbLookup(title, lookTitle, artist));
  for (const look of sources) {
    try {
      const out = await look();
      if (out.found) { remember(key, out, 7 * 24 * 3600e3); await dbPut(env, key, out, 30 * 24 * 3600e3); return json(out); }
      misses.push(out.reason);
    } catch (e) { errors.push(e.reason || "upstream"); }
  }
  if (!misses.length) {
    const busy = errors.includes("busy");
    return json({ bpm: null, reason: busy ? "busy" : "upstream", error: busy ? BUSY_MSG : "BPM 서비스에 연결하지 못했어요." }, busy ? 429 : 502);
  }
  const reason = ["no_match", "no_tempo", "not_found"].find((r) => misses.includes(r)) || misses[0];
  const out = { found: false, bpm: null, reason };
  if (!errors.length) { // 한쪽이 오류였으면 다음에 다시 물어보도록 기억하지 않음
    remember(key, out, 24 * 3600e3);
    await dbPut(env, key, out, 3 * 24 * 3600e3);
  }
  return json(out);
}

// 곡 → BPM 결과를 D1(cadence-cache)에 오래 기억. DB 가 없거나 오류가 나도 조회는 그대로 진행
async function dbGet(env, key) {
  if (!env.CACHE_DB) return null;
  try {
    const row = await env.CACHE_DB.prepare("SELECT body, until FROM bpm_cache WHERE k = ?").bind(key).first();
    const left = row ? Number(row.until) - Date.now() : 0;
    return left > 0 ? { body: JSON.parse(row.body), left } : null;
  } catch { return null; }
}
async function dbPut(env, key, body, ms) {
  if (!env.CACHE_DB) return;
  try {
    await env.CACHE_DB.prepare("INSERT OR REPLACE INTO bpm_cache (k, body, until) VALUES (?, ?, ?)").bind(key, JSON.stringify(body), Date.now() + ms).run();
  } catch { /* 기억 못 해도 응답에는 영향 없음 */ }
}

async function getJson(u, headers, budgetOk, retry429 = false) {
  if (!budgetOk()) { const e = new Error("budget"); e.reason = "busy"; throw e; }
  let r;
  try {
    r = await fetch(u, { headers: { Accept: "application/json", ...headers }, signal: AbortSignal.timeout(8000) });
    if (r.status === 429 && retry429) {
      // 잠깐 쉬었다가 딱 한 번만 다시 (Retry-After 가 3초 넘으면 다시 하지 않음)
      const wait = Math.max(1, Number(r.headers.get("Retry-After")) || 1.5);
      if (wait <= 3) {
        await new Promise((ok) => setTimeout(ok, wait * 1000));
        r = await fetch(u, { headers: { Accept: "application/json", ...headers }, signal: AbortSignal.timeout(8000) });
      }
    }
  }
  catch { const e = new Error("network"); e.reason = "upstream"; throw e; }
  if (r.status === 404) return null;
  if (!r.ok) { const e = new Error("status " + r.status); e.reason = r.status === 429 ? "busy" : "upstream"; throw e; }
  try { return await r.json(); }
  catch { const e = new Error("json"); e.reason = "upstream"; throw e; }
}

// GetSongBPM: 키는 헤더로만 보냄(주소에 남기지 않음)
async function gsbLookup(title, lookTitle, artist, env) {
  const call = (p, params) => {
    const u = new URL(p, GSB);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return getJson(u.toString(), { "X-API-KEY": env.GETSONGBPM_KEY }, gsbBudgetOk);
  };
  const d = await call("search/", { type: "both", lookup: `song:${lookTitle} artist:${artist}` });
  const list = d && Array.isArray(d.search) ? d.search : []; // 결과가 없으면 search 가 배열이 아닌 {error:...} 로 오는 경우가 있음
  const match = list.find((it) => it && sameTitle(it.title, title) && sameArtist(it.artist && it.artist.name, artist));
  if (!match) return { found: false, reason: list.length ? "no_match" : "not_found" };
  let tempo = parseTempo(match.tempo);
  let detail = match;
  if (tempo === null && match.id) {
    const s = await call("song/", { id: String(match.id) });
    if (s && s.song) { detail = { ...match, ...s.song }; tempo = parseTempo(s.song.tempo); }
  }
  if (tempo === null) return { found: false, reason: "no_tempo" };
  return {
    found: true,
    bpm: tempo,
    title: String(match.title || ""),
    artist: String((match.artist && match.artist.name) || ""),
    danceability: parsePercent(detail.danceability),
    acousticness: parsePercent(detail.acousticness),
    source: { name: "GetSongBPM", url: typeof detail.uri === "string" && /^https:\/\/getsongbpm\.com\//.test(detail.uri) ? detail.uri : "https://getsongbpm.com" },
  };
}

// ReccoBeats: ① 제목으로 곡 검색(제목만 넣어야 찾힘) → 가수가 맞는 곡, ② 없으면 가수 검색 → 그 가수의 곡 목록에서 제목이 맞는 곡
// → 그 곡의 audio-features 의 tempo. 곡 이름 정보는 Spotify 에서 모은 것이고, tempo 는 ReccoBeats 자체 분석값(약관에 명시)
async function rbLookup(title, lookTitle, artist) {
  const call = (p, params = {}) => {
    const u = new URL(p, RB);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return getJson(u.toString(), {}, rbBudgetOk, true);
  };
  const list = (d) => (d && Array.isArray(d.content) ? d.content : []);
  // "benny blanco, BTS & Snoop Dogg" 처럼 여러 명이면 그중 한 명이라도 곡의 가수와 맞으면 됨
  const parts = [artist, ...artist.split(/\s*(?:,|&|\bx\b|\band\b|\bwith\b)\s*/i)].map((x) => x.trim()).filter(Boolean);
  const isIt = (t) => t && sameTitle(t.trackTitle, title) && (t.artists || []).some((a) => parts.some((p) => sameArtist(a && a.name, p)));

  const found = list(await call("track/search", { searchText: lookTitle, size: "50" }));
  let match = found.find(isIt);
  let seen = found.length;
  // 검색 순서가 인기순이 아니라서 원곡이 둘째 쪽에 있는 경우가 많음 → 50개를 꽉 채웠으면 한 쪽 더
  if (!match && found.length >= 50) {
    const more = list(await call("track/search", { searchText: lookTitle, size: "50", page: "1" }));
    seen += more.length;
    match = more.find(isIt);
  }
  // 제목 검색이 50개를 꽉 채웠을 때만(흔한 제목이라 원곡이 밀려났을 수 있음) 가수 쪽에서 한 번 더 찾음. 호출 수를 아끼려고 1쪽만
  if (!match && found.length >= 50) {
    const main = parts[parts.length > 1 ? 1 : 0];
    const arts = list(await call("artist/search", { searchText: main, size: "5" })).filter((a) => a && a.id && norm(a.name) === norm(main));
    if (arts.length) {
      const tr = list(await call(`artist/${encodeURIComponent(arts[0].id)}/track`, { size: "50" }));
      seen += tr.length;
      match = tr.find(isIt);
    }
  }
  if (!match) return { found: false, reason: seen ? "no_match" : "not_found" };
  const f = await call(`track/${encodeURIComponent(match.id)}/audio-features`);
  const tempo = parseTempo(f && f.tempo);
  if (tempo === null) return { found: false, reason: "no_tempo" };
  return {
    found: true,
    bpm: tempo,
    title: String(match.trackTitle || ""),
    artist: String(((match.artists || [])[0] || {}).name || ""),
    danceability: null,
    acousticness: null,
    source: { name: "ReccoBeats", url: "https://reccobeats.com" },
  };
}

// ───────── 곡 검색 예비용 (Deezer) ─────────
// 화면은 Apple 곡 검색을 브라우저에서 직접 부름. Apple 이 막힐 때(공용 IP 한도 등)만 이 주소를 씀.
// Apple 은 Cloudflare 서버에서 부르면 막혀서(2026-12-07 확인) 서버에서는 Deezer 의 공개 플레이리스트를 씀:
// 검색어로 플레이리스트를 찾고 → 그 곡 목록 중 30초 미리듣기가 있는 곡만. 키 없음.
// 검색어는 나라·분위기 단어(예: "k-pop energy workout")뿐이라 개인정보가 아님. 응답 칸은 Apple 과 같은 이름으로 맞춤
async function songs(url, json) {
  const term = (url.searchParams.get("term") || "").trim();
  if (!term || term.length > 60) return json({ results: [], reason: "bad_request", error: "검색어가 필요해요." }, 400);
  const key = "m|" + term.toLowerCase();
  const hit = recall(key);
  if (hit) return json(hit, 200, { "X-Cache": "HIT" });
  const get = async (u) => {
    const r = await fetch(u, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error("status " + r.status);
    const d = await r.json();
    if (d && d.error) throw new Error("deezer error");
    return d;
  };
  let results = [];
  try {
    // 검색어가 길면 엉뚱한 플레이리스트가 나와서 앞 두 단어만(예: "k-pop energy"), 없으면 첫 단어만
    const w = term.split(/\s+/).filter(Boolean);
    let pl = await get("https://api.deezer.com/search/playlist?limit=5&q=" + encodeURIComponent(w.slice(0, 2).join(" ")));
    if (!(pl && Array.isArray(pl.data) && pl.data.length) && w.length > 1) pl = await get("https://api.deezer.com/search/playlist?limit=5&q=" + encodeURIComponent(w[0]));
    const lists = (Array.isArray(pl && pl.data) ? pl.data : []).filter((p) => p && p.id && (p.nb_tracks || 0) >= 15);
    const seen = new Set();
    // 플레이리스트 하나에 미리듣기 있는 곡이 적을 수 있어 최대 3개까지 모음(같은 곡은 한 번만)
    for (const p of lists.slice(0, 3)) {
      const tr = await get(`https://api.deezer.com/playlist/${encodeURIComponent(p.id)}/tracks?limit=80`);
      for (const x of Array.isArray(tr && tr.data) ? tr.data : []) {
        if (!x || !x.id || !x.preview || seen.has(x.id)) continue;
        seen.add(x.id);
        results.push({
          trackId: "dz" + x.id,
          trackName: String(x.title || ""),
          artistName: String((x.artist && x.artist.name) || ""),
          artworkUrl100: (x.album && (x.album.cover_medium || x.album.cover)) || "",
          previewUrl: x.preview,
          trackViewUrl: x.link || "https://www.deezer.com",
          source: "Deezer",
        });
      }
      if (results.length >= 30) break;
    }
  } catch {
    return json({ results: [], reason: "upstream", error: "곡 검색 서비스에 연결하지 못했어요." }, 502);
  }
  const out = { results };
  if (results.length) remember(key, out, 6 * 3600e3);
  return json(out);
}

// ───────── 풀버전 재생용 YouTube 영상 찾기 ─────────
// YouTube 검색 결과 제목은 &#39; 같은 HTML 표기로 옴 → 글자로 되돌림(화면에서 다시 안전하게 표시함)
const unent = (t) => String(t).replace(/&(#39|#x27|quot|amp|lt|gt);/g, (m, k) => ({ "#39": "'", "#x27": "'", quot: '"', amp: "&", lt: "<", gt: ">" })[k]);
// 돌려주는 값: { found, videoId, videoTitle, channel }. 못 찾으면 found:false 와 reason. 값을 만들어 내지 않음.
// 키는 헤더로만 보냄(주소에 남기지 않음). 영상은 "가장 비슷한 결과"라서 같은 곡이라고 보장하지 않음(화면에도 그렇게 표시)
async function yt(url, env, json) {
  const title = (url.searchParams.get("title") || "").trim();
  const artist = (url.searchParams.get("artist") || "").trim();
  if (!title || !artist || title.length > 100 || artist.length > 100)
    return json({ found: false, reason: "bad_request", error: "곡 제목과 가수를 모두 넣어 주세요." }, 400);
  if (!env.YOUTUBE_API_KEY) return json({ found: false, reason: "not_configured", error: "서버에 YouTube 키가 설정되지 않았어요." }, 503);

  const key = "y|" + norm(title) + "|" + norm(artist);
  const hit = recall(key);
  if (hit) return json(hit, 200, { "X-Cache": "HIT" });

  const q = title.replace(/\s*[\(\[]\s*(feat|ft|with)\.?\s[^\)\]]*[\)\]]/gi, "").trim() || title;
  const u = new URL(YT_SEARCH);
  u.searchParams.set("part", "snippet");
  u.searchParams.set("type", "video");
  u.searchParams.set("videoEmbeddable", "true");
  u.searchParams.set("videoCategoryId", "10"); // 음악
  u.searchParams.set("maxResults", "1");
  u.searchParams.set("q", `${artist} ${q}`);
  let r;
  try { r = await fetch(u.toString(), { headers: { "X-Goog-Api-Key": env.YOUTUBE_API_KEY, Accept: "application/json" } }); }
  catch { return json({ found: false, reason: "upstream", error: "YouTube에 연결하지 못했어요." }, 502); }
  if (!r.ok) {
    try { await r.arrayBuffer(); } catch {}
    const busy = r.status === 403 || r.status === 429; // 일일 할당량 초과도 403 으로 옴
    return json({ found: false, reason: busy ? "busy" : "upstream", error: busy ? "YouTube 검색 한도에 걸렸어요. 잠시 후 다시 해 주세요." : "YouTube 검색에 실패했어요." }, busy ? 429 : 502);
  }
  let d;
  try { d = await r.json(); } catch { return json({ found: false, reason: "upstream", error: "YouTube 응답을 읽지 못했어요." }, 502); }
  const it = d && Array.isArray(d.items) && d.items[0];
  const id = it && it.id && typeof it.id.videoId === "string" && /^[\w-]{11}$/.test(it.id.videoId) ? it.id.videoId : null;
  const out = id
    ? { found: true, videoId: id, videoTitle: unent((it.snippet && it.snippet.title) || ""), channel: unent((it.snippet && it.snippet.channelTitle) || "") }
    : { found: false, reason: "not_found" };
  remember(key, out, (out.found ? 7 : 1) * 24 * 3600e3);
  return json(out);
}

// ───────── Spotify 플레이어용 곡 번호 찾기 ─────────
// Client Credentials(앱 키만, 이용자 로그인 없음)로 Spotify 검색 → 제목·가수가 모두 맞는 곡만. 키는 헤더로만 보냄
// 돌려주는 값: { found, id, name, artists, url }. 못 찾으면 found:false 와 reason. 값을 만들어 내지 않음
let spTok = null, spTokUntil = 0, spHour = -1, spCount = 0;
function spBudgetOk() {
  const h = Math.floor(Date.now() / 3600e3);
  if (h !== spHour) { spHour = h; spCount = 0; }
  if (spCount >= SP_HOURLY) return false;
  spCount++;
  return true;
}
let spTokP = null; // 동시에 여러 검색이 토큰을 받으려 할 때 한 번만 받음
function spToken(env, fresh) {
  if (!fresh && spTok && Date.now() < spTokUntil) return Promise.resolve(spTok);
  if (!fresh && spTokP) return spTokP;
  spTokP = spTokenFetch(env).finally(() => { spTokP = null; });
  return spTokP;
}
async function spTokenFetch(env) {
  const r = await fetch(SP_TOKEN, {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(env.SPOTIFY_CLIENT_ID + ":" + env.SPOTIFY_CLIENT_SECRET), "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) { try { await r.arrayBuffer(); } catch {} const e = new Error("token " + r.status); e.code = "token" + r.status; e.reason = r.status === 429 ? "busy" : r.status === 400 || r.status === 401 ? "bad_key" : "upstream"; throw e; }
  const d = await r.json();
  if (!d || typeof d.access_token !== "string") { const e = new Error("token"); e.reason = "upstream"; throw e; }
  spTok = d.access_token;
  spTokUntil = Date.now() + Math.max(60, (Number(d.expires_in) || 3600) - 120) * 1000;
  return spTok;
}
async function spSearch(env, q) {
  if (Date.now() < spBlockedUntil) { const e = new Error("blocked"); e.reason = "busy"; throw e; }
  if (!spBudgetOk()) { const e = new Error("budget"); e.reason = "busy"; throw e; }
  const u = SP_SEARCH + "?type=track&market=KR&limit=10&q=" + encodeURIComponent(q);
  for (let i = 0; i < 2; i++) {
    const tok = await spToken(env, i > 0);
    let r;
    try { r = await fetch(u, { headers: { Authorization: "Bearer " + tok, Accept: "application/json" }, signal: AbortSignal.timeout(8000) }); }
    catch { const e = new Error("network"); e.reason = "upstream"; throw e; }
    if (r.status === 401 && i === 0) { try { await r.arrayBuffer(); } catch {} continue; } // 토큰 만료 → 새로 받아 한 번만 다시
    if (!r.ok) { try { await r.arrayBuffer(); } catch {} const e = new Error("status " + r.status); e.reason = r.status === 429 ? "busy" : "upstream"; throw e; }
    const d = await r.json().catch(() => null);
    return (d && d.tracks && Array.isArray(d.tracks.items) ? d.tracks.items : []).filter(Boolean);
  }
  const e = new Error("auth"); e.reason = "bad_key"; throw e;
}
async function sp(url, env, json) {
  const title = (url.searchParams.get("title") || "").trim();
  const artist = (url.searchParams.get("artist") || "").trim();
  const dur = Number(url.searchParams.get("dur")) || 0; // 곡 길이(ms). 없으면 길이 비교는 생략
  if (!title || !artist || title.length > 100 || artist.length > 100)
    return json({ found: false, reason: "bad_request", error: "곡 제목과 가수를 모두 넣어 주세요." }, 400);
  if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET) return json({ found: false, reason: "not_configured", error: "서버에 Spotify 키가 설정되지 않았어요." }, 503);

  const key = "sp|" + norm(title) + "|" + norm(artist) + "|" + (dur > 0 ? Math.round(dur / 20000) : "");
  const hit = recall(key);
  if (hit) return json(hit, 200, { "X-Cache": "HIT" });
  const saved = await dbGet(env, key);
  if (saved) { remember(key, saved.body, Math.min(saved.left, 7 * 24 * 3600e3)); return json(saved.body, 200, { "X-Cache": "DB" }); }

  const lookTitle = title.replace(/\s*[\(\[]\s*(feat|ft|with)\.?\s[^\)\]]*[\)\]]/gi, "").trim() || title;
  const parts = [artist, ...artist.split(/\s*(?:,|&|\bx\b|\band\b|\bwith\b)\s*/i)].map((x) => x.trim()).filter(Boolean);
  const pick = (items) => {
    const ok = items.filter((t) =>
      typeof t.id === "string" && /^[A-Za-z0-9]{22}$/.test(t.id) &&
      (sameTitle(t.name, title) || sameTitle(t.name, lookTitle)) &&
      (t.artists || []).some((a) => parts.some((p) => sameArtist(a && a.name, p))));
    if (!ok.length) return null;
    if (!dur) return ok[0];
    const best = ok.map((t) => [Math.abs((Number(t.duration_ms) || 0) - dur), t]).sort((a, b) => a[0] - b[0])[0];
    return best[0] <= 10000 ? best[1] : null; // 길이가 10초 넘게 다르면 다른 버전(라이브·리믹스 등)일 수 있어서 쓰지 않음
  };
  let t = null;
  try {
    t = pick(await spSearch(env, `track:${lookTitle} artist:${parts[1] || artist}`));
    if (!t) t = pick(await spSearch(env, `${parts[1] || artist} ${lookTitle}`));
  } catch (e) {
    const r = e.reason || "upstream";
    if (r === "bad_key") return json({ found: false, reason: "not_configured", error: "Spotify 키를 확인해 주세요." }, 503);
    return json({ found: false, reason: r, error: r === "busy" ? "Spotify 조회 한도에 걸렸어요. 잠시 후 다시 해 주세요." : "Spotify에 연결하지 못했어요." }, r === "busy" ? 429 : 502);
  }
  const out = t
    ? { found: true, id: t.id, name: String(t.name || ""), artists: (t.artists || []).map((a) => String((a && a.name) || "")).join(", "), url: "https://open.spotify.com/track/" + t.id }
    : { found: false, reason: "not_found" };
  remember(key, out, (out.found ? 7 : 1) * 24 * 3600e3);
  await dbPut(env, key, out, (out.found ? 30 : 3) * 24 * 3600e3);
  return json(out);
}

// ───────── Spotify 곡 목록 + ReccoBeats BPM (곡 추천의 1순위 후보) ─────────
// 나라별로 정해진 가수 이름 검색만 함(이용자가 넣은 글자를 Spotify 에 보내지 않음). 가수당 10곡(개발자 모드 한도). Spotify 곡 번호 그대로 ReccoBeats 에 물어서
// 제목 맞추기 없이 BPM(tempo)과 분위기 값(energy·valence·danceability·acousticness, 0~1)을 받음. BPM 없는 곡은 빼고 값을 만들어 내지 않음
// 개발자 모드에서는 genre: 검색이 엉뚱한 곡을 돌려주고(2026-12-07 확인) 인기·추천·신곡 목록도 막혀 있어서, 나라별 가수 이름으로 검색하고 그 가수의 곡만 남김.
// 가수당 2쪽(최대 20곡). Cloudflare 무료 요금제는 요청 하나에 바깥 호출 50번까지라 가수를 SP_PART 명씩 '묶음(part)'으로 나눔
// (묶음 하나 = 검색 24번 + ReccoBeats 최대 6번 + 토큰). 화면은 매번 묶음 몇 개를 무작위로 골라 부름 → 추천 구성이 매번 달라짐.
// [꺼 둠] 예약 작업(scheduled → spWarm)으로 묶음을 미리 채울 수 있지만, wrangler.toml 에 cron 트리거가 없어서 지금은 실행되지 않음.
//   켜려면 운영자 확인 후 [triggers] crons 추가. Spotify 하루 한도를 같이 쓰므로 켤 때는 간격을 넉넉히(예: 1시간).
// 가수를 바꾸면 SP_VER 를 올려 캐시를 비울 것
const SP_PART = 12, SP_PAGES = 2, SP_VER = "sl5"; // sl4 는 가수 이름 느슨한 비교로 다른 가수가 섞인 목록
const SP_KR = ["BTS", "BLACKPINK", "NewJeans", "IVE", "aespa", "LE SSERAFIM", "SEVENTEEN", "Stray Kids", "TWICE", "IU", "BIGBANG", "i-dle", "ITZY", "NMIXX", "RIIZE", "BOYNEXTDOOR", "TOMORROW X TOGETHER", "ENHYPEN", "Red Velvet", "Jung Kook", "Jimin", "ROSÉ", "JENNIE", "TAEYEON", "DAY6", "QWER", "ILLIT", "BABYMONSTER", "KISS OF LIFE", "ZICO", "Heize", "AKMU", "10CM", "PSY", "EXO", "SHINee", "ZEROBASEONE", "Kep1er", "fromis_9", "Girls' Generation", "Super Junior", "MAMAMOO", "Hwasa", "SUNMI", "CHUNG HA", "HyunA", "BoA", "TVXQ!", "2NE1", "G-DRAGON", "TAEYANG", "DEAN", "Jay Park", "pH-1", "Epik High", "Dynamic Duo", "BewhY", "CHANGMO", "Lee Young Ji", "BIBI", "Big Naughty", "NCT 127", "NCT DREAM", "WayV", "NCT WISH", "THE BOYZ", "ATEEZ", "MONSTA X", "GOT7", "Jackson Wang", "2PM", "Wonder Girls", "SISTAR", "Apink", "OH MY GIRL", "GFRIEND", "VIVIZ", "LOONA", "Dreamcatcher", "STAYC", "tripleS", "H1-KEY", "Billlie", "YENA", "CRAVITY", "P1Harmony", "TREASURE", "iKON", "WINNER", "BTOB", "Highlight", "INFINITE", "VIXX", "ASTRO", "PENTAGON", "Xdinary Heroes", "The Rose", "LUCY", "N.Flying", "CNBLUE", "FTISLAND", "Jannabi", "HYUKOH", "Silica Gel", "BOL4", "Davichi", "Paul Kim", "Sung Si Kyung", "Lee Mujin", "Lim Young Woong", "LEE HI", "Baek Yerin", "Younha", "TAEMIN", "BAEKHYUN", "KANG DANIEL", "JEON SOMI", "WOODZ", "Lee Hyori", "Ailee", "IZ*ONE", "KARD", "Hearts2Hearts", "KiiiKiii", "izna", "MEOVV", "TWS", "PLAVE", "Agust D", "j-hope", "JISOO", "Car, the garden", "Zion.T", "Colde", "Sam Kim", "Lee Juck", "Huh Gak", "SG Wannabe", "Kim Bum Soo", "Naul", "Brown Eyed Soul", "Kim Kwang Seok", "Lee Moon Sae", "Shin Seung Hun", "Yoon Jong Shin", "Kim Gun Mo", "Park Hyo Shin", "Kim Dong Ryul", "Lee Seung Chul", "Lee Sora", "YB", "Cho Yong Pil", "Seo Taiji", "H.O.T.", "SECHSKIES", "g.o.d", "SHINHWA", "S.E.S.", "Fin.K.L", "COOL", "Turbo", "CLON", "DJ DOC", "KOYOTE", "Uhm Jung Hwa", "Brown Eyed Girls", "KARA", "T-ARA", "f(x)", "4MINUTE", "After School", "miss A", "2AM", "SS501", "MBLAQ", "TEEN TOP", "B1A4", "B.A.P", "Block B", "Leessang", "San E", "Mad Clown", "Verbal Jint", "Swings", "Beenzino", "Dok2", "The Quiett", "Kid Milli", "Woo Won Jae", "Coogie", "Jessi", "Hyolyn", "Soyou", "Gummy", "Baek Ji Young", "Kim Yeon Woo", "Lee Seung Gi", "Roy Kim", "Jung Seung Hwan", "Kim Feel", "Kwak Jin Eon", "Busker Busker", "Jang Beom June", "Standing Egg", "Urban Zakapa", "MeloMance", "Every Single Day", "Nell", "Peppertones", "Guckkasten", "No Brain", "Crying Nut", "SE SO NEON", "ADOY", "wave to earth", "The Volunteers", "Sunwoo Jung-a", "Hwang Chi Yeul", "Kim Jae Hwan", "HA SUNG WOON", "Song Ga In", "Young Tak", "Lee Chan Won", "Jang Yoon Jeong", "Hong Jin Young", "Park Hyun Bin", "Kim Ho Joong", "Na Hoon-a", "Joo Hyun Mi", "Tae Jin Ah", "Song Dae Kwan", "Kim Yon Ja", "Jin Sung", "xikers", "EVNNE", "TEMPEST", "AHOF", "CORTIS", "KickFlip", "NEXZ", "ALLDAY PROJECT", "RESCENE", "BADVILLAIN", "UNIS", "FIFTY FIFTY", "Weeekly", "LIGHTSUM", "woo!ah!", "Rocket Punch", "Cherry Bullet", "PURPLE KISS", "ARTMS", "EXID", "Girl's Day", "AOA", "Lovelyz", "CLC", "Weki Meki", "WJSN", "Brave Girls", "LABOUM", "MOMOLAND", "EVERGLOW", "ONEUS", "ONEWE", "VERIVERY", "Golden Child", "AB6IX", "DRIPPIN", "Just B", "YUQI", "Wonstein", "Paul Blanco", "Sik-K", "Penomeco", "Hoody", "Leellamarz", "Ash Island", "Lee Sun Hee", "Insooni", "J.Y. Park", "SE7EN", "Wheesung", "Lena Park", "Sohyang", "K.Will", "Kim Na Young", "Lucid Fall", "Peggy Gou"];
const SP_US = ["Taylor Swift", "The Weeknd", "Bruno Mars", "Billie Eilish", "Olivia Rodrigo", "Sabrina Carpenter", "Chappell Roan", "Ariana Grande", "Post Malone", "Doja Cat", "SZA", "Lady Gaga", "Katy Perry", "Justin Bieber", "Imagine Dragons", "Maroon 5", "Kendrick Lamar", "Drake", "Travis Scott", "Benson Boone", "Teddy Swims", "Lizzo", "Charlie Puth", "OneRepublic", "Pitbull", "Miley Cyrus", "Selena Gomez", "Beyoncé", "Rihanna", "Pharrell Williams", "Shawn Mendes", "Camila Cabello", "Jason Derulo", "Nicki Minaj", "Cardi B", "Megan Thee Stallion", "Doechii", "Tyla", "Gracie Abrams", "Tate McRae", "Zara Larsson", "Lauv", "Halsey", "Khalid", "Usher", "Chris Brown", "Justin Timberlake", "Kelly Clarkson", "P!nk", "Avril Lavigne", "Paramore", "Fall Out Boy", "Panic! At The Disco", "Twenty One Pilots", "The Killers", "Linkin Park", "Green Day", "Foo Fighters", "Red Hot Chili Peppers", "Eminem", "Black Eyed Peas", "Flo Rida", "LMFAO", "Kesha", "Daft Punk", "David Guetta", "Avicii", "Marshmello", "The Chainsmokers", "Zedd", "Martin Garrix", "Kygo", "Alan Walker", "Major Lazer", "DJ Snake", "Swedish House Mafia", "Tiësto", "Meghan Trainor", "Jonas Brothers", "Demi Lovato", "Fifth Harmony", "Ava Max", "Bebe Rexha", "Lil Nas X", "Jack Harlow", "Bon Jovi", "Michael Jackson", "Madonna", "Mariah Carey", "Whitney Houston", "Earth, Wind & Fire", "Lana Del Rey", "Lorde", "Noah Kahan", "Zach Bryan", "Morgan Wallen", "Luke Combs", "Shaboozey", "Kacey Musgraves", "Lil Wayne", "Future", "21 Savage", "Metro Boomin", "Tyler, The Creator", "Childish Gambino", "J. Cole", "Mac Miller", "Juice WRLD", "Wiz Khalifa", "Snoop Dogg", "Dr. Dre", "50 Cent", "Missy Elliott", "Outkast", "Alicia Keys", "John Legend", "Frank Ocean", "Daniel Caesar", "H.E.R.", "Kehlani", "Ciara", "Destiny's Child", "Janet Jackson", "Prince", "Stevie Wonder", "Lionel Richie", "Bee Gees", "ABBA", "KC and The Sunshine Band", "Kool & The Gang", "Donna Summer", "Gloria Gaynor", "Cyndi Lauper", "TOTO", "Guns N' Roses", "AC/DC", "Aerosmith", "Van Halen", "Def Leppard", "Bruce Springsteen", "Billy Joel", "Eagles", "Fleetwood Mac", "Nirvana", "Weezer", "blink-182", "The Offspring", "Sum 41", "My Chemical Romance", "Simple Plan", "Good Charlotte", "All Time Low", "5 Seconds of Summer", "Neon Trees", "WALK THE MOON", "Foster The People", "MGMT", "Portugal. The Man", "Fitz and The Tantrums", "American Authors", "X Ambassadors", "The Lumineers", "Of Monsters and Men", "Vance Joy", "Dove Cameron", "Conan Gray", "Troye Sivan", "Jeremy Zucker", "Alec Benjamin", "Illenium", "Kaskade", "Skrillex", "Diplo", "Galantis", "Cheat Codes", "Lost Frequencies", "Robin Schulz", "Felix Jaehn", "Jonas Blue", "Afrojack", "Steve Aoki", "Armin van Buuren", "Hardwell", "R3HAB", "Alesso", "FISHER", "John Summit", "Dom Dolla", "KAYTRANADA", "Bad Bunny", "J Balvin", "Daddy Yankee", "Shakira", "KAROL G", "ROSALÍA", "Maluma", "Ozuna", "Luis Fonsi", "Enrique Iglesias", "Ricky Martin", "Jennifer Lopez", "Becky G", "Anitta", "Nicky Jam", "Sean Paul", "Shaggy"];
const SP_JP = ["YOASOBI", "Kenshi Yonezu", "Official HIGE DANdism", "Mrs. GREEN APPLE", "King Gnu", "Ado", "Aimer", "LiSA", "Vaundy", "back number", "RADWIMPS", "Fujii Kaze", "Creepy Nuts", "Yorushika", "Hikaru Utada", "ONE OK ROCK", "Perfume", "Ikimonogakari", "Aimyon", "Yuuri", "Tatsuya Kitani", "KANA-BOON", "BUMP OF CHICKEN", "SEKAI NO OWARI", "Sakanaction", "UVERworld", "Spitz", "Mr.Children", "ARASHI", "Nogizaka46", "Sakurazaka46", "AKB48", "BABYMETAL", "Gen Hoshino", "Tani Yuuki", "imase", "Novelbright", "Saucy Dog", "ZUTOMAYO", "MAN WITH A MISSION", "ASIAN KUNG-FU GENERATION", "NiziU", "JO1", "BE:FIRST", "Snow Man", "Number_i", "Superfly", "Namie Amuro", "Ayumi Hamasaki", "Kyary Pamyu Pamyu", "Hump Back", "SPYAIR", "milet", "Kobukuro", "GReeeeN", "Sukima Switch", "Ketsumeishi", "ORANGE RANGE", "Porno Graffitti", "L'Arc~en~Ciel", "GLAY", "B'z", "X JAPAN", "Southern All Stars", "DREAMS COME TRUE", "Every Little Thing", "Mai Kuraki", "Kumi Koda", "EXILE", "Sandaime J SOUL BROTHERS", "GENERATIONS", "King & Prince", "Hey! Say! JUMP", "SMAP", "Morning Musume", "Momoiro Clover Z", "Hinatazaka46", "=LOVE", "ATARASHII GAKKO!", "ME:I", "&TEAM", "SixTONES", "Aqua Timez", "Kana Nishino", "JUJU", "MISIA", "MONKEY MAJIK", "miwa", "Sheena Ringo", "Tokyo Jihen", "Hitsujibungaku", "natori", "Ayase", "Suisei Hoshimachi", "Lilas Ikuta", "Tuki.", "Chilli Beans.", "BAND-MAID", "Crossfaith", "coldrain", "Maximum The Hormone", "10-FEET", "WANIMA", "sumika", "Omoinotake", "Leo Ieiri", "Little Glee Monster", "Eir Aoi", "Kalafina", "ClariS", "fripSide", "Mafumafu", "Hatsune Miku", "DECO*27", "PinocchioP", "syudou"];
const SP_GB = ["Ed Sheeran", "Dua Lipa", "Harry Styles", "Coldplay", "Adele", "Sam Smith", "Calvin Harris", "Little Mix", "Ellie Goulding", "Rita Ora", "Lewis Capaldi", "Arctic Monkeys", "Florence + The Machine", "RAYE", "Central Cee", "Stormzy", "Jess Glynne", "Clean Bandit", "Rag'n'Bone Man", "Years & Years", "One Direction", "ZAYN", "Louis Tomlinson", "Niall Horan", "Olly Murs", "Jessie J", "Charli xcx", "Anne-Marie", "Mabel", "Becky Hill", "Joel Corry", "Sigala", "Rudimental", "Disclosure", "Fred again..", "The 1975", "Bastille", "Glass Animals", "Muse", "Oasis", "Blur", "Queen", "Elton John", "George Michael", "Spice Girls", "Jamiroquai", "Mark Ronson", "James Arthur", "Tom Odell", "Calum Scott", "Lola Young", "PinkPantheress", "Myles Smith", "Sam Fender", "Kaiser Chiefs", "Franz Ferdinand", "Duran Duran", "Pet Shop Boys", "Robbie Williams", "Sugababes", "The Rolling Stones", "The Beatles", "David Bowie", "Pink Floyd", "Led Zeppelin", "The Police", "Phil Collins", "Eurythmics", "Wham!", "Culture Club", "Tears For Fears", "Depeche Mode", "New Order", "The Cure", "The Smiths", "Simply Red", "UB40", "Fatboy Slim", "The Prodigy", "The Chemical Brothers", "Massive Attack", "Gorillaz", "Radiohead", "Pulp", "The Verve", "Keane", "Snow Patrol", "Kasabian", "The Libertines", "Bloc Party", "Amy Winehouse", "Duffy", "Lily Allen", "Kate Bush", "Annie Lennox", "Dido", "Craig David", "Girls Aloud", "Atomic Kitten", "S Club 7", "Westlife", "Take That", "McFly", "Busted", "The Wanted", "JLS", "Rizzle Kicks", "Tinie Tempah", "Labrinth", "Emeli Sandé", "Jorja Smith", "Little Simz", "Skepta", "AJ Tracey", "Aitch", "Ella Henderson", "Sophie Ellis-Bextor", "Kylie Minogue", "Jax Jones", "Duke Dumont", "Gorgon City", "Chase & Status", "Pendulum", "Sub Focus", "Tom Grennan", "Birdy", "Hozier", "Mimi Webb", "Griff", "Cat Burns", "Rex Orange County", "YUNGBLUD", "Royal Blood", "Wolf Alice", "Nothing But Thieves", "Biffy Clyro", "Bring Me The Horizon", "Mumford & Sons"];
// 이름이 너무 짧거나 흔해서 다른 가수와 헷갈리는 이름(예: LISA ↔ 일본 LiSA, V·Jin·RM·Rain)은 목록에서 뺐고, 이미 만들어 둔 묶음에서도 걸러 냄
const SP_DROP = new Set(["V", "Jin", "RM", "LISA", "Rain", "AI", "Ali", "Toy", "Blue", "Steps", "Europe", "Primary", "George", "Sting", "Dave", "Eve", "Travis", "YUKI", "YUI", "aiko", "KAI", "Jamie", "DAWN", "Genesis", "Mili", "FLOW", "HANA", "INI", "CL", "SiM", "Loco", "GRAY", "Crush", "Survivor", "Journey", "Sia", "NF", "Uru", "Reol", "XG", "TNX", "CIX"].map((x) => norm(x)));
const spClean = (body) => body && Array.isArray(body.results) ? { ...body, results: body.results.filter((t) => !String(t.artist || "").split(", ").some((a) => SP_DROP.has(norm(a)))) } : body;
const SP_LISTS = {
  kr: { market: "KR", artists: SP_KR },
  us: { market: "US", artists: SP_US },
  jp: { market: "JP", artists: SP_JP },
  gb: { market: "GB", artists: SP_GB },
};
const unit = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= 1 ? Math.round(n * 1000) / 1000 : null; };
const spParts = (c) => Math.ceil(SP_LISTS[c].artists.length / SP_PART);
// Spotify 개발자 모드는 '개발자 계정당 하루 호출 한도'가 있음(2026-12-07 시험 중 QUOTA_EXCEEDED, 약 23시간 대기). 그래서 만든 묶음은 D1 에 30일 둠
const SP_MEM = 12 * 3600e3, SP_DB = 30 * 24 * 3600e3, SP_REFRESH = 29 * 24 * 3600e3;
let spBlockedUntil = 0; // 하루 한도에 걸리면 그 시간까지 Spotify 를 아예 부르지 않음(계속 부르면 대기가 늘 수 있음)

async function spList(url, env, json) {
  let country = url.searchParams.get("country") || "kr";
  if (country === "any") country = ["kr", "kr", "us", "gb", "jp"][Math.floor(Math.random() * 5)]; // 옛 화면 호환. 새 화면은 나라를 골라서 부름
  if (!SP_LISTS[country]) return json({ results: [], reason: "bad_request", error: "나라 값이 올바르지 않아요." }, 400);
  if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET) return json({ results: [], reason: "not_configured", error: "서버에 Spotify 키가 설정되지 않았어요." }, 503);
  const parts = spParts(country);
  const part = Math.abs(Math.floor(Number(url.searchParams.get("part")) || 0)) % parts;
  const key = SP_VER + "|" + country + "|" + part;
  const hit = recall(key);
  if (hit) return json(spClean(hit), 200, { "X-Cache": "HIT" });
  const saved = await dbGet(env, key);
  if (saved) { remember(key, saved.body, Math.min(saved.left, SP_MEM)); return json(spClean(saved.body), 200, { "X-Cache": "DB" }); }
  const r = await spBuild(env, country, part);
  if (r.status !== 200) {
    // 새 묶음을 못 만들면(한도 등) 이미 만들어 둔 같은 나라 묶음 중 하나를 대신 줌
    try {
      const rows = (await env.CACHE_DB.prepare("SELECT k FROM bpm_cache WHERE k LIKE ? AND until > ?").bind(SP_VER + "|" + country + "|%", Date.now()).all()).results || [];
      if (rows.length) {
        const k = rows[Math.floor(Math.random() * rows.length)].k, other = await dbGet(env, k);
        if (other) { remember(k, other.body, Math.min(other.left, SP_MEM)); return json(spClean(other.body), 200, { "X-Cache": "DB-OTHER" }); }
      }
    } catch {}
  }
  return json(spClean(r.body), r.status);
}

// 묶음 하나를 만들어 기억까지 함. 돌려주는 값: { status, body }
async function spBuild(env, country, part) {
  const conf = SP_LISTS[country], parts = spParts(country), key = SP_VER + "|" + country + "|" + part;
  const seen = new Set(), tracks = [], codes = new Set();
  try {
    const names = conf.artists.slice(part * SP_PART, part * SP_PART + SP_PART);
    const jobs = names.flatMap((n) => Array.from({ length: SP_PAGES }, (_, pg) => [n, pg * 10]));
    for (let k = 0; k < jobs.length; k += 8) {
      const chunk = jobs.slice(k, k + 8);
      const pages = await Promise.all(chunk.map(([n, off]) => spSearchPage(env, n, conf.market, off).then(
        // 가수 이름이 '똑같은' 곡만(BIBI ↔ Bibi Babydoll 같은 다른 가수가 섞이지 않게, 2026-12-07 실제로 섞였음)
        (items) => items.filter((t) => (t.artists || []).some((a) => norm(a && a.name) === norm(n))),
        (e) => { if (e.reason === "bad_key" || e.reason === "busy") throw e; codes.add(e.code || e.reason || "?"); return []; })));
      for (const t of pages.flat()) {
        if (!t || typeof t.id !== "string" || !/^[A-Za-z0-9]{22}$/.test(t.id) || seen.has(t.id)) continue;
        const artist = (t.artists || []).map((a) => String((a && a.name) || "")).filter(Boolean).join(", ");
        const dup = norm(t.name) + "|" + norm(artist);
        if (seen.has(dup)) continue; // 같은 곡의 다른 앨범판은 하나만
        seen.add(t.id); seen.add(dup);
        const imgs = (t.album && Array.isArray(t.album.images) ? t.album.images : []).filter((x) => x && typeof x.url === "string");
        const img = (imgs.find((x) => x.width && x.width <= 320) || imgs[imgs.length - 1] || {}).url || "";
        tracks.push({ id: t.id, title: String(t.name || ""), artist, img: /^https:\/\/i\.scdn\.co\//.test(img) ? img : "", dur: Number(t.duration_ms) || 0 });
      }
    }
  } catch (e) {
    const r = e.reason || "upstream";
    if (r === "bad_key") return { status: 503, body: { results: [], reason: "not_configured", error: "Spotify 키를 확인해 주세요." } };
    return { status: r === "busy" ? 429 : 502, body: { results: [], reason: r, error: r === "busy" ? "Spotify 조회 한도에 걸렸어요." : "Spotify에 연결하지 못했어요.", codes: [String(e.code || r)] } };
  }
  if (!tracks.length) return { status: 502, body: { results: [], reason: "upstream", error: "Spotify에서 곡을 받지 못했어요.", codes: [...codes] } };
  // ReccoBeats: Spotify 곡 번호를 40개씩 묶어서 한 번에 물어봄
  const feats = new Map();
  let rbErr = 0;
  for (let i = 0; i < tracks.length; i += 40) {
    const ids = tracks.slice(i, i + 40).map((t) => t.id).join(",");
    try {
      const d = await getJson(RB + "audio-features?ids=" + ids, {}, rbBudgetOk, true);
      for (const f of (d && Array.isArray(d.content) ? d.content : [])) {
        const m = typeof (f && f.href) === "string" && f.href.match(/open\.spotify\.com\/track\/([A-Za-z0-9]{22})/);
        if (m) feats.set(m[1], f);
      }
    } catch { rbErr++; }
  }
  const results = [];
  for (const t of tracks) {
    const f = feats.get(t.id);
    const bpm = f && parseTempo(f.tempo);
    if (!bpm) continue;
    results.push({ ...t, bpm, isrc: typeof f.isrc === "string" && /^[A-Z0-9]{12}$/.test(f.isrc) ? f.isrc : "", energy: unit(f.energy), valence: unit(f.valence), dance: unit(f.danceability), acoustic: unit(f.acousticness) });
  }
  const out = { results, total: tracks.length, country, part, parts, source: { name: "Spotify", url: "https://open.spotify.com" }, bpmSource: { name: "ReccoBeats", url: "https://reccobeats.com" } };
  if (results.length && !rbErr) { remember(key, out, SP_MEM); await dbPut(env, key, out, SP_DB); }
  else if (results.length) remember(key, out, 30 * 60e3); // BPM 일부가 오류로 빠졌으면 30분만
  return { status: 200, body: out };
}

// [꺼 둠] 예약 작업: D1 에 없거나 24시간 넘게 지난 묶음 하나를 골라 미리 채움(한 번에 하나 → 바깥 호출 50번 한도 안)
async function spWarm(env) {
  if (!env.CACHE_DB || !env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET) return "skip";
  let rows = [];
  try { rows = (await env.CACHE_DB.prepare("SELECT k, until FROM bpm_cache WHERE k LIKE ?").bind(SP_VER + "|%").all()).results || []; } catch { return "db"; }
  const left = new Map(rows.map((r) => [r.k, Number(r.until) - Date.now()]));
  const all = [];
  for (const c of Object.keys(SP_LISTS)) for (let p = 0; p < spParts(c); p++) all.push([c, p, left.get(SP_VER + "|" + c + "|" + p) ?? -1]);
  all.sort((a, b) => a[2] - b[2]); // 없거나 곧 사라질 묶음부터
  const [c, p, l] = all[0];
  if (l > SP_DB - SP_REFRESH) return "fresh";
  const r = await spBuild(env, c, p);
  return c + "|" + p + ":" + r.status;
}
async function spSearchPage(env, q, market, offset) {
  if (Date.now() < spBlockedUntil) { const e = new Error("blocked"); e.reason = "busy"; e.code = "429:blocked"; throw e; }
  if (!spBudgetOk()) { const e = new Error("budget"); e.reason = "busy"; throw e; }
  const u = SP_SEARCH + "?type=track&limit=10&market=" + market + "&offset=" + offset + "&q=" + encodeURIComponent(q);
  for (let i = 0; i < 2; i++) {
    const tok = await spToken(env, i > 0);
    let r;
    try { r = await fetch(u, { headers: { Authorization: "Bearer " + tok, Accept: "application/json" }, signal: AbortSignal.timeout(8000) }); }
    catch { const e = new Error("network"); e.reason = "upstream"; throw e; }
    if (r.status === 401 && i === 0) { try { await r.arrayBuffer(); } catch {} continue; }
    if (!r.ok) {
      // 429 면 Spotify 가 알려 준 대기 시간(초)과 이유(QUOTA_EXCEEDED 등)를 코드에 붙여서 돌려줌 — 잠깐 한도인지 하루 한도인지 구분용
      let why = "";
      if (r.status === 429) { try { const b = await r.json(); why = String((b && (b.reason || (b.error && b.error.reason))) || "").slice(0, 40); } catch {} }
      else { try { await r.arrayBuffer(); } catch {} }
      const e = new Error("status " + r.status); e.reason = r.status === 429 ? "busy" : "upstream";
      const wait = Number(r.headers.get("Retry-After")) || 0;
      if (r.status === 429 && wait > 60) spBlockedUntil = Date.now() + wait * 1000;
      e.code = String(r.status) + (r.status === 429 ? ":wait=" + (wait || "?") + (why ? ":" + why : "") : ""); throw e;
    }
    const d = await r.json().catch(() => null);
    return (d && d.tracks && Array.isArray(d.tracks.items) ? d.tracks.items : []).filter(Boolean);
  }
  const e = new Error("auth"); e.reason = "bad_key"; throw e;
}

// ───────── 러닝 코스 (openrouteservice 순환 경로) ─────────
// 결과: { targetKm, candidates:[{ seed, km, walkMinutes, fits, path:[[lat,lng],...] }], source }
// 좌표·경로는 어디에도 저장하지 않음 (캐시도 하지 않음)
async function route(request, env, json) {
  if (!env.ORS_API_KEY) return json({ error: "서버에 경로 서비스 키가 설정되지 않았어요." }, 503);

  const text = await request.text();
  if (text.length > 1000) return json({ error: "요청이 너무 커요." }, 400);
  let b;
  try { b = JSON.parse(text); } catch { return json({ error: "요청 형식이 올바르지 않아요." }, 400); }
  b = b && typeof b === "object" ? b : {};

  const lat = Number(b.lat), lng = Number(b.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
    return json({ error: "출발 위치가 올바르지 않아요." }, 400);

  let km = Number(b.km);
  if (!Number.isFinite(km)) {
    const minutes = Number(b.minutes), pace = Number(b.pace); // pace = 1km 에 걸리는 분
    if (Number.isFinite(minutes) && Number.isFinite(pace) && minutes > 0 && pace >= 3 && pace <= 12) km = minutes / pace;
  }
  if (!Number.isFinite(km) || km < MIN_KM || km > MAX_KM)
    return json({ error: `거리는 ${MIN_KM}~${MAX_KM}km 사이로 정해 주세요. (시간으로 정했다면 시간 ÷ 페이스가 이 범위여야 해요)` }, 400);
  km = Math.round(km * 100) / 100;

  const count = Math.min(3, Math.max(1, Math.round(Number(b.count) || 3)));
  const seeds = Array.isArray(b.seeds) && b.seeds.length
    ? b.seeds.slice(0, count).map((s) => Math.abs(Math.round(Number(s) || 0)) % 10000)
    : Array.from({ length: count }, () => Math.floor(Math.random() * 10000));

  const start = [Math.round(lng * 1e4) / 1e4, Math.round(lat * 1e4) / 1e4]; // 약 10m 단위로 줄임

  const one = async (seed) => {
    let r;
    try {
      r = await fetch(ORS_ROUTE, {
        method: "POST",
        headers: { Authorization: env.ORS_API_KEY, "Content-Type": "application/json", Accept: "application/json, application/geo+json" },
        body: JSON.stringify({
          coordinates: [start],
          options: { round_trip: { length: Math.round(km * 1000), points: 3, seed } },
          instructions: true,
          elevation: true, // 고도 그래프용: 좌표마다 높이(m)를 같이 받음
        }),
      });
    } catch { return { error: "network" }; }
    if (!r.ok) { try { await r.arrayBuffer(); } catch {} return { error: r.status }; }
    let d;
    try { d = await r.json(); } catch { return { error: "json" }; }
    const f = d && Array.isArray(d.features) && d.features[0];
    const coords = f && f.geometry && Array.isArray(f.geometry.coordinates) ? f.geometry.coordinates : null;
    const sum = (f && f.properties && f.properties.summary) || {};
    if (!coords || coords.length < 2 || !Number.isFinite(sum.distance)) return { error: "empty" };
    const gotKm = Math.round(sum.distance / 10) / 100;
    return {
      seed,
      km: gotKm,
      walkMinutes: Number.isFinite(sum.duration) ? Math.round(sum.duration / 60) : null, // 경로 서비스의 '걷기' 기준 시간. 달리기 시간은 화면에서 페이스로 계산
      fits: Math.abs(gotKm - km) <= km * TOLERANCE,
      path: coords.map((c) => [c[1], c[0]]), // 네이버 지도는 [위도, 경도] 순서
      turns: turns(f), // 길 안내용 방향 전환 지점
      ...elev(coords), // up·down(오르막·내리막 합계 m), prof(거리별 높이)
    };
  };

  const results = await Promise.all(seeds.map(one));
  const ok = results.filter((x) => !x.error).sort((a, b2) => Math.abs(a.km - km) - Math.abs(b2.km - km));
  if (!ok.length) {
    const limited = results.some((x) => x.error === 429);
    const badKey = results.every((x) => x.error === 401 || x.error === 403);
    const codes = results.map((x) => String(x.error)); // 원인 파악용 상태 코드만(키·위치는 넣지 않음)
    if (badKey) return json({ error: "서버의 경로 서비스 키가 맞지 않아요.", codes }, 503);
    return json(
      { error: limited ? "경로 서비스 하루·분당 한도에 걸렸어요. 잠시 후 다시 해 주세요." : "이 위치에서는 코스를 만들지 못했어요. 출발점을 큰길이나 공원 쪽으로 옮겨 보세요.", codes },
      limited ? 429 : 502
    );
  }
  return json(
    { targetKm: km, candidates: ok, source: { name: "openrouteservice", url: "https://openrouteservice.org", data: "© OpenStreetMap contributors" } },
    200,
    { "Cache-Control": "no-store" }
  );
}

// ───────── 길 안내용 방향 전환 지점 ─────────
// openrouteservice 의 안내(steps)에서 '직진·출발'을 빼고 방향이 바뀌는 곳만 남김.
// { at: path 안의 위치 번호, t: 종류(0 좌회전·1 우회전·2 급좌·3 급우·4 약간 좌·5 약간 우·7/8 회전교차로·9 유턴·10 도착·12 왼쪽 유지·13 오른쪽 유지), n: 길 이름 }
// 문장은 화면에서 한국어로 만듦(경로 서비스는 한국어 안내를 주지 않음). 좌표는 담지 않음(path 번호만)
function turns(f) {
  const out = [];
  const segs = f && f.properties && Array.isArray(f.properties.segments) ? f.properties.segments : [];
  for (const sg of segs) {
    for (const st of Array.isArray(sg.steps) ? sg.steps : []) {
      const t = Number(st.type), at = Array.isArray(st.way_points) ? Number(st.way_points[0]) : NaN;
      if (!Number.isInteger(t) || !Number.isInteger(at) || t === 6 || t === 11) continue;
      out.push({ at, t, n: typeof st.name === "string" && st.name !== "-" ? st.name.slice(0, 40) : "" });
      if (out.length >= 300) return out;
    }
  }
  return out;
}

// ───────── 고도(오르막·내리막) ─────────
// elevation:true 로 받은 좌표 [경도, 위도, 높이m] 에서 그래프용 '거리(km)별 높이'를 최대 100점으로 줄여 돌려줌.
// 높이는 위성 지형 자료(약 90m 간격)라 짧은 언덕·육교·계단은 잘 안 잡힘 → 화면에서 '참고값'으로 표시. 좌표는 담지 않음
function elev(coords) {
  if (!coords.every((c) => Array.isArray(c) && Number.isFinite(c[2]))) return {};
  const R = 6371, rad = Math.PI / 180, d = [0];
  for (let i = 1; i < coords.length; i++) {
    const [x1, y1] = coords[i - 1], [x2, y2] = coords[i];
    const a = Math.sin(((y2 - y1) * rad) / 2) ** 2 + Math.cos(y1 * rad) * Math.cos(y2 * rad) * Math.sin(((x2 - x1) * rad) / 2) ** 2;
    d.push(d[i - 1] + 2 * R * Math.asin(Math.min(1, Math.sqrt(a))));
  }
  // 도심에서는 위성 높이 자료에 건물·다리 높이가 섞여 들쭉날쭉함 → 앞뒤 75m 평균으로 다듬고, 3m 넘게 바뀔 때만 오르막·내리막으로 셈
  // (경로 서비스의 ascent 값은 이 잡음까지 더해서 평지도 '언덕'처럼 나와서 쓰지 않음)
  const raw = coords.map((c) => c[2]), sm = [];
  for (let i = 0, a = 0, b = 0, acc = 0; i < raw.length; i++) {
    while (b < raw.length && d[b] - d[i] <= 0.075) acc += raw[b++];
    while (d[i] - d[a] > 0.075) acc -= raw[a++];
    sm.push(acc / (b - a));
  }
  let up = 0, down = 0, ref = sm[0];
  for (const h of sm) { if (h - ref >= 3) { up += h - ref; ref = h; } else if (ref - h >= 3) { down += ref - h; ref = h; } }
  const n = Math.min(100, coords.length), prof = [];
  for (let k = 0; k < n; k++) {
    const i = Math.round((k * (coords.length - 1)) / (n - 1));
    prof.push([Math.round(d[i] * 100) / 100, Math.round(sm[i])]);
  }
  return { up: Math.round(up), down: Math.round(down), prof };
}

// ───────── 정해진 경유지를 잇는 코스 (추천 코스용) ─────────
// 입력: {"points":[[위도,경도],...]} 2~12곳. 이용자 위치가 아니라 공개된 명소 좌표만 받음(한국 범위 밖이면 거절).
// 결과: { km, path:[[lat,lng],...], source }. 아무것도 저장·캐시하지 않음
async function routeVia(request, env, json) {
  if (!env.ORS_API_KEY) return json({ error: "서버에 경로 서비스 키가 설정되지 않았어요." }, 503);
  const text = await request.text();
  if (text.length > 2000) return json({ error: "요청이 너무 커요." }, 400);
  let b;
  try { b = JSON.parse(text); } catch { return json({ error: "요청 형식이 올바르지 않아요." }, 400); }
  const pts = b && Array.isArray(b.points) ? b.points : null;
  if (!pts || pts.length < 2 || pts.length > 12) return json({ error: "경유지는 2~12곳이어야 해요." }, 400);
  const coords = [];
  for (const p of pts) {
    const la = Array.isArray(p) ? Number(p[0]) : NaN, ln = Array.isArray(p) ? Number(p[1]) : NaN;
    if (!Number.isFinite(la) || !Number.isFinite(ln) || la < 33 || la > 39 || ln < 124 || ln > 132)
      return json({ error: "경유지 위치가 올바르지 않아요." }, 400);
    coords.push([Math.round(ln * 1e5) / 1e5, Math.round(la * 1e5) / 1e5]);
  }
  let r;
  try {
    r = await fetch(ORS_ROUTE, {
      method: "POST",
      headers: { Authorization: env.ORS_API_KEY, "Content-Type": "application/json", Accept: "application/json, application/geo+json" },
      body: JSON.stringify({ coordinates: coords, instructions: true, elevation: true }),
    });
  } catch { return json({ error: "경로 서비스에 연결하지 못했어요." }, 502); }
  if (!r.ok) { try { await r.arrayBuffer(); } catch {} return json({ error: r.status === 429 ? "경로 서비스 한도에 걸렸어요. 잠시 후 다시 해 주세요." : "코스 경로를 만들지 못했어요.", codes: [String(r.status)] }, r.status === 429 ? 429 : 502); }
  let d;
  try { d = await r.json(); } catch { return json({ error: "경로 응답을 읽지 못했어요." }, 502); }
  const f = d && Array.isArray(d.features) && d.features[0];
  const line = f && f.geometry && Array.isArray(f.geometry.coordinates) ? f.geometry.coordinates : null;
  const sum = (f && f.properties && f.properties.summary) || {};
  if (!line || line.length < 2 || !Number.isFinite(sum.distance)) return json({ error: "경로 응답이 비어 있어요." }, 502);
  return json(
    { km: Math.round(sum.distance / 10) / 100, path: line.map((c) => [c[1], c[0]]), turns: turns(f), ...elev(line), source: { name: "openrouteservice", url: "https://openrouteservice.org", data: "© OpenStreetMap contributors" } },
    200,
    { "Cache-Control": "no-store" }
  );
}

// 시험(test 폴더)에서만 쓰는 연결 고리. Cloudflare 에서는 __CADENCE_TEST__ 가 없어서 아무 일도 안 함
if (typeof globalThis.__CADENCE_TEST__ === "object" && globalThis.__CADENCE_TEST__) {
  Object.assign(globalThis.__CADENCE_TEST__, { unent, turns, norm, sameTitle, sameArtist, parseTempo, MEMO, HITS, reset: () => { spTokP = null; MEMO.clear(); HITS.clear(); gsbHour = -1; gsbCount = 0; rbHour = -1; rbCount = 0; naverMode = null; spTok = null; spTokUntil = 0; spHour = -1; spCount = 0; spBlockedUntil = 0; } });
}
