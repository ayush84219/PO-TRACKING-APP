/***** MATERIALSCAN STANDALONE APPS SCRIPT (PO + RGP + ZIP + DORI) *****/
/* Deploy this in a NEW script.google.com project so your existing Code.gs stays 100% untouched! */

const MS_PO_SHEET_ID   = '1hy43mDxXtGVq4jeMV_NxX25Q7tnX55NnplN7eqpT74k';
const MS_RGP_SHEET_ID  = '1BZ-ufmxeqa9XdU-jkuIgeNxHvhnYKjWj4UpnI3bHJKo';
const MS_DORI_SHEET_ID = '1LjwZqU26F0xwL1tEyps8txsM1qS8LLUuE-sy_4CQK6k';
const MS_ZIP_SHEET_ID  = '16mifNw0WMIlnZ1XRHsuH_8kVUm_6Y1O3uVsoM-Hjppo';

function _msJson(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function _msMergeParams(e) {
  let bodyJson = {};
  try {
    if (e && e.postData && e.postData.contents && String(e.postData.contents).trim().startsWith('{')) {
      bodyJson = JSON.parse(e.postData.contents);
    }
  } catch (_) {}
  return Object.assign({}, bodyJson, (e && e.parameter) ? e.parameter : {});
}

function _msTodayStr() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

function doGet(e) {
  const action = String((e && e.parameter && e.parameter.action) || '').toLowerCase();
  if (action === 'ping') {
    return _msJson({ ok: true, version: 'MATERIALSCAN_STANDALONE_V1', sheets: ['PO', 'RGP', 'ZIP', 'DORI'] });
  }
  return _msJson({ ok: true, service: 'MaterialScan Apps Script Bridge', sheets: ['PO', 'RGP', 'ZIP', 'DORI'] });
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
    const p = _msMergeParams(e);
    const rawAction = String(p.action || '').trim().toLowerCase();
    const docType = String(p.docType || 'PO').trim().toUpperCase();
    const docRef = String(p.rgp || p.po || '').trim().toUpperCase();
    const lotNo = String(p.lotNo || docRef).trim().toUpperCase();

    let scanStage = String(p.scanStage || '').trim().toUpperCase();
    if (!scanStage) {
      if (rawAction === 'gate') scanStage = 'GATE_INWARD';
      else if (rawAction === 'gate_out') scanStage = 'GATE_OUT';
      else if (rawAction === 'store') scanStage = 'STORE_INWARD';
      else if (rawAction === 'material_received' || rawAction === 'supervisor_inward') scanStage = 'SUPERVISOR_PICKUP';
    }

    const name = String(p.name || 'Staff').trim();
    const statusParam = String(p.status || 'Received').trim();
    const note = String(p.note || '').trim();
    const userAgent = String(p.userAgent || p['user-agent'] || 'MaterialScanApp');
    const now = new Date();
    const today = _msTodayStr();

    if (!docRef) return _msJson({ ok: false, error: 'Missing PO/RGP reference' });

    // 1. OLD PO (PO_Main + PO_Logs)
    if (docType === 'PO') {
      const ss = SpreadsheetApp.openById(MS_PO_SHEET_ID);
      const sh = ss.getSheetByName('PO_Main');
      const logs = ss.getSheetByName('PO_Logs');
      if (!sh) return _msJson({ ok: false, error: 'PO_Main sheet not found' });

      const data = sh.getDataRange().getValues();
      const hdrs = data[0].map(h => String(h || '').trim());
      const ixPo = hdrs.indexOf('PO #');
      const rawTarget = docRef.replace(/^PO[-/]?/i, '');
      const prefixedTarget = 'PO-' + rawTarget;

      let rowIdx = -1;
      for (let i = 1; i < data.length; i++) {
        const val = String(data[i][ixPo] || '').trim().toUpperCase();
        const rawVal = val.replace(/^PO[-/]?/i, '');
        if (val === docRef || val === prefixedTarget || (rawTarget && rawVal === rawTarget)) {
          rowIdx = i + 1;
        }
      }
      if (rowIdx === -1) return _msJson({ ok: false, error: 'PO not found in PO_Main: ' + docRef });

      const setCol = (colName, val) => {
        const c = hdrs.indexOf(colName);
        if (c >= 0) sh.getRange(rowIdx, c + 1).setValue(val);
      };

      let nextStatus = 'Open';
      let logType = scanStage || 'SCAN';
      if (scanStage === 'GATE_INWARD' || scanStage === 'GATE_IN') {
        nextStatus = 'Gate In';
        setCol('Gate In At', now);
        logType = 'GATE IN';
      } else if (scanStage === 'STORE_INWARD') {
        nextStatus = 'In Store';
        logType = 'STORE IN';
      } else if (scanStage === 'SUPERVISOR_PICKUP' || scanStage === 'SUPERVISOR_INWARD') {
        nextStatus = (statusParam === 'Half Received') ? 'Half Received' : 'Received';
        setCol('Received At', now);
        logType = 'RECEIVING';
      }

      setCol('Status', nextStatus);
      setCol('Updated At', now);
      if (logs) logs.appendRow([now, logType, docRef, nextStatus, name, '', '', note, userAgent]);

      return _msJson({ ok: true, docType: 'PO', poNumber: docRef, status: nextStatus });
    }

    // 2. OLD RGP (Fabric_RGP + Fabric_RGP_Logs)
    if (docType === 'RGP') {
      const ss = SpreadsheetApp.openById(MS_RGP_SHEET_ID);
      const sh = ss.getSheetByName('Fabric_RGP');
      const logs = ss.getSheetByName('Fabric_RGP_Logs');
      if (!sh) return _msJson({ ok: false, error: 'Fabric_RGP sheet not found' });

      const data = sh.getDataRange().getValues();
      const hdrs = data[0].map(h => String(h || '').trim());
      const ixRgp = hdrs.indexOf('RGP No');
      const rawDigits = docRef.replace(/^RGP[-/]?/i, '');
      const variants = [docRef, 'RGP/' + rawDigits, 'RGP-' + rawDigits, rawDigits];

      let rowIdx = -1;
      for (let i = 1; i < data.length; i++) {
        const cellVal = String(data[i][ixRgp] || '').trim().toUpperCase();
        if (variants.indexOf(cellVal) >= 0) { rowIdx = i + 1; break; }
      }
      if (rowIdx === -1) return _msJson({ ok: false, error: 'RGP not found in Fabric_RGP: ' + docRef });

      const setCol = (colName, val) => {
        const c = hdrs.indexOf(colName);
        if (c >= 0) sh.getRange(rowIdx, c + 1).setValue(val);
      };

      let nextStatus = 'Active';
      let logType = scanStage || 'SCAN';
      if (scanStage === 'GATE_OUT') {
        nextStatus = 'Gate Out';
        setCol('Gate Out At', now);
        setCol('Gate Out By', name);
        logType = 'GATE OUT';
      } else if (scanStage === 'GATE_IN' || scanStage === 'GATE_INWARD') {
        nextStatus = 'Gate In';
        setCol('Gate In At', now);
        setCol('Gate In By', name);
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
      if (note) setCol('Remarks', note);
      if (logs) logs.appendRow([now, logType, docRef, nextStatus, '', name, '', '', note, userAgent]);

      return _msJson({ ok: true, docType: 'RGP', rgpNo: docRef, status: nextStatus });
    }

    // 3. OLD ZIP & OLD DORI (ZipPurchaseOrders / DoriPurchaseOrders)
    if (docType === 'ZIP' || docType === 'ZIP_PO' || docType === 'DORI' || docType === 'DORI_PO') {
      const isZip = docType === 'ZIP' || docType === 'ZIP_PO';
      const ss = SpreadsheetApp.openById(isZip ? MS_ZIP_SHEET_ID : MS_DORI_SHEET_ID);
      const sh = ss.getSheetByName(isZip ? 'ZipPurchaseOrders' : 'DoriPurchaseOrders');
      if (!sh) return _msJson({ ok: false, error: 'Sheet not found' });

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
      return _msJson({ ok: true, docType, docRef, status: nextStatus, updatedRows });
    }

    return _msJson({ ok: false, error: 'Unsupported docType: ' + docType });
  } catch (err) {
    return _msJson({ ok: false, error: String(err) });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}
