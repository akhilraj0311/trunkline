// The specialist agents and their tools.
// Read tools run immediately while Gemini plans. Write tools are only *proposed*
// during planning; they run after the worker says "yes" (and, for spend over the
// policy limit, after a manager approves).

import { COMPANY, WORKER, todayIST, weekdayOf, nextId, audit } from './store.js';

export const AGENTS = {
  knowledge: { name: 'Knowledge Agent', color: '#6b7280' },
  ticketing: { name: 'Ticketing Agent', color: '#2563eb' },
  procurement: { name: 'Inventory & Procurement Agent', color: '#d97706' },
  scheduling: { name: 'Scheduling Agent', color: '#7c3aed' },
  comms: { name: 'Customer Comms Agent', color: '#059669' },
};

const SOPS = [
  { id: 'SOP-PUMP-07', title: 'Pump mechanical seal replacement', text: 'Isolate and lock out the pump, drain the casing, replace the mechanical seal kit matching shaft size, check shaft sleeve for scoring, run for 15 minutes and check for drips. Typical job time 2 hours.' },
  { id: 'SOP-PROC-01', title: 'Purchase policy', text: `Technicians may raise purchase requests up to INR ${COMPANY.purchaseApprovalLimit.toLocaleString('en-IN')} per request. Anything above needs Operations Manager approval. Prefer an internal warehouse transfer over a new purchase when stock exists.` },
  { id: 'SOP-COMMS-02', title: 'Customer communication', text: 'Inform the customer contact the same day about any fault found, the expected revisit date and whether the equipment is safe to run. Write in the contact\'s preferred language, polite and short.' },
  { id: 'SOP-HVAC-03', title: 'AC not cooling', text: 'Check capacitor, refrigerant pressure and condenser fan. R32 top-ups must be logged with the quantity used.' },
  { id: 'SOP-SAFE-01', title: 'Safety', text: 'If a leak is near electrical panels, advise the customer to switch off the equipment until the repair.' },
];

const norm = (s) => String(s || '').toLowerCase();

function findSite(data, query) {
  const q = norm(query);
  const num = q.match(/\d+/)?.[0];
  return data.sites.find((s) => norm(s.id) === q)
    || (num && data.sites.find((s) => s.id === `S-${num}`))
    || data.sites.find((s) => norm(s.name).includes(q) || norm(s.customer).includes(q) || q.includes(norm(s.customer).split(' ')[0]));
}

function findParts(data, query) {
  const words = norm(query).split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  return data.inventory
    .map((p) => ({ p, score: words.filter((w) => norm(p.name + ' ' + p.sku).includes(w)).length }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.p);
}

function freeSlots(data, fromDays = 0, days = 7) {
  const slots = ['09:00-11:00', '11:30-13:30', '14:00-16:00', '16:30-18:30'];
  const out = [];
  for (let i = fromDays; i < fromDays + days; i++) {
    const date = todayIST(i);
    if (weekdayOf(date) === 'Sunday') continue;
    const taken = data.schedule.filter((v) => v.date === date && v.status !== 'cancelled').map((v) => v.slot);
    out.push({ date, weekday: weekdayOf(date), free: slots.filter((s) => !taken.some((t) => t.slice(0, 2) === s.slice(0, 2))) });
  }
  return out;
}

// ---------- tool definitions (sent to Gemini) ----------
export const TOOL_DEFS = [
  {
    name: 'lookup_site', agent: 'knowledge', kind: 'read',
    description: 'Find a customer site by number, name or customer. Returns site id, contact, the contact\'s preferred language and installed equipment.',
    parametersJsonSchema: { type: 'object', properties: { query: { type: 'string', description: 'e.g. "Site 14", "Lakshmi Textiles"' } }, required: ['query'] },
  },
  {
    name: 'search_sop', agent: 'knowledge', kind: 'read',
    description: 'Search company SOPs and policies (repair procedures, purchase policy, customer communication rules).',
    parametersJsonSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  },
  {
    name: 'check_stock', agent: 'procurement', kind: 'read',
    description: 'Check stock for a spare part across warehouses. Returns SKU, unit price in INR, stock by warehouse and supplier.',
    parametersJsonSchema: { type: 'object', properties: { part: { type: 'string', description: 'part description, e.g. "pump seal 40mm"' } }, required: ['part'] },
  },
  {
    name: 'get_free_slots', agent: 'scheduling', kind: 'read',
    description: 'Get the technician\'s free visit slots for the next days.',
    parametersJsonSchema: { type: 'object', properties: { from_days: { type: 'integer', description: '0 = today' }, days: { type: 'integer' } } },
  },
  {
    name: 'create_service_ticket', agent: 'ticketing', kind: 'write',
    description: 'Raise a service ticket for a fault at a site.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        site_id: { type: 'string' },
        equipment: { type: 'string' },
        issue: { type: 'string', description: 'clear English description of the fault' },
        priority: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
        photo_findings: { type: 'string', description: 'what was read from the photo, if any' },
      },
      required: ['site_id', 'issue', 'priority'],
    },
  },
  {
    name: 'raise_purchase_request', agent: 'procurement', kind: 'write',
    description: 'Get a part to the job: an internal transfer from another warehouse if it has stock, otherwise a purchase from the supplier. Requests above the policy limit go to a manager for approval.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        sku: { type: 'string' },
        quantity: { type: 'integer' },
        source: { type: 'string', description: 'warehouse id like WH-SEC for a transfer, or "supplier"' },
        reason: { type: 'string' },
        for_site_id: { type: 'string' },
      },
      required: ['sku', 'quantity', 'source', 'reason'],
    },
  },
  {
    name: 'book_visit', agent: 'scheduling', kind: 'write',
    description: 'Book a site visit for the technician in a free slot.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        site_id: { type: 'string' },
        date: { type: 'string', description: 'YYYY-MM-DD' },
        slot: { type: 'string', description: 'e.g. 09:00-11:00' },
        purpose: { type: 'string' },
      },
      required: ['site_id', 'date', 'slot', 'purpose'],
    },
  },
  {
    name: 'send_customer_message', agent: 'comms', kind: 'write',
    description: 'Send a WhatsApp message to the site\'s customer contact. Write the text in the contact\'s preferred language (native script), and also give an English version.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        site_id: { type: 'string' },
        text: { type: 'string', description: 'message in the contact\'s language' },
        text_english: { type: 'string' },
      },
      required: ['site_id', 'text', 'text_english'],
    },
  },
];

export const TOOL_BY_NAME = Object.fromEntries(TOOL_DEFS.map((t) => [t.name, t]));

export function geminiToolDeclarations() {
  return TOOL_DEFS.map(({ name, description, parametersJsonSchema }) => ({ name, description, parametersJsonSchema }));
}

// ---------- read tools ----------
export function runReadTool(data, name, args = {}) {
  switch (name) {
    case 'lookup_site': {
      const s = findSite(data, args.query);
      if (!s) return { found: false, known_sites: data.sites.map((x) => `${x.id} ${x.customer}`) };
      const open = data.tickets.filter((t) => t.siteId === s.id && t.status !== 'closed').map((t) => t.id);
      return { found: true, ...s, open_tickets: open };
    }
    case 'search_sop': {
      const words = norm(args.query).split(/\W+/).filter((w) => w.length > 2);
      const hits = SOPS.map((s) => ({ s, n: words.filter((w) => norm(s.title + ' ' + s.text).includes(w)).length }))
        .filter((x) => x.n > 0).sort((a, b) => b.n - a.n).slice(0, 2).map((x) => x.s);
      return { results: hits.length ? hits : SOPS.slice(0, 2) };
    }
    case 'check_stock': {
      const parts = findParts(data, args.part).slice(0, 3);
      return {
        technician_home_warehouse: WORKER.homeWarehouse,
        approval_limit_inr: COMPANY.purchaseApprovalLimit,
        matches: parts.map((p) => ({ sku: p.sku, name: p.name, unit_price_inr: p.price, stock: p.stock, supplier: p.supplier })),
      };
    }
    case 'get_free_slots':
      return { today: todayIST(), slots: freeSlots(data, Math.max(0, args.from_days ?? 0), Math.min(14, args.days ?? 7)) };
    default:
      return { error: `unknown read tool ${name}` };
  }
}

// ---------- write tools (validated at plan time, executed after "yes") ----------
export function describeAction(data, name, args) {
  const site = data.sites.find((s) => s.id === args.site_id || s.id === args.for_site_id);
  switch (name) {
    case 'create_service_ticket':
      return `Raise a ${args.priority} ticket at ${site?.name || args.site_id}: ${args.issue}`;
    case 'raise_purchase_request': {
      const p = data.inventory.find((x) => x.sku === args.sku);
      const cost = (p?.price || 0) * (args.quantity || 1);
      const how = args.source === 'supplier' ? `buy from ${p?.supplier || 'supplier'}` : `transfer from ${args.source}`;
      const needsApproval = args.source === 'supplier' && cost > COMPANY.purchaseApprovalLimit;
      return `${args.quantity} x ${p?.name || args.sku}: ${how} (INR ${cost.toLocaleString('en-IN')})${needsApproval ? ', needs manager approval' : ''}`;
    }
    case 'book_visit':
      return `Book a visit to ${site?.name || args.site_id} on ${weekdayOf(args.date)} ${args.date}, ${args.slot}: ${args.purpose}`;
    case 'send_customer_message':
      return `WhatsApp ${site?.contact || 'customer'} (${site?.language || ''}): "${args.text_english}"`;
    default:
      return name;
  }
}

export function validateWrite(data, name, args) {
  if (args.site_id && !data.sites.find((s) => s.id === args.site_id)) return `Unknown site_id ${args.site_id}. Call lookup_site first.`;
  if (name === 'raise_purchase_request') {
    const p = data.inventory.find((x) => x.sku === args.sku);
    if (!p) return `Unknown sku ${args.sku}. Call check_stock first.`;
    if (args.source !== 'supplier') {
      if (!(args.source in p.stock)) return `Unknown warehouse ${args.source}. Use one of ${Object.keys(p.stock).join(', ')} or "supplier".`;
      if (p.stock[args.source] < args.quantity) return `${args.source} has only ${p.stock[args.source]} of ${p.sku}. Use another warehouse or "supplier".`;
    }
  }
  if (name === 'book_visit') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(args.date || '')) return 'date must be YYYY-MM-DD';
    if (args.date < todayIST()) return 'date is in the past';
    const clash = data.schedule.find((v) => v.date === args.date && v.slot.slice(0, 2) === String(args.slot).slice(0, 2) && v.status !== 'cancelled');
    if (clash) return `Slot taken by ${clash.id}. Call get_free_slots.`;
  }
  return null;
}

export function executeWrite(data, action, ctx) {
  const { tool: name, args, agent } = action;
  const by = { actor: AGENTS[agent].name, onBehalfOf: `${WORKER.name} (${WORKER.id})`, confirmedBy: 'spoken yes' };
  const site = data.sites.find((s) => s.id === (args.site_id || args.for_site_id));
  switch (name) {
    case 'create_service_ticket': {
      const t = { id: nextId(data, 'ticket'), siteId: args.site_id, site: site?.name, equipment: args.equipment || '', issue: args.issue, priority: args.priority, photoFindings: args.photo_findings || '', status: 'open', createdAt: new Date().toISOString(), voiceTranscript: ctx.transcript };
      data.tickets.unshift(t);
      ctx.ticketId = t.id;
      audit(data, { ...by, action: 'ticket.created', ref: t.id, detail: `${t.priority} | ${t.site} | ${t.issue}` });
      return { ok: true, ref: t.id, text: `Ticket ${t.id} raised` };
    }
    case 'raise_purchase_request': {
      const p = data.inventory.find((x) => x.sku === args.sku);
      const cost = p.price * args.quantity;
      const isTransfer = args.source !== 'supplier';
      const needsApproval = !isTransfer && cost > COMPANY.purchaseApprovalLimit;
      const pr = { id: nextId(data, 'pr'), type: isTransfer ? 'transfer' : 'purchase', sku: p.sku, part: p.name, quantity: args.quantity, source: isTransfer ? args.source : p.supplier, to: WORKER.homeWarehouse, costInr: cost, reason: args.reason, ticketId: ctx.ticketId || null, siteId: args.for_site_id || null, status: needsApproval ? 'awaiting approval' : (isTransfer ? 'transfer scheduled' : 'ordered'), createdAt: new Date().toISOString() };
      if (isTransfer) p.stock[args.source] -= args.quantity;
      data.purchaseRequests.unshift(pr);
      audit(data, { ...by, action: isTransfer ? 'stock.transfer' : 'purchase.requested', ref: pr.id, detail: `${pr.quantity} x ${pr.part} from ${pr.source}, INR ${cost.toLocaleString('en-IN')}` });
      if (needsApproval) {
        const a = { id: nextId(data, 'approval'), prId: pr.id, title: `Buy ${pr.quantity} x ${pr.part}`, amountInr: cost, requestedBy: WORKER.name, reason: args.reason, policy: `Above INR ${COMPANY.purchaseApprovalLimit.toLocaleString('en-IN')} purchase limit (SOP-PROC-01)`, status: 'pending', createdAt: new Date().toISOString() };
        data.approvals.unshift(a);
        audit(data, { actor: 'Policy Engine', action: 'approval.requested', ref: a.id, detail: `${pr.id} sent to Operations Manager` });
        return { ok: true, ref: pr.id, text: `${pr.id} sent to your manager for approval` };
      }
      return { ok: true, ref: pr.id, text: isTransfer ? `${pr.id}: transfer from ${args.source} scheduled` : `${pr.id}: order placed` };
    }
    case 'book_visit': {
      const v = { id: nextId(data, 'visit'), siteId: args.site_id, date: args.date, slot: args.slot, purpose: args.purpose, status: 'booked', ticketId: ctx.ticketId || null };
      data.schedule.push(v);
      data.schedule.sort((a, b) => (a.date + a.slot).localeCompare(b.date + b.slot));
      audit(data, { ...by, action: 'visit.booked', ref: v.id, detail: `${site?.name} on ${weekdayOf(v.date)} ${v.date} ${v.slot}` });
      return { ok: true, ref: v.id, text: `Visit booked for ${weekdayOf(v.date)}` };
    }
    case 'send_customer_message': {
      const m = { id: nextId(data, 'msg'), siteId: args.site_id, to: `${site?.contact} (${site?.customer})`, channel: 'WhatsApp', language: site?.language, text: args.text, textEnglish: args.text_english, status: 'delivered (simulated)', at: new Date().toISOString() };
      data.messages.unshift(m);
      audit(data, { ...by, action: 'customer.messaged', ref: m.id, detail: `WhatsApp to ${m.to} in ${m.language}` });
      return { ok: true, ref: m.id, text: `Message sent to ${site?.contact}` };
    }
    default:
      return { ok: false, text: `unknown tool ${name}` };
  }
}

export function decideApproval(data, approvalId, decision, note) {
  const a = data.approvals.find((x) => x.id === approvalId);
  if (!a || a.status !== 'pending') return null;
  a.status = decision === 'approve' ? 'approved' : 'rejected';
  a.decidedAt = new Date().toISOString();
  a.note = note || '';
  const pr = data.purchaseRequests.find((p) => p.id === a.prId);
  if (pr) pr.status = decision === 'approve' ? 'ordered' : 'rejected';
  audit(data, { actor: 'Operations Manager', action: `approval.${a.status}`, ref: a.id, detail: `${a.title} (INR ${a.amountInr.toLocaleString('en-IN')})${note ? ' | ' + note : ''}` });
  return a;
}
