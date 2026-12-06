import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import pool from './src/config/db.js';
import departmentRoutes from './src/routes/departmentroutes.js';
import sessionRoutes from './src/routes/sessionroutes.js';
import authRoutes from './src/routes/authroutes.js';
import staffRoutes from './src/routes/staffroutes.js';
import userRoutes from './src/routes/userroutes.js';
import darjaRoutes from './src/routes/darjaroutes.js';
import courseRoutes from './src/routes/courseroutes.js';
import enrollmentRoutes from './src/routes/enrollmentRoutes.js';
import { mapDbError } from './src/utils/dberrors.js';
import roomRoutes from './src/routes/roomroutes.js';
import timetableRoutes from './src/routes/timetableRoutes.js';
import assignmentRoutes from './src/routes/assignmentRoutes.js';
import studentRoutes from './src/routes/studentroutes.js';


dotenv.config();

const app = express();

app.use(cors());
app.use(express.json());

// Is the server alive?
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', message: 'Madrassa MIS backend is running' });
});

// Can the server reach the database?
app.get('/api/db-test', async (req, res, next) => {
  try {
    const info = await pool.query(
      'SELECT current_database() AS database, current_user AS db_user, now() AS server_time'
    );
    const tables = await pool.query(
      `SELECT COUNT(*)::int AS table_count
         FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
    );
    res.json({ status: 'connected', ...info.rows[0], ...tables.rows[0] });
  } catch (err) {
    next(err);
  }
});

app.use('/api/auth', authRoutes); // login, me, change-password
app.use('/api/staff', staffRoutes); // admin: teachers / staff
app.use('/api/users', userRoutes); // admin: switch accounts on/off, reset passwords
app.use('/api/departments', departmentRoutes); // departments
app.use('/api/sessions', sessionRoutes);// academic sessions
app.use('/api/darjas', darjaRoutes); // darjas (classes)
app.use('/api/courses', courseRoutes); // subjects 
app.use('/api/rooms', roomRoutes); // rooms
app.use('/api/students', studentRoutes); // admin: students
app.use('/api/enrollments', enrollmentRoutes); // admin: enrol / transfer students
app.use('/api/assignments', assignmentRoutes); // admin: teacher-subject assignments
app.use('/api/timetable', timetableRoutes); // admin: weekly timetable
// Route not found
app.use((req, res) => {
  res.status(404).json({
    status: 'error',
    message: `Route not found: ${req.method} ${req.originalUrl}`,
  });
});

// One place that handles all errors
app.use((err, req, res, next) => {
  const mapped = mapDbError(err);
  if (mapped) {
    return res.status(mapped.status).json({ status: 'error', message: mapped.message });
  }

  console.error(err);
  const status = err.status || 500;
  res.status(status).json({
    status: 'error',
    message: status < 500 ? err.message : 'Server error',
  });
});

const PORT = process.env.PORT || 5000;

async function start() {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    console.error('JWT_SECRET is missing or too short in .env (use at least 32 characters)');
    process.exit(1);
  }

  try {
    await pool.query('SELECT 1');
    console.log('PostgreSQL connected');
  } catch (err) {
    console.error('PostgreSQL connection FAILED:', err.message);
    process.exit(1);
  }

  app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

start();