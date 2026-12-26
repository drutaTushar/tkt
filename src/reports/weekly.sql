-- The last few days: what was opened, what was closed (when its status was set
-- to a done status), and what is still to do.
-- @param: days = 7

-- @section: opened
SELECT id, title, type, severity, component, reporter
FROM tickets
WHERE date(created_at, 'localtime') > date('now', 'localtime', '-' || '{{days}}' || ' days')
ORDER BY severity, priority;

-- @section: closed
SELECT t.id, t.title, t.component, e.actor AS closed_by, strftime('%Y-%m-%d %H:%M', max(e.at), 'localtime') AS closed_at
FROM events e JOIN tickets t ON t.id = e.ticket_id
WHERE json_extract(e.sets, '$.status') IN (SELECT name FROM statuses WHERE done)
  AND t.status IN (SELECT name FROM statuses WHERE done)
  AND date(e.at, 'localtime') > date('now', 'localtime', '-' || '{{days}}' || ' days')
GROUP BY t.id
ORDER BY closed_at DESC;

-- @section: still_open
SELECT id, title, status, severity, priority, component, assignee
FROM tickets
WHERE status NOT IN (SELECT name FROM statuses WHERE done)
ORDER BY priority, severity;
