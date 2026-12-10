// Where's Mr. Paul? — writes a fresh learning question for every object in the room.
// POST JSON { part: "questions", items: [{ n: "Telescope", s: "space", lv: "e"|"m"|"h" }], wish: "" }
//   -> { questions: [{ q, options[4], answer, fact }] }  (same order as items; null where one failed the check)
// Env: ANTHROPIC_API_KEY (required), CLAUDE_MODEL (writer, default Sonnet), CLAUDE_CHECK_MODEL (backup + fact-check, default Haiku)
// If anything fails, the page quietly uses its built-in questions, so the game never stops. Nothing about players is stored.

const MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-5-5";
const FAST = process.env.CLAUDE_CHECK_MODEL || "claude-haiku-5-5";
const HOURLY_LIMIT = 60;
const hits = new Map();

const LEVEL = {
  e: "EASY: a question most adults can answer. Basic, well-known facts about the object.",
  m: "MEDIUM: takes a little thought. A real 'hmm' moment, but fair for a curious adult.",
  h: "HARD: for the know-it-alls. Deeper history, science or a surprising detail, still answerable by a well-read person."
};
const SUBJECTS = { space: "Space", science: "Science", tech: "Tech", history: "History", nature: "Nature", music: "Music", sports: "Sports", inventions: "Inventions" };
const SAFE = "Everything must be family-friendly, true and checkable. Never about current politics, elections, religion debates, tragedies, violence, crime, drugs, or anything mean about groups of people. No private people. Keep examples national or worldwide, never local to one city. Never quote song lyrics, poems or passages from books.";

const Q_TOOL = {
  name: "room_questions",
  description: "One multiple-choice learning question for each object in Mr. Paul's study, in the same order as given.",
  input_schema: {
    type: "object",
    properties: {
      questions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            n: { type: "integer", description: "The object's number, exactly as given" },
            q: { type: "string", description: "The question, one sentence, plain everyday English. It MUST be about this exact object itself (how it works, where it came from, what it's made of, the science of it, a record or surprising fact about it). Never drift to a different object, even a related one." },
            answer: { type: "string", description: "The correct answer, short" },
            wrong: { type: "array", items: { type: "string" }, description: "Exactly 3 believable wrong answers, same style and length as the answer, clearly wrong to an expert" },
            fact: { type: "string", description: "A 'Nice job!' fact about the same object, 1-2 sentences, plain English. Include one key term in <b>bold</b> tags with its plain-English meaning in the same sentence." }
          },
          required: ["n", "q", "answer", "wrong", "fact"]
        }
      }
    },
    required: ["questions"]
  }
};

async function anthropic(body) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body)
  });
  if (!r.ok) { const t = await r.text().catch(() => ""); throw new Error("api_" + r.status + " " + t.slice(0, 200)); }
  return r.json();
}
async function callTool(system, tool, user, maxTokens, check, model) {
  const data = await anthropic({
    model, max_tokens: maxTokens, system,
    ...(/haiku/i.test(model) ? { thinking: { type: "disabled" } } : {}),
    tools: [tool], tool_choice: { type: "auto" },
    messages: [{ role: "user", content: user }]
  });
  if (data.stop_reason === "max_tokens") throw new Error("too_long");
  const block = (data.content || []).find(b => b.type === "tool_use");
  if (block && block.input && check(block.input)) return block.input;
  const txt = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("");
  const s = txt.indexOf("{"), e = txt.lastIndexOf("}");
  if (s >= 0 && e > s) { const j = JSON.parse(txt.slice(s, e + 1)); if (check(j)) return j; }
  throw new Error("bad_shape");
}
const clip = (s, n) => String(s == null ? "" : s).slice(0, n);
// only <b> survives in facts (bold keywords); everything else is plain text
const safeHtml = s => clip(s, 600).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/&lt;(\/?)b&gt;/g, "<$1b>");
const plain = s => clip(s, 200).replace(/[<>]/g, "");
function limited(req) {
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "x";
  const now = Date.now(), hr = 3600e3;
  const list = (hits.get(ip) || []).filter(t => now - t < hr);
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > HOURLY_LIMIT;
}

async function questions(body) {
  const items = (Array.isArray(body.items) ? body.items : []).slice(0, 24).map((it, i) => ({
    n: i + 1, name: plain(it && it.n), subj: SUBJECTS[it && it.s] || "General", lv: LEVEL[it && it.lv] ? it.lv : "m"
  })).filter(it => it.name);
  if (!items.length) return { questions: [] };
  const wish = plain(body.wish || "").slice(0, 120);
  const system = `You write questions for "Where's Mr. Paul?", a Learn...Wow! scavenger hunt for adults. Players tap an object in Mr. Paul's study and must answer a question about it to look behind it.
Rules:
- Every question is about the object itself. Tap the trumpet, get a trumpet question. Never ask about a different object, even a related one (no saxophone questions on the trumpet, no sundial questions on the hourglass).
- Plain, everyday English an adult understands on first read. No jargon; if a term is needed, explain it.
- Match each object's level: ${LEVEL.e} ${LEVEL.m} ${LEVEL.h}
- Exactly one correct answer. The 3 wrong answers are believable but clearly wrong.
- Vary the angle from object to object: how it works, history, inventor, materials, science, records, surprising facts.
- Accuracy matters most: use only facts you are certain of. If unsure, ask something simpler about the same object.
- ${SAFE}`;
  const user = `${wish ? `The player asked for: "${wish}". Lean the tone that way, but every question still stays on its own object.\n` : ""}Write one question for each object:\n` +
    items.map(it => `${it.n}. ${it.name} (${it.subj}, level ${it.lv.toUpperCase()})`).join("\n");
  const ok = j => Array.isArray(j.questions) && j.questions.length >= Math.ceil(items.length / 2);
  let out;
  try { out = await callTool(system, Q_TOOL, user, 7000, ok, MODEL); }
  catch (e) { console.error("retry:", e.message); out = await callTool(system, Q_TOOL, user, 7000, ok, FAST); }

  const byN = new Map();
  out.questions.forEach(q => {
    const n = parseInt(q.n, 10);
    if (!n || byN.has(n) || !q.q || !q.answer || !Array.isArray(q.wrong) || q.wrong.length < 3) return;
    const ans = plain(q.answer), wrong = q.wrong.slice(0, 3).map(plain);
    if (wrong.some(w => w.toLowerCase() === ans.toLowerCase())) return;
    byN.set(n, { q: plain(q.q), answer: ans, options: [ans].concat(wrong), fact: safeHtml(q.fact) });
  });

  // fact-check pass: a second reader drops anything wrong, off-object or unclear
  try {
    const list = items.filter(it => byN.has(it.n));
    const chk = await callTool(
      `You are a strict fact-checker for a family learning game for adults. ${SAFE} For each numbered item, it is OK only if: the question is about that exact object (not a different one), the marked answer is correct, none of the wrong answers could also be right, and the fact is true. When in doubt, mark it not OK.`,
      { name: "check", description: "Fact-check results", input_schema: { type: "object", properties: { bad: { type: "array", items: { type: "integer" }, description: "Numbers of the items that are NOT OK" } }, required: ["bad"] } },
      list.map(it => { const q = byN.get(it.n); return `${it.n}. Object: ${it.name}\n   Q: ${q.q}\n   Correct: ${q.answer} | Wrong: ${q.options.slice(1).join(" / ")}\n   Fact: ${q.fact.replace(/<\/?b>/g, "")}`; }).join("\n"),
      1200, j => Array.isArray(j.bad), FAST);
    chk.bad.forEach(n => byN.delete(parseInt(n, 10)));
  } catch (e) { console.error("check skipped:", e.message); }

  return { questions: items.map(it => byN.get(it.n) || null) };
}

module.exports = async (req, res) => {
  if (!(await require("./_lwgate")(req, res, "wheres-mr-paul"))) return;
  if (!allowedRequest(req)) return blockRequest(res);
  if (req.method === "GET") return res.json({ ok: true, version: 1, anthropic_key_set: !!process.env.ANTHROPIC_API_KEY, model: MODEL, fast_model: FAST });
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: "missing_key" });
  if (limited(req)) return res.status(429).json({ error: "slow_down" });
  const body = req.body || {};
  try {
    if (body.part === "questions") return res.json(await questions(body));
    return res.status(400).json({ error: "unknown_part" });
  } catch (e) {
    console.error(e);
    return res.status(502).json({ error: "failed" });
  }
};

// ---------- website lock ----------
// Only answer this tool's own pages and Paul's websites, so nobody else can run the tool on his credits.
// Add more sites in Vercel with an ALLOWED_SITES setting (comma separated); set LOCK_OFF to 1 to switch the lock off.
function allowedRequest(req) {
  if (String(process.env.LOCK_OFF || "") === "1") return true;
  const sites = ["nusparkpublishing.com", "nusparkmarketing.com", "nusparklearnwow.com"]
    .concat(String(process.env.ALLOWED_SITES || "").split(",").map(s => s.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "")).filter(Boolean));
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").toLowerCase().split(":")[0];
  const ok = u => {
    try {
      const h = new URL(u).hostname.toLowerCase();
      return h === host || h === "localhost" || h === "127.0.0.1" || sites.some(d => h === d || h.endsWith("." + d));
    } catch (e) { return false; }
  };
  const origin = req.headers.origin, ref = req.headers.referer || req.headers.referrer;
  if (origin && origin !== "null") return ok(origin);
  if (ref) return ok(ref);
  return req.method === "GET";
}
function blockRequest(res) {
  res.statusCode = 403;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ error: "not_allowed", message: "This tool only works on NuSpark websites." }));
}
