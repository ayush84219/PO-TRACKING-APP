const router = require('express').Router();
const pool = require('../db/pool');
const S = require('../validators/schemas');
const { wrap } = require('../middleware/errors');
const { authenticate, requireRole } = require('../middleware/auth');
const { sendPush } = require('../services/push');
const { enqueueNotification, acknowledgeLot } = require('../services/notificationQueue');
const { logAudit, queryAuditLogs } = require('../services/auditLogger');
const {
  sendGateScanNotification,
  sendStoreScanNotification,
  sendSupervisorScanNotification,
  sendGenericScanNotification,
} = require('../services/socketService');
const { binarySearchService } = require('../services/binarySearchService');
const { getUsersByRole, resolveSupervisorUsers, isSupervisorNameMatch, resolveLotSupervisor } = require('../services/userDirectory');
const { upsertScannerDetail } = require('../services/scannerDetailsService');
const { syncScanToGoogleScript } = require('../services/googleScriptSync');
const {
  extractSpreadsheetId,
  fetchSheetValues,
  buildHeaderIndex,
  cell,
} = require('../services/googleSheetSync');

router.use(authenticate);

const SELECT = `SELECT s.id, s.bill_no AS lotNumber, COALESCE(m.material_name, 'Material Lot') AS materialName,
  s.status, s.scan_stage AS scanStage, s.note, s.event_id AS eventId,
  s.delivery_status AS deliveryStatus, s.delivered_at AS deliveredAt,
  s.acknowledged_at AS acknowledgedAt, s.acknowledged_by_name AS acknowledgedByName,
  s.created_at AS createdAt, s.scanned_by AS scannedById, COALESCE(u.name, 'Gate Officer') AS scannedByName, u.role AS scannedByRole
  FROM scans_app s LEFT JOIN materials_app m ON m.id = s.material_id LEFT JOIN user_app u ON u.id = s.scanned_by`;

const page = (q) => {
  const limit = Math.min(Math.max(parseInt(q.limit) || 20, 1), 100);
  const p = Math.max(parseInt(q.page) || 1, 1);
  return { limit, offset: (p - 1) * limit, page: p };
};

function formatScanTime(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    return d.toLocaleString([], {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return String(iso);
  }
}

/**
 * POST /scans
 * Universal scan endpoint handling:
 * 1. 2-Stage PO lifecycle: GATE_INWARD -> SUPERVISOR_PICKUP -> Closed
 * 2. 3-Stage RGP lifecycle: GATE_OUT -> GATE_IN -> SUPERVISOR_INWARD -> Closed
 * 3. Robust duplicate protection with attribution
 * 4. Audit logging & persistent notification queue
 */
router.post('/', wrap(async (req, res) => {
  const parsed = S.scan.parse(req.body);
  const rawLot = parsed.lotNumber.trim();
  const materialName = (parsed.materialName || '').trim().slice(0, 150);
  let status = parsed.status;
  const note = (parsed.note || '').trim();
  const me = req.user;
  const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;

  const upperLot = rawLot.toUpperCase();
  let fastDocHint = null;
  if (binarySearchService.isWarmedUp) {
    fastDocHint = binarySearchService.lookupFast(upperLot, parsed.subType || parsed.docType || null);
  }

  const isRgp = upperLot.startsWith('RGP-') || upperLot.startsWith('RGP') || parsed.docType === 'RGP' || (fastDocHint && fastDocHint.docType === 'RGP');
  const isZip = upperLot.startsWith('ZIP') || upperLot.includes('ZIP') || parsed.subType === 'ZIP' || (fastDocHint && fastDocHint.subType === 'ZIP');
  const isDoori = upperLot.startsWith('DORI') || upperLot.startsWith('DOORI') || upperLot.includes('DORI') || upperLot.includes('DOORI') || parsed.subType === 'DORI' || (fastDocHint && fastDocHint.subType === 'DORI');
  const isPoPattern = upperLot.startsWith('PO-') || /^\d{4,6}$/.test(rawLot) || parsed.docType === 'PO' || isZip || isDoori;

  // Preserve exact canonical PO/RGP series in scans_app.lot_number (e.g. DORI-PO-15002, ZIP-PO-0011, PO-11000, RGP-130002)
  let docLot = rawLot;
  if (isRgp) {
    docLot = (fastDocHint && fastDocHint.rgpNumber)
      ? fastDocHint.rgpNumber
      : ((upperLot.startsWith('RGP-') || upperLot.startsWith('RGP/'))
        ? upperLot
        : (upperLot.startsWith('RGP') ? upperLot : `RGP-${upperLot}`));
  } else if (isZip) {
    if (fastDocHint && fastDocHint.poNumber && fastDocHint.poNumber.startsWith('ZIP')) {
      docLot = fastDocHint.poNumber;
    } else {
      const cleanZip = upperLot.replace(/^ZIP[-/]?/i, '');
      docLot = upperLot.startsWith('ZIP-') ? upperLot : `ZIP-${cleanZip}`;
    }
  } else if (isDoori) {
    if (fastDocHint && fastDocHint.poNumber && (fastDocHint.poNumber.startsWith('DORI') || fastDocHint.poNumber.startsWith('DOORI'))) {
      docLot = fastDocHint.poNumber;
    } else {
      const cleanDoori = upperLot.replace(/^(DOORI|DORI)[-/]?/i, '');
      docLot = (upperLot.startsWith('DORI-') || upperLot.startsWith('DOORI-')) ? upperLot : `DORI-${cleanDoori}`;
    }
  } else if (upperLot.startsWith('PO-')) {
    docLot = upperLot;
  } else if (/^\d{4,6}$/.test(rawLot)) {
    docLot = (fastDocHint && fastDocHint.poNumber) ? fastDocHint.poNumber : `PO-${rawLot}`;
  }

  const isGateScan = (
    ((me.role === 'gate' || me.base_role === 'gate') || (note && note.includes('[GATE ENTRY]')) || parsed.scanStage === 'GATE_INWARD' || parsed.scanStage === 'GATE_IN')
  );

  const isStoreScan = (
    ((me.role === 'store' || me.base_role === 'store') || (note && note.includes('[STORE INWARD]')) || parsed.scanStage === 'STORE_INWARD')
  );

  const isSupervisorScan = (
    ((me.role === 'supervisor' || me.base_role === 'supervisor') || (note && note.includes('[SUPERVISOR PICKUP]'))) &&
    (status === 'completed' || status === 'pending' || (note && note.includes('[SUPERVISOR PICKUP]')))
  );

  let scanStage = parsed.scanStage;

  const conn = await pool.getConnection();
  let scanId = null;
  let eventId = null;
  let rescanned = false;
  let rescanTargets = [];
  let lastScan = null;

  try {
    await conn.beginTransaction();

    // Lock existing material record
    const [mats] = await conn.query(
      'SELECT * FROM materials_app WHERE lot_number = ? OR lot_number = ? FOR UPDATE',
      [docLot, rawLot]
    );
    const material = mats[0] || null;

    // =========================================================================
    // 1. RGP SPECIFIC WORKFLOW (3 STAGES - WITH PARTIAL RETURN SUPPORT)
    // =========================================================================
    if (isRgp) {
      const [rgpScans] = await conn.query(
        `SELECT s.id, s.scan_stage, s.status, s.note, s.created_at, u.name AS scannedByName
         FROM scans_app s LEFT JOIN user_app u ON u.id = s.scanned_by
         WHERE s.bill_no = ? OR s.bill_no = ? ORDER BY s.id ASC`,
        [docLot, rawLot]
      );

      const finalSupClose = rgpScans.find(s => s.scan_stage === 'SUPERVISOR_INWARD' && (s.status === 'completed' || (s.note && s.note.includes('FINAL'))));
      const lastRgpScan = rgpScans[rgpScans.length - 1] || null;
      const prevGateOut = rgpScans.find(s => s.scan_stage === 'GATE_OUT' || (s.note && s.note.includes('[GATE OUT]')));

      if (!scanStage) {
        if (me.role === 'supervisor' || isSupervisorScan) {
          scanStage = 'SUPERVISOR_INWARD';
        } else if (prevGateOut && (!lastRgpScan || lastRgpScan.scan_stage === 'GATE_OUT' || (lastRgpScan.scan_stage === 'SUPERVISOR_INWARD' && lastRgpScan.status === 'pending'))) {
          scanStage = 'GATE_IN';
        } else {
          scanStage = 'GATE_OUT';
        }
      }

      if (finalSupClose) {
        await conn.rollback();
        const officerName = finalSupClose.scannedByName || 'Supervisor';
        const scanTimeStr = formatScanTime(finalSupClose.created_at);
        return res.status(200).json({
          duplicate: true,
          code: 'ALREADY_CLOSED',
          alreadyReceived: true,
          message: `RGP ${docLot} has already been completely received and verified (Full Material Received by ${officerName} on ${scanTimeStr}). No further scans allowed.`,
          completedBy: officerName,
          completedAt: finalSupClose.created_at,
          scan: finalSupClose,
        });
      }

      if (scanStage === 'GATE_OUT') {
        if (prevGateOut) {
          await conn.rollback();
          const officer = prevGateOut.scannedByName || 'Gate Officer';
          const scanTimeStr = formatScanTime(prevGateOut.created_at);
          return res.status(200).json({
            duplicate: true,
            code: 'ALREADY_SCANNED',
            message: `RGP ${docLot} was already dispatched Gate Out by ${officer} on ${scanTimeStr}. Next step is Gate In when material returns.`,
            scan: prevGateOut,
          });
        }
        status = 'in_progress';
      } else if (scanStage === 'GATE_IN') {
        if (!prevGateOut) {
          await conn.rollback();
          return res.status(400).json({
            error: `RGP ${docLot} cannot be scanned Gate In. Material must be dispatched from factory (Gate Out) first.`,
            code: 'GATE_OUT_REQUIRED',
          });
        }
        // If current batch is already sitting at Gate waiting for supervisor inspection
        if (lastRgpScan && lastRgpScan.scan_stage === 'GATE_IN') {
          await conn.rollback();
          const officer = lastRgpScan.scannedByName || 'Gate Officer';
          const scanTimeStr = formatScanTime(lastRgpScan.created_at);
          return res.status(200).json({
            duplicate: true,
            code: 'ALREADY_SCANNED',
            message: `RGP ${docLot} was already scanned Gate In by ${officer} on ${scanTimeStr}. Awaiting supervisor inward inspection.`,
            scan: lastRgpScan,
          });
        }
        // Allow Gate In: status is either 'pending' (partial return) or 'completed' (full return)
        status = (parsed.status === 'completed') ? 'completed' : 'pending';
      } else if (scanStage === 'SUPERVISOR_INWARD') {
        if (!lastRgpScan || lastRgpScan.scan_stage !== 'GATE_IN') {
          await conn.rollback();
          return res.status(400).json({
            error: `RGP ${docLot} has no pending return at Gate. Gate Security must scan material return (Gate In) first.`,
            code: 'GATE_IN_REQUIRED',
          });
        }
        // If Gate In was pending OR supervisor selected pending, mark as Half Received (partial return)
        if (lastRgpScan.status === 'pending' || parsed.status === 'pending') {
          status = 'pending';
        } else {
          status = 'completed';
        }
      }
    }

    // =========================================================================
    // 2. PURCHASE ORDER (PO) WORKFLOW (WITH PARTIAL / HALF DELIVERY SUPPORT)
    // =========================================================================
    if (!isRgp && (isGateScan || isSupervisorScan || isPoPattern)) {
      const [allScans] = await conn.query(
        `SELECT s.id, s.scan_stage, s.status, s.note, s.created_at, u.name AS scannedByName
         FROM scans_app s LEFT JOIN user_app u ON u.id = s.scanned_by
         WHERE (s.bill_no = ? OR s.bill_no = ? OR (s.material_id = ? AND ? > 0))
         ORDER BY s.id ASC`,
        [docLot, rawLot, material ? material.id : -1, material ? material.id : -1]
      );

      lastScan = allScans[allScans.length - 1] || null;
      const finalClosedScan = allScans.find(
        s => s.scan_stage === 'SUPERVISOR_PICKUP' && (s.status === 'completed' || (s.note && s.note.includes('FINAL')))
      );

      // Rule 1: Once PO is completely Closed by Supervisor, no further Gate or Supervisor scans allowed
      if (finalClosedScan || (material && (material.status === 'Closed' || material.status === 'completed'))) {
        await conn.rollback();
        const compName = (finalClosedScan && finalClosedScan.scannedByName) || 'Supervisor';
        const compTime = formatScanTime(finalClosedScan ? finalClosedScan.created_at : material.last_scanned_at);
        return res.status(200).json({
          duplicate: true,
          code: 'ALREADY_CLOSED',
          alreadyReceived: true,
          message: `PO ${docLot} has already been completely received and verified (Full Material Received by ${compName} on ${compTime}). No further scans allowed.`,
          completedBy: compName,
          completedAt: finalClosedScan ? finalClosedScan.created_at : undefined,
          scan: finalClosedScan,
        });
      }

      // Rule 2: Gate Security Scanning (Step 1/3)
      if (isGateScan) {
        // If an uninspected shipment is already sitting at the gate right now
        if (lastScan && lastScan.scan_stage === 'GATE_INWARD') {
          await conn.rollback();
          const officer = lastScan.scannedByName || 'Gate Officer';
          const scanTimeStr = formatScanTime(lastScan.created_at);
          return res.status(200).json({
            duplicate: true,
            code: 'ALREADY_SCANNED',
            message: `PO ${docLot} was already scanned at Gate by ${officer} on ${scanTimeStr}. Awaiting Store collection.`,
            scan: lastScan,
          });
        }
        if (lastScan && lastScan.scan_stage === 'STORE_INWARD') {
          await conn.rollback();
          return res.status(200).json({
            duplicate: true,
            code: 'ALREADY_SCANNED',
            message: `PO ${docLot} is already collected and sitting in Store. Awaiting Supervisor verification.`,
            scan: lastScan,
          });
        }

        // If no previous scans, OR last scan was a partial supervisor pickup: ALLOW GATE SCAN!
        scanStage = 'GATE_INWARD';
        status = (parsed.status === 'completed') ? 'completed' : 'pending';
      }

      // Rule 3: Store Scanning (Step 2/3 - Collect Parcel from Gate)
      if (isStoreScan) {
        if (!lastScan || lastScan.scan_stage !== 'GATE_INWARD') {
          await conn.rollback();
          if (!lastScan) {
            return res.status(400).json({
              error: `Material ${docLot} has not arrived at the Gate. Gate Security must record entry first before Store can collect it.`,
              code: 'GATE_ENTRY_REQUIRED',
            });
          }
          if (lastScan.scan_stage === 'STORE_INWARD') {
            return res.status(200).json({
              duplicate: true,
              code: 'ALREADY_SCANNED',
              message: `Parcel ${docLot} was already collected by Store (${lastScan.scannedByName}). Ready for handover to Supervisor.`,
              scan: lastScan,
            });
          }
          return res.status(400).json({
            error: `Previous batch of ${docLot} was already inwarded. Waiting for next shipment to arrive at Gate.`,
            code: 'GATE_ENTRY_REQUIRED',
          });
        }

        scanStage = 'STORE_INWARD';
        status = lastScan.status || 'pending';
      }

      // Rule 4: Supervisor Scanning (Step 3/3 - Bill verification & Final Handover)
      if (isSupervisorScan) {
        if (!lastScan || lastScan.scan_stage !== 'STORE_INWARD') {
          await conn.rollback();
          if (!lastScan) {
            return res.status(400).json({
              error: `Material ${docLot} has not arrived at the Gate. Gate Security must record entry first.`,
              code: 'GATE_ENTRY_REQUIRED',
            });
          }
          if (lastScan.scan_stage === 'GATE_INWARD') {
            return res.status(400).json({
              error: `Parcel ${docLot} is currently at the Gate. Store person must collect and scan it first before Supervisor handover.`,
              code: 'STORE_COLLECTION_REQUIRED',
            });
          }
          return res.status(400).json({
            error: `Previous batch of ${docLot} was already received. Waiting for next shipment.`,
            code: 'GATE_ENTRY_REQUIRED',
          });
        }

        scanStage = 'SUPERVISOR_PICKUP';
        // If Gate marked pending OR supervisor marked pending -> Partial pickup (Half Received)
        if (lastScan.status === 'pending' || parsed.status === 'pending') {
          status = 'pending';
        } else {
          status = 'completed';
        }
      }
    }

    // =========================================================================
    // 4. RESCAN NOTIFICATION CHECK (Completed lots re-scanned by general users)
    // =========================================================================
    if (material && !isSupervisorScan) {
      const [done] = await conn.query(
        "SELECT scanned_by FROM scans_app WHERE material_id = ? AND (status = 'completed' OR status = 'Closed') ORDER BY created_at ASC, id ASC LIMIT 1",
        [material.id]
      );
      if (done.length) {
        rescanned = true;
        const [admins] = await conn.query("SELECT id FROM user_app WHERE role = 'admin' AND is_active = 1");
        rescanTargets = [...new Set([done[0].scanned_by, ...admins.map(a => a.id)])].filter(id => id !== me.id);
      }
    }

    // =========================================================================
    // 4.5 RESOLVE LOT SUPERVISOR (cutting_header / PO / Zip / Doori) & ENFORCE OWNERSHIP
    // =========================================================================
    let preResolvedSupervisor = (req.body.supervisorName || req.body.assignedSupervisor || '').trim() || null;
    if (!preResolvedSupervisor) {
      preResolvedSupervisor = await resolveLotSupervisor(docLot, rawLot);
    }

    if ((isSupervisorScan || me.role === 'supervisor') && preResolvedSupervisor) {
      if (!isSupervisorNameMatch(me.name, preResolvedSupervisor)) {
        await conn.rollback();
        return res.status(403).json({
          error: `This lot (${docLot}) is assigned to Supervisor ${preResolvedSupervisor}, not ${me.name}. Only ${preResolvedSupervisor} can scan/receive this lot.`,
          code: 'NOT_LOT_SUPERVISOR',
          assignedSupervisor: preResolvedSupervisor,
        });
      }
    }

    // =========================================================================
    // 5. INSERT SCAN & UPDATE MATERIAL / PO / RGP STATUS
    // =========================================================================
    let materialId;
    let effectiveAppStatus = 'pending';
    if (isSupervisorScan) {
      effectiveAppStatus = (status === 'completed') ? 'Closed' : 'partially_received';
    } else if (isStoreScan) {
      effectiveAppStatus = 'in_store';
    } else if (isGateScan) {
      effectiveAppStatus = (status === 'pending') ? 'pending' : 'in_progress';
    } else {
      effectiveAppStatus = (status === 'completed') ? 'completed' : status;
    }

    if (!material) {
      const [mr] = await conn.query(
        'INSERT INTO materials_app (lot_number, material_name, status) VALUES (?,?,?)',
        [docLot, materialName || 'Unnamed material', effectiveAppStatus]
      );
      materialId = mr.insertId;
    } else {
      materialId = material.id;
      await conn.query(
        'UPDATE materials_app SET status = ?, scan_count = scan_count + 1, last_scanned_by = ?, last_scanned_at = NOW() WHERE id = ?',
        [effectiveAppStatus, me.id, materialId]
      );
    }

    const defaultNote = isRgp
      ? (scanStage === 'GATE_OUT' ? '[GATE OUT] Dispatched from factory gate' :
        scanStage === 'GATE_IN' ? (status === 'pending' ? '[GATE IN - PARTIAL] Returned half/partial to factory gate' : '[GATE IN - COMPLETE] Returned complete to factory gate') :
          (status === 'pending' ? '[SUPERVISOR INWARD - PARTIAL] Half/partial return verified by supervisor' : '[SUPERVISOR INWARD - FINAL] Material verified & RGP closed'))
      : (scanStage === 'GATE_INWARD' ? (status === 'pending' ? '[GATE ENTRY - PARTIAL] Half/partial material arrived at gate' : '[GATE ENTRY - COMPLETE] Full material arrived at gate') :
        scanStage === 'STORE_INWARD' ? `[STORE INWARD] Parcel collected from gate by Store (${me.name})` :
          scanStage === 'SUPERVISOR_PICKUP' ? (status === 'pending' ? '[SUPERVISOR PICKUP - PARTIAL] Half/partial material verified & received' : '[SUPERVISOR PICKUP - FINAL] Complete material verified & PO Closed') :
            null);

    eventId = isGateScan
      ? `EVT-GATE-${Date.now()}-${docLot}`
      : (isStoreScan ? `EVT-STORE-${Date.now()}-${docLot}` : `EVT-SUP-${Date.now()}-${docLot}`);

    const [sr] = await conn.query(
      'INSERT INTO scans_app (material_id, bill_no, event_id, scanned_by, status, delivery_status, scan_stage, note) VALUES (?,?,?,?,?,?,?,?)',
      [materialId, docLot, eventId, me.id, status, 'pending', scanStage || null, note || defaultNote]
    );
    scanId = sr.insertId;

    // Fetch vendor/supplier name & lot number for enriched notification payload
    let poVendor = 'Supplier';
    let lotNumberDisplay = docLot;
    try {
      const [poRows] = await conn.query(
        'SELECT vendor_name, design_name FROM purchase_orders_app WHERE po_number = ? OR po_number = ? LIMIT 1',
        [docLot, docLot.replace(/^PO-/, '')]
      );
      if (poRows.length) {
        if (poRows[0].vendor_name) poVendor = poRows[0].vendor_name;
        if (poRows[0].design_name) lotNumberDisplay = poRows[0].design_name;
      }
    } catch { }

    try {
      const [mainPo] = await conn.query(
        'SELECT vendorName, designName FROM purchase_orders WHERE poNumber = ? OR poNumber = ? OR id = ? LIMIT 1',
        [docLot, docLot.replace(/^PO-/, ''), docLot.replace(/[^0-9]/g, '')]
      );
      if (mainPo.length) {
        if (mainPo[0].vendorName) poVendor = mainPo[0].vendorName;
        if (mainPo[0].designName) lotNumberDisplay = mainPo[0].designName;
      }
    } catch { }

    if (lotNumberDisplay === docLot) {
      try {
        const [oldPo] = await pool.query(
          'SELECT supplier, lot_no FROM old_purchase_orders WHERE po_number = ? OR po_number = ? LIMIT 1',
          [docLot, docLot.replace(/^PO-/, '')]
        );
        if (oldPo.length) {
          if (oldPo[0].supplier) poVendor = oldPo[0].supplier;
          if (oldPo[0].lot_no) lotNumberDisplay = oldPo[0].lot_no;
        }
      } catch { }
    }

    // Prefer the name typed in "Enter Your Name" on Confirm Scan over the login ID name
    const enteredName = String(req.body.scannedByName || req.body.inspectorName || '').trim().slice(0, 100);
    const actorName = enteredName || me.name || 'Staff';

    // Sync scan to website `scans` table AND `scan_app` table so both website & app stay updated
    try {
      const webScanType = (scanStage === 'GATE_OUT')
        ? 'gate_out'
        : (isGateScan || scanStage === 'GATE_INWARD' || scanStage === 'GATE_IN')
          ? 'gate_entry'
          : (isStoreScan || scanStage === 'STORE_INWARD')
            ? 'store_entry'
            : (isSupervisorScan || scanStage === 'SUPERVISOR_PICKUP' || scanStage === 'SUPERVISOR_INWARD')
              ? 'material_in'
              : 'scan';

      const moduleType = isRgp ? 'RGP' : (isZip ? 'ZIP' : (isDoori ? 'DORI' : 'PO'));
      const qtyMatch = (note || '').match(/Qty:\s*(\d+(?:\.\d+)?)/i) || (note || '').match(/(\d+(?:\.\d+)?)\s*(?:PCS|BOX|KG|MTR)/i);
      const numericQty = qtyMatch ? Number(qtyMatch[1]) : 0;
      const webMaterialName = materialName || `${moduleType} Material`;
      const webStatus = (isSupervisorScan && status === 'completed') ? 'Closed' : 'Active';

      await conn.query(
        `INSERT INTO scans (lot_number, scan_type, person_name, material_name, quantity, supplier_name, scanned_at, status)
         VALUES (?, ?, ?, ?, ?, ?, NOW(), ?)`,
        [docLot, webScanType, actorName, webMaterialName, numericQty, poVendor || 'Supplier', webStatus]
      ).catch(() => { });

      await conn.query(
        `INSERT INTO scan_app (reference_no, module_type, scan_type, person_name, material_name, quantity, supplier_name, status, scanned_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
        [docLot, moduleType, webScanType, actorName, webMaterialName, numericQty, poVendor || 'Supplier', webStatus]
      ).catch(() => { });
    } catch { }

    // Sync consolidated bill progress to `scanner_details_app` (one row per bill)
    try {
      const billType = isRgp ? 'RGP' : (isDoori ? 'DORI_PO' : (isZip ? 'ZIP_PO' : (isPoPattern ? 'PO' : 'OTHER')));
      const resolvedStage = scanStage || (
        isGateScan ? (isRgp ? 'GATE_IN' : 'GATE_INWARD') :
          (isStoreScan ? 'STORE_INWARD' :
            (isSupervisorScan ? (isRgp ? 'SUPERVISOR_INWARD' : 'SUPERVISOR_PICKUP') : null))
      );
      await upsertScannerDetail(conn, {
        poNo: docLot,
        billType,
        materialName: materialName || `${isRgp ? 'RGP' : (isZip ? 'ZIP' : (isDoori ? 'DORI' : 'PO'))} Material`,
        supplierName: poVendor || 'Supplier',
        assignedSupervisor: preResolvedSupervisor || null,
        scanStage: resolvedStage,
        scannedByName: actorName,
        isComplete: Boolean(isSupervisorScan && status === 'completed'),
      });
    } catch (sdErr) {
      console.warn('[ScannerDetails] Upsert warning:', sdErr.message);
    }

    // Sync PO status in purchase_orders & purchase_orders_app
    if (!isRgp && isPoPattern && !isZip && !isDoori) {
      const cleanPo = docLot.startsWith('PO-') ? docLot : `PO-${docLot}`;
      const rawPo = cleanPo.replace(/^PO-/, '');
      let poStatus = 'At Gate';
      if (isSupervisorScan) {
        poStatus = (status === 'completed') ? 'Closed' : 'Half Received';
      } else if (isStoreScan) {
        poStatus = 'In Store';
      } else if (isGateScan) {
        poStatus = (status === 'pending') ? 'At Gate (Half/Partial)' : 'At Gate (Complete)';
      }

      await conn.query(
        "UPDATE purchase_orders_app SET status = ? WHERE (po_number = ? OR po_number = ?) AND status != 'Cancelled'",
        [poStatus, cleanPo, rawPo]
      ).catch(() => { });

      // Update purchase_orders & old_purchase_orders scanner columns & status
      const nowStr = new Date().toISOString();
      const scannerName = actorName;
      if (isSupervisorScan) {
        await conn.query(
          `UPDATE purchase_orders
           SET status = ?, material_scanned = ?, material_scanned_at = ?
           WHERE (poNumber = ? OR poNumber = ?) AND LOWER(COALESCE(status, '')) NOT LIKE '%cancel%'`,
          [poStatus, scannerName, nowStr, cleanPo, rawPo]
        ).catch(() => { });
        await conn.query(
          `UPDATE old_purchase_orders
           SET status = ?, received_at = ?, supervisor = COALESCE(NULLIF(TRIM(supervisor), ''), ?), updated_at = ?
           WHERE (po_number = ? OR po_number = ?) AND LOWER(COALESCE(status, '')) NOT LIKE '%cancel%'`,
          [poStatus, nowStr, scannerName, nowStr, cleanPo, rawPo]
        ).catch(() => { });
      } else if (isStoreScan) {
        await conn.query(
          `UPDATE purchase_orders
           SET status = ?, store_scanned = ?, store_scanned_at = ?
           WHERE (poNumber = ? OR poNumber = ?) AND LOWER(COALESCE(status, '')) NOT LIKE '%cancel%'`,
          [poStatus, scannerName, nowStr, cleanPo, rawPo]
        ).catch(() => { });
        await conn.query(
          `UPDATE old_purchase_orders
           SET status = ?, updated_at = ?
           WHERE (po_number = ? OR po_number = ?) AND LOWER(COALESCE(status, '')) NOT LIKE '%cancel%'`,
          [poStatus, nowStr, cleanPo, rawPo]
        ).catch(() => { });
      } else if (isGateScan) {
        await conn.query(
          `UPDATE purchase_orders
           SET status = ?, gate_scanned = ?, gate_scanned_at = ?
           WHERE (poNumber = ? OR poNumber = ?) AND LOWER(COALESCE(status, '')) NOT LIKE '%cancel%'`,
          [poStatus, scannerName, nowStr, cleanPo, rawPo]
        ).catch(() => { });
        await conn.query(
          `UPDATE old_purchase_orders
           SET status = ?, gate_in_at = ?, updated_at = ?
           WHERE (po_number = ? OR po_number = ?) AND LOWER(COALESCE(status, '')) NOT LIKE '%cancel%'`,
          [poStatus, nowStr, nowStr, cleanPo, rawPo]
        ).catch(() => { });
      }
    }

    // Sync Zip & old_zip table status
    let resolvedSubLot = null;
    if (isZip) {
      const cleanZipNum = upperLot.replace(/^ZIP[-/]?/i, '');
      const cleanZipLot = cleanZipNum.replace(/^PO[-/]?/i, '');
      const nowDateStr = new Date().toISOString().slice(0, 10);

      // Resolve true garment Lot_Number (e.g. ZIP-PO-0013 -> Lot_Number 62118) for old_zip & Google Sheet sync
      try {
        const [zRows] = await conn.query(
          `SELECT Lot_Number FROM zip WHERE po_number IN (?, ?) OR Lot_Number IN (?, ?) LIMIT 1`,
          [docLot, `ZIP-${cleanZipNum}`, cleanZipNum, cleanZipLot]
        );
        if (zRows.length && zRows[0].Lot_Number) resolvedSubLot = String(zRows[0].Lot_Number).trim();
      } catch { }

      const zipLotVariants = [...new Set([cleanZipLot, cleanZipNum, docLot, resolvedSubLot].filter(Boolean))];
      if (isGateScan) {
        await conn.query(
          `UPDATE zip SET Gate_Entry_Person = ?, Gate_Entry_Date = NOW(), status = 'At Gate'
           WHERE po_number IN (?, ?) OR Lot_Number IN (?)`,
          [actorName, docLot, `ZIP-${cleanZipNum}`, zipLotVariants]
        ).catch(() => { });
        await conn.query(
          `UPDATE old_zip SET Gate_Entry_Person = ?, Gate_Entry_Date = ?
           WHERE Lot_Number IN (?)`,
          [actorName, nowDateStr, zipLotVariants]
        ).catch(() => { });
      } else if (isStoreScan) {
        await conn.query(
          `UPDATE zip SET status = 'In Store', Material_Entry_Date = ?
           WHERE po_number IN (?, ?) OR Lot_Number IN (?)`,
          [nowDateStr, docLot, `ZIP-${cleanZipNum}`, zipLotVariants]
        ).catch(() => { });
        await conn.query(
          `UPDATE old_zip SET Material_Entry_Date = ?
           WHERE Lot_Number IN (?)`,
          [nowDateStr, zipLotVariants]
        ).catch(() => { });
      } else if (isSupervisorScan) {
        const zipStatus = status === 'completed' ? 'Received' : 'Half Received';
        await conn.query(
          `UPDATE zip SET Material_Received_By = ?, Material_Received_Date = NOW(), status = ?
           WHERE po_number IN (?, ?) OR Lot_Number IN (?)`,
          [actorName, zipStatus, docLot, `ZIP-${cleanZipNum}`, zipLotVariants]
        ).catch(() => { });
        await conn.query(
          `UPDATE old_zip SET Material_Received_By = ?, Material_Received_Date = ?
           WHERE Lot_Number IN (?)`,
          [actorName, nowDateStr, zipLotVariants]
        ).catch(() => { });
      }
    }

    // Sync Doori & old_doori table status
    if (isDoori) {
      const cleanDooriNum = upperLot.replace(/^(DOORI|DORI)[-/]?/i, '');
      const cleanDooriLot = cleanDooriNum.replace(/^PO[-/]?/i, '');
      const nowDateStr = new Date().toISOString().slice(0, 10);

      // Resolve true garment Lot_Number (e.g. DORI-PO-15002 -> Lot_Number 62118) for old_doori & Google Sheet sync
      try {
        const [dRows] = await conn.query(
          `SELECT Lot_Number FROM doori WHERE po_number IN (?, ?, ?) OR Lot_Number IN (?, ?) LIMIT 1`,
          [docLot, `DORI-${cleanDooriNum}`, `DOORI-${cleanDooriNum}`, cleanDooriNum, cleanDooriLot]
        );
        if (dRows.length && dRows[0].Lot_Number) resolvedSubLot = String(dRows[0].Lot_Number).trim();
      } catch { }

      const dooriLotVariants = [...new Set([cleanDooriLot, cleanDooriNum, docLot, resolvedSubLot].filter(Boolean))];
      if (isGateScan) {
        await conn.query(
          `UPDATE doori SET Gate_Entry_Person = ?, Gate_Entry_Date = NOW(), status = 'At Gate'
           WHERE po_number IN (?, ?, ?) OR Lot_Number IN (?)`,
          [actorName, docLot, `DORI-${cleanDooriNum}`, `DOORI-${cleanDooriNum}`, dooriLotVariants]
        ).catch(() => { });
        await conn.query(
          `UPDATE old_doori SET Gate_Entry_Person = ?, Gate_Entry_Date = ?
           WHERE Lot_Number IN (?)`,
          [actorName, nowDateStr, dooriLotVariants]
        ).catch(() => { });
      } else if (isStoreScan) {
        await conn.query(
          `UPDATE doori SET status = 'In Store', Material_Entry_Date = ?
           WHERE po_number IN (?, ?, ?) OR Lot_Number IN (?)`,
          [nowDateStr, docLot, `DORI-${cleanDooriNum}`, `DOORI-${cleanDooriNum}`, dooriLotVariants]
        ).catch(() => { });
        await conn.query(
          `UPDATE old_doori SET Material_Entry_Date = ?
           WHERE Lot_Number IN (?)`,
          [nowDateStr, dooriLotVariants]
        ).catch(() => { });
      } else if (isSupervisorScan) {
        const dooriStatus = status === 'completed' ? 'Received' : 'Half Received';
        await conn.query(
          `UPDATE doori SET Material_Received_By = ?, Material_Received_Date = NOW(), status = ?
           WHERE po_number IN (?, ?, ?) OR Lot_Number IN (?)`,
          [actorName, dooriStatus, docLot, `DORI-${cleanDooriNum}`, `DOORI-${cleanDooriNum}`, dooriLotVariants]
        ).catch(() => { });
        await conn.query(
          `UPDATE old_doori SET Material_Received_By = ?, Material_Received_Date = ?
           WHERE Lot_Number IN (?)`,
          [actorName, nowDateStr, dooriLotVariants]
        ).catch(() => { });
      }
    }

    // Sync RGP status in rgp & old_rgp tables (Gate Out -> Gate In -> Store -> Supervisor Closed)
    if (isRgp) {
      let rgpDbStatus = 'Gate Out';
      if (scanStage === 'SUPERVISOR_INWARD' || scanStage === 'SUPERVISOR_PICKUP' || isSupervisorScan) {
        rgpDbStatus = (status === 'completed') ? 'Closed' : 'Half Received';
      } else if (scanStage === 'STORE_INWARD' || isStoreScan) {
        rgpDbStatus = 'In Store';
      } else if (scanStage === 'GATE_IN') {
        rgpDbStatus = (status === 'pending') ? 'At Gate (Half/Partial Return)' : 'At Gate (Complete Return)';
      } else if (scanStage === 'GATE_OUT') {
        rgpDbStatus = 'Gate Out';
      }

      const rawRgpDigits = docLot.replace(/^RGP[-/]?/i, '');
      const rgpVariants = [...new Set([docLot, `RGP-${rawRgpDigits}`, `RGP/${rawRgpDigits}`, rawRgpDigits].filter(Boolean))];

      if (scanStage === 'SUPERVISOR_INWARD' || scanStage === 'SUPERVISOR_PICKUP' || isSupervisorScan) {
        await conn.query(
          `UPDATE rgp
           SET status = ?, supervisor = COALESCE(NULLIF(TRIM(supervisor), ''), ?)
           WHERE rgpNo IN (?) AND LOWER(COALESCE(status, '')) NOT LIKE '%cancel%'`,
          [rgpDbStatus, actorName, rgpVariants]
        ).catch(() => { });
      } else {
        await conn.query(
          `UPDATE rgp
           SET status = ?
           WHERE rgpNo IN (?) AND LOWER(COALESCE(status, '')) NOT LIKE '%cancel%'`,
          [rgpDbStatus, rgpVariants]
        ).catch(() => { });
      }

      const nowIso = new Date().toISOString();
      if (scanStage === 'GATE_OUT') {
        await conn.query(
          `UPDATE old_rgp
           SET status = ?, gate_out_at = ?, gate_out_by = ?
           WHERE rgp_no IN (?) AND LOWER(COALESCE(status, '')) NOT LIKE '%cancel%'`,
          [rgpDbStatus, nowIso, actorName, rgpVariants]
        ).catch(() => { });
      } else if (scanStage === 'GATE_IN') {
        await conn.query(
          `UPDATE old_rgp
           SET status = ?, gate_in_at = ?, gate_in_by = ?
           WHERE rgp_no IN (?) AND LOWER(COALESCE(status, '')) NOT LIKE '%cancel%'`,
          [rgpDbStatus, nowIso, actorName, rgpVariants]
        ).catch(() => { });
      } else if (scanStage === 'SUPERVISOR_INWARD' || scanStage === 'SUPERVISOR_PICKUP' || isSupervisorScan) {
        await conn.query(
          `UPDATE old_rgp
           SET status = ?, return_date = ?
           WHERE rgp_no IN (?) AND LOWER(COALESCE(status, '')) NOT LIKE '%cancel%'`,
          [rgpDbStatus, nowIso.slice(0, 10), rgpVariants]
        ).catch(() => { });
      } else {
        await conn.query(
          `UPDATE old_rgp
           SET status = ?
           WHERE rgp_no IN (?) AND LOWER(COALESCE(status, '')) NOT LIKE '%cancel%'`,
          [rgpDbStatus, rgpVariants]
        ).catch(() => { });
      }
    }

    await conn.commit();
    conn.release();

    // Immediately return HTTP 201 once DB commit succeeds so mobile scanner feels instant
    res.status(201).json({
      ok: true,
      savedToDb: true,
      scan: {
        id: scanId,
        lotNumber: docLot,
        materialName: materialName || 'Material Lot',
        status,
        scanStage: scanStage || null,
        note: note || defaultNote,
        eventId,
        deliveryStatus: 'pending',
        createdAt: new Date().toISOString(),
        scannedById: me.id,
        scannedByName: me.name || 'Gate Officer',
        scannedByRole: me.role,
      },
      eventId,
      duplicate: false,
      rescanned,
      stage: scanStage,
      closed: scanStage === 'SUPERVISOR_PICKUP' || scanStage === 'SUPERVISOR_INWARD',
      message: `Scan successfully saved to database for ${docLot}.`,
    });

    // Run audit log, Google Apps Script sync, Socket.IO & Push notifications in background
    (async () => {
      try {
        binarySearchService.notifyDataUpdated();

        // Non-blocking background write-back to Google Apps Script (PO, RGP, Zip, Dori)
        const scriptDocType = isRgp ? 'RGP' : (isDoori ? 'DORI' : (isZip ? 'ZIP' : (isPoPattern ? 'PO' : '')));
        if (scriptDocType) {
          const resolvedScriptStage = scanStage || (
            isGateScan ? (isRgp ? 'GATE_IN' : 'GATE_INWARD') :
              (isStoreScan ? 'STORE_INWARD' :
                (isSupervisorScan ? (isRgp ? 'SUPERVISOR_INWARD' : 'SUPERVISOR_PICKUP') : ''))
          );
          syncScanToGoogleScript({
            docType: scriptDocType,
            poNo: docLot,
            lotNo: resolvedSubLot || lotNumberDisplay || docLot,
            scanStage: resolvedScriptStage,
            scannedByName: actorName,
            status,
            note: note || defaultNote || '',
          }).catch(() => {});
        }

        // =========================================================================
        // 6. AUDIT LOG & NOTIFICATIONS
        // =========================================================================
    const auditEvent = isSupervisorScan
      ? (status === 'completed' ? 'SUPERVISOR_PICKUP_CLOSED' : 'SUPERVISOR_PICKUP_PARTIAL')
      : (isGateScan ? (status === 'pending' ? 'GATE_SCAN_PARTIAL' : 'GATE_SCAN_COMPLETE') : (isRgp ? `RGP_${scanStage}` : 'SCAN_LOGGED'));

    await logAudit({
      eventType: auditEvent,
      lotNumber: docLot,
      userId: me.id,
      userName: me.name,
      userRole: me.role,
      ipAddress: clientIp,
      details: { scanId, materialId, materialName, status, note, scanStage, rescanned },
    });

    // Lookup Assigned Supervisor for targeted alarm & notification routing (preResolvedSupervisor from cutting_header/PO, binarySearch, or DB)
    let assignedSupervisorName = preResolvedSupervisor || (req.body.supervisorName || req.body.assignedSupervisor || '').trim() || null;
    if (!assignedSupervisorName && binarySearchService.isWarmedUp) {
      const fastDoc = binarySearchService.lookupFast(docLot);
      if (fastDoc && fastDoc.supervisor) {
        assignedSupervisorName = String(fastDoc.supervisor).trim();
      }
    }
    if (!assignedSupervisorName) {
      assignedSupervisorName = await resolveLotSupervisor(docLot, lotNumberDisplay);
    }

    // Resolve ONLY the specific supervisor assigned to this lot via user_details_app (never other supervisors!)
    const targetSups = await resolveSupervisorUsers(assignedSupervisorName, null, { excludeUserId: me.id });
    const allAdmins = await getUsersByRole(['admin'], { excludeUserId: me.id });

    // Helper: If a Gate officer already verified/scanned this bill, notify ONLY that Gate officer (not other Gate IDs!)
    const resolveVerifiedGateUsers = async () => {
      try {
        const [verifiedGates] = await pool.query(
          `SELECT DISTINCT u.id, u.name, u.role
           FROM scans_app s
           INNER JOIN user_app u ON u.id = s.scanned_by AND u.is_active = 1
           WHERE s.bill_no = ?
             AND s.scan_stage IN ('GATE_INWARD', 'GATE_IN', 'GATE_OUT')
             AND u.id != ?`,
          [docLot, me.id]
        );
        if (verifiedGates && verifiedGates.length > 0) {
          return verifiedGates;
        }
      } catch { }
      return getUsersByRole(['gate'], { excludeUserId: me.id });
    };

    // =========================================================================
    // DISPATCH NOTIFICATIONS FOR ALL SCAN STAGES (FCM + In-App)
    // =========================================================================
    if (scanStage === 'GATE_OUT') {
      // Acknowledge/stop pending PO alarms for other Gate IDs once one Gate officer verifies it
      await acknowledgeLot(docLot, me.id, me.name, me.role).catch(() => { });
      // 1. RGP Stage 1: Gate Out Dispatch -> Notify Store (+ Assigned Supervisor if set, NO Admin)
      const notifTitle = `📤 RGP Gate Out Dispatched (${docLot})`;
      const notifMessage = `${materialName || 'RGP'} (${docLot}) sent out via Factory Gate by ${me.name}.`;
      const stores = await getUsersByRole(['store'], { excludeUserId: me.id });
      const gateOutMap = new Map();
      [...stores, ...targetSups].forEach(u => {
        if (u.id !== me.id) gateOutMap.set(u.id, u);
      });
      const targets = Array.from(gateOutMap.values());
      const targetIds = targets.map(s => s.id);

      sendGateScanNotification({
        eventId,
        billNumber: docLot,
        lotNo: lotNumberDisplay,
        supplierName: poVendor,
        materialDetails: materialName || 'RGP Material',
        scannerName: me.name,
        scannerId: me.id,
        scanTime: new Date().toISOString(),
        billId: materialId,
        title: notifTitle,
        message: notifMessage,
        source: 'Gate',
        isEmergencyAlarm: true,
        targetUserIds: targetIds,
        assignedSupervisor: assignedSupervisorName,
      });

      for (const target of targets) {
        await enqueueNotification({
          lotNumber: docLot,
          eventId,
          userId: target.id,
          targetRole: target.role,
          title: notifTitle,
          message: notifMessage,
          initialStatus: 'delivered',
          payload: { eventId, lotNumber: docLot, materialName, gateOfficerName: me.name, type: 'rgp_gate_out' },
        }).catch(() => { });
      }
      if (targetIds.length > 0) {
        sendPush(targetIds, notifTitle, notifMessage, { lotNumber: docLot, eventId, type: 'rgp_gate_out', isEmergencyAlarm: true });
      }

    } else if (isGateScan || scanStage === 'GATE_INWARD' || scanStage === 'GATE_IN') {
      // Acknowledge/stop pending PO alarms for other Gate IDs once one Gate officer verifies it
      await acknowledgeLot(docLot, me.id, me.name, me.role).catch(() => { });
      // 2. PO Step 1 Gate Inward OR RGP Step 2 Gate In
      // Targets: Store + ONLY the Specific Assigned Supervisor (NO Admin, NO other Supervisors!)
      const isPartial = status === 'pending';
      const isRgpItem = isRgp || scanStage === 'GATE_IN';
      const notifTitle = isPartial
        ? `⚠️ Half Material Received in Gate (${docLot})`
        : `🚨 Successfully Received Material in Gate (${docLot})`;

      const supNote = assignedSupervisorName ? ` | Assigned: ${assignedSupervisorName}` : '';
      const notifMessage = isRgpItem
        ? (isPartial
          ? `Half return material received in gate (Partial return). RGP No: ${docLot} | Scanned by ${me.name}. (Party: ${poVendor})${supNote}. Waiting for balance return.`
          : `Successfully received return material in gate. RGP No: ${docLot} | Scanned by ${me.name}. (Party: ${poVendor})${supNote}. Awaiting supervisor inward.`)
        : (isPartial
          ? `Half material received in gate (Partial delivery). PO No: ${docLot} | Lot No: ${lotNumberDisplay} | Scanned by ${me.name}. (Supplier: ${poVendor}, Material: ${materialName || 'Material'})${supNote}. Waiting for remaining delivery.`
          : `Successfully received material in gate. PO No: ${docLot} | Lot No: ${lotNumberDisplay} | Scanned by ${me.name}. (Supplier: ${poVendor}, Material: ${materialName || 'Material'})${supNote}. Ready for Store collection.`);

      // Notify Store AND Assigned Supervisor for both RGP Gate In and PO Gate Inward
      const stores = await getUsersByRole(['store'], { excludeUserId: me.id });
      const recipientMap = new Map();
      [...stores, ...targetSups].forEach(u => {
        if (u.id !== me.id) recipientMap.set(u.id, u);
      });
      const targets = Array.from(recipientMap.values());
      const targetIds = targets.map(s => s.id);

      // Real-time Socket.IO notification immediately delivered ONLY to targeted user IDs
      sendGateScanNotification({
        eventId,
        billNumber: docLot,
        lotNo: lotNumberDisplay,
        supplierName: poVendor,
        materialDetails: materialName || 'Material Lot',
        scannerName: me.name,
        scannerId: me.id,
        scanTime: new Date().toISOString(),
        billId: materialId,
        title: notifTitle,
        message: notifMessage,
        source: 'Gate',
        isEmergencyAlarm: true,
        targetUserIds: targetIds,
        assignedSupervisor: assignedSupervisorName,
      });

      for (const target of targets) {
        await enqueueNotification({
          lotNumber: docLot,
          eventId,
          userId: target.id,
          targetRole: target.role,
          title: notifTitle,
          message: notifMessage,
          initialStatus: 'delivered',
          payload: {
            eventId,
            lotNumber: docLot,
            lotNo: lotNumberDisplay,
            materialName,
            supplierName: poVendor,
            verifiedStage: isPartial ? 'Gate Partial Verified' : 'Gate Full Verified',
            gateOfficerName: me.name,
            gateOfficerId: me.id,
            scanId,
            deliveryType: isPartial ? 'partial' : 'complete',
            type: 'MATERIAL_RECEIVED_AT_GATE',
            source: 'Gate',
          },
        }).catch(() => { });
      }

      if (targetIds.length > 0) {
        sendPush(targetIds, notifTitle, notifMessage, {
          lotNumber: docLot,
          eventId,
          type: 'gate_arrival',
          isEmergencyAlarm: true,
        });
      }

    } else if (isStoreScan || scanStage === 'STORE_INWARD') {
      // Step 2: Store Inward & Collection from Gate
      // Targets: Gate + ONLY the Specific Assigned Supervisor (NO Admin, NO other Supervisors!)
      const supNote = assignedSupervisorName ? ` | Assigned: ${assignedSupervisorName}` : '';
      const storeTitle = `📦 Successfully Received Material in Store (${docLot})`;
      const storeMessage = `Successfully received material in store. PO No: ${docLot} | Lot No: ${lotNumberDisplay} | Received by Store Officer ${me.name}. (Supplier: ${poVendor}, Material: ${materialName || 'Material'})${supNote}. Please verify the bill.`;

      const gates = await resolveVerifiedGateUsers();
      const recipientMap = new Map();
      [...targetSups, ...gates].forEach(u => {
        if (u.id !== me.id) recipientMap.set(u.id, u);
      });
      const targets = Array.from(recipientMap.values());
      const targetIds = targets.map(s => s.id);

      // Real-time Socket.IO notification immediately delivered ONLY to targeted user IDs
      sendStoreScanNotification({
        eventId,
        billNumber: docLot,
        lotNo: lotNumberDisplay,
        supplierName: poVendor,
        materialDetails: materialName || 'Material Lot',
        scannerName: me.name,
        scannerId: me.id,
        scanTime: new Date().toISOString(),
        billId: materialId,
        gateOfficerName: lastScan ? lastScan.scannedByName : 'Gate Officer',
        title: storeTitle,
        message: storeMessage,
        isEmergencyAlarm: true,
        targetUserIds: targetIds,
        assignedSupervisor: assignedSupervisorName,
      });

      for (const target of targets) {
        await enqueueNotification({
          lotNumber: docLot,
          eventId,
          userId: target.id,
          targetRole: target.role,
          title: storeTitle,
          message: storeMessage,
          initialStatus: 'delivered',
          payload: {
            eventId,
            lotNumber: docLot,
            lotNo: lotNumberDisplay,
            materialName,
            supplierName: poVendor,
            verifiedStage: 'Store Collected',
            storePersonName: me.name,
            storePersonId: me.id,
            scanId,
            type: 'STORE_SCANNED',
            source: 'Store',
          },
        }).catch(() => { });
      }

      if (targetIds.length > 0) {
        sendPush(targetIds, storeTitle, storeMessage, {
          lotNumber: docLot,
          eventId,
          type: 'store_inward',
          isEmergencyAlarm: true,
        });
      }

    } else if (isSupervisorScan || scanStage === 'SUPERVISOR_PICKUP' || scanStage === 'SUPERVISOR_INWARD') {
      // 3. LAST STAGE: Supervisor Received Material -> Notify Gate, Store, AND send clean message to Admin (no alarm)
      await acknowledgeLot(docLot, me.id, me.name, me.role).catch(() => { });

      const isPartialReceipt = status === 'pending';
      const isRgpItem = isRgp || scanStage === 'SUPERVISOR_INWARD';

      const pickupTitle = isRgpItem
        ? (isPartialReceipt ? `📦 Supervisor Half Received RGP No: ${docLot}` : `✅ Supervisor Received RGP No: ${docLot}`)
        : (isPartialReceipt
          ? `📦 Supervisor Half Received PO No: ${docLot}`
          : `✅ Supervisor Received PO No: ${docLot}`);

      const pickupMessage = isRgpItem
        ? (isPartialReceipt
          ? `Supervisor half received RGP No: ${docLot}. Half return material verified by Supervisor ${me.name}. Waiting for balance return.`
          : `Supervisor received RGP No: ${docLot}. Complete return material verified & RGP officially CLOSED by Supervisor ${me.name}.`)
        : (isPartialReceipt
          ? `Supervisor half received PO No: ${docLot} | Lot No: ${lotNumberDisplay}. Half/partial delivery verified & received by Supervisor ${me.name}. Waiting for remaining delivery.`
          : `Supervisor received PO No: ${docLot} | Lot No: ${lotNumberDisplay}. Complete material verified & PO officially CLOSED by Supervisor ${me.name}.`);

      const gates = await resolveVerifiedGateUsers();
      const stores = await getUsersByRole(['store'], { excludeUserId: me.id });

      const opsMap = new Map();
      [...gates, ...stores].forEach(u => {
        if (u.id !== me.id) opsMap.set(u.id, u);
      });
      const opsTargets = Array.from(opsMap.values());
      const opsTargetIds = opsTargets.map(u => u.id);
      const adminIds = allAdmins.map(a => a.id);

      // Real-time Socket.IO: Gate & Store get stage update; Admin gets clean last-stage message (isEmergencyAlarm: false)
      sendSupervisorScanNotification({
        eventId,
        billNumber: docLot,
        scannerName: me.name,
        scannerId: me.id,
        scanTime: new Date().toISOString(),
        isClosed: !isPartialReceipt,
        materialDetails: materialName,
        title: pickupTitle,
        message: pickupMessage,
        isEmergencyAlarm: true,
        targetUserIds: opsTargetIds,
        adminUserIds: adminIds,
      });

      const allFinalTargets = [...opsTargets, ...allAdmins];
      for (const target of allFinalTargets) {
        const isAdminTarget = target.role === 'admin' || target.base_role === 'admin';
        await enqueueNotification({
          lotNumber: docLot,
          eventId,
          userId: target.id,
          targetRole: target.role,
          title: pickupTitle,
          message: pickupMessage,
          payload: {
            eventId,
            lotNumber: docLot,
            materialName,
            verifiedStage: isPartialReceipt ? 'Supervisor Half Received' : 'Supervisor Closed',
            supervisorName: me.name,
            supervisorId: me.id,
            scanId,
            receiptType: isPartialReceipt ? 'partial' : 'complete',
            type: 'supervisor_pickup',
            source: 'Supervisor',
            isEmergencyAlarm: !isAdminTarget,
          },
        }).catch(() => { });
      }

      if (opsTargetIds.length > 0) {
        sendPush(opsTargetIds, pickupTitle, pickupMessage, {
          lotNumber: docLot,
          type: 'supervisor_pickup',
          isEmergencyAlarm: true,
        });
      }
      if (adminIds.length > 0) {
        // Admin only receives a regular message (no alarm siren)
        sendPush(adminIds, pickupTitle, pickupMessage, {
          lotNumber: docLot,
          type: 'supervisor_pickup',
          isEmergencyAlarm: false,
        });
      }
    } else {
      // Fallback for ANY other scan: target assigned supervisor or operational staff (NO Admin!)
      const genTitle = `🚨 Material Scanned (${docLot})`;
      const genMessage = `Material ${docLot} (${materialName || 'Material'}) was scanned by ${me.name}.`;

      const otherOps = targetSups.length > 0
        ? targetSups
        : await getUsersByRole(['gate', 'store'], { excludeUserId: me.id });
      const targetIds = otherOps.map(u => u.id);

      sendGenericScanNotification({
        eventId,
        billNumber: docLot,
        scannerName: me.name,
        scanStage: scanStage || 'SCAN',
        materialDetails: materialName || 'Material Lot',
        title: genTitle,
        message: genMessage,
        source: me.role === 'gate' ? 'Gate' : (me.role === 'store' ? 'Store' : 'Supervisor'),
        isEmergencyAlarm: true,
        targetUserIds: targetIds,
      });

      for (const target of otherOps) {
        await enqueueNotification({
          lotNumber: docLot,
          eventId,
          userId: target.id,
          targetRole: target.role,
          title: genTitle,
          message: genMessage,
          payload: {
            eventId,
            lotNumber: docLot,
            materialName,
            scannerName: me.name,
            scanId,
            type: 'material_scan',
          },
        }).catch(() => { });
      }
      if (targetIds.length > 0) {
        sendPush(targetIds, genTitle, genMessage, { lotNumber: docLot, eventId, type: 'scan', isEmergencyAlarm: true });
      }
    }

    if (rescanned && rescanTargets.length) {
      const rescanTitle = 'Lot scanned again';
      const rescanMsg = `Lot ${docLot} has been scanned again by ${me.name}`;
      await pool.query(
        'INSERT INTO notifications_app (user_id, title, message, lot_number) VALUES ?',
        [rescanTargets.map(id => [id, rescanTitle, rescanMsg, docLot])]
      ).catch(() => { });
      sendPush(rescanTargets, rescanTitle, rescanMsg, { lotNumber: docLot, type: 'rescan' });
    }
      } catch (bgErr) {
        console.error('[PostScanAsync] Background dispatch error:', bgErr.message);
      }
    })();

    return;
  } catch (e) {
    if (!res.headersSent) {
      await conn.rollback().catch(() => {});
      conn.release();
    }
    throw e;
  }
}));

/**
 * GET /scans/tracking-summary
 * Live tracking data for all POs and RGPs
 */
router.get('/tracking-summary', wrap(async (req, res) => {
  let pos = [];
  try {
    const [p1] = await pool.query(
      `SELECT id, poNumber AS po_number, vendorName AS vendor_name, designName AS design_name,
              designCategory AS design_category, items, status, date,
              supervisorName AS supervisor_name, preparedBy AS prepared_by,
              requisitionRaisedBy AS requisition_raised_by
       FROM purchase_orders ORDER BY id DESC LIMIT 100`
    );
    pos = p1;
  } catch { }
  if (!pos.length) {
    try {
      const [p2] = await pool.query(
        `SELECT id, po_number, vendor_name, design_name, items, status, created_at AS date,
                supervisor AS supervisor_name
         FROM purchase_orders_app ORDER BY id DESC LIMIT 100`
      );
      pos = p2;
    } catch { }
  }

  let rgps = [];
  try {
    const [r1] = await pool.query(
      `SELECT id, rgpNo, vendor, rgpType, department, purpose, expectedReturnDate,
              vehicleNo, entries, status, date, createdAt, preparedBy, authorizedBy
       FROM rgp ORDER BY id DESC LIMIT 100`
    );
    rgps = r1;
  } catch (err) {
    console.error('Error fetching rgp in tracking-summary:', err.message);
  }

  // Also fetch recent entries from old_rgp table
  try {
    const [rOld] = await pool.query(
      `SELECT rgp_no, date, rgp_type, department, vendor, purpose,
              item_description, quantity_sent, uom, expected_return_date,
              vehicle_no, authorized_by, prepared_by, status, items_json
       FROM old_rgp ORDER BY rgp_no DESC LIMIT 60`
    );
    const existingRgpNos = new Set(rgps.map(r => (r.rgpNo || '').toUpperCase()));
    for (const o of rOld) {
      const oNum = (o.rgp_no || '').toUpperCase();
      if (!existingRgpNos.has(oNum)) {
        existingRgpNos.add(oNum);
        let entries = [];
        try {
          if (o.items_json) {
            const parsed = typeof o.items_json === 'string' ? JSON.parse(o.items_json) : o.items_json;
            if (Array.isArray(parsed) && parsed.length) {
              entries = parsed.map(it => ({
                lotNo: it['Lot No'] || 'N/A',
                itemDesc: it['Description'] || o.item_description || 'Item',
                qty1: Number(it['Qty1'] || o.quantity_sent || 1),
                qty2: Number(it['Qty2'] || 0),
                uom: it['UOM'] || o.uom || 'PCS',
                department: it['Department'] || o.department,
                purpose: it['Purpose'] || o.purpose,
              }));
            }
          }
        } catch { }
        if (!entries.length) {
          entries = [{
            lotNo: 'N/A',
            itemDesc: o.item_description || o.purpose || 'Item',
            qty1: Number(o.quantity_sent) || 1,
            qty2: 0,
            uom: o.uom || 'PCS',
            department: o.department,
            purpose: o.purpose,
          }];
        }
        rgps.push({
          id: o.rgp_no,
          rgpNo: o.rgp_no,
          vendor: o.vendor,
          rgpType: o.rgp_type,
          department: o.department,
          purpose: o.purpose,
          expectedReturnDate: o.expected_return_date,
          vehicleNo: o.vehicle_no || '',
          entries,
          status: o.status,
          date: o.date,
          createdAt: o.date,
          preparedBy: o.prepared_by,
          authorizedBy: o.authorized_by,
          isOldRgp: true,
        });
      }
    }
  } catch (err) {
    console.error('Error fetching old_rgp in tracking-summary:', err.message);
  }

  // Fetch recent Zip orders (Live & Old)
  try {
    const [zRows] = await pool.query(
      `SELECT id, COALESCE(po_number, CONCAT('ZIP-', Lot_Number)) AS po_number,
              Supplier_Name AS vendor_name, Style AS design_name,
              'ZIP' AS design_category, Total_Pieces AS total_quantity,
              Issue_Date AS date, Supervisor AS supervisor_name,
              status, Lot_Number, Gate_Entry_Person, Gate_Entry_Date,
              Material_Received_By, Material_Received_Date
       FROM zip ORDER BY id DESC LIMIT 50`
    );
    for (const z of zRows) {
      pos.push({
        id: `ZIP-${z.id}`,
        po_number: z.po_number,
        vendor_name: z.vendor_name || 'Zip Supplier',
        design_name: z.design_name || `Zip Lot ${z.Lot_Number}`,
        design_category: 'ZIP',
        items: JSON.stringify([{ name: z.design_name || 'Zip', qty: z.total_quantity || 1, unit: 'PCS' }]),
        status: z.status || (z.Material_Received_Date ? 'Received' : (z.Gate_Entry_Date ? 'At Gate' : 'Pending')),
        date: z.date,
        supervisor_name: z.supervisor_name || 'Supervisor',
        subType: 'ZIP',
        lot_number: z.Lot_Number,
        gate_person: z.Gate_Entry_Person,
        gate_date: z.Gate_Entry_Date,
        received_by: z.Material_Received_By,
        received_date: z.Material_Received_Date,
      });
    }
    const [ozRows] = await pool.query(
      `SELECT id, CONCAT('ZIP-', Lot_Number) AS po_number,
              Supplier_Name AS vendor_name, Style AS design_name,
              'ZIP' AS design_category, Total_Pieces AS total_quantity,
              Issue_Date AS date, Supervisor AS supervisor_name,
              Lot_Number, Gate_Entry_Person, Gate_Entry_Date,
              Material_Received_By, Material_Received_Date
       FROM old_zip ORDER BY id DESC LIMIT 30`
    );
    for (const z of ozRows) {
      pos.push({
        id: `OLD-ZIP-${z.id}`,
        po_number: z.po_number,
        vendor_name: z.vendor_name || 'Zip Supplier',
        design_name: z.design_name || `Zip Lot ${z.Lot_Number}`,
        design_category: 'ZIP',
        items: JSON.stringify([{ name: z.design_name || 'Zip', qty: z.total_quantity || 1, unit: 'PCS' }]),
        status: z.Material_Received_Date ? 'Received' : (z.Gate_Entry_Date ? 'At Gate' : 'Open'),
        date: z.date,
        supervisor_name: z.supervisor_name || 'Rashmi',
        subType: 'ZIP',
        lot_number: z.Lot_Number,
        gate_person: z.Gate_Entry_Person,
        gate_date: z.Gate_Entry_Date,
        received_by: z.Material_Received_By,
        received_date: z.Material_Received_Date,
      });
    }
  } catch (err) {
    console.error('Error fetching zip in tracking-summary:', err.message);
  }

  // Fetch recent Doori orders (Live & Old)
  try {
    const [dRows] = await pool.query(
      `SELECT id, COALESCE(po_number, CONCAT('DORI-', Lot_Number)) AS po_number,
              Supplier_Name AS vendor_name, Style AS design_name,
              'DORI' AS design_category, Total_Pieces AS total_quantity,
              Issue_Date AS date, Supervisor AS supervisor_name,
              status, Lot_Number, Gate_Entry_Person, Gate_Entry_Date,
              Material_Received_By, Material_Received_Date
       FROM doori ORDER BY id DESC LIMIT 50`
    );
    for (const d of dRows) {
      pos.push({
        id: `DORI-${d.id}`,
        po_number: d.po_number,
        vendor_name: d.vendor_name || 'Doori Supplier',
        design_name: d.design_name || `Doori Lot ${d.Lot_Number}`,
        design_category: 'DORI',
        items: JSON.stringify([{ name: d.design_name || 'Doori', qty: d.total_quantity || 1, unit: 'PCS' }]),
        status: d.status || (d.Material_Received_Date ? 'Received' : (d.Gate_Entry_Date ? 'At Gate' : 'Pending')),
        date: d.date,
        supervisor_name: d.supervisor_name || 'Supervisor',
        subType: 'DORI',
        lot_number: d.Lot_Number,
        gate_person: d.Gate_Entry_Person,
        gate_date: d.Gate_Entry_Date,
        received_by: d.Material_Received_By,
        received_date: d.Material_Received_Date,
      });
    }

    const [odRows] = await pool.query(
      `SELECT id, CONCAT('DORI-', Lot_Number) AS po_number,
              Supplier_Name AS vendor_name, Style AS design_name,
              'DORI' AS design_category, Total_Pieces AS total_quantity,
              Issue_Date AS date, Supervisor AS supervisor_name,
              Lot_Number, Gate_Entry_Person, Gate_Entry_Date,
              Material_Received_By, Material_Received_Date
       FROM old_doori ORDER BY id DESC LIMIT 30`
    );
    for (const d of odRows) {
      pos.push({
        id: `OLD-DORI-${d.id}`,
        po_number: d.po_number,
        vendor_name: d.vendor_name || 'Doori Supplier',
        design_name: d.design_name || `Doori Lot ${d.Lot_Number}`,
        design_category: 'DORI',
        items: JSON.stringify([{ name: d.design_name || 'Doori', qty: d.total_quantity || 1, unit: 'PCS' }]),
        status: d.Material_Received_Date ? 'Received' : (d.Gate_Entry_Date ? 'At Gate' : 'Open'),
        date: d.date,
        supervisor_name: d.supervisor_name || 'Rashmi',
        subType: 'DORI',
        lot_number: d.Lot_Number,
        gate_person: d.Gate_Entry_Person,
        gate_date: d.Gate_Entry_Date,
        received_by: d.Material_Received_By,
        received_date: d.Material_Received_Date,
      });
    }
  } catch (err) {
    console.error('Error fetching doori in tracking-summary:', err.message);
  }

  const [allScans] = await pool.query(
    `SELECT s.id, s.bill_no AS lotNumber, s.scan_stage AS scanStage, s.status, s.note,
            s.event_id AS eventId, s.delivery_status AS deliveryStatus,
            s.delivered_at AS deliveredAt, s.acknowledged_at AS acknowledgedAt,
            s.acknowledged_by_name AS acknowledgedByName,
            s.created_at AS createdAt, s.scanned_by AS scannedById, COALESCE(u.name, 'Officer') AS scannedByName, u.role AS scannedByRole
     FROM scans_app s LEFT JOIN user_app u ON u.id = s.scanned_by ORDER BY s.id ASC`
  );

  const scansByLot = {};
  for (const scan of allScans) {
    const key = (scan.lotNumber || '').toUpperCase();
    if (!scansByLot[key]) scansByLot[key] = [];
    scansByLot[key].push(scan);

    const rawKey = key.replace(/^(ZIP-PO-|DORI-PO-|DOORI-PO-|PO-|ZIP-|DORI-|DOORI-|RGP[-/]?)/, '');
    if (rawKey && rawKey !== key) {
      if (!scansByLot[rawKey]) scansByLot[rawKey] = [];
      scansByLot[rawKey].push(scan);
    }
    const digitsOnly = key.replace(/[^0-9]/g, '');
    if (digitsOnly && digitsOnly !== key && digitsOnly !== rawKey) {
      if (!scansByLot[digitsOnly]) scansByLot[digitsOnly] = [];
      scansByLot[digitsOnly].push(scan);
    }
  }

  // Build fast Lot -> Supervisor map from cutting_header so every lot carries its exact supervisor
  const cuttingSupMap = {};
  try {
    const [chRows] = await pool.query(
      "SELECT Lot_Number, Supervisor FROM cutting_header WHERE Supervisor IS NOT NULL AND TRIM(Supervisor) != ''"
    );
    for (const ch of chRows) {
      if (ch.Lot_Number && ch.Supervisor) {
        cuttingSupMap[String(ch.Lot_Number).trim().toUpperCase()] = String(ch.Supervisor).trim();
      }
    }
  } catch {}

  const matchedScanIds = new Set();
  const poItems = pos.map((po) => {
    const poNum = po.po_number || `PO-${po.id}`;
    const cleanNum = poNum.toUpperCase();
    const rawNum = cleanNum.replace(/^(ZIP-PO-|DORI-PO-|DOORI-PO-|PO-|ZIP-|DORI-|DOORI-)/, '');
    const digitsNum = cleanNum.replace(/[^0-9]/g, '');
    const designKey = String(po.design_name || '').trim().toUpperCase();
    const resolvedSup = po.supervisor_name
      || cuttingSupMap[cleanNum]
      || cuttingSupMap[rawNum]
      || cuttingSupMap[designKey]
      || '';
    const subSeries = (po.subType || '').toUpperCase();
    const digitsCandidates = (digitsNum && scansByLot[digitsNum])
      ? scansByLot[digitsNum].filter((s) => {
          const sl = String(s.lotNumber || '').toUpperCase();
          if (subSeries === 'ZIP' || cleanNum.startsWith('ZIP')) return !sl.startsWith('DORI') && !sl.startsWith('DOORI') && !sl.startsWith('RGP');
          if (subSeries === 'DORI' || cleanNum.startsWith('DORI') || cleanNum.startsWith('DOORI')) return !sl.startsWith('ZIP') && !sl.startsWith('RGP');
          return !sl.startsWith('ZIP') && !sl.startsWith('DORI') && !sl.startsWith('DOORI') && !sl.startsWith('RGP');
        })
      : [];
    const lotScans = scansByLot[cleanNum] || scansByLot[rawNum] || digitsCandidates || [];
    lotScans.forEach((s) => matchedScanIds.add(s.id));

    const gateInwardScan = lotScans.find(
      s => s.scanStage === 'GATE_INWARD' || (s.note && s.note.includes('[GATE ENTRY]')) || s.status === 'pending'
    );
    const storeScan = lotScans.find(
      s => s.scanStage === 'STORE_INWARD' || (s.note && s.note.includes('[STORE INWARD]'))
    );
    const supervisorScan = lotScans.find(
      s => s.scanStage === 'SUPERVISOR_PICKUP' || (s.note && s.note.includes('[SUPERVISOR PICKUP]')) || s.status === 'completed'
    );

    const lastScan = lotScans[lotScans.length - 1] || null;
    const hasFinalClosed = lotScans.some(
      s => s.scanStage === 'SUPERVISOR_PICKUP' && (s.status === 'completed' || (s.note && s.note.includes('FINAL')))
    );

    let currentStage = 'GENERATED';
    let statusDisplay = 'Open';
    let progressPercent = 10;
    let currentStep = 0;

    if (hasFinalClosed || po.received_date || po.received_by || po.status === 'Received') {
      currentStage = 'CLOSED';
      statusDisplay = 'Closed';
      progressPercent = 100;
      currentStep = 3;
    } else if (lastScan && (lastScan.scanStage === 'STORE_INWARD' || (lastScan.note && lastScan.note.includes('[STORE INWARD]')))) {
      currentStage = 'AT_STORE';
      statusDisplay = 'In Store (Awaiting Supervisor)';
      progressPercent = 66;
      currentStep = 2;
    } else if ((lastScan && (lastScan.scanStage === 'GATE_INWARD' || (lastScan.note && lastScan.note.includes('[GATE ENTRY]')))) || po.gate_date || po.gate_person || po.status === 'At Gate') {
      currentStage = 'AT_GATE';
      statusDisplay = (lastScan && lastScan.status === 'pending') ? 'At Gate (Half/Partial)' : 'At Gate (Complete)';
      progressPercent = 33;
      currentStep = 1;
    } else if (lastScan && lastScan.scanStage === 'SUPERVISOR_PICKUP') {
      currentStage = 'PARTIAL_RECEIVED';
      statusDisplay = 'Half Received';
      progressPercent = 50;
      currentStep = 2;
    }

    let totalQty = 0;
    let unit = 'PCS';
    let itemsCount = 0;
    if (po.items) {
      try {
        const parsedItems = typeof po.items === 'string' ? JSON.parse(po.items) : po.items;
        if (Array.isArray(parsedItems)) {
          itemsCount = parsedItems.length;
          totalQty = parsedItems.reduce((acc, it) => acc + (Number(it.qty) || 0), 0);
          if (parsedItems[0] && parsedItems[0].unit) unit = parsedItems[0].unit;
        }
      } catch { }
    }

    return {
      id: `po-${po.id}`,
      docType: 'PO',
      poNumber: poNum,
      lotNumber: poNum,
      vendor: po.vendor_name || 'Vendor',
      designName: po.design_name || '',
      designCategory: po.design_category || '',
      supervisor: resolvedSup,
      supervisorName: resolvedSup,
      requestedBy: po.prepared_by ? `${po.prepared_by}${po.requisition_raised_by ? ` (Requisition: ${po.requisition_raised_by})` : ''}` : (po.requisition_raised_by || ''),
      date: po.date,
      status: statusDisplay,
      currentStage,
      totalStages: 3,
      currentStep,
      progressPercent,
      totalQuantity: totalQty || 1,
      unit,
      itemsCount,
      subType: po.subType || 'PO',
      gateInwardScan: gateInwardScan
        ? {
          officer: gateInwardScan.scannedByName,
          time: gateInwardScan.createdAt,
          note: gateInwardScan.note,
          status: gateInwardScan.status,
          eventId: gateInwardScan.eventId,
          deliveryStatus: gateInwardScan.deliveryStatus,
          deliveredAt: gateInwardScan.deliveredAt,
          acknowledgedAt: gateInwardScan.acknowledgedAt,
          acknowledgedByName: gateInwardScan.acknowledgedByName,
        }
        : (po.gate_person || po.gate_date ? {
          officer: po.gate_person || 'Gate Security',
          time: po.gate_date || po.date,
          note: 'Gate entry recorded in system',
          status: 'completed',
        } : null),
      storeScan: storeScan
        ? {
          officer: storeScan.scannedByName,
          time: storeScan.createdAt,
          note: storeScan.note,
          status: storeScan.status,
          eventId: storeScan.eventId,
        }
        : null,
      supervisorScan: supervisorScan
        ? {
          officer: supervisorScan.scannedByName,
          time: supervisorScan.createdAt,
          note: supervisorScan.note,
          status: supervisorScan.status,
          eventId: supervisorScan.eventId,
          deliveryStatus: supervisorScan.deliveryStatus,
          deliveredAt: supervisorScan.deliveredAt,
          acknowledgedAt: supervisorScan.acknowledgedAt,
          acknowledgedByName: supervisorScan.acknowledgedByName,
        }
        : (po.received_by || po.received_date ? {
          officer: po.received_by || po.supervisor_name || 'Supervisor',
          time: po.received_date,
          note: 'Material received and verified in warehouse',
          status: 'completed',
        } : null),
      historyCount: lotScans.length,
    };
  });

  const rgpItems = rgps.map((rgp) => {
    const rgpNo = (rgp.rgpNo || `RGP-${rgp.id}`).toUpperCase();
    const rawNum = rgpNo.replace(/^(RGP[-/]?)/, '');
    const cleanDigits = rgpNo.replace(/[^0-9]/g, '');
    const lotScans = scansByLot[rgpNo] || scansByLot[rawNum] || scansByLot[cleanDigits] || [];

    const gateOutScan = lotScans.find(s => s.scanStage === 'GATE_OUT' || (s.note && s.note.includes('[GATE OUT]')));
    const gateInScan = lotScans.find(s => s.scanStage === 'GATE_IN' || (s.note && s.note.includes('[GATE IN]')));
    const storeScan = lotScans.find(s => s.scanStage === 'STORE_INWARD' || (s.note && s.note.includes('[STORE INWARD]')));
    const supervisorScan = lotScans.find(s => s.scanStage === 'SUPERVISOR_INWARD' || (s.note && s.note.includes('[SUPERVISOR INWARD]')));
    lotScans.forEach((s) => matchedScanIds.add(s.id));

    const lastRgpScan = lotScans[lotScans.length - 1] || null;
    const hasFinalRgpClosed = lotScans.some(
      s => s.scanStage === 'SUPERVISOR_INWARD' && (s.status === 'completed' || (s.note && s.note.includes('FINAL')))
    );

    let currentStage = 'GENERATED';
    let statusDisplay = 'Open';
    let progressPercent = 10;
    let currentStep = 0;

    if (hasFinalRgpClosed) {
      currentStage = 'CLOSED';
      statusDisplay = 'Closed';
      progressPercent = 100;
      currentStep = 3;
    } else if (lastRgpScan && (lastRgpScan.scanStage === 'STORE_INWARD' || (lastRgpScan.note && lastRgpScan.note.includes('[STORE INWARD]')))) {
      currentStage = 'AT_STORE';
      statusDisplay = 'In Store (Awaiting Supervisor)';
      progressPercent = 75;
      currentStep = 2;
    } else if (lastRgpScan && lastRgpScan.scanStage === 'GATE_IN') {
      currentStage = 'GATE_IN';
      statusDisplay = lastRgpScan.status === 'pending' ? 'At Gate (Half/Partial Return)' : 'At Gate (Complete Return)';
      progressPercent = lastRgpScan.status === 'pending' ? 60 : 80;
      currentStep = 2;
    } else if (lastRgpScan && lastRgpScan.scanStage === 'SUPERVISOR_INWARD') {
      currentStage = 'PARTIAL_RECEIVED';
      statusDisplay = 'Half Received (Partial Return)';
      progressPercent = 50;
      currentStep = 2;
    } else if (lastRgpScan && lastRgpScan.scanStage === 'GATE_OUT') {
      currentStage = 'GATE_OUT';
      statusDisplay = 'Gate Out';
      progressPercent = 33;
      currentStep = 1;
    }

    let totalQty = 0;
    let unit = 'PCS';
    let itemsCount = 0;
    if (rgp.entries) {
      try {
        const ents = typeof rgp.entries === 'string' ? JSON.parse(rgp.entries) : rgp.entries;
        if (Array.isArray(ents)) {
          itemsCount = ents.length;
          totalQty = ents.reduce((acc, it) => acc + (Number(it.qty1) || Number(it.qty2) || 0), 0);
          if (ents[0] && ents[0].uom) unit = ents[0].uom;
        }
      } catch { }
    }

    return {
      id: `rgp-${rgp.id}`,
      docType: 'RGP',
      rgpNumber: rgpNo,
      lotNumber: rgpNo,
      vendor: rgp.vendor || 'Vendor',
      purpose: rgp.purpose || 'Job Work',
      department: rgp.department || '',
      vehicleNo: rgp.vehicleNo || '',
      date: rgp.date,
      expectedReturnDate: rgp.expectedReturnDate,
      isOldRgp: Boolean(rgp.isOldRgp),
      status: currentStage === 'CLOSED' ? 'Closed' : (currentStage === 'GATE_IN' ? 'At Gate' : (currentStage === 'GATE_OUT' ? 'Gate Out' : 'Open')),
      currentStage,
      totalStages: 3,
      currentStep: currentStage === 'CLOSED' ? 3 : (currentStage === 'GATE_IN' ? 2 : (currentStage === 'GATE_OUT' ? 1 : 0)),
      progressPercent: currentStage === 'CLOSED' ? 100 : (currentStage === 'GATE_IN' ? 66 : (currentStage === 'GATE_OUT' ? 33 : 10)),
      totalQuantity: totalQty || 1,
      unit,
      itemsCount,
      gateOutScan: gateOutScan
        ? {
          officer: gateOutScan.scannedByName,
          time: gateOutScan.createdAt,
          note: gateOutScan.note,
          status: gateOutScan.status,
          eventId: gateOutScan.eventId,
          deliveryStatus: gateOutScan.deliveryStatus,
          deliveredAt: gateOutScan.deliveredAt,
          acknowledgedAt: gateOutScan.acknowledgedAt,
          acknowledgedByName: gateOutScan.acknowledgedByName,
        }
        : null,
      gateInScan: gateInScan
        ? {
          officer: gateInScan.scannedByName,
          time: gateInScan.createdAt,
          note: gateInScan.note,
          status: gateInScan.status,
          eventId: gateInScan.eventId,
          deliveryStatus: gateInScan.deliveryStatus,
          deliveredAt: gateInScan.deliveredAt,
          acknowledgedAt: gateInScan.acknowledgedAt,
          acknowledgedByName: gateInScan.acknowledgedByName,
        }
        : null,
      storeScan: storeScan
        ? {
          officer: storeScan.scannedByName,
          time: storeScan.createdAt,
          note: storeScan.note,
          status: storeScan.status,
          eventId: storeScan.eventId,
          deliveryStatus: storeScan.deliveryStatus,
          deliveredAt: storeScan.deliveredAt,
          acknowledgedAt: storeScan.acknowledgedAt,
          acknowledgedByName: storeScan.acknowledgedByName,
        }
        : null,
      supervisorScan: supervisorScan
        ? {
          officer: supervisorScan.scannedByName,
          time: supervisorScan.createdAt,
          note: supervisorScan.note,
          status: supervisorScan.status,
          eventId: supervisorScan.eventId,
          deliveryStatus: supervisorScan.deliveryStatus,
          deliveredAt: supervisorScan.deliveredAt,
          acknowledgedAt: supervisorScan.acknowledgedAt,
          acknowledgedByName: supervisorScan.acknowledgedByName,
        }
        : null,
      historyCount: lotScans.length,
    };
  });

  // Include ANY scanned old RGP, PO, ZIP, or DORI from scans_app that fell outside LIMIT 30/50
  const unmatchedByLot = new Map();
  for (const scan of allScans) {
    if (matchedScanIds.has(scan.id)) continue;
    const lotKey = String(scan.lotNumber || '').trim().toUpperCase();
    if (!lotKey) continue;
    if (!unmatchedByLot.has(lotKey)) unmatchedByLot.set(lotKey, []);
    unmatchedByLot.get(lotKey).push(scan);
  }
  for (const [lotKey, lotScans] of unmatchedByLot.entries()) {
    const isRgpLot = lotKey.startsWith('RGP') || lotScans.some(s => s.scanStage === 'GATE_OUT' || s.scanStage === 'GATE_IN' || s.scanStage === 'SUPERVISOR_INWARD');
    const lastScan = lotScans[lotScans.length - 1] || null;
    if (isRgpLot) {
      const gateOutScan = lotScans.find(s => s.scanStage === 'GATE_OUT' || (s.note && s.note.includes('[GATE OUT]')));
      const gateInScan = lotScans.find(s => s.scanStage === 'GATE_IN' || (s.note && s.note.includes('[GATE IN]')));
      const storeScan = lotScans.find(s => s.scanStage === 'STORE_INWARD' || (s.note && s.note.includes('[STORE INWARD]')));
      const supervisorScan = lotScans.find(s => s.scanStage === 'SUPERVISOR_INWARD' || (s.note && s.note.includes('[SUPERVISOR INWARD]')));
      const hasFinalClosed = lotScans.some(s => s.scanStage === 'SUPERVISOR_INWARD' && (s.status === 'completed' || (s.note && s.note.includes('FINAL'))));
      let currentStage = 'GATE_IN';
      if (hasFinalClosed) currentStage = 'CLOSED';
      else if (lastScan && lastScan.scanStage === 'STORE_INWARD') currentStage = 'AT_STORE';
      else if (lastScan && lastScan.scanStage === 'GATE_IN') currentStage = 'GATE_IN';
      else if (lastScan && lastScan.scanStage === 'GATE_OUT') currentStage = 'GATE_OUT';
      rgpItems.push({
        id: `rgp-scan-${lotKey}`,
        docType: 'RGP',
        rgpNumber: lotKey,
        lotNumber: lotKey,
        vendor: 'RGP Party',
        purpose: 'Job Work (Old RGP)',
        department: '',
        vehicleNo: '',
        date: lastScan?.createdAt || null,
        expectedReturnDate: null,
        isOldRgp: true,
        status: currentStage === 'CLOSED' ? 'Closed' : (currentStage === 'AT_STORE' ? 'In Store' : 'At Gate'),
        currentStage,
        totalStages: 3,
        currentStep: currentStage === 'CLOSED' ? 3 : (currentStage === 'AT_STORE' ? 2 : 1),
        progressPercent: currentStage === 'CLOSED' ? 100 : (currentStage === 'AT_STORE' ? 75 : 33),
        totalQuantity: 1,
        unit: 'PCS',
        itemsCount: 1,
        gateOutScan: gateOutScan ? { officer: gateOutScan.scannedByName, time: gateOutScan.createdAt, note: gateOutScan.note, status: gateOutScan.status, eventId: gateOutScan.eventId } : null,
        gateInScan: gateInScan ? { officer: gateInScan.scannedByName, time: gateInScan.createdAt, note: gateInScan.note, status: gateInScan.status, eventId: gateInScan.eventId } : null,
        storeScan: storeScan ? { officer: storeScan.scannedByName, time: storeScan.createdAt, note: storeScan.note, status: storeScan.status, eventId: storeScan.eventId } : null,
        supervisorScan: supervisorScan ? { officer: supervisorScan.scannedByName, time: supervisorScan.createdAt, note: supervisorScan.note, status: supervisorScan.status, eventId: supervisorScan.eventId } : null,
        historyCount: lotScans.length,
      });
    } else {
      const gateInwardScan = lotScans.find(s => s.scanStage === 'GATE_INWARD' || (s.note && s.note.includes('[GATE ENTRY]')) || s.status === 'pending');
      const storeScan = lotScans.find(s => s.scanStage === 'STORE_INWARD' || (s.note && s.note.includes('[STORE INWARD]')));
      const supervisorScan = lotScans.find(s => s.scanStage === 'SUPERVISOR_PICKUP' || (s.note && s.note.includes('[SUPERVISOR PICKUP]')) || s.status === 'completed');
      const hasFinalClosed = lotScans.some(s => s.scanStage === 'SUPERVISOR_PICKUP' && (s.status === 'completed' || (s.note && s.note.includes('FINAL'))));
      let currentStage = 'AT_GATE';
      if (hasFinalClosed) currentStage = 'CLOSED';
      else if (lastScan && lastScan.scanStage === 'STORE_INWARD') currentStage = 'AT_STORE';
      else if (lastScan && lastScan.scanStage === 'SUPERVISOR_PICKUP') currentStage = 'PARTIAL_RECEIVED';
      const subType = lotKey.startsWith('ZIP') ? 'ZIP' : (lotKey.startsWith('DORI') || lotKey.startsWith('DOORI')) ? 'DORI' : 'STANDARD';
      const rawKey = lotKey.replace(/^(ZIP-PO-|DORI-PO-|DOORI-PO-|PO-|ZIP-|DORI-|DOORI-)/, '');
      const digitsKey = lotKey.replace(/[^0-9]/g, '');
      const resolvedSup = cuttingSupMap[lotKey] || cuttingSupMap[rawKey] || cuttingSupMap[digitsKey] || '';
      poItems.push({
        id: `po-scan-${lotKey}`,
        docType: 'PO',
        poNumber: lotKey,
        lotNumber: lotKey,
        subType,
        vendor: subType === 'ZIP' ? 'Zip Supplier' : subType === 'DORI' ? 'Doori Supplier' : 'Supplier',
        designName: `${subType === 'STANDARD' ? 'Old PO' : subType} ${lotKey}`,
        date: lastScan?.createdAt || null,
        status: currentStage === 'CLOSED' ? 'Closed' : (currentStage === 'AT_STORE' ? 'In Store' : 'At Gate'),
        statusDisplay: currentStage === 'CLOSED' ? 'Closed' : (currentStage === 'AT_STORE' ? 'In Store (Awaiting Supervisor)' : 'At Gate (Complete)'),
        currentStage,
        totalStages: 3,
        currentStep: currentStage === 'CLOSED' ? 3 : (currentStage === 'AT_STORE' ? 2 : 1),
        progressPercent: currentStage === 'CLOSED' ? 100 : (currentStage === 'AT_STORE' ? 66 : 33),
        totalQuantity: 1,
        unit: 'PCS',
        itemsCount: 1,
        supervisorName: resolvedSup,
        gateInwardScan: gateInwardScan ? { officer: gateInwardScan.scannedByName, time: gateInwardScan.createdAt, note: gateInwardScan.note, status: gateInwardScan.status, eventId: gateInwardScan.eventId } : null,
        storeScan: storeScan ? { officer: storeScan.scannedByName, time: storeScan.createdAt, note: storeScan.note, status: storeScan.status, eventId: storeScan.eventId } : null,
        supervisorScan: supervisorScan ? { officer: supervisorScan.scannedByName, time: supervisorScan.createdAt, note: supervisorScan.note, status: supervisorScan.status, eventId: supervisorScan.eventId } : null,
        historyCount: lotScans.length,
      });
    }
  }

  // If logged-in user is a Supervisor, show ONLY lots assigned to them!
  const isSupViewer = req.user && req.user.role === 'supervisor';
  const filteredPoItems = isSupViewer
    ? poItems.filter((item) => item.supervisorName && isSupervisorNameMatch(req.user.name, item.supervisorName))
    : poItems;

  const latestScanMs = (it) => {
    const times = [
      it.supervisorScan?.time,
      it.storeScan?.time,
      it.gateInwardScan?.time,
      it.gateInScan?.time,
      it.gateOutScan?.time,
      it.date,
    ]
      .filter(Boolean)
      .map((t) => new Date(t).getTime())
      .filter((n) => !Number.isNaN(n));
    return times.length ? Math.max(...times) : 0;
  };
  filteredPoItems.sort((a, b) => latestScanMs(b) - latestScanMs(a));
  rgpItems.sort((a, b) => latestScanMs(b) - latestScanMs(a));

  res.json({
    pos: filteredPoItems,
    rgps: rgpItems,
    totalPos: filteredPoItems.length,
    totalRgps: rgpItems.length,
    activePos: filteredPoItems.filter(p => p.currentStage !== 'CLOSED').length,
    closedPos: filteredPoItems.filter(p => p.currentStage === 'CLOSED').length,
    activeRgps: rgpItems.filter(r => r.currentStage !== 'CLOSED').length,
    closedRgps: rgpItems.filter(r => r.currentStage === 'CLOSED').length,
  });
}));

/**
 * POST /scans/close-po
 */
router.post('/close-po', requireRole('admin'), wrap(async (req, res) => {
  const { poNumber, reason } = req.body;
  if (!poNumber) return res.status(400).json({ error: 'poNumber is required' });

  const cleanPo = poNumber.toUpperCase().startsWith('PO-') ? poNumber.toUpperCase() : `PO-${poNumber.toUpperCase()}`;
  const rawPo = cleanPo.replace(/^PO-/, '');

  await pool.query("UPDATE purchase_orders SET status = 'Closed' WHERE poNumber = ? OR poNumber = ?", [cleanPo, rawPo]);
  await pool.query("UPDATE purchase_orders_app SET status = 'Closed' WHERE po_number = ? OR po_number = ?", [cleanPo, rawPo]).catch(() => { });
  await pool.query("UPDATE materials_app SET status = 'Closed' WHERE lot_number = ? OR lot_number = ?", [cleanPo, rawPo]).catch(() => { });

  await logAudit({
    eventType: 'MANUAL_PO_CLOSED',
    lotNumber: cleanPo,
    userId: req.user.id,
    userName: req.user.name,
    userRole: req.user.role,
    details: { reason: reason || 'Manual Admin Closure' },
  });

  res.json({ success: true, message: `PO ${cleanPo} successfully closed.` });
}));

/**
 * POST /scans/close-rgp
 */
router.post('/close-rgp', requireRole('admin'), wrap(async (req, res) => {
  const { rgpNo, reason } = req.body;
  if (!rgpNo) return res.status(400).json({ error: 'rgpNo is required' });

  const cleanRgp = rgpNo.toUpperCase().startsWith('RGP-') ? rgpNo.toUpperCase() : `RGP-${rgpNo.toUpperCase()}`;
  const rawRgp = cleanRgp.replace(/^RGP-/, '');

  await pool.query("UPDATE rgp SET status = 'Closed' WHERE rgpNo = ? OR rgpNo = ?", [cleanRgp, rawRgp]);
  await pool.query("UPDATE materials_app SET status = 'Closed' WHERE lot_number = ? OR lot_number = ?", [cleanRgp, rawRgp]).catch(() => { });

  await logAudit({
    eventType: 'MANUAL_RGP_CLOSED',
    lotNumber: cleanRgp,
    userId: req.user.id,
    userName: req.user.name,
    userRole: req.user.role,
    details: { reason: reason || 'Manual Admin Closure' },
  });

  res.json({ success: true, message: `RGP ${cleanRgp} successfully closed.` });
}));

/**
 * POST /scans/force-close
 * Admin one-click closure for PO, ZIP, DORI, or RGP:
 * fills any missing scan stages in scans_app and marks the order Closed/Completed.
 */
router.post('/force-close', requireRole('admin'), wrap(async (req, res) => {
  const rawInput = String(req.body?.docNumber || req.body?.poNumber || req.body?.rgpNo || '').trim();
  const requestedType = String(req.body?.docType || 'AUTO').trim().toUpperCase();
  const reason = String(req.body?.reason || '').trim() || 'Closed by Admin (all missing scans completed)';
  if (!rawInput) {
    return res.status(400).json({ error: 'Please enter a PO, ZIP, DORI, or RGP number.' });
  }

  const upper = rawInput.toUpperCase();
  const digits = upper.replace(/[^0-9]/g, '');

  let docType = requestedType;
  if (docType === 'AUTO') {
    if (upper.startsWith('RGP')) docType = 'RGP';
    else if (upper.startsWith('ZIP')) docType = 'ZIP';
    else if (upper.startsWith('DORI') || upper.startsWith('DOORI')) docType = 'DORI';
    else docType = 'PO';
  }

  let fastHint = null;
  if (binarySearchService.isWarmedUp) {
    fastHint = binarySearchService.lookupFast(
      upper,
      docType === 'RGP' ? 'RGP' : docType === 'ZIP' ? 'ZIP' : docType === 'DORI' ? 'DORI' : null
    );
  }

  let canonicalLot = upper;
  if (docType === 'RGP') {
    canonicalLot = (fastHint && fastHint.rgpNumber)
      ? String(fastHint.rgpNumber).toUpperCase()
      : (upper.startsWith('RGP') ? upper : `RGP-${upper}`);
  } else if (docType === 'ZIP') {
    canonicalLot = (fastHint && fastHint.poNumber)
      ? String(fastHint.poNumber).toUpperCase()
      : (upper.startsWith('ZIP') ? upper : `ZIP-PO-${digits || upper}`);
  } else if (docType === 'DORI') {
    canonicalLot = (fastHint && fastHint.poNumber)
      ? String(fastHint.poNumber).toUpperCase()
      : (upper.startsWith('DORI') || upper.startsWith('DOORI') ? upper : `DORI-PO-${digits || upper}`);
  } else {
    canonicalLot = (fastHint && fastHint.poNumber)
      ? String(fastHint.poNumber).toUpperCase()
      : (upper.startsWith('PO-') ? upper : `PO-${upper}`);
  }

  const variants = Array.from(new Set([
    canonicalLot,
    upper,
    digits,
    digits ? `PO-${digits}` : '',
    digits ? `ZIP-${digits}` : '',
    digits ? `ZIP-PO-${digits}` : '',
    digits ? `DORI-${digits}` : '',
    digits ? `DORI-PO-${digits}` : '',
    digits ? `RGP-${digits}` : '',
    digits ? `RGP/2026/${digits}` : '',
  ].filter(Boolean)));

  const placeholders = variants.map(() => '?').join(',');

  // Ensure materials_app row exists and mark Closed
  let materialId = null;
  const [matRows] = await pool.query(
    `SELECT id FROM materials_app WHERE UPPER(lot_number) IN (${placeholders}) LIMIT 1`,
    variants
  );
  if (matRows.length > 0) {
    materialId = matRows[0].id;
    await pool.query("UPDATE materials_app SET status = 'Closed' WHERE id = ?", [materialId]);
  } else {
    const [insMat] = await pool.query(
      "INSERT INTO materials_app (lot_number, material_name, status) VALUES (?, ?, 'Closed')",
      [canonicalLot, `${docType} ${canonicalLot}`]
    );
    materialId = insMat.insertId;
  }

  // Find existing scan stages for this document
  const [existingScans] = await pool.query(
    `SELECT scan_stage FROM scans_app WHERE UPPER(bill_no) IN (${placeholders})`,
    variants
  );
  const existingStages = new Set(existingScans.map((s) => String(s.scan_stage || '').toUpperCase()));

  const requiredStages = docType === 'RGP'
    ? ['GATE_OUT', 'GATE_IN', 'STORE_INWARD', 'SUPERVISOR_INWARD']
    : ['GATE_INWARD', 'STORE_INWARD', 'SUPERVISOR_PICKUP'];

  let addedStages = 0;
  for (const stage of requiredStages) {
    if (!existingStages.has(stage)) {
      const isFinal = stage === 'SUPERVISOR_PICKUP' || stage === 'SUPERVISOR_INWARD';
      const noteText = isFinal
        ? `[ADMIN FORCE CLOSED] ${reason} (FINAL)`
        : `[ADMIN FORCE CLOSED] ${stage} marked complete by ${req.user.name}`;
      await pool.query(
        `INSERT INTO scans_app (material_id, bill_no, scanned_by, status, scan_stage, note, event_id, delivery_status)
         VALUES (?, ?, ?, 'completed', ?, ?, ?, 'acknowledged')`,
        [
          materialId,
          canonicalLot,
          req.user.id,
          stage,
          noteText,
          `ADMIN-CLOSE-${stage}-${Date.now()}`,
        ]
      );
      addedStages++;
    }
  }

  // Update any matching order tables
  await pool.query(`UPDATE purchase_orders SET status = 'Closed' WHERE UPPER(poNumber) IN (${placeholders})`, variants).catch(() => {});
  await pool.query(`UPDATE purchase_orders_app SET status = 'Closed' WHERE UPPER(po_number) IN (${placeholders})`, variants).catch(() => {});
  await pool.query(`UPDATE old_purchase_orders SET status = 'Received' WHERE UPPER(po_number) IN (${placeholders})`, variants).catch(() => {});
  await pool.query(`UPDATE old_zip SET status = 'Received' WHERE UPPER(po_number) IN (${placeholders})`, variants).catch(() => {});
  await pool.query(`UPDATE old_doori SET status = 'Received' WHERE UPPER(po_number) IN (${placeholders})`, variants).catch(() => {});
  await pool.query(`UPDATE rgp SET status = 'Closed' WHERE UPPER(rgpNo) IN (${placeholders})`, variants).catch(() => {});
  await pool.query(`UPDATE old_rgp SET status = 'Closed' WHERE UPPER(rgp_no) IN (${placeholders})`, variants).catch(() => {});

  // Stop pending alarms/notifications for this lot
  for (const v of variants) {
    await acknowledgeLot(v, req.user.id, req.user.name).catch(() => {});
  }

  await logAudit({
    eventType: 'ADMIN_FORCE_CLOSED',
    lotNumber: canonicalLot,
    userId: req.user.id,
    userName: req.user.name,
    userRole: req.user.role,
    details: { docType, reason, addedStages },
  });

  res.json({
    success: true,
    docType,
    docNumber: canonicalLot,
    addedStages,
    message: `${docType} ${canonicalLot} closed & all scan stages completed.`,
  });
}));

/**
 * GET /scans/sheet-compare
 * Compare latest MySQL scans (scans_app) against live Google Sheets (PO, RGP, ZIP, DORI)
 * so Admin can see which scans updated in Google Sheet vs which need syncing.
 */
router.get('/sheet-compare', requireRole('admin'), wrap(async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit) || 200, 10), 500);
  const rawDate = typeof req.query.date === 'string' ? req.query.date.trim() : '';
  const selectedDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : null;
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) {
    return res.status(400).json({ error: 'GOOGLE_API_KEY is not configured on the server.' });
  }

  const dateWhere = selectedDate ? 'WHERE DATE(s.created_at) = ?' : '';
  const queryParams = selectedDate ? [selectedDate, limit * 2] : [limit * 2];

  const [scanRows] = await pool.query(
    `SELECT s.id, s.bill_no AS billNo, s.scan_stage AS scanStage, s.status, s.note,
            s.created_at AS createdAt, COALESCE(u.name, 'Officer') AS scannedByName
     FROM scans_app s
     LEFT JOIN user_app u ON u.id = s.scanned_by
     ${dateWhere}
     ORDER BY s.created_at DESC, s.id DESC
     LIMIT ?`,
    queryParams
  );

  // Keep latest scan per bill_no (up to limit)
  const latestByBill = new Map();
  for (const r of scanRows) {
    const key = String(r.billNo || '').trim().toUpperCase();
    if (!key || latestByBill.has(key)) continue;
    latestByBill.set(key, r);
    if (latestByBill.size >= limit) break;
  }

  const poId = extractSpreadsheetId(process.env.PO_SPREADSHEET_ID || '1hy43mDxXtGVq4jeMV_NxX25Q7tnX55NnplN7eqpT74k');
  const rgpId = extractSpreadsheetId(process.env.RGP_SPREADSHEET_ID || '1BZ-ufmxeqa9XdU-jkuIgeNxHvhnYKjWj4UpnI3bHJKo');
  const zipId = extractSpreadsheetId(process.env.zip_google_sheet || process.env.ZIP_SPREADSHEET_ID || '16mifNw0WMIlnZ1XRHsuH_8kVUm_6Y1O3uVsoM-Hjppo');
  const doriId = extractSpreadsheetId(process.env.dori_google_sheet || process.env.DORI_SPREADSHEET_ID || '1LjwZqU26F0xwL1tEyps8txsM1qS8LLUuE-sy_4CQK6k');

  const [poMainRows, rgpRows, zipRows, doriRows] = await Promise.all([
    fetchSheetValues(poId, 'PO_Main!A1:S', apiKey).catch(() => []),
    fetchSheetValues(rgpId, 'Fabric_RGP!A1:W', apiKey).catch(() => []),
    fetchSheetValues(zipId, 'ZipPurchaseOrders!A1:Z', apiKey).catch(() => []),
    fetchSheetValues(doriId, 'DoriPurchaseOrders!A1:Z', apiKey).catch(() => []),
  ]);

  const buildLookup = (rows, keyCols, mapper) => {
    const exact = new Map();
    const tail = new Map();
    if (rows.length < 2) return { exact, tail };
    const h = buildHeaderIndex(rows[0]);
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i];
      let idVal = '';
      for (const k of keyCols) {
        idVal = cell(r, h, k);
        if (idVal) break;
      }
      if (!idVal) continue;
      const upperId = idVal.toUpperCase();
      const entry = mapper(r, h, upperId);
      exact.set(upperId, entry);
      const digits = upperId.replace(/^(ZIP-PO-|DORI-PO-|DOORI-PO-|PO-|ZIP-|DORI-|DOORI-|RGP[-/]?)/, '').replace(/^20\d{2}[/-]?/, '');
      if (digits) tail.set(digits, entry);
    }
    return { exact, tail };
  };

  const poLookup = buildLookup(poMainRows, ['po #', 'po no', 'po_number'], (r, h, id) => ({
    sheetRef: id,
    sheetStatus: cell(r, h, 'status'),
    gateInfo: cell(r, h, 'gate in at'),
    receivedInfo: cell(r, h, 'received at'),
    updatedAt: cell(r, h, 'updated at'),
  }));

  const rgpLookup = buildLookup(rgpRows, ['rgp no', 'rgp no.', 'rgp #'], (r, h, id) => ({
    sheetRef: id,
    sheetStatus: cell(r, h, 'status'),
    gateInfo: cell(r, h, 'gate in by', 'gate out by', 'gate in at', 'gate out at'),
    receivedInfo: cell(r, h, 'return date'),
    updatedAt: cell(r, h, 'updated at'),
  }));

  const zipLookup = buildLookup(zipRows, ['po_number', 'lot number'], (r, h, id) => ({
    sheetRef: id,
    sheetStatus: cell(r, h, 'status'),
    gateInfo: cell(r, h, 'gate entry person', 'gate entry date'),
    receivedInfo: cell(r, h, 'material received by', 'material received date'),
    updatedAt: cell(r, h, 'material entry date', 'gate entry date'),
  }));

  const doriLookup = buildLookup(doriRows, ['po_number', 'lot number'], (r, h, id) => ({
    sheetRef: id,
    sheetStatus: cell(r, h, 'status'),
    gateInfo: cell(r, h, 'gate entry person', 'gate entry date'),
    receivedInfo: cell(r, h, 'material received by', 'material received date'),
    updatedAt: cell(r, h, 'material entry date', 'gate entry date'),
  }));

  const items = [];
  for (const [billNo, scan] of latestByBill.entries()) {
    const stage = String(scan.scanStage || '').toUpperCase();
    const isRgp = billNo.startsWith('RGP') || stage === 'GATE_OUT' || stage === 'GATE_IN' || stage === 'SUPERVISOR_INWARD';
    const isZip = billNo.startsWith('ZIP');
    const isDori = billNo.startsWith('DORI') || billNo.startsWith('DOORI');
    const docType = isRgp ? 'RGP' : isZip ? 'ZIP' : isDori ? 'DORI' : 'PO';

    const lookup = isRgp ? rgpLookup : isZip ? zipLookup : isDori ? doriLookup : poLookup;
    const rawTail = billNo.replace(/^(ZIP-PO-|DORI-PO-|DOORI-PO-|PO-|ZIP-|DORI-|DOORI-|RGP[-/]?)/, '').replace(/^20\d{2}[/-]?/, '');
    const sheetRow = lookup.exact.get(billNo) || (rawTail ? lookup.tail.get(rawTail) : null) || null;

    let inSync = false;
    let mismatchReason = '';

    if (!sheetRow) {
      mismatchReason = 'Not found in Google Sheet';
    } else {
      const stLower = String(sheetRow.sheetStatus || '').toLowerCase();
      if (stage === 'GATE_OUT') {
        inSync = stLower.includes('gate out') || !!sheetRow.gateInfo;
        if (!inSync) mismatchReason = `Sheet status is "${sheetRow.sheetStatus || 'Active'}" (Gate Out missing)`;
      } else if (stage === 'GATE_IN' || stage === 'GATE_INWARD') {
        inSync = stLower.includes('gate') || stLower.includes('store') || stLower.includes('receiv') || stLower.includes('clos') || !!sheetRow.gateInfo;
        if (!inSync) mismatchReason = `Sheet status is "${sheetRow.sheetStatus || 'Open'}" (Gate In missing)`;
      } else if (stage === 'STORE_INWARD') {
        inSync = stLower.includes('store') || stLower.includes('receiv') || stLower.includes('clos');
        if (!inSync) mismatchReason = `Sheet status is "${sheetRow.sheetStatus || 'Open'}" (In Store missing)`;
      } else if (stage === 'SUPERVISOR_PICKUP' || stage === 'SUPERVISOR_INWARD') {
        inSync = stLower.includes('receiv') || stLower.includes('clos') || stLower.includes('half') || !!sheetRow.receivedInfo;
        if (!inSync) mismatchReason = `Sheet status is "${sheetRow.sheetStatus || 'Open'}" (Supervisor receipt missing)`;
      } else {
        inSync = !!sheetRow.sheetStatus && !['active', 'open', 'pending'].includes(stLower);
        if (!inSync) mismatchReason = `Sheet status is "${sheetRow.sheetStatus || 'Pending'}"`;
      }
    }

    items.push({
      id: scan.id,
      billNo,
      docType,
      scanStage: stage || 'SCAN',
      mysqlStatus: scan.status,
      scannedByName: scan.scannedByName,
      scannedAt: scan.createdAt,
      note: scan.note || '',
      sheetFound: !!sheetRow,
      sheetRef: sheetRow?.sheetRef || null,
      sheetStatus: sheetRow?.sheetStatus || 'Not Found',
      sheetGateInfo: sheetRow?.gateInfo || '',
      sheetReceivedInfo: sheetRow?.receivedInfo || '',
      sheetUpdatedAt: sheetRow?.updatedAt || '',
      inSync,
      mismatchReason,
    });
  }

  const syncedCount = items.filter((i) => i.inSync).length;
  res.json({
    total: items.length,
    syncedCount,
    outOfSyncCount: items.length - syncedCount,
    items,
  });
}));

/**
 * POST /scans/sheet-sync-one
 * Re-push a MySQL scan (or multiple out-of-sync scans) to Google Apps Script / Sheet.
 */
router.post('/sheet-sync-one', requireRole('admin'), wrap(async (req, res) => {
  const { billNo, docType, scanStage, scannedByName, status, note, items } = req.body || {};

  if (Array.isArray(items) && items.length > 0) {
    const results = [];
    for (const it of items.slice(0, 25)) {
      const r = await syncScanToGoogleScript({
        docType: it.docType || 'PO',
        poNo: it.billNo,
        lotNo: it.billNo,
        scanStage: it.scanStage || 'GATE_INWARD',
        scannedByName: it.scannedByName || req.user.name || 'Officer',
        status: it.mysqlStatus || it.status || 'completed',
        note: it.note || '',
      });
      results.push({ billNo: it.billNo, ...r });
    }
    const okCount = results.filter((r) => r.ok).length;
    return res.json({
      success: okCount > 0,
      syncedCount: okCount,
      total: results.length,
      results,
      message: `Synced ${okCount} of ${results.length} scan(s) to Google Sheet.`,
    });
  }

  if (!billNo) {
    return res.status(400).json({ error: 'billNo is required' });
  }

  const result = await syncScanToGoogleScript({
    docType: docType || (String(billNo).toUpperCase().startsWith('RGP') ? 'RGP' : 'PO'),
    poNo: billNo,
    lotNo: billNo,
    scanStage: scanStage || 'GATE_INWARD',
    scannedByName: scannedByName || req.user.name || 'Officer',
    status: status || 'completed',
    note: note || '',
  });

  res.json({
    success: !!result.ok,
    ...result,
    message: result.ok
      ? `${billNo} synced to Google Sheet successfully.`
      : `Google Sheet sync returned: ${result.error || result.response || result.reason || 'Failed'}`,
  });
}));

/**
 * GET /scans/audit
 */
router.get('/audit', requireRole('admin'), wrap(async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 200);
  const p = Math.max(parseInt(req.query.page) || 1, 1);
  const offset = (p - 1) * limit;

  const result = await queryAuditLogs({
    limit,
    offset,
    eventType: req.query.eventType,
    lotNumber: req.query.lotNumber,
    userId: req.query.userId ? parseInt(req.query.userId) : undefined,
  });

  res.json({
    items: result.items,
    total: result.total,
    page: p,
    hasMore: offset + result.items.length < result.total,
  });
}));

router.get('/my', wrap(async (req, res) => {
  const { limit, offset, page: p } = page(req.query);
  const role = String(req.user.role || '').toLowerCase();
  const where = [];
  const args = [];

  if (role === 'gate') {
    // Share all Gate scans across every Gate ID
    where.push("(u.role = 'gate' OR s.scan_stage IN ('GATE_INWARD', 'GATE_OUT', 'GATE_IN'))");
  } else if (role === 'store') {
    // Share all Gate + Store scans across every Store ID
    where.push("(u.role IN ('gate', 'store') OR s.scan_stage IN ('GATE_INWARD', 'GATE_OUT', 'GATE_IN', 'STORE_INWARD'))");
  } else {
    where.push('s.scanned_by = ?');
    args.push(req.user.id);
  }

  if (req.query.status) { where.push('s.status = ?'); args.push(S.status.parse(req.query.status)); }
  const [items] = await pool.query(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY s.created_at DESC, s.id DESC LIMIT ? OFFSET ?`, [...args, limit, offset]);
  const statsWhere = where[0];
  const [[stats]] = await pool.query(
    `SELECT COUNT(*) AS total, SUM(s.status='completed' OR s.status='Closed') AS completed, SUM(s.status='in_progress') AS inProgress, SUM(s.status='pending') AS pending
     FROM scans_app s LEFT JOIN user_app u ON u.id = s.scanned_by WHERE ${statsWhere}`,
    args.slice(0, role === 'gate' || role === 'store' ? 0 : 1));
  res.json({
    items, page: p, hasMore: items.length === limit,
    stats: { total: +stats.total, completed: +(stats.completed || 0), inProgress: +(stats.inProgress || 0), pending: +(stats.pending || 0) }
  });
}));

router.get('/scanner-details', wrap(async (req, res) => {
  const { limit, offset, page: p } = page(req.query);
  const where = ['1=1'];
  const args = [];
  if (req.query.q) {
    const q = `%${String(req.query.q).trim().slice(0, 100)}%`;
    where.push('(po_no LIKE ? OR material_name LIKE ? OR supplier_name LIKE ? OR assigned_supervisor LIKE ?)');
    args.push(q, q, q, q);
  }
  if (req.query.status && ['pending', 'complete'].includes(req.query.status)) {
    where.push('status = ?');
    args.push(req.query.status);
  }
  if (req.query.billType && ['PO', 'DORI_PO', 'ZIP_PO', 'RGP', 'OTHER'].includes(req.query.billType)) {
    where.push('bill_type = ?');
    args.push(req.query.billType);
  }
  const [items] = await pool.query(
    `SELECT id, po_no AS poNo, bill_type AS billType, material_name AS materialName,
            supplier_name AS supplierName, assigned_supervisor AS assignedSupervisor,
            gate_out AS gateOut, gate_out_at AS gateOutAt,
            gate_in AS gateIn, gate_in_at AS gateInAt,
            store_scan AS storeScan, store_scan_at AS storeScanAt,
            supervisor_scan AS supervisorScan, supervisor_scan_at AS supervisorScanAt,
            current_stage AS currentStage, status,
            created_at AS createdAt, updated_at AS updatedAt
     FROM scanner_details_app
     WHERE ${where.join(' AND ')}
     ORDER BY updated_at DESC, id DESC
     LIMIT ? OFFSET ?`,
    [...args, limit, offset]
  );
  res.json({ items, page: p, hasMore: items.length === limit });
}));

async function ensureOperatorNamesTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS operator_names_app (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(120) NOT NULL UNIQUE,
      role VARCHAR(40) DEFAULT 'gate',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

router.get('/operator-names', wrap(async (req, res) => {
  await ensureOperatorNamesTable();
  const [rows] = await pool.query(
    'SELECT id, name, role, created_at AS createdAt FROM operator_names_app ORDER BY name ASC'
  );
  res.json({
    items: rows,
    names: rows.map((r) => r.name),
  });
}));

router.post('/operator-names', requireRole('admin'), wrap(async (req, res) => {
  await ensureOperatorNamesTable();
  const name = String(req.body?.name || '').trim();
  const role = String(req.body?.role || 'gate').trim().toLowerCase() || 'gate';
  if (!name) {
    return res.status(400).json({ error: 'Name is required' });
  }
  await pool.query(
    'INSERT INTO operator_names_app (name, role) VALUES (?, ?) ON DUPLICATE KEY UPDATE role = VALUES(role)',
    [name, role]
  );
  const [rows] = await pool.query(
    'SELECT id, name, role, created_at AS createdAt FROM operator_names_app ORDER BY name ASC'
  );
  res.json({ ok: true, items: rows, names: rows.map((r) => r.name) });
}));

router.delete('/operator-names/:id', requireRole('admin'), wrap(async (req, res) => {
  await ensureOperatorNamesTable();
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.status(400).json({ error: 'Invalid ID' });
  }
  await pool.query('DELETE FROM operator_names_app WHERE id = ?', [id]);
  const [rows] = await pool.query(
    'SELECT id, name, role, created_at AS createdAt FROM operator_names_app ORDER BY name ASC'
  );
  res.json({ ok: true, items: rows, names: rows.map((r) => r.name) });
}));

router.get('/', requireRole('admin'), wrap(async (req, res) => {
  const { limit, offset, page: p } = page(req.query);
  const where = ['1=1']; const args = [];
  if (req.query.q) { where.push('s.bill_no LIKE ?'); args.push(`%${String(req.query.q).slice(0, 100)}%`); }
  if (req.query.status) { where.push('s.status = ?'); args.push(S.status.parse(req.query.status)); }
  if (req.query.userId) { where.push('s.scanned_by = ?'); args.push(parseInt(req.query.userId)); }
  if (req.query.from) { where.push('s.created_at >= ?'); args.push(new Date(req.query.from)); }
  if (req.query.to) { const t = new Date(req.query.to); t.setUTCHours(23, 59, 59, 999); where.push('s.created_at <= ?'); args.push(t); }
  const [items] = await pool.query(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY s.created_at DESC, s.id DESC LIMIT ? OFFSET ?`, [...args, limit, offset]);
  res.json({ items, page: p, hasMore: items.length === limit });
}));

module.exports = router;
