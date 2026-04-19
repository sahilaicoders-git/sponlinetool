'use client';

import { useState, useRef, useCallback, useEffect } from 'react';

/* ─────────────────────────────────────────────
   UTILITIES
───────────────────────────────────────────── */
function formatBytes(b) {
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1048576).toFixed(2) + ' MB';
}

function syntaxHighlight(json) {
  return json
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(
      /((\"(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*\"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?))/g,
      (match) => {
        if (/^"/.test(match)) {
          return match.endsWith(':')
            ? `<span class="json-key">${match}</span>`
            : `<span class="json-str">${match}</span>`;
        }
        if (/true|false/.test(match)) return `<span class="json-bool">${match}</span>`;
        if (/null/.test(match)) return `<span class="json-null">${match}</span>`;
        return `<span class="json-num">${match}</span>`;
      }
    );
}

/* ─────────────────────────────────────────────
   CSV PARSER
───────────────────────────────────────────── */
function parseCSV(text, delim) {
  const rows = [];
  let cur = '', inQ = false, rowArr = [];

  for (let i = 0; i < text.length; i++) {
    const ch = text[i], nx = text[i + 1];

    if (ch === '"') {
      if (inQ && nx === '"') { cur += '"'; i++; }
      else inQ = !inQ;
    } else if (!inQ && text.slice(i, i + delim.length) === delim) {
      rowArr.push(cur); cur = ''; i += delim.length - 1;
    } else if (!inQ && (ch === '\n' || (ch === '\r' && nx === '\n'))) {
      rowArr.push(cur); rows.push(rowArr); rowArr = []; cur = '';
      if (ch === '\r') i++;
    } else if (!inQ && ch === '\r') {
      rowArr.push(cur); rows.push(rowArr); rowArr = []; cur = '';
    } else {
      cur += ch;
    }
  }
  rowArr.push(cur);
  if (rowArr.some((c) => c !== '')) rows.push(rowArr);
  return rows;
}

function castValue(v, smartTypes) {
  if (!smartTypes) return v;
  const s = v.trim();
  if (s === '') return null;
  if (s.toLowerCase() === 'true') return true;
  if (s.toLowerCase() === 'false') return false;
  if (s.toLowerCase() === 'null' || s.toLowerCase() === 'n/a' || s === '-') return null;
  const n = Number(s);
  if (!isNaN(n) && s !== '') return n;
  return v;
}

/* ─────────────────────────────────────────────
   GSTR-1 B2B TRANSFORMER
   Converts a flat array of invoice rows into
   the exact GSTN portal B2B JSON format.
───────────────────────────────────────────── */
const MONTH_MAP = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

/** "16-Jan-26" → "16-01-2026" */
function normDate(raw) {
  if (!raw) return raw;
  const s = String(raw).trim();
  // already DD-MM-YYYY
  if (/^\d{2}-\d{2}-\d{4}$/.test(s)) return s;
  // DD-Mon-YY
  const m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (m) {
    const dd = m[1].padStart(2, '0');
    const mm = MONTH_MAP[m[2].toLowerCase()] || m[2];
    const yy = m[3].length === 2 ? '20' + m[3] : m[3];
    return `${dd}-${mm}-${yy}`;
  }
  return s;
}

/** "27-Maharashtra" → "27" */
function normPos(raw) {
  if (!raw) return raw;
  return String(raw).split('-')[0].trim();
}

/** "Regular B2B" → "R", "SEZ supplies with payment" → "SEWP", etc. */
const INV_TYP_MAP = {
  'regular b2b': 'R',
  'deemed exports': 'DE',
  'sez supplies with payment': 'SEWP',
  'sez supplies without payment': 'SEWOP',
  'intra-state supplies attracting igst': 'CBW',
};
function normInvTyp(raw) {
  if (!raw) return 'R';
  return INV_TYP_MAP[String(raw).toLowerCase().trim()] || 'R';
}

/** Build fp string "MMYYYY" from month name + FY year */
function buildFp(month, fyYear) {
  if (!month || !fyYear) return null;
  // fyYear = "2024-25", month = "Mar" → fp = "032025"
  const mm = MONTH_MAP[month.toLowerCase()] || '01';
  // determine the calendar year from FY
  const [startYear, endShort] = fyYear.split('-');
  // months Apr-Dec belong to startYear, Jan-Mar belong to start+1
  const calYear = ['01', '02', '03'].includes(mm)
    ? String(parseInt(startYear) + 1)
    : startYear;
  return `${mm}${calYear}`;
}

function round2(n) { return Math.round(n * 100) / 100; }

/** Detect whether headers match GSTR-1 B2B CSV export columns */
function isGstr1B2bCsv(headers) {
  const h = headers.map((x) => x.toLowerCase().trim());
  return h.includes('gstin/uin of recipient') && h.includes('invoice number') && h.includes('taxable value');
}

/** Transform flat rows → GSTR-1 B2B JSON */
function toGstr1B2b(rows, headers, supplierGstin, month, fyYear) {
  // Build a lookup: header name → column index
  const idx = {};
  headers.forEach((h, i) => { idx[h.trim()] = i; });

  const col = (row, name) => {
    const i = idx[name];
    return i !== undefined ? row[i] : '';
  };

  // Group by recipient GSTIN
  const ctinMap = {}; // ctin → { inv_num => inv obj }

  rows.forEach((row) => {
    const ctin = String(col(row, 'GSTIN/UIN of Recipient') || '').trim();
    if (!ctin) return;

    const inum = String(col(row, 'Invoice Number') || '').trim();
    const idt  = normDate(col(row, 'Invoice date'));
    const val  = Number(col(row, 'Invoice Value')) || 0;
    const pos  = normPos(col(row, 'Place Of Supply'));
    const rchrg = String(col(row, 'Reverse Charge') || 'N').trim();
    const invTyp = normInvTyp(col(row, 'Invoice Type'));
    const rt    = Number(col(row, 'Rate')) || 0;
    const txval = round2(Number(col(row, 'Taxable Value')) || 0);
    const csamt = round2(Number(col(row, 'Cess Amount')) || 0);
    // Derive CGST/SGST from txval × rate/2 / 100
    const taxAmt = round2(txval * rt / 200);

    if (!ctinMap[ctin]) ctinMap[ctin] = {};

    if (!ctinMap[ctin][inum]) {
      ctinMap[ctin][inum] = {
        inum,
        idt,
        val: round2(val),
        pos,
        rchrg,
        inv_typ: invTyp,
        itms: [],
      };
    }

    ctinMap[ctin][inum].itms.push({
      num: rt,          // HSN num isn't in standard export; use rate as placeholder (common pattern)
      itm_det: {
        txval,
        rt,
        csamt,
        camt: taxAmt,
        samt: taxAmt,
      },
    });
  });

  const b2b = Object.entries(ctinMap).map(([ctin, invs]) => ({
    ctin,
    inv: Object.values(invs),
  }));

  return {
    gstin: supplierGstin.trim() || '',
    fp: buildFp(month, fyYear) || '',
    version: 'GST3.2.4',
    hash: 'hash',
    b2b,
  };
}

/* ─────────────────────────────────────────────
   MAIN COMPONENT
───────────────────────────────────────────── */
export default function Home() {
  /* State */
  const [csvText, setCsvText] = useState('');
  const [jsonRaw, setJsonRaw] = useState('');
  const [jsonHtml, setJsonHtml] = useState('');
  const [delimiter, setDelimiter] = useState(',');
  const [customDelim, setCustomDelim] = useState('');
  const [outputFormat, setOutputFormat] = useState('array');
  const [indent, setIndent] = useState('2');
  const [hasHeader, setHasHeader] = useState(true);
  const [smartTypes, setSmartTypes] = useState(true);
  const [skipEmpty, setSkipEmpty] = useState(true);
  const [isDragOver, setIsDragOver] = useState(false);
  const [showDropZone, setShowDropZone] = useState(true);
  const [fileInfo, setFileInfo] = useState(null);
  const [stats, setStats] = useState(null);
  const [previewData, setPreviewData] = useState(null);
  const [progress, setProgress] = useState(0);
  const [toast, setToast] = useState({ visible: false, msg: '', color: '' });
  const [isConverting, setIsConverting] = useState(false);
  const [gstr1Mode, setGstr1Mode] = useState(false); // was auto-detected

  /* GST Metadata */
  const [supplierGstin, setSupplierGstin] = useState('');
  const [month, setMonth] = useState('');
  const [fyYear, setFyYear] = useState('');

  const fileInputRef = useRef(null);
  const autoConvertTimer = useRef(null);
  const toastTimer = useRef(null);

  /* Toast */
  const showToast = useCallback((msg, color = '') => {
    setToast({ visible: true, msg, color });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast((t) => ({ ...t, visible: false })), 2800);
  }, []);

  /* Progress */
  const setProgressVal = useCallback((pct) => {
    setProgress(pct);
    if (pct === 100) setTimeout(() => setProgress(0), 800);
  }, []);

  /* Get active delimiter */
  const getDelimiter = useCallback(() => {
    if (delimiter === 'custom') return customDelim || ',';
    if (delimiter === '\\t') return '\t';
    return delimiter;
  }, [delimiter, customDelim]);

  /* Core conversion */
  const doConvert = useCallback((csvOverride) => {
    const csv = (csvOverride ?? csvText).trim();
    if (!csv) { showToast('⚠ Paste or load a CSV first', '#ff6b6b'); return null; }

    setProgressVal(20);
    setIsConverting(true);

    try {
      const delim = getDelimiter();
      const rows = parseCSV(csv, delim);

      let filteredRows = rows;
      let skippedCount = 0;
      if (skipEmpty) {
        filteredRows = rows.filter((r) => r.some((c) => c.trim() !== ''));
        skippedCount = rows.length - filteredRows.length;
      }

      let headers = [];
      let dataRows = filteredRows;
      if (hasHeader && filteredRows.length > 0) {
        headers = filteredRows[0].map((h) => h.trim());
        dataRows = filteredRows.slice(1);
      } else if (filteredRows.length > 0) {
        headers = filteredRows[0].map((_, i) => `col_${i}`);
      }

      const indentArg = indent === '0' ? 0 : indent === 'tab' ? '\t' : parseInt(indent);

      let finalResult;
      const isGstr = isGstr1B2bCsv(headers);
      setGstr1Mode(isGstr);

      if (isGstr) {
        /* ── GSTR-1 B2B mode ── */
        if (!supplierGstin.trim()) {
          showToast('⚠ Enter Supplier GSTIN for GSTR-1 output', '#ffc107');
        }
        if (!month || !fyYear) {
          showToast('⚠ Select Month & FY Year for correct fp field', '#ffc107');
        }
        finalResult = toGstr1B2b(dataRows, headers, supplierGstin, month, fyYear);
      } else {
        /* ── Generic mode ── */
        let result;
        if (outputFormat === 'array') {
          result = dataRows.map((row) => {
            const obj = {};
            headers.forEach((h, i) => { obj[h] = castValue(row[i] !== undefined ? row[i] : '', smartTypes); });
            return obj;
          });
        } else if (outputFormat === 'object') {
          result = {};
          dataRows.forEach((row, idx) => {
            const obj = {};
            headers.forEach((h, i) => { obj[h] = castValue(row[i] !== undefined ? row[i] : '', smartTypes); });
            result[`row_${idx + 1}`] = obj;
          });
        } else {
          result = (hasHeader ? filteredRows.slice(1) : filteredRows).map((row) =>
            row.map((v) => castValue(v, smartTypes))
          );
        }

        // Wrap with meta if supplier info is provided
        finalResult = result;
        if (supplierGstin.trim() || month || fyYear) {
          finalResult = {
            meta: {
              supplier_gstin: supplierGstin.trim() || null,
              month: month || null,
              fy_year: fyYear || null,
            },
            data: result,
          };
        }
      }

      const jsonStr = JSON.stringify(finalResult, null, indentArg);

      setJsonRaw(jsonStr);
      setJsonHtml(syntaxHighlight(jsonStr));

      const dataRowCount = hasHeader ? rows.length - 1 - skippedCount : rows.length - skippedCount;
      setStats({
        rows: dataRowCount,
        cols: headers.length,
        csvSize: csv.length,
        jsonSize: jsonStr.length,
        skipped: skippedCount,
        isGstr,
      });
      setPreviewData({ headers, rows: dataRows.slice(0, 50) });
      setProgressVal(100);
      showToast(isGstr ? '✓ GSTR-1 B2B JSON ready!' : '✓ Converted successfully!', 'var(--accent)');
      setIsConverting(false);
      return jsonStr;
    } catch (err) {
      showToast('✗ Parse error: ' + err.message, 'var(--danger)');
      setProgressVal(0);
      setIsConverting(false);
      return null;
    }
  }, [csvText, getDelimiter, skipEmpty, hasHeader, outputFormat, smartTypes, indent, supplierGstin, month, fyYear, showToast, setProgressVal]);

  /* Auto-convert on settings change */
  const autoConvert = useCallback(() => {
    clearTimeout(autoConvertTimer.current);
    autoConvertTimer.current = setTimeout(() => {
      if (csvText.trim()) doConvert();
    }, 400);
  }, [csvText, doConvert]);

  /* Trigger auto-convert whenever settings change */
  useEffect(() => { autoConvert(); }, [delimiter, customDelim, outputFormat, indent, hasHeader, smartTypes, skipEmpty]); // eslint-disable-line

  /* Keyboard shortcuts */
  useEffect(() => {
    const handler = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); doConvert(); }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'C') { e.preventDefault(); copyJSON(); }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [doConvert]); // eslint-disable-line

  /* File loading */
  const loadFile = useCallback((file) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const text = e.target.result;
      const name = file.name.replace(/\.[^.]+$/, '');
      setCsvText(text);
      setFileInfo({ name: file.name, size: file.size, baseName: name });
      setShowDropZone(false);
      doConvert(text);
    };
    reader.readAsText(file);
  }, [doConvert]);

  const handleDrop = useCallback((e) => {
    e.preventDefault();
    setIsDragOver(false);
    const file = e.dataTransfer.files[0];
    if (file) loadFile(file);
  }, [loadFile]);

  const handleFileChange = useCallback((e) => {
    if (e.target.files[0]) loadFile(e.target.files[0]);
  }, [loadFile]);

  const resetFile = useCallback(() => {
    setShowDropZone(true);
    setFileInfo(null);
    setCsvText('');
    setJsonRaw('');
    setJsonHtml('');
    setStats(null);
    setPreviewData(null);
    setGstr1Mode(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, []);

  const clearAll = useCallback(() => {
    setCsvText('');
    setJsonRaw('');
    setJsonHtml('');
    setStats(null);
    setPreviewData(null);
    setGstr1Mode(false);
  }, []);

  const clearCSV = useCallback(() => {
    setCsvText('');
    setJsonRaw('');
    setJsonHtml('');
    setStats(null);
    setPreviewData(null);
    setGstr1Mode(false);
  }, []);

  /* Clipboard */
  const pasteClip = useCallback(async () => {
    try {
      const text = await navigator.clipboard.readText();
      setCsvText(text);
      showToast('📋 Pasted from clipboard');
      setTimeout(() => doConvert(text), 50);
    } catch {
      showToast('⚠ Clipboard access denied — paste manually', 'var(--warning)');
    }
  }, [showToast, doConvert]);

  const copyJSON = useCallback(async () => {
    if (!jsonRaw) { showToast('⚠ Nothing to copy', 'var(--warning)'); return; }
    try {
      await navigator.clipboard.writeText(jsonRaw);
      showToast('📋 JSON copied to clipboard!');
    } catch {
      showToast('⚠ Copy failed', 'var(--warning)');
    }
  }, [jsonRaw, showToast]);

  /* Download */
  const downloadJSON = useCallback(() => {
    let raw = jsonRaw;
    if (!raw) { raw = doConvert(); if (!raw) return; }
    const blob = new Blob([raw], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    // Build filename from metadata if available
    const nameParts = [];
    if (supplierGstin.trim()) nameParts.push(supplierGstin.trim());
    if (month) nameParts.push(month);
    if (fyYear) nameParts.push(fyYear);
    const metaName = nameParts.join('_');
    a.download = `${metaName || fileInfo?.baseName || 'output'}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(a.href);
    showToast(`⬇ Downloading ${a.download}`);
  }, [jsonRaw, doConvert, fileInfo, supplierGstin, month, fyYear, showToast]);

  /* ── RENDER ── */
  return (
    <>
      {/* Progress Bar */}
      <div id="progress-bar" style={{ width: progress + '%' }} />

      {/* Background Blobs */}
      <div className="blobs">
        <div className="blob blob-1" />
        <div className="blob blob-2" />
        <div className="blob blob-3" />
      </div>

      {/* Toast */}
      <div
        id="toast"
        className={toast.visible ? 'show' : ''}
        style={toast.color ? { borderColor: toast.color } : {}}
      >
        <span className="ti">✓</span>
        <span id="toast-msg">{toast.msg}</span>
      </div>

      <div className="wrapper">

        {/* HEADER */}
        <header>
          <div className="logo">
            <div className="logo-icon">⚡</div>
            <span>CSV<span style={{ color: 'var(--primary)' }}>→</span>JSON</span>
          </div>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
            {gstr1Mode && (
              <span className="badge" style={{ background: 'rgba(72,207,173,0.15)', borderColor: 'rgba(72,207,173,0.4)', color: 'var(--accent)' }}>
                GSTR-1 B2B MODE
              </span>
            )}
            <span className="badge">FREE · NO SIGNUP</span>
          </div>
        </header>

        {/* HERO */}
        <section className="hero">
          <div className="hero-tag"><span></span> 100% Client-Side Processing</div>
          <h1>Convert CSV to JSON<br />Instantly</h1>
          <p>Drop a CSV file or paste your data. Your files never leave the browser — completely private and secure.</p>
          <div className="hero-stats">
            <div className="stat"><div className="stat-num">∞</div><div className="stat-label">File Size</div></div>
            <div className="stat"><div className="stat-num">0ms</div><div className="stat-label">Upload Wait</div></div>
            <div className="stat"><div className="stat-num">100%</div><div className="stat-label">Private</div></div>
            <div className="stat"><div className="stat-num">Free</div><div className="stat-label">Forever</div></div>
          </div>
        </section>

        {/* GST METADATA CARD */}
        <div className="card gst-meta-bar">
          <div className="gst-meta-label">
            <span className="gst-meta-icon">🏢</span>
            <span>Supplier Details</span>
            <span className="gst-meta-hint">
              {gstr1Mode ? '✦ GSTR-1 B2B auto-detected — fill all fields' : 'Optional · Used in filename & JSON meta'}
            </span>
          </div>
          <div className="gst-meta-fields">
            <div className="opt-group">
              <label>Supplier GSTIN</label>
              <input
                id="supplierGstin"
                type="text"
                maxLength={15}
                placeholder="e.g. 27BBSPR3422F1ZF"
                value={supplierGstin}
                onChange={(e) => setSupplierGstin(e.target.value.toUpperCase())}
                style={{ width: 200, letterSpacing: '0.05em', fontFamily: 'JetBrains Mono, monospace' }}
              />
            </div>
            <div className="opt-group">
              <label>Month</label>
              <select id="gstMonth" value={month} onChange={(e) => setMonth(e.target.value)}>
                <option value="">— Select —</option>
                {['Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec','Jan','Feb','Mar'].map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            </div>
            <div className="opt-group">
              <label>FY Year</label>
              <select id="gstFyYear" value={fyYear} onChange={(e) => setFyYear(e.target.value)}>
                <option value="">— Select —</option>
                {(() => {
                  const years = [];
                  for (let y = 2022; y <= 2030; y++) years.push(`${y}-${String(y + 1).slice(2)}`);
                  return years.map((y) => <option key={y} value={y}>{y}</option>);
                })()}
              </select>
            </div>
            {(supplierGstin || month || fyYear) && (
              <button
                className="btn btn-ghost"
                style={{ alignSelf: 'flex-end' }}
                onClick={() => { setSupplierGstin(''); setMonth(''); setFyYear(''); }}
                title="Clear supplier details"
              >
                ✕ Clear
              </button>
            )}
          </div>
          {(supplierGstin || month || fyYear) && (
            <div className="gst-meta-preview">
              📄 Output file: <strong>{[supplierGstin.trim(), month, fyYear].filter(Boolean).join('_') || 'output'}.json</strong>
            </div>
          )}
        </div>

        {/* OPTIONS BAR — hidden in GSTR-1 mode since output format is fixed */}
        {!gstr1Mode && (
          <div className="card options-bar">
            <div className="opt-group">
              <label>Delimiter</label>
              <select id="delimiter" value={delimiter} onChange={(e) => { setDelimiter(e.target.value); }}>
                <option value=",">Comma ( , )</option>
                <option value=";">Semicolon ( ; )</option>
                <option value="\\t">Tab ( ↹ )</option>
                <option value="|">Pipe ( | )</option>
                <option value="custom">Custom…</option>
              </select>
            </div>
            {delimiter === 'custom' && (
              <div className="opt-group">
                <label>Custom Delimiter</label>
                <input
                  type="text"
                  id="custom-delimiter"
                  maxLength={3}
                  placeholder="e.g. ~"
                  style={{ width: 80 }}
                  value={customDelim}
                  onChange={(e) => setCustomDelim(e.target.value)}
                />
              </div>
            )}
            <div className="opt-group">
              <label>Output Format</label>
              <select id="outputFormat" value={outputFormat} onChange={(e) => setOutputFormat(e.target.value)}>
                <option value="array">Array of Objects</option>
                <option value="object">Object (keyed by row)</option>
                <option value="values">Array of Arrays</option>
              </select>
            </div>
            <div className="opt-group">
              <label>Indent</label>
              <select id="indent" value={indent} onChange={(e) => setIndent(e.target.value)}>
                <option value="2">2 Spaces</option>
                <option value="4">4 Spaces</option>
                <option value="tab">Tab</option>
                <option value="0">Minified</option>
              </select>
            </div>
            <div className="opt-group" style={{ justifyContent: 'flex-end', flex: 1 }}>
              <label>&nbsp;</label>
              <div className="toggle-row">
                <label className="toggle-item" title="Use first row as header keys">
                  <input type="checkbox" id="hasHeader" checked={hasHeader} onChange={(e) => setHasHeader(e.target.checked)} /> First row as headers
                </label>
                <label className="toggle-item" title="Try to parse numbers, booleans, and null">
                  <input type="checkbox" id="smartTypes" checked={smartTypes} onChange={(e) => setSmartTypes(e.target.checked)} /> Smart types
                </label>
                <label className="toggle-item" title="Skip rows that are completely empty">
                  <input type="checkbox" id="skipEmpty" checked={skipEmpty} onChange={(e) => setSkipEmpty(e.target.checked)} /> Skip empty rows
                </label>
              </div>
            </div>
          </div>
        )}

        {/* GSTR-1 MODE BANNER */}
        {gstr1Mode && (
          <div className="card gstr1-banner">
            <span className="gstr1-banner-icon">🇮🇳</span>
            <div>
              <div className="gstr1-banner-title">GSTR-1 B2B Format Detected</div>
              <div className="gstr1-banner-sub">
                Invoices are automatically grouped by recipient GSTIN · Dates normalised · CGST/SGST calculated from taxable value × rate
              </div>
            </div>
          </div>
        )}

        {/* DROP ZONE */}
        {showDropZone && (
          <div
            className={`drop-zone card${isDragOver ? ' drag-over' : ''}`}
            id="dropZone"
            onDragOver={(e) => { e.preventDefault(); setIsDragOver(true); }}
            onDragLeave={() => setIsDragOver(false)}
            onDrop={handleDrop}
          >
            <input
              type="file"
              accept=".csv,.tsv,.txt"
              id="fileInput"
              ref={fileInputRef}
              onChange={handleFileChange}
            />
            <div className="drop-icon">📂</div>
            <h3>Drop your CSV file here</h3>
            <p>or click to browse from your computer</p>
            <div className="formats">
              <span className="fmt-tag">.csv</span>
              <span className="fmt-tag">.tsv</span>
              <span className="fmt-tag">.txt</span>
              <span className="fmt-tag">paste text</span>
            </div>
          </div>
        )}

        {/* ACTION BAR */}
        {!showDropZone && fileInfo && (
          <div className="card action-bar" id="actionBar">
            <span>
              <span className="file-chip">
                📄 {fileInfo.name} ({formatBytes(fileInfo.size)})
                <button onClick={resetFile}>✕</button>
              </span>
            </span>
            <button
              className={`btn btn-primary${isConverting ? ' converting' : ''}`}
              id="convertBtn"
              onClick={() => doConvert()}
            >
              {isConverting ? '⚙ Converting…' : '⚡ Convert'}
            </button>
            <div className="action-bar-right">
              <button className="btn btn-ghost" onClick={clearAll}>🗑 Clear</button>
            </div>
          </div>
        )}

        {/* STATS ROW */}
        {stats && (
          <div className="card stats-row" id="statsRow">
            <div className="stat-chip">Rows <strong id="s-rows">{stats.rows.toLocaleString()}</strong></div>
            <div className="stat-chip sep">|</div>
            <div className="stat-chip">Columns <strong id="s-cols">{stats.cols.toLocaleString()}</strong></div>
            <div className="stat-chip sep">|</div>
            <div className="stat-chip">CSV Size <strong id="s-csv">{formatBytes(stats.csvSize)}</strong></div>
            <div className="stat-chip sep">|</div>
            <div className="stat-chip">JSON Size <strong id="s-json">{formatBytes(stats.jsonSize)}</strong></div>
            <div className="stat-chip sep">|</div>
            <div className="stat-chip">Skipped <strong id="s-skip">{stats.skipped.toLocaleString()}</strong></div>
          </div>
        )}

        {/* EDITOR GRID */}
        <div className="editor-grid">
          {/* CSV INPUT */}
          <div className="card panel">
            <div className="panel-header">
              <div className="panel-title">
                <span className="dot dot-csv" /> CSV Input
              </div>
              <div className="panel-actions">
                <button className="btn btn-ghost" onClick={pasteClip} title="Paste from clipboard">📋 Paste</button>
                <button className="btn btn-ghost" onClick={clearCSV} title="Clear CSV">✕</button>
              </div>
            </div>
            <textarea
              id="csvInput"
              placeholder={`Paste your CSV data here…\n\nname,age,city\nAlice,30,Mumbai\nBob,25,Delhi`}
              value={csvText}
              onChange={(e) => {
                setCsvText(e.target.value);
                clearTimeout(autoConvertTimer.current);
                autoConvertTimer.current = setTimeout(() => {
                  if (e.target.value.trim()) doConvert(e.target.value);
                }, 400);
              }}
            />
          </div>

          {/* JSON OUTPUT */}
          <div className="card panel">
            <div className="panel-header">
              <div className="panel-title">
                <span className="dot dot-json" /> JSON Output
                {gstr1Mode && <span style={{ marginLeft: 6, fontSize: '0.7rem', color: 'var(--accent)', fontWeight: 700 }}>GSTR-1</span>}
              </div>
              <div className="panel-actions">
                <button className="btn btn-ghost" id="copyBtn" onClick={copyJSON} title="Copy JSON">📋 Copy</button>
                <button className="btn btn-success" id="downloadBtn" onClick={downloadJSON} title="Download JSON">⬇ Download</button>
              </div>
            </div>
            <div className="json-output" id="jsonOutput">
              {!jsonHtml ? (
                <div className="empty-state" id="emptyState">
                  <div className="ei">{'{ }'}</div>
                  <div>Your JSON will appear here</div>
                </div>
              ) : (
                <pre
                  id="jsonPre"
                  dangerouslySetInnerHTML={{ __html: jsonHtml }}
                />
              )}
            </div>
          </div>
        </div>

        {/* TABLE PREVIEW */}
        {previewData && (
          <details className="card preview-section" id="previewSection">
            <summary>📊 Data Preview</summary>
            <div className="table-wrap">
              <table id="previewTable">
                <thead>
                  <tr>
                    <th>#</th>
                    {previewData.headers.map((h, i) => <th key={i}>{h}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {previewData.rows.map((row, i) => (
                    <tr key={i}>
                      <td className="row-num">{i + 1}</td>
                      {previewData.headers.map((_, j) => (
                        <td key={j} title={String(row[j] ?? '')}>
                          {String(row[j] ?? '')}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        )}

        {/* FOOTER */}
        <footer>
          Built with <span>❤</span> · Runs 100% in your browser · No data sent to any server
        </footer>

      </div>
    </>
  );
}
