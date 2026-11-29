import { DASHBOARD_BROWSER_GUARDS_SCRIPT } from './browser-guards.js';

export function shouldPreserveDetailSettings({
  forceDetailRender = false,
  hasUnsavedChanges = false,
  saveEditVersion = null,
  currentEditVersion = 0,
} = {}) {
  if (!hasUnsavedChanges) return false;
  if (!forceDetailRender) return true;
  if (saveEditVersion === null || saveEditVersion === undefined) return true;
  return currentEditVersion !== saveEditVersion;
}

export function renderAgentDetailPage(agentName) {
  const safeName = String(agentName).replace(/[&<>"]/g, (ch) => (
    ch === '&' ? '&amp;' : (ch === '<' ? '&lt;' : (ch === '>' ? '&gt;' : '&quot;'))
  ));
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Agent Detail · ${safeName}</title>
<style>
*{box-sizing:border-box}
:root{
  --bg:#08101a;
  --bg-soft:#0d1723;
  --panel:#0f1b29;
  --panel-2:#111f30;
  --border:rgba(154,182,210,0.18);
  --border-strong:rgba(154,182,210,0.28);
  --text:#e7eef7;
  --muted:rgba(215,227,241,0.62);
  --muted-2:rgba(215,227,241,0.42);
  --ok:#46c77a;
  --warn:#f0b34a;
  --danger:#f36b7d;
  --accent:#6dc1ff;
}
html,body{margin:0;min-height:100%;background:
  radial-gradient(circle at top left,rgba(38,72,112,0.32),transparent 34%),
  linear-gradient(180deg,#07111a 0%,#08101a 100%);
  color:var(--text);
  font-family:'SF Mono','Fira Code','Consolas',monospace;
}
:root{--detail-tabs-top:156px}
button,input,textarea{font:inherit}
a{color:var(--accent)}
.page{max-width:1240px;margin:0 auto;padding:20px 20px 40px}
.hero{
  position:sticky;top:0;z-index:20;
  background:linear-gradient(180deg,rgba(8,16,26,1) 0%,rgba(8,16,26,1) 100%);
  backdrop-filter:blur(16px);
  border:1px solid var(--border);
  border-radius:18px;
  padding:18px 18px 16px;
  box-shadow:0 18px 40px rgba(0,0,0,0.24);
}
.hero-top{
  display:flex;justify-content:space-between;align-items:flex-start;gap:14px;flex-wrap:wrap;
}
.back-link{
  display:inline-flex;align-items:center;gap:6px;
  color:var(--muted);text-decoration:none;font-size:11px;letter-spacing:1px;
}
.back-link:hover{color:var(--text)}
.hero-actions{display:flex;gap:8px;flex-wrap:wrap}
.hero-btn{
  border:1px solid var(--border-strong);
  background:rgba(255,255,255,0.03);
  color:var(--text);
  border-radius:999px;
  padding:7px 12px;
  cursor:pointer;
  font-size:10px;
  letter-spacing:1px;
}
.hero-btn:hover{border-color:rgba(154,182,210,0.45)}
.hero-btn.warn{color:var(--warn);border-color:rgba(240,179,74,0.32)}
.hero-btn.warn:hover{border-color:rgba(240,179,74,0.62)}
.hero-btn.danger{color:var(--danger);border-color:rgba(243,107,125,0.32)}
.hero-btn.danger:hover{border-color:rgba(243,107,125,0.62)}
.hero-kicker{margin-top:10px;color:var(--muted-2);font-size:11px;letter-spacing:1.8px;text-transform:uppercase}
.hero-title-row{
  margin-top:8px;
  display:flex;justify-content:space-between;align-items:flex-end;gap:12px;flex-wrap:wrap;
}
.hero-title{margin:0;font-size:30px;line-height:1.1;letter-spacing:-0.02em}
.hero-runtime{font-size:11px;color:var(--muted)}
.chip-row{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
.chip{
  display:inline-flex;align-items:center;gap:6px;
  padding:5px 10px;border-radius:999px;border:1px solid var(--border);
  background:rgba(255,255,255,0.03);font-size:10px;letter-spacing:0.8px;color:var(--text);
}
.chip.ok{border-color:rgba(70,199,122,0.35);color:var(--ok);background:rgba(70,199,122,0.10)}
.chip.warn{border-color:rgba(240,179,74,0.35);color:var(--warn);background:rgba(240,179,74,0.10)}
.chip.danger{border-color:rgba(243,107,125,0.35);color:var(--danger);background:rgba(243,107,125,0.10)}
.chip.neutral{color:var(--accent);border-color:rgba(109,193,255,0.28);background:rgba(109,193,255,0.08)}
.health-summary{margin-top:12px;font-size:14px;line-height:1.5;color:var(--text)}
.health-summary.health-error{color:rgba(248,113,113,0.9);padding:8px 12px;border-radius:6px;background:rgba(248,113,113,0.06);border:1px solid rgba(248,113,113,0.25)}
.hidden{display:none !important}
.detail-status{
  min-height:20px;
  margin:14px 4px 0;
  font-size:11px;
}
.detail-status-ok{color:var(--ok)}
.detail-status-warn{color:var(--warn)}
.detail-status-error{color:var(--danger)}
.top-grid{
  display:grid;
  grid-template-columns:repeat(2,minmax(0,1fr));
  gap:14px;
  margin-top:14px;
}
.stack{display:flex;flex-direction:column;gap:14px}
.panel{
  background:linear-gradient(180deg,rgba(15,27,41,0.94) 0%,rgba(11,21,32,0.98) 100%);
  border:1px solid var(--border);
  border-radius:16px;
  padding:16px;
  box-shadow:0 12px 24px rgba(0,0,0,0.18);
}
.panel-label{font-size:11px;letter-spacing:1.6px;text-transform:uppercase;color:var(--muted-2)}
.muted{color:var(--muted)}
.meta-list{
  display:flex;flex-wrap:wrap;gap:10px;margin-top:12px;
}
.meta-item{
  padding:6px 9px;border-radius:10px;background:rgba(255,255,255,0.03);
  border:1px solid rgba(154,182,210,0.12);font-size:10px;color:var(--muted);
}

.inline-link{
  background:none;border:none;padding:0;color:var(--accent);cursor:pointer;font-size:11px;
}
.inline-link:hover{text-decoration:underline}
.tab-shell{margin-top:18px}
.tabs{
  display:flex;gap:8px;flex-wrap:wrap;
  position:sticky;top:var(--detail-tabs-top);z-index:21;
  margin-bottom:14px;padding:8px;
  background:rgba(8,16,26,1);
  backdrop-filter:blur(14px);
  border:1px solid var(--border);
  border-radius:14px;
}
.tab-btn{
  border:1px solid transparent;
  background:transparent;
  color:var(--muted);
  border-radius:999px;
  padding:8px 12px;
  cursor:pointer;
  font-size:11px;
  letter-spacing:0.9px;
}
.tab-btn:hover{color:var(--text);border-color:rgba(154,182,210,0.18)}
.tab-btn.active{
  background:rgba(109,193,255,0.12);
  color:var(--accent);
  border-color:rgba(109,193,255,0.28);
}
.tab-panel{display:block}
.summary-grid{
  display:grid;
  grid-template-columns:repeat(auto-fit,minmax(130px,1fr));
  gap:10px;
  margin-top:12px;
}
.summary-stat{
  border:1px solid rgba(154,182,210,0.12);
  border-radius:12px;
  background:rgba(255,255,255,0.03);
  padding:10px 12px;
}
.summary-k{font-size:10px;color:var(--muted-2);letter-spacing:1px}
.summary-v{margin-top:4px;font-size:18px;color:var(--text)}
.summary-note{
  margin-top:12px;
  padding:12px;
  border-radius:12px;
  border:1px solid rgba(154,182,210,0.12);
  background:rgba(255,255,255,0.02);
  font-size:12px;
  color:var(--muted);
  line-height:1.55;
}
.list{
  margin:10px 0 0 0;
  padding-left:18px;
  color:var(--text);
  font-size:12px;
  line-height:1.55;
}
.list.tight{margin-top:6px}
.read-block{
  margin-top:10px;
  padding:11px 12px;
  border-radius:12px;
  background:rgba(255,255,255,0.025);
  border:1px solid rgba(154,182,210,0.12);
  font-size:12px;
  line-height:1.55;
  color:var(--text);
}
.field-label{
  margin-top:12px;
  font-size:10px;
  letter-spacing:1.2px;
  text-transform:uppercase;
  color:var(--muted-2);
}
.detail-input,
.detail-textarea{
  width:100%;
  margin-top:6px;
  background:rgba(255,255,255,0.03);
  border:1px solid rgba(109,193,255,0.24);
  border-radius:12px;
  color:var(--text);
  padding:10px 12px;
  outline:none;
  font-size:12px;
}
select{cursor:pointer}
select option{
  background:#0d1723;
  color:#e2eaf3;
}
.detail-input:focus,
.detail-textarea:focus{border-color:rgba(109,193,255,0.62)}
.detail-textarea{resize:vertical;min-height:110px;line-height:1.5}
.detail-actions{
  margin-top:12px;
  display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;
}
.detail-save{
  background:rgba(109,193,255,0.12);
  border:1px solid rgba(109,193,255,0.32);
  color:var(--accent);
  border-radius:999px;
  padding:8px 14px;
  cursor:pointer;
  font-size:11px;
  letter-spacing:1px;
}
.detail-save:hover{border-color:rgba(109,193,255,0.62)}
.detail-save:disabled{opacity:0.45;cursor:default}
.detail-hint{font-size:11px;color:var(--muted);line-height:1.55}
.task-advanced{margin-top:10px}
.task-advanced-toggle{font-size:11px;color:var(--muted);cursor:pointer;letter-spacing:0.5px}
.task-advanced-toggle:hover{color:var(--text)}
.task-advanced[open] .task-advanced-toggle{color:var(--text)}
.task-list-table{width:100%;border-collapse:collapse;font-size:12px}
.task-list-table th{text-align:left;padding:6px 8px;border-bottom:1px solid rgba(154,182,210,0.2);color:var(--muted);font-weight:500;font-size:11px;letter-spacing:0.5px}
.task-list-table td{padding:5px 8px;border-bottom:1px solid rgba(154,182,210,0.08);vertical-align:top}
.task-list-table tr:hover{background:rgba(109,193,255,0.04);cursor:pointer}
.task-empty-state{text-align:center;color:var(--muted);padding:24px 0;font-size:12px}
.doc-frame{
  margin-top:10px;
  padding:12px;
  min-height:140px;
  max-height:420px;
  overflow:auto;
  border-radius:12px;
  border:1px solid rgba(154,182,210,0.12);
  background:rgba(0,0,0,0.18);
  font-family:'SF Mono','Fira Code','Consolas',monospace;
  font-size:11px;
  line-height:1.55;
  color:var(--text);
  white-space:pre-wrap;
  word-break:break-word;
}
.empty-state{font-size:12px;line-height:1.55;color:var(--muted);padding:6px 0}
.error-state{font-size:12px;line-height:1.55;padding:8px 12px;border-radius:6px;background:rgba(248,113,113,0.06);border:1px solid rgba(248,113,113,0.25);color:rgba(248,113,113,0.85)}
.mono{font-family:'SF Mono','Fira Code','Consolas',monospace}
.debug-detail{
  border:1px solid rgba(154,182,210,0.12);
  border-radius:14px;
  background:rgba(255,255,255,0.02);
  overflow:hidden;
}
.debug-detail summary{
  list-style:none;cursor:pointer;padding:14px 16px;font-size:11px;letter-spacing:1.2px;
  text-transform:uppercase;color:var(--muted);background:rgba(255,255,255,0.02);
}
.debug-detail summary::-webkit-details-marker{display:none}
.debug-body{padding:0 16px 16px}
.debug-grid{
  display:grid;
  grid-template-columns:repeat(auto-fit,minmax(220px,1fr));
  gap:12px;
}
.debug-kv{
  padding:10px 12px;
  border-radius:12px;
  border:1px solid rgba(154,182,210,0.1);
  background:rgba(255,255,255,0.02);
  font-size:11px;
  line-height:1.55;
  color:var(--muted);
}
.debug-kv b{display:block;color:var(--text);margin-bottom:4px}
table{
  width:100%;
  min-width:920px;
  border-collapse:collapse;
}
th,td{
  text-align:left;
  padding:10px 12px;
  border-bottom:1px solid rgba(154,182,210,0.09);
  font-size:11px;
  vertical-align:top;
}
th{
  position:sticky;top:0;
  background:#111c2a;
  color:var(--muted);
  letter-spacing:1px;
  text-transform:uppercase;
}
.modal{
  position:fixed;inset:0;z-index:40;
  display:flex;align-items:center;justify-content:center;
  background:rgba(3,7,11,0.68);padding:18px;
}
.modal-card{
  width:min(460px,100%);
  border-radius:16px;
  border:1px solid rgba(243,107,125,0.24);
  background:#0d1723;
  box-shadow:0 24px 54px rgba(0,0,0,0.35);
  padding:18px;
}
.modal-title{font-size:18px;color:var(--text)}
.modal-copy{margin-top:10px;font-size:13px;line-height:1.6;color:var(--muted)}
.modal-actions{display:flex;justify-content:flex-end;gap:10px;flex-wrap:wrap;margin-top:18px}
.dm-container{display:flex;flex-direction:column;height:min(600px,70vh)}
.dm-messages{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:6px}
.dm-empty{color:var(--muted);text-align:center;padding:40px 0;font-size:13px}
.dm-msg{max-width:80%;width:fit-content;padding:8px 12px;border-radius:10px;font-size:13px;line-height:1.5;word-break:break-word;white-space:pre-wrap}
.dm-msg.outgoing{align-self:flex-end;background:rgba(109,193,255,0.15);border:1px solid rgba(109,193,255,0.25);color:var(--text)}
.dm-msg.incoming{align-self:flex-start;background:rgba(154,182,210,0.08);border:1px solid rgba(154,182,210,0.15);color:var(--text)}
.dm-msg-meta{font-size:10px;color:var(--muted);margin-top:3px}
.dm-msg-from{font-weight:600;font-size:11px;margin-bottom:2px;color:var(--accent)}
.dm-msg.outgoing .dm-msg-from{color:rgba(109,193,255,0.7)}
.dm-input-row{display:flex;gap:8px;padding:10px 12px;border-top:1px solid rgba(154,182,210,0.12)}
.dm-input{flex:1;background:rgba(154,182,210,0.06);border:1px solid rgba(154,182,210,0.18);border-radius:8px;color:var(--text);padding:8px 12px;font:inherit;font-size:13px;resize:none;min-height:38px;max-height:120px}
.dm-input:focus{outline:none;border-color:var(--accent)}
.dm-name-bar{display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid rgba(154,182,210,0.12)}
.dm-name-label{font-size:11px;color:var(--muted);white-space:nowrap}
.dm-name-input{width:120px;background:rgba(154,182,210,0.06);border:1px solid rgba(154,182,210,0.18);border-radius:6px;color:var(--text);padding:5px 8px;font:inherit;font-size:12px}
.dm-name-input:focus{outline:none;border-color:var(--accent)}
.dm-send-btn{background:rgba(109,193,255,0.15);border:1px solid rgba(109,193,255,0.30);color:var(--accent);border-radius:8px;padding:8px 16px;cursor:pointer;font:inherit;font-size:13px;white-space:nowrap}
.dm-send-btn:hover{background:rgba(109,193,255,0.25)}
.dm-send-btn:disabled{opacity:0.4;cursor:not-allowed}
@media (max-width:920px){
  .page{padding:14px 14px 32px}
  .hero{position:static}
  .tabs{position:static}
  .top-grid{grid-template-columns:1fr}
  .hero-title{font-size:26px}
}
</style>
</head>
<body>
  <div class="page">
    <header class="hero">
      <div class="hero-top">
        <a class="back-link" href="/">← Back to Monitor</a>
        <div class="hero-actions">
          <button class="hero-btn warn" onclick="requestDangerAction('down')">Stop Agent</button>
          <button class="hero-btn danger" onclick="requestDangerAction('delete')">Remove Agent</button>
        </div>
      </div>
      <div class="hero-kicker">Agent Detail</div>
      <div class="hero-title-row">
        <h1 class="hero-title" id="hero-title">${safeName}</h1>
        <div class="hero-runtime muted" id="hero-runtime">Runtime details pending first refresh.</div>
      </div>
      <div class="chip-row" id="header-chips"></div>
      <div class="health-summary muted" id="health-summary">Runtime and delivery facts appear after the first refresh.</div>
    </header>

    <div id="detail-status" class="detail-status muted"></div>

    <section class="top-grid">
      <article class="panel">
        <div class="panel-label">Message Delivery</div>
        <div id="overview-delivery"></div>
      </article>
      <article class="panel">
        <div class="panel-label">Agent Metadata</div>
        <div id="overview-projects"></div>
      </article>
    </section>

    <div class="tab-shell">
      <div class="tabs">
        <button class="tab-btn active" data-tab="settings" onclick="setActiveTab('settings')">Settings</button>
        <button class="tab-btn" data-tab="dm" onclick="setActiveTab('dm')">DM</button>
        <button class="tab-btn" data-tab="internals" onclick="setActiveTab('internals')">Internals</button>
      </div>

      <section id="tab-settings" class="tab-panel">
        <div class="stack">
          <article class="panel">
            <div class="panel-label">Identity</div>
            <div id="settings-identity"></div>
          </article>
          <article class="panel">
            <div class="panel-label">Configuration</div>
            <div id="settings-configuration"></div>
          </article>
          <article class="panel">
            <div class="panel-label">Framework Presets</div>
            <div id="settings-presets"></div>
          </article>
          <article class="panel">
            <div class="panel-label">Ownership</div>
            <div id="settings-owner"></div>
          </article>
        </div>
      </section>

      <section id="tab-dm" class="tab-panel hidden">
        <article class="panel">
          <div class="panel-label">Direct Messages</div>
          <div class="dm-container">
            <div class="dm-name-bar"><label class="dm-name-label">Your name:</label><input class="dm-name-input" id="dm-operator-name" type="text" placeholder="operator" spellcheck="false" /></div>
            <div class="dm-messages" id="dm-messages"><div class="dm-empty">No messages yet. Send one below.</div></div>
            <div class="dm-input-row">
              <textarea class="dm-input" id="dm-input" placeholder="Type a message…" rows="1"></textarea>
              <button class="dm-send-btn" id="dm-send-btn" onclick="sendDm()">Send</button>
            </div>
          </div>
        </article>
      </section>

      <section id="tab-internals" class="tab-panel hidden">
        <div class="stack">
          <details class="debug-detail">
            <summary>Paths & Sources</summary>
            <div class="debug-body">
              <div id="debug-paths" class="debug-grid"></div>
            </div>
          </details>
          <details class="debug-detail">
            <summary>AGENTS.md (Raw)</summary>
            <div class="debug-body">
              <div id="debug-doc-agents-meta" class="meta-list"></div>
              <pre id="debug-doc-agents" class="doc-frame">Loading…</pre>
            </div>
          </details>
          <details class="debug-detail">
            <summary>plan.md (Raw)</summary>
            <div class="debug-body">
              <div id="debug-doc-plan-meta" class="meta-list"></div>
              <pre id="debug-doc-plan" class="doc-frame">Loading…</pre>
            </div>
          </details>
          <details class="debug-detail">
            <summary>progress.md Tail (Raw)</summary>
            <div class="debug-body">
              <div id="debug-doc-progress-meta" class="meta-list"></div>
              <pre id="debug-doc-progress" class="doc-frame">Loading…</pre>
            </div>
          </details>
          <details class="debug-detail">
            <summary>Agent Runtime Fields</summary>
            <div class="debug-body">
              <div id="debug-raw" class="debug-grid"></div>
            </div>
          </details>
        </div>
      </section>
    </div>
  </div>

  <div id="confirm-modal" class="modal hidden" role="dialog" aria-modal="true">
    <div class="modal-card">
      <div class="modal-title" id="confirm-title">Confirm action</div>
      <div class="modal-copy" id="confirm-copy"></div>
      <div class="modal-actions">
        <button class="hero-btn" onclick="closeDangerModal()">Cancel</button>
        <button class="hero-btn danger" id="confirm-cta" onclick="confirmDangerAction()">Confirm</button>
      </div>
    </div>
  </div>
<script>
${DASHBOARD_BROWSER_GUARDS_SCRIPT}
${shouldPreserveDetailSettings.toString()}
(() => {
  const agent = ${JSON.stringify(agentName)};
  const dmStorage = safeStorage('localStorage');
  const AGENT_DETAIL_REFRESH_VISIBLE_MS = 5000;
  const AGENT_DETAIL_REFRESH_HIDDEN_MS = 30000;
  const TABS = new Set(['settings', 'dm', 'internals']);
  const esc = (v) => String(v || '').replace(/[&<>\\"]/g, (ch) => (
    ch === '&' ? '&amp;' : (ch === '<' ? '&lt;' : (ch === '>' ? '&gt;' : '&quot;'))
  ));
  const toInt = (v, fallback = 0) => {
    const n = Number.parseInt(v, 10);
    return Number.isFinite(n) ? n : fallback;
  };
  function normalizeObjectArray(payload) {
    return Array.isArray(payload) ? payload.filter((item) => item && typeof item === 'object') : [];
  }
  function normalizePresetPayload(payload) {
    return normalizeObjectArray(payload).map((item) => {
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      if (!id || !name) return null;
      return {
        ...item,
        id,
        name,
        framework: typeof item.framework === 'string' ? item.framework : '',
        provider: typeof item.provider === 'string' ? item.provider : null,
        model: typeof item.model === 'string' ? item.model : null,
        reasoning: typeof item.reasoning === 'string' ? item.reasoning : null,
        extraArgs: typeof item.extraArgs === 'string' ? item.extraArgs : null,
        apiBaseUrl: typeof item.apiBaseUrl === 'string' ? item.apiBaseUrl : null,
      };
    }).filter(Boolean);
  }
  function normalizeAgentStatusPayload(payload) {
    return normalizeObjectArray(payload).map((item) => {
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      if (!name) return null;
      return {
        ...item,
        name,
        activeNow: typeof item.activeNow === 'boolean' ? item.activeNow : !!item.active,
        activeDurationSec: toInt(item.activeDurationSec, 0),
        idleDurationSec: toInt(item.idleDurationSec, 0),
      };
    }).filter(Boolean);
  }
  function normalizeDmMessagesPayload(payload) {
    return normalizeObjectArray(payload?.messages).map((item) => ({
      ...item,
      from: typeof item.from === 'string' ? item.from : 'unknown',
      type: typeof item.type === 'string' ? item.type : 'inform',
      source: typeof item.source === 'string' ? item.source : '',
      summary: typeof item.summary === 'string' ? item.summary : '',
      full: typeof item.full === 'string' ? item.full : '',
      at: item.at || item.ts || item.time || null,
    }));
  }
  const fmtSpanSec = (secRaw) => {
    const sec = Math.max(0, toInt(secRaw, 0));
    if (sec < 60) return sec + 's';
    if (sec < 3600) return Math.floor(sec / 60) + 'm' + (sec % 60) + 's';
    if (sec < 86400) return Math.floor(sec / 3600) + 'h' + Math.floor((sec % 3600) / 60) + 'm';
    return Math.floor(sec / 86400) + 'd' + Math.floor((sec % 86400) / 3600) + 'h';
  };
  const boolChip = (value, textTrue, textFalse) => (
    value
      ? '<span class="chip ok">' + esc(textTrue) + '</span>'
      : '<span class="chip danger">' + esc(textFalse) + '</span>'
  );
  let latestAgentDetail = null;
  let latestUnreadPayload = null;
  let latestQueueItems = [];
  let detailStatusTimer = null;
  let detailSaveInFlight = false;
  let detailEditVersion = 0;
  let activeTab = 'overview';
  let dangerMode = null;
  let _presetCache = [];

  function setDetailStatus(message, kind = 'muted') {
    const el = document.getElementById('detail-status');
    if (!el) return;
    if (detailStatusTimer) {
      clearTimeout(detailStatusTimer);
      detailStatusTimer = null;
    }
    el.className = 'detail-status ' + (kind === 'ok'
      ? 'detail-status-ok'
      : (kind === 'warn' ? 'detail-status-warn' : (kind === 'error' ? 'detail-status-error' : 'muted')));
    el.textContent = message || '';
  }

  function getElVal(id) {
    const el = document.getElementById(id);
    return el ? String(el.value || '').trim() : null;
  }

  function getCurrentDetailDraft() {
    const identityEl = document.getElementById('detail-identity-input');
    const ownerEl = document.getElementById('detail-owner');
    const projectImportSourceEl = document.getElementById('detail-project-import-source');
    const projectImportNameEl = document.getElementById('detail-project-import-name');
    const projectImportModeEl = document.getElementById('detail-project-import-mode');
    return {
      identity: identityEl ? String(identityEl.value || '').trim() : null,
      owner: ownerEl ? String(ownerEl.value || '').trim() : null,
      projectImportSource: projectImportSourceEl ? String(projectImportSourceEl.value || '').trim() : null,
      projectImportName: projectImportNameEl ? String(projectImportNameEl.value || '').trim() : null,
      projectImportMode: projectImportModeEl ? String(projectImportModeEl.value || '').trim().toLowerCase() : null,
      cfgPrimaryFramework: getElVal('cfg-primary-framework'),
      cfgPrimaryProvider: getElVal('cfg-primary-provider'),
      cfgPrimaryModel: getElVal('cfg-primary-model'),
      cfgPrimaryReasoning: getElVal('cfg-primary-reasoning'),
      cfgPrimaryExtraArgs: getElVal('cfg-primary-extraArgs'),
      cfgRole: getElVal('cfg-role'),
    };
  }

  function hasUnsavedDetailChanges(detail) {
    if (!detail || detail.error) return false;
    const identityEl = document.getElementById('detail-identity-input');
    if (!identityEl) return false;
    const draft = getCurrentDetailDraft();
    if ((draft.identity || '') !== String(detail.identity || '').trim()) return true;
    const rp = detail.runtimeProfile || {};
    const pri = rp.primary || {};
    if (draft.cfgPrimaryFramework !== null && draft.cfgPrimaryFramework !== String(pri.framework || '').trim()) return true;
    if (draft.cfgPrimaryProvider !== null && draft.cfgPrimaryProvider !== String(pri.provider || '').trim()) return true;
    if (draft.cfgPrimaryModel !== null && draft.cfgPrimaryModel !== String(pri.model || '').trim()) return true;
    if (draft.cfgPrimaryReasoning !== null && draft.cfgPrimaryReasoning !== String(pri.reasoning || '').trim()) return true;
    if (draft.cfgPrimaryExtraArgs !== null && draft.cfgPrimaryExtraArgs !== String(pri.extraArgs || '').trim()) return true;
    if (draft.cfgRole !== null && draft.cfgRole !== String(detail.role || '').trim()) return true;
    if (!detail.v1) return false;
    if ((draft.owner || '') !== String(detail.owner || '').trim()) return true;
    if ((draft.projectImportSource || '') !== '') return true;
    if ((draft.projectImportName || '') !== '') return true;
    if (draft.projectImportMode !== null && draft.projectImportMode !== 'copy') return true;
    return false;
  }

  function syncDetailDirtyStatus() {
    if (detailSaveInFlight) return;
    if (hasUnsavedDetailChanges(latestAgentDetail)) {
      setDetailStatus('Unsaved changes in Agent Detail.', 'warn');
    } else if (document.getElementById('detail-status')?.textContent === 'Unsaved changes in Agent Detail.') {
      setDetailStatus('', 'muted');
    }
  }

  function markDetailEdited() {
    detailEditVersion += 1;
    syncDetailDirtyStatus();
  }

  function beginDetailSave() {
    detailSaveInFlight = true;
    return detailEditVersion;
  }

  function refreshAfterDetailSave(saveEditVersion) {
    return refresh({ forceDetailRender: true, saveEditVersion });
  }

  function bindDetailEditors() {
    const ids = [
      'detail-identity-input',
      'detail-owner',
      'detail-project-import-source',
      'detail-project-import-name',
      'detail-project-import-mode',
      'cfg-primary-framework',
      'cfg-primary-provider',
      'cfg-primary-model',
      'cfg-primary-reasoning',
      'cfg-primary-extraArgs',
      'cfg-role',
    ];
    ids.forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      const evt = el.tagName === 'INPUT' && el.getAttribute('type') === 'checkbox' ? 'change' : 'input';
      el.addEventListener(evt, markDetailEdited);
    });
  }

  function bindProjectLifecycleButtons() {
    document.querySelectorAll('.project-action-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        removeManagedProject(
          btn.dataset.projectName || '',
          btn.dataset.projectPath || '',
          btn.dataset.deleteFiles === '1'
        );
      });
    });
  }

  function hashToTab(hashValue) {
    const raw = String(hashValue || '').replace(/^#/, '').trim().toLowerCase();
    if (raw === 'debug') return 'internals';
    if (raw === 'overview') return 'settings';
    if (TABS.has(raw)) return raw;
    return 'settings';
  }

  function setActiveTab(nextTab, options = {}) {
    const next = TABS.has(nextTab) ? nextTab : 'settings';
    activeTab = next;
    document.querySelectorAll('.tab-btn[data-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === next);
    });
    document.querySelectorAll('.tab-panel[id^="tab-"]').forEach((panel) => {
      panel.classList.toggle('hidden', panel.id !== ('tab-' + next));
    });
    if (options.updateHash !== false) {
      history.replaceState(null, '', window.location.pathname + '#' + next);
    }
    if (next === 'dm' && !dmLoaded) loadDmHistory();
  }

  // ── DM tab logic ──────────────────────────────
  const DM_LS_KEY = 'dm_operator_name';
  function sanitizeOperatorName(raw) {
    return (raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'operator';
  }
  function getDmOperatorName() {
    return sanitizeOperatorName(storageGet(dmStorage, DM_LS_KEY));
  }
  {
    const nameInput = document.getElementById('dm-operator-name');
    if (nameInput) {
      nameInput.value = getDmOperatorName();
      nameInput.addEventListener('input', () => {
        const v = nameInput.value.replace(/[^a-zA-Z0-9_-]/g, '').trim();
        nameInput.value = v;
        storageSet(dmStorage, DM_LS_KEY, v);
      });
    }
  }
  let dmLoaded = false;
  let dmMessages = [];
  let dmSending = false;
  let dmScrollSnap = true; // true on first load and after sending
  let dmHistoryInFlight = false;
  let dmHistoryQueued = false;

  function renderDmMessages() {
    const container = document.getElementById('dm-messages');
    if (!container) return;
    if (dmMessages.length === 0) {
      container.innerHTML = '<div class="dm-empty">No messages yet. Send one below.</div>';
      return;
    }
    // Check if user is at bottom before re-render (threshold 40px)
    const wasAtBottom = dmScrollSnap || (container.scrollTop + container.clientHeight >= container.scrollHeight - 40);
    container.innerHTML = dmMessages.map((m) => {
      const isOutgoing = m.from === getDmOperatorName() || (m.source === 'web' && m.type === 'human');
      const cls = isOutgoing ? 'outgoing' : 'incoming';
      const text = esc(m.full || m.summary || '');
      const fromLabel = esc(m.from || 'unknown');
      const time = m.at ? new Date(m.at).toLocaleString() : '';
      return '<div class="dm-msg ' + cls + '">'
        + '<div class="dm-msg-from">' + fromLabel + '</div>'
        + text
        + '<div class="dm-msg-meta">' + esc(time) + '</div>'
        + '</div>';
    }).join('');
    if (wasAtBottom) container.scrollTop = container.scrollHeight;
    dmScrollSnap = false;
  }

  async function loadDmHistory() {
    if (dmHistoryInFlight) { dmHistoryQueued = true; return false; }
    dmHistoryInFlight = true;
    try {
      const r = await fetch('/api/agents/' + encodeURIComponent(agent) + '/dm-history?limit=200');
      if (!r.ok) { console.warn('[dm] load failed:', r.status); return; }
      const data = await r.json();
      dmMessages = normalizeDmMessagesPayload(data);
      dmLoaded = true;
      renderDmMessages();
    } catch (e) {
      console.warn('[dm] load error:', e);
    } finally {
      dmHistoryInFlight = false;
      if (dmHistoryQueued) {
        dmHistoryQueued = false;
        loadDmHistory();
      }
    }
  }

  async function sendDm() {
    if (dmSending) return;
    const input = document.getElementById('dm-input');
    const text = (input?.value || '').trim();
    if (!text) return;
    const btn = document.getElementById('dm-send-btn');
    dmSending = true;
    if (btn) btn.disabled = true;
    try {
      const r = await fetch('/api/agents/' + encodeURIComponent(agent) + '/dm-send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, from: getDmOperatorName() }),
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({}));
        console.warn('[dm] send failed:', err);
        return;
      }
      input.value = '';
      input.style.height = '';
      dmScrollSnap = true;
      await loadDmHistory();
    } catch (e) {
      console.warn('[dm] send error:', e);
    } finally {
      dmSending = false;
      if (btn) btn.disabled = false;
    }
  }

  // Auto-resize textarea and send on Enter (Shift+Enter for newline)
  {
    const input = document.getElementById('dm-input');
    if (input) {
      input.addEventListener('input', () => {
        input.style.height = 'auto';
        input.style.height = Math.min(input.scrollHeight, 120) + 'px';
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          sendDm();
        }
      });
    }
  }

  function syncStickyOffsets() {
    const hero = document.querySelector('.hero');
    if (!hero) return;
    const heroRect = hero.getBoundingClientRect();
    const heroHeight = Math.max(0, Math.ceil(heroRect.height));
    const gap = 14;
    document.documentElement.style.setProperty('--detail-tabs-top', (heroHeight + gap) + 'px');
  }

  window.setActiveTab = setActiveTab;

  function queueItemsForAgent(queueItems) {
    return (Array.isArray(queueItems) ? queueItems : []).filter((item) => {
      const target = String(item?.to || '').split(':', 1)[0];
      return target === agent;
    });
  }

  function fmtWaitAge(ts) {
    const diff = Math.max(0, Math.floor((Date.now() - Number(ts || 0)) / 1000));
    if (diff < 60) return diff + 's';
    if (diff < 3600) return Math.floor(diff / 60) + 'm ' + (diff % 60) + 's';
    return Math.floor(diff / 3600) + 'h ' + Math.floor((diff % 3600) / 60) + 'm';
  }

  function kvGrid(entries) {
    const rows = entries.filter((entry) => entry && entry[1] !== undefined && entry[1] !== null && entry[1] !== '');
    if (rows.length === 0) return '<div class="empty-state">No data available.</div>';
    return rows.map((entry) => (
      '<div class="debug-kv"><b>' + esc(entry[0]) + '</b>' + esc(String(entry[1])) + '</div>'
    )).join('');
  }

  function buildPageModel(detail, statusRow, unreadPayload, queueItems) {
    const unreadRows = normalizeObjectArray(unreadPayload?.messages);
    const queueRows = queueItemsForAgent(queueItems);
    const activeNow = statusRow && typeof statusRow.activeNow === 'boolean'
      ? statusRow.activeNow
      : !!detail?.active;
    const activeDurationSec = toInt(statusRow?.activeDurationSec, 0);
    const idleDurationSec = toInt(statusRow?.idleDurationSec, Math.floor((Number(detail?.idleMs) || 0) / 1000));
    const runtimeText = activeNow ? ('ACTIVE ' + fmtSpanSec(activeDurationSec)) : ('IDLE ' + fmtSpanSec(idleDurationSec));
    const unreadTotal = Math.max(0, toInt(unreadPayload?.unread_total, unreadRows.length));
    const queueCount = queueRows.length;
    const healthSummary = [
      'Runtime ' + (activeNow ? ('active ' + fmtSpanSec(activeDurationSec)) : ('idle ' + fmtSpanSec(idleDurationSec))),
      'Delivery ' + unreadTotal + ' unread / ' + queueCount + ' queued',
    ].join(' · ');
    return {
      unreadRows,
      unreadTotal,
      queueRows,
      queueCount,
      activeNow,
      runtimeText,
      healthSummary,
    };
  }

  function renderHeader(detail, model) {
    document.getElementById('hero-title').textContent = detail?.name || agent;
    const runtimeBits = [];
    if (detail?.agentType) runtimeBits.push(String(detail.agentType).toUpperCase());
    if (detail?.server) runtimeBits.push(String(detail.server));
    if (detail?.model) runtimeBits.push(String(detail.model));
    document.getElementById('hero-runtime').textContent = runtimeBits.length ? runtimeBits.join(' · ') : 'Runtime details unavailable';
    const chips = [];
    chips.push('<span class="chip ' + (model.activeNow ? 'ok' : 'neutral') + '">' + esc(model.runtimeText) + '</span>');
    chips.push('<span class="chip neutral">UNREAD ' + esc(String(model.unreadTotal)) + '</span>');
    chips.push('<span class="chip neutral">QUEUE ' + esc(String(model.queueCount)) + '</span>');
    document.getElementById('header-chips').innerHTML = chips.join('');
    const healthSumEl = document.getElementById('health-summary');
    healthSumEl.textContent = model.healthSummary;
    healthSumEl.classList.remove('health-error');
  }

  function renderOverview(detail, model) {
    const deliveryBits = [];
    deliveryBits.push('<div class="summary-grid">'
      + '<div class="summary-stat"><div class="summary-k">Unread</div><div class="summary-v">' + esc(String(model.unreadTotal)) + '</div></div>'
      + '<div class="summary-stat"><div class="summary-k">Queue</div><div class="summary-v">' + esc(String(model.queueCount)) + '</div></div>'
      + '</div>');
    if (model.unreadRows.length > 0) {
      const topUnread = model.unreadRows[0];
      const previewRaw = String(topUnread?.summary || topUnread?.full || '').replace(/\\s+/g, ' ').trim();
      const preview = previewRaw.length > 140 ? (previewRaw.slice(0, 140) + '...') : previewRaw;
      deliveryBits.push('<div class="summary-note"><strong>Next unread:</strong> ' + esc(preview || '(no summary)') + '</div>');
    } else if (model.queueRows.length > 0) {
      deliveryBits.push('<div class="summary-note"><strong>Queue oldest:</strong> waiting ' + esc(fmtWaitAge(model.queueRows[0]?.queuedAt)) + '</div>');
    } else {
      deliveryBits.push('<div class="summary-note">No unread messages or queued items.</div>');
    }
    document.getElementById('overview-delivery').innerHTML = deliveryBits.join('');

    const projects = Array.isArray(detail?.managedProjects) ? detail.managedProjects : [];
    const projectBits = [];
    projectBits.push('<div class="summary-grid">'
      + '<div class="summary-stat"><div class="summary-k">Owner</div><div class="summary-v">' + esc(detail?.owner || '-') + '</div></div>'
      + '<div class="summary-stat"><div class="summary-k">Projects</div><div class="summary-v">' + esc(String(projects.length)) + '</div></div>'
      + '<div class="summary-stat"><div class="summary-k">Home</div><div class="summary-v">' + esc(detail?.v1 ? 'V1' : 'Legacy') + '</div></div>'
      + '</div>');
    if (projects.length > 0) {
      projectBits.push('<ul class="list tight">' + projects.slice(0, 4).map((p) => '<li>' + esc(p?.name || '?') + ' <span class="muted">(' + esc(p?.source || 'unknown') + ')</span></li>').join('') + '</ul>');
    } else {
      projectBits.push('<div class="summary-note">No managed projects recorded.</div>');
    }
    document.getElementById('overview-projects').innerHTML = projectBits.join('');
  }

  function renderSettings(detail) {
    const identityRoot = document.getElementById('settings-identity');
    const ownerRoot = document.getElementById('settings-owner');
    if (!detail || detail.error) {
      identityRoot.innerHTML = '<div class="error-state">Agent detail unavailable.</div>';
      const cfgRoot = document.getElementById('settings-configuration');
      if (cfgRoot) cfgRoot.innerHTML = '<div class="error-state">Configuration unavailable.</div>';
      ownerRoot.innerHTML = '<div class="error-state">Ownership unavailable.</div>';
      return;
    }
    identityRoot.innerHTML =
      '<div class="detail-hint">Short one-line external-facing description used in listings and summaries.</div>'
      + '<div class="field-label">Identity</div>'
      + '<input id="detail-identity-input" class="detail-input" value="' + esc(detail.identity || '').replace(/"/g, '&quot;') + '" placeholder="One-line external description">'
      + '<div class="detail-actions"><button class="detail-save" onclick="saveDetailIdentity()">Save Identity</button></div>';

    const configRoot = document.getElementById('settings-configuration');
    const rp = detail.runtimeProfile || {};
    const pri = rp.primary || {};
    function matchPreset(role) {
      if (!role || !role.framework) return '';
      for (const p of _presetCache) {
        if (p.framework === role.framework && p.provider === (role.provider || null) && p.model === (role.model || null)
            && p.reasoning === (role.reasoning || null) && (p.extraArgs || null) === (role.extraArgs || null)) return p.id;
      }
      return '';
    }
    const priPreset = matchPreset(pri);
    function presetOpts(selectedId) {
      let h = '<option value="">(none)</option>';
      for (const p of _presetCache) {
        h += '<option value="' + esc(p.id) + '"' + (p.id === selectedId ? ' selected' : '') + '>' + esc(p.name) + '</option>';
      }
      h += '<option value="__custom__">Custom...</option>';
      return h;
    }
    const fwOpts = function(sel) {
      return '<option value="">(not set)</option>'
        + '<option value="claude"' + (sel === 'claude' ? ' selected' : '') + '>claude</option>'
        + '<option value="codex"' + (sel === 'codex' ? ' selected' : '') + '>codex</option>';
    };
    const rpCustomFields = function(prefix, role, presetId) {
      const hidden = presetId !== '__custom__' ? ' style="display:none"' : '';
      return '<div id="cfg-' + prefix + '-custom"' + hidden + '>'
        + '<div class="field-label">Framework</div>'
        + '<select id="cfg-' + prefix + '-framework" class="detail-input">' + fwOpts(role.framework || '') + '</select>'
        + '<input id="cfg-' + prefix + '-provider" type="hidden" value="anthropic">'
        + '<div class="field-label">Model</div>'
        + '<input id="cfg-' + prefix + '-model" class="detail-input" value="' + esc(role.model || '').replace(/"/g, '&quot;') + '" placeholder="e.g. claude-sonnet-4-20250514">'
        + '<div class="field-label">Reasoning</div>'
        + '<input id="cfg-' + prefix + '-reasoning" class="detail-input" value="' + esc(role.reasoning || '').replace(/"/g, '&quot;') + '" placeholder="e.g. extended">'
        + '<div class="field-label">Extra Args</div>'
        + '<input id="cfg-' + prefix + '-extraArgs" class="detail-input" value="' + esc(role.extraArgs || '').replace(/"/g, '&quot;') + '" placeholder="e.g. --verbose --max-tokens 4096">'
        + '<div class="detail-hint" style="margin-top:2px;font-size:10px">Only CLI flags allowed. Shell operators are rejected.</div>'
        + '</div>';
    };
    function currentPresetLabel(presetId, role) {
      if (presetId) {
        const p = _presetCache.find(pp => pp.id === presetId);
        return p ? esc(p.name) : '(unknown preset)';
      }
      if (role && role.framework) return 'Custom (' + esc(role.framework) + (role.model ? ' / ' + esc(role.model) : '') + ')';
      return '(none)';
    }
    const priCurrentLabel = currentPresetLabel(priPreset, pri);
    configRoot.innerHTML =
      '<div class="detail-hint">Per-agent runtime profile and role. Select a preset or choose Custom for raw fields. Changes take effect after restart.</div>'
      + '<div id="cfg-restart-banner" class="error-state" style="display:none;margin-bottom:8px;background:rgba(234,179,8,0.12);color:rgba(234,179,8,0.95);border-left:3px solid rgba(234,179,8,0.5);padding:6px 10px">Runtime profile changes take effect after agent restart. The running agent continues using its current configuration until restarted.</div>'
      + '<div class="panel"><div class="panel-label">Primary Role</div>'
      + '<div class="field-label">Preset</div>'
      + '<select id="cfg-primary-preset" class="detail-input" onchange="onPresetChange(\\'primary\\')">' + presetOpts(priPreset || (pri.framework ? '__custom__' : '')) + '</select>'
      + '<div class="detail-hint" style="margin-top:2px;font-size:10px;color:rgba(136,192,208,0.7)">Currently running: <strong>' + priCurrentLabel + '</strong></div>'
      + rpCustomFields('primary', pri, priPreset) + '</div>'
      + '<div class="field-label">Agent Description</div>'
      + '<div class="detail-hint" style="margin-top:0;margin-bottom:4px;font-size:10px">Free-text purpose or role description for this agent. Shown in summaries.</div>'
      + '<input id="cfg-role" class="detail-input" value="' + esc(detail.role || '').replace(/"/g, '&quot;') + '" placeholder="e.g. Handles CI/CD pipeline tasks">'
      + '<div class="detail-actions"><button class="detail-save" onclick="saveDetailConfiguration()">Save Configuration</button></div>';

    const ownerHtml = detail.v1
      ? (
        '<div class="detail-hint">First-class ownership field for this agent home.</div>'
        + '<div class="field-label">Owner</div>'
        + '<input id="detail-owner" class="detail-input" value="' + esc(detail.owner || '').replace(/"/g, '&quot;') + '" placeholder="Human owner">'
        + '<div class="detail-actions"><button class="detail-save" onclick="saveDetailOwner()">Save Owner</button></div>'
      )
      : '<div class="empty-state">This agent does not expose a writable V1 owner field.</div>';
    ownerRoot.innerHTML = ownerHtml;

    const presetsRoot = document.getElementById('settings-presets');
    if (presetsRoot) {
      let ph = '<div class="detail-hint">Named bundles of framework/provider/model settings. Used in Configuration above.</div>';
      if (_presetCache.length === 0) {
        ph += '<div class="task-empty-state">No presets defined yet.</div>';
      } else {
        ph += '<table class="task-list-table"><thead><tr><th>Name</th><th>Framework</th><th>Model</th><th></th></tr></thead><tbody>';
        for (const p of _presetCache) {
          ph += '<tr>'
            + '<td><strong>' + esc(p.name) + '</strong></td>'
            + '<td>' + esc(p.framework || '-') + '</td>'
            + '<td>' + esc(p.model || '-') + '</td>'
            + '<td><button class="detail-save" style="font-size:10px;padding:2px 8px" onclick="deletePreset(\\'' + esc(p.id) + '\\')">Del</button></td>'
            + '</tr>';
        }
        ph += '</tbody></table>';
      }
      ph += '<details class="task-advanced" style="margin-top:10px"><summary class="task-advanced-toggle">Add Preset</summary>'
        + '<div class="field-label">Name</div><input id="preset-name" class="detail-input" placeholder="e.g. Claude Opus">'
        + '<div class="field-label">Framework</div><select id="preset-framework" class="detail-input"><option value="">—</option><option value="claude">claude</option><option value="codex">codex</option></select>'
        + '<div class="field-label">Model</div><input id="preset-model" class="detail-input" placeholder="e.g. claude-sonnet-4-20250514">'
        + '<div class="field-label">Reasoning</div><input id="preset-reasoning" class="detail-input" placeholder="e.g. extended">'
        + '<div class="field-label">Extra Args</div><input id="preset-extraArgs" class="detail-input" placeholder="e.g. --verbose">'
        + '<div class="detail-actions"><button class="detail-save" onclick="createPreset()">Create Preset</button></div>'
        + '</details>';
      presetsRoot.innerHTML = ph;
    }

    const managedProjects = Array.isArray(detail?.managedProjects) ? detail.managedProjects : [];
    const projectRows = managedProjects.length
      ? (
        '<div class="panel">'
        + '<div class="panel-label">Managed Projects</div>'
        + '<div class="list">'
        + managedProjects.map((project) => (
          '<div class="summary-note"><strong>' + esc(project?.name || '?') + '</strong> · ' + esc(project?.source || 'unknown')
          + '<br><span class="mono">' + esc(project?.path || '-') + '</span>'
          + '<br>Origin: <span class="mono">' + esc(project?.originPath || '-') + '</span>'
          + '<div class="detail-actions">'
          + '<button class="detail-save project-action-btn" data-project-name="' + esc(project?.name || '').replace(/"/g, '&quot;') + '" data-project-path="' + esc(project?.path || '').replace(/"/g, '&quot;') + '" data-delete-files="0">Untrack</button>'
          + '<button class="detail-save project-action-btn" data-project-name="' + esc(project?.name || '').replace(/"/g, '&quot;') + '" data-project-path="' + esc(project?.path || '').replace(/"/g, '&quot;') + '" data-delete-files="1">Remove From Home</button>'
          + '</div></div>'
        )).join('')
        + '</div>'
        + '</div>'
      )
      : (
        '<div class="panel">'
        + '<div class="panel-label">Managed Projects</div>'
        + '<div class="empty-state">No managed projects.</div>'
        + '</div>'
      );
    const projectImportHtml =
      '<div class="panel">'
      + '<div class="panel-label">Import Project</div>'
      + '<div class="field-label">Source Path</div>'
      + '<input id="detail-project-import-source" class="detail-input" placeholder="/absolute/path/to/project">'
      + '<div class="field-label">Project Name</div>'
      + '<input id="detail-project-import-name" class="detail-input" placeholder="Optional; defaults to directory name">'
      + '<div class="field-label">Mode</div>'
      + '<select id="detail-project-import-mode" class="detail-input"><option value="copy">copy</option><option value="symlink">symlink</option></select>'
      + '<div class="detail-actions"><button class="detail-save" onclick="importManagedProject()">Import</button></div>'
      + '</div>';
    const workspaceMigrationHtml =
      '<div class="panel">'
      + '<div class="panel-label">Workspace Migration</div>'
      + '<div class="detail-actions"><button class="detail-save" onclick="migrateWorkspaceEntryFiles()">Migrate Entry Files</button></div>'
      + '</div>';

    if (detail.v1) {
      ownerRoot.innerHTML += projectRows + projectImportHtml + workspaceMigrationHtml;
    }
    bindDetailEditors();
    if (detail.v1) bindProjectLifecycleButtons();
  }

  function renderUnreadPanel(unreadRows, queueRows, unreadTotal) {
    const blocks = [];
    blocks.push('<div class="summary-grid">'
      + '<div class="summary-stat"><div class="summary-k">Unread</div><div class="summary-v">' + esc(String(unreadTotal)) + '</div></div>'
      + '<div class="summary-stat"><div class="summary-k">Queue</div><div class="summary-v">' + esc(String(queueRows.length)) + '</div></div>'
      + '</div>');
    if (unreadRows.length > 0) {
      blocks.push('<ul class="list">' + unreadRows.slice(0, 12).map((msg) => {
        const route = msg?.group ? ('Group #' + String(msg.group) + ' @' + String(msg.from || 'unknown')) : ('DM @' + String(msg?.from || 'unknown'));
        const previewRaw = String(msg?.summary || msg?.full || '(no summary)').replace(/\\s+/g, ' ').trim();
        const preview = previewRaw.length > 140 ? (previewRaw.slice(0, 140) + '...') : previewRaw;
        return '<li><span class="mono">' + esc(route) + '</span><br>' + esc(preview) + '</li>';
      }).join('') + '</ul>');
    } else {
      blocks.push('<div class="empty-state">No unread messages.</div>');
    }
    if (queueRows.length > 0) {
      blocks.push('<div class="summary-note"><strong>Queued targets:</strong><ul class="list tight">' + queueRows.slice(0, 8).map((item) => (
        '<li>waiting ' + esc(fmtWaitAge(item?.queuedAt)) + ' · ' + esc(String(item?.payload || '').slice(0, 90)) + '</li>'
      )).join('') + '</ul></div>');
    }
    return blocks.join('');
  }

  function renderDocMeta(targetId, doc, filePath, suffix = '') {
    const el = document.getElementById(targetId);
    if (!el) return;
    const bits = [];
    bits.push('<span class="meta-item mono">' + esc(filePath || '-') + '</span>');
    if (doc?.readError) bits.push('<span class="meta-item">read error: ' + esc(doc.readError) + '</span>');
    else bits.push('<span class="meta-item">' + esc(doc?.exists ? 'present' : 'missing') + '</span>');
    if (suffix) bits.push('<span class="meta-item">' + esc(suffix) + '</span>');
    el.innerHTML = bits.join('');
  }

  function renderDocFrame(targetId, doc, missingMessage) {
    const el = document.getElementById(targetId);
    if (!el) return;
    if (doc?.readError) {
      el.textContent = 'Read failed: ' + doc.readError;
      return;
    }
    if (!doc?.exists) {
      el.textContent = missingMessage;
      return;
    }
    el.textContent = String(doc?.text || '');
  }

  function renderInternals(detail) {
    const docs = (detail?.docs && typeof detail.docs === 'object') ? detail.docs : {};
    document.getElementById('debug-paths').innerHTML = kvGrid([
      ['docsRoot', docs.docsRoot || '-'],
      ['agents.md', docs.agentsPath || '-'],
      ['plan.md', docs.planPath || '-'],
      ['progress.md', docs.progressPath || '-'],
      ['homeDir', detail?.homeDir || '-'],
      ['workdir', detail?.workdir || '-'],
      ['stateDir', detail?.stateDir || '-'],
      ['manifest', detail?.agentJsonPath || '-'],
    ]);
    renderDocMeta('debug-doc-agents-meta', docs.agents, docs.agentsPath);
    renderDocMeta('debug-doc-plan-meta', docs.plan, docs.planPath);
    renderDocMeta('debug-doc-progress-meta', docs.progress, docs.progressPath, (docs.progress?.tailLines ? ('tail ' + docs.progress.tailLines + ' lines') : ''));
    renderDocFrame('debug-doc-agents', docs.agents, 'AGENTS.md not found.');
    renderDocFrame('debug-doc-plan', docs.plan, 'plan.md not found.');
    renderDocFrame('debug-doc-progress', docs.progress, 'progress.md not found.');
    document.getElementById('debug-raw').innerHTML = kvGrid([
      ['path', detail?.path || '-'],
      ['resumeId', detail?.resumeId || '-'],
      ['server', detail?.server || '-'],
      ['model', detail?.model || '-'],
      ['extraArgs', detail?.extraArgs || '-'],
      ['groups', Array.isArray(detail?.groups) && detail.groups.length ? detail.groups.join(', ') : '-'],
      ['agentId', detail?.agentId || '-'],
      ['layoutVersion', detail?.layoutVersion || '-'],
    ]);
  }

  async function saveDetailIdentity() {
    if (detailSaveInFlight) return;
    const input = document.getElementById('detail-identity-input');
    if (!input) return;
    const saveEditVersion = beginDetailSave();
    setDetailStatus('Saving identity...', 'warn');
    try {
      const res = await fetch('/api/agents/' + encodeURIComponent(agent), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identity: String(input.value || '').trim() || null }),
      });
      if (!res.ok) throw new Error('identity save failed');
      setDetailStatus('Identity saved.', 'ok');
      detailStatusTimer = setTimeout(() => setDetailStatus('', 'muted'), 2000);
      await refreshAfterDetailSave(saveEditVersion);
    } catch (e) {
      setDetailStatus('Identity save failed: ' + e.message, 'error');
    } finally {
      detailSaveInFlight = false;
    }
  }

  async function saveDetailOwner() {
    if (detailSaveInFlight) return;
    const ownerEl = document.getElementById('detail-owner');
    if (!ownerEl) return;
    const saveEditVersion = beginDetailSave();
    setDetailStatus('Saving owner...', 'warn');
    try {
      const res = await fetch('/api/agents/' + encodeURIComponent(agent) + '/home-metadata', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          owner: String(ownerEl.value || '').trim() || null,
        }),
      });
      if (!res.ok) throw new Error('owner save failed');
      setDetailStatus('Owner saved.', 'ok');
      detailStatusTimer = setTimeout(() => setDetailStatus('', 'muted'), 2000);
      await refreshAfterDetailSave(saveEditVersion);
    } catch (e) {
      setDetailStatus('Owner save failed: ' + e.message, 'error');
    } finally {
      detailSaveInFlight = false;
    }
  }

  async function importManagedProject() {
    if (detailSaveInFlight) return;
    if (!latestAgentDetail?.v1) {
      setDetailStatus('Project import is writable only for V1 home agents.', 'error');
      return;
    }
    const sourceEl = document.getElementById('detail-project-import-source');
    const nameEl = document.getElementById('detail-project-import-name');
    const modeEl = document.getElementById('detail-project-import-mode');
    if (!sourceEl || !nameEl || !modeEl) return;
    const sourcePath = String(sourceEl.value || '').trim();
    if (!sourcePath) {
      setDetailStatus('Project import requires a source path.', 'error');
      return;
    }
    const saveEditVersion = beginDetailSave();
    setDetailStatus('Importing project into workdir/projects...', 'warn');
    try {
      const res = await fetch('/api/agents/' + encodeURIComponent(agent) + '/projects/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourcePath,
          projectName: String(nameEl.value || '').trim(),
          mode: String(modeEl.value || 'copy').trim().toLowerCase(),
        }),
      });
      const payload = await res.json().catch(() => null);
      if (!res.ok || payload?.ok === false) {
        throw new Error((payload && (payload.error || payload.detail)) || 'project import failed');
      }
      const importedName = payload?.importedProject?.name || '(project)';
      const materialization = payload?.materialization || 'updated';
      setDetailStatus('Project imported: ' + importedName + ' (' + materialization + ').', 'ok');
      detailStatusTimer = setTimeout(() => setDetailStatus('', 'muted'), 2500);
      await refreshAfterDetailSave(saveEditVersion);
    } catch (e) {
      setDetailStatus('Project import failed: ' + e.message, 'error');
    } finally {
      detailSaveInFlight = false;
    }
  }

  async function removeManagedProject(projectName, projectPath, deleteFiles) {
    if (detailSaveInFlight) return;
    if (!latestAgentDetail?.v1) {
      setDetailStatus('Managed-project removal is writable only for V1 home agents.', 'error');
      return;
    }
    const confirmCopy = deleteFiles
      ? ('Remove ' + (projectName || '(project)') + ' from managedProjects and delete its local path under workdir/projects?')
      : ('Untrack ' + (projectName || '(project)') + ' from managedProjects but keep the current files on disk?');
    if (!window.confirm(confirmCopy)) return;
    const saveEditVersion = beginDetailSave();
    setDetailStatus(deleteFiles ? 'Removing project from this home...' : 'Removing project from managedProjects...', 'warn');
    try {
      const res = await fetch('/api/agents/' + encodeURIComponent(agent) + '/projects/remove', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectName,
          projectPath,
          deleteFiles: deleteFiles === true,
        }),
      });
      const payload = await res.json().catch(() => null);
      if (!res.ok || payload?.ok === false) {
        throw new Error((payload && (payload.error || payload.detail)) || 'project removal failed');
      }
      const fileAction = payload?.fileAction ? (' [' + payload.fileAction + ']') : '';
      setDetailStatus((deleteFiles ? 'Project removed from this home: ' : 'Project untracked: ') + (projectName || '(project)') + fileAction + '.', 'ok');
      detailStatusTimer = setTimeout(() => setDetailStatus('', 'muted'), 2500);
      await refreshAfterDetailSave(saveEditVersion);
    } catch (e) {
      setDetailStatus('Project removal failed: ' + e.message, 'error');
    } finally {
      detailSaveInFlight = false;
    }
  }

  async function migrateWorkspaceEntryFiles() {
    if (detailSaveInFlight) return;
    if (!latestAgentDetail?.v1) {
      setDetailStatus('Workspace entry migration is writable only for V1 home agents.', 'error');
      return;
    }
    const saveEditVersion = beginDetailSave();
    setDetailStatus('Migrating workspace entry files...', 'warn');
    try {
      const res = await fetch('/api/agents/' + encodeURIComponent(agent) + '/workspace/migrate-entry-files', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const payload = await res.json().catch(() => null);
      if (!res.ok || payload?.ok === false) {
        throw new Error((payload && (payload.error || payload.detail)) || 'workspace migration failed');
      }
      const sync = payload?.workspaceSync || {};
      const summary = [
        sync.agentsRootStatus ? ('root AGENTS ' + sync.agentsRootStatus) : null,
        sync.docsAgentsStatus ? ('docs/AGENTS ' + sync.docsAgentsStatus) : null,
      ].filter(Boolean).join(', ');
      setDetailStatus('Workspace entry migration completed.' + (summary ? ' ' + summary + '.' : ''), 'ok');
      detailStatusTimer = setTimeout(() => setDetailStatus('', 'muted'), 3000);
      await refreshAfterDetailSave(saveEditVersion);
    } catch (e) {
      setDetailStatus('Workspace entry migration failed: ' + e.message, 'error');
    } finally {
      detailSaveInFlight = false;
    }
  }

  const CFG_VALID_FRAMEWORKS = ['claude', 'codex'];
  const CFG_SHELL_METACHAR_RE = /[;&|\x60$(){}!\\\\<>]/;

  function sanitizeExtraArgs(raw) {
    if (!raw) return null;
    const cleaned = String(raw).trim();
    if (!cleaned) return null;
    if (CFG_SHELL_METACHAR_RE.test(cleaned)) return '__REJECTED__';
    return cleaned;
  }

  function onPresetChange(prefix) {
    const sel = document.getElementById('cfg-' + prefix + '-preset');
    const custom = document.getElementById('cfg-' + prefix + '-custom');
    if (!sel || !custom) return;
    if (sel.value === '__custom__') {
      custom.style.display = '';
    } else {
      custom.style.display = 'none';
      if (!sel.value) {
        const fw = document.getElementById('cfg-' + prefix + '-framework');
        const pv = document.getElementById('cfg-' + prefix + '-provider');
        const md = document.getElementById('cfg-' + prefix + '-model');
        const rs = document.getElementById('cfg-' + prefix + '-reasoning');
        const ea = document.getElementById('cfg-' + prefix + '-extraArgs');
        if (fw) fw.value = '';
        if (pv) pv.value = '';
        if (md) md.value = '';
        if (rs) rs.value = '';
        if (ea) ea.value = '';
      }
      const p = _presetCache.find(pp => pp.id === sel.value);
      if (p) {
        const fw = document.getElementById('cfg-' + prefix + '-framework');
        const pv = document.getElementById('cfg-' + prefix + '-provider');
        const md = document.getElementById('cfg-' + prefix + '-model');
        const rs = document.getElementById('cfg-' + prefix + '-reasoning');
        const ea = document.getElementById('cfg-' + prefix + '-extraArgs');
        if (fw) fw.value = p.framework || '';
        if (pv) pv.value = p.provider || '';
        if (md) md.value = p.model || '';
        if (rs) rs.value = p.reasoning || '';
        if (ea) ea.value = p.extraArgs || '';
      }
    }
  }
  window.onPresetChange = onPresetChange;

  async function createPreset() {
    const name = ((document.getElementById('preset-name') || {}).value || '').trim();
    if (!name) { setDetailStatus('Preset name is required.', 'error'); return; }
    const body = {
      name,
      framework: ((document.getElementById('preset-framework') || {}).value || '').trim() || null,
      provider: 'anthropic',
      model: ((document.getElementById('preset-model') || {}).value || '').trim() || null,
      reasoning: ((document.getElementById('preset-reasoning') || {}).value || '').trim() || null,
      extraArgs: ((document.getElementById('preset-extraArgs') || {}).value || '').trim() || null,
    };
    try {
      const r = await fetch('/api/framework-presets', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || 'create failed');
      setDetailStatus('Preset created: ' + (data.preset?.name || ''), 'ok');
      detailStatusTimer = setTimeout(() => setDetailStatus('', 'muted'), 2000);
      await refresh();
    } catch (e) { setDetailStatus('Preset create failed: ' + e.message, 'error'); }
  }

  async function deletePreset(id) {
    if (!confirm('Delete this preset?')) return;
    try {
      const r = await fetch('/api/framework-presets/' + encodeURIComponent(id), { method: 'DELETE' });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || 'delete failed');
      setDetailStatus('Preset deleted.', 'ok');
      detailStatusTimer = setTimeout(() => setDetailStatus('', 'muted'), 2000);
      await refresh();
    } catch (e) { setDetailStatus('Preset delete failed: ' + e.message, 'error'); }
  }

  window.createPreset = createPreset;
  window.deletePreset = deletePreset;

  function resolveRoleFromUI(prefix) {
    const presetSel = document.getElementById('cfg-' + prefix + '-preset');
    const presetId = presetSel ? presetSel.value : '';
    if (!presetId) return null;
    if (presetId !== '__custom__') {
      const p = _presetCache.find(pp => pp.id === presetId);
      if (p) return { framework: p.framework, provider: p.provider, model: p.model, reasoning: p.reasoning, extraArgs: p.extraArgs || null, apiBaseUrl: p.apiBaseUrl || null };
    }
    const framework = ((document.getElementById('cfg-' + prefix + '-framework') || {}).value || '').trim() || null;
    const provider = ((document.getElementById('cfg-' + prefix + '-provider') || {}).value || '').trim() || null;
    const model = ((document.getElementById('cfg-' + prefix + '-model') || {}).value || '').trim() || null;
    const reasoning = ((document.getElementById('cfg-' + prefix + '-reasoning') || {}).value || '').trim() || null;
    const extraArgs = sanitizeExtraArgs(((document.getElementById('cfg-' + prefix + '-extraArgs') || {}).value));
    if (extraArgs === '__REJECTED__') return '__REJECTED__';
    if (!framework && !provider && !model && !reasoning && !extraArgs) return null;
    if (framework && !CFG_VALID_FRAMEWORKS.includes(framework)) return '__INVALID_FW__';
    return { framework, provider, model, reasoning, extraArgs };
  }

  async function saveDetailConfiguration() {
    if (detailSaveInFlight) return;

    const primary = resolveRoleFromUI('primary');
    if (primary === '__REJECTED__') {
      setDetailStatus('extraArgs contains disallowed shell characters. Only CLI flags are allowed.', 'error');
      return;
    }
    if (primary === '__INVALID_FW__') { setDetailStatus('Invalid primary framework — must be claude or codex.', 'error'); return; }

    const runtimeProfile = primary ? { primary } : null;
    const role = ((document.getElementById('cfg-role') || {}).value || '').trim() || null;

    const saveEditVersion = beginDetailSave();
    setDetailStatus('Saving configuration...', 'warn');
    try {
      const body = {};
      if (role !== undefined) body.role = role;
      body.runtimeProfile = runtimeProfile;
      const res = await fetch('/api/agents/' + encodeURIComponent(agent), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.error) throw new Error(data?.error || 'configuration save failed');
      setDetailStatus('Configuration saved.', 'ok');
      detailStatusTimer = setTimeout(() => setDetailStatus('', 'muted'), 3000);
      const banner = document.getElementById('cfg-restart-banner');
      if (banner) banner.style.display = '';
      await refreshAfterDetailSave(saveEditVersion);
    } catch (e) {
      setDetailStatus('Configuration save failed: ' + e.message, 'error');
    } finally {
      detailSaveInFlight = false;
    }
  }

  window.saveDetailIdentity = saveDetailIdentity;
  window.saveDetailOwner = saveDetailOwner;
  window.importManagedProject = importManagedProject;
  window.removeManagedProject = removeManagedProject;
  window.migrateWorkspaceEntryFiles = migrateWorkspaceEntryFiles;
  window.saveDetailConfiguration = saveDetailConfiguration;

  let refreshTimer = null;
  let refreshInFlight = false;
  let refreshQueued = null;

  function normalizeRefreshOptions(options = false) {
    if (options && typeof options === 'object') {
      return {
        forceDetailRender: options.forceDetailRender === true,
        saveEditVersion: Number.isFinite(options.saveEditVersion) ? options.saveEditVersion : null,
      };
    }
    return { forceDetailRender: options === true, saveEditVersion: null };
  }

  function mergeRefreshOptions(previous, next) {
    if (!previous) return next;
    return {
      forceDetailRender: previous.forceDetailRender === true || next.forceDetailRender === true,
      saveEditVersion: next.saveEditVersion !== null ? next.saveEditVersion : previous.saveEditVersion,
    };
  }

  async function fetchOptionalJson(url, fallback) {
    try {
      const response = await fetch(url);
      const payload = await response.json().catch(() => fallback);
      return { response, payload };
    } catch {
      return { response: { ok: false }, payload: fallback };
    }
  }

  async function refresh(options = false) {
    const refreshOptions = normalizeRefreshOptions(options);
    const forceDetailRender = refreshOptions.forceDetailRender;
    const saveEditVersion = refreshOptions.saveEditVersion;
    if (refreshInFlight) {
      refreshQueued = mergeRefreshOptions(refreshQueued, refreshOptions);
      return false;
    }
    refreshInFlight = true;
    try {
      const [agentDetailResult, agentStatusResult, unreadResult, queueResult, presetsResult] = await Promise.all([
        fetchOptionalJson('/api/agents/detail/' + encodeURIComponent(agent), { error: 'agent detail unavailable' }),
        fetchOptionalJson('/api/agents/status', []),
        fetchOptionalJson('/api/agents/' + encodeURIComponent(agent) + '/unread-messages?limit=40', { unread_total: 0, messages: [] }),
        fetchOptionalJson('/api/queue', []),
        fetchOptionalJson('/api/framework-presets', []),
      ]);
      const agentDetailPayload = agentDetailResult.payload;
      const agentStatusPayload = agentStatusResult.payload;
      const unreadPayload = unreadResult.payload;
      const queuePayload = queueResult.payload;
      const presetsPayload = presetsResult.payload;
      _presetCache = normalizePresetPayload(presetsPayload);
      const statusRows = normalizeAgentStatusPayload(agentStatusPayload);
      const statusRow = statusRows.find((row) => row && row.name === agent) || null;
      const model = buildPageModel(
        agentDetailPayload,
        statusRow,
        unreadPayload,
        Array.isArray(queuePayload) ? queuePayload : []
      );
      const hasDirtyDetailChanges = hasUnsavedDetailChanges(agentDetailPayload);
      const shouldPreserveDirty = shouldPreserveDetailSettings({
        forceDetailRender,
        hasUnsavedChanges: hasDirtyDetailChanges,
        saveEditVersion,
        currentEditVersion: detailEditVersion,
      });
      latestAgentDetail = agentDetailPayload;
      latestUnreadPayload = unreadPayload;
      latestQueueItems = Array.isArray(queuePayload) ? queuePayload : [];

      renderHeader(agentDetailPayload, model);
      renderOverview(agentDetailPayload, model);
      renderInternals(agentDetailPayload);
      if (!shouldPreserveDirty) renderSettings(agentDetailPayload);
      else setDetailStatus('Unsaved changes in Agent Detail.', 'warn');
      syncStickyOffsets();
      if (activeTab === 'dm' && dmLoaded) loadDmHistory();
    } catch (e) {
      const healthEl = document.getElementById('health-summary');
      healthEl.textContent = 'Load failed: ' + e.message;
      healthEl.classList.add('health-error');
    } finally {
      refreshInFlight = false;
      if (refreshQueued) {
        const queuedOptions = refreshQueued;
        refreshQueued = null;
        refresh(queuedOptions);
      }
    }
    return true;
  }

  function scheduleAgentDetailRefresh(delayMs) {
    if (refreshTimer) clearTimeout(refreshTimer);
    const nextDelay = typeof delayMs === 'number'
      ? delayMs
      : (document.hidden ? AGENT_DETAIL_REFRESH_HIDDEN_MS : AGENT_DETAIL_REFRESH_VISIBLE_MS);
    refreshTimer = setTimeout(runAgentDetailRefreshLoop, nextDelay);
  }

  async function runAgentDetailRefreshLoop() {
    await refresh(false);
    scheduleAgentDetailRefresh();
  }

  function requestDangerAction(mode) {
    dangerMode = mode;
    const title = document.getElementById('confirm-title');
    const copy = document.getElementById('confirm-copy');
    const cta = document.getElementById('confirm-cta');
    if (mode === 'down') {
      title.textContent = 'Stop Agent';
      copy.textContent = 'This will stop the agent session and mark it offline. Continue?';
      cta.textContent = 'Stop Agent';
    } else {
      title.textContent = 'Remove Agent';
      copy.textContent = 'This permanently removes the agent entry. This cannot be undone.';
      cta.textContent = 'Remove Agent';
    }
    document.getElementById('confirm-modal').classList.remove('hidden');
  }

  function closeDangerModal() {
    dangerMode = null;
    document.getElementById('confirm-modal').classList.add('hidden');
  }

  async function confirmDangerAction() {
    if (!dangerMode) return;
    const cta = document.getElementById('confirm-cta');
    cta.disabled = true;
    try {
      if (dangerMode === 'down') {
        const res = await fetch('/api/agents/' + encodeURIComponent(agent) + '/down', { method: 'POST' });
        const payload = await res.json().catch(() => null);
        if (!res.ok || !payload?.ok) throw new Error((payload && (payload.detail || payload.error)) || 'agent down failed');
        setDetailStatus('Agent stopped. Returning to monitor…', 'ok');
      } else {
        const res = await fetch('/api/agents/' + encodeURIComponent(agent) + '?force=true', { method: 'DELETE' });
        const payload = await res.json().catch(() => null);
        if (!res.ok || !payload?.ok) throw new Error((payload && (payload.detail || payload.error)) || 'remove failed');
        setDetailStatus('Agent removed. Returning to monitor…', 'ok');
      }
      closeDangerModal();
      setTimeout(() => { window.location.href = '/'; }, 650);
    } catch (e) {
      setDetailStatus('Action failed: ' + e.message, 'error');
    } finally {
      cta.disabled = false;
    }
  }

  window.requestDangerAction = requestDangerAction;
  window.closeDangerModal = closeDangerModal;
  window.confirmDangerAction = confirmDangerAction;
  window.sendDm = sendDm;

  window.addEventListener('hashchange', () => {
    setActiveTab(hashToTab(window.location.hash), { updateHash: false });
  });
  window.addEventListener('resize', syncStickyOffsets);
  window.addEventListener('visibilitychange', () => {
    scheduleAgentDetailRefresh(document.hidden ? AGENT_DETAIL_REFRESH_HIDDEN_MS : 0);
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeDangerModal();
  });

  // ── SSE for real-time DM sync across tabs/devices ────
  connectDashboardStream((es) => {
    es.addEventListener('message', (e) => {
      try {
        const msg = JSON.parse(e.data);
        // Only refresh DM if the message involves this agent
        if (dmLoaded && (msg.to === agent || msg.from === agent) && !msg.group) {
          loadDmHistory();
        }
      } catch {}
    });
  });

  setActiveTab(hashToTab(window.location.hash), { updateHash: false });
  syncStickyOffsets();
  refresh().finally(() => scheduleAgentDetailRefresh());
})();
</script>
</body>
</html>`;
}
