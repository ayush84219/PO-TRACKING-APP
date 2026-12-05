/**
 * Background write-back to Google Apps Script (/exec) Web Apps
 * Updates PO, RGP, Zip, and Dori Google Sheets on Gate, Store, and Supervisor scans.
 */

const DEFAULT_SCRIPT_URL =
  'https://script.google.com/macros/s/AKfycbzSVEY6NBYWHz5NiY2QPCmiMSyoTzkAd0GO9xx6gzifpo0bbKoLrrchXancPhsKjfbLDw/exec';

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

  const params = new URLSearchParams();
  params.set('action', mapped.action);
  params.set('do', 'submit');
  params.set('format', 'json');
  params.set('docType', String(docType || 'PO').toUpperCase());
  params.set('scanStage', String(scanStage || '').toUpperCase());
  params.set('po', docRef);
  params.set('rgp', docRef);
  params.set('lotNo', String(lotNo || docRef));
  params.set('stage', mapped.stageLabel);
  params.set('name', String(scannedByName || 'Staff').trim());
  params.set('status', status === 'completed' ? 'Received' : 'Half Received');
  params.set('note', String(note || ''));
  params.set('userAgent', 'MaterialScanApp');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);

  try {
    const targetUrl = `${scriptUrl}${scriptUrl.includes('?') ? '&' : '?'}action=${encodeURIComponent(mapped.action)}&do=submit&format=json`;
    const res = await fetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: params.toString(),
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
