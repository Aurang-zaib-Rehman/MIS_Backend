import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { safeRollback } from '../../utils/dbTransaction.js';
import { formatHHMM as hhmm } from '../../utils/formatters.js';
import { parseId, isPositiveIntId, isValidDate } from '../../utils/helper.js';
import { isTime, fetchSlot, findTeacher } from './timetableHelpers.js';

// ---------- PATCH /api/timetable/:id/change ----------
export async function changeSlot(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid timetable id' });

  const b = req.body || {};
  const errors = [];
  if (b.roomId !== undefined && !isPositiveIntId(b.roomId)) errors.push('roomId must be a whole number');
  if (b.dayOfWeek !== undefined && (!Number.isInteger(b.dayOfWeek) || b.dayOfWeek < 1 || b.dayOfWeek > 7)) errors.push('dayOfWeek must be 1 to 7');
  if (b.periodNumber !== undefined && (!Number.isInteger(b.periodNumber) || b.periodNumber < 1 || b.periodNumber > 20)) errors.push('periodNumber must be a whole number from 1 to 20');
  if (b.startTime !== undefined && !isTime(b.startTime)) errors.push('startTime must look like 08:00');
  if (b.endTime !== undefined && !isTime(b.endTime)) errors.push('endTime must look like 08:45');
  if (errors.length) {
    return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const old = await client.query('SELECT * FROM timetable WHERE timetable_id = $1 FOR UPDATE', [id]);
    const o = old.rows[0];
    if (!o) {
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Timetable slot not found' });
    }
    if (!o.is_active) {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: 'This slot is not active. Change the active slot instead' });
    }

    const n = {
      roomId: b.roomId ?? o.room_id,
      dayOfWeek: b.dayOfWeek ?? o.day_of_week,
      periodNumber: b.periodNumber ?? o.period_number,
      startTime: b.startTime ?? hhmm(o.start_time),
      endTime: b.endTime ?? hhmm(o.end_time),
    };
    if (n.endTime <= n.startTime) {
      await safeRollback(client);
      return res.status(400).json({ status: 'error', message: 'endTime must be after startTime' });
    }
    const same =
      n.roomId === o.room_id && n.dayOfWeek === o.day_of_week && n.periodNumber === o.period_number &&
      n.startTime === hhmm(o.start_time) && n.endTime === hhmm(o.end_time);
    if (same) {
      await safeRollback(client);
      return res.status(400).json({ status: 'error', message: 'Nothing is different from the current slot' });
    }

    const room = await client.query('SELECT 1 FROM room WHERE room_id = $1', [n.roomId]);
    if (!room.rows[0]) {
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Room not found' });
    }
    const staffId = await findTeacher(client, o.course_id, o.session_id);
    if (!staffId) {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: 'This subject has no teacher in this session. Assign a teacher first' });
    }

    await client.query(
      `UPDATE timetable SET is_active = false, effective_to = GREATEST(CURRENT_DATE, effective_from)
        WHERE timetable_id = $1`,
      [id]
    );
    const ins = await client.query(
      `INSERT INTO timetable
         (session_id, darja_id, course_id, staff_id, room_id, day_of_week, period_number, start_time, end_time)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING timetable_id`,
      [o.session_id, o.darja_id, o.course_id, staffId, n.roomId, n.dayOfWeek, n.periodNumber, n.startTime, n.endTime]
    );

    const data = await fetchSlot(client, ins.rows[0].timetable_id);
    await client.query('COMMIT');

    await writeAudit({
      action: 'CHANGE_TIMETABLE_SLOT',
      entityType: 'timetable',
      entityId: data.id,
      performedBy: req.user.id,
      oldValue: { slotId: id, roomId: o.room_id, dayOfWeek: o.day_of_week, startTime: hhmm(o.start_time), endTime: hhmm(o.end_time) },
      newValue: { slotId: data.id, ...n },
      ip: req.ip,
    });

    res.status(201).json({ status: 'success', message: 'Slot changed. The old slot is kept as history', data });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- PATCH /api/timetable/:id/deactivate ----------
export async function deactivateSlot(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid timetable id' });

  const effectiveTo = req.body && req.body.effectiveTo;
  if (effectiveTo !== undefined && !isValidDate(effectiveTo)) {
    return res.status(400).json({ status: 'error', message: 'effectiveTo must be a real date like 2026-09-30' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const old = await client.query('SELECT is_active, effective_from FROM timetable WHERE timetable_id = $1 FOR UPDATE', [id]);
    if (!old.rows[0]) {
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Timetable slot not found' });
    }
    if (!old.rows[0].is_active) {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: 'This slot is already inactive' });
    }
    if (effectiveTo !== undefined && effectiveTo < old.rows[0].effective_from) {
      await safeRollback(client);
      return res.status(400).json({ status: 'error', message: `effectiveTo cannot be before the start date (${old.rows[0].effective_from})` });
    }

    await client.query(
      `UPDATE timetable
          SET is_active = false, effective_to = COALESCE($2::date, GREATEST(CURRENT_DATE, effective_from))
        WHERE timetable_id = $1`,
      [id, effectiveTo ?? null]
    );
    const data = await fetchSlot(client, id);
    await client.query('COMMIT');

    await writeAudit({
      action: 'DEACTIVATE_TIMETABLE_SLOT',
      entityType: 'timetable',
      entityId: id,
      performedBy: req.user.id,
      newValue: { isActive: false, effectiveTo: data.effectiveTo },
      ip: req.ip,
    });

    res.json({ status: 'success', message: 'Slot deactivated (kept as history)', data });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}
