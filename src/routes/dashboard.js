const router = require('express').Router();
const pool = require('../db/pool');
const { wrap } = require('../middleware/errors');
const { authenticate, requireRole } = require('../middleware/auth');

router.get('/summary', authenticate, requireRole('admin'), wrap(async (req, res) => {
  const rawDate = typeof req.query.date === 'string' ? req.query.date.trim() : '';
  const selectedDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : null;

  const whereTotals = selectedDate ? 'WHERE DATE(created_at) = ?' : '';
  const whereScans = selectedDate ? 'WHERE DATE(s.created_at) = ?' : '';
  const dateParams = selectedDate ? [selectedDate] : [];
  const perDayAnchor = selectedDate ? '?' : 'CURDATE()';
  const perDayParams = selectedDate ? [selectedDate, selectedDate] : [];
  const recentLimit = selectedDate ? 50 : 8;

  const [[totalsRows], [days], [top], [recent]] = await Promise.all([
    pool.query(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(status='completed'), 0) AS completed,
              COALESCE(SUM(status='in_progress'), 0) AS inProgress,
              COALESCE(SUM(status='pending'), 0) AS pending
       FROM scans_app ${whereTotals}`,
      dateParams
    ),
    pool.query(
      `SELECT DATE(created_at) AS day, COUNT(*) AS count
       FROM scans_app
       WHERE created_at >= DATE_SUB(${perDayAnchor}, INTERVAL 6 DAY)
         ${selectedDate ? 'AND DATE(created_at) <= ?' : ''}
       GROUP BY DATE(created_at)`,
      perDayParams
    ),
    pool.query(
      `SELECT u.id, u.name, COUNT(*) AS count
       FROM scans_app s
       JOIN user_app u ON u.id = s.scanned_by
       ${whereScans}
       GROUP BY u.id, u.name
       ORDER BY count DESC
       LIMIT 5`,
      dateParams
    ),
    pool.query(
      `SELECT s.id, s.bill_no AS lotNumber, s.status, s.created_at AS createdAt,
              COALESCE(u.name, 'Gate Officer') AS scannedByName
       FROM scans_app s
       LEFT JOIN user_app u ON u.id = s.scanned_by
       ${whereScans}
       ORDER BY s.created_at DESC, s.id DESC
       LIMIT ?`,
      [...dateParams, recentLimit]
    ),
  ]);

  const t = (totalsRows && totalsRows[0]) || { total: 0, completed: 0, inProgress: 0, pending: 0 };

  const map = new Map((days || []).map(d => [new Date(d.day).toISOString().slice(0, 10), +d.count]));
  const anchorDate = selectedDate ? new Date(`${selectedDate}T00:00:00Z`) : new Date();
  const perDay = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(anchorDate);
    d.setUTCDate(d.getUTCDate() - i);
    const k = d.toISOString().slice(0, 10);
    perDay.push({ day: k, count: map.get(k) || 0 });
  }

  res.json({
    selectedDate,
    totals: {
      total: +(t.total || 0),
      completed: +(t.completed || 0),
      inProgress: +(t.inProgress || 0),
      pending: +(t.pending || 0),
    },
    perDay,
    topScanners: (top || []).map(x => ({ ...x, count: +x.count })),
    recent: recent || [],
  });
}));

module.exports = router;
