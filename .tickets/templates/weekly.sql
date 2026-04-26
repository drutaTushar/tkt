-- @section: opened
SELECT id, title, severity, component, reporter
FROM tickets
WHERE created_at >= date('now', '-7 days')
ORDER BY severity, priority;

-- @section: closed
SELECT id, title, component, assignee
FROM tickets
WHERE status IN ('closed','wontfix')
  AND updated_at >= date('now', '-7 days')
ORDER BY component;

-- @section: still_open
SELECT id, title, severity, priority, component, assignee
FROM tickets
WHERE status NOT IN ('closed','wontfix')
ORDER BY priority, severity;
