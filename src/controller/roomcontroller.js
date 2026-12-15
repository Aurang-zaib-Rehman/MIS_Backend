import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId } from '../utils/helper.js';

const format = (r) => ({
  id: r.room_id,
  name: r.room_name,
  capacity: r.capacity,
  building: r.building,
});

function validate(body, partial) {
  const errors = [];
  const v = {};

  if (!partial && body.roomName === undefined) errors.push('roomName is required');

  if (body.roomName !== undefined) {
    const s = typeof body.roomName === 'string' ? body.roomName.trim() : '';
    if (s.length < 1 || s.length > 50) errors.push('roomName must be 1 to 50 characters');
    else v.room_name = s;
  }

  if (body.capacity !== undefined) {
    if (body.capacity === null) v.capacity = null;
    else if (!Number.isInteger(body.capacity) || body.capacity < 1 || body.capacity > 10000) {
      errors.push('capacity must be a whole number from 1 to 10000');
    } else {
      v.capacity = body.capacity;
    }
  }

  if (body.building !== undefined) {
    if (body.building === null || body.building === '') v.building = null;
    else if (typeof body.building !== 'string' || body.building.trim().length > 100) {
      errors.push('building must be text up to 100 characters');
    } else {
      v.building = body.building.trim();
    }
  }
  return { errors, v };
}

// POST /api/rooms
export async function createRoom(req, res, next) {
  try {
    const { errors, v } = validate(req.body || {}, false);
    if (errors.length) {
      return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    }

    const dup = await pool.query(
      `SELECT 1 FROM room
        WHERE LOWER(TRIM(room_name)) = LOWER(TRIM($1))
          AND COALESCE(LOWER(TRIM(building)), '') = COALESCE(LOWER(TRIM($2)), '')`,
      [v.room_name, v.building ?? null]
    );
    if (dup.rows[0]) {
      return res.status(409).json({
        status: 'error',
        message: 'A room with this name already exists in this block.',
      });
    }

    const { rows } = await pool.query(
      `INSERT INTO room (room_name, capacity, building)
       VALUES ($1, $2, $3)
       RETURNING room_id, room_name, capacity, building`,
      [v.room_name, v.capacity ?? null, v.building ?? null]
    );

    await writeAudit({
      action: 'CREATE_ROOM',
      entityType: 'room',
      entityId: rows[0].room_id,
      performedBy: req.user.id,
      newValue: { name: rows[0].room_name },
      ip: req.ip,
    });

    res.status(201).json({ status: 'success', message: 'Room created', data: format(rows[0]) });
  } catch (err) {
    next(err);
  }
}

// GET /api/rooms
export async function listRooms(req, res, next) {
  try {
    const { rows } = await pool.query(
      'SELECT room_id, room_name, capacity, building FROM room ORDER BY room_name'
    );
    res.json({ status: 'success', data: rows.map(format) });
  } catch (err) {
    next(err);
  }
}

// PUT /api/rooms/:id   (send only what you want to change)
export async function updateRoom(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid room id' });

    const { errors, v } = validate(req.body || {}, true);
    if (errors.length) {
      return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    }
    const columns = Object.keys(v);
    if (columns.length === 0) {
      return res.status(400).json({ status: 'error', message: 'No fields to update' });
    }

    const current = await pool.query(
      'SELECT room_name, building FROM room WHERE room_id = $1',
      [id]
    );
    if (!current.rows[0]) {
      return res.status(404).json({ status: 'error', message: 'Room not found' });
    }

    const nextName = v.room_name !== undefined ? v.room_name : current.rows[0].room_name;
    const nextBuilding = v.building !== undefined ? v.building : current.rows[0].building;
    const dup = await pool.query(
      `SELECT 1 FROM room
        WHERE LOWER(TRIM(room_name)) = LOWER(TRIM($1))
          AND COALESCE(LOWER(TRIM(building)), '') = COALESCE(LOWER(TRIM($2)), '')
          AND room_id <> $3`,
      [nextName, nextBuilding ?? null, id]
    );
    if (dup.rows[0]) {
      return res.status(409).json({
        status: 'error',
        message: 'A room with this name already exists in this block.',
      });
    }

    // column names come from our own validated list above, never from the user
    const setSql = columns.map((c, i) => `${c} = $${i + 2}`).join(', ');
    const { rows } = await pool.query(
      `UPDATE room SET ${setSql} WHERE room_id = $1
       RETURNING room_id, room_name, capacity, building`,
      [id, ...columns.map((c) => v[c])]
    );
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Room not found' });

    await writeAudit({
      action: 'UPDATE_ROOM',
      entityType: 'room',
      entityId: id,
      performedBy: req.user.id,
      newValue: v,
      ip: req.ip,
    });

    res.json({ status: 'success', message: 'Room updated', data: format(rows[0]) });
  } catch (err) {
    next(err);
  }
}