'use strict';

/**
 * Company Skills & Department Profiles Engine for mx-Cowork
 *
 * - Provides 5 Department Profiles (General, Engineering, Obsolescence, Service, Sales)
 * - Ships with 4 built-in company playbooks (PCN/EOL Obsolescence, SBOM Lifecycle, Service/RMA, Sales RFP/Quoting)
 * - Auto-discovers custom workspace skills from .cowork/skills/<name>/SKILL.md and global ~/.mx-cowork/skills/
 * - Lazy-loads full skill instructions via load_skill tool so system prompts stay lean (ideal for local Ollama!)
 * - Includes 1-click workspace .cowork/ project scaffolding
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const storage = require('./storage');

const DEPARTMENT_PROFILES = {
  general: {
    id: 'general',
    label: 'General Coworker',
    badge: 'GEN',
    guidance: 'Balanced software engineering, document authoring, and data analysis coworker.',
  },
  engineering: {
    id: 'engineering',
    label: 'Engineering & Firmware',
    badge: 'ENG',
    guidance: 'Prioritize clean architecture, surgical patches, automated test verification, Git hygiene, and reproducible local builds.',
  },
  obsolescence: {
    id: 'obsolescence',
    label: 'Obsolescence Management',
    badge: 'OBS',
    guidance: 'Focus on hardware BOM lifecycle (PCN/PDN/EOL, Last-Time-Buy quantities, single-source risk, drop-in alternates, ECO docs) and software SBOM lifecycle (CycloneDX/SPDX, CVEs, OS/library EOL). Always use live Excel formulas for LTB cost rollups.',
  },
  service: {
    id: 'service',
    label: 'Service & After-Sales',
    badge: 'SRV',
    guidance: 'Focus on field diagnostics, fault-code triage, RMA tracking, spare-parts availability, warranty root-cause analysis, and clean customer-ready Service Reports / SCARs (.docx).',
  },
  sales: {
    id: 'sales',
    label: 'Technical Sales & Quoting',
    badge: 'SLS',
    guidance: 'Focus on RFP compliance matrices (.xlsx), BOM-backed should-cost & margin calculators with live Excel formulas, branded Word proposals (fill_docx_template), and executive PowerPoint decks (.pptx). Protect margin floors and never expose internal cost breakdowns in customer-facing docs.',
  },
};

const BUILTIN_SKILLS = [
  {
    id: 'obsolescence-pcn',
    name: 'Obsolescence PCN / EOL Triage',
    department: 'obsolescence',
    description: 'Triage supplier PCN/PDN/EOL notices, run BOM where-used impact analysis, compute Last-Time-Buy (LTB) budgets in Excel, evaluate alternates, and draft ECO Word docs.',
    source: 'builtin',
    content: `# Skill: Obsolescence PCN / PDN / EOL Management

## Procedure
1. **Extract Notice Details**: From the supplier PDF/email/text, extract: Manufacturer, Affected MPN(s), Notice Type (PCN / PDN / EOL / NRND), Last-Time-Buy (LTB) date, Last-Time-Ship (LTS) date, and recommended replacement MPN (if any).
2. **Where-Used BOM Audit**: Inspect all BOM \`.xlsx\`/\`.csv\` files in the workspace (\`inspect_spreadsheet\` / \`search_files\`). List every assembly/product revision using the affected MPN, quantity per unit, and current unit cost.
3. **LTB & Service-Stock Calculation**: Create or update a multi-sheet \`Obsolescence-Risk-Register.xlsx\` via \`edit_table\` with live Excel formulas:
   - \`Required_LTB_Qty = (Annual_Prod_Forecast * Years_To_Redesign + Annual_Service_Spares * Service_Life_Years) * Qty_Per_Unit\`
   - \`LTB_Budget = Required_LTB_Qty * Unit_Cost\`
   - Risk flag: \`=IF(Days_To_LTB<90,"CRITICAL",IF(Days_To_LTB<180,"HIGH","MEDIUM"))\`
4. **Mitigation Decision**: Compare (A) Drop-in pin-compatible alternate, (B) Last-Time-Buy bridge stock, (C) PCB/firmware redesign. (In Pacific mode, let the 6 specialists debate and Chief cast 3 votes.)
5. **Deliverables**: Generate an ECO document using \`fill_docx_template\` (if a company ECO template exists) or \`create_office_doc(format="docx")\`, and add LTB deadline reminders via \`create_task\`.`,
  },
  {
    id: 'sbom-lifecycle',
    name: 'SBOM & Firmware Lifecycle Audit',
    department: 'obsolescence',
    description: 'Generate/diff CycloneDX or SPDX SBOMs, correlate CVEs against actual firmware/code usage, track OS/library EOL dates, and produce a compliance workbook.',
    source: 'builtin',
    content: `# Skill: SBOM & Software Obsolescence Audit

## Procedure
1. **Inventory Dependencies**: Inspect manifests (\`package.json\`, \`requirements.txt\`, \`Cargo.toml\`, \`go.mod\`, Yocto/CMake/Zephyr files) or run local SBOM tools (\`syft\`, \`cyclonedx-py\`, \`npm sbom\`) via \`run_code\`.
2. **Diff & CVE Triage**: Compare against prior release SBOMs, run \`osv-scanner\` / \`grype\` / \`pip-audit\` / \`npm audit\` if available, and use \`search_files\` (regex) to verify whether vulnerable functions are actually reachable (VEX: *Affected* vs *Not Affected*).
3. **License & EOL Check**: Flag copyleft licenses (GPL/AGPL/LGPL) and approaching runtime/OS EOL dates.
4. **Deliverable**: Update \`SBOM-Compliance-Matrix.xlsx\` with sheets \`Components\`, \`CVEs & VEX\`, and \`EOL Timeline\`, plus an executive summary \`.docx\` or \`.pptx\`.`,
  },
  {
    id: 'service-rma',
    name: 'Service Diagnostics & RMA Report',
    department: 'service',
    description: 'Diagnose field faults from manuals/logs, identify spare parts by BOM revision, update RMA trackers (.xlsx), and generate branded Field Service / SCAR Word reports.',
    source: 'builtin',
    content: `# Skill: Field Service Diagnostics & RMA Management

## Procedure
1. **Context Gathering**: Identify Device Model, Serial Number, Hardware Revision, Firmware Version, and Fault Code/Symptom. Search workspace manuals, release notes, and past RMA spreadsheets (\`search_files\` / \`inspect_spreadsheet\`).
2. **Root-Cause & Action Plan**: Provide ranked probable causes, step-by-step technician verification checks, and exact spare-part MPNs.
3. **Update RMA Tracker**: Append the case to the workspace RMA \`.xlsx\`/\`.csv\` via \`edit_table\` (preserving formulas for MTBF / failure-rate rollups).
4. **Customer / Supplier Document**: Generate a clean Field Service Report or Supplier Corrective Action Request (SCAR) using \`fill_docx_template\` (if a template exists) or \`create_office_doc(format="docx")\`, and log follow-up tasks via \`create_task\`.`,
  },
  {
    id: 'sales-rfp-quote',
    name: 'Technical Sales RFP & Quoting',
    department: 'sales',
    description: 'Build RFP Compliance Matrices (.xlsx), formula-driven Should-Cost & Margin Calculators, branded Word Proposals, and Executive Pitch Decks (.pptx).',
    source: 'builtin',
    content: `# Skill: Technical Sales, RFP Compliance & Quoting

## Procedure
1. **RFP Requirement Extraction**: Read the customer RFP/tender document and extract every technical, regulatory, delivery, and commercial requirement into \`RFP-Compliance-Matrix.xlsx\` with columns: \`Req ID | Category | Requirement | Compliance (Full/Partial/Gap) | Notes | Owner\`.
2. **Pricing & Margin Calculator**: Build an internal \`Quote-Calculator.xlsx\` using real Excel formulas (\`=Qty*Unit_Cost\`, \`=SUM(...)\`, \`=ROUND((Sell-Cost)/Sell*100,1)\`) across volume tiers. Never expose internal cost/margin tabs in customer-facing deliverables.
3. **Customer Deliverables**:
   - Fill the company proposal template via \`fill_docx_template\` (or create a fresh proposal via \`create_office_doc(format="docx")\`).
   - Generate an executive presentation deck via \`create_office_doc(format="pptx")\`.
4. **Follow-Up**: Add proposal review / submission deadlines via \`create_task\`.`,
  },
];

function parseFrontmatter(raw) {
  const txt = String(raw || '');
  const m = txt.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n([\s\S]*)$/);
  if (!m) return { meta: {}, body: txt.trim() };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/);
    if (kv) meta[kv[1].trim().toLowerCase()] = kv[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return { meta, body: m[2].trim() };
}

function scanSkillsDir(dir, source) {
  if (!dir || !fs.existsSync(dir)) return [];
  const found = [];
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  for (const d of entries) {
    if (!d.isDirectory()) continue;
    const skillMd = path.join(dir, d.name, 'SKILL.md');
    if (!fs.existsSync(skillMd)) continue;
    try {
      const raw = fs.readFileSync(skillMd, 'utf8');
      const { meta, body } = parseFrontmatter(raw);
      found.push({
        id: String(meta.id || d.name).toLowerCase().replace(/[^a-z0-9_-]/g, '-'),
        name: meta.name || d.name,
        department: DEPARTMENT_PROFILES[meta.department] ? meta.department : 'general',
        description: String(meta.description || body.split('\n')[0] || 'Custom company skill').slice(0, 220),
        source,
        filePath: skillMd,
        content: body.slice(0, 12000),
      });
    } catch {}
  }
  return found;
}

function listAllSkills(workspace = '') {
  const cfg = storage.getSettings();
  const disabled = new Set(Array.isArray(cfg.disabledSkills) ? cfg.disabledSkills : []);
  const globalDir = path.join(os.homedir(), '.mx-cowork', 'skills');
  const wsDir = workspace ? path.join(workspace, '.cowork', 'skills') : '';

  const byId = new Map();
  for (const s of BUILTIN_SKILLS) byId.set(s.id, { ...s, enabled: !disabled.has(s.id) });
  for (const s of scanSkillsDir(globalDir, 'global')) byId.set(s.id, { ...s, enabled: !disabled.has(s.id) });
  for (const s of scanSkillsDir(wsDir, 'workspace')) byId.set(s.id, { ...s, enabled: !disabled.has(s.id) });

  return [...byId.values()];
}

function loadSkillContent(skillId, workspace = '') {
  const all = listAllSkills(workspace);
  const hit = all.find((s) => s.id === String(skillId || '').trim().toLowerCase());
  if (!hit) return null;
  return hit;
}

function buildSkillsPromptSummary(workspace = '', department = 'general') {
  const skills = listAllSkills(workspace).filter((s) => s.enabled);
  if (!skills.length) return '';
  // Prioritize active department skills first
  skills.sort((a, b) => {
    const aMatch = a.department === department ? 0 : 1;
    const bMatch = b.department === department ? 0 : 1;
    return aMatch - bMatch || a.name.localeCompare(b.name);
  });
  return [
    '[Available Company Skills — call load_skill(skill_id) when a task matches]',
    ...skills.slice(0, 16).map((s) => `- ${s.id} [${s.department.toUpperCase()}]: ${s.description}`),
  ].join('\n');
}

function scaffoldWorkspaceCompanyStructure(workspace, department = 'obsolescence') {
  if (!workspace || !fs.existsSync(workspace)) throw new Error('Valid workspace folder is required');
  const created = [];
  const ensureDir = (rel) => {
    const full = path.join(workspace, rel);
    if (!fs.existsSync(full)) {
      fs.mkdirSync(full, { recursive: true });
      created.push(`${rel}/`);
    }
  };
  const ensureFile = (rel, content) => {
    const full = path.join(workspace, rel);
    if (!fs.existsSync(full)) {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
      created.push(rel);
    }
  };

  ensureDir('.cowork');
  ensureDir('.cowork/skills');
  ensureDir('templates');
  ensureDir('reports');

  ensureFile('COWORK.md', `# Project & Company Cowork Rules

- **Department**: ${DEPARTMENT_PROFILES[department]?.label || 'General'}
- **Conventions**:
  - Use real Excel formulas (=SUM, =AVERAGE, =IF) in all .xlsx workbooks.
  - Use branded Word templates in \`templates/\` via \`fill_docx_template\` whenever available.
  - Save generated reports and exports inside \`reports/\`.
  - Never expose internal unit costs or margins in customer-facing documents.
`);

  ensureFile('.cowork/mcp.json', JSON.stringify({
    mcpServers: {
      // Example: uncomment and configure your internal ERP / PLM / CRM / Outlook MCP server
      // "erp-readonly": {
      //   "url": "http://localhost:8080/mcp",
      //   "mode": "readonly",
      //   "enabled": false
      // }
    },
  }, null, 2) + '\n');

  ensureFile('.cowork/skills/company-playbook/SKILL.md', `---
name: Company Playbook
department: ${department}
description: Custom project-specific procedures, part-numbering rules, and approval steps.
---

# Company Playbook

1. Check \`COWORK.md\` and \`templates/\` before generating deliverables.
2. Verify all calculations and file changes before presenting the final summary.
`);

  return { ok: true, workspace, created };
}

module.exports = {
  DEPARTMENT_PROFILES,
  BUILTIN_SKILLS,
  listAllSkills,
  loadSkillContent,
  buildSkillsPromptSummary,
  scaffoldWorkspaceCompanyStructure,
};
