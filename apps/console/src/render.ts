const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);
}

export function statusBadge(value: string): string {
  const normalized = value.toLowerCase();
  const tone =
    normalized === 'succeeded' || normalized === 'clean'
      ? 'ok'
      : normalized === 'failed' || normalized === 'drift'
        ? 'bad'
        : normalized === 'running' || normalized === 'in-progress'
          ? 'busy'
          : 'muted';
  return `<span class="badge ${tone}">${escapeHtml(value || 'unknown')}</span>`;
}

export function layout(title: string, subtitle: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Pulumi Flare</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #0b0d10; color: #e6e9ef; font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, sans-serif; }
  header { display: flex; justify-content: space-between; align-items: baseline; gap: 1rem; padding: 1rem 1.5rem; border-bottom: 1px solid #1e232b; }
  header a { color: #e6e9ef; text-decoration: none; font-weight: 600; }
  header nav a { color: #9aa4b2; margin-left: 1rem; font-weight: 400; }
  main { max-width: 1100px; margin: 0 auto; padding: 1.5rem; }
  h1 { font-size: 1.5rem; margin: 0.5rem 0; }
  h2 { font-size: 1.05rem; margin: 2rem 0 0.75rem; color: #c7ced9; }
  a { color: #7cc4ff; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 0.5rem 0.6rem; border-bottom: 1px solid #1a1f26; vertical-align: top; }
  th { color: #8b95a5; font-weight: 500; font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.03em; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 0.75rem; margin: 1rem 0; }
  .card { border: 1px solid #1e232b; border-radius: 10px; padding: 0.9rem 1rem; background: #0f1318; }
  .big { font-size: 1.9rem; font-weight: 600; }
  .muted { color: #8b95a5; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .small { font-size: 0.8rem; }
  .badge { display: inline-block; padding: 0.1rem 0.5rem; border-radius: 999px; font-size: 0.78rem; border: 1px solid transparent; }
  .badge.ok { background: #10281b; color: #74e0a1; border-color: #1d4b33; }
  .badge.bad { background: #2a1315; color: #ff8d8d; border-color: #4c2024; }
  .badge.busy { background: #2a230f; color: #ffd479; border-color: #4a3d17; }
  .badge.muted { background: #171b21; color: #9aa4b2; border-color: #262c35; }
  ul.events { list-style: none; padding: 0; }
  ul.events li { padding: 0.35rem 0; border-bottom: 1px solid #141920; }
</style>
</head>
<body>
<header>
  <a href="/">Pulumi Flare</a>
  <nav><a href="/">Overview</a><a href="/audit">Audit</a><span class="muted">${escapeHtml(subtitle)}</span></nav>
</header>
<main>${body}</main>
</body>
</html>`;
}
