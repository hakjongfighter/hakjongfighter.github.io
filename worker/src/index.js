// 학종파이터 블로그 공감·댓글 서버 (Cloudflare Worker + D1)
//
// 공개 API
//   GET  /api/popular                   블로그 글별 조회수 (목록의 '조회수 높은 글')
//   GET  /api/post?post=<slug>          공감 수, 내가 눌렀는지, 공개된 댓글 목록
//   POST /api/like      {post}          공감 (같은 방문자는 글마다 1번)
//   POST /api/comments  {post,nick,body,website}  댓글 등록 → 승인 대기
//   POST /api/consult   상담 신청 (개인정보 동의 필수)
//   POST /api/t         자체 방문 집계 (assets/hf-track.js가 보냄 · IP 주소는 저장 안 함)
//   GET  /api/quiz/top                  영단어 스피드퀴즈 1~3위, 경품 기준 시간
//   POST /api/quiz/score {name,time}    퀴즈 기록 저장 → 내 순위
//   POST /api/quiz/start {src}          퀴즈 시작 기록 (시각 + IP를 되돌릴 수 없게 바꾼 값 + 유입 경로)
//   POST /api/quiz/answers {time, answers:[[단어,난이도,한번에맞힘,ms,"오답1|오답2"],…]}  문제별 풀이 기록(익명 통계)
//   POST /api/quiz/prize {name,time,phone,agree_prize,agree_age,agree_ad}  말랑이 경품 신청
// 관리자 API (헤더 Authorization: Bearer <방문 현황 비밀번호 STATS_PASSWORD>)
//   GET  /api/admin/comments?status=pending|approved|rejected
//   POST /api/admin/comments/<id>  {action: approve|reject|delete|reply, reply}
//   GET  /api/admin/consults?status=new|contacted|done
//   POST /api/admin/consults/<id>  {action: new|contacted|done|memo|delete, memo}
//   GET  /api/admin/quiz?status=new|sent   경품 신청 목록 · POST /api/admin/quiz/<id> {action: sent|new|delete}
//   GET  /api/admin/quiz-starts?days=14  날짜별 시작·완주 수, 방문자별 하루 시도 횟수, 최근 시작 기록
//   GET  /api/admin/quiz-stats?days=30   정답·오답 통계 (가장 많이 틀린 단어, 난이도별 정답률, 자주 고른 오답)
//   POST /api/admin/quiz-score/<id> {action: delete}  부적절한 닉네임 기록 지우기
//   GET  /api/admin/stats?days=28   자체 방문 집계 요약 (방문 현황 페이지용 · STATS_PASSWORD 해시로도 열림)
//
// 환경 변수: STATS_PASSWORD(비밀, 방문 현황·모든 관리 페이지 공용 비밀번호), SALT(비밀), ALLOWED_ORIGINS(쉼표 구분), RETENTION_DAYS(선택, 기본 180)

const MAX_NICK = 20;
const MAX_BODY = 500;
const COMMENTS_PER_HOUR = 5;
const CONSULTS_PER_DAY = 10;   // 같은 곳(학교·학원 와이파이 등)에서 여러 명이 신청해도 막히지 않게 넉넉히
const SLUG_RE = /^[a-z0-9-]{1,80}$/;

export default {
  // 하루 한 번: 보관 기간이 지난 상담 신청·방문 기록을 지워요 (관리 화면을 열지 않아도)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(purgeOld(env));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const cors = corsHeaders(origin, env);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    try {
      const res = await route(request, env, url);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    } catch (e) {
      const res = json({ error: e.status ? e.message : "server_error" }, e.status || 500);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      if (!e.status) console.error(e);
      return res;
    }
  },
};

async function route(request, env, url) {
  const p = url.pathname;
  const m = request.method;

  if (m === "POST" && p === "/api/t") {
    // 집계가 실패해도 방문자 화면에는 아무 영향이 없도록 항상 204로 답해요.
    try { await track(request, env); } catch (e) { console.error("track", e); }
    return new Response(null, { status: 204 });
  }

  if (m === "GET" && p === "/api/popular") {
    // 블로그 글별 조회수 (블로그 목록 '조회수 높은 글'용). 보관 기간(기본 180일) 안의 국내 열람만 세요.
    let rows = [];
    try {
      rows = (await env.DB.prepare(
        "SELECT path, SUM(type='pv') pv FROM hits WHERE type='pv' AND country='KR' AND path LIKE '/blog/%/' GROUP BY path ORDER BY pv DESC LIMIT 50"
      ).all()).results;
    } catch (e) { rows = []; } // 방문 기록 표가 아직 없으면 빈 목록
    const posts = [];
    for (const r of rows) {
      const mm = /^\/blog\/([a-z0-9-]{1,80})\/$/.exec(r.path);
      if (mm && mm[1] !== "admin" && mm[1] !== "category") posts.push({ post: mm[1], pv: r.pv || 0 });
    }
    const res = json({ posts });
    res.headers.set("Cache-Control", "public, max-age=600");
    return res;
  }

  if (m === "GET" && p === "/api/post") {
    const post = slug(url.searchParams.get("post"));
    const voter = await voterId(request, env, post);
    const [{ n }] = (await env.DB.prepare("SELECT COUNT(*) AS n FROM likes WHERE post=?").bind(post).all()).results;
    const mine = await env.DB.prepare("SELECT 1 FROM likes WHERE post=? AND voter=?").bind(post, voter).first();
    const { results } = await env.DB.prepare(
      "SELECT id, nick, body, reply, created_at, replied_at FROM comments WHERE post=? AND status='approved' ORDER BY id ASC"
    ).bind(post).all();
    return json({ likes: n, liked: !!mine, comments: results });
  }

  if (m === "POST" && p === "/api/like") {
    const { post: raw } = await body(request);
    const post = slug(raw);
    const voter = await voterId(request, env, post);
    await env.DB.prepare("INSERT OR IGNORE INTO likes (post, voter, created_at) VALUES (?, ?, ?)")
      .bind(post, voter, now()).run();
    const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM likes WHERE post=?").bind(post).first();
    return json({ likes: n, liked: true });
  }

  if (m === "POST" && p === "/api/comments") {
    const data = await body(request);
    if (data.website) return json({ ok: true, pending: true }); // 스팸봇용 숨은 칸
    const post = slug(data.post);
    const nick = clean(data.nick, MAX_NICK);
    const text = clean(data.body, MAX_BODY, true);
    if (!nick) throw err(400, "닉네임을 적어 주세요.");
    if (text.length < 2) throw err(400, "댓글 내용을 적어 주세요.");
    const who = await ipHash(request, env);
    const { n } = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM comments WHERE ip_hash=? AND created_at > ?"
    ).bind(who, now() - 3600).first();
    if (n >= COMMENTS_PER_HOUR) throw err(429, "잠시 후 다시 남겨 주세요.");
    await env.DB.prepare(
      "INSERT INTO comments (post, nick, body, status, ip_hash, created_at) VALUES (?, ?, ?, 'pending', ?, ?)"
    ).bind(post, nick, text, who, now()).run();
    return json({ ok: true, pending: true });
  }

  if (m === "POST" && p === "/api/consult") {
    const d = await body(request);
    if (d.website) return json({ ok: true }); // 스팸봇용 숨은 칸
    const pick = (v, list) => (list.includes(v) ? v : "");
    const who = pick(d.who, ["학생", "학부모"]);
    const name = clean(d.name, 20);
    const grade = pick(d.grade, ["중3", "고1", "고2", "고3", "N수", "기타"]);
    const track = pick(d.track, ["인문·사회", "상경", "자연·공학", "의약", "예체능", "아직 모르겠어요", ""]);
    // 예전 항목(세특 작성법·수행평가)도 받아 둬요: 열려 있던 옛 화면에서 보낸 신청이 버려지지 않게
    const TOPICS = ["과목 선택", "수행평가·세특", "내신 공부법", "면접 대비", "대학·전형", "기타", "세특 작성법", "수행평가"];
    const topics = (Array.isArray(d.topics) ? d.topics : []).filter(t => TOPICS.includes(t)).slice(0, 8).join(", ");
    const question = clean(d.question, MAX_BODY, true);
    const method = pick(d.method, ["전화", "문자", "카카오톡"]);
    const contact = clean(d.contact, 40);
    const timePref = clean(d.time, 40);
    if (!who) throw err(400, "신청하시는 분을 골라 주세요.");
    if (!name) throw err(400, "이름(또는 호칭)을 적어 주세요.");
    if (!grade) throw err(400, "학년을 골라 주세요.");
    if (!method) throw err(400, "연락받을 방법을 골라 주세요.");
    if (!/^[0-9+\-\s()]{9,20}$/.test(contact) && method !== "카카오톡") throw err(400, "연락처를 정확히 적어 주세요.");
    if (contact.length < 3) throw err(400, "연락처를 적어 주세요.");
    if (d.agree_privacy !== true) throw err(400, "개인정보 수집·이용에 동의해 주세요.");
    if (d.agree_age !== true) throw err(400, "만 14세 이상인지 확인해 주세요.");
    const ip = await ipHash(request, env);
    // 같은 연락처로 하루 안에 다시 보내면 새로 저장하지 않고 '이미 접수됨'으로 알려요
    const digits = contact.replace(/\D/g, "");
    const dup = await env.DB.prepare(
      "SELECT id FROM consults WHERE created_at > ? AND (contact = ? OR (? <> '' AND REPLACE(REPLACE(REPLACE(contact,'-',''),' ',''),'+','') = ?)) LIMIT 1"
    ).bind(now() - 86400, contact, digits.length >= 9 ? digits : "", digits).first();
    if (dup) return json({ ok: true, duplicate: true });
    const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM consults WHERE ip_hash=? AND created_at > ?").bind(ip, now() - 86400).first();
    if (n >= CONSULTS_PER_DAY) throw err(429, "지금은 같은 곳에서 신청이 많아 잠시 막혀 있어요. 02-459-4945로 전화 주시면 바로 도와드릴게요.");
    await env.DB.prepare(
      "INSERT INTO consults (who, name, grade, track, topics, question, method, contact, time_pref, status, ip_hash, consent_at, created_at) VALUES (?,?,?,?,?,?,?,?,?, 'new', ?, ?, ?)"
    ).bind(who, name, grade, track, topics, question, method, contact, timePref, ip, now(), now()).run();
    return json({ ok: true });
  }

  // ---------- 영단어 스피드퀴즈 (/quiz/) ----------
  if (p.startsWith("/api/quiz/")) {
    await ensureQuiz(env);
    const prizeSec = quizPrizeSec(env);
    if (m === "GET" && p === "/api/quiz/top") {
      return json({ top: await quizTop(env), prize_sec: prizeSec, month: monthLabel() });
    }
    if (m === "POST" && p === "/api/quiz/score") {
      const d = await body(request);
      const name = clean(d.name, QUIZ_NICK).replace(/[<>]/g, "");
      const time = Math.round(Number(d.time) * 10) / 10;
      if (!name) throw err(400, "닉네임을 적어 주세요.");
      if (!(time >= QUIZ_MIN_SEC && time <= 3600)) throw err(400, "기록이 올바르지 않아요.");
      const ip = await ipHash(request, env);
      const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM quiz_scores WHERE ip_hash=? AND created_at > ?").bind(ip, now() - 3600).first();
      if (n >= QUIZ_PER_HOUR) throw err(429, "잠시 후 다시 도전해 주세요.");
      await env.DB.prepare("INSERT INTO quiz_scores (name, time, ip_hash, created_at, src) VALUES (?,?,?,?,?)").bind(name, time, ip, now(), quizSrc(d.src)).run();
      // 순위: 닉네임마다 가장 좋은 기록 하나로 줄 세움
      const { r } = await env.DB.prepare(
        "SELECT COUNT(*) AS r FROM (SELECT name, MIN(time) t FROM quiz_scores WHERE hidden=0 AND created_at >= ? GROUP BY name) WHERE t < ? AND name <> ?"
      ).bind(monthStart(), time, name).first();
      return json({ rank: r + 1, top: await quizTop(env), prize_sec: prizeSec, month: monthLabel(), prize: true });   // 끝까지 푼 모든 학생이 말랑이 신청 가능 (2026-12-10 사용자 결정)
    }
    if (m === "POST" && p === "/api/quiz/start") {
      // 시작 버튼을 누를 때마다 남겨요. IP 주소 자체는 저장하지 않고 되돌릴 수 없게 바꾼 값만 남겨요.
      const ip = await ipHash(request, env), t = now(), day = kstDay(t);
      let src = ""; try { src = quizSrc((await body(request)).src); } catch (e) {}
      const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM quiz_starts WHERE ip_hash=? AND day=?").bind(ip, day).first();
      if (n < 500) await env.DB.prepare("INSERT INTO quiz_starts (day, ip_hash, created_at, src) VALUES (?,?,?,?)").bind(day, ip, t, src).run();
      return json({ ok: true });
    }
    if (m === "POST" && p === "/api/quiz/answers") {
      // 이름·연락처와 연결하지 않는 익명 기록이에요. 한 판(21문제)을 끝냈을 때 한 번에 받아요.
      const d = await body(request);
      const list = Array.isArray(d.answers) ? d.answers.slice(0, 30) : [];
      const W = /^[a-z]{1,30}$/;
      const rows = [];
      for (const a of list) {
        if (!Array.isArray(a) || !W.test(a[0] || "")) continue;
        const lv = [1, 2, 3].includes(Number(a[1])) ? Number(a[1]) : 0;
        const ok = a[2] ? 1 : 0;
        const ms = Math.max(0, Math.min(600000, Math.round(Number(a[3]) || 0)));
        const wrong = String(a[4] || "").split("|").filter(x => W.test(x)).slice(0, 3).join("|");
        rows.push([a[0], lv, ok, ms, wrong]);
      }
      if (!rows.length) return json({ ok: true });
      const ip = await ipHash(request, env);
      const { n } = await env.DB.prepare("SELECT COUNT(DISTINCT game) AS n FROM quiz_answers WHERE ip_hash=? AND created_at > ?").bind(ip, now() - 3600).first();
      if (n >= QUIZ_PER_HOUR) return json({ ok: true, skipped: true });
      const game = crypto.randomUUID().slice(0, 12), t = now(), day = kstDay(t);
      await env.DB.batch(rows.map(r => env.DB.prepare(
        "INSERT INTO quiz_answers (game, day, word, lv, first_ok, ms, wrong, ip_hash, created_at) VALUES (?,?,?,?,?,?,?,?,?)"
      ).bind(game, day, r[0], r[1], r[2], r[3], r[4], ip, t)));
      return json({ ok: true });
    }
    if (m === "POST" && p === "/api/quiz/prize") {
      const d = await body(request);
      const name = clean(d.name, QUIZ_NICK).replace(/[<>]/g, "");
      const time = Math.round(Number(d.time) * 10) / 10;
      const phone = String(d.phone || "").replace(/\D/g, "");
      if (!/^01[016789]\d{7,8}$/.test(phone)) throw err(400, "휴대전화번호를 정확히 적어 주세요.");
      if (d.agree_age !== true) throw err(400, "만 14세 이상만 신청할 수 있어요.");
      if (d.agree_prize !== true) throw err(400, "경품 발송을 위한 필수 동의가 필요해요.");
      if (!(time >= QUIZ_MIN_SEC)) throw err(400, "경품 기준 기록이 아니에요.");
      // 2026-12-10: 40초 기준을 없애고 끝까지 푼 모든 학생의 신청을 받아요 (8초 미만은 위에서 거절, 같은 번호 한 달 1번은 아래에서)
      const ip = await ipHash(request, env);
      // 방금(1시간 안) 같은 곳에서 저장된 같은 기록이 있어야 신청을 받아요
      const ok = await env.DB.prepare("SELECT id FROM quiz_scores WHERE ip_hash=? AND name=? AND time=? AND created_at > ? LIMIT 1")
        .bind(ip, name, time, now() - 3600).first();
      if (!ok) throw err(400, "기록을 확인할 수 없어요. 퀴즈를 다시 풀어 주세요.");
      // 같은 번호는 한 달에 한 번만 (매달 순위가 새로 시작하므로)
      const dup = await env.DB.prepare("SELECT id, time FROM quiz_prizes WHERE phone=? AND created_at >= ? LIMIT 1").bind(phone, monthStart()).first();
      if (dup) {
        // 이번 달 더 좋은 기록으로 다시 신청하면 기록만 바꿔 줘요 (1~3위 확인용)
        if (time < dup.time) await env.DB.prepare("UPDATE quiz_prizes SET name=?, time=? WHERE id=?").bind(name, time, dup.id).run();
        return json({ ok: true, duplicate: true });
      }
      await env.DB.prepare(
        "INSERT INTO quiz_prizes (name, time, phone, agree_ad, status, ip_hash, consent_at, created_at, src) VALUES (?,?,?,?, 'new', ?, ?, ?, ?)"
      ).bind(name, time, phone, d.agree_ad === true ? 1 : 0, ip, now(), now(), quizSrc(d.src)).run();
      return json({ ok: true });
    }
    return json({ error: "not_found" }, 404);
  }

  // 방문 현황 요약: 관리자 토큰 또는 방문 현황 비밀번호(STATS_PASSWORD)의 해시로 열려요. 신청자는 이름·날짜·상태만 주고 연락처는 주지 않아요.
  if (m === "GET" && p === "/api/admin/stats") {
    await requireStats(request, env);
    const days = Math.max(1, Math.min(90, Number(url.searchParams.get("days")) || 28));
    try { return json(await stats(env, days)); }
    catch (e) { if (!/no such table/i.test(String(e && e.message))) throw e; await ensureHits(env); return json(await stats(env, days)); }
  }

  if (p.startsWith("/api/admin/")) {
    await requireAdmin(request, env);
    if (p.startsWith("/api/admin/quiz")) await ensureQuiz(env);
    if (m === "GET" && p === "/api/admin/quiz") {
      await purgeOld(env);
      const status = url.searchParams.get("status") || "new";
      if (!["new", "sent"].includes(status)) throw err(400, "bad_status");
      const { results } = await env.DB.prepare(
        // best: 신청한 사람(같은 닉네임·같은 접속)의 그달 가장 좋은 기록. 신청 뒤 더 잘 푼 판도 반영
        "SELECT p.id, p.name, p.time, p.phone, p.agree_ad, p.status, p.created_at, p.sent_at, p.src, " +
        "COALESCE((SELECT MIN(s.time) FROM quiz_scores s WHERE s.name=p.name AND s.ip_hash=p.ip_hash AND s.hidden=0 " +
        "AND strftime('%Y%m', s.created_at, 'unixepoch', '+9 hours') = strftime('%Y%m', p.created_at, 'unixepoch', '+9 hours')), p.time) AS best " +
        "FROM quiz_prizes p WHERE p.status=? ORDER BY best ASC, p.id ASC LIMIT 500"
      ).bind(status).all();
      const scores = (await env.DB.prepare(
        "SELECT id, name, time, created_at FROM quiz_scores WHERE hidden=0 AND created_at >= ? ORDER BY time ASC LIMIT 30"
      ).bind(monthStart()).all()).results;
      // 커피 쿠폰: 이번 달·지난달 1~3위 (닉네임으로 신청 번호를 찾아 붙임)
      const winners = [];
      for (const [label, from, to] of [[monthLabel(), monthStart(), now() + 1], [monthLabel(-1), monthStart(-1), monthStart()]]) {
        const top = (await env.DB.prepare(
          "SELECT name, MIN(time) AS time FROM quiz_scores WHERE hidden=0 AND created_at >= ? AND created_at < ? GROUP BY name ORDER BY time ASC, MIN(id) ASC LIMIT 3"
        ).bind(from, to).all()).results;
        for (let i = 0; i < top.length; i++) {
          const pr = await env.DB.prepare("SELECT phone, status FROM quiz_prizes WHERE name=? AND created_at >= ? AND created_at < ? ORDER BY time ASC LIMIT 1")
            .bind(top[i].name, from, to + 30 * 86400).first();
          winners.push({ month: label, rank: i + 1, name: top[i].name, time: top[i].time, phone: pr ? pr.phone : null });
        }
      }
      // 퀴즈 푼 사람 명단 (이번 달, 최근 푼 순서): 닉네임별 최고 기록·판 수·마지막 시각 + 경품 신청 상태
      const people = (await env.DB.prepare(
        "SELECT name, MIN(time) AS best, COUNT(*) AS n, MAX(created_at) AS last FROM quiz_scores WHERE hidden=0 AND created_at >= ? GROUP BY name ORDER BY last DESC LIMIT 50"
      ).bind(monthStart()).all()).results;
      const ps = {};
      for (const r of (await env.DB.prepare("SELECT name, status FROM quiz_prizes WHERE created_at >= ?").bind(monthStart()).all()).results)
        if (ps[r.name] !== "new") ps[r.name] = r.status;
      const recent = people.map(r => ({ name: r.name, best: r.best, n: r.n, last: r.last, prize: ps[r.name] || null }));
      return json({ prizes: results, scores, winners, recent, prize_sec: quizPrizeSec(env), month: monthLabel() });
    }
    const mq = p.match(/^\/api\/admin\/quiz\/(\d+)$/);
    if (m === "POST" && mq) {
      const id = Number(mq[1]);
      const { action } = await body(request);
      if (action === "sent") await env.DB.prepare("UPDATE quiz_prizes SET status='sent', sent_at=? WHERE id=?").bind(now(), id).run();
      else if (action === "new") await env.DB.prepare("UPDATE quiz_prizes SET status='new', sent_at=NULL WHERE id=?").bind(id).run();
      else if (action === "delete") await env.DB.prepare("DELETE FROM quiz_prizes WHERE id=?").bind(id).run();
      else throw err(400, "bad_action");
      return json({ ok: true });
    }
    if (m === "GET" && p === "/api/admin/quiz-starts") {
      const days = Math.max(1, Math.min(90, Number(url.searchParams.get("days")) || 14));
      const from = now() - days * 86400, today = kstDay(now());
      const q = (sql, ...b) => env.DB.prepare(sql).bind(...b);
      const [daily, done, people, recent, names, sStart, sScore, sPrize] = await env.DB.batch([
        q("SELECT day, COUNT(*) starts, COUNT(DISTINCT ip_hash) people FROM quiz_starts WHERE created_at >= ? GROUP BY day ORDER BY day DESC", from),
        q("SELECT day, COUNT(DISTINCT game) finished FROM quiz_answers WHERE created_at >= ? GROUP BY day", from),
        q("SELECT ip_hash, COUNT(*) tries, MIN(created_at) first_at, MAX(created_at) last_at FROM quiz_starts WHERE day=? GROUP BY ip_hash ORDER BY tries DESC LIMIT 50", today),
        q("SELECT ip_hash, created_at FROM quiz_starts ORDER BY id DESC LIMIT 60"),
        q("SELECT ip_hash, name, MIN(time) best, COUNT(*) n FROM quiz_scores WHERE created_at >= ? GROUP BY ip_hash, name", from),
        // 유입 경로별 (같은 기간): 시작 횟수·사람 수, 끝까지 풀어 기록을 남긴 판 수, 경품 신청 수
        q("SELECT src, COUNT(*) starts, COUNT(DISTINCT ip_hash) people FROM quiz_starts WHERE created_at >= ? GROUP BY src", from),
        q("SELECT src, COUNT(*) games FROM quiz_scores WHERE created_at >= ? GROUP BY src", from),
        q("SELECT src, COUNT(*) prizes FROM quiz_prizes WHERE created_at >= ? GROUP BY src", from),
      ]);
      const sources = {};
      const S = k => (sources[k || ""] ||= { src: k || "", starts: 0, people: 0, games: 0, prizes: 0 });
      for (const r of sStart.results) Object.assign(S(r.src), { starts: r.starts, people: r.people });
      for (const r of sScore.results) S(r.src).games = r.games;
      for (const r of sPrize.results) S(r.src).prizes = r.prizes;
      const fin = Object.fromEntries(done.results.map(r => [r.day, r.finished]));
      const nick = {};   // 같은 방문자가 남긴 닉네임 (완주해서 기록을 남긴 경우만)
      for (const r of names.results) (nick[r.ip_hash] ||= []).push(r.name);
      const id = h => h.slice(0, 6);
      return json({
        days, today,
        sources: Object.values(sources).sort((a, b) => b.starts - a.starts),
        daily: daily.results.map(r => ({ day: r.day, starts: r.starts, people: r.people, finished: fin[r.day] || 0 })),
        today_people: people.results.map(r => ({ visitor: id(r.ip_hash), tries: r.tries, first_at: r.first_at, last_at: r.last_at, names: (nick[r.ip_hash] || []).slice(0, 3) })),
        recent: recent.results.map(r => ({ visitor: id(r.ip_hash), at: r.created_at, names: (nick[r.ip_hash] || []).slice(0, 2) })),
      });
    }
    if (m === "GET" && p === "/api/admin/quiz-stats") {
      const days = Math.max(1, Math.min(400, Number(url.searchParams.get("days")) || 30));
      const from = now() - days * 86400;
      const q = (sql, ...b) => env.DB.prepare(sql).bind(...b);
      const [tot, byLv, hard, slow, wrongs, daily] = await env.DB.batch([
        q("SELECT COUNT(DISTINCT game) games, COUNT(*) answers, SUM(first_ok) ok, AVG(ms) ms FROM quiz_answers WHERE created_at >= ?", from),
        q("SELECT lv, COUNT(*) n, SUM(first_ok) ok, AVG(ms) ms FROM quiz_answers WHERE created_at >= ? GROUP BY lv ORDER BY lv", from),
        q("SELECT word, lv, COUNT(*) n, SUM(first_ok) ok, AVG(ms) ms FROM quiz_answers WHERE created_at >= ? GROUP BY word HAVING n >= 3 ORDER BY (1.0*SUM(first_ok)/COUNT(*)) ASC, n DESC LIMIT 30", from),
        q("SELECT word, lv, COUNT(*) n, AVG(ms) ms FROM quiz_answers WHERE created_at >= ? GROUP BY word HAVING n >= 3 ORDER BY ms DESC LIMIT 15", from),
        q("SELECT word, wrong FROM quiz_answers WHERE created_at >= ? AND wrong <> '' ORDER BY id DESC LIMIT 5000", from),
        q("SELECT day, COUNT(DISTINCT game) games, COUNT(*) n, SUM(first_ok) ok FROM quiz_answers WHERE created_at >= ? GROUP BY day ORDER BY day", from),
      ]);
      // 자주 고른 오답: (정답 단어 → 고른 오답 단어) 짝을 셈
      const pairs = {};
      for (const r of wrongs.results) for (const w of String(r.wrong).split("|")) if (w) { const k = r.word + "→" + w; pairs[k] = (pairs[k] || 0) + 1; }
      const confused = Object.entries(pairs).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([k, n]) => { const [word, picked] = k.split("→"); return { word, picked, n }; });
      return json({ days, total: tot.results[0], by_level: byLv.results, hardest: hard.results, slowest: slow.results, confused, daily: daily.results });
    }
    const ms2 = p.match(/^\/api\/admin\/quiz-score\/(\d+)$/);
    if (m === "POST" && ms2) {
      await env.DB.prepare("UPDATE quiz_scores SET hidden=1 WHERE id=?").bind(Number(ms2[1])).run();
      return json({ ok: true });
    }
    if (m === "GET" && p === "/api/admin/consults") {
      await purgeOld(env);
      const status = url.searchParams.get("status") || "new";
      if (!["new", "contacted", "done"].includes(status)) throw err(400, "bad_status");
      const { results } = await env.DB.prepare(
        "SELECT id, who, name, grade, track, topics, question, method, contact, time_pref, status, memo, created_at FROM consults WHERE status=? ORDER BY id DESC LIMIT 300"
      ).bind(status).all();
      return json({ consults: results });
    }
    const mc = p.match(/^\/api\/admin\/consults\/(\d+)$/);
    if (m === "POST" && mc) {
      const id = Number(mc[1]);
      const { action, memo } = await body(request);
      if (["new", "contacted", "done"].includes(action)) {
        await env.DB.prepare("UPDATE consults SET status=? WHERE id=?").bind(action, id).run();
      } else if (action === "memo") {
        await env.DB.prepare("UPDATE consults SET memo=? WHERE id=?").bind(clean(memo, MAX_BODY, true) || null, id).run();
      } else if (action === "delete") {
        await env.DB.prepare("DELETE FROM consults WHERE id=?").bind(id).run();
      } else throw err(400, "bad_action");
      return json({ ok: true });
    }
    if (m === "GET" && p === "/api/admin/comments") {
      const status = url.searchParams.get("status") || "pending";
      if (!["pending", "approved", "rejected"].includes(status)) throw err(400, "bad_status");
      const { results } = await env.DB.prepare(
        "SELECT id, post, nick, body, reply, status, created_at FROM comments WHERE status=? ORDER BY id DESC LIMIT 200"
      ).bind(status).all();
      return json({ comments: results });
    }
    const mm = p.match(/^\/api\/admin\/comments\/(\d+)$/);
    if (m === "POST" && mm) {
      const id = Number(mm[1]);
      const { action, reply } = await body(request);
      if (action === "approve" || action === "reject") {
        await env.DB.prepare("UPDATE comments SET status=? WHERE id=?").bind(action === "approve" ? "approved" : "rejected", id).run();
      } else if (action === "delete") {
        await env.DB.prepare("DELETE FROM comments WHERE id=?").bind(id).run();
      } else if (action === "reply") {
        const r = clean(reply, MAX_BODY, true);
        await env.DB.prepare("UPDATE comments SET reply=?, replied_at=? WHERE id=?").bind(r || null, r ? now() : null, id).run();
      } else throw err(400, "bad_action");
      return json({ ok: true });
    }
  }

  return json({ error: "not_found" }, 404);
}

// 보관 기간(RETENTION_DAYS, 기본 180일)이 지난 상담 신청은 자동으로 지워요.
async function purgeOld(env) {
  const days = Number(env.RETENTION_DAYS || 180);
  await env.DB.prepare("DELETE FROM consults WHERE created_at < ?").bind(now() - days * 86400).run();
  // 퀴즈 경품: 발송 후 30일이 지나면 삭제 (광고·홍보 수신에 동의한 번호는 동의 철회 때까지 남김)
  //            발송하지 않은 신청도 180일이 지나면 삭제 · 퀴즈 기록은 400일 보관
  try {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM quiz_prizes WHERE status='sent' AND agree_ad=0 AND sent_at < ?").bind(now() - 30 * 86400),
      env.DB.prepare("DELETE FROM quiz_prizes WHERE status='new' AND agree_ad=0 AND created_at < ?").bind(now() - days * 86400),
      env.DB.prepare("DELETE FROM quiz_scores WHERE created_at < ?").bind(now() - 400 * 86400),
      env.DB.prepare("DELETE FROM quiz_answers WHERE created_at < ?").bind(now() - 400 * 86400),
      env.DB.prepare("DELETE FROM quiz_starts WHERE created_at < ?").bind(now() - 400 * 86400),
    ]);
  } catch (e) {}
  // 방문 기록은 400일(HITS_RETENTION_DAYS)까지만 보관해요.
  try { await env.DB.prepare("DELETE FROM hits WHERE ts < ?").bind(now() - Number(env.HITS_RETENTION_DAYS || 400) * 86400).run(); } catch (e) {}
}

// ---------- 자체 방문 집계 ----------
// hits 표는 처음 기록이 들어올 때 자동으로 만들어져요 (schema.sql에도 같은 내용이 있어요).
const HITS_SQL = [
  `CREATE TABLE IF NOT EXISTS hits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL, day TEXT NOT NULL,
    vid TEXT NOT NULL, sid TEXT NOT NULL,
    type TEXT NOT NULL, path TEXT NOT NULL, title TEXT, prev TEXT,
    name TEXT, params TEXT,
    src TEXT, medium TEXT, campaign TEXT, kw TEXT, landing TEXT,
    device TEXT, country TEXT, ms INTEGER, scroll INTEGER)`,
  "CREATE INDEX IF NOT EXISTS idx_hits_day ON hits (day, type)",
  "CREATE INDEX IF NOT EXISTS idx_hits_vid ON hits (vid, day)",
];
async function ensureHits(env) { await env.DB.batch(HITS_SQL.map(q => env.DB.prepare(q))); }

const BOT_RE = /bot|crawl|spider|slurp|facebookexternalhit|headless|lighthouse|pagespeed|preview|monitor|curl|wget|python|scrapy|yeti|ahrefs|semrush|gptbot/i;
const ID_RE = /^[a-f0-9]{16,32}$/;
const EVENT_RE = /^[a-z0-9_]{1,40}$/;
function kstDay(t) { const d = new Date((t + 32400) * 1000); return d.toISOString().slice(0, 10).replace(/-/g, ""); }

// 어디서 들어왔는지: utm → 이전 페이지 주소 → 앱 안 브라우저 순서로 판단해요.
function sourceOf(ref, us, um, uc, ua) {
  if (us) return { src: us.toLowerCase(), medium: (um || "utm").toLowerCase(), campaign: uc || "", kw: "" };
  let host = "", sp = null;
  try { const u = new URL(ref); host = u.hostname.replace(/^(www|m)\./, ""); sp = u.searchParams; } catch {}
  if (/(^|\.)hakjongfighter\.com$/.test(host)) host = "";
  const o = (src, medium, kw = "") => ({ src, medium, campaign: "", kw: clean(kw, 60) });
  if (!host) {
    if (/Instagram/i.test(ua)) return o("instagram", "app");
    if (/KAKAOTALK/i.test(ua)) return o("kakaotalk", "app");
    if (/FBAN|FBAV|FB_IAB/i.test(ua)) return o("facebook", "app");
    if (/Barcelona/i.test(ua)) return o("threads", "app");
    if (/NAVER\(inapp/i.test(ua)) return o("naver", "app");
    return o("(direct)", "(none)");
  }
  const kw = k => (sp && sp.get(k)) || "";
  if (/(^|\.)blog\.naver\.com$/.test(host)) return o("blog.naver.com", "referral");
  if (/(^|\.)cafe\.naver\.com$/.test(host)) return o("cafe.naver.com", "referral");
  if (/(^|\.)naver\.com$/.test(host)) return o("naver", "organic", kw("query"));
  if (/(^|\.)google\./.test(host)) return o("google", "organic", kw("q"));
  if (/(^|\.)daum\.net$/.test(host)) return o("daum", "organic", kw("q"));
  if (/(^|\.)bing\.com$/.test(host)) return o("bing", "organic", kw("q"));
  if (/instagram\.com$/.test(host)) return o("instagram", "social");
  if (/facebook\.com$/.test(host)) return o("facebook", "social");
  if (/threads\.(net|com)$/.test(host)) return o("threads", "social");
  if (/(youtube\.com|youtu\.be)$/.test(host)) return o("youtube", "social");
  if (/kakao\.com$/.test(host)) return o("kakao", "social");
  if (/^(t\.co|x\.com|twitter\.com)$/.test(host)) return o("x", "social");
  return o(host.slice(0, 60), "referral");
}

async function track(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  if (!allowed.includes(origin)) return;                       // 우리 사이트에서 온 기록만 받음
  const ua = request.headers.get("User-Agent") || "";
  if (BOT_RE.test(ua)) return;
  const d = await body(request);
  const type = ["pv", "ev", "eng"].includes(d.t) ? d.t : "";
  if (!type || !ID_RE.test(d.v || "") || !ID_RE.test(d.s || "")) return;
  const path = clean(d.p, 200);
  if (!path.startsWith("/") || /^\/(stats|blog\/admin)(\/|$)/.test(path)) return;
  const name = type === "ev" ? String(d.n || "") : null;
  if (type === "ev" && !EVENT_RE.test(name)) return;
  let params = null;
  if (type === "ev" && d.pr && typeof d.pr === "object") {
    const keep = {};
    for (const [k, v] of Object.entries(d.pr).slice(0, 6)) if (/^[a-z_]{1,30}$/.test(k)) keep[k] = clean(String(v), 80);
    params = JSON.stringify(keep);
  }
  const s = sourceOf(clean(d.r, 300), clean(d.us, 60), clean(d.um, 60), clean(d.uc, 80), ua);
  const device = /iPad|Tablet/i.test(ua) ? "tablet" : /Mobi|Android|iPhone/i.test(ua) ? "mobile" : "desktop";
  const country = (request.cf && request.cf.country) || "";
  const t = now();
  const row = [t, kstDay(t), d.v, d.s, type, path, type === "pv" ? clean(d.ti, 120) : null, clean(d.pp, 200) || null, name, params,
    s.src, s.medium, s.campaign, s.kw, clean(d.l, 200) || path, device, country,
    type === "eng" ? Math.max(0, Math.min(1800000, Math.round(Number(d.ms) || 0))) : null,
    type === "eng" ? Math.max(0, Math.min(100, Math.round(Number(d.sc) || 0))) : null];
  const ins = () => env.DB.prepare(
    "INSERT INTO hits (ts, day, vid, sid, type, path, title, prev, name, params, src, medium, campaign, kw, landing, device, country, ms, scroll) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
  ).bind(...row).run();
  try { await ins(); }
  catch (e) { if (!/no such table/i.test(String(e && e.message))) throw e; await ensureHits(env); await ins(); }
}

// 방문 현황 페이지가 그대로 그릴 수 있게, GA4에서 받던 것과 같은 모양으로 돌려줘요.
// 기본은 한국에서 접속한 방문만 세고, 전체·나라별 숫자는 all에 따로 담아요.
// 질의가 수십 개라 하나씩 보내면 10초 넘게 걸려서, 한 묶음(batch)으로 한 번에 보내요.
async function stats(env, days) {
  const t = now();
  const dayAt = i => kstDay(t - i * 86400);
  const c0 = dayAt(days - 1), c1 = dayAt(0), p0 = dayAt(days * 2 - 1), p1 = dayAt(days);
  const KR = "country='KR'";
  const MS = "SUM(CASE WHEN type='eng' THEN ms ELSE 0 END)";
  const SM = "src || ' / ' || medium";
  const W = `${KR} AND day BETWEEN ? AND ?`;

  const jobs = [];
  const Q = (sql, ...b) => jobs.push(env.DB.prepare(sql).bind(...b)) - 1;   // 묶음에 넣고 결과 자리 번호를 돌려줌

  const totalsQ = (a, b, extra = "") => {
    const w = `${KR} AND day BETWEEN ? AND ?${extra}`;
    return [
      Q(`SELECT COUNT(DISTINCT vid) u, COUNT(DISTINCT sid) s, SUM(type='pv') pv, ${MS} ms FROM hits WHERE ${w}`, a, b),
      Q(`SELECT COUNT(*) n FROM (SELECT vid, MIN(day) d FROM hits WHERE ${KR} GROUP BY vid) WHERE d BETWEEN ? AND ?`, a, b),
      Q(`SELECT COUNT(*) n FROM (SELECT sid FROM hits WHERE ${w} GROUP BY sid HAVING SUM(type='pv')>=2 OR SUM(type='ev')>=1 OR ${MS}>=10000)`, a, b),
    ];
  };
  const eventsQ = (a, b) => [
    Q(`SELECT name, COUNT(*) c, COUNT(DISTINCT vid) u FROM hits WHERE type='ev' AND ${KR} AND day BETWEEN ? AND ? GROUP BY name`, a, b),
    // 스크롤: 페이지를 90% 넘게 내려 본 경우 (GA4의 scroll과 같은 기준)
    Q(`SELECT COUNT(DISTINCT sid || path) c, COUNT(DISTINCT vid) u FROM hits WHERE type='eng' AND scroll>=90 AND ${KR} AND day BETWEEN ? AND ?`, a, b),
  ];
  const paramQ = key => Q(
    `SELECT name, json_extract(params, '$.${key}') v, COUNT(*) c FROM hits WHERE type='ev' AND ${W} AND json_extract(params, '$.${key}') IS NOT NULL GROUP BY name, v`, c0, c1);

  const BLOGX = " AND path LIKE '/blog/%'";
  const J = {
    tCur: totalsQ(c0, c1), tPrev: totalsQ(p0, p1), bCur: totalsQ(c0, c1, BLOGX), bPrev: totalsQ(p0, p1, BLOGX),
    eCur: eventsQ(c0, c1), ePrev: eventsQ(p0, p1),
    daily: Q(`SELECT day, COUNT(DISTINCT vid) u FROM hits WHERE ${W} GROUP BY day`, c0, c1),
    dailyEv: Q(`SELECT day, name, COUNT(*) c FROM hits WHERE type='ev' AND ${W} GROUP BY day, name`, c0, c1),
    channels: Q(`SELECT ${SM} sm, COUNT(DISTINCT sid) s FROM hits WHERE ${W} GROUP BY sm ORDER BY s DESC LIMIT 10`, c0, c1),
    channelEv: Q(`SELECT ${SM} sm, name, COUNT(*) c FROM hits WHERE type='ev' AND ${W} GROUP BY sm, name`, c0, c1),
    devices: Q(`SELECT device, COUNT(DISTINCT vid) u FROM hits WHERE ${W} GROUP BY device ORDER BY u DESC`, c0, c1),
    pages: Q(`SELECT path, MAX(title) title, SUM(type='pv') pv, COUNT(DISTINCT vid) u, ${MS} ms FROM hits WHERE ${W} GROUP BY path ORDER BY pv DESC LIMIT 200`, c0, c1),
    pageEv: Q(`SELECT path, name, COUNT(*) c, COUNT(DISTINCT vid) u FROM hits WHERE type='ev' AND ${W} GROUP BY path, name`, c0, c1),
    pageScroll: Q(`SELECT path, COUNT(DISTINCT sid) c, COUNT(DISTINCT vid) u FROM hits WHERE type='eng' AND scroll>=90 AND ${W} GROUP BY path`, c0, c1),
    blogLanding: Q(`SELECT ${SM} sm, COUNT(DISTINCT sid) s FROM hits WHERE ${W} AND landing LIKE '/blog/%' GROUP BY sm ORDER BY s DESC LIMIT 8`, c0, c1),
    // 신청 완료 직전에 보던 페이지 (블로그 글에서 넘어온 신청인지 알 수 있어요)
    consultSrc: Q(`SELECT COALESCE(prev, '') pv, COUNT(*) c FROM hits WHERE type='ev' AND name='consult_submit' AND ${W} GROUP BY pv`, c0, c1),
    // 검색해서 들어온 방문의 검색어 (네이버·다음처럼 검색어를 넘겨주는 곳만 잡혀요)
    search: Q(`SELECT kw, src, COUNT(DISTINCT sid) s FROM hits WHERE kw<>'' AND ${W} GROUP BY kw, src ORDER BY s DESC LIMIT 30`, c0, c1),
    searchVisits: Q(`SELECT src, COUNT(DISTINCT sid) s FROM hits WHERE medium='organic' AND ${W} GROUP BY src ORDER BY s DESC`, c0, c1),
    hours: Q(`SELECT CAST(strftime('%H', ts + 32400, 'unixepoch') AS INTEGER) h, COUNT(DISTINCT sid) s FROM hits WHERE ${W} GROUP BY h`, c0, c1),
    params: { cta_location: paramQ("cta_location"), audience: paramQ("audience"), stage: paramQ("stage"), place: paramQ("place") },
    first: Q("SELECT MIN(day) d, COUNT(*) n FROM hits"),
    allT: Q("SELECT COUNT(DISTINCT vid) u, COUNT(DISTINCT sid) s FROM hits WHERE day BETWEEN ? AND ?", c0, c1),
    countries: Q("SELECT country, COUNT(DISTINCT vid) u, COUNT(DISTINCT sid) s FROM hits WHERE day BETWEEN ? AND ? GROUP BY country ORDER BY u DESC LIMIT 12", c0, c1),
    periods: {},
  };

  // 랜딩페이지·블로그 방문을 오늘/어제/이번 주/이번 달/저번 달로 (한국 시간 기준)
  const kd0 = new Date((t + 32400) * 1000);
  const ymd = d => d.toISOString().slice(0, 10).replace(/-/g, "");
  const at = (y, mo, da) => new Date(Date.UTC(y, mo, da));
  const Y = kd0.getUTCFullYear(), Mo = kd0.getUTCMonth(), Da = kd0.getUTCDate();
  const spans = {
    today: [at(Y, Mo, Da), at(Y, Mo, Da)], yesterday: [at(Y, Mo, Da - 1), at(Y, Mo, Da - 1)],
    week: [at(Y, Mo, Da - ((kd0.getUTCDay() + 6) % 7)), at(Y, Mo, Da)],   // 이번 주 월요일부터
    month: [at(Y, Mo, 1), at(Y, Mo, Da)], last_month: [at(Y, Mo - 1, 1), at(Y, Mo, 0)],
  };
  const GROUPS = [["home", "path IN ('/', '/index.html')"], ["blog", "path LIKE '/blog/%'"],
    ["quiz", "path LIKE '/quiz/%' AND path NOT LIKE '/quiz/admin%'"]];
  for (const [k, [a, b]] of Object.entries(spans)) for (const [g, cond] of GROUPS)
    J.periods[g + "|" + k] = Q(`SELECT COUNT(DISTINCT vid) u, SUM(type='pv') pv FROM hits WHERE ${KR} AND day BETWEEN ? AND ? AND ${cond}`, ymd(a), ymd(b));

  // 신청 요약 + 최근 신청자 이름·날짜 (연락처·질문 내용은 주지 않아요. 자세한 내용은 관리 페이지에서)
  const consultsP = env.DB.prepare("SELECT name, status, who, grade, topics, created_at FROM consults ORDER BY id DESC").all()
    .then(r => r.results, e => { console.error("consults", e); return []; });

  const [batch, consultRows] = await Promise.all([env.DB.batch(jobs), consultsP]);
  const R = i => batch[i].results || [];
  const one = i => R(i)[0] || {};

  const totals = ([a, b, c]) => {
    const r = one(a), s = r.s || 0, ms = r.ms || 0;
    return { activeUsers: r.u || 0, newUsers: one(b).n || 0, sessions: s, screenPageViews: r.pv || 0,
      engagementRate: s ? (one(c).n || 0) / s : 0, averageSessionDuration: s ? ms / 1000 / s : 0, userEngagementDuration: ms / 1000 };
  };
  const events = ([a, b]) => {
    const ev = {}, eu = {};
    for (const r of R(a)) { ev[r.name] = r.c; eu[r.name] = r.u; }
    const sc = one(b);
    if (sc.c) { ev.scroll = sc.c; eu.scroll = sc.u; }
    return [ev, eu];
  };
  const [evC, euC] = events(J.eCur), [evP, euP] = events(J.ePrev);

  const byDay = {};
  for (const r of R(J.daily)) byDay[r.day] = r.u;
  const daily = [];
  for (let i = days - 1; i >= 0; i--) daily.push({ date: dayAt(i), activeUsers: byDay[dayAt(i)] || 0 });
  const dailyEvents = {};
  for (const r of R(J.dailyEv)) (dailyEvents[r.day] ||= {})[r.name] = r.c;

  const param = key => R(J.params[key]).map(r => ({ eventName: r.name, ["customEvent:" + key]: String(r.v), eventCount: r.c }));
  const sm = i => R(i).map(r => ({ sessionSourceMedium: r.sm, sessions: r.s }));

  const periods = { ranges: {}, home: {}, blog: {}, quiz: {} };
  for (const [k, [a, b]] of Object.entries(spans)) {
    periods.ranges[k] = [ymd(a), ymd(b)];
    for (const [g] of GROUPS) { const r = one(J.periods[g + "|" + k]); periods[g][k] = { users: r.u || 0, views: r.pv || 0 }; }
  }

  const consults = { total: 0, total28: 0, status: {}, who: {}, grade: {}, topics: {}, list: [] };
  for (const r of consultRows) {
    consults.total++;
    if (consults.list.length < 30) consults.list.push({ name: r.name, status: r.status, created_at: r.created_at });
    if (r.created_at >= t - days * 86400) consults.total28++;
    consults.status[r.status] = (consults.status[r.status] || 0) + 1;
    consults.who[r.who] = (consults.who[r.who] || 0) + 1;
    consults.grade[r.grade] = (consults.grade[r.grade] || 0) + 1;
    for (const tp of String(r.topics || "").split(",").map(x => x.trim()).filter(Boolean)) consults.topics[tp] = (consults.topics[tp] || 0) + 1;
  }

  const kd = kd0.toISOString();
  return {
    status: "ok", source: "own", scope: "KR",
    updated_at: kd.slice(0, 10) + " " + kd.slice(11, 16),
    first_day: one(J.first).d || null,
    periods, consults,
    period: { cur: [c0, c1] },
    totals: { cur: totals(J.tCur), prev: totals(J.tPrev) },
    events: { cur: evC, prev: evP },
    event_users: { cur: euC, prev: euP },
    daily, daily_events: dailyEvents,
    channels: sm(J.channels),
    channel_events: R(J.channelEv).map(r => ({ sessionSourceMedium: r.sm, eventName: r.name, eventCount: r.c })),
    devices: R(J.devices).map(r => ({ deviceCategory: r.device, activeUsers: r.u })),
    pages: R(J.pages).map(r => ({ pagePath: r.path, pageTitle: r.title || "", screenPageViews: r.pv || 0, activeUsers: r.u, userEngagementDuration: (r.ms || 0) / 1000 })),
    page_events: R(J.pageEv).concat(R(J.pageScroll).map(r => ({ ...r, name: "scroll" })))
      .map(r => ({ pagePath: r.path, eventName: r.name, eventCount: r.c, totalUsers: r.u })),
    blog: { totals: { cur: totals(J.bCur), prev: totals(J.bPrev) }, landing_channels: sm(J.blogLanding) },
    consult_sources: R(J.consultSrc).map(r => ({ pageReferrer: r.pv, eventCount: r.c })),
    search: { status: "ok", source: "referrer", rows: R(J.search).map(r => ({ query: r.kw, engine: r.src, clicks: r.s })) },
    search_visits: R(J.searchVisits).map(r => ({ engine: r.src, sessions: r.s })),
    hours: R(J.hours).map(r => ({ hour: r.h, sessions: r.s })),
    params: { cta_location: param("cta_location"), audience: param("audience"), stage: param("stage"), place: param("place") },
    all: {
      totals: { activeUsers: one(J.allT).u || 0, sessions: one(J.allT).s || 0 },
      countries: R(J.countries).map(r => ({ country: r.country || "(알 수 없음)", activeUsers: r.u, sessions: r.s })),
    },
  };
}

// ---------- 영단어 스피드퀴즈 ----------
const QUIZ_NICK = 10;
const QUIZ_MIN_SEC = 8;      // 21문제를 이보다 빨리 끝낸 기록은 조작으로 보고 받지 않아요
const QUIZ_PER_HOUR = 60;
const QUIZ_SQL = [
  `CREATE TABLE IF NOT EXISTS quiz_scores (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, time REAL NOT NULL,
    hidden INTEGER NOT NULL DEFAULT 0, ip_hash TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS idx_quiz_scores_time ON quiz_scores (hidden, time)",
  "CREATE INDEX IF NOT EXISTS idx_quiz_scores_ip ON quiz_scores (ip_hash, created_at)",
  `CREATE TABLE IF NOT EXISTS quiz_prizes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, time REAL NOT NULL, phone TEXT NOT NULL,
    agree_ad INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'new',
    ip_hash TEXT NOT NULL, consent_at INTEGER NOT NULL, created_at INTEGER NOT NULL, sent_at INTEGER)`,
  // 번호당 한 번 → 한 달에 한 번으로 바뀌어서 고유 색인을 일반 색인으로 바꿔요
  `CREATE TABLE IF NOT EXISTS quiz_answers (
    id INTEGER PRIMARY KEY AUTOINCREMENT, game TEXT NOT NULL, day TEXT NOT NULL, word TEXT NOT NULL, lv INTEGER NOT NULL,
    first_ok INTEGER NOT NULL, ms INTEGER NOT NULL, wrong TEXT NOT NULL DEFAULT '', ip_hash TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS idx_quiz_answers_time ON quiz_answers (created_at)",
  "CREATE INDEX IF NOT EXISTS idx_quiz_answers_word ON quiz_answers (word, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_quiz_answers_ip ON quiz_answers (ip_hash, created_at)",
  `CREATE TABLE IF NOT EXISTS quiz_starts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, ip_hash TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS idx_quiz_starts_day ON quiz_starts (day, ip_hash)",
  "CREATE INDEX IF NOT EXISTS idx_quiz_starts_time ON quiz_starts (created_at)",
  "DROP INDEX IF EXISTS idx_quiz_prizes_phone",
  "CREATE INDEX IF NOT EXISTS idx_quiz_prizes_phone_month ON quiz_prizes (phone, created_at)",
];
let quizReady = false;
async function ensureQuiz(env) {
  if (quizReady) return;
  await env.DB.batch(QUIZ_SQL.map(q => env.DB.prepare(q)));
  // 유입 경로(src) 칸 추가: 링크 ?from=ad 처럼 들어온 경로를 시작·기록·경품 신청에 함께 남겨요. 이미 있으면 그냥 넘어가요.
  for (const t of ["quiz_starts", "quiz_scores", "quiz_prizes"]) {
    try { await env.DB.prepare(`ALTER TABLE ${t} ADD COLUMN src TEXT NOT NULL DEFAULT ''`).run(); } catch (e) { /* duplicate column */ }
  }
  quizReady = true;
}
// 경품 기준 시간(초): Cloudflare 변수 QUIZ_PRIZE_SEC 로 바꿀 수 있어요 (wrangler.toml)
// 유입 경로: 영문 소문자·숫자·-·_ 20자까지만 받아요 (예: ad, ig, yt). 그 밖의 값은 버려요.
function quizSrc(v) { v = String(v || "").toLowerCase().trim(); return /^[a-z0-9_-]{1,20}$/.test(v) ? v : ""; }
function quizPrizeSec(env) { const v = Number(env.QUIZ_PRIZE_SEC); return v > 0 ? v : 40; }
// 순위는 매달 1일 0시(한국 시간)에 새로 시작해요. 말일 기준 1~3위에게 커피 쿠폰.
function monthStart(offset = 0) {
  const k = new Date((now() + 32400) * 1000);
  return Date.UTC(k.getUTCFullYear(), k.getUTCMonth() + offset, 1) / 1000 - 32400;
}
function monthLabel(offset = 0) {
  const k = new Date((monthStart(offset) + 32400) * 1000);
  return k.getUTCFullYear() + "-" + String(k.getUTCMonth() + 1).padStart(2, "0");
}
async function quizTop(env) {
  const { results } = await env.DB.prepare(
    "SELECT name, MIN(time) AS time FROM quiz_scores WHERE hidden=0 AND created_at >= ? GROUP BY name ORDER BY time ASC, MIN(id) ASC LIMIT 5"   // 순위표 5위까지 (커피 쿠폰은 1·2·3위 그대로)
  ).bind(monthStart()).all();
  return results;
}

// ---------- 도우미 ----------
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
}
function err(status, message) { const e = new Error(message); e.status = status; return e; }
function now() { return Math.floor(Date.now() / 1000); }
function slug(v) { if (typeof v !== "string" || !SLUG_RE.test(v)) throw err(400, "bad_post"); return v; }
function clean(v, max, multiline = false) {
  if (typeof v !== "string") return "";
  let s = v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  s = multiline ? s.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n") : s.replace(/\s+/g, " ");
  return s.trim().slice(0, max);
}
async function body(request) {
  const len = Number(request.headers.get("Content-Length") || 0);
  if (len > 4096) throw err(413, "too_large");
  try { return await request.json(); } catch { throw err(400, "bad_json"); }
}
function corsHeaders(origin, env) {
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  const h = { "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Vary": "Origin" };
  if (allowed.includes(origin)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}
// ---------- 관리자 비밀번호 = 방문 현황 비밀번호 (STATS_PASSWORD) ----------
// 짧은 숫자 비밀번호는 추측 공격에 약해서, 틀린 시도를 막아요: 같은 곳에서 15분에 5번, 전체로 1시간에 30번 틀리면 잠깐 잠가요.
const PIN_FAIL_IP = 5, PIN_FAIL_IP_SEC = 15 * 60, PIN_FAIL_ALL = 30, PIN_FAIL_ALL_SEC = 3600;
async function ensureFails(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS admin_fails (id INTEGER PRIMARY KEY AUTOINCREMENT, ip_hash TEXT NOT NULL, created_at INTEGER NOT NULL)").run();
}
async function checkPin(request, env, got) {
  const pin = String(env.STATS_PASSWORD || "");
  if (!pin) throw err(401, "관리자 비밀번호가 아직 설정되지 않았어요.");
  await ensureFails(env);
  const ip = await ipHash(request, env);
  const t = now();
  const mine = await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_fails WHERE ip_hash=? AND created_at > ?").bind(ip, t - PIN_FAIL_IP_SEC).first();
  const all = await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_fails WHERE created_at > ?").bind(t - PIN_FAIL_ALL_SEC).first();
  if (mine.n >= PIN_FAIL_IP) throw err(429, "비밀번호를 여러 번 틀려서 15분 동안 잠겼어요.");
  if (all.n >= PIN_FAIL_ALL) throw err(429, "틀린 시도가 많아 1시간 동안 잠겼어요.");
  if (got.length === pin.length && safeEqual(got, pin)) return true;
  await env.DB.prepare("INSERT INTO admin_fails (ip_hash, created_at) VALUES (?, ?)").bind(ip, t).run();
  await env.DB.prepare("DELETE FROM admin_fails WHERE created_at < ?").bind(t - 86400).run();
  return false;
}
async function requireAdmin(request, env) {
  const got = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/, "").trim();
  if (!(await checkPin(request, env, got))) throw err(401, "unauthorized");
}
async function requireStats(request, env) {
  const got = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/, "");
  if (got && !got.startsWith("sp_")) { if (await checkPin(request, env, got)) return; throw err(401, "unauthorized"); }
  if (env.STATS_PASSWORD && got.startsWith("sp_")) {
    const want = "sp_" + await sha256("hf-stats|" + env.STATS_PASSWORD);
    if (got.length === want.length && safeEqual(got, want)) return;
  }
  throw err(401, "unauthorized");
}
function safeEqual(a, b) { let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }
async function sha256(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}
function clientIp(request) { return request.headers.get("CF-Connecting-IP") || "0.0.0.0"; }
// IP 주소 자체는 저장하지 않고, 비밀 SALT를 섞은 해시만 저장해요.
async function ipHash(request, env) { return sha256(`${env.SALT || ""}|ip|${clientIp(request)}`); }
async function voterId(request, env, post) {
  const ua = request.headers.get("User-Agent") || "";
  return sha256(`${env.SALT || ""}|like|${post}|${clientIp(request)}|${ua}`);
}
