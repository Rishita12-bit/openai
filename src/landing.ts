/**
 * Self-contained landing page for browsers at "/". It loads no external
 * assets, so it works on any host and keeps the page fast.
 */
export function landingHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Tomato Dispatch — Food Delivery API</title>
<meta name="description" content="Order, payment, rider dispatch and live tracking backend for a city food delivery service." />
<style>
  :root {
    --tomato: #e04a32;
    --tomato-dark: #b93622;
    --ink: #241713;
    --muted: #75665f;
    --paper: #fff9f4;
    --card: #ffffff;
    --line: #f0e0d5;
    --green: #1c8a4b;
    --amber: #b7791f;
    --shadow: 0 10px 30px rgba(92, 39, 20, 0.08);
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body {
    margin: 0;
    background: var(--paper);
    color: var(--ink);
    font: 16px/1.6 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  a { color: var(--tomato-dark); }
  .wrap { max-width: 1060px; margin: 0 auto; padding: 0 20px; }
  header.top {
    position: sticky; top: 0; z-index: 10;
    background: rgba(255, 249, 244, 0.92);
    backdrop-filter: blur(8px);
    border-bottom: 1px solid var(--line);
  }
  .top-inner { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 20px; max-width: 1060px; margin: 0 auto; }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 800; letter-spacing: -0.02em; font-size: 1.08rem; text-decoration: none; color: var(--ink); }
  .logo { width: 28px; height: 28px; border-radius: 9px; background: var(--tomato); display: grid; place-items: center; color: #fff; font-size: 16px; box-shadow: 0 4px 12px rgba(224, 74, 50, 0.35); }
  nav.links { display: flex; gap: 18px; flex-wrap: wrap; font-size: 0.94rem; font-weight: 600; }
  nav.links a { color: var(--muted); text-decoration: none; }
  nav.links a:hover { color: var(--ink); }
  section.hero { padding: 64px 0 36px; }
  .badge { display: inline-flex; align-items: center; gap: 8px; font-size: 0.82rem; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: var(--tomato-dark); background: #fde7df; padding: 6px 12px; border-radius: 999px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--green); }
  h1 { font-size: clamp(2.1rem, 5vw, 3.4rem); line-height: 1.08; letter-spacing: -0.035em; margin: 18px 0 16px; max-width: 760px; }
  .lead { color: var(--muted); font-size: 1.12rem; max-width: 640px; margin: 0; }
  .actions { display: flex; flex-wrap: wrap; gap: 12px; margin: 28px 0 10px; }
  .btn { display: inline-flex; align-items: center; gap: 8px; padding: 12px 18px; border-radius: 10px; border: 1px solid var(--line); background: var(--card); color: var(--ink); text-decoration: none; font-weight: 700; font-size: 0.95rem; box-shadow: 0 2px 6px rgba(92, 39, 20, 0.04); }
  .btn:hover { border-color: #e3c7b7; }
  .btn.primary { background: var(--tomato); border-color: var(--tomato); color: #fff; box-shadow: 0 8px 20px rgba(224, 74, 50, 0.28); }
  .btn.primary:hover { background: var(--tomato-dark); border-color: var(--tomato-dark); }
  .status-line { display: flex; align-items: center; gap: 10px; color: var(--muted); font-size: 0.92rem; margin-top: 18px; }
  .pill { padding: 3px 10px; border-radius: 999px; font-weight: 700; font-size: 0.8rem; background: #eef0f2; color: var(--muted); }
  .pill.ok { background: #e2f5e9; color: var(--green); }
  .pill.bad { background: #fde7df; color: var(--tomato-dark); }
  h2 { font-size: 1.45rem; letter-spacing: -0.02em; margin: 46px 0 14px; }
  .grid { display: grid; gap: 14px; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 18px 18px 16px; box-shadow: var(--shadow); }
  .card h3 { font-size: 1rem; margin: 0 0 6px; }
  .card p { margin: 0; color: var(--muted); font-size: 0.93rem; }
  .icon { width: 34px; height: 34px; border-radius: 10px; background: #fde7df; color: var(--tomato-dark); display: grid; place-items: center; font-size: 17px; margin-bottom: 10px; }
  .panel { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 18px; box-shadow: var(--shadow); }
  .cmd-wrap { position: relative; }
  pre { background: #221a16; color: #fff4ea; padding: 16px; border-radius: 12px; overflow-x: auto; font: 0.86rem/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; margin: 0; }
  .copy { position: absolute; top: 10px; right: 10px; background: rgba(255,255,255,0.12); color: #fff; border: 1px solid rgba(255,255,255,0.18); border-radius: 8px; padding: 5px 10px; font-size: 0.78rem; font-weight: 600; cursor: pointer; }
  .copy:hover { background: rgba(255,255,255,0.2); }
  code.inline { background: #f4ece5; padding: 2px 6px; border-radius: 5px; font: 0.88em ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .base-url { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; color: var(--muted); font-size: 0.95rem; }
  .base-url code { background: #f4ece5; padding: 6px 10px; border-radius: 8px; color: var(--ink); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; word-break: break-all; }
  .endpoints { display: grid; gap: 10px; }
  .ep { display: flex; flex-wrap: wrap; gap: 10px; align-items: baseline; padding: 10px 12px; border: 1px solid var(--line); border-radius: 12px; background: var(--card); }
  .method { display: inline-block; min-width: 54px; text-align: center; padding: 2px 8px; border-radius: 6px; color: #fff; font-size: 0.72rem; font-weight: 800; letter-spacing: 0.03em; background: #2563eb; }
  .method.post { background: var(--tomato); }
  .ep code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9rem; }
  .ep span.desc { color: var(--muted); font-size: 0.9rem; }
  footer { margin-top: 54px; padding: 26px 0 40px; border-top: 1px solid var(--line); color: var(--muted); font-size: 0.9rem; }
  footer a { color: var(--muted); }
  @media (max-width: 640px) { nav.links { display: none; } section.hero { padding-top: 44px; } }
</style>
</head>
<body>
<header class="top">
  <div class="top-inner">
    <a class="brand" href="/"><span class="logo">🍅</span> Tomato Dispatch</a>
    <nav class="links">
      <a href="#features">Features</a>
      <a href="#quickstart">Quick start</a>
      <a href="#endpoints">Endpoints</a>
      <a href="/docs">Docs</a>
    </nav>
  </div>
</header>

<main class="wrap">
  <section class="hero">
    <span class="badge"><span class="dot"></span> Live backend API</span>
    <h1>Food delivery dispatch,<br />from order to doorstep.</h1>
    <p class="lead">Tomato Dispatch is the backend for a city food delivery service. It handles orders, payments, rider matching, live tracking and support. It runs on a shared database, so every request sees the same data.</p>
    <div class="actions">
      <a class="btn primary" href="/docs">Open API docs →</a>
      <a class="btn" href="/openapi.json">OpenAPI JSON</a>
      <a class="btn" href="/health">Health check</a>
    </div>
    <div class="status-line">
      <span class="pill" id="status-pill">Checking service…</span>
      <span id="status-text">Contacting /health</span>
    </div>
  </section>

  <section id="features">
    <h2>What it does</h2>
    <div class="grid">
      <div class="card">
        <div class="icon">📦</div>
        <h3>Order lifecycle</h3>
        <p>Create orders, validate line items, price them and move each order through a clear state machine.</p>
      </div>
      <div class="card">
        <div class="icon">💳</div>
        <h3>Signed payments</h3>
        <p>Mock payment webhook with HMAC signatures and idempotency keys, so a payment only applies once.</p>
      </div>
      <div class="card">
        <div class="icon">🛵</div>
        <h3>Rider dispatch</h3>
        <p>Durable dispatch jobs match the nearest online rider with free capacity and send offers with a time limit.</p>
      </div>
      <div class="card">
        <div class="icon">📍</div>
        <h3>Live tracking</h3>
        <p>Rider location updates, offer accept and pickup events, and a live Server-Sent Events stream for customers.</p>
      </div>
      <div class="card">
        <div class="icon">💬</div>
        <h3>Support tools</h3>
        <p>AI support endpoints that answer with real order, payment and rider data from the database.</p>
      </div>
      <div class="card">
        <div class="icon">🧪</div>
        <h3>Test actors</h3>
        <p>Eval mode creates test riders, restaurants and customers with tokens, so you can run a full order flow.</p>
      </div>
    </div>
  </section>

  <section id="quickstart">
    <h2>Quick start</h2>
    <div class="panel">
      <p class="base-url"><strong>Base URL</strong> <code id="base-url">this site</code></p>
      <p style="color: var(--muted); font-size: 0.93rem; margin: 10px 0 14px;">Create test actors, then create, pay and track an order. Full endpoint list and request schemas are in <a href="/docs">/docs</a>.</p>
      <div class="cmd-wrap">
        <button class="copy" id="copy-btn" type="button">Copy</button>
        <pre id="snippet">curl -X POST "&lt;base-url&gt;/api/eval/actors" \\
  -H "Content-Type: application/json" \\
  -d '{"riders":10,"restaurants":3,"customers":10,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}'</pre>
      </div>
    </div>
  </section>

  <section id="endpoints">
    <h2>Main endpoints</h2>
    <div class="endpoints">
      <div class="ep"><span class="method">GET</span><code>/health</code><span class="desc">Liveness and database check</span></div>
      <div class="ep"><span class="method">GET</span><code>/docs</code><span class="desc">Interactive API documentation</span></div>
      <div class="ep"><span class="method">POST</span><code>/api/eval/actors</code><span class="desc">Create test riders, restaurants and customers</span></div>
      <div class="ep"><span class="method">POST</span><code>/api/orders</code><span class="desc">Create an order</span></div>
      <div class="ep"><span class="method">POST</span><code>/api/payments/webhook</code><span class="desc">Signed payment webhook</span></div>
      <div class="ep"><span class="method">GET</span><code>/api/orders/:id/events</code><span class="desc">Live order tracking with Server-Sent Events</span></div>
    </div>
  </section>

  <footer>
    Tomato Dispatch API · <a href="/docs">Docs</a> · <a href="/openapi.json">OpenAPI</a> · <a href="/health">Health</a><br />
    Fastify backend on Vercel with a shared Turso database.
  </footer>
</main>

<script>
  (function () {
    var origin = window.location.origin;
    var base = document.getElementById('base-url');
    if (base) base.textContent = origin;
    var snippet = document.getElementById('snippet');
    if (snippet) snippet.textContent = snippet.textContent.replace('&lt;base-url&gt;', origin).replace('<base-url>', origin);
    var pill = document.getElementById('status-pill');
    var text = document.getElementById('status-text');
    if (pill && text && window.fetch) {
      fetch('/health', { headers: { Accept: 'application/json' } })
        .then(function (res) { return res.json().then(function (body) { return { ok: res.ok, body: body }; }); })
        .then(function (r) {
          if (r.ok && r.body && r.body.ok) {
            pill.className = 'pill ok';
            pill.textContent = 'Service online';
            text.textContent = 'Database connected · ' + new Date(r.body.time).toLocaleTimeString();
          } else {
            pill.className = 'pill bad';
            pill.textContent = 'Service degraded';
            text.textContent = 'Health check did not return ok';
          }
        })
        .catch(function () {
          pill.className = 'pill bad';
          pill.textContent = 'Service offline';
          text.textContent = 'Could not reach /health';
        });
    }
    var copyBtn = document.getElementById('copy-btn');
    if (copyBtn && snippet) {
      copyBtn.addEventListener('click', function () {
        var content = snippet.textContent || '';
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(content).then(function () {
            copyBtn.textContent = 'Copied';
            setTimeout(function () { copyBtn.textContent = 'Copy'; }, 1500);
          });
        }
      });
    }
  })();
</script>
</body>
</html>`;
}
