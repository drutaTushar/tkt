-- Where things stand: tickets by status and component, the urgent and the unassigned.

-- @section: by_status
SELECT status, COUNT(*) AS count
FROM tickets
GROUP BY status
ORDER BY COALESCE((SELECT position FROM statuses WHERE name = status), 999), status;

-- @section: critical
SELECT id, title, status, component, priority, assignee
FROM tickets
WHERE status NOT IN (SELECT name FROM statuses WHERE done)
  AND severity IN ('Blocker', 'Critical')
ORDER BY priority, severity;

-- @section: by_component
SELECT component, COUNT(*) AS total,
  SUM(status NOT IN (SELECT name FROM statuses WHERE done)) AS not_done,
  SUM(status IN (SELECT name FROM statuses WHERE done)) AS done
FROM tickets
GROUP BY component
ORDER BY not_done DESC, total DESC;

-- @section: unassigned
SELECT id, title, status, severity, priority, component
FROM tickets
WHERE status NOT IN (SELECT name FROM statuses WHERE done)
  AND (assignee IS NULL OR assignee = '')
ORDER BY priority, severity;
