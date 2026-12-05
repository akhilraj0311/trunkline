// TrunkLine front end: push-to-talk recorder, chat, agent trace and manager console.

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const WS_KEY = 'trunkline-ws';
const workspace = localStorage.getItem(WS_KEY) || (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2));
localStorage.setItem(WS_KEY, workspace);

let state = null;
let mode = 'gemini';
let busy = false;
let photo = null; // { data, mimeType, url }
let activeTab = 'approvals';

const SAMPLES = [
  { label: 'Telugu + English: pump leak', text: 'Site 14 lo pump leak avthundi, seal maarchali. Ticket raise chey, part order chey, Thursday morning malli vastha ani client ki cheppu.' },
  { label: 'Hindi: VFD failed', text: 'Site 31 pe VFD drive kharab ho gaya hai, fan bank band hai. Naya drive order karo, ticket banao aur Sharma ji ko batao ki Monday ko aaunga.' },
  { label: 'English: AC not cooling', text: 'At Site 22 the AC in ward 3 is not cooling, capacitor is gone. Log it, get me one capacitor and tell Dr Meera I will be back tomorrow evening.' },
  { label: 'Question: stock check', text: 'How many 40 mm pump seal kits do we have, and where?' },
];

async function api(path, body) {
  const headers = { 'x-workspace': workspace };
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined });
  if (res.status === 204) return null;
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

function toast(text) {
  const t = document.createElement('div');
  t.className = 'toast'; t.textContent = text;
  document.body.appendChild(t); setTimeout(() => t.remove(), 3500);
}

// ---------------- chat ----------------
function addMsg(role, text, extra = {}) {
  const el = document.createElement('div');
  el.className = `msg ${role}`;
  el.innerHTML = esc(text);
  if (extra.english && extra.english !== text) el.innerHTML += `<span class="en">${esc(extra.english)}</span>`;
  if (extra.image) el.innerHTML += `<img src="${extra.image}" alt="attached photo" />`;
  if (role === 'bot' && text) {
    const b = document.createElement('button'); b.className = 'play'; b.title = 'Play'; b.textContent = '🔊';
    b.onclick = () => say(text); el.appendChild(b);
  }
  $('#chat').appendChild(el);
  $('#chat').scrollTop = $('#chat').scrollHeight;
  return el;
}
function typing() {
  const el = addMsg('bot', '');
  el.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
  return el;
}

// ---------------- voice out ----------------
let currentAudio = null;
async function say(text) {
  if (!text) return;
  try {
    currentAudio?.pause();
    const res = await fetch('/api/tts', { method: 'POST', headers: { 'content-type': 'application/json', 'x-workspace': workspace }, body: JSON.stringify({ text }) });
    if (res.status === 200) {
      const blob = await res.blob();
      currentAudio = new Audio(URL.createObjectURL(blob));
      await currentAudio.play();
      return;
    }
  } catch { /* fall back */ }
  if ('speechSynthesis' in window) {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    if (/[ఀ-౿]/.test(text)) u.lang = 'te-IN';
    else if (/[ऀ-ॿ]/.test(text)) u.lang = 'hi-IN';
    else if (/[஀-௿]/.test(text)) u.lang = 'ta-IN';
    else u.lang = 'en-IN';
    speechSynthesis.speak(u);
  }
}

// ---------------- voice in (16 kHz WAV) ----------------
class Recorder {
  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    this.source = this.ctx.createMediaStreamSource(this.stream);
    this.proc = this.ctx.createScriptProcessor(4096, 1, 1);
    this.chunks = [];
    this.proc.onaudioprocess = (e) => this.chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    this.source.connect(this.proc); this.proc.connect(this.ctx.destination);
    this.started = Date.now();
  }
  async stop() {
    this.proc.disconnect(); this.source.disconnect();
    this.stream.getTracks().forEach((t) => t.stop());
    const rate = this.ctx.sampleRate; await this.ctx.close();
    const len = this.chunks.reduce((s, c) => s + c.length, 0);
    const all = new Float32Array(len); let o = 0;
    for (const c of this.chunks) { all.set(c, o); o += c.length; }
    const target = 16000; const ratio = rate / target; const outLen = Math.floor(len / ratio);
    const pcm = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio), end = Math.min(len, Math.floor((i + 1) * ratio));
      let sum = 0; for (let j = start; j < end; j++) sum += all[j];
      const v = Math.max(-1, Math.min(1, sum / Math.max(1, end - start)));
      pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    return { wav: wavBase64(pcm, target), seconds: (Date.now() - this.started) / 1000 };
  }
}
function wavBase64(pcm, rate) {
  const buf = new ArrayBuffer(44 + pcm.length * 2); const v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, pcm.length * 2, true);
  new Int16Array(buf, 44).set(pcm);
  let bin = ''; const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// Browser speech recognition is only used in demo mode (no Gemini key).
function browserSTT() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return null;
  const r = new SR(); r.lang = 'en-IN'; r.interimResults = false; r.continuous = true;
  r.text = ''; r.onresult = (e) => { for (const res of e.results) if (res.isFinal) r.text += res[0].transcript + ' '; };
  return r;
}

let rec = null, stt = null, recording = false;
async function startRec() {
  if (busy || recording) return;
  try {
    currentAudio?.pause(); window.speechSynthesis?.cancel();
    rec = new Recorder(); await rec.start(); recording = true;
    if (mode === 'demo') { stt = browserSTT(); try { stt?.start(); } catch { stt = null; } }
    $('#micBtn').classList.add('rec'); $('#micLabel').textContent = 'Listening… release to send';
  } catch (e) {
    toast('Microphone blocked. Allow mic access, or type instead.');
  }
}
async function stopRec() {
  if (!recording) return;
  recording = false;
  $('#micBtn').classList.remove('rec'); $('#micLabel').textContent = 'Hold to talk';
  const { wav, seconds } = await rec.stop();
  let text = '';
  if (stt) { stt.stop(); await new Promise((r) => setTimeout(r, 600)); text = stt.text.trim(); stt = null; }
  if (seconds < 0.6) { toast('Hold the button while you speak.'); return; }
  const audio = { data: wav, mimeType: 'audio/wav' };
  if (state?.pending) await confirm({ audio, text });
  else await send({ audio, text });
}

// ---------------- flows ----------------
function setBusy(b) { busy = b; $('#micBtn').disabled = b; $('#sendBtn').disabled = b; }

async function send({ text = '', audio = null }) {
  if (busy) return;
  if (!text && !audio) return;
  if (mode === 'demo' && !text) { toast('Demo mode: your browser could not transcribe that. Please type it.'); return; }
  setBusy(true);
  addMsg('me', text || '🎤 Voice note', { image: photo?.url });
  const t = typing();
  showThinking();
  try {
    const body = { text, audio, image: photo ? { data: photo.data, mimeType: photo.mimeType } : null };
    clearPhoto();
    const r = await api('/api/plan', body);
    t.remove();
    afterPlan(r, Boolean(audio));
  } catch (e) {
    t.remove(); addMsg('sys', '⚠ ' + e.message); renderTrace([]);
  } finally { setBusy(false); await refresh(); }
}

function afterPlan(r, fromVoice) {
  if (fromVoice && r.transcript) {
    const last = [...document.querySelectorAll('.msg.me')].pop();
    if (last) { last.innerHTML = '🎤 ' + esc(r.transcript) + (r.transcript_english && r.transcript_english !== r.transcript ? `<span class="en">${esc(r.transcript_english)}</span>` : ''); }
  }
  if (r.fellBack) addMsg('sys', 'Gemini was busy, so the demo planner handled this one.');
  addMsg('bot', r.readback, { english: r.readback_english });
  renderTrace(r.trace || []);
  say(r.readback);
}

async function confirm({ text = '', audio = null }) {
  if (busy) return;
  setBusy(true);
  addMsg('me', text || '🎤 Voice reply');
  const t = typing();
  try {
    const r = await api('/api/confirm', { text, audio });
    t.remove();
    if (r.decision === 'change') { afterPlan(r, false); }
    else {
      addMsg('bot', r.say);
      say(r.say);
      if (r.results) appendResults(r.results);
    }
  } catch (e) { t.remove(); addMsg('sys', '⚠ ' + e.message); }
  finally { setBusy(false); await refresh(); }
}

// ---------------- agent trace ----------------
function showThinking() {
  $('#trace').innerHTML = `<div class="step" style="--c:#0f766e"><div class="who">Orchestrator (Gemini)</div><div class="res">Listening to the voice note and planning… <span class="typing"><i></i><i></i><i></i></span></div></div>`;
}
function stepHtml(s, kind = s.kind) {
  const color = state?.agents?.[s.agent]?.color || '#64748b';
  const labels = { read: 'checked', proposed: 'proposed', rejected: 'rejected', done: 'done' };
  return `<div class="step ${kind}" style="--c:${color}"><span class="kind">${labels[kind] || kind}</span><div class="who">${esc(s.agentName)}${s.tool ? `<span class="tool">${esc(s.tool)}</span>` : ''}</div><div class="res">${esc(s.result || s.text || '')}</div></div>`;
}
function renderTrace(trace) {
  if (!trace.length) { $('#trace').innerHTML = '<div class="empty">No agent steps for this request.</div>'; return; }
  const model = state?.model || '';
  $('#trace').innerHTML = `<div class="step" style="--c:#0f766e"><span class="kind">plan</span><div class="who">Orchestrator (${esc(model)})</div><div class="res">Understood the request and delegated ${trace.length} steps to the agents.</div></div>` + trace.map((s) => stepHtml(s)).join('');
}
function appendResults(results) {
  $('#trace').insertAdjacentHTML('beforeend', `<div class="step done" style="--c:#15803d"><span class="kind">confirmed</span><div class="who">Worker said yes</div><div class="res">Executing ${results.length} actions…</div></div>` + results.map((r) => stepHtml({ ...r, result: r.text }, 'done')).join(''));
  $('#trace').scrollTop = $('#trace').scrollHeight;
}

// ---------------- manager console ----------------
const fmtINR = (n) => 'INR ' + Number(n).toLocaleString('en-IN');
const time = (iso) => new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
const pillCls = (s) => String(s).split(' ')[0];

function renderConsole() {
  if (!state) return;
  const pend = state.approvals.filter((a) => a.status === 'pending').length;
  const setCount = (id, n, hot) => { const el = $(id); el.textContent = n || ''; el.classList.toggle('hot', Boolean(hot && n)); };
  setCount('#c-approvals', pend, true);
  setCount('#c-tickets', state.tickets.length);
  setCount('#c-parts', state.purchaseRequests.length);
  setCount('#c-messages', state.messages.length);
  const siteName = (id) => state.sites.find((s) => s.id === id)?.name || id;
  let html = '';
  switch (activeTab) {
    case 'approvals': {
      const order = { pending: 0 };
      const list = [...state.approvals].sort((a, b) => (order[a.status] ?? 1) - (order[b.status] ?? 1));
      const waiting = list.filter((a) => a.status === 'pending');
      const head = waiting.length
        ? `<div class="appr-summary hot">${waiting.length} waiting for you · ${fmtINR(waiting.reduce((n, a) => n + a.amountInr, 0))}</div>`
        : (list.length ? '<div class="appr-summary">All caught up. Nothing waiting.</div>' : '');
      html = list.length ? head + list.map((a) => approvalCard(a, siteName)).join('')
        : '<div class="empty">No approvals yet. Purchases above ' + fmtINR(state.company.purchaseApprovalLimit) + ' land here.<br>Try the Hindi VFD sample.</div>';
      break;
    }
    case 'tickets':
      html = state.tickets.length ? state.tickets.map((t) => `
        <div class="row"><div class="t">${esc(t.id)} · ${esc(t.site)} <span class="pill ${pillCls(t.priority)}">${esc(t.priority)}</span></div>
        <div class="d"><b>${esc(t.equipment)}</b> ${esc(t.issue)}${t.photoFindings ? `<br>📷 ${esc(t.photoFindings)}` : ''}<br>🎤 “${esc(t.voiceTranscript)}” · ${time(t.createdAt)}</div></div>`).join('')
        : '<div class="empty">No tickets yet. They appear here as soon as a worker says yes.</div>';
      break;
    case 'parts':
      html = (state.purchaseRequests.length ? state.purchaseRequests.map((p) => `
        <div class="row"><div class="t">${esc(p.id)} · ${p.quantity} × ${esc(p.part)} <span class="pill ${pillCls(p.status)}">${esc(p.status)}</span></div>
        <div class="d">${p.type === 'transfer' ? 'Transfer' : 'Purchase'} from ${esc(p.source)} to ${esc(p.to)} · ${fmtINR(p.costInr)}${p.ticketId ? ' · for ' + esc(p.ticketId) : ''}</div></div>`).join('') : '<div class="empty">No part requests yet.</div>')
        + `<h3 style="font-size:13px;margin:14px 0 6px">Stock</h3><table><tr><th>SKU</th><th>Part</th><th>WH-HYD</th><th>WH-SEC</th><th>Price</th></tr>${state.inventory.map((p) => `<tr><td>${p.sku}</td><td>${esc(p.name)}</td><td>${p.stock['WH-HYD']}</td><td>${p.stock['WH-SEC']}</td><td>${fmtINR(p.price)}</td></tr>`).join('')}</table>`;
      break;
    case 'schedule':
      html = `<table><tr><th>Date</th><th>Slot</th><th>Site</th><th>Purpose</th></tr>${state.schedule.map((v) => `<tr><td>${new Date(v.date + 'T12:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}</td><td>${esc(v.slot)}</td><td>${esc(siteName(v.siteId))}</td><td>${esc(v.purpose)}${v.ticketId ? ' · ' + esc(v.ticketId) : ''}</td></tr>`).join('')}</table>`;
      break;
    case 'messages':
      html = state.messages.length ? state.messages.map((m) => `
        <div class="row"><div class="t">To ${esc(m.to)} <span class="pill delivered">${esc(m.channel)} · ${esc(m.language)}</span></div>
        <div class="wa">${esc(m.text)}</div><div class="d">${esc(m.textEnglish)} · ${time(m.at)} · ${esc(m.status)}</div></div>`).join('')
        : '<div class="empty">No customer updates yet.</div>';
      break;
    case 'audit':
      html = state.audit.length ? `<table><tr><th>Time</th><th>Who</th><th>Action</th><th>Detail</th></tr>${state.audit.map((a) => `<tr><td>${time(a.at)}</td><td>${esc(a.actor)}</td><td>${esc(a.action)}${a.ref ? '<br><span class="muted">' + esc(a.ref) + '</span>' : ''}</td><td>${esc(a.detail)}</td></tr>`).join('')}</table>`
        : '<div class="empty">Every agent action is recorded here.</div>';
      break;
  }
  $('#tabBody').innerHTML = html;
}

function approvalCard(a, siteName) {
  const pr = state.purchaseRequests.find((p) => p.id === a.prId) || {};
  const pending = a.status === 'pending';
  const facts = [
    ['Requested by', `${esc(a.requestedBy)} (by voice)`],
    pr.siteId ? ['Site', esc(siteName(pr.siteId))] : null,
    pr.ticketId ? ['Ticket', esc(pr.ticketId)] : null,
    pr.source ? ['Supplier', esc(pr.source)] : null,
    ['Why', esc(a.reason)],
    ['Policy', esc(a.policy)],
  ].filter(Boolean).map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
  const decided = a.status === 'approved'
    ? `<div class="appr-result ok">✓ Approved at ${time(a.decidedAt)}. ${esc(a.prId)} is ordered.${a.note ? `<br><span>Note: ${esc(a.note)}</span>` : ''}</div>`
    : `<div class="appr-result no">✕ Rejected at ${time(a.decidedAt)}. Nothing was ordered.${a.note ? `<br><span>Note: ${esc(a.note)}</span>` : ''}</div>`;
  return `
    <div class="appr ${esc(a.status)}" id="appr-${esc(a.id)}">
      <div class="appr-top"><span class="pill ${pillCls(a.status)}">${pending ? 'Needs your approval' : esc(a.status)}</span><span class="muted small">${esc(a.id)} · ${time(a.createdAt)}</span></div>
      <div class="appr-title">${esc(a.title)}</div>
      <div class="appr-amount">${fmtINR(a.amountInr)}</div>
      <dl class="appr-facts">${facts}</dl>
      ${pending ? `
        <input class="appr-note" data-note="${esc(a.id)}" maxlength="200" placeholder="Note for the technician (optional)" />
        <div class="appr-actions">
          <button class="appr-btn approve" data-approve="${esc(a.id)}">✓ Approve and order</button>
          <button class="appr-btn reject" data-reject="${esc(a.id)}">✕ Reject</button>
        </div>` : decided}
    </div>`;
}

function renderPending() {
  const p = state?.pending;
  $('#pendingCard').classList.toggle('hidden', !p);
  if (!p) return;
  $('#pendingList').innerHTML = p.actions.map((a) => {
    const ag = state.agents[a.agent];
    return `<li><span class="agent-tag" style="background:${ag.color}">${esc(ag.name.replace(' Agent', ''))}</span>${esc(a.summary)}</li>`;
  }).join('');
}

async function refresh() {
  state = await api('/api/state');
  mode = state.mode;
  const badge = $('#mode');
  badge.textContent = mode === 'demo' ? 'Demo mode (no Gemini key)' : `Live: ${state.model}`;
  badge.classList.toggle('demo', mode === 'demo');
  renderPending(); renderConsole();
}

// ---------------- photo ----------------
function clearPhoto() { photo = null; $('#photoPreview').classList.add('hidden'); $('#photo').value = ''; }
$('#photo').addEventListener('change', async (e) => {
  const f = e.target.files?.[0]; if (!f) return;
  const img = await createImageBitmap(f);
  const scale = Math.min(1, 1280 / Math.max(img.width, img.height));
  const c = document.createElement('canvas'); c.width = img.width * scale; c.height = img.height * scale;
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  const url = c.toDataURL('image/jpeg', 0.85);
  photo = { url, data: url.split(',')[1], mimeType: 'image/jpeg' };
  $('#photoPreview').innerHTML = `<img src="${url}" alt="" /> Photo attached <button title="remove">✕</button>`;
  $('#photoPreview').classList.remove('hidden');
  $('#photoPreview button').onclick = clearPhoto;
});

// ---------------- wiring ----------------
const mic = $('#micBtn');
mic.addEventListener('pointerdown', (e) => { e.preventDefault(); startRec(); });
['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => mic.addEventListener(ev, () => stopRec()));
document.addEventListener('keydown', (e) => { if (e.code === 'Space' && e.target === document.body && !e.repeat) { e.preventDefault(); startRec(); } });
document.addEventListener('keyup', (e) => { if (e.code === 'Space' && e.target === document.body) { e.preventDefault(); stopRec(); } });

function submitText() {
  const text = $('#textInput').value.trim(); if (!text) return;
  $('#textInput').value = '';
  if (state?.pending) confirm({ text }); else send({ text });
}
$('#sendBtn').onclick = submitText;
$('#textInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') submitText(); });
$('#yesBtn').onclick = () => confirm({ text: 'Yes' });
$('#noBtn').onclick = () => confirm({ text: 'No' });

$('#samples').innerHTML = SAMPLES.map((s, i) => `<button data-i="${i}" title="${esc(s.text)}">${esc(s.label)}</button>`).join('');
$('#samples').onclick = (e) => {
  const b = e.target.closest('button'); if (!b || busy) return;
  if (state?.pending) { toast('Answer the plan first: yes, cancel, or a change.'); return; }
  send({ text: SAMPLES[b.dataset.i].text });
};

$('#tabs').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  activeTab = b.dataset.tab;
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
  renderConsole();
};
$('#tabBody').onclick = async (e) => {
  const btn = e.target.closest('[data-approve],[data-reject]'); if (!btn) return;
  const id = btn.dataset.approve || btn.dataset.reject;
  const approve = Boolean(btn.dataset.approve);
  const card = btn.closest('.appr');
  const note = card?.querySelector('.appr-note')?.value.trim() || '';
  card?.querySelectorAll('button, input').forEach((x) => { x.disabled = true; });
  btn.classList.add('working'); btn.textContent = approve ? 'Approving…' : 'Rejecting…';
  try {
    const a = state.approvals.find((x) => x.id === id);
    await api(`/api/approvals/${id}`, { decision: approve ? 'approve' : 'reject', note });
    toast(approve ? `Approved. ${a?.prId || 'The order'} is placed.` : 'Rejected. Nothing was ordered.');
    if (a) addMsg('bot', approve
      ? `✅ Your manager approved "${a.title}" (${fmtINR(a.amountInr)}). The order is placed.${note ? ' Note: ' + note : ''}`
      : `❌ Your manager rejected "${a.title}".${note ? ' Note: ' + note : ''}`);
  } catch (err) { toast(err.message); }
  await refresh();
  const done = document.getElementById(`appr-${id}`);
  if (done) { done.classList.add('flash'); done.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
};
$('#briefBtn').onclick = async () => {
  const b = $('#brief'); b.classList.remove('hidden'); b.textContent = 'Reporting Agent is writing the brief…';
  try { const r = await api('/api/brief', {}); b.textContent = r.brief; } catch (e) { b.textContent = '⚠ ' + e.message; }
};
$('#resetBtn').onclick = async () => {
  if (busy) return;
  await api('/api/reset', {});
  $('#chat').innerHTML = '<div class="msg bot">Demo reset. Hold the mic and tell me about the job.</div>';
  $('#trace').innerHTML = '<div class="empty">Waiting for a voice request…</div>';
  $('#brief').classList.add('hidden');
  refresh();
};
$('#howBtn').onclick = () => $('#how').showModal();

refresh().catch((e) => toast(e.message));
