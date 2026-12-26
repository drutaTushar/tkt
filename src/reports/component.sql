-- One component: its tickets, and which of them have comments.
-- @param: component

-- @section: tickets
SELECT id, title, status, severity, priority, assignee
FROM tickets
WHERE lower(component) = lower('{{component}}')
ORDER BY COALESCE((SELECT position FROM statuses WHERE name = status), 999), priority, severity;

-- @section: comments_count
SELECT t.id, t.title, COUNT(c.id) AS comments
FROM tickets t
LEFT JOIN comments c ON c.ticket_id = t.id
WHERE lower(t.component) = lower('{{component}}')
GROUP BY t.id
HAVING comments > 0
ORDER BY comments DESC;
