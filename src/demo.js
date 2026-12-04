// Demo mode: used when no Gemini API key is configured (or the API is down),
// so the public link always shows the full flow. It is a simple rule-based
// planner over the same agents and tools; the real app uses Gemini.

import { todayIST, weekdayOf } from './store.js';
import { summarizeRead } from './orchestrator.js';
import { AGENTS, runReadTool, describeAction, validateWrite } from './tools.js';

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DAY_WORDS = {
  monday: ['monday', 'somvar', 'somavaram'], tuesday: ['tuesday', 'mangalvar', 'mangalavaram'],
  wednesday: ['wednesday', 'budhvar', 'budhavaram'], thursday: ['thursday', 'guruvar', 'guruvaram', 'brihaspativar'],
  friday: ['friday', 'shukravar', 'sukravaram'], saturday: ['saturday', 'shanivar', 'shanivaram'],
};

function pickDate(text) {
  const t = text.toLowerCase();
  if (/tomorrow|kal\b|repu/.test(t)) return todayIST(1);
  for (const [day, words] of Object.entries(DAY_WORDS)) {
    if (words.some((w) => t.includes(w))) {
      for (let i = 1; i <= 7; i++) if (weekdayOf(todayIST(i)).toLowerCase() === day) return todayIST(i);
    }
  }
  return todayIST(2);
}

const PART_HINTS = [
  { re: /seal|leak|leaking|tapakna|kaaruthundi/i, part: 'mechanical seal pump', equipment: 'Centrifugal pump P-2', issue: 'Pump leaking at the mechanical seal' },
  { re: /capacitor|not cooling|cooling nahi|cool avvatledu/i, part: 'capacitor', equipment: 'Split AC unit', issue: 'AC not cooling, run capacitor suspected' },
  { re: /gas|r32|refrigerant/i, part: 'refrigerant r32', equipment: 'Split AC unit', issue: 'Low refrigerant, gas top-up needed' },
  { re: /vfd|drive/i, part: 'vfd drive', equipment: 'VFD panel VFD-1', issue: 'VFD drive failed, fan bank not starting' },
  { re: /fan motor|condenser fan/i, part: 'condenser fan motor', equipment: 'Condenser fan bank', issue: 'Condenser fan motor burnt' },
  { re: /membrane|ro\b/i, part: 'membrane ro', equipment: 'RO plant RO-2', issue: 'RO output low, membrane choked' },
  { re: /bearing|noise|sound/i, part: 'bearing', equipment: 'Pump / motor', issue: 'Bearing noise' },
];

export function planDemo(ws, input) {
  const data = ws.data;
  const text = String(input.text || '').trim();
  const trace = [];
  const actions = [];
  const read = (agent, tool, args) => {
    const r = runReadTool(data, tool, args);
    trace.push({ agent, agentName: AGENTS[agent].name, tool, args, kind: 'read', result: summarizeRead(tool, r) });
    return r;
  };
  const propose = (agent, tool, args) => {
    const err = validateWrite(data, tool, args);
    if (err) { trace.push({ agent, agentName: AGENTS[agent].name, tool, args, kind: 'rejected', result: err }); return; }
    const summary = describeAction(data, tool, args);
    actions.push({ id: `A${actions.length + 1}`, agent, tool, args, summary });
    trace.push({ agent, agentName: AGENTS[agent].name, tool, args, kind: 'proposed', result: summary });
  };

  if (!text) {
    return { transcript: '', readback: 'Demo mode understands typed or browser-transcribed text. Type your request or tap a sample.', readback_english: 'Demo mode understands typed or browser-transcribed text. Type your request or tap a sample.', actions, trace, needs_clarification: true, model: 'demo-rules' };
  }

  // Questions (no actions): stock lookups
  if (/^(how many|how much|where|do we have|stock|kitne|enni|ekkada)/i.test(text) || /\bin stock\b|\bstock\b.*\?$/i.test(text)) {
    const hint = PART_HINTS.find((h) => h.re.test(text));
    const stock = read('procurement', 'check_stock', { part: hint ? hint.part : text });
    const m = stock.matches[0];
    const answer = m
      ? `${m.name} (${m.sku}): ${Object.entries(m.stock).map(([w, q]) => `${q} at ${w}`).join(', ')}. Unit price INR ${m.unit_price_inr.toLocaleString('en-IN')}.`
      : 'I could not find that part in the stock list.';
    return { transcript: text, transcript_english: text, language: 'English (demo)', readback: answer, readback_english: answer, actions, trace, needs_clarification: false, model: 'demo-rules' };
  }

  const siteNum = text.match(/site\s*-?\s*(\d+)/i)?.[1] || (/lakshmi|textile/i.test(text) ? '14' : /hospital|green leaf/i.test(text) ? '22' : /cold|sharma/i.test(text) ? '31' : null);
  if (!siteNum) {
    return { transcript: text, readback: 'Which site is this for? Say the site number or customer name.', readback_english: 'Which site is this for? Say the site number or customer name.', actions, trace, needs_clarification: true, model: 'demo-rules' };
  }
  const site = read('knowledge', 'lookup_site', { query: `Site ${siteNum}` });
  if (!site.found) {
    return { transcript: text, readback: `I couldn't find site ${siteNum}. Known sites: ${site.known_sites.join(', ')}.`, readback_english: '', actions, trace, needs_clarification: true, model: 'demo-rules' };
  }
  const hint = PART_HINTS.find((h) => h.re.test(text)) || PART_HINTS[0];
  read('knowledge', 'search_sop', { query: hint.issue });
  const stock = read('procurement', 'check_stock', { part: hint.part });
  const part = stock.matches[0];

  propose('ticketing', 'create_service_ticket', { site_id: site.id, equipment: hint.equipment, issue: hint.issue, priority: /urgent|critical|jaldi|emergency/i.test(text) ? 'critical' : 'high' });
  if (part && /order|part|need|chahiye|kavali|send|bhejo|replace/i.test(text)) {
    const qty = Number(text.match(/(\d+)\s*(pcs|pieces|units|nos|x)\b/i)?.[1] || 1);
    const wh = Object.entries(part.stock).find(([, q]) => q >= qty);
    propose('procurement', 'raise_purchase_request', { sku: part.sku, quantity: qty, source: wh ? wh[0] : 'supplier', reason: `${hint.issue} at ${site.id}`, for_site_id: site.id });
  }
  const date = pickDate(text);
  const slots = read('scheduling', 'get_free_slots', { from_days: 1, days: 7 });
  const day = slots.slots.find((d) => d.date === date) || slots.slots[0];
  const wantMorning = !/evening|afternoon|sham|saayantram/i.test(text);
  const slot = (wantMorning ? day.free[0] : day.free[day.free.length - 1]) || day.free[0];
  if (/back|revisit|visit|aaunga|vastha|come|thursday|friday|monday|tuesday|wednesday|saturday|tomorrow/i.test(text) && slot) {
    propose('scheduling', 'book_visit', { site_id: site.id, date: day.date, slot, purpose: `Repair: ${hint.issue}` });
  }
  if (/tell|inform|message|client|customer|batao|cheppu|whatsapp/i.test(text)) {
    const when = `${weekdayOf(day.date)} ${slot ? slot.slice(0, 5) : ''}`.trim();
    const msgs = {
      Telugu: `నమస్కారం ${site.contact} గారు, ${hint.equipment} లో సమస్య గుర్తించాము. మా టెక్నీషియన్ రవి ${when} కి మళ్ళీ వచ్చి రిపేర్ చేస్తారు. ధన్యవాదాలు.`,
      Hindi: `नमस्ते ${site.contact} जी, ${hint.equipment} में खराबी मिली है। हमारे टेक्नीशियन रवि ${when} को आकर ठीक करेंगे। धन्यवाद।`,
      English: `Hello ${site.contact}, we found a fault in ${hint.equipment}. Our technician Ravi will be back on ${when} to fix it. Thank you.`,
    };
    propose('comms', 'send_customer_message', { site_id: site.id, text: msgs[site.language] || msgs.English, text_english: msgs.English });
  }
  const short = {
    create_service_ticket: () => 'raise a ticket',
    raise_purchase_request: (a) => (a.args.source === 'supplier' ? 'order the part' : `move the part from ${a.args.source}`) + (/approval/.test(a.summary) ? ' (needs manager approval)' : ''),
    book_visit: (a) => `book your visit for ${weekdayOf(a.args.date)} ${a.args.slot.slice(0, 5)}`,
    send_customer_message: () => `WhatsApp ${site.contact} in ${site.language}`,
  };
  const list = actions.map((a) => short[a.tool](a));
  const readback_english = actions.length
    ? `Got it, ${site.name}. I'll ${list.length > 1 ? list.slice(0, -1).join(', ') + ' and ' + list.at(-1) : list[0]}. Shall I go ahead?`
    : 'I did not find anything to do. Try asking to log a fault, order a part, book a visit or message the client.';
  return { transcript: text, transcript_english: text, language: 'English (demo)', readback: readback_english, readback_english, actions, trace, needs_clarification: !actions.length, model: 'demo-rules' };
}

export { DAYS };
