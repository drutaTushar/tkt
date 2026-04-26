-- @section: by_status
SELECT status, COUNT(*) as count
FROM tickets
GROUP BY status
ORDER BY CASE status
  WHEN 'open' THEN 1 WHEN 'in-progress' THEN 2
  WHEN 'review' THEN 3 WHEN 'closed' THEN 4 ELSE 5 END;

-- @section: critical
SELECT id, title, component, priority, assignee
FROM tickets
WHERE status NOT IN ('closed','wontfix')
  AND severity IN ('Blocker','Critical')
ORDER BY priority;

-- @section: by_component
SELECT component, COUNT(*) as total,
  SUM(CASE WHEN status='open' THEN 1 ELSE 0 END) as open,
  SUM(CASE WHEN status='in-progress' THEN 1 ELSE 0 END) as in_progress,
  SUM(CASE WHEN status='closed' THEN 1 ELSE 0 END) as closed
FROM tickets
GROUP BY component
ORDER BY open DESC, total DESC;

-- @section: unassigned
SELECT id, title, severity, priority, component
FROM tickets
WHERE status NOT IN ('closed','wontfix')
  AND (assignee IS NULL OR assignee = '')
ORDER BY priority, severity;
