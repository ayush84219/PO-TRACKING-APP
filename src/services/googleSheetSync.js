const crypto = require('crypto');
const pool = require('../db/pool');
const { binarySearchService } = require('./binarySearchService');

let sheetSyncTimer = null;
let sheetStartupTimer = null;
let isSheetSyncing = false;

function extractSpreadsheetId(raw) {
  if (!raw) return '';
  const str = String(raw).trim();
  const match = str.match(/\/d\/([a-zA-Z0-9-_]+)/);
  return match ? match[1] : str;
}

async function fetchSheetValues(spreadsheetId, range, apiKey) {
  if (!spreadsheetId || !apiKey) return [];
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url);
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Sheets API ${res.status} for ${range}: ${errText.slice(0, 160)}`);
  }
  const data = await res.json();
  return Array.isArray(data.values) ? data.values : [];
}

function buildHeaderIndex(headerRow = []) {
  const map = {};
  headerRow.forEach((h, idx) => {
    const key = String(h || '').trim().toLowerCase();
    if (key) map[key] = idx;
  });
  return map;
}

function cell(row, hdr, ...names) {
  for (const n of names) {
    const idx = hdr[n.toLowerCase()];
    if (idx !== undefined && row[idx] !== undefined && row[idx] !== null) {
      return String(row[idx]).trim();
    }
  }
  return '';
}

async function upsertInBatches(sqlPrefix, sqlSuffix, rows, batchSize = 200) {
  let count = 0;
  for (let i = 0; i < rows.length; i += batchSize) {
    const chunk = rows.slice(i, i + batchSize);
    if (!chunk.length) continue;
    await pool.query(`${sqlPrefix} ? ${sqlSuffix}`, [chunk]);
    count += chunk.length;
  }
  return count;
}

async function syncOldRgp(spreadsheetId, apiKey) {
  const [mainRows, itemRows] = await Promise.all([
    fetchSheetValues(spreadsheetId, 'Fabric_RGP!A1:W', apiKey),
    fetchSheetValues(spreadsheetId, 'Fabric_RGP_Items!A1:J', apiKey).catch(() => []),
  ]);
  if (mainRows.length < 2) return 0;

  const itemsByRgp = {};
  if (itemRows.length >= 2) {
    const ih = buildHeaderIndex(itemRows[0]);
    for (let i = 1; i < itemRows.length; i++) {
      const r = itemRows[i];
      const rgpNo = cell(r, ih, 'rgp no');
      if (!rgpNo) continue;
      if (!itemsByRgp[rgpNo]) itemsByRgp[rgpNo] = [];
      itemsByRgp[rgpNo].push({
        'Line #': cell(r, ih, 'line #'),
        'Lot No': cell(r, ih, 'lot no', 'lot no '),
        Description: cell(r, ih, 'description'),
        Qty1: cell(r, ih, 'qty1'),
        Qty2: cell(r, ih, 'qty2'),
        UOM: cell(r, ih, 'uom'),
        Department: cell(r, ih, 'department'),
        Purpose: cell(r, ih, 'purpose'),
      });
    }
  }

  const h = buildHeaderIndex(mainRows[0]);
  const dedup = new Map();
  for (let i = 1; i < mainRows.length; i++) {
    const r = mainRows[i];
    const rgpNo = cell(r, h, 'rgp no');
    if (!rgpNo) continue;

    const items = itemsByRgp[rgpNo] || [];
    dedup.set(rgpNo, [
      rgpNo,
      cell(r, h, 'date'),
      cell(r, h, 'rgp type'),
      cell(r, h, 'department'),
      cell(r, h, 'vendor / party', 'vendor'),
      cell(r, h, 'purpose'),
      cell(r, h, 'item description'),
      cell(r, h, 'quantity sent'),
      cell(r, h, 'uom'),
      cell(r, h, 'expected return date'),
      cell(r, h, 'vehicle no'),
      cell(r, h, 'authorized by'),
      cell(r, h, 'returned quantity'),
      cell(r, h, 'return date'),
      cell(r, h, 'remarks'),
      cell(r, h, 'status') || 'Active',
      cell(r, h, 'prepared by'),
      cell(r, h, 'gate in at'),
      cell(r, h, 'gate in by'),
      cell(r, h, 'gate out at'),
      cell(r, h, 'gate out by'),
      JSON.stringify(items),
    ]);
  }

  const values = Array.from(dedup.values());
  return upsertInBatches(
    `INSERT INTO old_rgp (
      rgp_no, date, rgp_type, department, vendor, purpose, item_description,
      quantity_sent, uom, expected_return_date, vehicle_no, authorized_by,
      returned_quantity, return_date, remarks, status, prepared_by,
      gate_in_at, gate_in_by, gate_out_at, gate_out_by, items_json
    ) VALUES`,
    `ON DUPLICATE KEY UPDATE
      date = VALUES(date),
      rgp_type = VALUES(rgp_type),
      department = VALUES(department),
      vendor = VALUES(vendor),
      purpose = VALUES(purpose),
      item_description = VALUES(item_description),
      quantity_sent = VALUES(quantity_sent),
      uom = VALUES(uom),
      expected_return_date = VALUES(expected_return_date),
      vehicle_no = VALUES(vehicle_no),
      authorized_by = VALUES(authorized_by),
      returned_quantity = VALUES(returned_quantity),
      return_date = VALUES(return_date),
      remarks = VALUES(remarks),
      status = IF(status IN ('Closed', 'Half Received', 'In Store'), status, VALUES(status)),
      prepared_by = VALUES(prepared_by),
      items_json = IF(VALUES(items_json) != '[]', VALUES(items_json), items_json),
      synced_at = NOW()`,
    values
  );
}

async function syncOldPo(spreadsheetId, apiKey) {
  const [mainRows, itemRows, mapRows] = await Promise.all([
    fetchSheetValues(spreadsheetId, 'PO_Main!A1:Q', apiKey),
    fetchSheetValues(spreadsheetId, 'PO_Items!A1:I', apiKey).catch(() => []),
    fetchSheetValues(spreadsheetId, 'PO_Lot_PO_Mapping!A1:C', apiKey).catch(() => []),
  ]);
  if (mainRows.length < 2) return 0;

  const itemsByPo = {};
  if (itemRows.length >= 2) {
    const ih = buildHeaderIndex(itemRows[0]);
    for (let i = 1; i < itemRows.length; i++) {
      const r = itemRows[i];
      const poNo = cell(r, ih, 'po #', 'po number');
      if (!poNo) continue;
      if (!itemsByPo[poNo]) itemsByPo[poNo] = [];
      itemsByPo[poNo].push({
        line: cell(r, ih, 'line #'),
        department: cell(r, ih, 'department'),
        name: cell(r, ih, 'description'),
        description: cell(r, ih, 'description'),
        unit: cell(r, ih, 'uom') || 'PCS',
        qty: Number(cell(r, ih, 'qty')) || 0,
        rate: Number(cell(r, ih, 'rate')) || 0,
        amount: Number(cell(r, ih, 'amount')) || 0,
      });
    }
  }

  const lotByPo = {};
  if (mapRows.length >= 2) {
    const mh = buildHeaderIndex(mapRows[0]);
    for (let i = 1; i < mapRows.length; i++) {
      const r = mapRows[i];
      const poNo = cell(r, mh, 'po #');
      const lotNo = cell(r, mh, 'lot no');
      if (poNo && lotNo && !lotByPo[poNo]) lotByPo[poNo] = lotNo;
    }
  }

  const h = buildHeaderIndex(mainRows[0]);
  const dedup = new Map();
  for (let i = 1; i < mainRows.length; i++) {
    const r = mainRows[i];
    const poNo = cell(r, h, 'po #', 'po number');
    if (!poNo) continue;

    const totalAmt = Number(String(cell(r, h, 'total amount')).replace(/[^0-9.-]/g, '')) || 0;
    const items = itemsByPo[poNo] || [];
    dedup.set(poNo, [
      poNo,
      cell(r, h, 'supplier'),
      cell(r, h, 'order date'),
      cell(r, h, 'order time'),
      cell(r, h, 'expected date'),
      cell(r, h, 'expected time'),
      cell(r, h, 'lead time (ms)'),
      cell(r, h, 'lead time (human)'),
      cell(r, h, 'supervisor'),
      totalAmt,
      cell(r, h, 'status') || 'Open',
      cell(r, h, 'gate in at'),
      cell(r, h, 'received at'),
      cell(r, h, 'created at'),
      cell(r, h, 'updated at'),
      cell(r, h, 'requisition raised by'),
      cell(r, h, 'authorized by'),
      lotByPo[poNo] || '',
      JSON.stringify(items),
    ]);
  }

  const values = Array.from(dedup.values());
  return upsertInBatches(
    `INSERT INTO old_purchase_orders (
      po_number, supplier, order_date, order_time, expected_date, expected_time,
      lead_time_ms, lead_time_human, supervisor, total_amount, status,
      gate_in_at, received_at, created_at, updated_at,
      requisition_raised_by, authorized_by, lot_no, items_json
    ) VALUES`,
    `ON DUPLICATE KEY UPDATE
      supplier = VALUES(supplier),
      order_date = VALUES(order_date),
      supervisor = COALESCE(NULLIF(VALUES(supervisor), ''), supervisor),
      total_amount = VALUES(total_amount),
      status = IF(status IN ('Closed', 'Half Received', 'In Store'), status, VALUES(status)),
      requisition_raised_by = VALUES(requisition_raised_by),
      authorized_by = VALUES(authorized_by),
      lot_no = COALESCE(NULLIF(VALUES(lot_no), ''), lot_no),
      items_json = IF(VALUES(items_json) != '[]', VALUES(items_json), items_json),
      synced_at = NOW()`,
    values
  );
}

async function syncOldDoori(spreadsheetId, apiKey) {
  const rows = await fetchSheetValues(spreadsheetId, 'DoriPurchaseOrders!A1:V', apiKey);
  if (rows.length < 2) return 0;

  const h = buildHeaderIndex(rows[0]);
  const keyCounts = new Map();
  const dedup = new Map();

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const lotNo = cell(r, h, 'lot number');
    const ts = cell(r, h, 'timestamp');
    const sup = cell(r, h, 'supervisor');
    if (!lotNo) continue;

    const baseKey = `${lotNo}__${ts}__${sup.toUpperCase()}`;
    const idx = (keyCounts.get(baseKey) || 0) + 1;
    keyCounts.set(baseKey, idx);
    const recordKey = `${baseKey}__${idx}`;

    dedup.set(recordKey, [
      recordKey,
      ts,
      lotNo,
      cell(r, h, 'garment type'),
      cell(r, h, 'style'),
      cell(r, h, 'fabric'),
      Number(cell(r, h, 'total pieces')) || 0,
      cell(r, h, 'issue date'),
      sup,
      cell(r, h, 'dori selections'),
      cell(r, h, 'selected placements'),
      cell(r, h, 'placement quantities'),
      cell(r, h, 'placement dori types'),
      Number(String(cell(r, h, 'total cost (₹)', 'total cost')).replace(/[^0-9.-]/g, '')) || 0,
      cell(r, h, 'color breakdown'),
      cell(r, h, 'dori requirements'),
      cell(r, h, 'pdf generated date'),
      cell(r, h, 'gate entry person'),
      cell(r, h, 'gate entry date'),
      cell(r, h, 'material received by'),
      cell(r, h, 'material received date'),
      cell(r, h, 'supplier name'),
      cell(r, h, 'material entry date'),
      crypto.createHash('sha256').update(JSON.stringify(r)).digest('hex'),
    ]);
  }

  const values = Array.from(dedup.values());
  return upsertInBatches(
    `INSERT INTO old_doori (
      record_key, Timestamp, Lot_Number, Garment_Type, Style, Fabric, Total_Pieces,
      Issue_Date, Supervisor, Dori_Selections, Selected_Placements, Placement_Quantities,
      Placement_Dori_Types, Total_Cost, Color_Breakdown, Dori_Requirements, PDF_Generated_Date,
      Gate_Entry_Person, Gate_Entry_Date, Material_Received_By, Material_Received_Date,
      Supplier_Name, Material_Entry_Date, row_hash
    ) VALUES`,
    `ON DUPLICATE KEY UPDATE
      Garment_Type = VALUES(Garment_Type),
      Style = VALUES(Style),
      Fabric = VALUES(Fabric),
      Total_Pieces = VALUES(Total_Pieces),
      Issue_Date = VALUES(Issue_Date),
      Supervisor = VALUES(Supervisor),
      Dori_Requirements = VALUES(Dori_Requirements),
      Supplier_Name = VALUES(Supplier_Name),
      row_hash = VALUES(row_hash),
      synced_at = NOW()`,
    values
  );
}

async function syncOldZip(spreadsheetId, apiKey) {
  const rows = await fetchSheetValues(spreadsheetId, 'ZipPurchaseOrders!A1:AC', apiKey);
  if (rows.length < 2) return 0;

  const h = buildHeaderIndex(rows[0]);
  const keyCounts = new Map();
  const dedup = new Map();

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const lotNo = cell(r, h, 'lot number');
    const ts = cell(r, h, 'timestamp');
    const sup = cell(r, h, 'supervisor');
    if (!lotNo) continue;

    const baseKey = `${lotNo}__${ts}__${sup.toUpperCase()}`;
    const idx = (keyCounts.get(baseKey) || 0) + 1;
    keyCounts.set(baseKey, idx);
    const recordKey = `${baseKey}__${idx}`;

    dedup.set(recordKey, [
      recordKey,
      ts,
      lotNo,
      cell(r, h, 'garment type'),
      cell(r, h, 'style'),
      cell(r, h, 'fabric'),
      Number(cell(r, h, 'total pieces')) || 0,
      cell(r, h, 'issue date'),
      sup,
      cell(r, h, 'zip selections'),
      cell(r, h, 'selected placements'),
      cell(r, h, 'placement quantities'),
      cell(r, h, 'placement zip types'),
      Number(String(cell(r, h, 'total cost (₹)', 'total cost')).replace(/[^0-9.-]/g, '')) || 0,
      cell(r, h, 'color breakdown'),
      cell(r, h, 'zip requirements'),
      cell(r, h, 'pdf generated date'),
      cell(r, h, 'gate entry person'),
      cell(r, h, 'gate entry date'),
      cell(r, h, 'material received by'),
      cell(r, h, 'material received date'),
      cell(r, h, 'supplier name'),
      cell(r, h, 'material entry date'),
      cell(r, h, 'approval id'),
      cell(r, h, 'approval status'),
      crypto.createHash('sha256').update(JSON.stringify(r)).digest('hex'),
    ]);
  }

  const values = Array.from(dedup.values());
  return upsertInBatches(
    `INSERT INTO old_zip (
      record_key, Timestamp, Lot_Number, Garment_Type, Style, Fabric, Total_Pieces,
      Issue_Date, Supervisor, Zip_Selections, Selected_Placements, Placement_Quantities,
      Placement_Zip_Types, Total_Cost, Color_Breakdown, Zip_Requirements, PDF_Generated_Date,
      Gate_Entry_Person, Gate_Entry_Date, Material_Received_By, Material_Received_Date,
      Supplier_Name, Material_Entry_Date, Approval_ID, Approval_Status, row_hash
    ) VALUES`,
    `ON DUPLICATE KEY UPDATE
      Garment_Type = VALUES(Garment_Type),
      Style = VALUES(Style),
      Fabric = VALUES(Fabric),
      Total_Pieces = VALUES(Total_Pieces),
      Issue_Date = VALUES(Issue_Date),
      Supervisor = VALUES(Supervisor),
      Zip_Requirements = VALUES(Zip_Requirements),
      Supplier_Name = VALUES(Supplier_Name),
      Approval_Status = VALUES(Approval_Status),
      row_hash = VALUES(row_hash),
      synced_at = NOW()`,
    values
  );
}

/**
 * Sync all 4 Google Sheets (old_rgp, old_purchase_orders, old_doori, old_zip) into MySQL
 * and immediately refresh the in-memory binarySearchService index.
 */
async function syncAllGoogleSheets() {
  if (isSheetSyncing) {
    console.log('[SheetSync] Sync already in progress, skipping duplicate trigger.');
    return { ok: true, skipped: true, reason: 'already_running' };
  }

  const start = Date.now();
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) {
    throw new Error('GOOGLE_API_KEY is not configured in backend environment');
  }

  isSheetSyncing = true;
  try {
    const rgpId = extractSpreadsheetId(process.env.RGP_SPREADSHEET_ID);
    const poId = extractSpreadsheetId(process.env.PO_SPREADSHEET_ID);
    const doriId = extractSpreadsheetId(process.env.dori_google_sheet || process.env.DORI_SPREADSHEET_ID);
    const zipId = extractSpreadsheetId(process.env.zip_google_sheet || process.env.ZIP_SPREADSHEET_ID);

    const results = {
      old_rgp: 0,
      old_purchase_orders: 0,
      old_doori: 0,
      old_zip: 0,
    };
    const errors = {};

    await Promise.all([
      rgpId
        ? syncOldRgp(rgpId, apiKey).then((n) => { results.old_rgp = n; }).catch((e) => { errors.old_rgp = e.message; })
        : Promise.resolve(),
      poId
        ? syncOldPo(poId, apiKey).then((n) => { results.old_purchase_orders = n; }).catch((e) => { errors.old_purchase_orders = e.message; })
        : Promise.resolve(),
      doriId
        ? syncOldDoori(doriId, apiKey).then((n) => { results.old_doori = n; }).catch((e) => { errors.old_doori = e.message; })
        : Promise.resolve(),
      zipId
        ? syncOldZip(zipId, apiKey).then((n) => { results.old_zip = n; }).catch((e) => { errors.old_zip = e.message; })
        : Promise.resolve(),
    ]);

    // Reload in-memory search index including old_* tables so newly synced bills are instantly searchable
    await binarySearchService.refreshIndex(true);

    const durationMs = Date.now() - start;
    console.log(`[SheetSync] Synced Google Sheets -> MySQL in ${durationMs}ms:`, results, Object.keys(errors).length ? errors : '');
    return {
      ok: true,
      synced: results,
      errors: Object.keys(errors).length ? errors : undefined,
      durationMs,
    };
  } finally {
    isSheetSyncing = false;
  }
}

/**
 * Start automatic Google Sheets -> MySQL sync every 30 minutes
 */
function startSheetSyncScheduler(intervalMs = 30 * 60 * 1000) {
  if (sheetSyncTimer) return;
  if (!process.env.GOOGLE_API_KEY) {
    console.warn('[SheetSync] GOOGLE_API_KEY not set; 30-min auto-sync disabled.');
    return;
  }

  const runSync = async () => {
    try {
      await syncAllGoogleSheets();
    } catch (err) {
      console.warn('[SheetSync] Scheduled sync error:', err.message);
    }
  };

  sheetStartupTimer = setTimeout(runSync, 15000);
  sheetSyncTimer = setInterval(runSync, intervalMs);
  console.log(`[SheetSync] Auto-sync scheduler started (interval: ${Math.round(intervalMs / 60000)} min).`);
}

function stopSheetSyncScheduler() {
  if (sheetStartupTimer) {
    clearTimeout(sheetStartupTimer);
    sheetStartupTimer = null;
  }
  if (sheetSyncTimer) {
    clearInterval(sheetSyncTimer);
    sheetSyncTimer = null;
    console.log('[SheetSync] Auto-sync scheduler stopped.');
  }
}

module.exports = {
  syncAllGoogleSheets,
  startSheetSyncScheduler,
  stopSheetSyncScheduler,
  extractSpreadsheetId,
  fetchSheetValues,
  buildHeaderIndex,
  cell,
};
