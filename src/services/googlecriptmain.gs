/***** CONFIG (UNIFIED: PO + RGP + ZIP + DORI) *****/
const SPREADSHEET_ID      = '1hy43mDxXtGVq4jeMV_NxX25Q7tnX55NnplN7eqpT74k';
const RGP_SPREADSHEET_ID  = '1BZ-ufmxeqa9XdU-jkuIgeNxHvhnYKjWj4UpnI3bHJKo';
const DORI_SPREADSHEET_ID = '1LjwZqU26F0xwL1tEyps8txsM1qS8LLUuE-sy_4CQK6k';
const ZIP_SPREADSHEET_ID  = '16mifNw0WMIlnZ1XRHsuH_8kVUm_6Y1O3uVsoM-Hjppo';

/** 👉 Over-Receiving notification recipients (edit me) **/
const OVER_RECEIVE_EMAILS = [
    'paras.goyal.it@gmail.com',
    // 'store@example.com',
];

/* =========================
 * PO SHEETS
 * ========================= */
const PO_SHEET_MAIN = 'PO_Main';
const PO_HEADERS_MAIN = [
    'PO #', 'Supplier', 'Order Date', 'Order Time', 'Expected Date', 'Expected Time',
    'Lead Time (ms)', 'Lead Time (human)', 'Supervisor', 'Total Amount',
    'Status', 'Gate In At', 'Received At', 'Created At', 'Updated At',
    'REQUISITION RAISED BY', 'PREPARED BY', 'AUTHORIZED BY', 'Remarks'
];

const PO_SHEET_ITEMS = 'PO_Items';
const PO_HEADERS_ITEMS = [
    'PO #', 'Line #', 'Department', 'Description', 'UOM', 'Qty', 'Rate', 'Amount', 'Created At'
];

/** ✅ Receipts sheet to store line-wise receiving entries */
const PO_SHEET_RECEIPTS = 'PO_Receipts';
const PO_HEADERS_RECEIPTS = [
    'Timestamp', 'PO #', 'Line #', 'Ordered Qty', 'Received Qty', 'Delta (+over/-short)', 'Name', 'Latitude', 'Longitude', 'UserAgent'
];

const PO_SHEET_LOGS = 'PO_Logs';
const PO_HEADERS_LOGS = [
    'Timestamp', 'Type', 'PO #', 'StatusAfter', 'Name', 'Latitude', 'Longitude', 'Remarks', 'UserAgent'
];

/** ✅ ENHANCED: Lot tracking sheets with detailed information */
const PO_SHEET_LOT_MASTER = 'PO_Lot_Master';
const PO_HEADERS_LOT_MASTER = [
    'Lot No', 'Supplier', 'Material Description', 'UOM', 'Total Quantity', 'Remaining Quantity',
    'Manufacture Date', 'Expiry Date', 'Batch No', 'QC Status', 'Storage Location',
    'Created At', 'Updated At'
];

const PO_SHEET_LOT_PO_MAPPING = 'PO_Lot_PO_Mapping';
const PO_HEADERS_LOT_PO_MAPPING = [
    'PO #', 'Line #', 'Lot No', 'Qty As Per Lot', 'Unit Rate', 'Amount', 'Department',
    'Item Description', 'UOM', 'Planned Receipt Date', 'Created At', 'Updated At'
];

const PO_SHEET_LOT_RECEIVING = 'PO_Lot_Receiving';
const PO_HEADERS_LOT_RECEIVING = [
    'Timestamp', 'Receipt ID', 'PO #', 'Line #', 'Lot No', 'Received Qty', 'Unit Rate', 'Amount',
    'QC Checked By', 'QC Status', 'Storage Location', 'Remarks',
    'Name', 'Latitude', 'Longitude', 'UserAgent'
];

const PO_SHEET_LOT_HISTORY = 'PO_Lot_History';
const PO_HEADERS_LOT_HISTORY = [
    'Timestamp', 'Lot No', 'Transaction Type', 'PO #', 'Line #', 'Quantity', 'Balance Quantity',
    'Reference', 'Remarks', 'Name', 'Location'
];

const PO_SHEET_ITEM_MASTER = 'PO_Item_Master';
const PO_HEADERS_ITEM_MASTER = [
    'Item Code', 'Department', 'Item Name', 'UOM', 'Rate', 'Created At'
];

const PO_SHEET_SUPPLIER_MASTER = 'PO_Supplier_Master';
const PO_HEADERS_SUPPLIER_MASTER = [
    'Supplier Code', 'Supplier Name', 'Created At'
];

/***** UTILS *****/
function _ss() { return SpreadsheetApp.openById(SPREADSHEET_ID); }

function _getOrCreateSheet(name, headers) {
    const ss = _ss();
    let sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    const first = sh.getRange(1, 1, 1, Math.max(headers.length, sh.getLastColumn() || 1)).getValues()[0] || [];
    if ((first.filter(Boolean).length === 0) || first.length < headers.length) {
        sh.getRange(1, 1, 1, headers.length).setValues([headers]);
    }
    return sh;
}

function _poSheetMain() { return _getOrCreateSheet(PO_SHEET_MAIN, PO_HEADERS_MAIN); }
function _poSheetItems() { return _getOrCreateSheet(PO_SHEET_ITEMS, PO_HEADERS_ITEMS); }
function _poSheetLogs() { return _getOrCreateSheet(PO_SHEET_LOGS, PO_HEADERS_LOGS); }
function _poSheetReceipts() { return _getOrCreateSheet(PO_SHEET_RECEIPTS, PO_HEADERS_RECEIPTS); }

/** ✅ ENHANCED: Lot tracking sheets */
function _poSheetLotMaster() { return _getOrCreateSheet(PO_SHEET_LOT_MASTER, PO_HEADERS_LOT_MASTER); }
function _poSheetLotPOMapping() { return _getOrCreateSheet(PO_SHEET_LOT_PO_MAPPING, PO_HEADERS_LOT_PO_MAPPING); }
function _poSheetLotReceiving() { return _getOrCreateSheet(PO_SHEET_LOT_RECEIVING, PO_HEADERS_LOT_RECEIVING); }
function _poSheetLotHistory() { return _getOrCreateSheet(PO_SHEET_LOT_HISTORY, PO_HEADERS_LOT_HISTORY); }
function _poSheetItemMaster() { return _getOrCreateSheet(PO_SHEET_ITEM_MASTER, PO_HEADERS_ITEM_MASTER); }
function _poSheetSupplierMaster() { return _getOrCreateSheet(PO_SHEET_SUPPLIER_MASTER, PO_HEADERS_SUPPLIER_MASTER); }

function _poHeaders(sh) {
    const lastCol = sh.getLastColumn() || PO_HEADERS_MAIN.length;
    return sh.getRange(1, 1, 1, lastCol).getValues()[0].map(String);
}

function _colIndex(headers, name) { const i = headers.indexOf(name); if (i < 0) throw new Error('Unknown col ' + name); return i + 1; }

function _now() { return new Date(); }
function _numOrBlank(v) { if (v === undefined || v === null || v === '') return ''; const n = Number(v); return isFinite(n) ? n : ''; }
function _fmtDate(d) { return Utilities.formatDate(new Date(d), Session.getScriptTimeZone(), 'yyyy-MM-dd'); }
function _todayStr() { return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd'); }
function _generateReceiptId() { return 'REC-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmmss') + '-' + Math.random().toString(36).substr(2, 5).toUpperCase(); }

function _findLastRowByPo(sh, headers, poNo) {
    const a = sh.getDataRange().getValues();
    const idx = _colIndex(headers, 'PO #') - 1;
    const target = String(poNo).trim().toUpperCase();
    const rawTarget = target.replace(/^PO[-/]?/i, '');
    const prefixedTarget = 'PO-' + rawTarget;
    let row = -1;
    for (let i = 1; i < a.length; i++) {
        const val = String(a[i][idx] || '').trim().toUpperCase();
        const rawVal = val.replace(/^PO[-/]?/i, '');
        if (val === target || val === prefixedTarget || (rawTarget && rawVal === rawTarget)) {
            row = i + 1;
        }
    }
    return row;
}

function _latestPoGateTimestamp(poNo) {
    const sh = _poSheetLogs();
    const a = sh.getDataRange().getValues();
    let latest = null;
    for (let i = 1; i < a.length; i++) {
        const rowPo = String(a[i][2]).trim().toUpperCase();
        const rowType = String(a[i][1]).trim().toUpperCase();
        if (rowType === 'GATE IN' && rowPo === String(poNo).trim().toUpperCase()) {
            const ts = a[i][0];
            const d = (ts instanceof Date) ? ts : new Date(ts);
            if (!isNaN(d) && (!latest || d > latest)) latest = d;
        }
    }
    return latest;
}

function _json(obj) {
    return ContentService.createTextOutput(JSON.stringify(obj))
        .setMimeType(ContentService.MimeType.JSON);
}

/** ✅ Helpers to read PO items */
function _getPoItems(poNo) {
    const sh = _poSheetItems();
    const a = sh.getDataRange().getValues();
    const hdrs = _poHeaders(sh);
    const ixPo = _colIndex(hdrs, 'PO #') - 1;
    const ixLine = _colIndex(hdrs, 'Line #') - 1;
    const ixDept = _colIndex(hdrs, 'Department') - 1;
    const ixDesc = _colIndex(hdrs, 'Description') - 1;
    const ixUom = _colIndex(hdrs, 'UOM') - 1;
    const ixQty = _colIndex(hdrs, 'Qty') - 1;
    const ixRate = _colIndex(hdrs, 'Rate') - 1;
    const ixAmt = _colIndex(hdrs, 'Amount') - 1;

    const out = [];
    for (let i = 1; i < a.length; i++) {
        if (String(a[i][ixPo]).trim().toUpperCase() === String(poNo).trim().toUpperCase()) {
            out.push({
                line: Number(a[i][ixLine] || 0),
                department: String(a[i][ixDept] || ''),
                description: String(a[i][ixDesc] || ''),
                uom: String(a[i][ixUom] || ''),
                orderedQty: Number(a[i][ixQty] || 0),
                rate: Number(a[i][ixRate] || 0),
                amount: Number(a[i][ixAmt] || 0)
            });
        }
    }
    out.sort((x, y) => x.line - y.line);
    return out;
}

/** ✅ ENHANCED: Get lot information for a PO line with detailed data */
function _getLotInfoForPoLine(poNo, lineNo) {
    const sh = _poSheetLotPOMapping();
    const a = sh.getDataRange().getValues();
    const hdrs = _poHeaders(sh);
    const ixPo = _colIndex(hdrs, 'PO #') - 1;
    const ixLine = _colIndex(hdrs, 'Line #') - 1;
    const ixLot = _colIndex(hdrs, 'Lot No') - 1;
    const ixQty = _colIndex(hdrs, 'Qty As Per Lot') - 1;
    const ixRate = _colIndex(hdrs, 'Unit Rate') - 1;
    const ixAmt = _colIndex(hdrs, 'Amount') - 1;
    const ixDept = _colIndex(hdrs, 'Department') - 1;
    const ixDesc = _colIndex(hdrs, 'Item Description') - 1;
    const ixUom = _colIndex(hdrs, 'UOM') - 1;
    const ixDate = _colIndex(hdrs, 'Planned Receipt Date') - 1;

    const lots = [];
    for (let i = 1; i < a.length; i++) {
        if (String(a[i][ixPo]).trim().toUpperCase() === String(poNo).trim().toUpperCase() &&
            Number(a[i][ixLine]) === Number(lineNo)) {
            lots.push({
                lotNo: String(a[i][ixLot] || ''),
                qtyAsPerLot: Number(a[i][ixQty] || 0),
                unitRate: Number(a[i][ixRate] || 0),
                amount: Number(a[i][ixAmt] || 0),
                department: String(a[i][ixDept] || ''),
                description: String(a[i][ixDesc] || ''),
                uom: String(a[i][ixUom] || ''),
                plannedReceiptDate: String(a[i][ixDate] || '')
            });
        }
    }
    return lots;
}

/** ✅ ENHANCED: Update lot master with detailed information */
function _updateLotMaster(lotNo, lotData) {
    if (!lotNo) return;

    const sh = _poSheetLotMaster();
    const data = sh.getDataRange().getValues();
    const now = _now();

    // Check if lot already exists
    let found = false;
    for (let i = 1; i < data.length; i++) {
        if (String(data[i][0]).trim().toUpperCase() === String(lotNo).trim().toUpperCase()) {
            // Update existing lot
            if (lotData.supplier !== undefined) sh.getRange(i + 1, 2).setValue(lotData.supplier);
            if (lotData.materialDescription !== undefined) sh.getRange(i + 1, 3).setValue(lotData.materialDescription);
            if (lotData.uom !== undefined) sh.getRange(i + 1, 4).setValue(lotData.uom);
            if (lotData.totalQuantity !== undefined) sh.getRange(i + 1, 5).setValue(lotData.totalQuantity);
            if (lotData.remainingQuantity !== undefined) sh.getRange(i + 1, 6).setValue(lotData.remainingQuantity);
            if (lotData.manufactureDate !== undefined) sh.getRange(i + 1, 7).setValue(lotData.manufactureDate);
            if (lotData.expiryDate !== undefined) sh.getRange(i + 1, 8).setValue(lotData.expiryDate);
            if (lotData.batchNo !== undefined) sh.getRange(i + 1, 9).setValue(lotData.batchNo);
            if (lotData.qcStatus !== undefined) sh.getRange(i + 1, 10).setValue(lotData.qcStatus);
            if (lotData.storageLocation !== undefined) sh.getRange(i + 1, 11).setValue(lotData.storageLocation);
            sh.getRange(i + 1, 13).setValue(now); // Updated At
            found = true;
            break;
        }
    }

    if (!found) {
        // Add new lot with detailed information
        sh.appendRow([
            lotNo,
            lotData.supplier || '',
            lotData.materialDescription || '',
            lotData.uom || '',
            lotData.totalQuantity || 0,
            lotData.remainingQuantity || lotData.totalQuantity || 0,
            lotData.manufactureDate || '',
            lotData.expiryDate || '',
            lotData.batchNo || '',
            lotData.qcStatus || 'PENDING',
            lotData.storageLocation || '',
            now, // Created At
            now  // Updated At
        ]);
    }
}

/** ✅ NEW: Add lot history entry */
function _addLotHistory(lotNo, transactionType, poNo, lineNo, quantity, balanceQuantity, reference, remarks, name, location) {
    const sh = _poSheetLotHistory();
    sh.appendRow([
        _now(),
        lotNo,
        transactionType,
        poNo || '',
        lineNo || '',
        quantity,
        balanceQuantity,
        reference || '',
        remarks || '',
        name || '',
        location || ''
    ]);
}

/** ✅ NEW: Get current lot balance */
function _getLotBalance(lotNo) {
    const sh = _poSheetLotMaster();
    const data = sh.getDataRange().getValues();

    for (let i = 1; i < data.length; i++) {
        if (String(data[i][0]).trim().toUpperCase() === String(lotNo).trim().toUpperCase()) {
            return Number(data[i][5] || 0); // Remaining Quantity
        }
    }
    return 0;
}

/** ✅ NEW: Get lot details */
function _getLotDetails(lotNo) {
    const sh = _poSheetLotMaster();
    const data = sh.getDataRange().getValues();
    const hdrs = _poHeaders(sh);

    for (let i = 1; i < data.length; i++) {
        if (String(data[i][0]).trim().toUpperCase() === String(lotNo).trim().toUpperCase()) {
            const lot = {};
            hdrs.forEach((h, idx) => {
                lot[h] = data[i][idx];
            });
            return lot;
        }
    }
    return null;
}

/***** UI *****/
function _css() {
    return `
    <style>
      :root{ --bg:#0b1220; --card:#fff; --text:#0f172a; --muted:#6b7280; --stroke:#e5e7eb;
             --brand:#2563eb; --ok:#0e9f6e; --danger:#b91c1c; --warning:#f59e0b; }
      *{box-sizing:border-box} html,body{margin:0;padding:0}
      body{font-family:system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#0f172a;background:#0b1220;min-height:100vh;padding:28px 20px 40px;}
      .wrap{max-width:960px;margin:0 auto}
      .brand{display:flex;align-items:center;gap:12px;color:#e5e7eb;margin:4px 0 18px;}
      .brand .logo{width:36px;height:36px;border-radius:10px;background:linear-gradient(135deg,#2563eb,#7c3aed);display:grid;place-items:center;color:white;}
      .brand .brand-text{display:flex;flex-direction:column;line-height:1}
      .brand .brand-text strong{font-weight:800;letter-spacing:.2px}
      .brand .brand-text .sub{font-size:.84rem;color:#cbd5e1;margin-top:3px}
      .card{background:#fff;border:1px solid var(--stroke);border-radius:14px;box-shadow:0 8px 30px rgba(0,0,0,.06);padding:20px;}
      h1{margin:.2rem 0 1rem;font-size:1.4rem}
      p{margin:.35rem 0 .85rem}
      .muted{color:var(--muted);font-size:.95rem}
      .pill{display:inline-block;padding:6px 10px;border-radius:999px;background:#eef2ff;color:#3730a3;font-weight:600}
      .pill.warning{background:#fef3c7;color:#92400e}
      .pill.danger{background:#fee2e2;color:#991b1b}
      .pill.ok{background:#d1fae5;color:#065f46}
      .danger{color:var(--danger)} .ok{color:var(--ok)} .warning{color:var(--warning)}
      input,select,textarea{width:100%;padding:10px;border:1px solid var(--stroke);border-radius:10px;font-size:1rem;outline:none;margin-bottom:12px}
      input:focus,select:focus,textarea:focus{border-color:#c7d2fe; box-shadow:0 0 0 4px rgba(37,99,235,.12)}
      button{background:linear-gradient(135deg,#2563eb,#7c3aed);color:#fff;border:none;border-radius:12px;padding:12px 18px;font-weight:700;cursor:pointer;margin-right:8px}
      button[disabled]{opacity:.55;cursor:not-allowed}
      button.secondary{background:#e5e7eb;color:#374151}
      .actions{display:flex;gap:10px;align-items:center;margin-top:12px}
      code{background:#f3f4f6;border:1px solid #e5e7eb;border-radius:6px;padding:2px 6px;}
      table{width:100%;border-collapse:separate;border-spacing:0;margin-top:12px;border:1px solid var(--stroke);border-radius:12px;overflow:hidden}
      th,td{padding:10px 12px;border-bottom:1px solid var(--stroke);font-size:.95rem;text-align:left}
      th{background:#f8fafc;font-weight:700}
      tbody tr:last-child td{border-bottom:none}
      .qty{max-width:120px}
      .right{text-align:right}
      .note{font-size:.88rem;color:#475569;margin-top:8px}
      .lot-info{background:#f8fafc;border-radius:8px;padding:12px;margin:8px 0}
      .lot-info h4{margin:0 0 8px 0;font-size:1rem}
      .form-group{margin-bottom:16px}
      label{display:block;margin-bottom:6px;font-weight:600}
      .required:after{content:" *";color:var(--danger)}
    </style>
  `;
}

function _brandBar(title = 'PO') {
    return `
    <div class="brand">
      <div class="logo" aria-hidden="true">📦</div>
      <div class="brand-text">
        <strong>${title}</strong>
        <span class="sub">Gate In & Receiving</span>
      </div>
    </div>
  `;
}

function _scaffold(body, title = 'PO') {
    return HtmlService.createHtmlOutput(`
    <html><head>
      <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=0">
      ${_css()}
    </head><body>
      <div class="wrap">
        ${_brandBar(title)}
        ${body}
        <div style="margin-top:16px;text-align:center">
          <a href="https://www.google.com" style="color:#c7d2fe;text-decoration:none">Close</a>
        </div>
      </div>
    </body></html>
  `);
}

/***** PO FORMS *****/
function _poGateFormHTML(poNo) {
    const base = ScriptApp.getService().getUrl();
    return _scaffold(`
    <div class="card">
      <h1>PO <span class="pill">GATE IN</span></h1>
      <p class="muted">Confirm <b>Gate In</b> for <span class="pill">${poNo}</span></p>
      <form id="f" method="POST" action="${base}?action=gate&do=submit">
        <input type="hidden" name="po" value="${poNo}">
        <input type="hidden" id="lat" name="lat"><input type="hidden" id="lng" name="lng">
        <div class="form-group">
          <label class="required">Scanned by (Name)</label>
          <input name="name" required placeholder="Enter your name">
        </div>
        <div class="actions">
          <button type="submit">Confirm Gate In</button>
          <span class="muted" id="geo">Capturing location…</span>
        </div>
      </form>
    </div>
    <script>
      (function(){
        const f = document.getElementById('f');
        if(navigator.geolocation){
          navigator.geolocation.getCurrentPosition(function(pos){
            f.lat.value = pos.coords.latitude; f.lng.value = pos.coords.longitude;
            document.getElementById('geo').textContent = "Location captured.";
          }, function(){
            document.getElementById('geo').textConxtent = "Location not allowed. You can still submit.";
          }, {enableHighAccuracy:true, timeout:8000});
        }
      })();
    </script>
  `, 'PO');
}

/** ✅ ENHANCED: Receiving form with lot tracking and additional fields */
function _poReceiveFormHTML(poNo, gateOkToday) {
    const base = ScriptApp.getService().getUrl();
    if (!gateOkToday) {
        return _scaffold(`
      <div class="card">
        <h1 class="danger">Receiving Not Allowed</h1>
        <p>PO <span class="pill">${poNo}</span> has not been scanned for <b>Gate In</b> today.</p>
        <p class="muted">Please perform <b>Gate In</b> today at the gate, then proceed with <b>Receiving</b>.</p>
      </div>
    `, 'PO');
    }

    const items = _getPoItems(poNo);
    if (!items.length) {
        return _scaffold(`
      <div class="card">
        <h1>PO <span class="pill">RECEIVING</span></h1>
        <p>No PO items found for <b>${poNo}</b>. Add items first, then try again.</p>
      </div>
    `, 'PO');
    }

    // Get lot information for each line
    const itemsWithLots = items.map(it => {
        const lots = _getLotInfoForPoLine(poNo, it.line);
        return { ...it, lots };
    });

    const rowsHtml = itemsWithLots.map(it => {
        const firstLotNo = it.lots.length > 0 ? it.lots[0].lotNo : '';
        const lotLabel = it.lots.length > 0
            ? it.lots.map(l => l.lotNo).join(', ')
            : '—';

        return `
    <tr>
      <td class="right">${it.line}</td>
      <td>
        <strong>${it.description}</strong>
        <div class="muted">Dept: ${it.department || '—'}</div>
      </td>
      <td>${lotLabel}</td>
      <td>${it.uom}</td>
      <td class="right">
        <strong>${it.orderedQty}</strong>
        <input type="hidden" name="rcv_${it.line}" value="${it.orderedQty}">
        <input type="hidden" name="lot_${it.line}" value="${firstLotNo}">
      </td>
    </tr>
  `}).join('');

    return _scaffold(`
    <div class="card">
      <h1>Material Received <span class="pill">VERIFICATION</span></h1>
      <p class="muted">Ordered materials for PO <span class="pill">${poNo}</span></p>
      <form id="f" method="POST" action="${base}?action=receive&do=submit">
        <input type="hidden" name="po" value="${poNo}">
        <input type="hidden" id="lat" name="lat"><input type="hidden" id="lng" name="lng">

        <table>
          <thead>
            <tr>
              <th class="right">Line #</th>
              <th>Material / Description</th>
              <th>Lot No.</th>
              <th>UOM</th>
              <th class="right">Ordered Qty</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>

        <div class="form-group" style="margin-top: 18px;">
          <label class="required">Enter Your Name</label>
          <input name="name" required placeholder="Enter your name" autofocus>
        </div>

        <div class="actions">
          <button type="submit">Confirm &amp; Submit Receiving</button>
          <span class="muted" id="geo">Capturing location…</span>
        </div>
      </form>
    </div>
    <script>
      (function(){
        const f = document.getElementById('f');
        if(navigator.geolocation){
          navigator.geolocation.getCurrentPosition(function(pos){
            f.lat.value = pos.coords.latitude; f.lng.value = pos.coords.longitude;
            document.getElementById('geo').textContent = "Location captured.";
          }, function(){
            document.getElementById('geo').textContent = "Location not allowed. You can still submit.";
          }, {enableHighAccuracy:true, timeout:8000});
        }
      })();
    </script>
  `, 'PO');
}

/** ✅ NEW: Lot inquiry form */
function _lotInquiryFormHTML() {
    const base = ScriptApp.getService().getUrl();
    return _scaffold(`
    <div class="card">
      <h1>🔍 <span class="pill">LOT INQUIRY</span></h1>
      <p class="muted">Check lot details and transaction history</p>
      <form id="inquiryForm" method="GET" action="${base}">
        <input type="hidden" name="action" value="lotinquiry">
        <div class="form-group">
          <label class="required">Lot Number</label>
          <input name="lotno" required placeholder="Enter lot number">
        </div>
        <div class="actions">
          <button type="submit">Check Lot</button>
        </div>
      </form>
      <div id="result" style="margin-top:20px"></div>
    </div>
  `, 'Lot Inquiry');
}

/** ✅ NEW: Lot inquiry results */
function _lotInquiryResultsHTML(lotNo) {
    const lotDetails = _getLotDetails(lotNo);
    if (!lotDetails) {
        return _scaffold(`
      <div class="card">
        <h1>🔍 <span class="pill">LOT INQUIRY</span></h1>
        <p class="danger">Lot <b>${lotNo}</b> not found.</p>
        <button onclick="window.history.back()">Back to Search</button>
      </div>
    `, 'Lot Inquiry');
    }

    // Get lot history
    const sh = _poSheetLotHistory();
    const data = sh.getDataRange().getValues();
    const hdrs = _poHeaders(sh);
    const history = [];

    for (let i = 1; i < data.length; i++) {
        if (String(data[i][1]).trim().toUpperCase() === String(lotNo).trim().toUpperCase()) {
            const entry = {};
            hdrs.forEach((h, idx) => {
                entry[h] = data[i][idx];
            });
            history.push(entry);
        }
    }

    const historyHtml = history.length ? history.map(entry => `
    <tr>
      <td>${Utilities.formatDate(entry.Timestamp, Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm')}</td>
      <td><span class="pill ${entry['Transaction Type'] === 'RECEIVED' ? 'ok' : 'warning'}">${entry['Transaction Type']}</span></td>
      <td>${entry['PO #'] || '-'}</td>
      <td>${entry['Line #'] || '-'}</td>
      <td class="right">${entry.Quantity}</td>
      <td class="right">${entry['Balance Quantity']}</td>
      <td>${entry.Reference || '-'}</td>
      <td>${entry.Remarks || '-'}</td>
    </tr>
  `).join('') : `<tr><td colspan="8" class="muted" style="text-align:center">No transaction history found</td></tr>`;

    return _scaffold(`
    <div class="card">
      <h1>🔍 <span class="pill">LOT INQUIRY</span></h1>
      <div class="lot-info">
        <h3>${lotNo}</h3>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:12px">
          <div><strong>Supplier:</strong> ${lotDetails.Supplier || '-'}</div>
          <div><strong>Material:</strong> ${lotDetails['Material Description'] || '-'}</div>
          <div><strong>UOM:</strong> ${lotDetails.UOM || '-'}</div>
          <div><strong>Total Qty:</strong> ${lotDetails['Total Quantity'] || 0}</div>
          <div><strong>Remaining Qty:</strong> <span class="${lotDetails['Remaining Quantity'] > 0 ? 'ok' : 'danger'}">${lotDetails['Remaining Quantity'] || 0}</span></div>
          <div><strong>QC Status:</strong> <span class="pill ${lotDetails['QC Status'] === 'APPROVED' ? 'ok' : lotDetails['QC Status'] === 'REJECTED' ? 'danger' : 'warning'}">${lotDetails['QC Status'] || 'PENDING'}</span></div>
          <div><strong>Storage:</strong> ${lotDetails['Storage Location'] || '-'}</div>
          <div><strong>Batch No:</strong> ${lotDetails['Batch No'] || '-'}</div>
        </div>
      </div>

      <h3 style="margin-top:24px">Transaction History</h3>
      <div style="max-height:400px;overflow-y:auto">
        <table>
          <thead>
            <tr>
              <th>Timestamp</th>
              <th>Type</th>
              <th>PO #</th>
              <th>Line #</th>
              <th>Quantity</th>
              <th>Balance</th>
              <th>Reference</th>
              <th>Remarks</th>
            </tr>
          </thead>
          <tbody>${historyHtml}</tbody>
        </table>
      </div>
      
      <div class="actions" style="margin-top:16px">
        <button onclick="window.history.back()">Back to Search</button>
        <button class="secondary" onclick="window.print()">Print Report</button>
      </div>
    </div>
  `, 'Lot Inquiry');
}

/***** CREATE / SUBMIT (PO only) - ENHANCED FOR DETAILED LOT DATA *****/
function doPost(e) {
    const lock = LockService.getScriptLock();
    try {
        lock.waitLock(30000);

        const action = String(e.parameter.action || e.parameter.mode || '').toLowerCase();
        const doing = String(e.parameter.do || '').toLowerCase();
        const docTypeParam = String(e.parameter.docType || '').toUpperCase();

        // Unified MaterialScan sync for RGP, ZIP, DORI (via URL params)
        if (action === 'materialscan_sync' || docTypeParam === 'RGP' || docTypeParam === 'ZIP' || docTypeParam === 'DORI' || docTypeParam === 'ZIP_PO' || docTypeParam === 'DORI_PO') {
            return _handleMaterialScanSync(e);
        }

        // HTML / JSON form submissions
        if (action === 'gate' && doing === 'submit') return _handlePoGateSubmit(e);
        if (action === 'store' && doing === 'submit') return _handlePoStoreSubmit(e);
        if (action === 'receive' && doing === 'submit') return _handleEnhancedPoReceiveSubmit(e);

        // ✅ Handle material_received from React component or MaterialScan app
        if (action === 'material_received' && doing === 'submit') return _handleMaterialReceived(e);

        // JSON payload from PurchaseOrderForm.jsx or MaterialScan backend → save to sheets
        const dataStr = (e.parameter && e.parameter.data) || (e.postData && e.postData.contents) || '{}';
        const p = JSON.parse(dataStr || '{}');

        if (p.action === 'materialscan_sync' || p.docType === 'RGP' || p.docType === 'ZIP' || p.docType === 'DORI' || p.docType === 'ZIP_PO' || p.docType === 'DORI_PO') {
            return _handleMaterialScanSync(e, p);
        }
        if (p.action === 'gate') return _handlePoGateSubmit(e, p);
        if (p.action === 'store') return _handlePoStoreSubmit(e, p);
        if (p.action === 'material_received') return _handleMaterialReceived(e, p);

        // ✅ Handle Standardized Item & Department Master (PO_Item_Master)
        if (p.action === 'addSheet1Item' || p.action === 'addSheet1Department' || p.action === 'updateSheet1Item') {
            return _handleAddSheet1Catalog(p);
        }

        // ✅ Handle Standardized Supplier Master (PO_Supplier_Master)
        if (p.action === 'addSupplierMaster') {
            return _handleAddSupplierMaster(p);
        }

        const poNo = String(p?.meta?.poNumber || '').trim();
        if (!poNo) throw new Error('Missing meta.poNumber');

        const shMain = _poSheetMain();
        const shItems = _poSheetItems();
        const shLotMapping = _poSheetLotPOMapping();
        const now = _now();

        // Items (without lot data)
        const rows = Array.isArray(p.rows) ? p.rows : [];
        if (rows.length) {
            const out = rows.map((r, i) => ([
                poNo, i + 1,
                String(r.department || ''), String(r.description || ''),
                String(r.uom || ''), Number(r.qty || 0), Number(r.rate || 0), Number(r.amount || 0), now
            ]));
            shItems.getRange(shItems.getLastRow() + 1, 1, out.length, PO_HEADERS_ITEMS.length).setValues(out);

            // ✅ ENHANCED: Save detailed lot mappings to separate sheet and update lot master
            rows.forEach((r, i) => {
                if (r.lotNo && r.lotNo.trim()) {
                    // Save to PO-Lot mapping
                    shLotMapping.appendRow([
                        poNo,
                        i + 1,
                        String(r.lotNo).trim(),
                        Number(r.qtyAsPerLot || 0),
                        Number(r.rate || 0),
                        Number(r.amount || 0),
                        String(r.department || ''),
                        String(r.description || ''),
                        String(r.uom || ''),
                        String(r.plannedReceiptDate || ''),
                        now,
                        now
                    ]);

                    // ✅ ENHANCED: Update lot master with detailed information
                    _updateLotMaster(String(r.lotNo).trim(), {
                        supplier: String(p?.supplierName || ''),
                        materialDescription: String(r.description || ''),
                        uom: String(r.uom || ''),
                        totalQuantity: Number(r.qtyAsPerLot || 0),
                        manufactureDate: String(r.manufactureDate || ''),
                        expiryDate: String(r.expiryDate || ''),
                        batchNo: String(r.batchNo || ''),
                        storageLocation: String(r.storageLocation || '')
                    });

                    // ✅ NEW: Add lot history entry for creation
                    _addLotHistory(
                        String(r.lotNo).trim(),
                        'LOT_CREATED',
                        poNo,
                        i + 1,
                        Number(r.qtyAsPerLot || 0),
                        Number(r.qtyAsPerLot || 0),
                        `PO: ${poNo}`,
                        'Lot created from PO',
                        String(p?.meta?.supervisorName || 'System'),
                        'System'
                    );
                }
            });
        }

        // Header - UPDATED with new fields
        const hdrs = _poHeaders(shMain);
        const totalsGross = Number(p?.totals?.gross || 0);
        const dataObj = {
            'PO #': poNo,
            'Supplier': String(p?.supplierName || ''),
            'Order Date': String(p?.meta?.orderDate || ''),
            'Order Time': String(p?.meta?.orderTime || ''),
            'Expected Date': String(p?.meta?.expectedDate || ''),
            'Expected Time': String(p?.meta?.expectedTime || ''),
            'Lead Time (ms)': _numOrBlank(p?.meta?.leadTimeMs),
            'Lead Time (human)': String(p?.meta?.leadTimeHuman || ''),
            'Supervisor': String(p?.meta?.supervisorName || ''),
            'Total Amount': _numOrBlank(totalsGross),
            'Status': 'Draft',
            'Gate In At': '',
            'Received At': '',
            'Created At': now,
            'Updated At': now,
            'REQUISITION RAISED BY': String(p?.meta?.requisitionRaisedBy || ''),
            'PREPARED BY': String(p?.meta?.preparedBy || ''),
            'AUTHORIZED BY': String(p?.meta?.approvedBy || ''),
            'Remarks': String(p?.meta?.remarks || '')
        };

        const row = hdrs.map(h => (h in dataObj ? dataObj[h] : ''));
        _appendOrUpdateByPo(shMain, hdrs, poNo, row);

        const baseUrl = ScriptApp.getService().getUrl();
        return _json({ ok: true, poNumber: poNo, baseUrl });

    } catch (err) {
        return _json({ ok: false, error: String(err) });
    } finally {
        try { lock.releaseLock(); } catch (e) { }
    }
}

// Insert or overwrite header row by PO #
function _appendOrUpdateByPo(sh, hdrs, poNo, rowVals) {
    const r = _findLastRowByPo(sh, hdrs, poNo);
    if (r === -1) {
        sh.appendRow(rowVals);
    } else {
        sh.getRange(r, 1, 1, hdrs.length).setValues([rowVals]);
    }
}

/***** PO HTML & APP HANDLERS *****/
function _mergeParams(e, bodyObj) {
    let bodyJson = bodyObj || {};
    if (!bodyObj) {
        try {
            if (e.postData && e.postData.contents && String(e.postData.contents).trim().startsWith('{')) {
                bodyJson = JSON.parse(e.postData.contents);
            }
        } catch (_) { }
    }
    return Object.assign({}, bodyJson, (e && e.parameter) ? e.parameter : {});
}

function _handlePoGateSubmit(e, bodyObj) {
    const p = _mergeParams(e, bodyObj);
    const poNo = String(p.po || '').trim();
    const name = String(p.name || '').trim();
    const lat = p.lat ? Number(p.lat) : '';
    const lng = p.lng ? Number(p.lng) : '';
    const isJson = String(p.format || '').toLowerCase() === 'json';
    if (!poNo) return isJson ? _json({ ok: false, error: 'Missing PO number' }) : _scaffold('<div class="card danger">Missing PO number</div>', 'PO');
    if (!name) return isJson ? _json({ ok: false, error: 'Name is required' }) : _scaffold('<div class="card danger">Name is required</div>', 'PO');

    const sh = _poSheetMain();
    const hdrs = _poHeaders(sh);
    const row = _findLastRowByPo(sh, hdrs, poNo);
    if (row === -1) return isJson ? _json({ ok: false, error: 'PO not found: ' + poNo }) : _scaffold(`<div class="card danger">PO not found: <b>${poNo}</b></div>`, 'PO');

    const idxStatus = _colIndex(hdrs, 'Status');
    const idxGate = _colIndex(hdrs, 'Gate In At');
    const idxUpd = _colIndex(hdrs, 'Updated At');

    const now = _now();
    sh.getRange(row, idxStatus).setValue('Gate In');
    sh.getRange(row, idxGate).setValue(now);
    sh.getRange(row, idxUpd).setValue(now);

    _poSheetLogs().appendRow([now, 'GATE IN', poNo, 'Gate In', name, lat, lng, String(p.note || ''), String(p.userAgent || p['user-agent'] || '')]);

    if (isJson) {
        return _json({ ok: true, docType: 'PO', poNumber: poNo, status: 'Gate In' });
    }

    return _scaffold(`
    <div class="card ok">
      <h1>Gate In Recorded</h1>
      <p>Thank you! <b>Gate In</b> for PO <b>${poNo}</b> has been recorded. Receiving is now enabled for today.</p>
      <p class="muted">By: <b>${name}</b>${lat && lng ? ` • Location: ${lat.toFixed(5)}, ${lng.toFixed(5)}` : ''}</p>
    </div>
  `, 'PO');
}

function _handlePoStoreSubmit(e, bodyObj) {
    const p = _mergeParams(e, bodyObj);
    const poNo = String(p.po || '').trim();
    const name = String(p.name || '').trim();
    const userAgent = String(p.userAgent || p['user-agent'] || 'MaterialScanApp');
    if (!poNo) return _json({ ok: false, error: 'Missing PO number' });
    if (!name) return _json({ ok: false, error: 'Name is required' });

    const sh = _poSheetMain();
    const hdrs = _poHeaders(sh);
    const row = _findLastRowByPo(sh, hdrs, poNo);
    if (row === -1) return _json({ ok: false, error: 'PO not found: ' + poNo });

    const now = _now();
    sh.getRange(row, _colIndex(hdrs, 'Status')).setValue('In Store');
    sh.getRange(row, _colIndex(hdrs, 'Updated At')).setValue(now);
    _poSheetLogs().appendRow([now, 'STORE IN', poNo, 'In Store', name, '', '', String(p.note || 'Store inward scan'), userAgent]);

    return _json({ ok: true, docType: 'PO', poNumber: poNo, status: 'In Store' });
}

/** ✅ ENHANCED: Handle line-wise receiving with detailed lot tracking */
function _handleEnhancedPoReceiveSubmit(e) {
    const poNo = e.parameter.po;
    const name = String(e.parameter.name || '').trim();
    const lat = e.parameter.lat ? Number(e.parameter.lat) : '';
    const lng = e.parameter.lng ? Number(e.parameter.lng) : '';
    const qcCheckedBy = e.parameter.qcCheckedBy || '';
    const storageLocation = e.parameter.storageLocation || '';
    const remarks = e.parameter.remarks || '';

    if (!poNo) return _scaffold('<div class="card danger">Missing PO number</div>', 'PO');
    if (!name) return _scaffold('<div class="card danger">Name is required</div>', 'PO');

    const latestGate = _latestPoGateTimestamp(poNo);
    if (!latestGate || _fmtDate(latestGate) !== _todayStr()) {
        return _poReceiveFormHTML(poNo, false);
    }

    // Read items & submitted quantities
    const items = _getPoItems(poNo);
    if (!items.length) {
        return _scaffold(`<div class="card danger">No items found for PO <b>${poNo}</b>.</div>`, 'PO');
    }

    // Parse posted inputs of the form rcv_<line> and lot_<line>
    const receivedMap = {};
    const lotMap = {};

    Object.keys(e.parameter || {}).forEach(k => {
        if (k && k.indexOf('rcv_') === 0) {
            const lineStr = k.substring(4);
            const line = Number(lineStr);
            let val = e.parameter[k];
            if (Array.isArray(val)) val = val[0];
            const qty = Number(val || 0);
            if (isFinite(qty) && line > 0) receivedMap[line] = qty;
        }
        if (k && k.indexOf('lot_') === 0) {
            const lineStr = k.substring(4);
            const line = Number(lineStr);
            let val = e.parameter[k];
            if (Array.isArray(val)) val = val[0];
            if (line > 0) lotMap[line] = String(val || '').trim();
        }
    });

    const now = _now();
    const receiptsSh = _poSheetReceipts();
    const lotReceivingSh = _poSheetLotReceiving();
    const userAgent = String(e?.parameter?.['user-agent'] || '');

    const overages = [];
    const appendRows = [];
    const receiptId = _generateReceiptId();

    items.forEach(it => {
        const rcv = Number(receivedMap[it.line] || 0);
        const ord = Number(it.orderedQty || 0);
        const delta = rcv - ord;
        const lotNo = lotMap[it.line] || '';

        appendRows.push([now, poNo, it.line, ord, rcv, delta, name, lat, lng, userAgent]);

        // ✅ ENHANCED: Record detailed lot receiving information
        if (lotNo && rcv > 0) {
            const amount = rcv * (it.rate || 0);
            lotReceivingSh.appendRow([
                now,
                receiptId,
                poNo,
                it.line,
                lotNo,
                rcv,
                it.rate || 0,
                amount,
                qcCheckedBy,
                'RECEIVED',
                storageLocation,
                remarks,
                name,
                lat,
                lng,
                userAgent
            ]);

            // ✅ UPDATE: Update lot master balance and add history
            const currentBalance = _getLotBalance(lotNo);
            const newBalance = currentBalance + rcv;

            _updateLotMaster(lotNo, {
                remainingQuantity: newBalance,
                qcStatus: qcCheckedBy ? 'APPROVED' : 'RECEIVED',
                storageLocation: storageLocation || undefined
            });

            _addLotHistory(
                lotNo,
                'RECEIVED',
                poNo,
                it.line,
                rcv,
                newBalance,
                `Receipt: ${receiptId}`,
                `Received against PO ${poNo}`,
                name,
                `${lat},${lng}`
            );
        }

        if (delta > 0) {
            overages.push({
                line: it.line,
                description: it.description,
                uom: it.uom,
                ordered: ord,
                received: rcv,
                overBy: delta,
                lotNo: lotNo
            });
        }
    });

    if (appendRows.length) {
        receiptsSh.getRange(receiptsSh.getLastRow() + 1, 1, appendRows.length, PO_HEADERS_RECEIPTS.length).setValues(appendRows);
    }

    // Update PO header as Received
    const sh = _poSheetMain();
    const hdrs = _poHeaders(sh);
    const row = _findLastRowByPo(sh, hdrs, poNo);
    if (row === -1) return _scaffold(`<div class="card danger">PO not found: <b>${poNo}</b></div>`, 'PO');

    const idxStatus = _colIndex(hdrs, 'Status');
    const idxRecv = _colIndex(hdrs, 'Received At');
    const idxUpd = _colIndex(hdrs, 'Updated At');

    sh.getRange(row, idxStatus).setValue('Received');
    sh.getRange(row, idxRecv).setValue(now);
    sh.getRange(row, idxUpd).setValue(now);

    _poSheetLogs().appendRow([now, 'RECEIVING', poNo, 'Received', name, lat, lng, overages.length ? 'Over-receive occurred' : '', userAgent]);

    // Email notifications for over-receive (enhanced with lot info)
    if (overages.length && OVER_RECEIVE_EMAILS.length) {
        try {
            const subject = `Over-Receiving Alert • ${poNo} • ${overages.length} line(s)`;
            const lines = overages.map(o => `• Line ${o.line} — ${o.description} [${o.uom}] ${o.lotNo ? `• Lot: ${o.lotNo}` : ''}
  Ordered: ${o.ordered}
  Received: ${o.received}
  Over by: +${o.overBy}`).join('\n\n');

            const body = [
                `Dear Team,`,
                ``,
                `Over-receiving was recorded against PO ${poNo} on ${_fmtDate(now)} by ${name}.`,
                ``,
                lines,
                ``,
                `Receipt ID: ${receiptId}`,
                `Location: ${lat && lng ? (lat.toFixed(5) + ', ' + lng.toFixed(5)) : 'N/A'}`,
                `QC Checked By: ${qcCheckedBy || 'N/A'}`,
                `Storage Location: ${storageLocation || 'N/A'}`,
                `Submitted from: ${userAgent || 'N/A'}`,
                ``,
                `— PO System`
            ].join('\n');

            OVER_RECEIVE_EMAILS.forEach(email => {
                MailApp.sendEmail({ to: email, subject, body });
            });
        } catch (err) {
            // Also write a log entry if email failed
            _poSheetLogs().appendRow([_now(), 'EMAIL_ERROR', poNo, '', name, lat, lng, String(err), userAgent]);
        }
    }

    // Confirmation UI
    const receivedSummaryHtml = items.map(it => {
        const rcv = Number(receivedMap[it.line] || 0);
        const lotNo = lotMap[it.line] || '';
        return `<li><b>${it.description}</b> — ${rcv} ${it.uom}${lotNo ? ` (Lot: <b>${lotNo}</b>)` : ''}</li>`;
    }).join('');

    return _scaffold(`
    <div class="card ok" style="border-left: 5px solid #059669;">
      <h1 style="color: #065f46;">✅ Material Received Successfully!</h1>
      <p>PO <b>${poNo}</b> has been verified and recorded in Google Sheet as <b>Received</b>.</p>
      <div style="background: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 8px; padding: 12px 14px; margin: 12px 0;">
        <div><b>Receipt ID:</b> ${receiptId}</div>
        <div><b>Received By:</b> ${name}</div>
        <div><b>Date &amp; Time:</b> ${_fmtDate(now)}</div>
        ${lat && lng ? `<div><b>Location:</b> ${lat.toFixed(5)}, ${lng.toFixed(5)}</div>` : ''}
      </div>
      <div style="margin-top: 10px;">
        <strong>Ordered Materials Recorded:</strong>
        <ul style="margin: 6px 0 0 18px; padding: 0;">${receivedSummaryHtml}</ul>
      </div>
    </div>
  `, 'Material Received');
}

/** ✅ NEW: Handle material received from React component */
function _handleMaterialReceived(e, bodyObj) {
    const p = _mergeParams(e, bodyObj);
    const poNo = String(p.po || '').trim();
    const name = String(p.name || '').trim();
    const lat = p.lat ? Number(p.lat) : '';
    const lng = p.lng ? Number(p.lng) : '';
    const userAgent = String(p.userAgent || p['user-agent'] || '');
    const nextStatus = String(p.status || '').trim() === 'Half Received' ? 'Half Received' : 'Received';

    if (!poNo) return _json({ ok: false, error: 'Missing PO number' });
    if (!name) return _json({ ok: false, error: 'Name is required' });

    const sh = _poSheetMain();
    const hdrs = _poHeaders(sh);
    const row = _findLastRowByPo(sh, hdrs, poNo);

    if (row === -1) {
        return _json({ ok: false, error: `PO ${poNo} not found` });
    }

    const idxStatus = _colIndex(hdrs, 'Status');
    const idxRecv = _colIndex(hdrs, 'Received At');
    const idxUpd = _colIndex(hdrs, 'Updated At');

    // Check if already received when trying to close again
    const currentStatus = sh.getRange(row, idxStatus).getValue();
    if (currentStatus === 'Received' && nextStatus === 'Received' && String(p.format || '').toLowerCase() !== 'json') {
        return _json({ ok: false, error: `PO ${poNo} has already been marked as Received` });
    }

    const now = _now();

    // Update PO header
    sh.getRange(row, idxStatus).setValue(nextStatus);
    sh.getRange(row, idxRecv).setValue(now);
    sh.getRange(row, idxUpd).setValue(now);

    // Log the receiving action
    _poSheetLogs().appendRow([
        now,
        'RECEIVING',
        poNo,
        nextStatus,
        name,
        lat,
        lng,
        String(p.note || 'Material received via MaterialScan'),
        userAgent
    ]);

    // Send email notification if needed
    if (OVER_RECEIVE_EMAILS && OVER_RECEIVE_EMAILS.length) {
        try {
            const subject = `Material Received • ${poNo}`;
            const body = [
                `Dear Team,`,
                ``,
                `Material has been received against PO ${poNo} on ${_fmtDate(now)} by ${name}.`,
                ``,
                `Received Time: ${now}`,
                `Location: ${lat && lng ? (lat.toFixed(5) + ', ' + lng.toFixed(5)) : 'N/A'}`,
                `Submitted from: ${userAgent || 'N/A'}`,
                ``,
                `— PO System`
            ].join('\n');

            OVER_RECEIVE_EMAILS.forEach(email => {
                MailApp.sendEmail({ to: email, subject, body });
            });
        } catch (err) {
            // Log email error but don't fail the request
            console.error('Email error:', err);
            _poSheetLogs().appendRow([_now(), 'EMAIL_ERROR', poNo, '', name, lat, lng, String(err), userAgent]);
        }
    }

    return _json({
        ok: true,
        message: `Material Received recorded successfully for PO ${poNo}`,
        poNumber: poNo,
        receivedAt: now
    });
}

/***** PUBLIC (GET) *****/
function doGet(e) {
    try {
        const actionRaw = e.parameter.action || e.parameter.mode || '';
        const action = String(actionRaw).toLowerCase();

        if (action === 'ping') {
            return _json({ ok: true, version: 'UNIFIED_V2', sheets: ['PO', 'RGP', 'ZIP', 'DORI'] });
        }

        if (action === 'materialscan_sync' && String(e.parameter.do || '').toLowerCase() === 'submit') {
            return _handleMaterialScanSync(e);
        }

        if (action === 'gate') {
            const poNo = String(e.parameter.po || '').trim();
            if (!poNo) return _scaffold('<div class="card danger">⚠️ Missing PO number.</div>', 'PO');
            const sh = _poSheetMain(); const hdrs = _poHeaders(sh);
            const row = _findLastRowByPo(sh, hdrs, poNo);
            if (row === -1) return _scaffold('<div class="card danger">❌ PO not found: <b>' + poNo + '</b></div>', 'PO');
            return _poGateFormHTML(poNo);
        }

        if (action === 'receive') {
            const poNo = String(e.parameter.po || '').trim();
            if (!poNo) return _scaffold('<div class="card danger">⚠️ Missing PO number.</div>', 'PO');
            const lastGate = _latestPoGateTimestamp(poNo);
            const gateOkToday = !!lastGate && _fmtDate(lastGate) === _todayStr();
            return _poReceiveFormHTML(poNo, gateOkToday);
        }

        if (action === 'status') {
            const poNo = String(e.parameter.po || '').trim();
            if (!poNo) return _json({ ok: false, error: 'Missing po' });
            const sh = _poSheetMain(); const hdrs = _poHeaders(sh);
            const row = _findLastRowByPo(sh, hdrs, poNo);
            if (row === -1) return _json({ ok: false, error: 'Not found' });
            const vals = sh.getRange(row, 1, 1, hdrs.length).getValues()[0];
            const obj = {}; hdrs.forEach((h, i) => obj[h] = vals[i]);
            return _json({ ok: true, data: obj });
        }

        if (action === 'lotinquiry') {
            const lotNo = String(e.parameter.lotno || '').trim();
            if (lotNo) {
                return _lotInquiryResultsHTML(lotNo);
            }
            return _lotInquiryFormHTML();
        }

        // Default landing
        return _scaffold(`
      <div class="card">
        <h1>PO Web App</h1>
        <p class="muted">Use QR links for <b>Gate In</b> and <b>Receiving</b> against a PO.</p>
        <ul class="muted">
          <li>Gate In: <code>?action=gate&po=PO-...</code></li>
          <li>Receiving: <code>?action=receive&po=PO-...</code></li>
          <li>Status JSON: <code>?action=status&po=PO-...</code></li>
          <li>Lot Inquiry: <code>?action=lotinquiry</code></li>
        </ul>
        <div class="actions">
          <button onclick="window.location='?action=lotinquiry'">🔍 Lot Inquiry</button>
        </div>
      </div>
    `, 'PO');

    } catch (err) {
        return _scaffold('<div class="card danger">❗Error: ' + String(err) + '</div>', 'PO');
    }
}

/** ✅ NEW: Menu function for Google Sheets */
function onOpen() {
    const ui = SpreadsheetApp.getUi();
    ui.createMenu('📦 PO System')
        .addItem('Open PO Dashboard', 'showSidebar')
        .addSeparator()
        .addItem('Sync All Sheets', 'syncAllSheets')
        .addToUi();
}

function showSidebar() {
    const html = HtmlService.createHtmlOutput(`
    <div style="padding:20px">
      <h2>📦 PO System</h2>
      <p>Manage Purchase Orders and Lot Tracking</p>
      <button onclick="google.script.run.syncAllSheets()" style="width:100%;padding:10px;margin:5px 0">Sync Sheets</button>
      <button onclick="window.open('${ScriptApp.getService().getUrl()}', '_blank')" style="width:100%;padding:10px;margin:5px 0">Open Web App</button>
    </div>
  `).setTitle('PO System').setWidth(300);
    SpreadsheetApp.getUi().showSidebar(html);
}

function syncAllSheets() {
    try {
        _poSheetMain();
        _poSheetItems();
        _poSheetReceipts();
        _poSheetLogs();
        _poSheetLotMaster();
        _poSheetLotPOMapping();
        _poSheetLotReceiving();
        _poSheetLotHistory();
        _poSheetItemMaster();
        _poSheetSupplierMaster();
        SpreadsheetApp.getUi().alert('✅ All sheets synced successfully!');
    } catch (error) {
        SpreadsheetApp.getUi().alert('❌ Error syncing sheets: ' + error.toString());
    }
}

/***** STANDARDIZED ITEM & DEPARTMENT MASTER (PO_Item_Master) *****/
function _generateNextItemCode(department, values) {
    const cleanPrefix = String(department || 'ITM')
        .replace(/[^A-Za-z0-9]/g, '')
        .toUpperCase()
        .slice(0, 3)
        .padEnd(3, 'X');
    const prefix = 'ITM-' + cleanPrefix + '-';
    let maxSeq = 0;

    for (let i = 1; i < values.length; i++) {
        const code = String(values[i][0] || '').trim().toUpperCase();
        if (code.indexOf(prefix) === 0) {
            const num = parseInt(code.slice(prefix.length), 10);
            if (isFinite(num) && num > maxSeq) maxSeq = num;
        }
    }
    const nextSeq = String(maxSeq + 1).padStart(4, '0');
    return prefix + nextSeq;
}

function _handleAddSheet1Catalog(p) {
    const targetSheetName = String(p.sheetName || PO_SHEET_ITEM_MASTER).trim() || PO_SHEET_ITEM_MASTER;
    const sh = targetSheetName === PO_SHEET_ITEM_MASTER
        ? _poSheetItemMaster()
        : _getOrCreateSheet(targetSheetName, PO_HEADERS_ITEM_MASTER);

    const department = String(p.department || '').trim().toUpperCase();
    const item = String(p.item || '').trim().toUpperCase();
    const uom = String(p.uom || 'PCS').trim().toUpperCase() || 'PCS';
    const rate = Number(p.rate || 0) || 0;

    if (!department) {
        return _json({ ok: false, error: 'Department is required' });
    }

    const lastRow = sh.getLastRow();
    const values = lastRow >= 1 ? sh.getRange(1, 1, lastRow, PO_HEADERS_ITEM_MASTER.length).getValues() : [];

    if (p.action === 'addSheet1Department' && !item) {
        return _json({ ok: true, sheet: sh.getName(), department, item: '', itemCode: '' });
    }

    if (!item) {
        return _json({ ok: false, error: 'Item name is required' });
    }

    const targetCode = String(p.itemCode || '').trim().toUpperCase();

    // If updating by Item Code, find matching row by Item Code and update Department, Item Name, UOM & Rate
    if (p.action === 'updateSheet1Item' && targetCode) {
        for (let i = 1; i < values.length; i++) {
            const rowCode = String(values[i][0] || '').trim().toUpperCase();
            if (rowCode === targetCode) {
                sh.getRange(i + 1, 2, 1, 4).setValues([[department, item, uom, rate]]);
                return _json({ ok: true, updated: true, sheet: sh.getName(), itemCode: rowCode, department, item, uom, rate });
            }
        }
    }

    // Update UOM & Rate if (department, item) already exists; otherwise generate fresh Item Code & append
    for (let i = 1; i < values.length; i++) {
        const rowDept = String(values[i][1] || '').trim().toUpperCase();
        const rowItem = String(values[i][2] || '').trim().toUpperCase();
        if (rowDept === department && rowItem === item) {
            const existingCode = String(values[i][0] || '').trim() || _generateNextItemCode(department, values);
            sh.getRange(i + 1, 1).setValue(existingCode);
            sh.getRange(i + 1, 4).setValue(uom);
            sh.getRange(i + 1, 5).setValue(rate);
            return _json({ ok: true, updated: true, sheet: sh.getName(), itemCode: existingCode, department, item, uom, rate });
        }
    }

    const itemCode = String(p.itemCode || '').trim().toUpperCase() || _generateNextItemCode(department, values);
    sh.appendRow([itemCode, department, item, uom, rate, _now()]);
    return _json({ ok: true, created: true, sheet: sh.getName(), itemCode, department, item, uom, rate });
}

/***** STANDARDIZED SUPPLIER MASTER (PO_Supplier_Master) *****/
function _handleAddSupplierMaster(p) {
    const sh = _poSheetSupplierMaster();
    const supplierName = String(p.supplierName || '').trim().toUpperCase();
    if (!supplierName) {
        return _json({ ok: false, error: 'Supplier Name is required' });
    }

    const lastRow = sh.getLastRow();
    const values = lastRow >= 1 ? sh.getRange(1, 1, lastRow, PO_HEADERS_SUPPLIER_MASTER.length).getValues() : [];

    let maxSeq = 0;
    for (let i = 1; i < values.length; i++) {
        const rowCode = String(values[i][0] || '').trim().toUpperCase();
        const rowName = String(values[i][1] || '').trim().toUpperCase();
        if (rowName === supplierName) {
            return _json({ ok: true, existing: true, sheet: sh.getName(), supplierCode: rowCode, supplierName });
        }
        if (rowCode.indexOf('SUP-') === 0) {
            const num = parseInt(rowCode.slice(4), 10);
            if (isFinite(num) && num > maxSeq) maxSeq = num;
        }
    }

    const supplierCode = String(p.supplierCode || '').trim().toUpperCase() || ('SUP-' + String(maxSeq + 1).padStart(4, '0'));
    sh.appendRow([supplierCode, supplierName, _now()]);
    return _json({ ok: true, created: true, sheet: sh.getName(), supplierCode, supplierName });
}

/***** UNIFIED MATERIALSCAN SYNC (RGP, ZIP, DORI, PO) *****/
function _handleMaterialScanSync(e, bodyObj) {
    const p = _mergeParams(e, bodyObj);
    const docType = String(p.docType || 'PO').trim().toUpperCase();
    const docRef = String(p.rgp || p.po || '').trim().toUpperCase();
    const lotNo = String(p.lotNo || docRef).trim().toUpperCase();
    const scanStage = String(p.scanStage || '').trim().toUpperCase();
    const name = String(p.name || 'Staff').trim();
    const statusParam = String(p.status || 'Received').trim();
    const note = String(p.scanDetail || p.note || '').trim();
    const userAgent = String(p.userAgent || p['user-agent'] || 'MaterialScanApp');
    const now = _now();
    const today = _todayStr();

    if (!docRef) return _json({ ok: false, error: 'Missing document reference' });

    if (docType === 'RGP') {
        const ss = SpreadsheetApp.openById(RGP_SPREADSHEET_ID);
        const sh = ss.getSheetByName('Fabric_RGP');
        const logs = ss.getSheetByName('Fabric_RGP_Logs');
        if (!sh) return _json({ ok: false, error: 'Fabric_RGP sheet not found' });

        const data = sh.getDataRange().getValues();
        const hdrs = data[0].map(h => String(h || '').trim());
        const hdrsLower = hdrs.map(h => h.toLowerCase());
        let ixRgp = hdrsLower.indexOf('rgp no');
        if (ixRgp < 0) ixRgp = hdrsLower.indexOf('rgp no.');
        if (ixRgp < 0) ixRgp = hdrsLower.indexOf('rgp #');
        if (ixRgp < 0) ixRgp = hdrsLower.indexOf('rgp_no');
        if (ixRgp < 0) ixRgp = 0;

        const rawDigits = docRef.replace(/^RGP[-/]?/i, '');
        const tailNum = rawDigits.replace(/^20\d{2}[/-]?/, '');
        const variants = [docRef, 'RGP/' + rawDigits, 'RGP-' + rawDigits, rawDigits];

        let rowIdx = -1;
        for (let i = 1; i < data.length; i++) {
            const cellVal = String(data[i][ixRgp] || '').trim().toUpperCase();
            if (!cellVal) continue;
            if (
                variants.indexOf(cellVal) >= 0 ||
                (tailNum && (cellVal === tailNum || cellVal.endsWith('/' + tailNum) || cellVal.endsWith('-' + tailNum)))
            ) {
                rowIdx = i + 1;
                break;
            }
        }
        if (rowIdx === -1) return _json({ ok: false, error: 'RGP not found in Fabric_RGP: ' + docRef });

        const setCol = (colName, val) => {
            const c = hdrsLower.indexOf(String(colName || '').trim().toLowerCase());
            if (c >= 0) sh.getRange(rowIdx, c + 1).setValue(val);
        };

        let nextStatus = 'Active';
        let logType = scanStage || 'SCAN';
        if (scanStage === 'GATE_OUT') {
            nextStatus = 'Gate Out';
            setCol('Gate Out At', now);
            setCol('Gate Out By', note ? (name + ' | ' + note) : name);
            logType = 'GATE OUT';
        } else if (scanStage === 'GATE_IN' || scanStage === 'GATE_INWARD') {
            nextStatus = 'Gate In';
            setCol('Gate In At', now);
            setCol('Gate In By', note ? (name + ' | ' + note) : name);
            logType = 'GATE IN';
        } else if (scanStage === 'STORE_INWARD') {
            nextStatus = 'In Store';
            logType = 'STORE IN';
        } else if (scanStage === 'SUPERVISOR_INWARD' || scanStage === 'SUPERVISOR_PICKUP') {
            nextStatus = (statusParam === 'Half Received') ? 'Half Received' : 'Closed';
            setCol('Return Date', today);
            logType = 'SUPERVISOR INWARD';
        }

        setCol('Status', nextStatus);
        setCol('Updated At', now);
        if (logs) logs.appendRow([now, logType, docRef, nextStatus, '', name, '', '', note, userAgent]);

        return _json({ ok: true, docType: 'RGP', rgpNo: docRef, status: nextStatus });
    }

    if (docType === 'ZIP' || docType === 'ZIP_PO' || docType === 'DORI' || docType === 'DORI_PO') {
        const isZip = docType === 'ZIP' || docType === 'ZIP_PO';
        const ss = SpreadsheetApp.openById(isZip ? ZIP_SPREADSHEET_ID : DORI_SPREADSHEET_ID);
        const sh = ss.getSheetByName(isZip ? 'ZipPurchaseOrders' : 'DoriPurchaseOrders');
        if (!sh) return _json({ ok: false, error: 'Sheet not found' });

        const data = sh.getDataRange().getValues();
        const hdrs = data[0].map(h => String(h || '').trim());
        const ixPo = hdrs.indexOf('po_number');
        const ixLot = hdrs.indexOf('Lot Number');
        let ixStatus = hdrs.indexOf('Status');
        if (ixStatus < 0) ixStatus = hdrs.indexOf('status');
        if (ixStatus < 0) {
            ixStatus = hdrs.length;
            sh.getRange(1, ixStatus + 1).setValue('Status');
            hdrs.push('Status');
        }

        const cleanLot = lotNo.replace(/^(ZIP|DORI|DOORI)[-/]?/i, '').replace(/^PO[-/]?/i, '');
        const cleanDoc = docRef.replace(/^(ZIP|DORI|DOORI)[-/]?/i, '').replace(/^PO[-/]?/i, '');

        let nextStatus = 'Open';
        if (scanStage === 'GATE_IN' || scanStage === 'GATE_INWARD') nextStatus = 'At Gate';
        else if (scanStage === 'STORE_INWARD') nextStatus = 'In Store';
        else if (scanStage === 'SUPERVISOR_PICKUP' || scanStage === 'SUPERVISOR_INWARD') {
            nextStatus = (statusParam === 'Half Received') ? 'Half Received' : 'Received';
        }

        let updatedRows = 0;
        const setCol = (rIdx, colName, val) => {
            const c = hdrs.indexOf(colName);
            if (c >= 0) sh.getRange(rIdx, c + 1).setValue(val);
        };

        for (let i = 1; i < data.length; i++) {
            const rowPo = ixPo >= 0 ? String(data[i][ixPo] || '').trim().toUpperCase() : '';
            const rowLot = ixLot >= 0 ? String(data[i][ixLot] || '').trim().toUpperCase() : '';
            if (
                (rowPo && (rowPo === docRef || rowPo === lotNo)) ||
                (rowLot && (rowLot === cleanLot || rowLot === cleanDoc || rowLot === lotNo))
            ) {
                const rIdx = i + 1;
                if (scanStage === 'GATE_IN' || scanStage === 'GATE_INWARD') {
                    setCol(rIdx, 'Gate Entry Person', name);
                    setCol(rIdx, 'Gate Entry Date', today);
                } else if (scanStage === 'STORE_INWARD') {
                    setCol(rIdx, 'Material Entry Date', today);
                } else if (scanStage === 'SUPERVISOR_PICKUP' || scanStage === 'SUPERVISOR_INWARD') {
                    setCol(rIdx, 'Material Received By', name);
                    setCol(rIdx, 'Material Received Date', today);
                }
                sh.getRange(rIdx, ixStatus + 1).setValue(nextStatus);
                updatedRows++;
            }
        }
        return _json({ ok: true, docType, docRef, status: nextStatus, updatedRows });
    }

    if (docType === 'PO') {
        if (scanStage === 'GATE_INWARD' || scanStage === 'GATE_IN') return _handlePoGateSubmit(e, p);
        if (scanStage === 'STORE_INWARD') return _handlePoStoreSubmit(e, p);
        if (scanStage === 'SUPERVISOR_PICKUP' || scanStage === 'SUPERVISOR_INWARD') return _handleMaterialReceived(e, p);
    }

    return _json({ ok: false, error: 'Unsupported docType: ' + docType });
}