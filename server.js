import express from 'express';
import multer  from 'multer';
import path    from 'path';
import fs      from 'fs';
import basicAuth from 'express-basic-auth';
import { Low } from 'lowdb';
import { JSONFile } from 'lowdb/node';
import { fileURLToPath } from 'url';
import { randomBytes } from 'crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app  = express();
const PORT = process.env.PORT || 3000;

// ── Config ────────────────────────────────────────────────────────────────────
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'magnusson2026';
const UPLOAD_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ── Database (lowdb) ──────────────────────────────────────────────────────────
const adapter = new JSONFile(path.join(__dirname, 'db.json'));
const db = new Low(adapter, { submissions: [] });
await db.read();

// ── File storage ──────────────────────────────────────────────────────────────
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    if (!req.submissionId) req.submissionId = 'SUB-' + Date.now() + '-' + randomBytes(3).toString('hex').toUpperCase();
    const dir = path.join(UPLOAD_DIR, req.submissionId);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    cb(null, file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_'));
  }
});
const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    (ext === '.pdf' || ext === '.xml') ? cb(null, true) : cb(new Error('Only PDF and XML files are accepted'));
  },
  limits: { fileSize: 20 * 1024 * 1024 }
});

// ── Middleware ─────────────────────────────────────────────────────────────────
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// ── Supplier routes ────────────────────────────────────────────────────────────
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.post('/api/submit', upload.fields([{ name: 'pdf', maxCount: 1 }, { name: 'xml', maxCount: 1 }]), async (req, res) => {
  try {
    const { company, rfc, email, ref, doc_type, notes } = req.body;
    if (!company || !rfc || !email) return res.status(400).json({ error: 'Missing required fields' });

    const pdfFile = req.files?.pdf?.[0]?.filename || null;
    const xmlFile = req.files?.xml?.[0]?.filename || null;
    if (doc_type !== 'xml' && !pdfFile) return res.status(400).json({ error: 'PDF file required' });
    if (doc_type !== 'pdf' && !xmlFile) return res.status(400).json({ error: 'XML file required' });

    const submission = {
      id: req.submissionId,
      company, rfc, email,
      ref: ref || '',
      doc_type: doc_type || 'both',
      pdf_file: pdfFile,
      xml_file: xmlFile,
      notes: notes || '',
      status: 'pending',
      review_note: '',
      created_at: new Date().toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' })
    };

    db.data.submissions.unshift(submission);
    await db.write();
    res.json({ success: true, id: submission.id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/status', async (req, res) => {
  await db.read();
  const { id, email } = req.query;
  if (!id && !email) return res.status(400).json({ error: 'Provide id or email' });
  let rows = id
    ? db.data.submissions.filter(s => s.id === id)
    : db.data.submissions.filter(s => s.email === email);
  res.json(rows.map(r => ({
    id: r.id, company: r.company, status: r.status, review_note: r.review_note,
    created_at: r.created_at, ref: r.ref, pdf: !!r.pdf_file, xml: !!r.xml_file
  })));
});

// ── Admin routes ────────────────────────────────────────────────────────────────
const adminAuth = basicAuth({ users: { [ADMIN_USER]: ADMIN_PASS }, challenge: true, realm: 'Magnusson Admin' });

app.get('/admin', adminAuth, (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

app.get('/api/admin/submissions', adminAuth, async (req, res) => {
  await db.read();
  const { status, search } = req.query;
  let rows = db.data.submissions;
  if (status) rows = rows.filter(r => r.status === status);
  if (search) {
    const s = search.toLowerCase();
    rows = rows.filter(r => [r.company,r.rfc,r.ref,r.id].some(f => (f||'').toLowerCase().includes(s)));
  }
  res.json(rows);
});

app.patch('/api/admin/submissions/:id', adminAuth, async (req, res) => {
  await db.read();
  const { status, review_note } = req.body;
  const valid = ['pending','review','approved','rejected'];
  if (!valid.includes(status)) return res.status(400).json({ error: 'Invalid status' });
  const s = db.data.submissions.find(r => r.id === req.params.id);
  if (!s) return res.status(404).json({ error: 'Not found' });
  s.status = status;
  s.review_note = review_note || '';
  await db.write();
  res.json({ success: true });
});

app.get('/api/admin/download/:id/:type', adminAuth, (req, res) => {
  const row = db.data.submissions.find(r => r.id === req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  const fname = req.params.type === 'pdf' ? row.pdf_file : row.xml_file;
  if (!fname) return res.status(404).json({ error: 'File not found' });
  res.download(path.join(UPLOAD_DIR, row.id, fname));
});

app.get('/api/admin/stats', adminAuth, async (req, res) => {
  await db.read();
  const s = db.data.submissions;
  res.json({
    total:    s.length,
    pending:  s.filter(r => r.status === 'pending' || r.status === 'review').length,
    approved: s.filter(r => r.status === 'approved').length,
    rejected: s.filter(r => r.status === 'rejected').length
  });
});

app.listen(PORT, () => console.log(`Supplier portal running at http://localhost:${PORT}`));
