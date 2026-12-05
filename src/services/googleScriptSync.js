/**
 * Push PO scan events (Gate In, Store In, Supervisor Received)
 * to the Google Apps Script Web App so PO_Main & PO_Logs stay in sync.
 */
async function syncPoScanToGoogleScript({
  poNumber,
  scanStage,
  scannerName = 'Staff',
  status = 'completed',
  note = '',
}) {
  const scriptUrl = process.env.PO_GOOGLE_SCRIPT_URL;
  if (!scriptUrl || !poNumber) return { skipped: true };

  const raw = String(poNumber).trim().toUpperCase();
  const formattedPo = raw.startsWith('PO-') ? raw : `PO-${raw}`;

  let action = null;
  if (scanStage === 'GATE_INWARD' || scanStage === 'GATE_IN') {
    action = 'gate';
  } else if (scanStage === 'STORE_INWARD') {
    action = 'store';
  } else if (scanStage === 'SUPERVISOR_PICKUP' || scanStage === 'SUPERVISOR_INWARD') {
    action = 'material_received';
  }

  if (!action) return { skipped: true };

  const targetUrl = `${scriptUrl}?action=${encodeURIComponent(action)}&do=submit&format=json`;
  const form = new URLSearchParams();
  form.set('po', formattedPo);
  form.set('name', String(scannerName || 'Staff').trim());
  form.set('status', String(status || 'completed'));
  if (note) form.set('remarks', String(note).slice(0, 300));
  form.set('userAgent', 'MaterialScan-App');

  try {
    const res = await fetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      redirect: 'follow',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
    });
    const text = await res.text().catch(() => '');
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { rawStatus: res.status };
    }
    console.log(`[GoogleScript] Synced ${action} for ${formattedPo} (${scannerName}):`, parsed);
    return { ok: res.ok, action, po: formattedPo, response: parsed };
  } catch (err) {
    console.warn(`[GoogleScript] Sync failed for ${formattedPo} (${action}):`, err.message);
    return { ok: false, error: err.message };
  }
}

module.exports = {
  syncPoScanToGoogleScript,
};
