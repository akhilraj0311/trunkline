// The orchestrator: Gemini listens to the worker's voice note (and photo),
// calls read tools to ground itself, proposes write actions for the specialist
// agents, and writes a short read-back in the worker's own language.

import { GoogleGenAI } from '@google/genai';
import { COMPANY, WORKER, todayIST, weekdayOf, audit } from './store.js';
import { TOOL_BY_NAME, AGENTS, geminiToolDeclarations, runReadTool, validateWrite, describeAction } from './tools.js';

const PRIMARY_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const FALLBACK_MODELS = (process.env.GEMINI_FALLBACK_MODELS || 'gemini-3.6-flash,gemini-3.8-flash,gemini-3.1-flash-lite').split(',').map((s) => s.trim()).filter(Boolean);
// Gemini TTS is opt-in: set GEMINI_TTS_MODEL (comma-separated list) to use it. Otherwise the browser's voice reads the plan back.
export const ttsEnabled = () => Boolean(process.env.GEMINI_TTS_MODEL);
const TTS_MODELS = (process.env.GEMINI_TTS_MODEL || '').split(',').map((s) => s.trim()).filter(Boolean);
let workingTts = null;

let client = null;
export function hasGemini() { return Boolean(client || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY); }
/** Tests inject a fake client with the same models.generateContent shape. */
export function setClientForTests(c) { client = c; workingModel = null; }
function ai() {
  if (!client) client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY });
  return client;
}

let workingModel = null;
const CALL_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS || 45000);
const THINKING = process.env.GEMINI_THINKING || 'LOW';

function withTimeout(promise, ms, label) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timed out after ${ms / 1000}s`)), ms); }),
  ]);
}

async function generate(params) {
  const all = [PRIMARY_MODEL, ...FALLBACK_MODELS];
  const models = workingModel ? [workingModel, ...all.filter((m) => m !== workingModel)] : all;
  let lastErr;
  for (const model of models) {
    const config = { ...(params.config || {}), httpOptions: { timeout: CALL_TIMEOUT_MS } };
    if (/^gemini-(3|4)/.test(model) && THINKING !== 'DEFAULT') config.thinkingConfig = { thinkingLevel: THINKING };
    const started = Date.now();
    try {
      const res = await withTimeout(ai().models.generateContent({ model, contents: params.contents, config }), CALL_TIMEOUT_MS + 2000, model);
      console.log(`[gemini] ${model} ok in ${Date.now() - started} ms, calls=${res.functionCalls?.length || 0}`);
      workingModel = model;
      return { res, model };
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || err);
      console.error(`[gemini] ${model} failed in ${Date.now() - started} ms: ${msg.slice(0, 300)}`);
      // fall through to the next model when this one is unavailable or too slow
      if (!/not found|404|not supported|unsupported|permission|403|timed out|thinking|503|unavailable|high demand|overloaded|429|resource_exhausted|quota|500|internal/i.test(msg)) throw err;
    }
  }
  throw lastErr;
}

export async function diagnose(modelOverride, thinking) {
  const started = Date.now();
  try {
    if (modelOverride) {
      const config = { httpOptions: { timeout: CALL_TIMEOUT_MS } };
      if (thinking) config.thinkingConfig = { thinkingLevel: thinking };
      const res = await withTimeout(ai().models.generateContent({ model: modelOverride, contents: [{ role: 'user', parts: [{ text: 'Reply with the single word: ok' }] }], config }), CALL_TIMEOUT_MS, modelOverride);
      return { ok: true, model: modelOverride, ms: Date.now() - started, text: (res.text || '').slice(0, 40) };
    }
    const { res, model } = await generate({ contents: [{ role: 'user', parts: [{ text: 'Reply with the single word: ok' }] }] });
    return { ok: true, model, ms: Date.now() - started, text: (res.text || '').slice(0, 40) };
  } catch (err) {
    return { ok: false, ms: Date.now() - started, error: String(err?.message || err).slice(0, 300) };
  }
}

export function currentModel() { return workingModel || PRIMARY_MODEL; }

function systemPrompt(data) {
  const days = Array.from({ length: 8 }, (_, i) => `${todayIST(i)} = ${weekdayOf(todayIST(i))}`).join('; ');
  return `You are TrunkLine, the voice hotline that connects frontline field workers to their company's AI agents.
Company: ${COMPANY.name}. Caller: ${WORKER.name} (${WORKER.id}), ${WORKER.role}, home warehouse ${WORKER.homeWarehouse}.
Today is ${todayIST()} (${weekdayOf(todayIST())}), timezone Asia/Kolkata. Upcoming dates: ${days}.

You receive the worker's voice note (often code-mixed Telugu, Hindi, Tamil and English) and sometimes a photo of equipment, a meter or a part label.
Your specialist agents and their tools:
- Knowledge Agent: lookup_site, search_sop
- Ticketing Agent: create_service_ticket
- Inventory & Procurement Agent: check_stock, raise_purchase_request
- Scheduling Agent: get_free_slots, book_visit
- Customer Comms Agent: send_customer_message

How to work:
1. Understand exactly what the worker asked for. Use read tools to resolve sites, parts, stock, slots and policy. Never invent ids, SKUs or dates.
2. Propose every write action the request needs by calling the write tools. They are NOT executed yet: they wait for the worker's spoken confirmation.
   - Parts: prefer a transfer from a warehouse that has stock (source = warehouse id). Only buy from "supplier" if no warehouse has enough. Purchases above INR ${COMPANY.purchaseApprovalLimit} need manager approval; still propose them.
   - Visits: pick the free slot that matches what the worker said (e.g. "Thursday morning"). If a part must arrive first, do not book before it can arrive (transfers take same day, purchases 1-2 days).
   - Customer messages: write in the contact's preferred language in native script, short and polite, mention the fault, the revisit day and any safety advice from the SOP.
   - Tickets: write the issue in clear English even when the worker spoke another language.
   - If a photo is given, read it (model numbers, sizes, meter values) and use it in the ticket's photo_findings.
3. Only propose what the worker asked for or what the SOP clearly requires. If something essential is missing (e.g. which site), ask instead of guessing.
4. If the request is only a question (e.g. stock or schedule), answer it and propose no writes.

When done, reply with ONLY a JSON object (no markdown):
{"transcript": "<the worker's words, verbatim, in the original script>",
 "transcript_english": "<English translation>",
 "language": "<main language the worker spoke, e.g. Telugu, Hindi, English, Hinglish>",
 "readback": "<what you will do, in the worker's language, max 3 short sentences, numbers and ids spoken simply, ending by asking for a yes. If no writes, give the answer instead.>",
 "readback_english": "<English version of readback>",
 "needs_clarification": <true|false>}`;
}

function parseFinal(text) {
  if (!text) return {};
  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try { return JSON.parse(cleaned); } catch { /* fall through */ }
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch { /* ignore */ } }
  return { readback: cleaned, readback_english: cleaned };
}

export async function planWithGemini(ws, input) {
  const data = ws.data;
  const parts = [];
  if (input.amendment) {
    parts.push({ text: `Earlier request (${input.amendment.language || 'unknown language'}): "${input.amendment.transcript}".\nYou had proposed: ${input.amendment.actions.map((a) => a.summary).join(' | ')}.\nThe worker has now asked to change the plan. Re-plan from scratch with the change applied, and keep replying (readback) in the same language the worker used.` });
  }
  if (input.audio?.data) {
    parts.push({ text: input.amendment ? 'The worker\'s change, as a voice note:' : 'The worker\'s voice note:' });
    parts.push({ inlineData: { mimeType: input.audio.mimeType || 'audio/wav', data: input.audio.data } });
  }
  if (input.text) parts.push({ text: (input.amendment ? 'The worker\'s change: ' : 'The worker said (typed or transcribed): ') + input.text });
  if (input.image?.data) {
    parts.push({ text: 'Photo attached by the worker:' });
    parts.push({ inlineData: { mimeType: input.image.mimeType || 'image/jpeg', data: input.image.data } });
  }

  const contents = [{ role: 'user', parts }];
  const trace = [];
  const actions = [];
  const config = {
    systemInstruction: systemPrompt(data),
    tools: [{ functionDeclarations: geminiToolDeclarations() }],
  };

  let final = null;
  let model = null;
  const deadline = Date.now() + Number(process.env.PLAN_DEADLINE_MS || 100000);
  for (let turn = 0; turn < 10 && Date.now() < deadline; turn++) {
    const out = await generate({ contents, config });
    model = out.model;
    const res = out.res;
    const calls = res.functionCalls || [];
    const modelContent = res.candidates?.[0]?.content;
    if (!calls.length) { final = parseFinal(res.text); break; }
    // keep the model's own turn (including thought signatures) in the history
    contents.push(modelContent || { role: 'model', parts: calls.map((c) => ({ functionCall: c })) });
    const responses = [];
    for (const call of calls) {
      const def = TOOL_BY_NAME[call.name];
      const args = call.args || {};
      let response;
      if (!def) {
        response = { error: `No tool named ${call.name}` };
      } else if (def.kind === 'read') {
        response = runReadTool(data, call.name, args);
        trace.push({ agent: def.agent, agentName: AGENTS[def.agent].name, tool: call.name, args, kind: 'read', result: summarizeRead(call.name, response) });
      } else {
        const err = validateWrite(data, call.name, args);
        if (err) {
          response = { error: err };
          trace.push({ agent: def.agent, agentName: AGENTS[def.agent].name, tool: call.name, args, kind: 'rejected', result: err });
        } else {
          const id = `A${actions.length + 1}`;
          const summary = describeAction(data, call.name, args);
          actions.push({ id, agent: def.agent, tool: call.name, args, summary });
          response = { status: 'proposed', action_id: id, note: 'Will run only after the worker confirms. Do not call it again.' };
          trace.push({ agent: def.agent, agentName: AGENTS[def.agent].name, tool: call.name, args, kind: 'proposed', result: summary });
        }
      }
      responses.push({ functionResponse: { name: call.name, id: call.id, response } });
    }
    contents.push({ role: 'user', parts: responses });
  }
  if (!final) final = { readback: 'Sorry, I could not finish planning that. Please try again.', readback_english: 'Sorry, I could not finish planning that. Please try again.' };
  return { ...final, actions, trace, model };
}

export function summarizeRead(name, r) {
  switch (name) {
    case 'lookup_site': return r.found ? `${r.id} ${r.customer}, contact ${r.contact} (${r.language})` : 'site not found';
    case 'check_stock': return r.matches.length ? r.matches.map((m) => `${m.sku}: ${Object.entries(m.stock).map(([w, q]) => `${w} ${q}`).join(', ')} @ INR ${m.unit_price_inr}`).join(' | ') : 'no matching part';
    case 'get_free_slots': return r.slots.slice(0, 4).map((d) => `${d.weekday.slice(0, 3)} ${d.free.length} free`).join(', ');
    case 'search_sop': return r.results.map((s) => s.id).join(', ');
    default: return 'ok';
  }
}

// Did the worker say yes, no, or ask for a change?
const YES = /^(yes|yeah|yep|ok|okay|sure|go ahead|do it|confirm|haan|haa|ha ji|haanji|theek hai|thik hai|kar do|karo|avunu|sare|cheyyi|chey|aamaa|aama|seri|sari|పంపు|అవును|సరే|हाँ|हां|ठीक है|ஆமா|சரி)\b/i;
const NO = /^(no|nope|cancel|stop|don't|dont|nahi|nahin|mat karo|vaddu|ledu|venaam|వద్దు|नहीं|வேண்டாம்)\b/i;

export async function interpretConfirmation({ text, audio }) {
  const t = String(text || '').trim();
  if (t && !audio?.data) {
    if (YES.test(t) && t.split(/\s+/).length <= 4) return { decision: 'yes', transcript: t };
    if (NO.test(t) && t.split(/\s+/).length <= 4) return { decision: 'no', transcript: t };
    if (!hasGemini()) return { decision: YES.test(t) ? 'yes' : NO.test(t) ? 'no' : 'change', transcript: t, change: t };
  }
  if (!hasGemini()) return { decision: 'unclear', transcript: t };
  const parts = [{ text: 'A field worker was read a plan and asked to confirm. Classify their reply. It may be in Telugu, Hindi, Tamil, English or mixed. Reply ONLY with JSON: {"decision":"yes"|"no"|"change","transcript":"<verbatim>","change":"<if change: what to change, in English>"}' }];
  if (audio?.data) parts.push({ inlineData: { mimeType: audio.mimeType || 'audio/wav', data: audio.data } });
  if (t) parts.push({ text: `Reply: ${t}` });
  const { res } = await generate({ contents: [{ role: 'user', parts }] });
  const j = parseFinal(res.text);
  return { decision: j.decision || 'unclear', transcript: j.transcript || t, change: j.change || '' };
}

export async function managerBrief(ws) {
  const d = ws.data;
  const facts = {
    tickets: d.tickets, purchaseRequests: d.purchaseRequests, approvals: d.approvals,
    visits: d.schedule, customerMessages: d.messages.map((m) => ({ to: m.to, english: m.textEnglish })), audit: d.audit.slice(0, 40),
  };
  const prompt = `You are TrunkLine's Reporting Agent. Write a crisp end-of-day brief for the Operations Manager of ${COMPANY.name}, today ${todayIST()}, using only these facts (JSON). Use 4-7 short bullet lines starting with "- ": what happened, money committed, approvals waiting, tomorrow's visits, risks. No headings, no bold.\n${JSON.stringify(facts)}`;
  const { res } = await generate({ contents: [{ role: 'user', parts: [{ text: prompt }] }] });
  return res.text;
}

export async function speak(text) {
  // Gemini TTS -> 24 kHz 16-bit mono PCM, wrapped as WAV for the browser
  const models = workingTts ? [workingTts, ...TTS_MODELS.filter((m) => m !== workingTts)] : TTS_MODELS;
  let lastErr;
  for (const model of models) {
    const started = Date.now();
    try {
      const res = await withTimeout(ai().models.generateContent({
        model,
        contents: [{ role: 'user', parts: [{ text: `Read this warmly and clearly, like a helpful colleague on a phone call: ${text}` }] }],
        // Voice selection via speechConfig is rejected by the current API, so use the model's default voice.
        config: { responseModalities: ['AUDIO'] },
      }), 30000, model);
      const part = res.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
      if (!part) throw new Error('no audio returned');
      console.log(`[tts] ${model} ok in ${Date.now() - started} ms`);
      workingTts = model;
      const mime = part.inlineData.mimeType || '';
      const pcm = Buffer.from(part.inlineData.data, 'base64');
      if (/wav/i.test(mime)) return pcm;
      const rate = Number(mime.match(/rate=(\d+)/)?.[1] || 24000);
      return pcmToWav(pcm, rate);
    } catch (err) {
      lastErr = err;
      console.error(`[tts] ${model} failed in ${Date.now() - started} ms: ${String(err?.message || err).slice(0, 200)}`);
    }
  }
  throw lastErr;
}

function pcmToWav(pcm, sampleRate, channels = 1, bits = 16) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22); header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * bits / 8, 28); header.writeUInt16LE(channels * bits / 8, 32);
  header.writeUInt16LE(bits, 34); header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export { audit };
