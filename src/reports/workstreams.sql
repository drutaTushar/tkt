-- Workstreams: where each story stands, its tickets not done yet, and the
-- latest journal entries (tkt ws, tkt journal).
-- @param: days = 7

-- @section: active
SELECT name, status, title, summary,
  CASE WHEN tickets_total > 0 THEN tickets_done || ' of ' || tickets_total ELSE '' END AS tickets_done,
  journal_count AS entries, strftime('%Y-%m-%d %H:%M', updated_at, 'localtime') AS updated, updated_by
FROM workstreams
WHERE rev IS NOT NULL AND lower(status) NOT IN ('done', 'dropped')
ORDER BY updated_at DESC;

-- @section: not_done
SELECT w.name AS workstream, t.id, t.title, t.status, t.severity, t.priority, t.assignee
FROM workstream_tickets w
JOIN tickets t ON t.id = w.ticket_id
JOIN workstreams s ON s.name = w.name
WHERE t.status NOT IN (SELECT name FROM statuses WHERE done)
  AND lower(s.status) NOT IN ('done', 'dropped')
ORDER BY w.name, t.severity, t.priority;

-- @section: journal
SELECT name AS workstream, n, strftime('%Y-%m-%d %H:%M', at, 'localtime') AS at, actor, kind, title
FROM journal
WHERE date(at, 'localtime') > date('now', 'localtime', '-' || '{{days}}' || ' days')
ORDER BY journal.at DESC
LIMIT 60;
