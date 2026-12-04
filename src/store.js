// In-memory "company systems" for the prototype: CRM sites, inventory, tickets,
// purchase requests, schedule, customer messages and an audit log.
// Each browser gets its own workspace so many judges can try the demo at once.

import { randomUUID } from 'node:crypto';

export const COMPANY = {
  name: 'Sai Ganga Facility Services (demo company)',
  purchaseApprovalLimit: 10000, // INR. Anything above needs a manager's approval.
  timezone: 'Asia/Kolkata',
};

export const WORKER = {
  id: 'T-07',
  name: 'Ravi Kumar',
  role: 'Field technician',
  homeWarehouse: 'WH-HYD',
  languages: ['Telugu', 'Hindi', 'English'],
};

function seed() {
  return {
    sites: [
      {
        id: 'S-14', name: 'Site 14, Lakshmi Textiles', area: 'Jeedimetla, Hyderabad',
        customer: 'Lakshmi Textiles Pvt Ltd', contact: 'Mr. Prasad', phone: '+91 98xxxxxx14',
        language: 'Telugu',
        equipment: ['Centrifugal pump P-2 (Kirloskar 7.5 HP)', 'Air compressor AC-1', 'Chiller CH-1'],
      },
      {
        id: 'S-22', name: 'Site 22, Green Leaf Hospital', area: 'Kukatpally, Hyderabad',
        customer: 'Green Leaf Hospital', contact: 'Dr. Meera Iyer', phone: '+91 97xxxxxx22',
        language: 'English',
        equipment: ['Split AC units (x40)', 'DG set 250 kVA', 'RO plant RO-2'],
      },
      {
        id: 'S-31', name: 'Site 31, Sharma Cold Storage', area: 'Shamshabad, Hyderabad',
        customer: 'Sharma Cold Storage', contact: 'Mr. Rakesh Sharma', phone: '+91 96xxxxxx31',
        language: 'Hindi',
        equipment: ['Cold room compressor CR-3', 'Condenser fan bank', 'VFD panel VFD-1'],
      },
    ],
    inventory: [
      { sku: 'PSK-40', name: 'Mechanical seal kit 40 mm (pump)', price: 1850, stock: { 'WH-HYD': 0, 'WH-SEC': 3 }, supplier: 'Kirloskar Parts Depot' },
      { sku: 'BRG-6205', name: 'Bearing 6205-2RS', price: 420, stock: { 'WH-HYD': 12, 'WH-SEC': 4 }, supplier: 'SKF Distributor' },
      { sku: 'CAP-45', name: 'Run capacitor 45 uF (AC / compressor)', price: 650, stock: { 'WH-HYD': 6, 'WH-SEC': 0 }, supplier: 'Voltas Spares' },
      { sku: 'R32-9', name: 'Refrigerant R32 cylinder 9 kg', price: 6500, stock: { 'WH-HYD': 1, 'WH-SEC': 2 }, supplier: 'Gas Agency Hyderabad' },
      { sku: 'VFD-7K5', name: 'VFD drive 7.5 kW', price: 38000, stock: { 'WH-HYD': 0, 'WH-SEC': 0 }, supplier: 'ABB Channel Partner' },
      { sku: 'FAN-450', name: 'Condenser fan motor 450 mm', price: 5200, stock: { 'WH-HYD': 2, 'WH-SEC': 1 }, supplier: 'Crompton Dealer' },
      { sku: 'MEM-RO4', name: 'RO membrane 4040', price: 9800, stock: { 'WH-HYD': 0, 'WH-SEC': 1 }, supplier: 'Aqua Systems' },
    ],
    // Ravi's existing bookings. Free slots are computed around these.
    schedule: [
      { id: 'V-1001', siteId: 'S-22', date: null, offsetDays: 1, slot: '10:00-12:00', purpose: 'AC preventive maintenance', status: 'booked' },
      { id: 'V-1002', siteId: 'S-31', date: null, offsetDays: 2, slot: '14:00-16:00', purpose: 'Compressor check', status: 'booked' },
    ],
    tickets: [],
    purchaseRequests: [],
    messages: [],
    approvals: [],
    audit: [],
    pending: null, // plan waiting for the worker's spoken "yes"
    conversation: [],
    counters: { ticket: 2400, pr: 880, visit: 1002, msg: 500, approval: 70 },
  };
}

const workspaces = new Map();
const MAX_WORKSPACES = 1000;

export function getWorkspace(id) {
  const key = (id && String(id).slice(0, 64)) || 'default';
  let ws = workspaces.get(key);
  if (!ws) {
    if (workspaces.size >= MAX_WORKSPACES) {
      // drop the least recently used workspace
      let oldestKey = null, oldest = Infinity;
      for (const [k, v] of workspaces) if (v.lastUsed < oldest) { oldest = v.lastUsed; oldestKey = k; }
      workspaces.delete(oldestKey);
    }
    ws = { id: key, data: seed(), lastUsed: Date.now() };
    resolveDates(ws.data);
    workspaces.set(key, ws);
  }
  ws.lastUsed = Date.now();
  return ws;
}

export function resetWorkspace(id) {
  workspaces.delete((id && String(id).slice(0, 64)) || 'default');
  return getWorkspace(id);
}

export function todayIST(offsetDays = 0) {
  const now = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: COMPANY.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function weekdayOf(isoDate) {
  return new Date(isoDate + 'T12:00:00+05:30').toLocaleDateString('en-IN', { weekday: 'long', timeZone: COMPANY.timezone });
}

function resolveDates(data) {
  for (const v of data.schedule) if (!v.date) v.date = todayIST(v.offsetDays);
}

export function nextId(data, kind) {
  const prefix = { ticket: 'TKT-', pr: 'PR-', visit: 'V-', msg: 'MSG-', approval: 'APR-' }[kind];
  data.counters[kind] += 1;
  return prefix + data.counters[kind];
}

export function audit(data, entry) {
  const row = { id: randomUUID().slice(0, 8), at: new Date().toISOString(), ...entry };
  data.audit.unshift(row);
  if (data.audit.length > 300) data.audit.length = 300;
  return row;
}

export function publicState(ws) {
  const d = ws.data;
  return {
    company: COMPANY,
    worker: WORKER,
    today: todayIST(),
    sites: d.sites,
    inventory: d.inventory,
    schedule: d.schedule,
    tickets: d.tickets,
    purchaseRequests: d.purchaseRequests,
    messages: d.messages,
    approvals: d.approvals,
    audit: d.audit,
    pending: d.pending ? {
      readback: d.pending.readback,
      transcript: d.pending.transcript,
      language: d.pending.language,
      actions: d.pending.actions.map(({ id, agent, tool, args, summary }) => ({ id, agent, tool, args, summary })),
    } : null,
  };
}
