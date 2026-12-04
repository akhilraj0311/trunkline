import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getWorkspace, resetWorkspace, publicState, audit, WORKER } from './src/store.js';
import { AGENTS, executeWrite, decideApproval } from './src/tools.js';
import { ttsEnabled, diagnose, hasGemini, planWithGemini, interpretConfirmation, managerBrief, speak, currentModel } from './src/orchestrator.js';
import { planDemo } from './src/demo.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// Simple per-IP limit so a public demo link cannot burn the API quota.
const hits = new Map();
const LIMIT = Number(process.env.RATE_LIMIT_PER_HOUR || 120);
function rateLimit(req, res, next) {
  const key = req.ip || 'anon';
  const now = Date.now();
  const h = (hits.get(key) || []).filter((t) => now - t < 3600000);
  if (h.length >= LIMIT) return res.status(429).json({ error: 'Demo limit reached for this hour. Please try again later.' });
  h.push(now); hits.set(key, h); next();
}

const ws = (req) => getWorkspace(req.get('x-workspace') || req.query.ws);
const useDemo = (req) => !hasGemini() || req.get('x-demo') === '1';

app.get('/api/health', (req, res) => res.json({ ok: true, gemini: hasGemini(), model: hasGemini() ? currentModel() : 'demo-rules' }));

app.get('/api/diag', rateLimit, async (req, res) => res.json(hasGemini() ? await diagnose(/^gemini-[\w.-]+$/.test(req.query.model || '') ? req.query.model : null, /^(MINIMAL|LOW|MEDIUM|HIGH)$/.test(req.query.thinking || '') ? req.query.thinking : null) : { ok: false, error: 'no key' }));

app.get('/api/state', (req, res) => res.json({ ...publicState(ws(req)), agents: AGENTS, mode: useDemo(req) ? 'demo' : 'gemini', model: useDemo(req) ? 'demo-rules' : currentModel() }));

app.post('/api/reset', (req, res) => { resetWorkspace(req.get('x-workspace')); res.json({ ok: true }); });

function checkMedia(m, max) {
  if (!m) return null;
  if (typeof m.data !== 'string' || m.data.length > max) throw Object.assign(new Error('Media too large'), { status: 413 });
  if (m.mimeType && !/^(audio|image)\/[\w.+-]+(;.*)?$/.test(m.mimeType)) throw Object.assign(new Error('Bad media type'), { status: 400 });
  return m;
}

async function plan(req, input) {
  const w = ws(req);
  let result;
  let fellBack = false;
  if (useDemo(req)) {
    result = planDemo(w, input);
  } else {
    try {
      result = await planWithGemini(w, input);
    } catch (err) {
      console.error('Gemini error, using demo planner:', err?.message || err);
      if (!input.text) throw Object.assign(new Error('Gemini is unavailable right now. Type your request instead, or try again in a minute.'), { status: 503 });
      result = planDemo(w, input);
      fellBack = true;
    }
  }
  const d = w.data;
  const transcript = result.transcript || input.text || '';
  d.conversation.push({ role: 'worker', text: transcript, english: result.transcript_english, language: result.language, at: new Date().toISOString(), hadPhoto: Boolean(input.image) });
  d.conversation.push({ role: 'trunkline', text: result.readback, english: result.readback_english, at: new Date().toISOString() });
  audit(d, { actor: 'Orchestrator (Gemini)', action: 'voice.request', detail: `${result.language || ''} | "${(result.transcript_english || transcript).slice(0, 160)}" -> ${result.actions.length} actions proposed` });
  d.pending = result.actions.length ? { ...result, transcript } : null;
  return { ...result, fellBack, pending: Boolean(d.pending) };
}

app.post('/api/plan', rateLimit, async (req, res) => {
  try {
    const input = { text: String(req.body.text || '').slice(0, 2000), audio: checkMedia(req.body.audio, 8_000_000), image: checkMedia(req.body.image, 6_000_000) };
    if (!input.text && !input.audio) return res.status(400).json({ error: 'Say or type something first.' });
    if (useDemo(req) && !input.text) return res.status(400).json({ error: 'Demo mode needs text. Your browser could not transcribe the audio; please type it.' });
    res.json(await plan(req, input));
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message || 'Something went wrong' });
  }
});

app.post('/api/confirm', rateLimit, async (req, res) => {
  try {
    const w = ws(req);
    const d = w.data;
    if (!d.pending) return res.status(400).json({ error: 'Nothing is waiting for confirmation.' });
    const audio = checkMedia(req.body.audio, 4_000_000);
    const text = String(req.body.text || '').slice(0, 500);
    const c = useDemo(req)
      ? (/^(yes|y|ok|okay|haan|avunu|go|confirm|sure)/i.test(text) ? { decision: 'yes', transcript: text } : /^(no|cancel|nahi|vaddu|stop)/i.test(text) ? { decision: 'no', transcript: text } : { decision: 'change', transcript: text, change: text })
      : await interpretConfirmation({ text, audio });
    d.conversation.push({ role: 'worker', text: c.transcript || text, at: new Date().toISOString() });

    if (c.decision === 'yes') {
      const ctx = { transcript: d.pending.transcript };
      const results = d.pending.actions.map((a) => ({ id: a.id, agent: a.agent, agentName: AGENTS[a.agent].name, ...executeWrite(d, a, ctx) }));
      audit(d, { actor: 'Orchestrator (Gemini)', action: 'plan.confirmed', detail: `${WORKER.name} said "${(c.transcript || 'yes').slice(0, 60)}"; ${results.length} actions executed` });
      d.pending = null;
      const say = `Done. ${results.map((r) => r.text).join('. ')}.`;
      d.conversation.push({ role: 'trunkline', text: say, at: new Date().toISOString() });
      return res.json({ decision: 'yes', results, say });
    }
    if (c.decision === 'no') {
      audit(d, { actor: 'Orchestrator (Gemini)', action: 'plan.cancelled', detail: `${WORKER.name} cancelled; nothing was changed` });
      d.pending = null;
      const say = 'Okay, cancelled. Nothing was changed.';
      d.conversation.push({ role: 'trunkline', text: say, at: new Date().toISOString() });
      return res.json({ decision: 'no', say });
    }
    if (c.decision === 'change') {
      const prev = d.pending;
      const out = await plan(req, { text: c.change || text, audio: c.change ? null : audio, amendment: prev });
      return res.json({ decision: 'change', ...out });
    }
    return res.json({ decision: 'unclear', say: 'Sorry, was that a yes or a no?' });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message || 'Something went wrong' });
  }
});

app.post('/api/approvals/:id', (req, res) => {
  const w = ws(req);
  const decision = req.body.decision === 'reject' ? 'reject' : 'approve';
  const a = decideApproval(w.data, req.params.id, decision, String(req.body.note || '').slice(0, 200));
  if (!a) return res.status(404).json({ error: 'Approval not found or already decided' });
  res.json(a);
});

app.post('/api/brief', rateLimit, async (req, res) => {
  const w = ws(req);
  const d = w.data;
  if (useDemo(req)) {
    const waiting = d.approvals.filter((a) => a.status === 'pending');
    const spend = d.purchaseRequests.filter((p) => p.type === 'purchase' && p.status !== 'rejected').reduce((s, p) => s + p.costInr, 0);
    const lines = [
      `- ${d.tickets.length} tickets logged by voice today, ${d.tickets.filter((t) => t.priority === 'critical' || t.priority === 'high').length} high priority.`,
      `- ${d.purchaseRequests.length} part requests; INR ${spend.toLocaleString('en-IN')} in new purchases.`,
      `- ${waiting.length} approval(s) waiting for you${waiting.length ? ': ' + waiting.map((a) => a.title).join('; ') : ''}.`,
      `- ${d.messages.length} customer update(s) sent on WhatsApp.`,
      `- ${d.schedule.filter((v) => v.status === 'booked').length} visits on the calendar.`,
    ];
    return res.json({ brief: lines.join('\n'), model: 'demo-rules' });
  }
  try { res.json({ brief: await managerBrief(w), model: currentModel() }); } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/tts', rateLimit, async (req, res) => {
  const text = String(req.body.text || '').slice(0, 600);
  if (!text || useDemo(req) || !ttsEnabled()) return res.status(204).end();
  try {
    const wav = await speak(text);
    res.set('Content-Type', 'audio/wav').send(wav);
  } catch (err) {
    console.error('TTS failed:', err?.message);
    res.status(204).end(); // browser falls back to its own voice
  }
});

const port = Number(process.env.PORT || 8080);
app.listen(port, () => console.log(`TrunkLine on http://localhost:${port} (${hasGemini() ? 'Gemini ' + currentModel() : 'demo mode: set GEMINI_API_KEY'})`));
