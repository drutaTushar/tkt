-- @section: tickets
SELECT id, title, status, severity, priority, assignee
FROM tickets
WHERE component = '{{component}}'
ORDER BY priority, severity;

-- @section: comments_count
SELECT t.id, COUNT(c.id) as comments
FROM tickets t
LEFT JOIN comments c ON c.ticket_id = t.id
WHERE t.component = '{{component}}'
GROUP BY t.id
HAVING comments > 0
ORDER BY comments DESC;
