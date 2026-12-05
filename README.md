# TrunkLine

**Speak the job. Agents do the paperwork.**

TrunkLine is a voice hotline between frontline workers and their company's AI agents. A field technician holds one button and talks, in Telugu, Hindi, Tamil, English or a mix of them, optionally with a photo. Gemini understands the request, checks the company's systems, and has specialist agents raise the ticket, move or order the part, book the revisit and update the customer on WhatsApp in the customer's own language. Nothing happens until the worker hears the plan read back and says "yes". Spending above policy goes to a manager as a one-tap approval, and every step lands in an audit log.

Built by **Team Trunk** for the *Built With Gemini* hackathon, challenge **Voice-Driven Agentic Workflow Automation**.

> Example: *"Site 14 lo pump leak avthundi, seal maarchali. Ticket raise chey, part order chey, Thursday morning malli vastha ani client ki cheppu."*
> â†’ ticket raised, seal kit transferred from the other warehouse, Thursday 9 AM visit booked, Telugu WhatsApp sent to the client. One voice note, four systems updated.

## Screenshots

| One Telugu-English voice note â†’ plan waiting for "yes" | Over-limit purchase â†’ manager approval |
|---|---|
| ![plan](docs/screenshots/1-plan.jpg) | ![approval](docs/screenshots/3-approval.jpg) |
| **Done: ticket, part transfer, visit, Telugu WhatsApp** | **Audit log and Gemini daily brief** |
| ![done](docs/screenshots/2-done.jpg) | ![audit](docs/screenshots/4-audit.jpg) |

## What the prototype does

| | |
|---|---|
| ðŸŽ¤ **Voice in, any Indian language** | Push-to-talk records 16 kHz audio that goes straight to Gemini. No separate speech-to-text step, so code-mixed speech works. |
| ðŸ“· **Photo understanding** | Attach a photo of a nameplate, meter or part label. Gemini reads model numbers and values into the ticket. |
| ðŸ§  **Agentic planning with tools** | Gemini calls read tools (site lookup, SOP search, stock check, free slots) to ground itself, then proposes write actions for the Ticketing, Inventory & Procurement, Scheduling and Customer Comms agents. Invalid proposals (unknown SKU, empty warehouse, taken slot) are rejected back to the model, which corrects itself. |
| ðŸ” **Spoken read-back and confirmation** | The plan is read back aloud in the worker's language. The worker says "yes / avunu / haan", "no", or a change like "make it Friday", and Gemini re-plans. |
| ðŸ›¡ï¸ **Guardrails** | Policy engine: purchases above INR 10,000 need manager approval. Internal transfers are preferred over new purchases. Every action is in the audit log with who, what and on whose behalf. |
| ðŸ“Š **Manager console** | Live approvals, tickets, parts, schedule, customer messages, audit log, and a Gemini-written daily brief. |
| ðŸ§ª **Demo mode** | With no API key, a rule-based planner drives the same agents so the public link never breaks. |

## Architecture

```mermaid
flowchart LR
  W[Field worker<br/>push-to-talk + photo] -->|WAV audio, image| O
  subgraph TrunkLine server - Node.js on Cloud Run
    O[Orchestrator<br/>Gemini 3.5 Flash-Lite<br/>function calling] -->|read tools| K[Knowledge Agent<br/>sites, SOPs]
    O -->|read tools| I[Inventory & Procurement Agent]
    O -->|read tools| S[Scheduling Agent]
    O -->|proposed writes| P{Read-back +<br/>spoken yes}
    P -->|yes| X[Execute writes]
    X --> T[Ticketing Agent]
    X --> I
    X --> S
    X --> C[Customer Comms Agent<br/>WhatsApp, customer's language]
    X --> G{Policy engine}
    G -->|over limit| M[Manager approval]
    X --> A[(Audit log)]
  end
  O -->|read-back text, worker's language| TTS[Spoken read-back] --> W
  A --> R[Reporting Agent<br/>Gemini daily brief] --> MC[Manager console]
```

**Gemini models used**

- `gemini-3.5-flash-lite`: audio + image understanding, multilingual planning, function calling, confirmation classification, daily brief. We picked it for speed (about 1 s per call) after `gemini-3.8-flash` returned "high demand" errors during the hackathon; the app automatically falls back to `gemini-3.6-flash`, `gemini-3.8-flash` and `gemini-3.1-flash-lite` if a model is busy. Set `GEMINI_MODEL` to change it.
- Spoken read-back uses the browser's speech engine (Telugu, Hindi, Tamil or English voice picked from the script). Gemini TTS can be switched on with `GEMINI_TTS_MODEL`; in production the Gemini Live API handles voice in and out.

**Code map**

- `server.js`: HTTP API (`/api/plan`, `/api/confirm`, `/api/approvals/:id`, `/api/brief`, `/api/tts`, `/api/state`).
- `src/orchestrator.js`: Gemini tool-calling loop, prompts, confirmation, TTS.
- `src/tools.js`: agents, tool schemas, validation, execution, policy and approvals.
- `src/store.js`: the demo company's mock systems (sites, stock, schedule, tickets, audit). One workspace per browser.
- `src/demo.js`: rule-based fallback planner.
- `public/`: the worker phone, agent trace and manager console (vanilla JS, no build step).

## Try it

Live: **https://trunkline.onrender.com** (free tier: the first request after idle can take ~50 s while the server wakes). No mic? Tap a sample request.

## Run it locally

```bash
npm install
cp .env.example .env        # add GEMINI_API_KEY from https://aistudio.google.com/apikey
node --env-file=.env server.js
# open http://localhost:8080
```

Without a key it starts in demo mode. Tests: `npm test`.

## Deploy

**Render (free):** New â†’ Blueprint â†’ pick this repo (uses `render.yaml`) â†’ set `GEMINI_API_KEY` â†’ deploy.

**Google Cloud Run:**

```bash
gcloud run deploy trunkline --source . --region asia-south1 --allow-unauthenticated \
  --set-env-vars GEMINI_API_KEY=YOUR_KEY
```

## From prototype to production

The prototype keeps the agents in one Node service against a mock company so anyone can try it. The production design from our idea submission:

- Agents rebuilt with the **Google Agent Development Kit (ADK)**: an orchestrator with sub-agents, deployed on **Vertex AI Agent Engine** with Sessions and Memory Bank.
- Agents published in **Gemini Enterprise**, so managers use the same agents, approvals and connectors (Google Workspace, Salesforce, ServiceNow, Jira, SAP), and SOP grounding uses Gemini Enterprise search.
- **Gemini Live API** for real-time, interruptible voice, plus WhatsApp voice notes and plain phone calls (Exotel/Twilio SIP) for workers without smartphones.
- BigQuery audit log with Looker Studio, Model Armor guardrails, IAM per agent.

## Team

Team Trunk: Vadde Akhil Raj (Built With Gemini hackathon, December 2026).

## License

MIT
