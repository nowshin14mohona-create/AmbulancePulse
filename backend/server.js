
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const http = require('http');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const db = require('./db');
const cloudinary = require('./cloudinary');
const { Server } = require('socket.io');
const { buildSchema } = require('graphql');
const { createHandler } = require('graphql-http/lib/use/express');
const { getAuth } = require('firebase-admin/auth');
const { initializeApp, cert, getApps } = require('firebase-admin/app');

const app = express();
const server = http.createServer(app);
const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET;

if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error('JWT_SECRET must be at least 32 characters.');
}

if (!getApps().length) {
  const firebaseServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT
    ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
    : require('./serviceAccountKey.json');

  initializeApp({
    credential: cert(firebaseServiceAccount)
  });
}

const firebaseAuth = getAuth();

const configuredOrigins = (process.env.CLIENT_ORIGIN || '')
  .split(',')
  .map(x => x.trim())
  .filter(Boolean);

function allowOrigin(origin, callback) {
  const localDev =
    !origin ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) ||
    /^http:\/\/10\.0\.2\.2(:\d+)?$/.test(origin);

  const allowed = localDev || configuredOrigins.includes(origin);

  callback(
    allowed ? null : new Error('Origin not allowed by CORS.'),
    allowed
  );
}

const corsOptions = {
  origin: allowOrigin,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
};

const io = new Server(server, {
  cors: corsOptions
});

app.use(cors(corsOptions));
app.use(express.json({ limit: '2mb' }));

// ------------------------------------------------------------
// DATABASE HELPER
// ------------------------------------------------------------

function query(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.query(sql, params, (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });
}

// ------------------------------------------------------------
// AUTHENTICATION
// ------------------------------------------------------------

function tokenFrom(req) {
  const header = req.headers.authorization || '';

  if (header.startsWith('Bearer ')) {
    return header.slice(7);
  }

  return null;
}

function decode(token) {
  try {
    return jwt.verify(token, JWT_SECRET, {
      algorithms: ['HS256']
    });
  } catch {
    return null;
  }
}

async function auth(req, res, next) {
  const user = decode(tokenFrom(req));

  if (!user) {
    return res.status(401).json({
      success: false,
      message: 'Login required.'
    });
  }

  req.user = user;
  next();
}

async function roleOf(userId) {
  const rows = await query(
    'SELECT role FROM user_roles WHERE user_id=? ORDER BY id LIMIT 1',
    [userId]
  );

  return rows[0]?.role || 'patient';
}

async function adminOnly(req, res, next) {
  try {
    if (await roleOf(req.user.id) !== 'admin') {
      return res.status(403).json({
        success: false,
        message: 'Admin access required.'
      });
    }

    next();
  } catch (error) {
    console.error('Admin permission:', error.message);

    res.status(500).json({
      success: false,
      message: 'Permission check failed.'
    });
  }
}

async function bookingAccess(userId, bookingId) {
  const rows = await query(
    `SELECT b.*, a.driver_id
     FROM bookings b
     LEFT JOIN ambulances a ON a.id=b.ambulance_id
     WHERE b.id=?`,
    [bookingId]
  );

  if (!rows.length) {
    throw new Error('Booking not found.');
  }

  const booking = rows[0];
  const role = await roleOf(userId);

  if (
    Number(booking.user_id) !== Number(userId) &&
    Number(booking.driver_id) !== Number(userId) &&
    role !== 'admin'
  ) {
    throw new Error('Access denied.');
  }

  return booking;
}

function emitEvent(event, data) {
  io.emit(event, data);
}


function emitBookingEvent(event, bookingId, data) {
  io.to(`booking:${bookingId}`).emit(event, data);
}
async function createNotification(userId, title, message) {
  await query(
    `INSERT INTO notifications (user_id, title, message)
     VALUES (?, ?, ?)`,
    [userId, title, message]
  );

  emitEvent('newNotification', {
    userId,
    title,
    message
  });
}

// ------------------------------------------------------------
// BASIC ROUTES
// ------------------------------------------------------------

app.get('/', (req, res) => {
  res.json({
    success: true,
    message: 'Ambulance Pulse backend running',
    graphql: '/graphql',
    socket: 'enabled'
  });
});

app.get('/health', (req, res) => {
  res.json({
    success: true,
    status: 'OK'
  });
});

// ------------------------------------------------------------
// USERNAME AVAILABILITY
// ------------------------------------------------------------

app.get('/check-username', async (req, res) => {
  try {
    const username = String(req.query.username || '').trim();

    if (!/^[a-zA-Z0-9_]{3,50}$/.test(username)) {
      return res.json({
        success: true,
        available: false,
        message: 'Use 3-50 letters, numbers or underscores.'
      });
    }

    const rows = await query(
      'SELECT id FROM users WHERE username=? LIMIT 1',
      [username]
    );

    res.json({
      success: true,
      available: rows.length === 0,
      message: rows.length
        ? 'Username already taken.'
        : 'Username available.'
    });
  } catch (error) {
    console.error('Username check:', error.message);

    res.status(500).json({
      success: false,
      message: 'Username check failed.'
    });
  }
});

// ------------------------------------------------------------
// REGISTRATION WITH FIREBASE VERIFICATION
// ------------------------------------------------------------

app.post('/register', async (req, res) => {
  try {
    const firebaseToken = tokenFrom(req);

    if (!firebaseToken) {
      return res.status(401).json({
        success: false,
        message: 'Firebase token required.'
      });
    }

    const firebaseUser =
      await firebaseAuth.verifyIdToken(firebaseToken);

    const {
      fullName,
      username,
      email,
      phone,
      password
    } = req.body;

    if (!fullName || !username || !email || !phone || !password) {
      return res.status(400).json({
        success: false,
        message: 'All fields are required.'
      });
    }

    if (!/^[a-zA-Z0-9_]{3,50}$/.test(username)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid username.'
      });
    }

    if (String(password).length < 8) {
      return res.status(400).json({
        success: false,
        message: 'Password must contain at least 8 characters.'
      });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const cleanPhone = String(phone).replace(/[\s()-]/g, '');

    if (!firebaseUser.email_verified || !firebaseUser.phone_number) {
      return res.status(403).json({
        success: false,
        message: 'Verified email and phone are required.'
      });
    }

    if (
      String(firebaseUser.email).toLowerCase() !== cleanEmail
    ) {
      return res.status(403).json({
        success: false,
        message: 'Email does not match.'
      });
    }

    if (
      String(firebaseUser.phone_number).replace(/[\s()-]/g, '') !==
      cleanPhone
    ) {
      return res.status(403).json({
        success: false,
        message: 'Phone does not match.'
      });
    }

    const exists = await query(
      `SELECT id FROM users
       WHERE username=? OR email=? OR phone=?
       LIMIT 1`,
      [username, cleanEmail, cleanPhone]
    );

    if (exists.length) {
      return res.status(409).json({
        success: false,
        message: 'Username, email or phone already exists.'
      });
    }

    const hashed = await bcrypt.hash(String(password), 12);

    console.log('REGISTER DB CHECK:', await query('SELECT DATABASE() AS db, @@hostname AS host'));
    console.log('REGISTER EMAIL:', cleanEmail);

    const result = await query(
      `INSERT INTO users
       (full_name, username, email, phone, password, is_verified)
       VALUES (?, ?, ?, ?, ?, 1)`,
      [
        String(fullName).trim(),
        username,
        cleanEmail,
        cleanPhone,
        hashed
      ]
    );

    await query(
      'INSERT INTO user_roles (user_id, role) VALUES (?, ?)',
      [result.insertId, 'patient']
    );

    res.status(201).json({
      success: true,
      message: 'Registration successful.',
      userId: result.insertId
    });
  } catch (error) {
    console.error('Registration:', error.message);

    res.status(500).json({
      success: false,
      message: 'Registration failed.'
    });
  }
});

// ------------------------------------------------------------
// ------------------------------------------------------------
// SYNC EXISTING FIREBASE ACCOUNT TO MYSQL
// ------------------------------------------------------------
app.post('/sync-firebase-account', async (req, res) => {
  try {
    const firebaseToken = tokenFrom(req);
    if (!firebaseToken) {
      return res.status(401).json({ success: false, message: 'Firebase token required.' });
    }

    const firebaseUser = await firebaseAuth.verifyIdToken(firebaseToken);
    const email = String(firebaseUser.email || '').trim().toLowerCase();
    const phone = String(firebaseUser.phone_number || '').replace(/[\s()-]/g, '') || null;
    const password = String(req.body.password || '');

    if (!email || !firebaseUser.email_verified || password.length < 8) {
      return res.status(403).json({
        success: false,
        message: 'Verified Firebase email and valid password are required.'
      });
    }

    // Phone number is optional; keep the column available for accounts with a number.
    await query('ALTER TABLE users MODIFY phone VARCHAR(20) NULL DEFAULT NULL');

    const hashed = await bcrypt.hash(password, 12);
    const existing = await query(
      'SELECT id FROM users WHERE email=? LIMIT 1', [email]
    );

    if (phone) {
      const phoneOwner = await query(
        'SELECT id FROM users WHERE phone=? AND email<>? LIMIT 1',
        [phone, email]
      );

      if (phoneOwner.length) {
        return res.status(409).json({
          success: false,
          message: 'This phone number belongs to another account.'
        });
      }
    }

    if (existing.length) {
      await query(
        'UPDATE users SET password=?, phone=COALESCE(?, phone), is_verified=1 WHERE id=?',
        [hashed, phone, existing[0].id]
      );
      return res.json({ success: true, message: 'Existing account synced.' });
    }

    const fullName = String(firebaseUser.name || email.split('@')[0]).trim();
    const base = email.split('@')[0].toLowerCase()
      .replace(/[^a-z0-9_]/g, '_').slice(0, 40);
    let username = base.length >= 3 ? base : 'user_' + base;
    let suffix = 1;

    while ((await query(
      'SELECT id FROM users WHERE username=? LIMIT 1', [username]
    )).length) {
      username = base.slice(0, 40) + '_' + suffix++;
    }

    const result = await query(
      `INSERT INTO users
       (full_name, username, email, phone, password, is_verified)
       VALUES (?, ?, ?, ?, ?, 1)`,
      [fullName, username, email, phone, hashed]
    );

    await query(
      'INSERT INTO user_roles (user_id, role) VALUES (?, ?)',
      [result.insertId, 'patient']
    );

    return res.status(201).json({
      success: true,
      message: 'Account synced successfully.'
    });
  } catch (error) {
    console.error('FIREBASE ACCOUNT SYNC:', error.message);
    return res.status(500).json({
      success: false,
      message: 'Account sync failed.'
    });
  }
});

// ------------------------------------------------------------
// ------------------------------------------------------------

app.post('/login', async (req, res) => {
  try {
    const identifier = String(
      req.body.identifier || req.body.email || ''
    ).trim();

    const password = String(req.body.password || '');

    if (!identifier || !password) {
      return res.status(400).json({
        success: false,
        message: 'Email/username and password are required.'
      });
    }

    const rows = await query(
      `SELECT * FROM users
       WHERE email=? OR username=?
       LIMIT 1`,
      [identifier.toLowerCase(), identifier]
    );

    if (!rows.length) {
      return res.status(401).json({
        success: false,
        message: 'Invalid login credentials.'
      });
    }

    const user = rows[0];

    if (!(await bcrypt.compare(password, user.password))) {
      return res.status(401).json({
        success: false,
        message: 'Invalid login credentials.'
      });
    }

    if (!user.is_verified) {
      return res.status(403).json({
        success: false,
        message: 'Please verify your account first.'
      });
    }

    const role = await roleOf(user.id);

    const token = jwt.sign(
      {
        id: user.id,
        email: user.email,
        username: user.username,
        role
      },
      JWT_SECRET,
      {
        algorithm: 'HS256',
        expiresIn: '1d'
      }
    );

    res.json({
      success: true,
      message: 'Login successful.',
      token,
      user: {
        id: user.id,
        fullName: user.full_name,
        username: user.username,
        email: user.email,
        phone: user.phone,
        role
      }
    });
  } catch (error) {
    console.error('Login:', error.message);

    res.status(500).json({
      success: false,
      message: 'Login failed.'
    });
  }
});

// ------------------------------------------------------------
// PROFILE
// ------------------------------------------------------------

app.get('/profile', auth, async (req, res) => {
  try {
    const rows = await query(
      `SELECT id, full_name, username, email, phone,
              is_verified, created_at
       FROM users WHERE id=?`,
      [req.user.id]
    );

    if (!rows.length) {
      return res.status(404).json({
        success: false,
        message: 'User not found.'
      });
    }

    res.json({
      success: true,
      user: rows[0]
    });
  } catch (error) {
    console.error('Profile:', error.message);

    res.status(500).json({
      success: false,
      message: 'Could not load profile.'
    });
  }
});

// ------------------------------------------------------------
// AMBULANCE REST API
// ------------------------------------------------------------


// ADMIN DRIVER LIST
app.get('/admin/drivers', auth, adminOnly, async (req, res) => {
  try {
    const rows = await query(
      `SELECT u.id, u.full_name, u.email, u.phone
       FROM users u
       INNER JOIN user_roles ur ON ur.user_id = u.id
       WHERE ur.role = 'driver'
       ORDER BY u.full_name ASC`
    );

    res.json({ success: true, drivers: rows });
  } catch (error) {
    console.error('Admin drivers:', error.message);
    res.status(500).json({
      success: false,
      message: 'Could not load drivers.'
    });
  }
});

// ADMIN USER MANAGEMENT
app.get('/admin/users', auth, adminOnly, async (req, res) => {
  try {
    const rows = await query(
      `SELECT u.id, u.full_name, u.email, u.phone,
              u.username, u.is_verified, ur.role
       FROM users u
       INNER JOIN user_roles ur ON ur.user_id = u.id
       WHERE ur.role IN ('patient', 'driver')
       ORDER BY u.id DESC`
    );

    res.json({
      success: true,
      users: rows
    });
  } catch (error) {
    console.error('Admin users:', error.message);
    res.status(500).json({
      success: false,
      message: 'Could not load users.'
    });
  }
});
app.get('/ambulances', async (req, res) => {
  try {
    const rows = await query(
      `SELECT a.*, u.full_name AS driver_name
       FROM ambulances a
       LEFT JOIN users u ON u.id=a.driver_id
       ORDER BY a.id DESC`
    );

    res.json({
      success: true,
      ambulances: rows
    });
  } catch (error) {
    console.error('Ambulances:', error.message);

    res.status(500).json({
      success: false,
      message: 'Could not load ambulances.'
    });
  }
});

app.post('/ambulances', auth, adminOnly, async (req, res) => {
  try {
    const {
      driverId,
      ambulanceName,
      vehicleNumber,
      ambulanceType,
      availability,
      imageUrl,
      imagePublicId
    } = req.body;

    if (!ambulanceName || !vehicleNumber) {
      return res.status(400).json({
        success: false,
        message: 'Ambulance name and vehicle number are required.'
      });
    }

    const result = await query(
      `INSERT INTO ambulances
       (driver_id, ambulance_name, vehicle_number,
        ambulance_type, availability, image_url, image_public_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        driverId || null,
        ambulanceName,
        vehicleNumber,
        ambulanceType || null,
        availability || 'available',
        imageUrl || null,
        imagePublicId || null
      ]
    );

    emitEvent('ambulanceUpdated', {
      id: result.insertId
    });

    res.status(201).json({
      success: true,
      id: result.insertId,
      message: 'Ambulance added.'
    });
  } catch (error) {
    console.error('Add ambulance:', error.message);

    res.status(500).json({
      success: false,
      message: 'Could not add ambulance.'
    });
  }
});

app.put('/ambulances/:id', auth, adminOnly, async (req, res) => {
  try {
    const {
      driverId,
      ambulanceName,
      vehicleNumber,
      ambulanceType,
      availability,
      imageUrl,
      imagePublicId
    } = req.body;

    await query(
      `UPDATE ambulances SET
       driver_id=?,
       ambulance_name=?,
       vehicle_number=?,
       ambulance_type=?,
       availability=?,
       image_url=?,
       image_public_id=?
       WHERE id=?`,
      [
        driverId || null,
        ambulanceName,
        vehicleNumber,
        ambulanceType || null,
        availability || 'available',
        imageUrl || null,
        imagePublicId || null,
        req.params.id
      ]
    );

    emitEvent('ambulanceUpdated', {
      id: Number(req.params.id)
    });

    res.json({
      success: true,
      message: 'Ambulance updated.'
    });
  } catch (error) {
    console.error('Update ambulance:', error.message);

    res.status(500).json({
      success: false,
      message: 'Could not update ambulance.'
    });
  }
});

app.delete('/ambulances/:id', auth, adminOnly, async (req, res) => {
  try {
    await query(
      'DELETE FROM ambulances WHERE id=?',
      [req.params.id]
    );

    emitEvent('ambulanceUpdated', {
      id: Number(req.params.id)
    });

    res.json({
      success: true,
      message: 'Ambulance deleted.'
    });
  } catch (error) {
    console.error('Delete ambulance:', error.message);

    res.status(500).json({
      success: false,
      message: 'Could not delete ambulance.'
    });
  }
});

// ------------------------------------------------------------
// CLOUDINARY IMAGE UPLOAD
// ------------------------------------------------------------

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024
  },
  fileFilter: (req, file, callback) => {
    const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/bmp', 'image/heic', 'image/heif'];
    if (!allowedTypes.includes(file.mimetype)) {
      return callback(new Error('Only JPG, PNG, WebP, GIF, BMP, HEIC and HEIF images are allowed.'));
    }

    callback(null, true);
  }
});

app.post(
  '/upload',
  auth,
  upload.single('image'),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          message: 'Image file is required.'
        });
      }

      const uploaded = await new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
          {
            folder: 'ambulance_pulse',
            resource_type: 'image'
          },
          (error, result) => {
            if (error) reject(error);
            else resolve(result);
          }
        );

        stream.end(req.file.buffer);
      });

      await query(
        `INSERT INTO uploads
         (user_id, file_url, public_id, file_type)
         VALUES (?, ?, ?, ?)`,
        [
          req.user.id,
          uploaded.secure_url,
          uploaded.public_id,
          req.file.mimetype
        ]
      );

      res.status(201).json({
        success: true,
        url: uploaded.secure_url,
        publicId: uploaded.public_id
      });
    } catch (error) {
      console.error('Upload:', error.message);

      res.status(500).json({
        success: false,
        message: 'Image upload failed.'
      });
    }
  }
);

// ------------------------------------------------------------
// GRAPHQL SCHEMA
// ------------------------------------------------------------

const schema = buildSchema(`
  type User {
    id: ID
    fullName: String
    username: String
    email: String
    phone: String
    role: String
    isVerified: Boolean
  }

  type Ambulance {
    id: ID
    driverId: ID
    driverName: String
    ambulanceName: String
    vehicleNumber: String
    ambulanceType: String
    availability: String
    imageUrl: String
    imagePublicId: String
  }

  type Booking {
    id: ID
    userId: ID
    ambulanceId: ID
    pickupAddress: String
    pickupLatitude: Float
    pickupLongitude: Float
    hospitalName: String
    hospitalAddress: String
    priority: String
    bookingType: String
    scheduledAt: String
    status: String
    createdAt: String
    updatedAt: String
    ambulance: Ambulance
  }

  type BookingStatusHistory {
    id: ID
    status: String
    note: String
    createdAt: String
  }
  type Comment {
    id: ID
    userId: ID
    bookingId: ID
    commentText: String
    username: String
    createdAt: String
    likes: Int
    dislikes: Int
    myReaction: String
  }

  type Rating {
    id: ID
    userId: ID
    bookingId: ID
    rating: Int
    review: String
    createdAt: String
    username: String
  }

  type Notification {
    id: ID
    userId: ID
    title: String
    message: String
    isRead: Boolean
    createdAt: String
  }

  type SOS {
    id: ID
    userId: ID
    bookingId: ID
    latitude: Float
    longitude: Float
    message: String
    createdAt: String
  }

  type BookingResult {
    id: ID
    status: String
    message: String
  }

  type ActionResult {
    success: Boolean
    message: String
    id: ID
    likes: Int
    dislikes: Int
  }

  type AdminStats {
    totalBookings: Int
    pendingBookings: Int
    activeBookings: Int
    completedBookings: Int
    cancelledBookings: Int
    emergencyBookings: Int
    scheduledBookings: Int
    criticalBookings: Int
    urgentBookings: Int
    normalBookings: Int
  }

  type Query {
    adminStats: AdminStats
    me: User
    ambulances: [Ambulance]
    myBookings(limit: Int, offset: Int): [Booking]
    driverBookings(limit: Int, offset: Int): [Booking]
    bookingHistory(limit: Int, offset: Int): [Booking]
    booking(id: ID!): Booking
    bookingStatusHistory(bookingId: ID!): [BookingStatusHistory]
    comments(bookingId: ID!): [Comment]
    ratings(bookingId: ID!): [Rating]
    notifications: [Notification]
  }

  type Mutation {
    createBooking(
      pickupAddress: String!
      pickupLatitude: Float
      pickupLongitude: Float
      hospitalName: String
      hospitalAddress: String
      priority: String
      bookingType: String
      scheduledAt: String
    ): BookingResult

    updateBookingStatus(
      id: ID!
      status: String!
    ): ActionResult

    assignAmbulance(
      bookingId: ID!
      ambulanceId: ID!
    ): ActionResult

    acceptBooking(bookingId: ID!): ActionResult
    rejectBooking(bookingId: ID!, reason: String): ActionResult

    addComment(
      bookingId: ID!
      commentText: String!
    ): Comment

    reactToComment(
      commentId: ID!
      reaction: String!
    ): ActionResult

    rateBooking(
      bookingId: ID!
      rating: Int!
      review: String
    ): ActionResult

    sendSOS(
      message: String
      latitude: Float
      longitude: Float
    ): SOS

    markNotificationRead(id: ID!): ActionResult
  }
`);

// ------------------------------------------------------------
// GRAPHQL HELPERS
// ------------------------------------------------------------

function requireGraphUser(context) {
  if (!context.user) {
    throw new Error('Login required.');
  }

  return context.user;
}

function toNumber(value) {
  if (value === null || value === undefined) return null;

  const number = Number(value);

  return Number.isFinite(number) ? number : null;
}

function mapAmbulance(row) {
  if (!row) return null;

  return {
    id: row.id,
    driverId: row.driver_id,
    driverName: row.driver_name,
    ambulanceName: row.ambulance_name,
    vehicleNumber: row.vehicle_number,
    ambulanceType: row.ambulance_type,
    availability: row.availability,
    imageUrl: row.image_url,
    imagePublicId: row.image_public_id
  };
}

function mapBooking(row) {
  if (!row) return null;

  return {
    id: row.id,
    userId: row.user_id,
    ambulanceId: row.ambulance_id,
    pickupAddress: row.pickup_address,
    pickupLatitude: toNumber(row.pickup_latitude),
    pickupLongitude: toNumber(row.pickup_longitude),
    hospitalName: row.hospital_name,
    hospitalAddress: row.hospital_address,
    priority: row.priority,
    bookingType: row.booking_type,
    scheduledAt: row.scheduled_at
      ? String(row.scheduled_at)
      : null,
    status: row.status,
    createdAt: row.created_at
      ? String(row.created_at)
      : null,
    updatedAt: row.updated_at
      ? String(row.updated_at)
      : null
  };
}

async function addStatusHistory(bookingId, status, userId, note) {
  await query(
    `INSERT INTO booking_status_history
     (booking_id, status, changed_by, note)
     VALUES (?, ?, ?, ?)`,
    [bookingId, status, userId, note || null]
  );
}

// ------------------------------------------------------------
// GRAPHQL QUERIES
// ------------------------------------------------------------

const root = {
  me: async (args, context) => {
    const user = requireGraphUser(context);

    const rows = await query(
      `SELECT id, full_name, username, email, phone, is_verified
       FROM users WHERE id=?`,
      [user.id]
    );

    if (!rows.length) return null;

    const role = await roleOf(user.id);

    return {
      id: rows[0].id,
      fullName: rows[0].full_name,
      username: rows[0].username,
      email: rows[0].email,
      phone: rows[0].phone,
      isVerified: Boolean(rows[0].is_verified),
      role
    };
  },

  ambulances: async () => {
    const rows = await query(
      `SELECT a.*, u.full_name AS driver_name
       FROM ambulances a
       LEFT JOIN users u ON u.id=a.driver_id
       ORDER BY a.id DESC`
    );

    return rows.map(mapAmbulance);
  },

  adminStats: async (args, context) => {
    const user = requireGraphUser(context);
    const role = await roleOf(user.id);

    if (role !== 'admin') {
      throw new Error('Admin access required.');
    }

    const rows = await query(`
      SELECT
        COUNT(*) AS total_bookings,
        SUM(status = 'pending') AS pending_bookings,
        SUM(status IN ('accepted', 'dispatched', 'picked_up')) AS active_bookings,
        SUM(status = 'completed') AS completed_bookings,
        SUM(status = 'cancelled') AS cancelled_bookings,
        SUM(booking_type = 'emergency') AS emergency_bookings,
        SUM(booking_type = 'scheduled') AS scheduled_bookings,
        SUM(priority = 'critical') AS critical_bookings,
        SUM(priority = 'urgent') AS urgent_bookings,
        SUM(priority = 'normal') AS normal_bookings
      FROM bookings
    `);

    const stats = rows[0];

    return {
      totalBookings: Number(stats.total_bookings || 0),
      pendingBookings: Number(stats.pending_bookings || 0),
      activeBookings: Number(stats.active_bookings || 0),
      completedBookings: Number(stats.completed_bookings || 0),
      cancelledBookings: Number(stats.cancelled_bookings || 0),
      emergencyBookings: Number(stats.emergency_bookings || 0),
      scheduledBookings: Number(stats.scheduled_bookings || 0),
      criticalBookings: Number(stats.critical_bookings || 0),
      urgentBookings: Number(stats.urgent_bookings || 0),
      normalBookings: Number(stats.normal_bookings || 0)
    };
  },

  myBookings: async ({ limit = 20, offset = 0 }, context) => {
    const user = requireGraphUser(context);

    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const safeOffset = Math.max(Number(offset) || 0, 0);

    const rows = await query(
      `SELECT * FROM bookings
       WHERE user_id=?
       ORDER BY created_at DESC
       LIMIT ? OFFSET ?`,
      [user.id, safeLimit, safeOffset]
    );

    return rows.map(mapBooking);
  },

  driverBookings: async ({ limit = 20, offset = 0 }, context) => {
    const user = requireGraphUser(context);

    const role = await roleOf(user.id);

    if (role !== 'driver' && role !== 'admin') {
      throw new Error('Driver or admin access required.');
    }

    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const safeOffset = Math.max(Number(offset) || 0, 0);

    let rows;

    if (role === 'admin') {
      rows = await query(
        `SELECT b.* FROM bookings b
         ORDER BY b.created_at DESC
         LIMIT ? OFFSET ?`,
        [safeLimit, safeOffset]
      );
    } else {
      rows = await query(
        `SELECT b.*
         FROM bookings b
         LEFT JOIN ambulances a ON a.id=b.ambulance_id
         WHERE (
           (
             b.status='pending'
             AND b.ambulance_id IS NULL
             AND NOT EXISTS (
               SELECT 1
               FROM booking_status_history h
               WHERE h.booking_id=b.id
                 AND h.changed_by=?
                 AND h.note LIKE 'Driver rejected request:%'
             )
           )
           OR a.driver_id=?
         )
         ORDER BY b.created_at DESC
         LIMIT ? OFFSET ?`,
        [user.id, user.id, safeLimit, safeOffset]
      );
    }

    return rows.map(mapBooking);
  },
  bookingHistory: async ({ limit = 20, offset = 0 }, context) => {
    const user = requireGraphUser(context);

    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const safeOffset = Math.max(Number(offset) || 0, 0);

    const rows = await query(
      `SELECT * FROM bookings
       WHERE user_id=?
       ORDER BY created_at DESC
       LIMIT ? OFFSET ?`,
      [user.id, safeLimit, safeOffset]
    );

    return rows.map(mapBooking);
  },

  booking: async ({ id }, context) => {
    const user = requireGraphUser(context);

    await bookingAccess(user.id, id);

    const rows = await query(
      'SELECT * FROM bookings WHERE id=?',
      [id]
    );

    return mapBooking(rows[0]);
  },

  bookingStatusHistory: async ({ bookingId }, context) => {
    const user = requireGraphUser(context);

    await bookingAccess(user.id, bookingId);

    const rows = await query(
      `SELECT id, status, note, created_at
       FROM booking_status_history
       WHERE booking_id=?
       ORDER BY created_at ASC, id ASC`,
      [bookingId]
    );

    return rows.map(row => ({
      id: row.id,
      status: row.status,
      note: row.note,
      createdAt: row.created_at
        ? String(row.created_at)
        : null
    }));
  },
  comments: async ({ bookingId }, context) => {
    const user = requireGraphUser(context);

    await bookingAccess(user.id, bookingId);

    const rows = await query(
      `SELECT c.*, u.username,
       (SELECT COUNT(*) FROM reactions r
        WHERE r.comment_id=c.id AND r.reaction='like') AS likes,
       (SELECT COUNT(*) FROM reactions r
        WHERE r.comment_id=c.id AND r.reaction='dislike') AS dislikes,
       (SELECT r.reaction FROM reactions r
        WHERE r.comment_id=c.id AND r.user_id=?) AS my_reaction
       FROM comments c
       LEFT JOIN users u ON u.id=c.user_id
       WHERE c.booking_id=?
       ORDER BY c.created_at ASC`,
      [user.id, bookingId]
    );

    return rows.map(row => ({
      id: row.id,
      userId: row.user_id,
      bookingId: row.booking_id,
      commentText: row.comment_text,
      username: row.username,
      createdAt: row.created_at
        ? String(row.created_at)
        : null,
      likes: Number(row.likes || 0),
      dislikes: Number(row.dislikes || 0),
      myReaction: row.my_reaction
    }));
  },

  ratings: async ({ bookingId }, context) => {
    const user = requireGraphUser(context);

    await bookingAccess(user.id, bookingId);

    const rows = await query(
      `SELECT r.*, u.username
       FROM ratings r
       LEFT JOIN users u ON u.id=r.user_id
       WHERE r.booking_id=?
       ORDER BY r.created_at DESC`,
      [bookingId]
    );

    return rows.map(row => ({
      id: row.id,
      userId: row.user_id,
      bookingId: row.booking_id,
      rating: row.rating,
      review: row.review,
      username: row.username,
      createdAt: row.created_at
        ? String(row.created_at)
        : null
    }));
  },

  notifications: async (args, context) => {
    const user = requireGraphUser(context);

    const rows = await query(
      `SELECT * FROM notifications
       WHERE user_id=?
       ORDER BY created_at DESC
       LIMIT 100`,
      [user.id]
    );

    return rows.map(row => ({
      id: row.id,
      userId: row.user_id,
      title: row.title,
      message: row.message,
      isRead: Boolean(row.is_read),
      createdAt: row.created_at
        ? String(row.created_at)
        : null
    }));
  },

  // ----------------------------------------------------------
  // GRAPHQL MUTATIONS
  // ----------------------------------------------------------

  createBooking: async (args, context) => {
    const user = requireGraphUser(context);

    const {
      pickupAddress,
      pickupLatitude,
      pickupLongitude,
      hospitalName,
      hospitalAddress,
      priority,
      bookingType,
      scheduledAt
    } = args;

    if (!pickupAddress || !String(pickupAddress).trim()) {
      throw new Error('Pickup address is required.');
    }

    const allowedPriority = ['critical', 'urgent', 'normal'];
    const allowedType = ['emergency', 'scheduled'];

    const cleanPriority = allowedPriority.includes(priority)
      ? priority
      : 'normal';

    const cleanType = allowedType.includes(bookingType)
      ? bookingType
      : 'emergency';

    if (cleanType === 'scheduled' && !scheduledAt) {
      throw new Error('Scheduled date and time are required.');
    }

    const result = await query(
      `INSERT INTO bookings
       (user_id, pickup_address, pickup_latitude,
        pickup_longitude, hospital_name, hospital_address,
        priority, booking_type, scheduled_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      [
        user.id,
        pickupAddress,
        pickupLatitude ?? null,
        pickupLongitude ?? null,
        hospitalName || null,
        hospitalAddress || null,
        cleanPriority,
        cleanType,
        scheduledAt || null
      ]
    );

    await addStatusHistory(
      result.insertId,
      'pending',
      user.id,
      'Booking created.'
    );

    await createNotification(
      user.id,
      'Booking created',
      'Your ambulance booking has been received.'
    );

    const booking = {
      id: result.insertId,
      status: 'pending',
      message: 'Booking created successfully.'
    };

    emitEvent('newBooking', booking);

    return booking;
  },

  updateBookingStatus: async ({ id, status }, context) => {
    const user = requireGraphUser(context);
    const role = await roleOf(user.id);

    const allowed = [
      'pending',
      'accepted',
      'completed',
      'cancelled'
    ];

    if (!allowed.includes(status)) {
      throw new Error('Invalid booking status.');
    }

    const booking = await bookingAccess(user.id, id);
    const currentStatus = String(booking.status).toLowerCase();

    if (role === 'driver') {
      if (Number(booking.driver_id) !== Number(user.id)) {
        throw new Error('You can only update your assigned bookings.');
      }

      if (currentStatus !== 'accepted' || status !== 'completed') {
        throw new Error('Driver can only complete an accepted booking.');
      }
    } else if (role !== 'admin') {
      if (
        Number(booking.user_id) !== Number(user.id) ||
        status !== 'cancelled' ||
        !['pending', 'accepted'].includes(currentStatus)
      ) {
        throw new Error('You are not allowed to update this booking.');
      }
    }

    const updateResult = await query(
      'UPDATE bookings SET status=? WHERE id=? AND status=?',
      [status, id, booking.status]
    );

    if (!updateResult.affectedRows) {
      throw new Error('Booking status changed. Please refresh and try again.');
    }

    await addStatusHistory(
      id,
      status,
      user.id,
      'Status updated.'
    );

    await createNotification(
      booking.user_id,
      'Booking status updated',
      `Your booking status is now ${status}.`
    );

    emitEvent('bookingStatusUpdated', {
      bookingId: id,
      status
    });

    return {
      success: true,
      message: 'Booking status updated.'
    };
  },

  acceptBooking: async ({ bookingId }, context) => {
    const user = requireGraphUser(context);

    if (await roleOf(user.id) !== 'driver') {
      throw new Error('Driver access required.');
    }

    const bookings = await query(
      `SELECT * FROM bookings
       WHERE id=? AND status='pending' AND ambulance_id IS NULL`,
      [bookingId]
    );

    if (!bookings.length) {
      throw new Error('This booking is no longer available.');
    }

    const ambulances = await query(
      `SELECT * FROM ambulances
       WHERE driver_id=? AND availability='available'
       ORDER BY id ASC LIMIT 1`,
      [user.id]
    );

    if (!ambulances.length) {
      throw new Error('No available ambulance assigned to your account. Ask admin to assign one.');
    }

    const ambulanceId = ambulances[0].id;

    const ambulanceUpdate = await query(
      `UPDATE ambulances
       SET availability='busy'
       WHERE id=? AND driver_id=? AND availability='available'`,
      [ambulanceId, user.id]
    );

    if (!ambulanceUpdate.affectedRows) {
      throw new Error('Your ambulance is no longer available. Please try again.');
    }

    const bookingUpdate = await query(
      `UPDATE bookings
       SET ambulance_id=?, status='accepted'
       WHERE id=? AND status='pending' AND ambulance_id IS NULL`,
      [ambulanceId, bookingId]
    );

    if (!bookingUpdate.affectedRows) {
      await query(
        `UPDATE ambulances
         SET availability='available'
         WHERE id=? AND driver_id=? AND availability='busy'`,
        [ambulanceId, user.id]
      );

      throw new Error('Another driver has already accepted this booking.');
    }

    await addStatusHistory(
      bookingId,
      'accepted',
      user.id,
      'Booking accepted by driver.'
    );

    await createNotification(
      bookings[0].user_id,
      'Booking accepted',
      'A driver has accepted your ambulance booking.'
    );

    emitEvent('bookingStatusUpdated', {
      bookingId,
      status: 'accepted'
    });

    return {
      success: true,
      message: 'Booking accepted successfully.'
    };
  },

  rejectBooking: async ({ bookingId, reason }, context) => {
    const user = requireGraphUser(context);

    if (await roleOf(user.id) !== 'driver') {
      throw new Error('Driver access required.');
    }

    const bookings = await query(
      `SELECT * FROM bookings
       WHERE id=? AND status='pending' AND ambulance_id IS NULL`,
      [bookingId]
    );

    if (!bookings.length) {
      throw new Error('This booking is no longer available.');
    }

    const cleanReason = String(reason || '').trim().slice(0, 500);

    await addStatusHistory(
      bookingId,
      'pending',
      user.id,
      'Driver rejected request:' + (cleanReason ? ' ' + cleanReason : ' No reason provided.')
    );

    emitEvent('bookingRejectedByDriver', {
      bookingId,
      driverId: user.id
    });

    return {
      success: true,
      message: 'Booking rejected. It remains available to other drivers.'
    };
  },

  assignAmbulance: async ({ bookingId, ambulanceId }, context) => {
    const user = requireGraphUser(context);

    if (await roleOf(user.id) !== 'admin') {
      throw new Error('Admin access required.');
    }

    const ambulances = await query(
      `SELECT * FROM ambulances
       WHERE id=? AND availability='available'`,
      [ambulanceId]
    );

    if (!ambulances.length) {
      throw new Error('Ambulance is not available.');
    }

    const bookings = await query(
      'SELECT * FROM bookings WHERE id=?',
      [bookingId]
    );

    if (!bookings.length) {
      throw new Error('Booking not found.');
    }

    await query(
      `UPDATE bookings
       SET ambulance_id=?, status='accepted'
       WHERE id=?`,
      [ambulanceId, bookingId]
    );

    await query(
      `UPDATE ambulances
       SET availability='busy'
       WHERE id=?`,
      [ambulanceId]
    );

    await addStatusHistory(
      bookingId,
      'accepted',
      user.id,
      'Ambulance assigned.'
    );

    await createNotification(
      bookings[0].user_id,
      'Ambulance assigned',
      'An ambulance has been assigned to your booking.'
    );

    emitEvent('bookingStatusUpdated', {
      bookingId,
      status: 'accepted'
    });

    return {
      success: true,
      message: 'Ambulance assigned.'
    };
  },

  addComment: async ({ bookingId, commentText }, context) => {
    const user = requireGraphUser(context);

    await bookingAccess(user.id, bookingId);

    if (!commentText || !String(commentText).trim()) {
      throw new Error('Comment cannot be empty.');
    }

    const result = await query(
      `INSERT INTO comments
       (user_id, booking_id, comment_text)
       VALUES (?, ?, ?)`,
      [user.id, bookingId, String(commentText).trim()]
    );

    const rows = await query(
      'SELECT username FROM users WHERE id=?',
      [user.id]
    );

    const comment = {
      id: result.insertId,
      userId: user.id,
      bookingId,
      commentText: String(commentText).trim(),
      username: rows[0]?.username || 'User',
      likes: 0,
      dislikes: 0,
      myReaction: null
    };

    emitBookingEvent('newComment', bookingId, comment);

    return comment;
  },

  reactToComment: async ({ commentId, reaction }, context) => {
    const user = requireGraphUser(context);

    if (!['like', 'dislike'].includes(reaction)) {
      throw new Error('Reaction must be like or dislike.');
    }

    const comments = await query(
      'SELECT * FROM comments WHERE id=?',
      [commentId]
    );

    if (!comments.length) {
      throw new Error('Comment not found.');
    }

    await bookingAccess(user.id, comments[0].booking_id);

    const existing = await query(
      `SELECT id, reaction FROM reactions
       WHERE user_id=? AND comment_id=? LIMIT 1`,
      [user.id, commentId]
    );

    if (existing.length) {
      if (existing[0].reaction === reaction) {
        await query(
          'DELETE FROM reactions WHERE id=?',
          [existing[0].id]
        );
      } else {
        await query(
          'UPDATE reactions SET reaction=? WHERE id=?',
          [reaction, existing[0].id]
        );
      }
    } else {
      await query(
        `INSERT INTO reactions
         (user_id, comment_id, reaction)
         VALUES (?, ?, ?)`,
        [user.id, commentId, reaction]
      );
    }

    const counts = await query(
      `SELECT
       SUM(reaction='like') AS likes,
       SUM(reaction='dislike') AS dislikes
       FROM reactions WHERE comment_id=?`,
      [commentId]
    );

    const result = {
      success: true,
      message: 'Reaction updated.',
      likes: Number(counts[0].likes || 0),
      dislikes: Number(counts[0].dislikes || 0)
    };

    emitBookingEvent('reactionUpdated', comments[0].booking_id, {
      commentId,
      ...result
    });

    return result;
  },

  rateBooking: async ({ bookingId, rating, review }, context) => {
    const user = requireGraphUser(context);

    await bookingAccess(user.id, bookingId);

    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw new Error('Rating must be between 1 and 5.');
    }

    const existing = await query(
      `SELECT id FROM ratings
       WHERE user_id=? AND booking_id=? LIMIT 1`,
      [user.id, bookingId]
    );

    if (existing.length) {
      await query(
        `UPDATE ratings
         SET rating=?, review=?
         WHERE id=?`,
        [rating, review || null, existing[0].id]
      );
    } else {
      await query(
        `INSERT INTO ratings
         (user_id, booking_id, rating, review)
         VALUES (?, ?, ?, ?)`,
        [user.id, bookingId, rating, review || null]
      );
    }

    emitEvent('newRating', {
      bookingId,
      rating
    });

    return {
      success: true,
      message: 'Rating saved.'
    };
  },

  sendSOS: async ({ message, latitude, longitude }, context) => {
    const user = requireGraphUser(context);

    const result = await query(
      `INSERT INTO emergency_sos
       (user_id, latitude, longitude, message)
       VALUES (?, ?, ?, ?)`,
      [
        user.id,
        latitude ?? null,
        longitude ?? null,
        message || 'Emergency SOS'
      ]
    );

    const sos = {
      id: result.insertId,
      userId: user.id,
      latitude: toNumber(latitude),
      longitude: toNumber(longitude),
      message: message || 'Emergency SOS'
    };

    emitEvent('emergencySOS', sos);

    return sos;
  },

  markNotificationRead: async ({ id }, context) => {
    const user = requireGraphUser(context);

    const result = await query(
      `UPDATE notifications
       SET is_read=1
       WHERE id=? AND user_id=?`,
      [id, user.id]
    );

    return {
      success: true,
      message: result.affectedRows
        ? 'Notification marked as read.'
        : 'Notification not found.'
    };
  }
};

// ------------------------------------------------------------
// GRAPHQL ENDPOINT
// ------------------------------------------------------------

app.all(
  '/graphql',
  createHandler({
    schema,
    rootValue: root,
    context: req => ({
      user: decode(
        req.headers.authorization?.startsWith('Bearer ')
          ? req.headers.authorization.slice(7)
          : ''
      )
    })
  })
);

// ------------------------------------------------------------
// SOCKET.IO AUTHENTICATION
// ------------------------------------------------------------

io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  const user = decode(token);

  if (!user) {
    return next(new Error('Unauthorized socket connection.'));
  }

  socket.user = user;
  next();
});

io.on('connection', socket => {
  socket.join(`user:${socket.user.id}`);

  console.log('Socket connected:', socket.user.id);

  socket.on('joinBooking', async bookingId => {
    try {
      await bookingAccess(socket.user.id, bookingId);
      socket.join(`booking:${bookingId}`);
    } catch {
      socket.emit('socketError', {
        message: 'Cannot join this booking.'
      });
    }
  });

  socket.on('leaveBooking', bookingId => {
    socket.leave(`booking:${bookingId}`);
  });

  socket.on('disconnect', () => {
    console.log('Socket disconnected:', socket.user.id);
  });
});

// ------------------------------------------------------------
// ERROR HANDLING
// ------------------------------------------------------------

app.use((error, req, res, next) => {
  console.error('Server error:', error.message);

  if (res.headersSent) {
    return next(error);
  }

  if (error instanceof multer.MulterError) {
    if (error.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({
        success: false,
        message: 'Image size must not exceed 5 MB.'
      });
    }

    return res.status(400).json({
      success: false,
      message: 'Image upload request is invalid.'
    });
  }

  if (error.message && error.message.startsWith('Only ')) {
    return res.status(400).json({
      success: false,
      message: error.message
    });
  }

  res.status(500).json({
    success: false,
    message: 'Internal server error.'
  });
});

// ------------------------------------------------------------
// START SERVER
// ------------------------------------------------------------

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Ambulance Pulse backend running on port ${PORT}`);
});









