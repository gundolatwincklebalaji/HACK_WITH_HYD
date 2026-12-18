import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import multer from 'multer';
import { createServer as createViteServer } from 'vite';
import { getDb, roundMoney } from './server/db.ts';
import { DEFAULT_RISK_WEIGHTS, normalizeInvoiceNo, seedDatabase } from './server/seed.ts';
import { analyzeInvoice, getRiskWeights } from './server/services/auditEngine.ts';
import { addProceduralMemory, recallVendorMemories, rememberDecision } from './server/services/memory.ts';
import {
  answerFinanceQuestion,
  extractInvoiceDocument,
  generateGroundedAuditExplanation,
} from './server/services/aiService.ts';
import type { InvoiceRecord, MemoryType, RiskWeightsConfig } from './src/types/ap.ts';

const PORT = Number(process.env.PORT || 3000);
const UPLOAD_DIR = path.resolve(process.cwd(), 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

const ALLOWED_MIME = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'text/csv',
  'application/vnd.ms-excel',
  'text/plain',
]);

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
    filename: (_req, file, cb) => {
      const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      cb(null, `${Date.now()}-${safeName}`);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const okExt = ['.pdf', '.png', '.jpg', '.jpeg', '.csv', '.txt'].includes(ext);
    if (ALLOWED_MIME.has(file.mimetype) || okExt) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported file type. Allowed: PDF, PNG, JPG, CSV, TXT.'));
    }
  },
});

export function createApp() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));

  const db = getDb();
  const unifiedCheck = db.prepare(`SELECT invoice_no FROM invoices WHERE id = 'SCEN-02-SUSPICIOUS'`).get() as
    | { invoice_no?: string }
    | undefined;
  const needsUnifiedReseed = !unifiedCheck || unifiedCheck.invoice_no !== 'INV-2001';
  const seedResult = seedDatabase(db, needsUnifiedReseed);
  if (seedResult.seeded) {
    // Run deterministic initial analysis on the 10 active scenario invoices
    const scenarios = db
      .prepare('SELECT id FROM invoices WHERE scenario_key IS NOT NULL')
      .all() as Array<{ id: string }>;
    for (const sc of scenarios) {
      analyzeInvoice(db, sc.id, { memoryEnabled: true, persist: true });
    }
  }

  // Health
  app.get('/api/health', (_req, res) => {
    const invCount = (db.prepare('SELECT COUNT(*) as cnt FROM invoices').get() as { cnt: number }).cnt;
    res.json({
      status: 'ok',
      service: 'Hindsight AP',
      database: 'sqlite',
      invoices: invCount,
      gemini_configured: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'),
      groq_configured: Boolean(process.env.GROQ_API_KEY?.trim()),
      hindsight_configured: Boolean(process.env.HINDSIGHT_API_KEY?.trim()),
      timestamp: new Date().toISOString(),
    });
  });

  // Reset & Seed Demo
  app.post('/api/seed', (_req, res) => {
    try {
      const result = seedDatabase(db, true);
      const scenarios = db
        .prepare('SELECT id FROM invoices WHERE scenario_key IS NOT NULL')
        .all() as Array<{ id: string }>;
      for (const sc of scenarios) {
        analyzeInvoice(db, sc.id, { memoryEnabled: true, persist: true });
      }
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Seed failed' });
    }
  });

  // Dashboard Summary
  app.get('/api/dashboard/summary', (req, res) => {
    try {
      const dateRange = String(req.query.dateRange || 'all');
      let dateFilter = '';
      if (dateRange === '30d') {
        dateFilter = ` AND invoice_date >= '2026-11-17'`;
      } else if (dateRange === '90d') {
        dateFilter = ` AND invoice_date >= '2026-09-17'`;
      } else if (dateRange === 'q4') {
        dateFilter = ` AND invoice_date >= '2026-10-01'`;
      }

      const invoices = db
        .prepare(`SELECT * FROM invoices WHERE 1=1 ${dateFilter}`)
        .all() as unknown as InvoiceRecord[];

      const totalInvoices = invoices.length;
      const totalInvoiceValue = roundMoney(invoices.reduce((s, i) => s + Number(i.total_amount || 0), 0));
      const pendingInvoices = invoices.filter((i) => i.status === 'pending' || i.status === 'needs_clarification').length;
      const approvedInvoices = invoices.filter((i) => i.status === 'approved' || i.status === 'paid').length;
      const onHoldInvoices = invoices.filter((i) => i.status === 'on_hold' || i.status === 'rejected').length;
      const highRiskInvoices = invoices.filter((i) => i.risk_level === 'HIGH').length;
      const potentialFinancialExposure = roundMoney(
        invoices
          .filter((i) => i.verdict === 'HOLD_PAYMENT' || i.risk_level === 'HIGH' || i.risk_level === 'MEDIUM')
          .reduce((s, i) => s + Number(i.total_amount || 0), 0)
      );

      const dupCount = (
        db
          .prepare(
            `SELECT COUNT(DISTINCT invoice_id) as cnt FROM anomalies WHERE kind = 'duplicate' AND status != 'approved_exception'`
          )
          .get() as { cnt: number }
      ).cnt;

      const vendorsCount = (db.prepare('SELECT COUNT(*) as cnt FROM vendors').get() as { cnt: number }).cnt;

      // Monthly expenditure
      const monthMap = new Map<string, { month: string; spend: number; invoice_count: number; flagged_value: number }>();
      for (const inv of invoices) {
        const m = (inv.invoice_date || inv.created_at || '2026-12').slice(0, 7);
        const entry = monthMap.get(m) || { month: m, spend: 0, invoice_count: 0, flagged_value: 0 };
        entry.spend = roundMoney(entry.spend + Number(inv.total_amount || 0));
        entry.invoice_count += 1;
        if (inv.risk_level !== 'LOW') {
          entry.flagged_value = roundMoney(entry.flagged_value + Number(inv.total_amount || 0));
        }
        monthMap.set(m, entry);
      }
      const monthly_expenditure = Array.from(monthMap.values()).sort((a, b) => a.month.localeCompare(b.month));

      // Risk distribution
      const riskLevels: Array<'LOW' | 'MEDIUM' | 'HIGH'> = ['LOW', 'MEDIUM', 'HIGH'];
      const risk_distribution = riskLevels.map((lvl) => {
        const matching = invoices.filter((i) => i.risk_level === lvl);
        return {
          level: lvl,
          count: matching.length,
          value: roundMoney(matching.reduce((s, i) => s + Number(i.total_amount || 0), 0)),
        };
      });

      // Status distribution
      const statusCounts = new Map<string, number>();
      for (const inv of invoices) {
        statusCounts.set(inv.status, (statusCounts.get(inv.status) || 0) + 1);
      }
      const status_distribution = Array.from(statusCounts.entries()).map(([status, count]) => ({ status, count }));

      // Vendor spending comparison
      const vendors = db.prepare('SELECT id, name FROM vendors').all() as Array<{ id: string; name: string }>;
      const vendor_comparison = vendors.map((v) => {
        const vInvs = invoices.filter((i) => i.vendor_id === v.id);
        const spend = roundMoney(vInvs.reduce((s, i) => s + Number(i.total_amount || 0), 0));
        const avgRisk = vInvs.length > 0 ? Math.round(vInvs.reduce((s, i) => s + Number(i.risk_score || 0), 0) / vInvs.length) : 0;
        return {
          vendor_id: v.id,
          vendor_name: v.name,
          total_spend: spend,
          invoice_count: vInvs.length,
          avg_risk_score: avgRisk,
        };
      });

      const recent_anomalies = db
        .prepare(
          `SELECT a.*, i.invoice_no, i.vendor_name
           FROM anomalies a
           JOIN invoices i ON i.id = a.invoice_id
           ORDER BY CASE a.severity WHEN 'HIGH' THEN 0 WHEN 'MEDIUM' THEN 1 ELSE 2 END, a.created_at DESC
           LIMIT 8`
        )
        .all();

      res.json({
        metrics: {
          total_invoices: totalInvoices,
          total_invoice_value: totalInvoiceValue,
          pending_invoices: pendingInvoices,
          approved_invoices: approvedInvoices,
          on_hold_invoices: onHoldInvoices,
          high_risk_invoices: highRiskInvoices,
          potential_duplicates: dupCount,
          vendors_monitored: vendorsCount,
          potential_financial_exposure: potentialFinancialExposure,
        },
        monthly_expenditure,
        risk_distribution,
        status_distribution,
        vendor_comparison,
        recent_anomalies,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Dashboard summary failed' });
    }
  });

  // Upload & Extract Invoice (both /api/invoices/upload and /api/invoices/extract)
  const handleUploadAndExtract = async (req: express.Request, res: express.Response) => {
    try {
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'No file uploaded. Provide a PDF, PNG, JPG, or CSV invoice file.' });
        return;
      }

      const buffer = fs.readFileSync(file.path);
      const extracted = await extractInvoiceDocument(buffer, file.mimetype, file.originalname);
      const now = new Date().toISOString();
      const docId = `DOC-${Date.now()}`;
      const invId = `INV-${Date.now()}`;

      db.prepare(
        `INSERT INTO documents (id, filename, mime_type, size_bytes, storage_path, raw_text, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(docId, file.originalname, file.mimetype, file.size, file.path, '', now);

      db.prepare(
        `INSERT INTO invoices (
          id, invoice_no, normalized_invoice_no, vendor_id, vendor_name, gstin,
          invoice_date, due_date, payment_terms, currency, bank_reference, po_number,
          subtotal, tax_amount, tax_rate, discount_amount, total_amount,
          extraction_confidence, risk_score, risk_level, verdict, status,
          is_synthetic, scenario_key, document_id, ai_explanation, created_at, updated_at
        ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'LOW', 'CLEAR_TO_PAY', 'pending', 0, 'uploaded', ?, '', ?, ?)`
      ).run(
        invId,
        extracted.invoice_no,
        normalizeInvoiceNo(extracted.invoice_no),
        extracted.vendor_name,
        extracted.gstin,
        extracted.invoice_date,
        extracted.due_date,
        extracted.payment_terms,
        extracted.currency,
        extracted.bank_reference,
        extracted.po_number,
        extracted.subtotal,
        extracted.tax_amount,
        extracted.tax_rate,
        extracted.discount_amount,
        extracted.total_amount,
        extracted.extraction_confidence,
        docId,
        now,
        now
      );

      const insertItem = db.prepare(
        `INSERT INTO invoice_items (invoice_id, description, gl_account, quantity, unit_price, amount, tax_rate)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      for (const item of extracted.line_items) {
        insertItem.run(
          invId,
          item.description,
          item.gl_account || '6100-Operations',
          item.quantity,
          item.unit_price,
          item.amount,
          item.tax_rate || extracted.tax_rate
        );
      }

      const memoryEnabled = req.body?.memory_enabled !== 'false';
      const analysis = analyzeInvoice(db, invId, { memoryEnabled, persist: true });
      const aiExplanation = await generateGroundedAuditExplanation(
        analysis.invoice,
        analysis.flags,
        analysis.recalled_memories
      );
      if (aiExplanation && aiExplanation !== analysis.invoice.ai_explanation) {
        db.prepare('UPDATE invoices SET ai_explanation = ? WHERE id = ?').run(aiExplanation, invId);
        analysis.invoice.ai_explanation = aiExplanation;
      }

      db.prepare(
        `INSERT INTO audit_logs (id, entity_type, entity_id, action, actor, details, previous_value, new_value, created_at)
         VALUES (?, 'invoice', ?, 'UPLOAD_AND_EXTRACT', 'Finance Analyst', ?, NULL, ?, ?)`
      ).run(
        `AUD-UPL-${Date.now()}`,
        invId,
        `Uploaded "${file.originalname}" (${extracted.extraction_method}, ${(extracted.extraction_confidence * 100).toFixed(0)}% confidence). Risk Score: ${analysis.risk_score}/100 (${analysis.verdict}).`,
        extracted.invoice_no,
        now
      );

      res.status(201).json({
        invoice: {
          ...analysis.invoice,
          document_url: `/api/uploads/${docId}`,
          document_mime: file.mimetype,
          document_filename: file.originalname,
        },
        extraction_method: extracted.extraction_method,
        extraction_confidence: extracted.extraction_confidence,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invoice extraction failed' });
    }
  };

  app.post('/api/invoices/upload', upload.single('file'), handleUploadAndExtract);
  app.post('/api/invoices/extract', upload.single('file'), handleUploadAndExtract);

  // Serve uploaded document safely
  app.get('/api/uploads/:documentId', (req, res) => {
    const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.documentId) as
      | { storage_path: string; mime_type: string; filename: string }
      | undefined;
    if (!doc || !fs.existsSync(doc.storage_path)) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }
    res.setHeader('Content-Type', doc.mime_type || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${doc.filename}"`);
    res.sendFile(path.resolve(doc.storage_path));
  });

  // List Invoices
  app.get('/api/invoices', (req, res) => {
    const search = String(req.query.search || '').trim().toLowerCase();
    const status = String(req.query.status || '');
    const riskLevel = String(req.query.riskLevel || '');
    const vendorId = String(req.query.vendorId || '');
    const scenarioOnly = req.query.scenarioOnly === 'true';
    const limit = Math.min(200, Math.max(1, Number(req.query.limit || 100)));
    const offset = Math.max(0, Number(req.query.offset || 0));

    let where = 'WHERE 1=1';
    const params: (string | number)[] = [];
    if (status && status !== 'all') {
      where += ' AND status = ?';
      params.push(status);
    }
    if (riskLevel && riskLevel !== 'all') {
      where += ' AND risk_level = ?';
      params.push(riskLevel);
    }
    if (vendorId && vendorId !== 'all') {
      where += ' AND vendor_id = ?';
      params.push(vendorId);
    }
    if (scenarioOnly) {
      where += ' AND scenario_key IS NOT NULL';
    }
    if (search) {
      where += ' AND (LOWER(invoice_no) LIKE ? OR LOWER(vendor_name) LIKE ? OR LOWER(COALESCE(po_number, "")) LIKE ?)';
      const pat = `%${search}%`;
      params.push(pat, pat, pat);
    }

    const total = (db.prepare(`SELECT COUNT(*) as cnt FROM invoices ${where}`).get(...params) as { cnt: number }).cnt;
    const rows = db
      .prepare(
        `SELECT * FROM invoices ${where}
         ORDER BY CASE WHEN scenario_key IS NOT NULL THEN 0 ELSE 1 END, invoice_date DESC, created_at DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as unknown as InvoiceRecord[];

    const itemsStmt = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?');
    const anomCountStmt = db.prepare(
      `SELECT COUNT(*) as cnt FROM anomalies WHERE invoice_id = ? AND status != 'approved_exception'`
    );
    const enriched = rows.map((r) => ({
      ...r,
      is_synthetic: Boolean(r.is_synthetic),
      line_items: itemsStmt.all(r.id),
      open_anomaly_count: (anomCountStmt.get(r.id) as { cnt: number }).cnt,
    }));

    res.json({ items: enriched, total, limit, offset });
  });

  // Get single Invoice with live analysis & Hindsight memories
  app.get('/api/invoices/:invoiceId', (req, res) => {
    try {
      const memoryEnabled = req.query.memory_enabled !== 'false';
      const analysis = analyzeInvoice(db, req.params.invoiceId, {
        memoryEnabled,
        persist: false,
      });

      const doc = analysis.invoice.document_id
        ? (db.prepare('SELECT filename, mime_type FROM documents WHERE id = ?').get(analysis.invoice.document_id) as
            | { filename: string; mime_type: string }
            | undefined)
        : undefined;

      res.json({
        ...analysis.invoice,
        is_synthetic: Boolean(analysis.invoice.is_synthetic),
        document_url: analysis.invoice.document_id ? `/api/uploads/${analysis.invoice.document_id}` : null,
        document_filename: doc?.filename || null,
        document_mime: doc?.mime_type || null,
      });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Invoice not found' });
    }
  });

  // Manual field correction for extracted invoice
  app.patch('/api/invoices/:invoiceId', (req, res) => {
    try {
      const id = req.params.invoiceId;
      const existing = db.prepare('SELECT * FROM invoices WHERE id = ?').get(id) as InvoiceRecord | undefined;
      if (!existing) {
        res.status(404).json({ error: 'Invoice not found' });
        return;
      }

      const body = req.body || {};
      const now = new Date().toISOString();
      const invNo = String(body.invoice_no ?? existing.invoice_no);
      const vendorName = String(body.vendor_name ?? existing.vendor_name);
      const invoiceDate = body.invoice_date ?? existing.invoice_date;
      const dueDate = body.due_date ?? existing.due_date;
      const paymentTerms = body.payment_terms ?? existing.payment_terms;
      const bankRef = body.bank_reference ?? existing.bank_reference;
      const poNumber = body.po_number ?? existing.po_number;
      const currency = String(body.currency ?? existing.currency);

      let subtotal = Number(body.subtotal ?? existing.subtotal);
      const taxRate = Number(body.tax_rate ?? existing.tax_rate);
      let taxAmount = Number(body.tax_amount ?? existing.tax_amount);
      let totalAmount = Number(body.total_amount ?? existing.total_amount);

      if (Array.isArray(body.line_items) && body.line_items.length > 0) {
        db.prepare('DELETE FROM invoice_items WHERE invoice_id = ?').run(id);
        const ins = db.prepare(
          `INSERT INTO invoice_items (invoice_id, description, gl_account, quantity, unit_price, amount, tax_rate)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        );
        let sum = 0;
        for (const item of body.line_items) {
          const amt = roundMoney(Number(item.quantity) * Number(item.unit_price));
          sum = roundMoney(sum + amt);
          ins.run(id, item.description, item.gl_account || '6100-Operations', Number(item.quantity), Number(item.unit_price), amt, taxRate);
        }
        subtotal = sum;
        if (body.tax_amount === undefined) taxAmount = roundMoney(subtotal * (taxRate / 100));
        if (body.total_amount === undefined) totalAmount = roundMoney(subtotal + taxAmount);
      }

      db.prepare(
        `UPDATE invoices SET
          invoice_no = ?, normalized_invoice_no = ?, vendor_name = ?, invoice_date = ?,
          due_date = ?, payment_terms = ?, bank_reference = ?, po_number = ?, currency = ?,
          subtotal = ?, tax_amount = ?, tax_rate = ?, total_amount = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        invNo,
        normalizeInvoiceNo(invNo),
        vendorName,
        invoiceDate,
        dueDate,
        paymentTerms,
        bankRef,
        poNumber,
        currency,
        subtotal,
        taxAmount,
        taxRate,
        totalAmount,
        now,
        id
      );

      db.prepare(
        `INSERT INTO audit_logs (id, entity_type, entity_id, action, actor, details, previous_value, new_value, created_at)
         VALUES (?, 'invoice', ?, 'MANUAL_FIELD_CORRECTION', 'Finance Analyst', ?, ?, ?, ?)`
      ).run(
        `AUD-EDIT-${Date.now()}`,
        id,
        `Updated extracted fields on ${invNo} and re-ran deterministic audit.`,
        `${existing.vendor_name} / ₹${existing.total_amount}`,
        `${vendorName} / ₹${totalAmount}`,
        now
      );

      const analysis = analyzeInvoice(db, id, { memoryEnabled: body.memory_enabled !== false, persist: true });
      res.json(analysis.invoice);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Update failed' });
    }
  });

  // Analyze invoice (supports both /api/invoices/:invoiceId/analyze and /api/invoices/analyze)
  const handleAnalyze = async (req: express.Request, res: express.Response) => {
    try {
      const invoiceId = req.params.invoiceId || req.body?.invoice_id;
      if (!invoiceId) {
        res.status(400).json({ error: 'invoice_id is required' });
        return;
      }
      const memoryEnabled = req.body?.memory_enabled !== false;
      const analysis = analyzeInvoice(db, String(invoiceId), { memoryEnabled, persist: true });
      const aiExplanation = await generateGroundedAuditExplanation(
        analysis.invoice,
        analysis.flags,
        analysis.recalled_memories
      );
      if (aiExplanation && aiExplanation !== analysis.invoice.ai_explanation) {
        db.prepare('UPDATE invoices SET ai_explanation = ? WHERE id = ?').run(aiExplanation, invoiceId);
        analysis.invoice.ai_explanation = aiExplanation;
      }
      res.json(analysis);
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Analysis failed' });
    }
  };
  app.post('/api/invoices/:invoiceId/analyze', handleAnalyze);
  app.post('/api/invoices/analyze', handleAnalyze);

  // Flag-level Human-in-the-Loop Decision (Retains to Hindsight Memory!)
  app.post('/api/invoices/decide', async (req, res) => {
    try {
      const { invoice_id, flag_id, approved, note, reviewer = 'Meera Nair (Finance Manager)', memory_enabled = true } = req.body || {};
      if (!invoice_id || !flag_id || typeof approved !== 'boolean') {
        res.status(400).json({ error: 'invoice_id, flag_id, and boolean approved are required' });
        return;
      }

      const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoice_id) as InvoiceRecord | undefined;
      if (!invoice) {
        res.status(404).json({ error: 'Invoice not found' });
        return;
      }
      const flag = db.prepare('SELECT * FROM anomalies WHERE id = ? AND invoice_id = ?').get(flag_id, invoice_id) as
        | { id: string; kind: string; observed_value: string; category: string }
        | undefined;
      if (!flag) {
        res.status(404).json({ error: 'Anomaly flag not found' });
        return;
      }

      const now = new Date().toISOString();
      const newFlagStatus = approved ? 'approved_exception' : 'rejected_hold';
      db.prepare(
        `UPDATE anomalies SET status = ?, reviewer = ?, decision_note = ?, decided_at = ? WHERE id = ?`
      ).run(newFlagStatus, reviewer, note || (approved ? 'Approved exception' : 'Rejected and held'), now, flag_id);

      // Extract clean key value (e.g. unit price number for price, bank string for bank, etc.)
      let memoryValue = flag.observed_value;
      if (flag.kind === 'price') {
        const items = db.prepare('SELECT unit_price FROM invoice_items WHERE invoice_id = ?').all(invoice_id) as Array<{ unit_price: number }>;
        if (items[0]) memoryValue = String(roundMoney(items[0].unit_price));
      }

      const newMemory = invoice.vendor_id
        ? rememberDecision(db, {
            vendorId: invoice.vendor_id,
            vendorName: invoice.vendor_name,
            invoiceId: invoice.id,
            invoiceNo: invoice.invoice_no,
            kind: flag.kind,
            value: memoryValue,
            approved,
            note: note || (approved ? 'Verified legitimate vendor update' : 'Unauthorized change — hold payment'),
            reviewer,
          })
        : null;

      // Re-evaluate invoice with updated memory
      const analysis = analyzeInvoice(db, invoice_id, { memoryEnabled: Boolean(memory_enabled), persist: true });

      // Update invoice workflow status based on decision
      const nextStatus = !approved
        ? 'on_hold'
        : analysis.verdict === 'CLEAR_TO_PAY'
        ? 'approved'
        : invoice.status;
      db.prepare('UPDATE invoices SET status = ?, updated_at = ? WHERE id = ?').run(nextStatus, now, invoice_id);
      analysis.invoice.status = nextStatus;

      db.prepare(
        `INSERT INTO review_cases (id, invoice_id, reviewer, previous_status, new_status, action, reason, evidence, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        `RC-${Date.now()}`,
        invoice_id,
        reviewer,
        invoice.status,
        nextStatus,
        approved ? 'approve_flag' : 'reject_flag',
        note || `${approved ? 'Approved' : 'Rejected'} ${flag.category}`,
        `${flag.category}: ${flag.observed_value}`,
        now
      );

      res.json({
        ok: true,
        memory_saved: Boolean(newMemory),
        memory: newMemory,
        invoice: analysis.invoice,
        flags: analysis.flags,
        recalled_memories: analysis.recalled_memories,
        risk_score: analysis.risk_score,
        verdict: analysis.verdict,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Decision failed' });
    }
  });

  // Invoice-level Human Review Workflow
  app.post('/api/invoices/:invoiceId/review', (req, res) => {
    try {
      const invoiceId = req.params.invoiceId;
      const { action, reason, reviewer = 'Meera Nair (Finance Manager)', resolve_anomalies = false } = req.body || {};
      const validActions = ['approve', 'reject', 'hold', 'clarification', 'resolve'];
      if (!validActions.includes(action)) {
        res.status(400).json({ error: `Invalid action. Allowed: ${validActions.join(', ')}` });
        return;
      }

      const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId) as InvoiceRecord | undefined;
      if (!invoice) {
        res.status(404).json({ error: 'Invoice not found' });
        return;
      }

      const statusMap: Record<string, string> = {
        approve: 'approved',
        reject: 'rejected',
        hold: 'on_hold',
        clarification: 'needs_clarification',
        resolve: 'approved',
      };
      const newStatus = statusMap[action];
      const now = new Date().toISOString();

      db.prepare('UPDATE invoices SET status = ?, updated_at = ? WHERE id = ?').run(newStatus, now, invoiceId);

      if (resolve_anomalies || action === 'resolve' || action === 'approve') {
        db.prepare(
          `UPDATE anomalies SET status = 'resolved', reviewer = ?, decision_note = ?, decided_at = ?
           WHERE invoice_id = ? AND status = 'open'`
        ).run(reviewer, reason || `Invoice ${action}d by ${reviewer}`, now, invoiceId);
      }

      const rcId = `RC-${Date.now()}`;
      db.prepare(
        `INSERT INTO review_cases (id, invoice_id, reviewer, previous_status, new_status, action, reason, evidence, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        rcId,
        invoiceId,
        reviewer,
        invoice.status,
        newStatus,
        action,
        reason || `Reviewer set status to ${newStatus}`,
        `Risk Score ${invoice.risk_score}/100 · ${invoice.verdict}`,
        now
      );

      db.prepare(
        `INSERT INTO audit_logs (id, entity_type, entity_id, action, actor, details, previous_value, new_value, created_at)
         VALUES (?, 'invoice', ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        `AUD-REV-${Date.now()}`,
        invoiceId,
        `REVIEW_${action.toUpperCase()}`,
        reviewer,
        reason || `${reviewer} changed ${invoice.invoice_no} from ${invoice.status} to ${newStatus}`,
        invoice.status,
        newStatus,
        now
      );

      // If approved, record episodic memory for verified outcome
      if ((action === 'approve' || action === 'resolve') && invoice.vendor_id) {
        db.prepare(
          `INSERT INTO vendor_memories (
            id, vendor_id, vendor_name, memory_type, source_tag, kind, memory_key,
            memory_value, summary, verification_status, source_ref, approved, created_at, updated_at
          ) VALUES (?, ?, ?, 'episodic', 'LEARNED FROM REVIEWER', 'review_decision', ?, ?, ?, 'verified', ?, 1, ?, ?)`
        ).run(
          `MEM-EPI-REV-${Date.now()}`,
          invoice.vendor_id,
          invoice.vendor_name,
          invoice.invoice_no,
          newStatus,
          `${reviewer} approved ${invoice.invoice_no} (₹${invoice.total_amount.toLocaleString('en-IN')}): ${reason || 'Verified against records'}`,
          `Review · ${invoice.invoice_no}`,
          now,
          now
        );
      }

      const analysis = analyzeInvoice(db, invoiceId, { memoryEnabled: true, persist: true });
      res.json({ ok: true, review_case_id: rcId, invoice: { ...analysis.invoice, status: newStatus } });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Review action failed' });
    }
  });

  // Vendors List
  app.get('/api/vendors', (_req, res) => {
    const vendors = db.prepare('SELECT * FROM vendors ORDER BY total_spend DESC').all() as Array<Record<string, unknown>>;
    const alertStmt = db.prepare(
      `SELECT COUNT(*) as cnt FROM anomalies WHERE vendor_id = ? AND status = 'open'`
    );
    const enriched = vendors.map((v) => ({
      ...v,
      open_alerts: (alertStmt.get(String(v.id)) as { cnt: number }).cnt,
    }));
    res.json({ items: enriched });
  });

  // Vendor Profile Detail
  app.get('/api/vendors/:vendorId', (req, res) => {
    const vendor = db.prepare('SELECT * FROM vendors WHERE id = ?').get(req.params.vendorId);
    if (!vendor) {
      res.status(404).json({ error: 'Vendor not found' });
      return;
    }
    const invoices = db
      .prepare('SELECT * FROM invoices WHERE vendor_id = ? ORDER BY invoice_date DESC')
      .all(req.params.vendorId);
    const anomalies = db
      .prepare(
        `SELECT a.*, i.invoice_no FROM anomalies a
         JOIN invoices i ON i.id = a.invoice_id
         WHERE a.vendor_id = ? ORDER BY a.created_at DESC`
      )
      .all(req.params.vendorId);
    const memories = recallVendorMemories(db, req.params.vendorId, true);
    const priceHistory = db
      .prepare(
        `SELECT i.invoice_no, i.invoice_date, ii.description, ii.unit_price, ii.quantity, i.total_amount, i.status
         FROM invoices i
         JOIN invoice_items ii ON ii.invoice_id = i.id
         WHERE i.vendor_id = ?
         ORDER BY i.invoice_date ASC`
      )
      .all(req.params.vendorId);

    res.json({ vendor, invoices, anomalies, memories, price_history: priceHistory });
  });

  // Vendor Pricing History (supports both vendor ID and vendor Name)
  app.get('/api/vendors/:vendor/history', (req, res) => {
    const param = decodeURIComponent(req.params.vendor);
    const vendor = db
      .prepare('SELECT * FROM vendors WHERE id = ? OR LOWER(name) = LOWER(?)')
      .get(param, param) as Record<string, unknown> | undefined;

    if (!vendor) {
      res.json({ vendor: null, history: [], avg_unit_price: 0 });
      return;
    }

    const history = db
      .prepare(
        `SELECT i.id, i.invoice_no, i.invoice_date, ii.unit_price, ii.quantity, i.total_amount, i.status, i.risk_score
         FROM invoices i
         JOIN invoice_items ii ON ii.invoice_id = i.id
         WHERE i.vendor_id = ?
         ORDER BY i.invoice_date ASC, i.created_at ASC`
      )
      .all(String(vendor.id));

    res.json({
      vendor,
      avg_unit_price: vendor.avg_unit_price,
      median_unit_price: vendor.median_unit_price,
      history,
    });
  });

  // Vendor Memory
  app.get('/api/vendors/:vendorId/memory', (req, res) => {
    const memories = recallVendorMemories(db, req.params.vendorId, true);
    res.json({ items: memories });
  });

  // Hindsight Memory Explorer (All Episodic, Semantic, Procedural)
  app.get('/api/memories', (req, res) => {
    const type = req.query.type as MemoryType | undefined;
    const vendorId = req.query.vendorId ? String(req.query.vendorId) : null;
    const search = String(req.query.search || '').trim().toLowerCase();
    let rows = recallVendorMemories(db, vendorId === 'all' ? null : vendorId, true, type);
    if (search) {
      rows = rows.filter(
        (m) =>
          m.vendor_name.toLowerCase().includes(search) ||
          m.summary.toLowerCase().includes(search) ||
          m.memory_key.toLowerCase().includes(search) ||
          m.kind.toLowerCase().includes(search)
      );
    }
    res.json({ items: rows });
  });

  app.post('/api/memories/procedural', (req, res) => {
    const { vendor_id = 'GLOBAL', vendor_name = 'All Vendors (AP Policy)', rule_key, rule_value, summary, actor = 'Meera Nair (Admin)' } = req.body || {};
    if (!rule_key || !summary) {
      res.status(400).json({ error: 'rule_key and summary are required' });
      return;
    }
    const created = addProceduralMemory(db, {
      vendorId: vendor_id,
      vendorName: vendor_name,
      ruleKey: rule_key,
      ruleValue: rule_value || 'ENFORCED',
      summary,
      actor,
    });
    res.status(201).json(created);
  });

  // Anomalies list
  app.get('/api/anomalies', (req, res) => {
    const severity = String(req.query.severity || '');
    const status = String(req.query.status || '');
    const category = String(req.query.category || '');
    const search = String(req.query.search || '').trim().toLowerCase();

    let where = 'WHERE 1=1';
    const params: string[] = [];
    if (severity && severity !== 'all') {
      where += ' AND a.severity = ?';
      params.push(severity);
    }
    if (status && status !== 'all') {
      where += ' AND a.status = ?';
      params.push(status);
    }
    if (category && category !== 'all') {
      where += ' AND a.kind = ?';
      params.push(category);
    }
    if (search) {
      where += ' AND (LOWER(i.invoice_no) LIKE ? OR LOWER(i.vendor_name) LIKE ? OR LOWER(a.category) LIKE ? OR LOWER(a.explanation) LIKE ?)';
      const pat = `%${search}%`;
      params.push(pat, pat, pat, pat);
    }

    const rows = db
      .prepare(
        `SELECT a.*, i.invoice_no, i.vendor_name, i.total_amount, i.risk_score, i.verdict
         FROM anomalies a
         JOIN invoices i ON i.id = a.invoice_id
         ${where}
         ORDER BY CASE a.severity WHEN 'HIGH' THEN 0 WHEN 'MEDIUM' THEN 1 ELSE 2 END, a.created_at DESC`
      )
      .all(...params);

    res.json({ items: rows });
  });

  // Review Queue
  app.get('/api/review-queue', (_req, res) => {
    const queue = db
      .prepare(
        `SELECT i.*, (SELECT COUNT(*) FROM anomalies a WHERE a.invoice_id = i.id AND a.status = 'open') as open_flags
         FROM invoices i
         WHERE i.status IN ('pending', 'on_hold', 'needs_clarification') OR i.risk_level != 'LOW'
         ORDER BY i.risk_score DESC, i.created_at DESC`
      )
      .all();
    const cases = db
      .prepare(
        `SELECT rc.*, i.invoice_no, i.vendor_name
         FROM review_cases rc
         JOIN invoices i ON i.id = rc.invoice_id
         ORDER BY rc.created_at DESC LIMIT 30`
      )
      .all();
    res.json({ queue, recent_decisions: cases });
  });

  // 3D Vendor Intelligence Network Graph
  app.get('/api/network', (_req, res) => {
    const vendors = db.prepare('SELECT * FROM vendors').all() as Array<Record<string, unknown>>;
    const activeInvoices = db
      .prepare(
        `SELECT * FROM invoices WHERE scenario_key IS NOT NULL OR risk_level != 'LOW' ORDER BY created_at DESC LIMIT 22`
      )
      .all() as Array<Record<string, unknown>>;
    const anomalies = db.prepare(`SELECT * FROM anomalies WHERE status != 'approved_exception'`).all() as Array<Record<string, unknown>>;

    const nodes: Array<Record<string, unknown>> = [];
    const edges: Array<Record<string, unknown>> = [];

    vendors.forEach((v, idx) => {
      const angle = (idx / Math.max(1, vendors.length)) * Math.PI * 2;
      const radius = 5.5;
      nodes.push({
        id: v.id,
        type: 'vendor',
        label: v.name,
        subtitle: `${v.approved_bank_ref} · ${v.standard_payment_terms}`,
        risk_level: v.risk_tier,
        total_spend: v.total_spend,
        x: Math.cos(angle) * radius,
        y: 0.4,
        z: Math.sin(angle) * radius,
      });
    });

    // Add unknown vendor node if any
    const unknownInvs = activeInvoices.filter((i) => !i.vendor_id);
    if (unknownInvs.length > 0) {
      nodes.push({
        id: 'VND-UNKNOWN',
        type: 'vendor',
        label: String(unknownInvs[0].vendor_name),
        subtitle: 'Unverified Vendor',
        risk_level: 'HIGH',
        total_spend: unknownInvs[0].total_amount,
        x: 0,
        y: 2.2,
        z: 0,
      });
    }

    activeInvoices.forEach((inv, idx) => {
      const vId = String(inv.vendor_id || 'VND-UNKNOWN');
      const vNode = nodes.find((n) => n.id === vId);
      const vx = Number(vNode?.x || 0);
      const vz = Number(vNode?.z || 0);
      const subAngle = (idx * 1.35) % (Math.PI * 2);
      const dist = 2.1 + (idx % 3) * 0.55;
      const ix = vx + Math.cos(subAngle) * dist;
      const iz = vz + Math.sin(subAngle) * dist;
      const iy = (idx % 2 === 0 ? 1 : -1) * 0.9;

      nodes.push({
        id: inv.id,
        type: 'invoice',
        label: inv.invoice_no,
        subtitle: `₹${Number(inv.total_amount).toLocaleString('en-IN')} · Risk ${inv.risk_score}`,
        risk_level: inv.risk_level,
        verdict: inv.verdict,
        vendor_id: vId,
        x: ix,
        y: iy,
        z: iz,
      });

      edges.push({
        source: vId,
        target: inv.id,
        suspicious: inv.risk_level === 'HIGH' || inv.verdict === 'HOLD_PAYMENT',
        label: inv.verdict,
      });
    });

    for (const anom of anomalies.slice(0, 12)) {
      const invNode = nodes.find((n) => n.id === anom.invoice_id);
      if (!invNode) continue;
      const anomId = String(anom.id);
      nodes.push({
        id: anomId,
        type: 'anomaly',
        label: anom.category,
        subtitle: `${anom.severity} · ${anom.observed_value}`,
        risk_level: anom.severity,
        invoice_id: anom.invoice_id,
        x: Number(invNode.x) * 1.18,
        y: Number(invNode.y) + 1.25,
        z: Number(invNode.z) * 1.18,
      });
      edges.push({
        source: anom.invoice_id,
        target: anomId,
        suspicious: true,
        label: anom.severity,
      });
    }

    res.json({ nodes, edges });
  });

  // Conversational AI Finance Assistant (both /api/assistant/query and /api/chat)
  const handleChat = async (req: express.Request, res: express.Response) => {
    try {
      const { query, question, invoice_id, memory_enabled = true } = req.body || {};
      const userPrompt = String(query || question || '').trim();
      if (!userPrompt) {
        res.status(400).json({ error: 'query or question is required' });
        return;
      }
      const response = await answerFinanceQuestion(db, userPrompt, invoice_id || null, Boolean(memory_enabled));
      res.json(response);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Assistant query failed' });
    }
  };
  app.post('/api/assistant/query', handleChat);
  app.post('/api/chat', handleChat);

  // Audit Logs (Paginated)
  app.get('/api/audit-logs', (req, res) => {
    const search = String(req.query.search || '').trim().toLowerCase();
    const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
    const offset = Math.max(0, Number(req.query.offset || 0));

    let where = 'WHERE 1=1';
    const params: (string | number)[] = [];
    if (search) {
      where += ' AND (LOWER(action) LIKE ? OR LOWER(actor) LIKE ? OR LOWER(details) LIKE ? OR LOWER(entity_id) LIKE ?)';
      const pat = `%${search}%`;
      params.push(pat, pat, pat, pat);
    }
    const total = (db.prepare(`SELECT COUNT(*) as cnt FROM audit_logs ${where}`).get(...params) as { cnt: number }).cnt;
    const items = db
      .prepare(`SELECT * FROM audit_logs ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    res.json({ items, total, limit, offset });
  });

  // Settings (Risk Scoring Weights)
  app.get('/api/settings', (_req, res) => {
    res.json({
      risk_weights: getRiskWeights(db),
      default_weights: DEFAULT_RISK_WEIGHTS,
      gemini_configured: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'),
      groq_configured: Boolean(process.env.GROQ_API_KEY?.trim()),
      hindsight_configured: Boolean(process.env.HINDSIGHT_API_KEY?.trim()),
    });
  });

  app.put('/api/settings', (req, res) => {
    const nextWeights: RiskWeightsConfig = { ...DEFAULT_RISK_WEIGHTS, ...(req.body?.risk_weights || {}) };
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
      'risk_weights',
      JSON.stringify(nextWeights)
    );
    db.prepare(
      `INSERT INTO audit_logs (id, entity_type, entity_id, action, actor, details, previous_value, new_value, created_at)
       VALUES (?, 'settings', 'risk_weights', 'UPDATE_RISK_WEIGHTS', 'Administrator', 'Updated configurable risk scoring weights and thresholds.', NULL, ?, ?)`
    ).run(`AUD-SET-${Date.now()}`, JSON.stringify(nextWeights), new Date().toISOString());
    res.json({ ok: true, risk_weights: nextWeights });
  });

  return app;
}

async function startServer() {
  const app = createApp();

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Hindsight AP server listening on http://localhost:${PORT}`);
  });
}

// Start only when executed directly (allows importing createApp in tests)
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('server.ts')) {
  startServer();
}
