-- Activity by day or by week, from the record of events: what was opened,
-- closed and commented on, where tickets moved, and who did it. Days are in
-- the local time zone of the machine running tkt.
-- @param: by = day | week
-- @param: last = 14

-- @section: per_period
WITH RECURSIVE
  w AS (SELECT CASE '{{by}}'
    WHEN 'week' THEN date('now', 'localtime', '-6 days', 'weekday 1', '-' || (7 * (max('{{last}}' + 0, 1) - 1)) || ' days')
    ELSE date('now', 'localtime', '-' || (max('{{last}}' + 0, 1) - 1) || ' days') END AS start),
  p(period) AS (
    SELECT start FROM w
    UNION ALL
    SELECT date(period, CASE '{{by}}' WHEN 'week' THEN '+7 days' ELSE '+1 day' END) FROM p
    WHERE date(period, CASE '{{by}}' WHEN 'week' THEN '+7 days' ELSE '+1 day' END) <= date('now', 'localtime')),
  e AS (SELECT *, json_extract(sets, '$.status') AS to_status,
    CASE '{{by}}' WHEN 'week' THEN date(at, 'localtime', '-6 days', 'weekday 1') ELSE date(at, 'localtime') END AS period
    FROM events),
  moved AS (SELECT period, to_status, COUNT(DISTINCT ticket_id) AS n FROM e
    WHERE op NOT IN ('create', 'migrate') AND to_status IS NOT NULL GROUP BY period, to_status)
SELECT
  CASE '{{by}}' WHEN 'week' THEN p.period || ' – ' || strftime('%m-%d', p.period, '+6 days')
    ELSE p.period || ' ' || substr('SunMonTueWedThuFriSat', 1 + 3 * strftime('%w', p.period), 3) END AS "{{by}}",
  COUNT(DISTINCT CASE WHEN e.op IN ('create', 'migrate') THEN e.ticket_id END) AS opened,
  COUNT(DISTINCT CASE WHEN e.to_status IN (SELECT name FROM statuses WHERE done) THEN e.ticket_id END) AS closed,
  COUNT(CASE WHEN e.op = 'comment' THEN 1 END) AS comments,
  COUNT(DISTINCT e.ticket_id) AS tickets,
  COALESCE((SELECT group_concat(m.to_status || ' ' || m.n, ', ' ORDER BY COALESCE(s.position, 999), m.to_status)
    FROM moved m LEFT JOIN statuses s ON s.name = m.to_status WHERE m.period = p.period), '') AS moved_to,
  COALESCE(replace(group_concat(DISTINCT e.actor), ',', ', '), '') AS actors
FROM p LEFT JOIN e ON e.period = p.period
GROUP BY p.period
ORDER BY p.period DESC;

-- @section: closed
WITH
  w AS (SELECT CASE '{{by}}'
    WHEN 'week' THEN date('now', 'localtime', '-6 days', 'weekday 1', '-' || (7 * (max('{{last}}' + 0, 1) - 1)) || ' days')
    ELSE date('now', 'localtime', '-' || (max('{{last}}' + 0, 1) - 1) || ' days') END AS start),
  e AS (SELECT *, json_extract(sets, '$.status') AS to_status FROM events)
SELECT strftime('%Y-%m-%d %H:%M', e.at, 'localtime') AS closed_at, t.id, t.title, t.type, t.severity,
  e.to_status AS closed_as, t.status AS status_now, e.actor AS closed_by
FROM e JOIN tickets t ON t.id = e.ticket_id, w
WHERE e.to_status IN (SELECT name FROM statuses WHERE done) AND date(e.at, 'localtime') >= w.start
ORDER BY e.at DESC;

-- @section: opened
WITH
  w AS (SELECT CASE '{{by}}'
    WHEN 'week' THEN date('now', 'localtime', '-6 days', 'weekday 1', '-' || (7 * (max('{{last}}' + 0, 1) - 1)) || ' days')
    ELSE date('now', 'localtime', '-' || (max('{{last}}' + 0, 1) - 1) || ' days') END AS start)
SELECT strftime('%Y-%m-%d %H:%M', e.at, 'localtime') AS opened_at, t.id, t.title, t.type, t.severity, t.priority,
  t.status AS status_now, e.actor AS opened_by
FROM events e JOIN tickets t ON t.id = e.ticket_id, w
WHERE e.op IN ('create', 'migrate') AND date(e.at, 'localtime') >= w.start
ORDER BY e.at DESC;

-- @section: by_actor
WITH
  w AS (SELECT CASE '{{by}}'
    WHEN 'week' THEN date('now', 'localtime', '-6 days', 'weekday 1', '-' || (7 * (max('{{last}}' + 0, 1) - 1)) || ' days')
    ELSE date('now', 'localtime', '-' || (max('{{last}}' + 0, 1) - 1) || ' days') END AS start),
  e AS (SELECT *, json_extract(sets, '$.status') AS to_status FROM events)
SELECT e.actor,
  COUNT(DISTINCT CASE WHEN e.op IN ('create', 'migrate') THEN e.ticket_id END) AS opened,
  COUNT(CASE WHEN e.op = 'claim' THEN 1 END) AS claims,
  COUNT(DISTINCT CASE WHEN e.to_status IN (SELECT name FROM statuses WHERE done) THEN e.ticket_id END) AS closed,
  COUNT(CASE WHEN e.op = 'comment' THEN 1 END) AS comments,
  COUNT(CASE WHEN e.op = 'update' THEN 1 END) AS updates,
  COUNT(DISTINCT e.ticket_id) AS tickets,
  strftime('%Y-%m-%d %H:%M', max(e.at), 'localtime') AS last_active
FROM e, w
WHERE date(e.at, 'localtime') >= w.start
GROUP BY e.actor
ORDER BY COUNT(*) DESC, e.actor;
