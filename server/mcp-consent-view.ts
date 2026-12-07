import { siteRadarLogo } from "./siteradar-brand.ts";

const escape = (value: string) => value.replace(/[&<>"']/g, ch =>
  ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[ch] ?? ch);

const permissions: Record<string, string> = {
  "projects:read":"Read your saved projects.",
  "projects:write":"Create a project when requested.",
  "audits:read":"Read your saved audits.",
  "audits:run":"Queue scans for websites you own or have permission to scan.",
};

export function consentPage(transaction: string, scopes: string, error?: string) {
  const grant = scopes.split(" ").filter(scope=>Object.hasOwn(permissions,scope))
    .map(scope=>`<li><span class="check" aria-hidden="true">✓</span>${permissions[scope]}</li>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect SiteRadar</title><link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>
:root{color-scheme:light;--paper:#f8faf5;--soft:#edf3e5;--ink:#183325;--green:#153d2a;--leaf:#d7eeb0;--copy:#465d49;--line:#cbd9c0}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.55 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
a{color:#245436;text-underline-offset:.22em}a:focus-visible,button:focus-visible,input:focus-visible{outline:3px solid #568448;outline-offset:3px}
.shell{max-width:1100px;margin:0 auto;padding:clamp(16px,4.5vw,54px) clamp(16px,4vw,44px)}
.top{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-bottom:clamp(18px,3vw,28px)}
.brand{display:inline-flex;gap:9px;align-items:center;color:var(--green);font-size:22px;font-weight:750;letter-spacing:-.055em;text-decoration:none}
.brand svg{width:38px;height:38px}.meta,.eyebrow{font:600 .71rem/1.35 ui-monospace,monospace;letter-spacing:.12em;text-transform:uppercase}
.meta{color:var(--copy)}.layout{display:grid;grid-template-columns:1fr 1fr;border:1px solid var(--line);border-radius:18px;overflow:hidden;background:#fff;box-shadow:0 18px 45px #243b1a0c}
.story,.form-panel{padding:clamp(24px,4.2vw,54px);min-width:0}.story{background:var(--green);color:#fff}.story .eyebrow{color:var(--leaf)}
.story h2{margin:10px 0 16px;font-size:clamp(26px,3.5vw,40px);line-height:1.08;letter-spacing:-.035em}.story p{color:#e2ecdc;margin:0}
.story ul{list-style:none;margin:24px 0;padding:0;display:grid;gap:12px}.story li{display:flex;align-items:flex-start;gap:10px}.check{background:#315a40;color:var(--leaf);display:grid;place-items:center;flex:0 0 24px;height:24px;border-radius:8px}
.story .limits{border-top:1px solid #577560;padding-top:17px;font-size:.9rem}.form-panel .eyebrow{color:#4f6c46}.form-panel h1{font-size:clamp(32px,4.2vw,48px);margin:8px 0;line-height:1.1;letter-spacing:-.044em}.intro{color:var(--copy);margin:8px 0 20px;max-width:40ch}
.error{color:#812222;background:#fff3ef;border:1px solid #edc3b9;border-radius:9px;padding:9px 13px;margin:14px 0;font-size:.9rem}
label{display:grid;gap:6px;color:#2e4c36;font-weight:650;font-size:.87rem;margin:14px 0}
input:not([type=hidden]){display:block;width:100%;min-width:0;border:1px solid #a0b097;border-radius:8px;padding:.73rem .83rem;background:#f8fbf5;color:var(--ink);font:inherit;font-size:1rem}
.actions{display:flex;flex-wrap:wrap;gap:9px;margin-top:22px}button{border-radius:8px;padding:.72rem 1.1rem;min-height:44px;border:1px solid #406345;font:650 .95rem/1.25 system-ui;cursor:pointer}
button:hover{filter:brightness(.93)}button[value=approve]{background:var(--green);color:#fff}button[value=deny]{background:#fff;color:#234a32}
.account-note{font-size:.85rem;color:var(--copy);margin:19px 0 0}.foot{color:var(--copy);font-size:.84rem;margin:15px 0 0}
@media(max-width:730px){.layout{grid-template-columns:1fr}.form-panel{grid-row:1}.story h2{font-size:26px}.meta{font-size:.63rem}.shell{padding-top:16px}.actions button:first-child{flex:1}}
</style></head>
<body><main class="shell"><header class="top"><a class="brand" href="https://siteradar.site/" aria-label="SiteRadar home">${siteRadarLogo}<span>SiteRadar.</span></a><span class="meta">OAuth connection</span></header>
<div class="layout">
  <aside class="story" aria-labelledby="permissions-title">
    <span class="eyebrow">SiteRadar MCP</span>
    <h2 id="permissions-title">What this connection can do</h2>
    <p>Only the permissions listed here will be granted to the app that requested access.</p>
    <ul>${grant}</ul>
    <p class="limits">The app cannot see your SiteRadar password, delete projects, or publish changes to your website.</p>
  </aside>
  <section class="form-panel" aria-labelledby="connect-title">
    <span class="eyebrow">Authorize access</span><h1 id="connect-title">Connect SiteRadar</h1>
    <p class="intro">Sign in to SiteRadar to approve this connection. Only continue if you started it in an app you trust.</p>
    ${error ? '<p class="error" role="alert" id="sign-in-error">' + escape(error) + '</p>' : ''}
    <form method="post" action="/oauth/authorize"${error ? ' aria-describedby="sign-in-error"' : ''}>
      <input type="hidden" name="transaction" value="${escape(transaction)}">
      <label>Email<input required type="email" name="email" autocomplete="username" maxlength="254"></label>
      <label>Password<input required type="password" name="password" autocomplete="current-password" maxlength="256"></label>
      <div class="actions"><button name="decision" value="approve">Sign in and allow</button><button name="decision" value="deny" formnovalidate>Deny</button></div>
    </form>
    <p class="account-note">New to SiteRadar? <a href="https://siteradar.site/sign-up/" target="_blank" rel="noopener noreferrer">Create an account</a>, then return here.</p>
  </section>
</div><p class="foot">SiteRadar · Your website, in focus.</p></main></body></html>`;
}
