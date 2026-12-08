// Lifexpert Pharmaceuticals website worker.
// Static files come from ./public (env.ASSETS). This script handles:
//   /api/*   public APIs (catalogue additions, blog list, lead form) and admin APIs
//   /blog    blog list and posts, rendered on the server
//   /img/:id images uploaded from the admin dashboard
// Data lives in the D1 database bound as env.DB. Admin sign-in uses the ADMIN_PASSWORD secret.

const LEAD_EMAIL = "Lifexpertpharmaceuticals@gmail.com";
const SITE = "https://www.lifexpharma.com";
const SESSION_DAYS = 7;

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (p.startsWith("/api/")) return await api(req, env, ctx, url);
      if (p === "/blog" || p === "/blog/") return await blogList(env, url);
      if (p.startsWith("/blog/")) return await blogPost(env, decodeURIComponent(p.slice(6).replace(/\/$/, "")));
      if (p.startsWith("/img/")) return await image(env, p.slice(5));
      if (p === "/sitemap.xml") return await sitemap(env);
    } catch (e) {
      console.error(e);
      if (p.startsWith("/api/")) return json({ error: "Server error" }, 500);
      return new Response("Something went wrong. Please try again.", { status: 500 });
    }
    return env.ASSETS.fetch(req);
  },
};

/* ---------- helpers ---------- */
const json = (d, s = 200, h = {}) =>
  new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...h } });
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clip = (s, n) => String(s ?? "").trim().slice(0, n);
const slugify = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-").slice(0, 90) || "item";
const now = () => new Date().toISOString().replace("T", " ").slice(0, 19);
async function body(req) { try { return await req.json(); } catch { return {}; } }
function cookie(req, name) {
  const m = (req.headers.get("cookie") || "").match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
  return m ? m[1] : null;
}
function safeEq(a, b) {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  let d = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) d |= (ea[i] || 0) ^ (eb[i] || 0);
  return d === 0;
}
function token() { const a = new Uint8Array(32); crypto.getRandomValues(a); return [...a].map((x) => x.toString(16).padStart(2, "0")).join(""); }

async function isAdmin(req, env) {
  const t = cookie(req, "lx_admin");
  if (!t) return false;
  const r = await env.DB.prepare("SELECT 1 FROM sessions WHERE token=? AND expires_at>?").bind(t, now()).first();
  return !!r;
}

/* ---------- API ---------- */
async function api(req, env, ctx, url) {
  const p = url.pathname, m = req.method;

  // public
  if (p === "/api/catalog" && m === "GET") {
    const { results } = await env.DB.prepare("SELECT slug,short_name,full_name,health,form,category,description,ingredients,pack_size,image_id,featured FROM products WHERE status='published' ORDER BY id").all();
    const hid = await env.DB.prepare("SELECT slug FROM hidden_products").all();
    return json({ products: results, hidden: hid.results.map((r) => r.slug) }, 200, { "cache-control": "public, max-age=60" });
  }
  if (p === "/api/posts" && m === "GET") {
    const lim = Math.min(20, +url.searchParams.get("limit") || 3);
    const { results } = await env.DB.prepare("SELECT slug,title,excerpt,cover_id,published_at FROM posts WHERE status='published' ORDER BY published_at DESC LIMIT ?").bind(lim).all();
    return json({ posts: results }, 200, { "cache-control": "public, max-age=60" });
  }
  if (p === "/api/lead" && m === "POST") return lead(req, env, ctx);

  // admin auth
  if (p === "/api/admin/login" && m === "POST") return login(req, env);
  if (p === "/api/admin/logout" && m === "POST") {
    const t = cookie(req, "lx_admin");
    if (t) await env.DB.prepare("DELETE FROM sessions WHERE token=?").bind(t).run();
    return json({ ok: true }, 200, { "set-cookie": "lx_admin=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0" });
  }
  if (!p.startsWith("/api/admin/")) return json({ error: "Not found" }, 404);
  if (p === "/api/admin/me") return json({ admin: await isAdmin(req, env), configured: !!env.ADMIN_PASSWORD, ai: !!env.DEEPSEEK_API_KEY });
  if (!(await isAdmin(req, env))) return json({ error: "Please sign in" }, 401);
  if (m !== "GET" && req.headers.get("x-lx-admin") !== "1") return json({ error: "Bad request" }, 400);

  const parts = p.slice("/api/admin/".length).split("/");
  const [kind, id] = parts;

  if (kind === "stats") {
    const q = (s) => env.DB.prepare(s).first();
    const [l, ln, l7, po, pr] = await Promise.all([
      q("SELECT COUNT(*) n FROM leads"), q("SELECT COUNT(*) n FROM leads WHERE status='new'"),
      q("SELECT COUNT(*) n FROM leads WHERE created_at>datetime('now','-7 days')"),
      q("SELECT COUNT(*) n FROM posts WHERE status='published'"), q("SELECT COUNT(*) n FROM products WHERE status='published'"),
    ]);
    return json({ leads: l.n, newLeads: ln.n, leads7: l7.n, posts: po.n, products: pr.n });
  }

  if (kind === "images" && m === "POST") {
    const type = req.headers.get("content-type") || "";
    if (!/^image\/(webp|jpeg|png|gif)$/.test(type)) return json({ error: "Use a JPG, PNG or WebP image" }, 400);
    const buf = await req.arrayBuffer();
    if (buf.byteLength > 1_800_000) return json({ error: "Image is too large (max 1.8 MB after resizing)" }, 400);
    const r = await env.DB.prepare("INSERT INTO images (mime,data) VALUES (?,?) RETURNING id").bind(type, buf).first();
    return json({ id: r.id, url: "/img/" + r.id });
  }

  if (kind === "ai" && m === "POST") return ai(req, env, id);

  if (kind === "posts") {
    if (m === "GET" && !id) {
      const { results } = await env.DB.prepare("SELECT id,slug,title,status,cover_id,updated_at,published_at FROM posts ORDER BY updated_at DESC").all();
      return json({ posts: results });
    }
    if (m === "GET") return json({ post: await env.DB.prepare("SELECT * FROM posts WHERE id=?").bind(+id).first() });
    if (m === "POST" || m === "PUT") {
      const b = await body(req);
      const title = clip(b.title, 200);
      if (!title) return json({ error: "Add a title" }, 400);
      const status = b.status === "published" ? "published" : "draft";
      let slug = slugify(b.slug || title);
      const clash = await env.DB.prepare("SELECT id FROM posts WHERE slug=? AND id<>?").bind(slug, +id || 0).first();
      if (clash) slug += "-" + Date.now().toString(36).slice(-4);
      const vals = [slug, title, clip(b.excerpt, 400), clip(b.body, 400000), b.cover_id ? +b.cover_id : null, status];
      if (m === "POST") {
        const r = await env.DB.prepare("INSERT INTO posts (slug,title,excerpt,body,cover_id,status,published_at) VALUES (?,?,?,?,?,?,?) RETURNING id").bind(...vals, status === "published" ? now() : null).first();
        return json({ id: r.id, slug });
      }
      await env.DB.prepare("UPDATE posts SET slug=?,title=?,excerpt=?,body=?,cover_id=?,status=?,updated_at=datetime('now'),published_at=CASE WHEN ?='published' THEN COALESCE(published_at,datetime('now')) ELSE published_at END WHERE id=?").bind(...vals, status, +id).run();
      return json({ id: +id, slug });
    }
    if (m === "DELETE") { await env.DB.prepare("DELETE FROM posts WHERE id=?").bind(+id).run(); return json({ ok: true }); }
  }

  if (kind === "products") {
    if (m === "GET" && !id) {
      const { results } = await env.DB.prepare("SELECT * FROM products ORDER BY id DESC").all();
      const hid = await env.DB.prepare("SELECT slug FROM hidden_products").all();
      return json({ products: results, hidden: hid.results.map((r) => r.slug) });
    }
    if (m === "POST" || m === "PUT") {
      const b = await body(req);
      const short = clip(b.short_name, 120), full = clip(b.full_name, 250) || short;
      if (!short) return json({ error: "Add a product name" }, 400);
      if (!b.health || !b.form || !b.category) return json({ error: "Choose a health area, pack form and category" }, 400);
      let slug = slugify(b.slug || full);
      const clash = await env.DB.prepare("SELECT id FROM products WHERE slug=? AND id<>?").bind(slug, +id || 0).first();
      if (clash) slug += "-" + Date.now().toString(36).slice(-4);
      const vals = [slug, short, full, clip(b.health, 20), clip(b.form, 20), clip(b.category, 20), clip(b.description, 1200), clip(b.ingredients, 600), clip(b.pack_size, 60), b.image_id ? +b.image_id : null, b.featured ? 1 : 0, b.status === "draft" ? "draft" : "published"];
      if (m === "POST") {
        const r = await env.DB.prepare("INSERT INTO products (slug,short_name,full_name,health,form,category,description,ingredients,pack_size,image_id,featured,status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id").bind(...vals).first();
        return json({ id: r.id, slug });
      }
      await env.DB.prepare("UPDATE products SET slug=?,short_name=?,full_name=?,health=?,form=?,category=?,description=?,ingredients=?,pack_size=?,image_id=?,featured=?,status=?,updated_at=datetime('now') WHERE id=?").bind(...vals, +id).run();
      return json({ id: +id, slug });
    }
    if (m === "DELETE") { await env.DB.prepare("DELETE FROM products WHERE id=?").bind(+id).run(); return json({ ok: true }); }
  }

  if (kind === "hidden" && m === "POST") {
    const b = await body(req);
    const slug = clip(b.slug, 200);
    if (!slug) return json({ error: "Missing product" }, 400);
    if (b.hidden) await env.DB.prepare("INSERT OR IGNORE INTO hidden_products (slug) VALUES (?)").bind(slug).run();
    else await env.DB.prepare("DELETE FROM hidden_products WHERE slug=?").bind(slug).run();
    return json({ ok: true });
  }

  if (kind === "leads") {
    if (m === "GET" && id === "export") {
      const { results } = await env.DB.prepare("SELECT id,created_at,name,phone,email,interest,message,status,follow_up,notes,source FROM leads ORDER BY id DESC").all();
      const cols = ["id", "created_at", "name", "phone", "email", "interest", "message", "status", "follow_up", "notes", "source"];
      const cell = (v) => '"' + String(v ?? "").replace(/"/g, '""').replace(/^([=+\-@])/, "'$1") + '"';
      const csv = [cols.join(","), ...results.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\r\n");
      return new Response("﻿" + csv, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="lifexpert-leads.csv"', "cache-control": "no-store" } });
    }
    if (m === "GET") {
      const { results } = await env.DB.prepare("SELECT * FROM leads ORDER BY id DESC LIMIT 2000").all();
      return json({ leads: results });
    }
    if (m === "PUT") {
      const b = await body(req);
      const st = ["new", "contacted", "quoted", "won", "lost"].includes(b.status) ? b.status : "new";
      await env.DB.prepare("UPDATE leads SET status=?,notes=?,follow_up=?,updated_at=datetime('now') WHERE id=?").bind(st, clip(b.notes, 4000), clip(b.follow_up, 10) || null, +id).run();
      return json({ ok: true });
    }
    if (m === "DELETE") { await env.DB.prepare("DELETE FROM leads WHERE id=?").bind(+id).run(); return json({ ok: true }); }
  }
  return json({ error: "Not found" }, 404);
}

/* ---------- AI blog writer (DeepSeek) ---------- */
const COMPANY = `Lifexpert Pharmaceuticals Pvt. Ltd. is a pharmaceutical, Ayurvedic and nutraceutical manufacturer established in 2020 in Kalka (Panchkula), Haryana, India.
It runs an ISO 9001:2015 and WHO-GMP compliance certified plant and offers third party manufacturing (contract manufacturing) and private labelling.
Product formats include Ayurvedic syrups and juices, capsules and tablets, oils, roll-ons, drops, powders, kadha and sachets, protein powders, multivitamin syrups,
creams, lotions, serums, face wash, soap, shampoo and herbal toothpaste. Website: www.lifexpharma.com. Phone/WhatsApp: +91 70154 46368.`;
const RULES = `Rules you must follow:
- Write in clear Indian English for business owners, pharmacists, distributors and health-conscious readers.
- Never claim a product cures, treats or prevents a disease. Use careful wording such as "traditionally used for" or "may support", and suggest consulting a doctor or Ayurvedic practitioner.
- Do not invent statistics, studies, prices, awards, certifications, customer names or testimonials. Only use the company facts given.
- Do not mention competitors by name.
- Mention Lifexpert naturally (at most 2-3 times) and end with a short call to action to send an enquiry for third party manufacturing or products.`;

async function deepseek(env, system, user, maxTokens) {
  if (!env.DEEPSEEK_API_KEY) throw Object.assign(new Error("Add your DeepSeek API key in Cloudflare first (secret name DEEPSEEK_API_KEY)."), { status: 503 });
  const r = await fetch((env.DEEPSEEK_BASE || "https://api.deepseek.com") + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + env.DEEPSEEK_API_KEY },
    body: JSON.stringify({
      model: env.DEEPSEEK_MODEL || "deepseek-flash", thinking: { type: "disabled" }, temperature: 0.7, max_tokens: maxTokens,
      response_format: { type: "json_object" },
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
    }),
  });
  const t = await r.text();
  if (!r.ok) { console.error("deepseek", r.status, t.slice(0, 300)); throw Object.assign(new Error(r.status === 401 ? "DeepSeek rejected the API key. Check the DEEPSEEK_API_KEY secret." : r.status === 402 ? "Your DeepSeek balance is empty. Top up at platform.deepseek.com." : "DeepSeek error " + r.status), { status: 502 }); }
  const j = JSON.parse(t);
  const c = j.choices?.[0]?.message?.content || "";
  try { return JSON.parse(c); } catch { throw Object.assign(new Error("The AI reply was incomplete. Please try again."), { status: 502 }); }
}

async function ai(req, env, action) {
  const b = await body(req);
  try {
    if (action === "keywords") {
      const topic = clip(b.topic, 300) || "third party manufacturing of Ayurvedic and nutraceutical products in India";
      const out = await deepseek(env,
        `You are an SEO strategist for an Indian pharmaceutical manufacturer.\n${COMPANY}\n${RULES}\nReply only with JSON.`,
        `Suggest 12 blog keyword ideas for the topic: "${topic}". Mix buyer-intent keywords (for brand owners looking for a manufacturer) and informational keywords (for readers learning about ingredients or formats). Focus on searches in India.
Return JSON: {"keywords":[{"keyword":"...","title":"a compelling blog title using the keyword","intent":"buyer" or "info"}]}`, 2000);
      const list = (out.keywords || []).filter((k) => k && k.keyword && k.title).slice(0, 15).map((k) => ({ keyword: clip(k.keyword, 120), title: clip(k.title, 160), intent: k.intent === "buyer" ? "buyer" : "info" }));
      return json({ keywords: list });
    }
    if (action === "write") {
      const title = clip(b.title, 200), keyword = clip(b.keyword, 160) || title;
      if (!title) return json({ error: "Add a title" }, 400);
      const words = { short: 600, standard: 1000, long: 1500 }[b.length] || 1000;
      const extra = clip(b.notes, 600);
      const out = await deepseek(env,
        `You are an expert healthcare content writer for an Indian pharmaceutical manufacturer.\n${COMPANY}\n${RULES}\nReply only with JSON.`,
        `Write a blog post.
Title: ${title}
Main keyword: ${keyword} (use it in the first paragraph, one H2 and naturally 3-5 times overall)
Length: about ${words} words.${extra ? "\nExtra instructions: " + extra : ""}
Format the body as clean HTML using only <h2>, <h3>, <p>, <ul>, <ol>, <li>, <strong>, <em>, <blockquote>, <table>, <tr>, <th>, <td>. No <h1>, no inline styles, no images, no markdown.
Include a short FAQ section at the end with 3 questions as <h3> and answers as <p>.
Return JSON: {"title":"final title (max 70 characters)","excerpt":"meta description, 140-160 characters","html":"<h2>...</h2>..."}`, 6000);
      const html = String(out.html || "").trim();
      if (!html) return json({ error: "The AI returned an empty article. Try again." }, 502);
      const finalTitle = clip(out.title || title, 200);
      let slug = slugify(finalTitle);
      if (await env.DB.prepare("SELECT 1 FROM posts WHERE slug=?").bind(slug).first()) slug += "-" + Date.now().toString(36).slice(-4);
      const r = await env.DB.prepare("INSERT INTO posts (slug,title,excerpt,body,status) VALUES (?,?,?,?, 'draft') RETURNING id")
        .bind(slug, finalTitle, clip(out.excerpt, 300), clip(html, 400000)).first();
      return json({ id: r.id, title: finalTitle, slug });
    }
  } catch (e) {
    return json({ error: e.message }, e.status || 500);
  }
  return json({ error: "Not found" }, 404);
}

async function login(req, env) {
  if (!env.ADMIN_PASSWORD) return json({ error: "The admin password has not been set up yet in Cloudflare." }, 503);
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  const tries = await env.DB.prepare("SELECT COUNT(*) n FROM login_attempts WHERE ip=? AND at>datetime('now','-15 minutes')").bind(ip).first();
  if (tries.n >= 8) return json({ error: "Too many attempts. Try again in 15 minutes." }, 429);
  const b = await body(req);
  if (!safeEq(String(b.password || ""), env.ADMIN_PASSWORD)) {
    await env.DB.prepare("INSERT INTO login_attempts (ip) VALUES (?)").bind(ip).run();
    return json({ error: "Wrong password" }, 401);
  }
  const t = token();
  const exp = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString().replace("T", " ").slice(0, 19);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at<?").bind(now()),
    env.DB.prepare("DELETE FROM login_attempts WHERE at<datetime('now','-1 day')"),
    env.DB.prepare("INSERT INTO sessions (token,expires_at) VALUES (?,?)").bind(t, exp),
  ]);
  return json({ ok: true }, 200, { "set-cookie": `lx_admin=${t}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}` });
}

async function lead(req, env, ctx) {
  const b = await body(req);
  if (b._honey) return json({ ok: true });
  const name = clip(b.name, 120), phone = clip(b.phone, 40);
  if (!name || !phone) return json({ error: "Please add your name and phone number." }, 400);
  const email = clip(b.email, 160), interest = clip(b.interest, 80), message = clip(b.message, 3000), source = clip(b.source, 200);
  const ip = req.headers.get("cf-connecting-ip") || "";
  const recent = await env.DB.prepare("SELECT COUNT(*) n FROM leads WHERE source LIKE ? AND created_at>datetime('now','-10 minutes')").bind("%ip:" + ip).first();
  if (ip && recent.n >= 5) return json({ error: "Too many enquiries. Please call or WhatsApp us." }, 429);
  const r = await env.DB.prepare("INSERT INTO leads (name,phone,email,interest,message,source) VALUES (?,?,?,?,?,?) RETURNING id")
    .bind(name, phone, email, interest, message, (source || "website") + " | ip:" + ip).first();
  // email a copy to the team (FormSubmit); the lead is already saved even if this fails
  ctx.waitUntil(
    fetch("https://formsubmit.co/ajax/" + LEAD_EMAIL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", origin: SITE, referer: SITE + "/" },
      body: JSON.stringify({
        name, phone, email: email || "(not given)", interest: interest || "-", message: message || "(no message)",
        lead_no: r.id, view_in_crm: SITE + "/admin/#leads",
        _subject: `New website enquiry #${r.id}: ${name} (${interest || "enquiry"})`, _template: "table", _captcha: "false",
        ...(email ? { _replyto: email } : {}),
      }),
    }).then((x) => x.text()).then((t) => console.log("formsubmit", t)).catch((e) => console.error("formsubmit", e))
  );
  return json({ ok: true, id: r.id });
}

async function image(env, id) {
  const r = await env.DB.prepare("SELECT mime,data FROM images WHERE id=?").bind(+id).first();
  if (!r) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(r.data), { headers: { "content-type": r.mime, "cache-control": "public, max-age=31536000, immutable" } });
}

/* ---------- blog pages ---------- */
const ALLOWED = new Set("p br h1 h2 h3 h4 h5 h6 strong b em i u s strike sub sup span div a img figure figcaption ul ol li blockquote hr table thead tbody tfoot tr th td caption colgroup col pre code iframe".split(" "));
const ATTRS = new Set(["href", "src", "alt", "title", "width", "height", "style", "colspan", "rowspan", "target", "rel", "class", "allowfullscreen", "frameborder", "allow", "loading"]);
const EMBED = /^https:\/\/(www\.)?(youtube\.com|youtube-nocookie\.com|player\.vimeo\.com|instagram\.com)\//;
async function clean(htmlIn) {
  const rw = new HTMLRewriter()
    .on("script,style,object,embed,form,input,button,textarea,select,link,meta,base,svg,math,noscript,template", { element(e) { e.remove(); } })
    .on("*", {
      element(e) {
        if (!ALLOWED.has(e.tagName)) { e.removeAndKeepContent(); return; }
        for (const [n, v] of [...e.attributes]) {
          const val = String(v).trim();
          if (!ATTRS.has(n)) { e.removeAttribute(n); continue; }
          if ((n === "href" || n === "src") && !/^(https?:|\/|#|mailto:|tel:)/i.test(val)) e.removeAttribute(n);
          if (n === "style" && /expression|javascript:|url\s*\(|@import|behavior/i.test(val)) e.removeAttribute(n);
        }
        if (e.tagName === "iframe") { const src = e.getAttribute("src") || ""; if (!EMBED.test(src)) e.remove(); else e.setAttribute("loading", "lazy"); }
        if (e.tagName === "a" && e.getAttribute("target") === "_blank") e.setAttribute("rel", "noopener");
        if (e.tagName === "img") e.setAttribute("loading", "lazy");
      },
    });
  return rw.transform(new Response(htmlIn, { headers: { "content-type": "text/html" } })).text();
}
const isHtml = (b) => /^\s*</.test(b || "");
function md(src) {
  const inline = (s) => esc(s)
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, a, u) => /^(https?:\/\/|\/)/.test(u) ? `<img src="${u}" alt="${a}" loading="lazy">` : "")
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => /^(https?:\/\/|\/|#|mailto:|tel:)/.test(u) ? `<a href="${u}"${/^https?:/.test(u) ? ' rel="noopener" target="_blank"' : ""}>${t}</a>` : t)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
  const out = [];
  let list = null, para = [];
  const flushP = () => { if (para.length) { out.push("<p>" + inline(para.join(" ")) + "</p>"); para = []; } };
  const flushL = () => { if (list) { out.push(`<${list.t}>` + list.items.map((i) => "<li>" + inline(i) + "</li>").join("") + `</${list.t}>`); list = null; } };
  for (const raw of String(src || "").replace(/\r/g, "").split("\n")) {
    const l = raw.trimEnd();
    let m;
    if (!l.trim()) { flushP(); flushL(); continue; }
    if ((m = l.match(/^(#{1,3})\s+(.*)/))) { flushP(); flushL(); const h = m[1].length + 1; out.push(`<h${h}>${inline(m[2])}</h${h}>`); continue; }
    if ((m = l.match(/^\s*[-*]\s+(.*)/))) { flushP(); if (!list || list.t !== "ul") { flushL(); list = { t: "ul", items: [] }; } list.items.push(m[1]); continue; }
    if ((m = l.match(/^\s*\d+[.)]\s+(.*)/))) { flushP(); if (!list || list.t !== "ol") { flushL(); list = { t: "ol", items: [] }; } list.items.push(m[1]); continue; }
    if ((m = l.match(/^>\s?(.*)/))) { flushP(); flushL(); out.push("<blockquote>" + inline(m[1]) + "</blockquote>"); continue; }
    flushL(); para.push(l.trim());
  }
  flushP(); flushL();
  return out.join("\n");
}
const fmtDate = (d) => d ? new Date(d.replace(" ", "T") + "Z").toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" }) : "";

function page({ title, desc, canon, img, main }) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(desc)}"><link rel="canonical" href="${SITE}${canon}">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">${img ? `<meta property="og:image" content="${SITE}${img}">` : ""}
<link rel="icon" href="/images/icon.png"><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@500;700;800&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>
:root{--ink:#13201a;--mute:#4d5e55;--deep:#0b2a1c;--leaf:#3f9a2d;--or:#f5821f;--line:#dde6e0;--soft:#f2f7f3}
*{box-sizing:border-box}body{margin:0;font:17px/1.7 Inter,system-ui,sans-serif;color:var(--ink);background:#fff}
h1,h2,h3,h4{font-family:"Plus Jakarta Sans",Inter,sans-serif;line-height:1.2;letter-spacing:-.01em}
a{color:var(--leaf)}img{max-width:100%;height:auto}
header{position:sticky;top:0;z-index:5;background:rgba(255,255,255,.92);backdrop-filter:blur(8px);border-bottom:1px solid var(--line)}
.hw{max-width:1200px;margin:0 auto;padding:12px 20px;display:flex;align-items:center;gap:20px}
.hw img{height:44px;width:auto}.hw nav{margin-left:auto;display:flex;gap:18px;flex-wrap:wrap}.hw nav a{color:var(--ink);text-decoration:none;font-weight:500;font-size:15px}
.btn{display:inline-block;background:var(--or);color:#1b0f02!important;font-weight:700;text-decoration:none;padding:10px 18px;border-radius:999px}
.hero{background:linear-gradient(160deg,#0b2a1c,#165237);color:#fff;padding:64px 20px 56px}.hero .in{max-width:900px;margin:0 auto}
.hero h1{font-size:clamp(32px,5vw,52px);margin:0 0 10px}.hero p{color:#cfe9b8;margin:0}
.wrap{max-width:1100px;margin:0 auto;padding:40px 20px 64px}
.posts{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:22px}
.pc{display:flex;flex-direction:column;border:1px solid var(--line);border-radius:18px;overflow:hidden;text-decoration:none;color:inherit;transition:transform .25s,box-shadow .25s}
.pc:hover{transform:translateY(-4px);box-shadow:0 16px 32px -18px rgba(15,61,42,.5)}
.pc .im{aspect-ratio:16/9;background:linear-gradient(135deg,#e8f4ea,#fff1e4);display:grid;place-items:center}.pc .im img{width:100%;height:100%;object-fit:cover}
.pc .b{padding:18px 20px 22px}.pc h2{font-size:21px;margin:6px 0 8px}.pc p{margin:0;color:var(--mute);font-size:15px}.pc time,.meta{color:var(--mute);font-size:14px}
article{max-width:760px;margin:0 auto;padding:40px 20px 64px}article h1{font-size:clamp(30px,5vw,46px);margin:8px 0 12px}
article .cover{border-radius:18px;margin:18px 0 26px;width:100%;aspect-ratio:16/9;object-fit:cover}
article .c img{border-radius:12px;max-width:100%;height:auto}article .c figure{margin:18px 0}article .c figcaption{font-size:14px;color:var(--mute);text-align:center}article .c table{border-collapse:collapse;width:100%;margin:18px 0;display:block;overflow-x:auto}article .c td,article .c th{border:1px solid var(--line);padding:8px 10px}article .c iframe{max-width:100%;border:0;border-radius:12px}article .c h2{font-size:30px}article .c h3{font-size:24px}article .c h4{font-size:20px}article blockquote{margin:20px 0;padding:6px 18px;border-left:4px solid var(--leaf);background:var(--soft);border-radius:0 10px 10px 0}
.cta{margin-top:40px;padding:26px;border-radius:18px;background:var(--soft);border:1px solid var(--line)}.cta h3{margin:0 0 8px}
.empty{padding:40px;border:1px dashed var(--line);border-radius:18px;text-align:center;color:var(--mute)}
footer{background:#071c12;color:#b9d1c0;padding:30px 20px;text-align:center;font-size:14px}footer a{color:#cfe9b8}
@media(max-width:700px){.hw nav{display:none}}
</style></head><body>
<header><div class="hw"><a href="/"><img src="/images/logo.png" alt="Lifexpert Pharmaceuticals" width="600" height="160"></a>
<nav><a href="/#about">About</a><a href="/#manufacturing">Manufacturing</a><a href="/#products">Products</a><a href="/blog">Blog</a><a href="/#contact">Contact</a></nav>
<a class="btn" href="/#contact">Send enquiry</a></div></header>
${main}
<footer>© ${new Date().getFullYear()} Lifexpert Pharmaceuticals Pvt. Ltd. · <a href="/">Home</a> · <a href="/#contact">Contact</a></footer>
</body></html>`;
}
const html = (s, st = 200) => new Response(s, { status: st, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=120" } });

async function blogList(env) {
  const { results } = await env.DB.prepare("SELECT slug,title,excerpt,cover_id,published_at FROM posts WHERE status='published' ORDER BY published_at DESC LIMIT 100").all();
  const cards = results.length ? `<div class="posts">${results.map((p) => `<a class="pc" href="/blog/${esc(p.slug)}"><div class="im">${p.cover_id ? `<img src="/img/${p.cover_id}" alt="" loading="lazy">` : `<img src="/images/icon.png" alt="" style="width:72px;height:auto">`}</div><div class="b"><time>${fmtDate(p.published_at)}</time><h2>${esc(p.title)}</h2><p>${esc(p.excerpt)}</p></div></a>`).join("")}</div>`
    : `<div class="empty">New articles are coming soon.</div>`;
  return html(page({ title: "Blog | Lifexpert Pharmaceuticals", desc: "News, guides and updates on Ayurveda, nutraceuticals and third party manufacturing from Lifexpert Pharmaceuticals.", canon: "/blog",
    main: `<section class="hero"><div class="in"><h1>Blog</h1><p>Ayurveda, nutraceuticals and third party manufacturing: news and guides from our team.</p></div></section><div class="wrap">${cards}</div>` }));
}
async function blogPost(env, slug) {
  const p = await env.DB.prepare("SELECT * FROM posts WHERE slug=? AND status='published'").bind(slug).first();
  if (!p) return html(page({ title: "Article not found | Lifexpert Pharmaceuticals", desc: "", canon: "/blog", main: `<article><h1>Article not found</h1><p><a href="/blog">See all articles</a></p></article>` }), 404);
  const img = p.cover_id ? "/img/" + p.cover_id : "";
  return html(page({ title: `${p.title} | Lifexpert Pharmaceuticals`, desc: p.excerpt || p.title, canon: "/blog/" + p.slug, img,
    main: `<article><p class="meta"><a href="/blog">Blog</a> · ${fmtDate(p.published_at)}</p><h1>${esc(p.title)}</h1>${img ? `<img class="cover" src="${img}" alt="">` : ""}<div class="c">${isHtml(p.body) ? await clean(p.body) : md(p.body)}</div>
<div class="cta"><h3>Want to make this under your brand?</h3><p>We offer third party manufacturing and private labelling for Ayurvedic and nutraceutical products.</p><a class="btn" href="/#contact">Send an enquiry</a></div></article>` }));
}
async function sitemap(env) {
  const { results } = await env.DB.prepare("SELECT slug,updated_at FROM posts WHERE status='published'").all();
  const u = (l, d) => `<url><loc>${SITE}${l}</loc>${d ? `<lastmod>${d.slice(0, 10)}</lastmod>` : ""}</url>`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${u("/")}${u("/blog")}${results.map((p) => u("/blog/" + p.slug, p.updated_at)).join("")}</urlset>`;
  return new Response(xml, { headers: { "content-type": "application/xml" } });
}
