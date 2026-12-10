/**
 * Background write-back to Google Apps Script (/exec) Web Apps
 * Updates PO, RGP, Zip, and Dori Google Sheets on Gate, Store, and Supervisor scans.
 */

const DEFAULT_SCRIPT_URL =
  'https://script.google.com/macros/s/AKfycbxLPGklNJI_wWPrqkUgsI2OKMWmgMLo8OaNUKCnsI5V2u7fXj8umEH7PFfwUXLSCVYdmQ/exec';

function getScriptUrlForDocType(docType) {
  const t = String(docType || '').toUpperCase();
  if (t === 'RGP') return (process.env.RGP_GOOGLE_SCRIPT_URL || DEFAULT_SCRIPT_URL).trim();
  if (t === 'ZIP' || t === 'ZIP_PO') return (process.env.ZIP_GOOGLE_SCRIPT_URL || DEFAULT_SCRIPT_URL).trim();
  if (t === 'DORI' || t === 'DORI_PO' || t === 'DOORI') return (process.env.DORI_GOOGLE_SCRIPT_URL || DEFAULT_SCRIPT_URL).trim();
  if (t === 'PO') return (process.env.PO_GOOGLE_SCRIPT_URL || DEFAULT_SCRIPT_URL).trim();
  return '';
}

function mapStageToAction(docType, scanStage, status) {
  const stage = String(scanStage || '').trim().toUpperCase();
  const isPo = String(docType || '').toUpperCase() === 'PO';

  if (!isPo) {
    return { action: 'materialscan_sync', stageLabel: stage || 'SCAN' };
  }

  if (stage === 'GATE_OUT') return { action: 'gate_out', stageLabel: 'GATE OUT' };
  if (stage === 'GATE_IN' || stage === 'GATE_INWARD') return { action: 'gate', stageLabel: 'GATE IN' };
  if (stage === 'STORE_INWARD') return { action: 'store', stageLabel: 'STORE IN' };
  if (stage === 'SUPERVISOR_PICKUP' || stage === 'SUPERVISOR_INWARD') {
    return {
      action: 'material_received',
      stageLabel: status === 'completed' ? 'Received' : 'Half Received',
    };
  }
  return null;
}

/**
 * Send scan stage update to the matching Google Apps Script Web App (/exec).
 * Fire-and-forget safe: never throws or blocks the API response.
 */
async function syncScanToGoogleScript({
  docType,
  poNo,
  lotNo = '',
  scanStage,
  scannedByName = 'Staff',
  status = 'pending',
  note = '',
}) {
  const scriptUrl = getScriptUrlForDocType(docType);
  if (!scriptUrl) return { skipped: true, reason: 'no_script_url' };

  const mapped = mapStageToAction(docType, scanStage, status);
  if (!mapped) return { skipped: true, reason: 'unmapped_stage' };

  const docRef = String(poNo || lotNo || '').trim();
  if (!docRef) return { skipped: true, reason: 'missing_doc_ref' };

  const bodyPayload = {
    action: mapped.action,
    do: 'submit',
    format: 'json',
    docType: String(docType || 'PO').toUpperCase(),
    scanStage: String(scanStage || '').toUpperCase(),
    po: docRef,
    rgp: docRef,
    lotNo: String(lotNo || docRef),
    stage: mapped.stageLabel,
    name: String(scannedByName || 'Staff').trim(),
    status: status === 'completed' ? 'Received' : 'Half Received',
    // Keep note & remarks empty so legacy Apps Script deployments never overwrite Sheet Remarks
    note: '',
    remarks: '',
    scanDetail: String(note || ''),
    userAgent: 'MaterialScanApp',
  };

  const qs = new URLSearchParams({
    action: bodyPayload.action,
    do: 'submit',
    format: 'json',
    docType: bodyPayload.docType,
    scanStage: bodyPayload.scanStage,
    po: bodyPayload.po,
    rgp: bodyPayload.rgp,
    lotNo: bodyPayload.lotNo,
    stage: bodyPayload.stage,
    name: bodyPayload.name,
    status: bodyPayload.status,
    note: '',
    remarks: '',
    scanDetail: bodyPayload.scanDetail,
    userAgent: bodyPayload.userAgent,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);

  try {
    const targetUrl = `${scriptUrl}${scriptUrl.includes('?') ? '&' : '?'}${qs.toString()}`;
    const res = await fetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyPayload),
      redirect: 'follow',
      signal: controller.signal,
    });
    const text = await res.text().catch(() => '');
    console.log(`[GoogleScriptSync] ${docType} ${docRef} (${mapped.action}) -> HTTP ${res.status} ${text.slice(0, 120)}`);
    return { ok: res.ok, status: res.status, response: text.slice(0, 200) };
  } catch (err) {
    console.warn(`[GoogleScriptSync] ${docType} ${docRef} (${mapped.action}) failed:`, err.message);
    return { ok: false, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  syncScanToGoogleScript,
};
