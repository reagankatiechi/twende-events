const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
require('dotenv').config();

const app = express();
const multer = require('multer');
const path = require('path');
const { randomUUID, randomBytes, createHmac, timingSafeEqual } = require('crypto');
const cloudinary = require('cloudinary').v2;
const nodemailer = require('nodemailer');
const QRCode = require('qrcode');
const bcrypt = require('bcryptjs');

cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
});

// Allow the configured GitHub Pages/static frontend origin(s); default to all origins for easy setup.
const corsOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean)
    : true;
app.use(cors({ origin: corsOrigins }));

// Allow the frontend to access uploaded images, including cross-origin canvas reads.
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
    maxAge: '30d',
    immutable: true,
    etag: true
}));

// Keep poster uploads in memory so new files can be streamed to Cloudinary.
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (file.mimetype && file.mimetype.startsWith('image/')) {
            return cb(null, true);
        }
        cb(new Error('Only image files are allowed'));
    }
});

function uploadPosterToCloudinary(buffer) {
    return new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
            { folder: 'twende-events/posters', resource_type: 'image' },
            (error, result) => {
                if (error) return reject(error);
                if (!result || !result.secure_url) {
                    return reject(new Error('Cloudinary did not return a secure poster URL'));
                }
                resolve(result.secure_url);
            }
        );
        stream.end(buffer);
    });
}

// Middleware
app.use(express.json()); // Allows us to parse JSON data from the frontend

// Lightweight endpoints for Render health checks and uptime monitors.
app.get('/', (req, res) => res.json({ status: 'ok' }));
app.get('/api/health', async (req, res) => {
    const started = Date.now();
    try {
        await pool.query('SELECT 1');
        res.status(200).json({
            status: 'ok',
            database: 'connected',
            dbLatencyMs: Date.now() - started,
            uptimeSeconds: Math.floor(process.uptime()),
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        res.status(503).json({
            status: 'degraded',
            database: 'unreachable',
            error: error.message,
            timestamp: new Date().toISOString()
        });
    }
});
// Database Connection Pool
const pool = mysql.createPool({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME || 'defaultdb',
    ssl: {
        rejectUnauthorized: false
    },
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});

// Transactional email is optional for local development; checkout and ticket
// issuance continue normally when SMTP credentials have not been configured.
const smtpConfigured = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
const mailTransporter = smtpConfigured
    ? nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 587),
        secure: Number(process.env.SMTP_PORT) === 465,
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    })
    : null;
if (!smtpConfigured) {
    console.warn('[Ticket Email] SMTP_HOST, SMTP_USER, or SMTP_PASS is missing; receipt email delivery is disabled.');
}

function escapeEmailHtml(value) {
    return String(value ?? '').replace(/[&<>\"']/g, (character) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', "'": '&#39;'
    })[character]);
}

function formatEmailDateTime(value) {
    if (!value) return 'TBA';
    try {
        const date = new Date(value);
        return Number.isNaN(date.getTime())
            ? String(value || 'TBA')
            : new Intl.DateTimeFormat('en-KE', {
                weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
                hour: 'numeric', minute: '2-digit'
            }).format(date);
    } catch (_) {
        return String(value || 'TBA');
    }
}

async function sendOrderTicketEmail(orderId) {
    if (!smtpConfigured || !mailTransporter) return { sent: false, reason: 'SMTP not configured' };

    const [orders] = await pool.query(
        `SELECT o.order_id, o.user_id, o.event_id, o.tier_id, o.quantity, o.total_amount,
                o.payment_status, o.attendee_name, o.attendee_email, o.mpesa_receipt_number, o.created_at,
                COALESCE(e.title, o.event_title_snapshot, 'Archived Event') AS event_title,
                e.start_time, e.venue, e.city,
                COALESCE(tt.tier_name, o.tier_name_snapshot, 'General') AS tier_name,
                u.full_name AS user_name, u.email AS user_email
         FROM Orders o
         LEFT JOIN Ticket_Tiers tt ON tt.tier_id = o.tier_id
         LEFT JOIN Events e ON e.event_id = COALESCE(o.event_id, tt.event_id)
         LEFT JOIN Users u ON u.user_id = o.user_id
         WHERE o.order_id = ? LIMIT 1`,
        [orderId]
    );
    const order = orders[0];
    if (!order) throw new Error(`Order ${orderId} was not found for ticket email delivery.`);

    const recipientEmail = order.attendee_email || order.user_email;
    const recipientName = order.attendee_name || order.user_name || 'Valued Guest';
    if (!recipientEmail) return { sent: false, reason: 'No recipient email is available for this order' };

    const [tickets] = await pool.query(
        `SELECT ticket_id, ticket_code, attendee_name, tier_id
         FROM Purchased_Tickets WHERE order_id = ? ORDER BY ticket_id ASC`,
        [order.order_id]
    );
    if (!tickets.length) throw new Error(`Order ${orderId} has no issued tickets to email.`);

    const attachments = [];
    const ticketCards = await Promise.all(tickets.map(async (ticket, index) => {
        const ticketCode = String(ticket.ticket_code || '');
        const cid = `qr_${ticketCode}`;
        const qrBuffer = await QRCode.toBuffer(ticketCode, { width: 260, margin: 2 });
        attachments.push({ filename: `twende-ticket-${index + 1}.png`, content: qrBuffer, cid });
        return `<article style="margin:18px 0;padding:20px;border:1px solid #e7e7e7;border-radius:14px;background:#fff;text-align:center">
          <h3 style="margin:0 0 12px;color:#171717">${escapeEmailHtml(ticket.attendee_name || recipientName)}</h3>
          <p style="margin:6px 0;color:#555"><strong>Tier:</strong> ${escapeEmailHtml(order.tier_name || 'General')}</p>
          <p style="margin:6px 0;color:#555"><strong>Ticket Code:</strong> ${escapeEmailHtml(ticketCode)}</p>
          <img src="cid:${escapeEmailHtml(cid)}" alt="Ticket QR" width="180" height="180" style="display:block;width:180px;height:180px;margin:16px auto 0" />
        </article>`;
    }));
    const eventTitle = order.event_title || 'Twende Events';
    const dateTime = formatEmailDateTime(order.start_time);
    const purchaseDateTime = formatEmailDateTime(order.created_at);
    const quantity = Number(order.quantity || tickets.length);
    const safe = escapeEmailHtml;
    const html = `<!doctype html><html><body style="margin:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#222">
      <div style="max-width:680px;margin:0 auto;padding:28px 16px">
        <header style="padding:26px 24px;background:#e60000;border-radius:16px 16px 0 0;color:#fff"><div style="font-size:13px;letter-spacing:2px;font-weight:bold">TWENDE EVENTS</div><h1 style="margin:12px 0 0;font-size:25px;line-height:1.25">Your Twende Events Tickets &amp; M-Pesa Receipt</h1></header>
        <main style="padding:24px;background:#fff;border-radius:0 0 16px 16px">
          <p>Hello ${safe(recipientName)}, your payment is confirmed. Keep this receipt and show each QR ticket at the gate.</p>
          <section style="padding:18px;background:#f7f7f7;border-radius:12px">
            <h2 style="margin:0 0 14px;font-size:18px">Receipt Summary</h2>
            <p style="margin:7px 0"><strong>Order #:</strong> ${safe(order.order_id)}</p>
            <p style="margin:7px 0"><strong>M-Pesa Receipt:</strong> ${safe(order.mpesa_receipt_number || 'Not provided')}</p>
            <p style="margin:7px 0"><strong>Amount Paid:</strong> KES ${Number(order.total_amount || 0).toLocaleString('en-KE')}</p>
            <p style="margin:7px 0"><strong>Payment Date:</strong> ${safe(purchaseDateTime)}</p>
            <p style="margin:7px 0"><strong>Event Name:</strong> ${safe(eventTitle)}</p>
            <p style="margin:7px 0"><strong>Date &amp; Time:</strong> ${safe(dateTime)}</p>
            <p style="margin:7px 0"><strong>Venue:</strong> ${safe([order.venue, order.city].filter(Boolean).join(', ') || 'Venue to be announced')}</p>
            <p style="margin:7px 0"><strong>Ticket Tier &amp; Quantity:</strong> ${safe(order.tier_name || 'General')} × ${quantity}</p>
          </section>
          <h2 style="margin:26px 0 8px;font-size:19px">Your QR Tickets</h2>
          ${ticketCards.join('')}
          <p style="text-align:center;margin:28px 0"><a href="https://twende-events.onrender.com/user-dashboard.html" style="display:inline-block;padding:14px 22px;background:#e60000;color:#fff;text-decoration:none;border-radius:9px;font-weight:bold">View My Tickets</a></p>
          <p style="font-size:12px;color:#777;text-align:center">Twende Events · Kisii, Kenya — Reply directly to this email if you need help with your tickets.</p>
        </main>
      </div>
    </body></html>`;

    await mailTransporter.sendMail({
        from: process.env.EMAIL_FROM || process.env.SMTP_USER,
        replyTo: process.env.REPLY_TO || process.env.SMTP_USER,
        to: recipientEmail,
        subject: `Your Tickets & Receipt — ${eventTitle} (Order #${orderId})`,
        html,
        text: [
            `Order #: ${order.order_id}`,
            `Event Title: ${eventTitle}`,
            `Date/Time: ${dateTime}`,
            `Venue: ${[order.venue, order.city].filter(Boolean).join(', ') || 'Venue to be announced'}`,
            `M-Pesa Receipt: ${order.mpesa_receipt_number || 'Not provided'}`,
            `Amount Paid: KES ${Number(order.total_amount || 0).toLocaleString('en-KE')}`,
            `Ticket Codes: ${tickets.map((ticket) => ticket.ticket_code).filter(Boolean).join(', ') || 'Not available'}`
        ].join('\n'),
        attachments
    });
    return { sent: true, recipient: recipientEmail };
}

// Adds payment/ticket columns required by checkout without changing columns
// that already exist in an active deployment.
async function ensurePaymentSchema() {
    const databaseName = process.env.DB_NAME || 'defaultdb';
    const connection = await pool.getConnection();
    try {
        const baseTables = [
            `CREATE TABLE IF NOT EXISTS Users (
                user_id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                full_name VARCHAR(255) NOT NULL,
                email VARCHAR(255) NOT NULL UNIQUE,
                phone_number VARCHAR(50) NULL,
                password_hash VARCHAR(255) NOT NULL,
                role VARCHAR(50) NOT NULL DEFAULT 'user',
                reset_code_hash VARCHAR(255) NULL,
                reset_code_expires DATETIME NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )`,
            `CREATE TABLE IF NOT EXISTS Events (
                event_id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                organizer_id INT NULL,
                title VARCHAR(255) NOT NULL,
                category VARCHAR(100) NULL,
                description TEXT NULL,
                venue VARCHAR(255) NULL,
                city VARCHAR(120) NULL,
                location VARCHAR(255) NULL,
                start_time DATETIME NULL,
                end_time DATETIME NULL,
                poster_url TEXT NULL,
                status VARCHAR(50) NOT NULL DEFAULT 'published',
                approval_status VARCHAR(50) NOT NULL DEFAULT 'approved',
                organizer_name VARCHAR(255) NULL,
                organizer_email VARCHAR(255) NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )`,
            `CREATE TABLE IF NOT EXISTS Ticket_Tiers (
                tier_id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                event_id INT NULL,
                tier_name VARCHAR(255) NULL,
                price DECIMAL(12,2) NOT NULL DEFAULT 0,
                capacity INT NULL,
                quantity_sold INT NOT NULL DEFAULT 0,
                description TEXT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )`,
            `CREATE TABLE IF NOT EXISTS Orders (
                order_id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                user_id INT NULL,
                event_id INT NULL,
                total_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
                tier_id INT NULL,
                quantity INT NOT NULL DEFAULT 1,
                checkout_phone VARCHAR(32) NULL,
                phone_number VARCHAR(32) NULL,
                external_reference VARCHAR(100) NULL,
                payhero_reference VARCHAR(100) NULL,
                payhero_checkout_request_id VARCHAR(100) NULL,
                mpesa_receipt_number VARCHAR(100) NULL,
                payment_status VARCHAR(32) NOT NULL DEFAULT 'pending',
                failure_reason TEXT NULL,
                payment_failure_reason TEXT NULL,
                attendee_name VARCHAR(255) NULL,
                attendee_email VARCHAR(255) NULL,
                event_title_snapshot VARCHAR(255) NULL,
                tier_name_snapshot VARCHAR(120) NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
            )`,
            `CREATE TABLE IF NOT EXISTS Tickets (
                ticket_id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                order_id BIGINT NULL,
                tier_id INT NULL,
                user_id INT NULL,
                event_id INT NULL,
                ticket_code VARCHAR(100) NULL,
                qr_code_data TEXT NULL,
                attendee_name VARCHAR(255) NULL,
                event_title_snapshot VARCHAR(255) NULL,
                is_scanned TINYINT(1) NOT NULL DEFAULT 0,
                scanned_at DATETIME NULL,
                status VARCHAR(32) NOT NULL DEFAULT 'valid',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )`,
            `CREATE TABLE IF NOT EXISTS Admin_Audit_Logs (
                log_id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                action_type VARCHAR(64) NOT NULL,
                target_label VARCHAR(255) NULL,
                details TEXT NULL,
                ip_address VARCHAR(64) NULL,
                status VARCHAR(32) NOT NULL DEFAULT 'success',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )`,
            `CREATE TABLE IF NOT EXISTS Deleted_Users (
                deletion_id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                user_id INT NULL,
                full_name VARCHAR(255) NULL,
                email VARCHAR(255) NULL,
                phone_number VARCHAR(50) NULL,
                role VARCHAR(50) NULL,
                deleted_by VARCHAR(64) NOT NULL DEFAULT 'admin',
                deleted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )`,
            `CREATE TABLE IF NOT EXISTS Purchased_Tickets (
                ticket_id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                order_id BIGINT NULL,
                user_id INT NULL,
                event_id INT NULL,
                tier_id INT NULL,
                ticket_code VARCHAR(100) NULL,
                qr_code_data TEXT NULL,
                attendee_name VARCHAR(255) NULL,
                event_title_snapshot VARCHAR(255) NULL,
                status VARCHAR(32) NOT NULL DEFAULT 'valid',
                purchase_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )`
        ];
        for (const ddl of baseTables) {
            await connection.query(ddl);
        }
        const tableColumns = new Map();
        for (const tableName of ['Orders', 'Purchased_Tickets', 'Ticket_Tiers', 'Tickets', 'Users']) {
            const [columns] = await connection.query(
                `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY
                 FROM INFORMATION_SCHEMA.COLUMNS
                 WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
                [databaseName, tableName]
            );
            tableColumns.set(tableName, columns);
        }

        const definitions = {
            Orders: {
                order_id: 'BIGINT NOT NULL AUTO_INCREMENT',
                user_id: 'INT NULL',
                event_id: 'INT NULL',
                total_amount: 'DECIMAL(12,2) NOT NULL DEFAULT 0',
                tier_id: 'INT NULL',
                quantity: 'INT NOT NULL DEFAULT 1',
                checkout_phone: 'VARCHAR(32) NULL',
                phone_number: 'VARCHAR(32) NULL',
                external_reference: 'VARCHAR(100) NULL',
                payhero_reference: 'VARCHAR(100) NULL',
                payhero_checkout_request_id: 'VARCHAR(100) NULL',
                mpesa_receipt_number: 'VARCHAR(100) NULL',
                payment_status: "VARCHAR(32) NOT NULL DEFAULT 'pending'",
                failure_reason: 'TEXT NULL',
                payment_failure_reason: 'TEXT NULL',
                attendee_name: 'VARCHAR(255) NULL',
                attendee_email: 'VARCHAR(255) NULL',
                event_title_snapshot: 'VARCHAR(255) NULL',
                tier_name_snapshot: 'VARCHAR(120) NULL',
                created_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
                updated_at: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'
            },
            Purchased_Tickets: {
                ticket_id: 'BIGINT NOT NULL AUTO_INCREMENT',
                order_id: 'INT NULL',
                user_id: 'INT NULL',
                event_id: 'INT NULL',
                tier_id: 'INT NULL',
                ticket_code: 'VARCHAR(100) NULL',
                qr_code_data: 'TEXT NULL',
                attendee_name: 'VARCHAR(255) NULL',
                event_title_snapshot: 'VARCHAR(255) NULL',
                status: "VARCHAR(32) NOT NULL DEFAULT 'valid'",
                purchase_date: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
            },
            Ticket_Tiers: {
                tier_id: 'INT NOT NULL AUTO_INCREMENT',
                event_id: 'INT NULL',
                tier_name: 'VARCHAR(255) NULL',
                price: 'DECIMAL(12,2) NOT NULL DEFAULT 0',
                capacity: 'INT NULL',
                quantity_sold: 'INT NOT NULL DEFAULT 0',
                description: 'TEXT NULL'
            },
            Users: {
                reset_code_hash: 'VARCHAR(255) NULL',
                reset_code_expires: 'DATETIME NULL'
            },
            Tickets: {}
        };

        for (const [tableName, tableDefinitions] of Object.entries(definitions)) {
            let columns = tableColumns.get(tableName) || [];
            const existingNames = new Set(columns.map((column) => column.COLUMN_NAME));
            for (const [columnName, definition] of Object.entries(tableDefinitions)) {
                if (existingNames.has(columnName)) continue;
                let addDefinition = definition;
                if (definition.includes('AUTO_INCREMENT')) {
                    const hasPrimaryKey = columns.some((column) => column.COLUMN_KEY === 'PRI');
                    addDefinition += hasPrimaryKey ? ' UNIQUE' : ' PRIMARY KEY';
                }
                try {
                    await connection.query(
                        `ALTER TABLE ?? ADD COLUMN ?? ${addDefinition}`,
                        [tableName, columnName]
                    );
                } catch (migrationError) {
                    if (migrationError.code !== 'ER_DUP_FIELDNAME') throw migrationError;
                    console.info(`[schema] ${tableName}.${columnName} was added by another process`);
                }
                console.log(`[schema] Added ${tableName}.${columnName}`);
                columns = [...columns, {
                    COLUMN_NAME: columnName,
                    IS_NULLABLE: /\bNULL\b/.test(definition) && !/NOT NULL/.test(definition) ? 'YES' : 'NO',
                    COLUMN_KEY: definition.includes('AUTO_INCREMENT') && !columns.some((column) => column.COLUMN_KEY === 'PRI') ? 'PRI' : ''
                }];
                existingNames.add(columnName);
            }

            if (tableName === 'Orders') {
                const userIdColumn = columns.find((column) => column.COLUMN_NAME === 'user_id');
                if (userIdColumn && userIdColumn.IS_NULLABLE === 'NO') {
                    await connection.query('ALTER TABLE `Orders` MODIFY COLUMN `user_id` INT NULL');
                    console.log('[schema] Updated Orders.user_id to allow NULL');
                }
                // The deployed schema may define this as an ENUM without a paid value.
                // Normalize it on every startup before payment routes can update orders.
                await connection.query("ALTER TABLE `Orders` MODIFY COLUMN `payment_status` VARCHAR(32) NOT NULL DEFAULT 'pending'");
                console.log('[schema] Ensured Orders.payment_status accepts payment states');
            }

            // Archived event and tier foreign keys must be nullable so deleting
            // catalog rows can preserve the corresponding financial records.
            if (['Orders', 'Purchased_Tickets', 'Tickets'].includes(tableName)) {
                for (const columnName of ['event_id', 'tier_id']) {
                    const column = columns.find((item) => item.COLUMN_NAME === columnName);
                    if (!column || column.IS_NULLABLE === 'YES') continue;
                    await connection.query(
                        `ALTER TABLE ?? MODIFY COLUMN ?? ${column.COLUMN_TYPE} NULL`,
                        [tableName, columnName]
                    );
                    console.log(`[schema] Updated ${tableName}.${columnName} to allow NULL`);
                }
            }
        }

        // Snapshot names before an event or tier is ever removed. These
        // idempotent backfills also repair historical rows on existing installs.
        await connection.query(
            `UPDATE Orders o
             LEFT JOIN Ticket_Tiers tt ON tt.tier_id = o.tier_id
             LEFT JOIN Events e ON e.event_id = COALESCE(o.event_id, tt.event_id)
             SET o.event_title_snapshot = COALESCE(NULLIF(o.event_title_snapshot, ''), e.title),
                 o.tier_name_snapshot = COALESCE(NULLIF(o.tier_name_snapshot, ''), tt.tier_name)
             WHERE o.event_title_snapshot IS NULL OR o.tier_name_snapshot IS NULL`
        );
        await connection.query(
            `UPDATE Purchased_Tickets pt
             LEFT JOIN Tickets t ON t.ticket_code = pt.ticket_code
             LEFT JOIN Orders o ON o.order_id = COALESCE(t.order_id, pt.order_id)
             LEFT JOIN Ticket_Tiers tt ON tt.tier_id = COALESCE(pt.tier_id, t.tier_id, o.tier_id)
             LEFT JOIN Events e ON e.event_id = COALESCE(pt.event_id, o.event_id, tt.event_id)
             SET pt.event_title_snapshot = COALESCE(NULLIF(pt.event_title_snapshot, ''), e.title, o.event_title_snapshot)
             WHERE pt.event_title_snapshot IS NULL`
        );
        await connection.query(`
            CREATE TABLE IF NOT EXISTS Saved_Events (
                id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                user_id INT NOT NULL,
                event_id INT NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                UNIQUE KEY unique_user_event (user_id, event_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
        await connection.query(`
            CREATE TABLE IF NOT EXISTS Contact_Messages (
                message_id INT AUTO_INCREMENT PRIMARY KEY,
                full_name VARCHAR(150) NOT NULL,
                email VARCHAR(180) NOT NULL,
                topic VARCHAR(120) NULL,
                order_reference VARCHAR(120) NULL,
                message TEXT NOT NULL,
                status VARCHAR(32) NOT NULL DEFAULT 'unread',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
        await connection.query(`
            CREATE TABLE IF NOT EXISTS Platform_Feedback (
                feedback_id INT AUTO_INCREMENT PRIMARY KEY,
                user_id INT NULL,
                reviewer_name VARCHAR(150) NULL,
                reviewer_email VARCHAR(190) NULL,
                rating TINYINT NOT NULL,
                comment TEXT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
    } finally {
        connection.release();
    }
}

// Admin passcode tokens are HMAC-signed and expire after one work session.
const getAdminPasscode = () => process.env.ADMIN_PASSCODE || 'twendeevents.co.ke';
function createAdminToken() {
    const payload = Buffer.from(JSON.stringify({ role: 'admin', exp: Math.floor(Date.now() / 1000) + 8 * 60 * 60 })).toString('base64url');
    const signature = createHmac('sha256', getAdminPasscode()).update(payload).digest('base64url');
    return `${payload}.${signature}`;
}
function isValidAdminToken(token) {
    if (typeof token !== 'string') return false;
    const [payload, signature, extra] = token.split('.');
    if (!payload || !signature || extra) return false;
    const expected = createHmac('sha256', getAdminPasscode()).update(payload).digest();
    let supplied;
    try { supplied = Buffer.from(signature, 'base64url'); } catch (_) { return false; }
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return false;
    try {
        const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        return claims.role === 'admin' && Number(claims.exp) > Math.floor(Date.now() / 1000);
    } catch (_) { return false; }
}
const getUserTokenSecret = () => process.env.AUTH_TOKEN_SECRET || getAdminPasscode();
function createUserToken(user) {
    const payload = Buffer.from(JSON.stringify({
        user_id: Number(user.user_id),
        email: String(user.email || '').toLowerCase(),
        role: String(user.role || 'user').toLowerCase(),
        exp: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60
    })).toString('base64url');
    const signature = createHmac('sha256', getUserTokenSecret()).update(payload).digest('base64url');
    return `${payload}.${signature}`;
}
function verifyUserToken(token) {
    if (typeof token !== 'string') return null;
    const [payload, signature, extra] = token.split('.');
    if (!payload || !signature || extra) return null;
    const expected = createHmac('sha256', getUserTokenSecret()).update(payload).digest();
    let supplied;
    try { supplied = Buffer.from(signature, 'base64url'); } catch (_) { return null; }
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
    try {
        const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (!Number.isSafeInteger(Number(claims.user_id)) || Number(claims.user_id) < 1
            || !claims.email || Number(claims.exp) <= Math.floor(Date.now() / 1000)) return null;
        return { ...claims, user_id: Number(claims.user_id) };
    } catch (_) { return null; }
}
function authenticateUser(req, res, next) {
    const bearer = /^Bearer\s+(.+)$/i.exec(req.get('authorization') || '');
    const user = verifyUserToken(bearer?.[1]);
    if (!user) return res.status(401).json({ error: 'Please sign in again to continue.' });
    req.authUser = user;
    req.user = user;
    return next();
}
function requireAdminAccess(req, res, next) {
    const bearer = /^Bearer\s+(.+)$/i.exec(req.get('authorization') || '');
    const token = req.get('x-admin-token') || (bearer && bearer[1]);
    if (!isValidAdminToken(token)) {
        return res.status(401).json({ success: false, message: 'Admin access required.' });
    }
    req.admin = { role: 'admin' };
    return next();
}

const adminLoginAttempts = new Map();
const MAX_ADMIN_ATTEMPTS = 5;
const ADMIN_LOCKOUT_MS = 15 * 60 * 1000;

function getClientIp(req) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return forwarded || req.socket?.remoteAddress || 'unknown';
}

async function logAdminAudit(req, actionType, targetLabel, details = '', status = 'success') {
    try {
        await pool.query(
            `INSERT INTO Admin_Audit_Logs (action_type, target_label, details, ip_address, status)
             VALUES (?, ?, ?, ?, ?)`,
            [
                String(actionType || 'ADMIN_ACTION').slice(0, 64),
                targetLabel ? String(targetLabel).slice(0, 255) : null,
                details ? String(details).slice(0, 2000) : null,
                getClientIp(req).slice(0, 64),
                String(status || 'success').slice(0, 32)
            ]
        );
    } catch (err) {
        console.error('Audit log insert skipped:', err.message);
    }
}

app.post('/api/admin/verify-passcode', async (req, res) => {
    const ip = getClientIp(req);
    const now = Date.now();
    const record = adminLoginAttempts.get(ip) || { count: 0, lockedUntil: 0 };

    if (record.lockedUntil > now) {
        const minsLeft = Math.ceil((record.lockedUntil - now) / 60000);
        return res.status(429).json({
            success: false,
            message: `Too many failed attempts. Admin login locked for ${minsLeft} minute(s).`
        });
    }

    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (password !== getAdminPasscode()) {
        record.count += 1;
        if (record.count >= MAX_ADMIN_ATTEMPTS) {
            record.lockedUntil = now + ADMIN_LOCKOUT_MS;
            record.count = 0;
            adminLoginAttempts.set(ip, record);
            await logAdminAudit(req, 'ADMIN_LOGIN_LOCKOUT', 'Admin Portal', '5 failed passcode attempts triggered 15-min lockout', 'blocked');
            return res.status(429).json({
                success: false,
                message: 'Too many failed attempts. Admin login locked for 15 minutes.'
            });
        }
        adminLoginAttempts.set(ip, record);
        const remaining = MAX_ADMIN_ATTEMPTS - record.count;
        await logAdminAudit(req, 'ADMIN_LOGIN_FAILED', 'Admin Portal', `Invalid passcode attempt (${remaining} tries left)`, 'warning');
        return res.status(401).json({
            success: false,
            message: `Incorrect admin password (${remaining} attempt${remaining === 1 ? '' : 's'} remaining)`
        });
    }

    adminLoginAttempts.delete(ip);
    await logAdminAudit(req, 'ADMIN_LOGIN_SUCCESS', 'Admin Portal', 'Admin dashboard unlocked', 'success');
    return res.status(200).json({ success: true, adminToken: createAdminToken() });
});

// All admin API routes require a verified passcode token (x-admin-token or Bearer).
app.use('/api/admin', requireAdminAccess);

app.get('/api/admin/audit-logs', async (req, res) => {
    try {
        const [logs] = await pool.query(
            `SELECT log_id, action_type, target_label, details, ip_address, status, created_at
             FROM Admin_Audit_Logs
             ORDER BY log_id DESC
             LIMIT 100`
        );
        res.status(200).json(logs);
    } catch (error) {
        console.error('Error loading audit logs:', error);
        res.status(500).json({ error: 'Failed to load audit logs' });
    }
});

app.get('/api/admin/system-status', async (req, res) => {
    const started = Date.now();
    try {
        await pool.query('SELECT 1');
        const dbLatencyMs = Date.now() - started;
        const countTables = ['Users', 'Deleted_Users', 'Events', 'Orders', 'Tickets', 'Admin_Audit_Logs'];
        const counts = {};
        for (const tbl of countTables) {
            try {
                const [[row]] = await pool.query(`SELECT COUNT(*) AS c FROM \`${tbl}\``);
                counts[tbl] = Number(row?.c || 0);
            } catch (_) {
                counts[tbl] = 0;
            }
        }
        res.status(200).json({
            status: 'healthy',
            database: { provider: 'TiDB Cloud', connected: true, latencyMs: dbLatencyMs },
            uptimeSeconds: Math.floor(process.uptime()),
            integrations: {
                payhero: Boolean(process.env.PAYHERO_AUTH_TOKEN && process.env.PAYHERO_CHANNEL_ID),
                cloudinary: Boolean(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY),
                smtp: Boolean(process.env.SMTP_HOST && process.env.SMTP_USER),
                customAdminPasscode: Boolean(process.env.ADMIN_PASSCODE)
            },
            counts,
            checkedAt: new Date().toISOString()
        });
    } catch (error) {
        res.status(500).json({ error: 'System diagnostics failed: ' + error.message });
    }
});

app.get('/api/admin/backup/export', async (req, res) => {
    const backupTables = [
        'Users',
        'Deleted_Users',
        'Events',
        'Ticket_Tiers',
        'Orders',
        'Tickets',
        'Purchased_Tickets',
        'Saved_Events',
        'Contact_Messages',
        'Platform_Feedback',
        'Admin_Audit_Logs'
    ];
    try {
        const snapshot = {
            platform: 'Twende Events',
            exportedAt: new Date().toISOString(),
            tables: {}
        };
        for (const table of backupTables) {
            try {
                const [rows] = await pool.query(`SELECT * FROM \`${table}\``);
                snapshot.tables[table] = rows.map((row) => {
                    if (table === 'Users' && 'password_hash' in row) {
                        const copy = { ...row };
                        delete copy.password_hash;
                        return copy;
                    }
                    return row;
                });
            } catch (_) {
                snapshot.tables[table] = [];
            }
        }
        await logAdminAudit(req, 'DATABASE_BACKUP_EXPORT', 'Full TiDB Snapshot', `Exported ${backupTables.length} tables`, 'success');
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="twende-events-backup-${stamp}.json"`);
        res.status(200).send(JSON.stringify(snapshot, null, 2));
    } catch (error) {
        console.error('Backup export error:', error);
        res.status(500).json({ error: 'Failed to export database backup' });
    }
});


app.post('/api/contact', async (req, res) => {
    const fullName = String(req.body?.full_name ?? req.body?.name ?? '').trim();
    const email = String(req.body?.email || '').trim();
    const topic = String(req.body?.topic || '').trim();
    const orderReference = String(req.body?.order_reference ?? req.body?.orderReference ?? '').trim();
    const message = String(req.body?.message || '').trim();
    if (!fullName || !email || !message) {
        return res.status(400).json({ error: 'Name, email, and message are required.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Enter a valid email address.' });
    }
    try {
        await pool.query(
            `INSERT INTO Contact_Messages (full_name, email, topic, order_reference, message)
             VALUES (?, ?, ?, ?, ?)`,
            [fullName.slice(0, 150), email.slice(0, 180), topic ? topic.slice(0, 120) : null,
                orderReference ? orderReference.slice(0, 120) : null, message]
        );
        return res.status(201).json({ success: true, message: 'Your note has been received. Our team will get back to you shortly.' });
    } catch (error) {
        console.error('Error saving contact inquiry:', error);
        return res.status(500).json({ error: 'Your message could not be sent right now. Please try again.' });
    }
});

app.get('/api/admin/messages', async (req, res) => {
    try {
        const [messages] = await pool.query(
            `SELECT message_id, full_name, email, topic, order_reference, message, status, created_at
             FROM Contact_Messages
             ORDER BY CASE WHEN status = 'unread' THEN 0 ELSE 1 END, created_at DESC, message_id DESC`
        );
        const [[countRow]] = await pool.query(
            `SELECT COUNT(*) AS unreadCount FROM Contact_Messages WHERE status = 'unread'`
        );
        return res.status(200).json({ messages, unreadCount: Number(countRow?.unreadCount || 0) });
    } catch (error) {
        console.error('Error loading admin contact messages:', error);
        return res.status(500).json({ error: 'Could not load support inquiries.' });
    }
});

app.patch('/api/admin/messages/:messageId/status', async (req, res) => {
    const messageId = Number(req.params.messageId);
    const status = String(req.body?.status || '').trim().toLowerCase();
    if (!Number.isSafeInteger(messageId) || messageId < 1) return res.status(400).json({ error: 'Invalid message ID.' });
    if (!['unread', 'resolved'].includes(status)) return res.status(400).json({ error: 'Status must be unread or resolved.' });
    try {
        const [result] = await pool.query(`UPDATE Contact_Messages SET status = ? WHERE message_id = ?`, [status, messageId]);
        if (!result.affectedRows) {
            const [rows] = await pool.query(`SELECT message_id FROM Contact_Messages WHERE message_id = ? LIMIT 1`, [messageId]);
            if (!rows.length) return res.status(404).json({ error: 'Inquiry not found.' });
        }
        return res.status(200).json({ success: true });
    } catch (error) {
        console.error(`Error updating contact inquiry ${messageId}:`, error);
        return res.status(500).json({ error: 'Could not update inquiry status.' });
    }
});

app.delete('/api/admin/messages/:messageId', async (req, res) => {
    const messageId = Number(req.params.messageId);
    if (!Number.isSafeInteger(messageId) || messageId < 1) return res.status(400).json({ error: 'Invalid message ID.' });
    try {
        const [result] = await pool.query(`DELETE FROM Contact_Messages WHERE message_id = ?`, [messageId]);
        if (!result.affectedRows) return res.status(404).json({ error: 'Inquiry not found.' });
        return res.status(200).json({ success: true });
    } catch (error) {
        console.error(`Error deleting contact inquiry ${messageId}:`, error);
        return res.status(500).json({ error: 'Could not delete inquiry.' });
    }
});

app.post('/api/feedback', async (req, res) => {
    const rating = Number(req.body?.rating);
    const comment = typeof req.body?.comment === 'string' ? req.body.comment.trim().slice(0, 1000) : '';
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
        return res.status(400).json({ error: 'Please select a star rating from 1 to 5.' });
    }

    let userId = null;
    let reviewerName = typeof req.body?.name === 'string' && req.body.name.trim()
        ? req.body.name.trim().slice(0, 150)
        : 'Guest Visitor';
    let reviewerEmail = typeof req.body?.email === 'string' && req.body.email.trim()
        ? req.body.email.trim().slice(0, 190)
        : null;

    try {
        const authHeader = String(req.headers.authorization || '');
        if (authHeader.startsWith('Bearer ') && typeof verifyUserToken === 'function') {
            const payload = verifyUserToken(authHeader.slice(7).trim());
            if (payload?.userId) {
                const [users] = await pool.query(
                    'SELECT user_id, full_name, email FROM Users WHERE user_id = ? LIMIT 1',
                    [payload.userId]
                );
                if (users.length) {
                    userId = users[0].user_id;
                    reviewerName = users[0].full_name || reviewerName;
                    reviewerEmail = users[0].email || reviewerEmail;
                }
            }
        }
    } catch (_) {}

    try {
        await pool.query(
            `INSERT INTO Platform_Feedback (user_id, reviewer_name, reviewer_email, rating, comment)
             VALUES (?, ?, ?, ?, ?)`,
            [userId, reviewerName, reviewerEmail, rating, comment || null]
        );
        return res.status(201).json({ success: true, message: 'Thank you for rating Twende Events!' });
    } catch (error) {
        console.error('Error saving platform feedback:', error);
        return res.status(500).json({ error: 'Could not save your feedback right now. Please try again.' });
    }
});

app.get('/api/admin/feedback', async (req, res) => {
    try {
        const [feedback] = await pool.query(
            `SELECT feedback_id, user_id, reviewer_name, reviewer_email, rating, comment, created_at
             FROM Platform_Feedback
             ORDER BY created_at DESC, feedback_id DESC`
        );
        const [[summary]] = await pool.query(
            `SELECT COUNT(*) AS totalCount,
                    ROUND(AVG(rating), 1) AS averageRating,
                    SUM(CASE WHEN rating <= 3 THEN 1 ELSE 0 END) AS needsAttentionCount
             FROM Platform_Feedback`
        );
        return res.status(200).json({
            success: true,
            stats: {
                totalCount: Number(summary?.totalCount || 0),
                averageRating: Number(summary?.averageRating || 0),
                needsAttentionCount: Number(summary?.needsAttentionCount || 0)
            },
            feedback
        });
    } catch (error) {
        console.error('Error loading platform feedback:', error);
        return res.status(500).json({ error: 'Could not load user feedback.' });
    }
});

app.delete('/api/admin/feedback/:feedbackId', async (req, res) => {
    const feedbackId = Number(req.params.feedbackId);
    if (!Number.isSafeInteger(feedbackId) || feedbackId < 1) {
        return res.status(400).json({ error: 'Invalid feedback ID.' });
    }
    try {
        const [result] = await pool.query('DELETE FROM Platform_Feedback WHERE feedback_id = ?', [feedbackId]);
        if (!result.affectedRows) return res.status(404).json({ error: 'Feedback entry not found.' });
        return res.status(200).json({ success: true });
    } catch (error) {
        console.error(`Error deleting platform feedback ${feedbackId}:`, error);
        return res.status(500).json({ error: 'Could not delete feedback.' });
    }
});

// Protected reporting data for the passcode-unlocked admin dashboard.
app.get('/api/admin/analytics', async (req, res) => {
    const rawEventId = String(req.query.event_id || '').trim();
    const eventId = rawEventId ? Number(rawEventId) : null;
    if (rawEventId && (!Number.isSafeInteger(eventId) || eventId < 1)) {
        return res.status(400).json({ error: 'event_id must be a positive integer.' });
    }

    try {
        const [[revenueSummary]] = await pool.query(
            `SELECT COALESCE(SUM(o.total_amount), 0) AS totalRevenueKes,
                    COUNT(DISTINCT o.order_id) AS paidOrdersCount
             FROM Orders o
             LEFT JOIN Events e ON e.event_id = o.event_id
             WHERE LOWER(o.payment_status) IN ('paid', 'completed')
               AND (? IS NULL OR e.event_id = ?)` ,
            [eventId, eventId]
        );
        const [[ticketSummary]] = await pool.query(
            `SELECT COUNT(pt.ticket_id) AS totalTicketsIssued,
                    COALESCE(SUM(CASE WHEN LOWER(COALESCE(pt.status, '')) = 'used' THEN 1 ELSE 0 END), 0) AS ticketsUsedCount,
                    COALESCE(SUM(CASE WHEN LOWER(COALESCE(pt.status, '')) = 'valid' THEN 1 ELSE 0 END), 0) AS ticketsValidCount
             FROM Purchased_Tickets pt
             LEFT JOIN Orders o ON o.order_id = pt.order_id
             LEFT JOIN Events e ON e.event_id = COALESCE(pt.event_id, o.event_id)
             WHERE (? IS NULL OR e.event_id = ?)` ,
            [eventId, eventId]
        );
        const [events] = await pool.query(
            `SELECT event_id, title, start_time AS event_date, venue
             FROM Events
             ORDER BY start_time DESC, event_id DESC`
        );
        const [tierBreakdown] = await pool.query(
            `SELECT e.event_id, e.title AS event_title, tt.tier_id, tt.tier_name, tt.price,
                    COUNT(pt.ticket_id) AS tickets_sold,
                    CASE WHEN tt.capacity IS NULL THEN NULL
                         ELSE GREATEST(tt.capacity - COALESCE(tt.quantity_sold, 0), 0)
                    END AS remaining_quantity,
                    COALESCE(COUNT(pt.ticket_id) * tt.price, 0) AS revenue_kes
             FROM Ticket_Tiers tt
             LEFT JOIN Events e ON e.event_id = tt.event_id
             LEFT JOIN Purchased_Tickets pt
               ON pt.tier_id = tt.tier_id AND COALESCE(pt.event_id, tt.event_id) = tt.event_id
             WHERE (? IS NULL OR e.event_id = ?)
             GROUP BY e.event_id, e.title, tt.tier_id, tt.tier_name, tt.price, tt.capacity, tt.quantity_sold
             ORDER BY e.start_time DESC, e.event_id DESC, tt.tier_id ASC` ,
            [eventId, eventId]
        );
        const [attendees] = await pool.query(
            `SELECT pt.ticket_id, pt.ticket_code, pt.status, pt.purchase_date,
                    COALESCE(NULLIF(u.full_name, ''), NULLIF(o.attendee_name, ''), 'Guest Attendee') AS attendee_name,
                    COALESCE(NULLIF(o.phone_number, ''), NULLIF(o.checkout_phone, ''), NULLIF(u.phone_number, ''), 'N/A') AS phone_number,
                    COALESCE(NULLIF(u.email, ''), NULLIF(o.attendee_email, ''), 'N/A') AS email,
                    COALESCE(pt.event_id, o.event_id, e.event_id) AS event_id,
                     COALESCE(e.title, o.event_title_snapshot, pt.event_title_snapshot, 'Archived Event') AS event_title,
                     COALESCE(NULLIF(tt.tier_name, ''), NULLIF(o.tier_name_snapshot, ''), 'General') AS tier_name,
                    COALESCE(o.total_amount, 0) AS amount_paid,
                    COALESCE(NULLIF(o.mpesa_receipt_number, ''), 'N/A') AS mpesa_receipt
             FROM Purchased_Tickets pt
             LEFT JOIN Tickets t ON t.ticket_code = pt.ticket_code
             LEFT JOIN Orders o ON o.order_id = COALESCE(t.order_id, pt.order_id)
             LEFT JOIN Users u ON u.user_id = COALESCE(pt.user_id, o.user_id)
             LEFT JOIN Events e ON e.event_id = COALESCE(pt.event_id, o.event_id)
             LEFT JOIN Ticket_Tiers tt ON tt.tier_id = COALESCE(pt.tier_id, t.tier_id, o.tier_id)
             WHERE (? IS NULL OR COALESCE(pt.event_id, o.event_id, e.event_id) = ?)
             ORDER BY pt.purchase_date DESC, pt.ticket_id DESC` ,
            [eventId, eventId]
        );

        return res.status(200).json({
            summary: {
                totalRevenueKes: Number(revenueSummary?.totalRevenueKes || 0),
                paidOrdersCount: Number(revenueSummary?.paidOrdersCount || 0),
                totalTicketsIssued: Number(ticketSummary?.totalTicketsIssued || 0),
                ticketsUsedCount: Number(ticketSummary?.ticketsUsedCount || 0),
                ticketsValidCount: Number(ticketSummary?.ticketsValidCount || 0)
            },
            events,
            tierBreakdown,
            attendees
        });
    } catch (error) {
        console.error('Error loading admin revenue analytics:', error);
        return res.status(500).json({ error: 'Failed to load revenue analytics.' });
    }
});

// Latest orders for the admin reconciliation workspace.
app.get('/api/admin/orders', async (req, res) => {
    const requestedStatus = String(req.query.status || '').trim().toLowerCase();
    const allowedStatuses = new Set(['pending', 'paid', 'failed']);
    if (requestedStatus && !allowedStatuses.has(requestedStatus)) {
        return res.status(400).json({ error: 'status must be pending, paid, or failed.' });
    }
    try {
        const [orders] = await pool.query(
            `SELECT o.order_id, o.event_id,
                    COALESCE(e.title, o.event_title_snapshot, 'Archived Event') AS event_title,
                    COALESCE(NULLIF(tt.tier_name, ''), NULLIF(o.tier_name_snapshot, ''), 'General') AS tier_name,
                    o.quantity, o.total_amount,
                    COALESCE(NULLIF(o.phone_number, ''), NULLIF(o.checkout_phone, ''), u.phone_number, 'N/A') AS phone_number,
                    COALESCE(NULLIF(o.attendee_name, ''), NULLIF(u.full_name, ''), 'Guest Attendee') AS attendee_name,
                    o.external_reference, o.payhero_reference, o.mpesa_receipt_number,
                    o.payment_status, COALESCE(o.failure_reason, o.payment_failure_reason) AS failure_reason, o.created_at
             FROM Orders o
             LEFT JOIN Events e ON e.event_id = o.event_id
             LEFT JOIN Ticket_Tiers tt ON tt.tier_id = o.tier_id
             LEFT JOIN Users u ON u.user_id = o.user_id
             WHERE (? = '' OR LOWER(o.payment_status) = ? OR (? = 'paid' AND LOWER(o.payment_status) = 'completed'))
             ORDER BY o.created_at DESC, o.order_id DESC
             LIMIT 100`,
            [requestedStatus, requestedStatus, requestedStatus]
        );
        return res.status(200).json(orders);
    } catch (error) {
        console.error('Error loading admin orders:', error);
        return res.status(500).json({ error: 'Failed to load M-Pesa orders.' });
    }
});

app.post('/api/admin/orders/reconcile-all', async (req, res) => {
    try {
        const [orders] = await pool.query(
            `SELECT order_id, payhero_reference, external_reference, mpesa_receipt_number
             FROM Orders
             WHERE LOWER(payment_status) = 'pending'
               AND created_at >= DATE_SUB(NOW(), INTERVAL 72 HOUR)
             ORDER BY created_at ASC, order_id ASC`
        );
        const details = [];
        let reconciled = 0;
        for (const order of orders) {
            const reference = order.payhero_reference || order.external_reference;
            if (!reference) {
                details.push({ order_id: order.order_id, status: 'skipped', message: 'No PayHero reference.' });
                continue;
            }
            try {
                const data = await fetchPayHeroTransactionStatus(reference);
                const status = readPayHeroStatus(data);
                if (status.paid) {
                    const result = await fulfillPaidOrder(order.order_id, status.receipt || order.mpesa_receipt_number);
                    if (result.status === 'paid') reconciled += 1;
                    details.push({ order_id: order.order_id, status: result.status, mpesaReceipt: result.mpesaReceipt || status.receipt || null });
                } else {
                    details.push({ order_id: order.order_id, status: status.statuses[0] || 'pending' });
                }
            } catch (error) {
                console.error(`[admin reconcile all] Order ${order.order_id} failed:`, error);
                details.push({ order_id: order.order_id, status: 'error', message: error.message });
            }
        }
        return res.status(200).json({ checked: orders.length, reconciled, details });
    } catch (error) {
        console.error('Error reconciling pending admin orders:', error);
        return res.status(500).json({ error: 'Could not reconcile pending orders.' });
    }
});

app.post('/api/admin/orders/:orderId/reconcile', async (req, res) => {
    const orderId = Number(req.params.orderId);
    if (!Number.isSafeInteger(orderId) || orderId < 1) return res.status(400).json({ error: 'Invalid order ID.' });
    try {
        const [orders] = await pool.query(
            `SELECT order_id, payment_status, payhero_reference, external_reference, mpesa_receipt_number
             FROM Orders WHERE order_id = ? LIMIT 1`,
            [orderId]
        );
        if (!orders.length) return res.status(404).json({ error: 'Order not found.' });
        const order = orders[0];
        const currentStatus = String(order.payment_status || 'pending').toLowerCase();
        if (currentStatus === 'paid' || currentStatus === 'completed') {
            return res.status(200).json({ status: 'paid', mpesaReceipt: order.mpesa_receipt_number || null });
        }
        const reference = order.payhero_reference || order.external_reference;
        if (!reference) return res.status(400).json({ error: 'This order has no PayHero reference to check.' });
        const data = await fetchPayHeroTransactionStatus(reference);
        const status = readPayHeroStatus(data);
        if (status.paid) {
            const result = await fulfillPaidOrder(order.order_id, status.receipt || order.mpesa_receipt_number);
            return res.status(200).json({ status: result.status, mpesaReceipt: result.mpesaReceipt || status.receipt || null });
        }
        return res.status(200).json({ status: currentStatus, payheroStatus: status.statuses[0] || 'pending' });
    } catch (error) {
        console.error(`Error reconciling admin order ${orderId}:`, error);
        return res.status(502).json({ error: 'PayHero could not verify this order right now.' });
    }
});

app.post('/api/admin/orders/:orderId/manual-fulfill', async (req, res) => {
    const orderId = Number(req.params.orderId);
    const mpesaReceipt = String(req.body?.mpesaReceipt || '').trim().toUpperCase();
    if (!Number.isSafeInteger(orderId) || orderId < 1) return res.status(400).json({ error: 'Invalid order ID.' });
    if (!mpesaReceipt) return res.status(400).json({ error: 'Enter the M-Pesa SMS receipt code.' });
    try {
        const [orders] = await pool.query(`SELECT order_id FROM Orders WHERE order_id = ? LIMIT 1`, [orderId]);
        if (!orders.length) return res.status(404).json({ error: 'Order not found.' });
        const result = await fulfillPaidOrder(orderId, mpesaReceipt);
        if (!result.found) return res.status(404).json({ error: 'Order not found.' });
        return res.status(200).json({ success: true, status: result.status, mpesaReceipt: result.mpesaReceipt || mpesaReceipt, tickets: result.tickets });
    } catch (error) {
        console.error(`Error manually fulfilling admin order ${orderId}:`, error);
        return res.status(500).json({ error: 'Could not issue tickets for this receipt.' });
    }
});

function payHeroAuthorization() {
    const username = process.env.PAYHERO_API_USERNAME;
    const password = process.env.PAYHERO_API_PASSWORD;
    if (username && password) return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
    if (process.env.PAYHERO_AUTH_TOKEN) return process.env.PAYHERO_AUTH_TOKEN;
    throw new Error('PayHero API credentials are not configured');
}

async function payHeroRequest(url, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
        const response = await fetch(url, {
            ...options,
            signal: controller.signal,
            headers: {
                Authorization: payHeroAuthorization(),
                Accept: 'application/json',
                ...(options.body ? { 'Content-Type': 'application/json' } : {}),
                ...options.headers
            }
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || (options.method !== 'GET' && payload.success === false)) {
            const error = new Error(payload.message || payload.error || payload.ResultDesc || `PayHero request failed (${response.status})`);
            error.status = response.status;
            error.payHeroResponse = payload;
            throw error;
        }
        return payload;
    } finally {
        clearTimeout(timeout);
    }
}

async function fetchPayHeroTransactionStatus(reference) {
    const query = new URLSearchParams({ reference: String(reference) });
    return payHeroRequest(`https://backend.payhero.co.ke/api/v2/transaction-status?${query}`, { method: 'GET' });
}

function readPayHeroStatus(data) {
    const nested = data?.response && typeof data.response === 'object' ? data.response : {};
    const statuses = [data?.status, data?.Status, nested.status, nested.Status]
        .filter((value) => value != null && String(value).trim())
        .map((value) => String(value).trim().toUpperCase());
    const resultCodes = [data?.ResultCode, data?.resultCode, data?.result_code, nested.ResultCode, nested.resultCode, nested.result_code];
    const paid = statuses.some((status) => status === 'SUCCESS' || status === 'COMPLETED')
        || resultCodes.some((code) => code != null && String(code).trim() !== '' && Number(code) === 0);
    const failed = statuses.some((status) => ['FAILED', 'CANCELLED', 'CANCELED', 'EXPIRED', 'REJECTED'].includes(status));
    const receipt = data?.provider_reference || data?.third_party_reference || data?.MpesaReceiptNumber || data?.mpesa_receipt_number
        || nested.provider_reference || nested.third_party_reference || nested.MpesaReceiptNumber || nested.mpesa_receipt_number || null;
    const failureReason = data?.ResultDesc || data?.result_desc || nested.ResultDesc || nested.result_desc || null;
    return { paid, failed, statuses, receipt, failureReason };
}

function lastNinePhoneDigits(value) {
    const digits = String(value || '').replace(/\D/g, '');
    return digits.length >= 9 ? digits.slice(-9) : '';
}

async function reconcilePendingOrdersForUser(user) {
    const userId = Number(user?.user_id ?? user?.id);
    if (!Number.isSafeInteger(userId) || userId < 1) return { checked: 0, reconciled: 0 };

    const [users] = await pool.query(
        `SELECT user_id, phone_number, email FROM Users WHERE user_id = ? LIMIT 1`,
        [userId]
    );
    const account = users[0];
    if (!account) return { checked: 0, reconciled: 0 };
    const lastNine = lastNinePhoneDigits(account.phone_number || user.phone_number);
    const phonePattern = lastNine ? `%${lastNine}` : '__NO_PHONE_MATCH__';
    const [orders] = await pool.query(
        `SELECT o.order_id, o.user_id, o.external_reference, o.payhero_reference,
                o.payhero_checkout_request_id, o.payment_status, o.mpesa_receipt_number
         FROM Orders o
         WHERE (
             (o.payment_status = 'pending' AND o.created_at >= DATE_SUB(NOW(), INTERVAL 48 HOUR))
             OR (o.payment_status = 'paid' AND NOT EXISTS (
                SELECT 1 FROM Purchased_Tickets p
                WHERE p.order_id = o.order_id
                   OR EXISTS (SELECT 1 FROM Tickets t WHERE t.order_id = o.order_id AND t.ticket_code = p.ticket_code)
             ))
           )
           AND (o.user_id = ? OR (o.user_id IS NULL AND (
                RIGHT(REPLACE(COALESCE(NULLIF(o.phone_number, ''), o.checkout_phone), '+', ''), 9) = ?
                OR o.phone_number LIKE ? OR o.checkout_phone LIKE ?
           )))
         ORDER BY o.created_at ASC`,
        [userId, lastNine || '__NO_PHONE_MATCH__', phonePattern, phonePattern]
    );

    let reconciled = 0;
    for (const order of orders) {
        try {
            let receipt = order.mpesa_receipt_number || null;
            if (String(order.payment_status).toLowerCase() !== 'paid') {
                const reference = order.payhero_reference || order.payhero_checkout_request_id || order.external_reference;
                if (!reference) continue;
                const data = await fetchPayHeroTransactionStatus(reference);
                console.log('[PayHero Status Check]', JSON.stringify(data));
                const status = readPayHeroStatus(data);
                if (!status.paid) continue;
                receipt = status.receipt || receipt;
            }
            if (order.user_id == null) {
                await pool.query(
                    `UPDATE Orders SET user_id = ? WHERE order_id = ? AND user_id IS NULL`,
                    [userId, order.order_id]
                );
            }
            const result = await fulfillPaidOrder(order.order_id, receipt);
            if (result.status === 'paid') reconciled += 1;
        } catch (error) {
            console.error(`[reconcile] User ${userId}, order ${order.order_id} could not be reconciled:`, error);
        }
    }
    return { checked: orders.length, reconciled };
}

function normalizeKenyanPhone(phone) {
    const input = String(phone || '').trim();
    const digits = input.replace(/\D/g, '');
    let normalized;
    if (/^0[17]\d{8}$/.test(digits)) normalized = `254${digits.slice(1)}`;
    else if (/^[17]\d{8}$/.test(digits)) normalized = `254${digits}`;
    else if (/^254[17]\d{8}$/.test(digits)) normalized = digits;

    if (normalized && /^254[17]\d{8}$/.test(normalized)) return normalized;
    throw new Error('Enter a valid Kenyan mobile number, such as 0712345678, 0112345678, or +254712345678.');
}

async function getOrderTicketCodes(connection, orderId) {
    const [tickets] = await connection.query(
        `SELECT p.ticket_code
         FROM Purchased_Tickets p
         LEFT JOIN Tickets t ON p.ticket_code = t.ticket_code
         WHERE p.order_id = ? OR t.order_id = ?
         ORDER BY COALESCE(t.ticket_id, p.ticket_id) ASC`,
        [orderId, orderId]
    );
    return tickets.map((ticket) => ticket.ticket_code);
}

async function insertPurchasedTicket(connection, order, ticketCode, ticketColumns) {
    const valuesByColumn = {
        order_id: order.order_id,
        user_id: order.user_id,
        event_id: order.event_id,
        tier_id: order.tier_id,
        event_title_snapshot: order.event_title_snapshot || null,
        ticket_code: ticketCode,
        qr_code_data: ticketCode,
        attendee_name: order.attendee_name || 'Guest',
        status: 'valid',
        purchase_date: new Date(),
        created_at: new Date(),
        updated_at: new Date()
    };
    const availableColumns = ticketColumns.filter((column) => Object.hasOwn(valuesByColumn, column.COLUMN_NAME));
    const requiredWithoutValue = ticketColumns.filter((column) =>
        column.IS_NULLABLE === 'NO'
        && column.COLUMN_DEFAULT == null
        && !String(column.EXTRA || '').toLowerCase().includes('auto_increment')
        && !String(column.EXTRA || '').toLowerCase().includes('generated')
        && !Object.hasOwn(valuesByColumn, column.COLUMN_NAME)
    );
    if (requiredWithoutValue.length) {
        throw new Error(`Purchased_Tickets has required columns without fulfillment values: ${requiredWithoutValue.map((column) => column.COLUMN_NAME).join(', ')}`);
    }
    if (!availableColumns.some((column) => column.COLUMN_NAME === 'ticket_code')) {
        throw new Error('Purchased_Tickets.ticket_code is missing; cannot create a gate-scannable ticket.');
    }

    const names = availableColumns.map((column) => column.COLUMN_NAME);
    const placeholders = names.map(() => '?').join(', ');
    const quotedNames = names.map((name) => `\`${name.replace(/`/g, '``')}\``).join(', ');
    const parameters = availableColumns.map((column) => {
        const value = valuesByColumn[column.COLUMN_NAME];
        return String(column.DATA_TYPE || '').toLowerCase() === 'json' && column.COLUMN_NAME === 'qr_code_data'
            ? JSON.stringify({ ticket_code: ticketCode })
            : value;
    });
    await connection.query(`INSERT INTO Purchased_Tickets (${quotedNames}) VALUES (${placeholders})`, parameters);
}

// A locked order row makes callbacks and status polling share one idempotent issuer.
async function fulfillPaidOrder(orderId, mpesaReceipt = null) {
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();
        const [orders] = await connection.query(
            `SELECT order_id, user_id, event_id, total_amount, tier_id, quantity, payment_status,
                    attendee_name, event_title_snapshot, tier_name_snapshot,
                    mpesa_receipt_number
             FROM Orders WHERE order_id = ? LIMIT 1 FOR UPDATE`,
            [orderId]
        );
        if (!orders.length) {
            await connection.rollback();
            return { found: false, status: 'not_found', tickets: [] };
        }

        const order = orders[0];
        const alreadyPaid = String(order.payment_status).toLowerCase() === 'paid';
        const existingTicketCodes = alreadyPaid ? await getOrderTicketCodes(connection, order.order_id) : [];
        const [[purchasedCountRow]] = await connection.query(
            `SELECT COUNT(*) AS ticket_count FROM Purchased_Tickets WHERE order_id = ?`,
            [order.order_id]
        );
        const purchasedTicketCount = Number(purchasedCountRow?.ticket_count || 0);
        const ticketQuantity = Number(order.quantity || 1);
        if (!Number.isSafeInteger(ticketQuantity) || ticketQuantity < 1) {
            throw new Error(`Order ${order.order_id} has an invalid ticket quantity`);
        }
        if (alreadyPaid && Math.max(purchasedTicketCount, existingTicketCodes.length) >= ticketQuantity) {
            await connection.commit();
            return { found: true, status: 'paid', mpesaReceipt: order.mpesa_receipt_number || mpesaReceipt || null, tickets: existingTicketCodes };
        }

        const [tierRows] = await connection.query(
            `SELECT tier_id, event_id FROM Ticket_Tiers WHERE tier_id = ? LIMIT 1 FOR UPDATE`,
            [order.tier_id]
        );
        if (!tierRows.length) throw new Error('The ticket tier for this paid order no longer exists');
        order.event_id = order.event_id || tierRows[0].event_id;
        if (!alreadyPaid) {
            await connection.query(
                `UPDATE Ticket_Tiers SET quantity_sold = COALESCE(quantity_sold, 0) + ? WHERE tier_id = ?`,
                [ticketQuantity, order.tier_id]
            );
        }
        await connection.query(
            `UPDATE Orders
             SET payment_status = 'paid', mpesa_receipt_number = COALESCE(?, mpesa_receipt_number),
                 payment_failure_reason = NULL, failure_reason = NULL
             WHERE order_id = ?`,
            [mpesaReceipt, order.order_id]
        );

        const [ticketColumns] = await connection.query(
            `SELECT COLUMN_NAME, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, DATA_TYPE
             FROM INFORMATION_SCHEMA.COLUMNS
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'Purchased_Tickets'`,
            [process.env.DB_NAME || 'defaultdb']
        );
        const ticketCodes = [...existingTicketCodes];
        const existingTicketCount = Math.max(purchasedTicketCount, existingTicketCodes.length);
        const missingTicketCount = Math.max(0, ticketQuantity - existingTicketCount);
        for (let index = 0; index < missingTicketCount; index += 1) {
            const ticketCode = randomUUID();
            ticketCodes.push(ticketCode);
            await insertPurchasedTicket(connection, order, ticketCode, ticketColumns);
            await connection.query(
                `INSERT INTO Tickets (order_id, tier_id, user_id, ticket_code, is_scanned, created_at) VALUES (?, ?, ?, ?, 0, NOW())`,
                [order.order_id, order.tier_id, order.user_id, ticketCode]
            );
        }
        await connection.commit();
        sendOrderTicketEmail(order.order_id).catch((error) => console.error('[Ticket Email Error]', error));
        return { found: true, status: 'paid', mpesaReceipt: mpesaReceipt || order.mpesa_receipt_number || null, tickets: ticketCodes };
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

// Resend an order receipt and its QR tickets to the buyer. Access is allowed
// to an admin session or the authenticated account that owns the order.
app.post('/api/orders/:orderId/resend-email', async (req, res) => {
    const bearer = /^Bearer\s+(.+)$/i.exec(req.get('authorization') || '');
    const adminToken = req.get('x-admin-token') || (bearer && bearer[1]);
    const isAdmin = isValidAdminToken(adminToken);
    const user = isAdmin ? null : verifyUserToken(bearer?.[1]);
    if (!isAdmin && !user) {
        return res.status(401).json({ success: false, error: 'Sign in as the order owner or an admin to resend this email.' });
    }

    const orderId = Number(req.params.orderId);
    if (!Number.isSafeInteger(orderId) || orderId < 1) {
        return res.status(400).json({ success: false, error: 'A valid order ID is required.' });
    }
    try {
        const [orders] = await pool.query(
            `SELECT order_id, user_id, payment_status FROM Orders WHERE order_id = ? LIMIT 1`,
            [orderId]
        );
        const order = orders[0];
        if (!order) return res.status(404).json({ success: false, error: 'Order not found.' });
        if (!isAdmin && Number(order.user_id) !== Number(user.user_id)) {
            return res.status(403).json({ success: false, error: 'You can only resend receipts for your own orders.' });
        }
        if (!['paid', 'completed'].includes(String(order.payment_status || '').toLowerCase())) {
            return res.status(400).json({ success: false, error: 'Only paid orders have tickets and receipts to resend.' });
        }

        const result = await sendOrderTicketEmail(orderId);
        if (!result.sent) {
            return res.status(500).json({ success: false, error: result.reason || 'Ticket email could not be sent.' });
        }
        return res.status(200).json({ success: true, message: `Tickets and receipt sent to ${result.recipient}` });
    } catch (error) {
        console.error('[Resend Ticket Email Error]', error);
        return res.status(500).json({ success: false, error: error.message || 'Ticket email could not be sent.' });
    }
});

async function markOrderFailed(orderIdentifier, reason) {
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();
        const [orders] = await connection.query(
            `SELECT order_id, payment_status FROM Orders
             WHERE external_reference = ? OR order_id = ? LIMIT 1 FOR UPDATE`,
            [String(orderIdentifier), /^\d+$/.test(String(orderIdentifier)) ? Number(orderIdentifier) : null]
        );
        if (!orders.length) {
            await connection.rollback();
            return { found: false, status: 'not_found' };
        }
        if (String(orders[0].payment_status).toLowerCase() === 'paid') {
            await connection.commit();
            return { found: true, status: 'paid' };
        }
        await connection.query(
            `UPDATE Orders SET payment_status = 'failed', payment_failure_reason = ?, failure_reason = ? WHERE order_id = ?`,
            [reason, reason, orders[0].order_id]
        );
        await connection.commit();
        return { found: true, status: 'failed' };
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

app.post('/api/payments/stk-push', authenticateUser, async (req, res) => {
    const {
        user_id: rawUserId, event_id: rawEventId, tier_id: rawTierId, quantity: rawQuantity,
        attendee_name: rawAttendeeName, attendee_email: rawAttendeeEmail, email: rawEmail, phone_number: rawPhone
    } = req.body || {};
    const userId = req.authUser.user_id;
    if (rawUserId != null && Number(rawUserId) !== userId) {
        return res.status(403).json({ error: 'The signed-in account does not match this checkout.' });
    }
    const eventId = Number(rawEventId);
    const tierId = Number(rawTierId);
    const quantity = Number(rawQuantity);
    const attendeeName = String(rawAttendeeName || '').trim();
    const attendeeEmail = String(req.authUser.email || rawAttendeeEmail || rawEmail || '').trim().toLowerCase();

    if (![userId, eventId, tierId].every((value) => Number.isSafeInteger(value) && value > 0)
        || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10
        || !attendeeName || attendeeName.length > 255
        || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(attendeeEmail)) {
        return res.status(400).json({ error: 'Provide a valid user, event, tier, quantity (1–10), attendee name, and email.' });
    }
    let phoneNumber;
    try {
        phoneNumber = normalizeKenyanPhone(rawPhone);
    } catch (error) {
        return res.status(400).json({ error: error.message });
    }

    const channelId = Number(process.env.PAYHERO_CHANNEL_ID);
    if (!Number.isSafeInteger(channelId) || channelId <= 0 || !process.env.PAYHERO_CALLBACK_URL) {
        return res.status(503).json({ error: 'PayHero channel and callback configuration are incomplete.' });
    }

    const connection = await pool.getConnection();
    let order;
    try {
        await connection.beginTransaction();
        const [users] = await connection.query(`SELECT user_id FROM Users WHERE user_id = ? LIMIT 1`, [userId]);
        if (!users.length) {
            await connection.rollback();
            return res.status(404).json({ error: 'Account not found. Please sign in again.' });
        }
        const [tiers] = await connection.query(
            `SELECT tt.tier_id, tt.event_id, tt.tier_name, tt.price, tt.capacity, tt.quantity_sold, e.title AS event_title
             FROM Ticket_Tiers tt
             JOIN Events e ON e.event_id = tt.event_id
             WHERE tt.tier_id = ? AND tt.event_id = ? AND e.approval_status = 'approved'
             LIMIT 1 FOR UPDATE`,
            [tierId, eventId]
        );
        if (!tiers.length) {
            await connection.rollback();
            return res.status(404).json({ error: 'That ticket tier is not available for this event.' });
        }
        const tier = tiers[0];
        const unitPrice = Number(tier.price);
        const totalAmount = unitPrice * quantity;
        if (!Number.isSafeInteger(unitPrice) || unitPrice <= 0 || !Number.isSafeInteger(totalAmount) || totalAmount <= 0) {
            await connection.rollback();
            return res.status(400).json({ error: 'This ticket tier does not have a valid M-Pesa price.' });
        }

        if (tier.capacity != null) {
            const [pendingRows] = await connection.query(
                `SELECT quantity FROM Orders
                 WHERE tier_id = ? AND payment_status = 'pending'
                   AND created_at >= DATE_SUB(NOW(), INTERVAL 30 MINUTE)`,
                [tierId]
            );
            const reserved = pendingRows.reduce((sum, row) => sum + Number(row.quantity || 0), 0);
            const available = Number(tier.capacity) - Number(tier.quantity_sold || 0) - reserved;
            if (available < quantity) {
                await connection.rollback();
                return res.status(409).json({ error: 'There are not enough tickets left in this tier.' });
            }
        }

        const externalReference = `TWENDE-${Date.now()}-${randomUUID().toUpperCase()}`;
        const [insertResult] = await connection.query(
            `INSERT INTO Orders
                (user_id, event_id, total_amount, checkout_phone, phone_number, payment_status, external_reference,
                 tier_id, quantity, attendee_name, attendee_email, event_title_snapshot, tier_name_snapshot, created_at)
             VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, NOW())`,
            [userId, eventId, totalAmount, phoneNumber, phoneNumber, externalReference, tierId, quantity, attendeeName, attendeeEmail, tiers[0].event_title, tiers[0].tier_name]
        );
        order = { orderId: insertResult.insertId, externalReference, totalAmount, eventId, tierId, quantity, attendeeName, eventTitle: tiers[0].event_title, tierName: tiers[0].tier_name };
        await connection.commit();
    } catch (error) {
        await connection.rollback();
        console.error('Could not create pending M-Pesa order:', error);
        return res.status(500).json({ error: 'Could not create your payment order.' });
    } finally {
        connection.release();
    }

    try {
        const payHeroResponse = await payHeroRequest('https://backend.payhero.co.ke/api/v2/payments', {
            method: 'POST',
            body: JSON.stringify({
                amount: order.totalAmount,
                phone_number: phoneNumber,
                channel_id: channelId,
                provider: 'm-pesa',
                external_reference: order.externalReference,
                customer_name: order.attendeeName,
                callback_url: process.env.PAYHERO_CALLBACK_URL
            })
        });
        const payheroReference = payHeroResponse.reference || null;
        const checkoutRequestId = payHeroResponse.CheckoutRequestID || null;
        await pool.query(
            `UPDATE Orders SET payhero_reference = ?, payhero_checkout_request_id = ? WHERE order_id = ?`,
            [payheroReference, checkoutRequestId, order.orderId]
        );
        return res.status(200).json({
            success: true,
            orderId: order.orderId,
            externalReference: order.externalReference,
            payheroReference: payheroReference || checkoutRequestId
        });
    } catch (error) {
        console.error('PayHero STK push request failed:', error.message);
        if (error.status) {
            await pool.query(
                `UPDATE Orders SET payment_status = 'failed', payment_failure_reason = ? WHERE order_id = ? AND payment_status = 'pending'`,
                [error.message.slice(0, 1000), order.orderId]
            ).catch((updateError) => console.error('Could not mark PayHero order failed:', updateError.message));
            return res.status(502).json({ error: 'PayHero could not start the M-Pesa request. Please try again.' });
        }
        // A network timeout can happen after PayHero accepted the request. Keep the order pending
        // so its callback or the status reconciliation can still fulfill it without a duplicate charge.
        return res.status(202).json({ success: true, orderId: order.orderId, externalReference: order.externalReference, payheroReference: null });
    }
});

app.post('/api/payments/payhero-callback', async (req, res) => {
    console.log('[PayHero Callback]', JSON.stringify(req.body));
    try {
        const body = req.body || {};
        const payload = body.response || body;
        const externalReference = payload.ExternalReference || payload.external_reference || body.ExternalReference || body.external_reference;
        const payheroReference = payload.CheckoutRequestID || payload.reference || body.CheckoutRequestID || body.reference;
        const statusRaw = String(payload.Status || payload.status || body.Status || body.status || '').toUpperCase();
        const mpesaReceipt = payload.MpesaReceiptNumber || payload.mpesa_receipt_number || payload.provider_reference
            || body.MpesaReceiptNumber || body.mpesa_receipt_number || body.provider_reference || null;
        const resultCode = payload.ResultCode ?? payload.result_code ?? body.ResultCode ?? body.result_code;
        const isPaid = ['SUCCESS', 'COMPLETED'].includes(statusRaw) || Number(resultCode) === 0;
        const failedStatuses = ['FAILED', 'CANCELLED', 'CANCELED', 'EXPIRED', 'REJECTED'];
        const isFailed = failedStatuses.includes(statusRaw);

        if (!externalReference && !payheroReference) {
            console.warn('PayHero callback has no external or PayHero reference.');
        } else {
            const [orders] = await pool.query(
                `SELECT order_id, external_reference, payment_status, payhero_reference, payhero_checkout_request_id
                 FROM Orders
                 WHERE external_reference IN (?, ?) OR payhero_reference IN (?, ?)
                    OR payhero_checkout_request_id IN (?, ?)
                 LIMIT 1`,
                [externalReference || null, payheroReference || null,
                    externalReference || null, payheroReference || null,
                    externalReference || null, payheroReference || null]
            );
            if (!orders.length) {
                console.warn('[PayHero Callback] No matching Twende order:', externalReference || payheroReference);
            } else {
                const order = orders[0];
                if (payheroReference && !order.payhero_reference && !order.payhero_checkout_request_id) {
                    await pool.query(
                        `UPDATE Orders SET payhero_reference = ?, payhero_checkout_request_id = ? WHERE order_id = ?`,
                        [payheroReference, payheroReference, order.order_id]
                    );
                }
                if (isPaid) {
                    await fulfillPaidOrder(order.order_id, mpesaReceipt);
                } else if (isFailed) {
                    const reason = payload.ResultDesc || payload.result_desc || body.ResultDesc || body.result_desc
                        || `PayHero reported ${statusRaw.toLowerCase()}.`;
                    await markOrderFailed(order.order_id, reason);
                } else {
                    console.warn('[PayHero Callback] Non-terminal status received:', statusRaw || '(empty)');
                }
            }
        }
    } catch (error) {
        console.error('PayHero callback processing failed:', error);
    }
    // PayHero treats any non-2xx webhook response as retryable; the fulfillment is idempotent.
    return res.status(200).json({ received: true });
});

app.get('/api/payments/status/:externalReference', authenticateUser, async (req, res) => {
    const externalReference = String(req.params.externalReference || '');
    try {
        const [orders] = await pool.query(
            `SELECT order_id, external_reference, user_id, attendee_email, phone_number, checkout_phone,
                    payment_status, mpesa_receipt_number, payment_failure_reason,
                    payhero_reference, payhero_checkout_request_id
             FROM Orders
             WHERE external_reference = ? OR order_id = ?
             ORDER BY CASE WHEN external_reference = ? THEN 0 ELSE 1 END
             LIMIT 1`,
            [externalReference, /^\d+$/.test(externalReference) ? Number(externalReference) : null, externalReference]
        );
        if (!orders.length) return res.status(404).json({ error: 'Payment order not found.' });
        let order = orders[0];
        const [accountRows] = await pool.query(`SELECT phone_number FROM Users WHERE user_id = ? LIMIT 1`, [req.user.user_id]);
        const sameAccount = Number(order.user_id) === req.user.user_id;
        const sameEmail = String(order.attendee_email || '').toLowerCase() === req.user.email;
        const orderPhone = lastNinePhoneDigits(order.phone_number || order.checkout_phone);
        const samePhone = Boolean(orderPhone && orderPhone === lastNinePhoneDigits(accountRows[0]?.phone_number));
        if (!sameAccount && !sameEmail && !samePhone) {
            return res.status(403).json({ error: 'This payment does not belong to your account.' });
        }

        if (String(order.payment_status).toLowerCase() === 'paid') {
            const connection = await pool.getConnection();
            let tickets;
            try { tickets = await getOrderTicketCodes(connection, order.order_id); }
            finally { connection.release(); }
            return res.status(200).json({
                status: 'paid',
                payment_status: 'paid',
                mpesaReceipt: order.mpesa_receipt_number || null,
                message: 'Payment confirmed! Your tickets are ready.',
                tickets
            });
        }

        if (String(order.payment_status).toLowerCase() === 'pending') {
            const reference = order.payhero_reference || order.payhero_checkout_request_id || order.external_reference;
            try {
                const data = await fetchPayHeroTransactionStatus(reference);
                console.log('[PayHero Status Check]', JSON.stringify(data));
                const payHeroStatus = readPayHeroStatus(data);
                if (payHeroStatus.paid) {
                    const result = await fulfillPaidOrder(order.order_id, payHeroStatus.receipt);
                    const receipt = result.mpesaReceipt || payHeroStatus.receipt || order.mpesa_receipt_number || null;
                    return res.status(200).json({
                        status: 'paid',
                        payment_status: 'paid',
                        mpesaReceipt: receipt,
                        message: 'Payment confirmed! Your tickets are ready.',
                        tickets: result.tickets || []
                    });
                }
                if (payHeroStatus.failed) {
                    const failureReason = payHeroStatus.failureReason || 'M-Pesa payment failed or was cancelled.';
                    await markOrderFailed(order.order_id, failureReason);
                    return res.status(200).json({
                        status: 'failed',
                        payment_status: 'failed',
                        failureReason
                    });
                }
            } catch (statusError) {
                console.error(`[PayHero Status Check] Failed for order ${order.order_id}:`, statusError);
            }
            const [updatedOrders] = await pool.query(
                `SELECT order_id, payment_status, mpesa_receipt_number, payment_failure_reason
                 FROM Orders
                 WHERE external_reference = ? OR order_id = ?
                 ORDER BY CASE WHEN external_reference = ? THEN 0 ELSE 1 END
                 LIMIT 1`,
                [externalReference, /^\d+$/.test(externalReference) ? Number(externalReference) : null, externalReference]
            );
            order = updatedOrders[0] || order;
        }

        let tickets = [];
        if (String(order.payment_status).toLowerCase() === 'paid') {
            const connection = await pool.getConnection();
            try { tickets = await getOrderTicketCodes(connection, order.order_id); }
            finally { connection.release(); }
        }
        return res.status(200).json({
            status: String(order.payment_status || 'pending').toLowerCase(),
            payment_status: String(order.payment_status || 'pending').toLowerCase(),
            mpesaReceipt: order.mpesa_receipt_number || null,
            failureReason: order.payment_failure_reason || null,
            tickets
        });
    } catch (error) {
        console.error('Payment status lookup failed:', error);
        return res.status(500).json({ error: 'Could not check payment status right now.' });
    }
});

// Manual recovery job for pending STK orders if a PayHero webhook was delayed or missed.
app.post('/api/payments/reconcile-pending', requireAdminAccess, async (req, res) => {
    try {
        const [orders] = await pool.query(
            `SELECT order_id, external_reference, payhero_reference, payhero_checkout_request_id
             FROM Orders
             WHERE payment_status = 'pending'
               AND created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)
             ORDER BY created_at ASC`
        );
        let reconciled = 0;
        let failed = 0;
        const errors = [];
        for (const order of orders) {
            const reference = order.payhero_reference || order.payhero_checkout_request_id || order.external_reference;
            try {
                const data = await fetchPayHeroTransactionStatus(reference);
                console.log('[PayHero Status Check]', JSON.stringify(data));
                const status = readPayHeroStatus(data);
                if (status.paid) {
                    const result = await fulfillPaidOrder(order.order_id, status.receipt);
                    if (result.status === 'paid') reconciled += 1;
                } else if (status.failed) {
                    await markOrderFailed(order.order_id, status.failureReason || 'M-Pesa payment failed or was cancelled.');
                    failed += 1;
                }
            } catch (error) {
                console.error(`[reconcile] Order ${order.order_id} status lookup failed:`, error.message);
                errors.push({ order_id: order.order_id, message: error.message });
            }
        }
        return res.status(200).json({ success: true, checked: orders.length, reconciled, failed, errors });
    } catch (error) {
        console.error('Pending payment reconciliation failed:', error);
        return res.status(500).json({ success: false, error: 'Could not reconcile pending payments.' });
    }
});

// User Login Route (Accepts Email OR Phone Number)
const genericForgotPasswordMessage = 'If an account exists for that email, a 6-digit reset code has been sent.';
app.post('/api/auth/forgot-password', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    try {
        if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            const [users] = await pool.query(
                'SELECT user_id, full_name, email FROM Users WHERE LOWER(email) = ? LIMIT 1',
                [email]
            );
            if (users.length) {
                const user = users[0];
                const code = String(Math.floor(100000 + Math.random() * 900000));
                const codeHash = await bcrypt.hash(code, 10);
                await pool.query(
                    `UPDATE Users
                     SET reset_code_hash = ?, reset_code_expires = DATE_ADD(NOW(), INTERVAL 15 MINUTE)
                     WHERE user_id = ?`,
                    [codeHash, user.user_id]
                );

                if (mailTransporter && smtpConfigured) {
                    const recipientName = escapeEmailHtml(user.full_name || 'Twende Events member');
                    const safeCode = escapeEmailHtml(code);
                    const text = `Hello ${user.full_name || 'Twende Events member'},\n\nYour Twende Events password reset code is ${code}. It expires in 15 minutes. If you did not request this code, you can ignore this email.`;
                    const html = `<!doctype html><html><body style="margin:0;background:#f5f6f8;font-family:Arial,sans-serif;color:#222"><div style="max-width:560px;margin:32px auto;background:#fff;border-radius:16px;overflow:hidden"><div style="padding:22px 28px;background:#e60000;color:#fff;font-size:20px;font-weight:700">Twende Events</div><div style="padding:28px"><h1 style="font-size:23px;margin:0 0 14px">Reset your password</h1><p>Hello ${recipientName},</p><p>Use this verification code to reset your password:</p><p style="margin:22px 0;padding:18px;background:#fff4f4;border:1px solid #ffdada;border-radius:10px;text-align:center;color:#e60000;font-size:32px;font-weight:800;letter-spacing:8px">${safeCode}</p><p>This code expires in <strong>15 minutes</strong>. If you did not request a password reset, you can ignore this email.</p><p style="margin-top:28px;color:#777;font-size:12px">Twende Events · Kisii, Kenya</p></div></div></body></html>`;
                    try {
                        await mailTransporter.sendMail({
                            from: process.env.EMAIL_FROM || process.env.SMTP_USER,
                            to: user.email,
                            subject: 'Your Twende Events password reset code',
                            text,
                            html
                        });
                    } catch (mailError) {
                        // Keep the response identical whether email exists or delivery succeeds.
                        console.error('[Forgot Password Email Error]', mailError);
                    }
                } else {
                    console.warn('[Forgot Password] SMTP is not configured; reset code email was not sent.');
                }
            }
        }
        return res.status(200).json({ success: true, message: genericForgotPasswordMessage });
    } catch (error) {
        console.error('[Forgot Password Error]', error);
        // Do not reveal account existence or mail/database details through this public endpoint.
        return res.status(200).json({ success: true, message: genericForgotPasswordMessage });
    }
});

app.post('/api/auth/reset-password', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword.trim() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(code) || newPassword.length < 6) {
        return res.status(400).json({ success: false, message: 'Enter a valid email, 6-digit code, and password with at least 6 characters.' });
    }

    let connection;
    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const [users] = await connection.query(
            'SELECT user_id, reset_code_hash, reset_code_expires FROM Users WHERE LOWER(email) = ? LIMIT 1 FOR UPDATE',
            [email]
        );
        const user = users[0];
        const expiresAt = user?.reset_code_expires ? new Date(user.reset_code_expires) : null;
        const codeIsValid = Boolean(user?.reset_code_hash && expiresAt && !Number.isNaN(expiresAt.getTime())
            && expiresAt > new Date() && await bcrypt.compare(code, user.reset_code_hash));
        if (!codeIsValid) {
            await connection.rollback();
            return res.status(400).json({ success: false, message: 'Invalid or expired reset code.' });
        }

        const passwordHash = await bcrypt.hash(newPassword, 10);
        await connection.query(
            `UPDATE Users
             SET password_hash = ?, reset_code_hash = NULL, reset_code_expires = NULL
             WHERE user_id = ?`,
            [passwordHash, user.user_id]
        );
        await connection.commit();
        return res.status(200).json({
            success: true,
            message: 'Password updated successfully! You can now sign in with your new password.'
        });
    } catch (error) {
        if (connection) await connection.rollback().catch(() => {});
        console.error('[Reset Password Error]', error);
        return res.status(500).json({ success: false, message: 'Could not reset the password right now. Please request a new code.' });
    } finally {
        connection?.release();
    }
});

app.post('/api/login', async (req, res) => {
    try {
        const { identifier, password } = req.body; 

        // Check if the identifier matches either a phone number or an email
        const [users] = await pool.query(
            `SELECT user_id, full_name, email, phone_number, role, created_at, password_hash
             FROM Users 
             WHERE phone_number = ? OR LOWER(email) = LOWER(?) LIMIT 1`,
            [identifier, identifier]
        );

        if (users.length === 0 || typeof password !== 'string') {
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        const user = users[0];
        let passwordMatches = false;
        const storedPasswordHash = String(user.password_hash || '');
        if (/^\$2[aby]\$\d{2}\$/.test(storedPasswordHash)) {
            passwordMatches = await bcrypt.compare(password, storedPasswordHash);
        } else {
            // Older accounts stored their password as plain text. Upgrade those
            // records to bcrypt on the first successful sign-in.
            passwordMatches = user.password_hash === password;
            if (passwordMatches) {
                const upgradedHash = await bcrypt.hash(password, 10);
                await pool.query('UPDATE Users SET password_hash = ? WHERE user_id = ?', [upgradedHash, user.user_id]);
            }
        }
        if (!passwordMatches) return res.status(401).json({ error: 'Invalid credentials' });
        delete user.password_hash;
        const adminToken = String(user.role || '').toLowerCase() === 'admin' ? createAdminToken() : undefined;
        const token = createUserToken(user);
        res.status(200).json({ message: 'Login successful', user, token, ...(adminToken ? { adminToken } : {}) });
    } catch (error) {
        console.error('Error during login:', error);
        res.status(500).json({ error: 'Server error during login' });
    }
});

// User Registration Route
app.post('/api/register', async (req, res) => {
    try {
        const { full_name, email, phone_number, password, confirm_password } = req.body || {};

        if (!String(full_name || '').trim() || !String(email || '').trim() || !String(phone_number || '').trim() || !String(password || '')) {
            return res.status(400).json({ error: 'All fields are required to create an account.' });
        }

        const pwdStr = String(password);
        const hasStrongPassword =
            pwdStr.length > 8 &&
            /[A-Za-z]/.test(pwdStr) &&
            /\d/.test(pwdStr) &&
            /[^A-Za-z0-9\s]/.test(pwdStr);

        if (!hasStrongPassword) {
            return res.status(400).json({
                error: 'Password must be more than 8 characters and include letters, numbers, and symbols.'
            });
        }

        if (typeof confirm_password === 'string' && pwdStr !== confirm_password) {
            return res.status(400).json({ error: 'Passwords do not match.' });
        }

        // Prevent duplicate accounts
        const [existing] = await pool.query(
            `SELECT user_id FROM Users WHERE email = ? OR phone_number = ?`,
            [email, phone_number]
        );

        if (existing.length > 0) {
            return res.status(400).json({ error: 'User with this email or phone already exists' });
        }

        const passwordHash = await bcrypt.hash(String(password), 10);
        // Store only a password hash for newly registered accounts.
        await pool.query(
            `INSERT INTO Users (full_name, email, phone_number, password_hash, role) 
             VALUES (?, ?, ?, ?, 'user')`,
            [full_name, email, phone_number, passwordHash]
        );

        res.status(201).json({ message: 'Registration successful' });
    } catch (error) {
        console.error('Error during registration:', error);
        res.status(500).json({ error: 'Server error during registration' });
    }
});

// Look up ticket and event details without consuming the ticket.
app.get('/api/tickets/verify/:ticketCode', async (req, res) => {
    try {
        const ticketCode = req.params.ticketCode;
        const [tickets] = await pool.query(
            `SELECT p.ticket_code,
                    CASE WHEN LOWER(COALESCE(p.status, '')) = 'used' OR COALESCE(t.is_scanned, 0) = 1 THEN 'used' ELSE 'valid' END AS status,
                    u.full_name AS attendee_name,
                    e.title AS event_title,
                    e.venue,
                    e.start_time,
                    tt.tier_name,
                    p.purchase_date AS purchased_at
             FROM Purchased_Tickets p
             JOIN Events e ON e.event_id = p.event_id
             JOIN Users u ON u.user_id = p.user_id
             LEFT JOIN Tickets t ON t.ticket_code = p.ticket_code
             LEFT JOIN Ticket_Tiers tt ON tt.tier_id = t.tier_id
             WHERE p.ticket_code = ?
             LIMIT 1`,
            [ticketCode]
        );

        if (!tickets.length) {
            return res.status(404).json({ valid: false, status: 'invalid', error: 'Ticket not found.' });
        }

        res.status(200).json(tickets[0]);
    } catch (error) {
        console.error('Error verifying ticket:', error);
        res.status(500).json({ error: 'Failed to verify ticket' });
    }
});

// Atomically check in a ticket so simultaneous scans cannot both grant entry.
async function checkInTicket(ticketCode) {
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();
        const [tickets] = await connection.query(
            `SELECT p.ticket_id, p.status, t.ticket_id AS linked_ticket_id, t.is_scanned, e.title AS event_title
             FROM Purchased_Tickets p
             JOIN Events e ON e.event_id = p.event_id
             LEFT JOIN Tickets t ON t.ticket_code = p.ticket_code
             WHERE p.ticket_code = ?
             LIMIT 1
             FOR UPDATE`,
            [ticketCode]
        );

        if (!tickets.length) {
            await connection.rollback();
            return { httpStatus: 404, body: { valid: false, status: 'invalid', error: 'Ticket not found.' } };
        }

        const ticket = tickets[0];
        if (String(ticket.status || '').toLowerCase() === 'used' || Number(ticket.is_scanned) === 1) {
            await connection.rollback();
            return { httpStatus: 409, body: { valid: false, status: 'used', error: 'This ticket has already been checked in.' } };
        }

        await connection.query(`UPDATE Purchased_Tickets SET status = 'used' WHERE ticket_id = ?`, [ticket.ticket_id]);
        if (ticket.linked_ticket_id) {
            const [scanUpdate] = await connection.query(
                `UPDATE Tickets SET is_scanned = 1 WHERE ticket_id = ? AND COALESCE(is_scanned, 0) = 0`,
                [ticket.linked_ticket_id]
            );
            if (scanUpdate.affectedRows === 0) {
                await connection.rollback();
                return { httpStatus: 409, body: { valid: false, status: 'used', error: 'This ticket has already been checked in.' } };
            }
        }

        await connection.commit();
        return { httpStatus: 200, body: { valid: true, status: 'used', message: 'Ticket checked in successfully.', event_title: ticket.event_title } };
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

app.post('/api/tickets/check-in/:ticketCode', async (req, res) => {
    try {
        const result = await checkInTicket(req.params.ticketCode);
        res.status(result.httpStatus).json(result.body);
    } catch (error) {
        console.error('Error checking in ticket:', error);
        res.status(500).json({ error: 'Failed to check in ticket' });
    }
});

// Scan and validate a ticket at the gate (legacy scanner endpoint)
app.post('/api/tickets/scan', async (req, res) => {
    try {
        const { ticket_code } = req.body;
        const result = await checkInTicket(ticket_code);
        if (result.httpStatus !== 200) {
            return res.status(result.httpStatus).json({ ...result.body, message: result.body.error });
        }
        res.status(200).json({ ...result.body, message: `Access Granted for ${result.body.event_title}!` });
    } catch (error) {
        console.error('Error scanning ticket:', error);
        res.status(500).json({ error: 'Server error during scan' });
    }
});

// Test the Database Connection
pool.getConnection()
    .then(connection => {
        console.log('✅ Successfully connected to the Twende Events MySQL database!');
        connection.release();
    })
    .catch(err => {
        console.error('❌ Database connection failed:', err.message);
    });

// Get a single approved event by ID AND its ticket tiers.
// Keep unapproved submissions off the public storefront, even when their ID is known.
app.get('/api/events/:id', async (req, res) => {
    try {
        const eventId = req.params.id;
        
        // 1. Fetch the main event details
        const [events] = await pool.query(
            `SELECT * FROM Events WHERE event_id = ? AND approval_status = 'approved'`,
            [eventId]
        );

        if (events.length === 0) {
            return res.status(404).json({ error: 'Event not found' });
        }
        
        const event = events[0];

        // 2. Fetch the ticket tiers matching this event ID
        const [tickets] = await pool.query(
            `SELECT * FROM Ticket_Tiers WHERE event_id = ?`,
            [eventId]
        );

        // 3. Attach the tickets array to the event object
        event.tickets = tickets;

        // 4. Send the complete object back to the frontend
        res.status(200).json(event);
    } catch (error) {
        console.error('Error fetching event with tickets:', error);
        res.status(500).json({ error: 'Failed to fetch event details' });
    }
});

// Start the Server
const PORT = process.env.PORT || 5000;
// Create a new event WITH an image upload AND ticket tiers
app.post('/api/events', upload.single('poster'), async (req, res) => {
    try {
        const { title, category, description, venue, city, start_time, end_time } = req.body;
        const organizer_id = 1; 
        
        const poster_url = req.file ? await uploadPosterToCloudinary(req.file.buffer) : null;

        // 1. Insert the main event
        const [eventResult] = await pool.query(
            `INSERT INTO Events (organizer_id, title, category, description, venue, city, start_time, end_time, poster_url, status) 
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'published')`,
            [organizer_id, title, category, description, venue, city, start_time, end_time, poster_url]
        );

        const eventId = eventResult.insertId;

        // 2. Insert the ticket tiers (if any were sent)
        if (req.body.tickets) {
            // The frontend will send the tickets array as a JSON string in FormData
            const tickets = JSON.parse(req.body.tickets); 
            
            for (const ticket of tickets) {
                // Adjust column names (name, price, quantity) if your Ticket_Tiers table uses different ones
                await pool.query(
                    `INSERT INTO Ticket_Tiers (event_id, tier_name, price, capacity) 
                     VALUES (?, ?, ?, ?)`,
                    [eventId, ticket.name, ticket.price, ticket.quantity]
                );
            }
            
        }

        res.status(201).json({ message: 'Event and tickets created successfully!', eventId });
    } catch (error) {
        console.error('Error creating event:', error);
        res.status(500).json({ error: 'Failed to create event' });
    }
});

// Create a new event (defaults to 'pending' status)
app.post('/api/events/create', upload.single('poster'), async (req, res) => {
    try {
        const { title, category, venue, start_time, description, organizer_id } = req.body;
        
        // If an image was uploaded, save its Cloudinary URL, otherwise use a default placeholder.
        const poster_url = req.file
            ? await uploadPosterToCloudinary(req.file.buffer)
            : '/images/default-poster.jpg';

        await pool.query(
            `INSERT INTO Events (title, category, venue, start_time, description, poster_url, organizer_id, approval_status) 
             VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
            [title, category, venue, start_time, description, poster_url, organizer_id]
        );

        res.status(201).json({ message: 'Event submitted successfully and is pending admin approval!' });
    } catch (error) {
        console.error('Error creating event:', error);
        res.status(500).json({ error: 'Failed to submit event' });
    }
});
// Fetch all pending events WITH organizer details for the Admin Approval Queue
app.get('/api/admin/events/pending', async (req, res) => {
    try {
        const [events] = await pool.query(
            `SELECT e.event_id, e.title, e.category, e.venue, e.start_time, e.description, e.poster_url, 
                    u.full_name AS organizer_name, u.email AS organizer_email 
             FROM Events e
             JOIN Users u ON e.organizer_id = u.user_id
             WHERE e.approval_status = 'pending' 
             ORDER BY e.start_time ASC`
        );
        res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=300');
        res.status(200).json(events);
    } catch (error) {
        console.error('Error fetching pending events:', error);
        res.status(500).json({ error: 'Failed to load pending events' });
    }
});
// Approve an event and push it live
app.put('/api/admin/events/:id/approve', async (req, res) => {
    try {
        const eventId = req.params.id;
        const [result] = await pool.query(
            `UPDATE Events SET approval_status = 'approved', status = 'published' WHERE event_id = ?`,
            [eventId]
        );

        if (result.affectedRows === 0) {
            return res.status(404).json({ error: 'Event not found' });
        }

        res.status(200).json({ message: 'Event approved and is now live!' });
    } catch (error) {
        console.error('Error approving event:', error);
        res.status(500).json({ error: 'Failed to approve event' });

    }
});
// List all event states for the protected event-management workspace.
app.get('/api/admin/events', async (req, res) => {
    try {
        const [events] = await pool.query(
            `SELECT event_id, title, description, start_time, venue, city AS location,
                    category, poster_url, status, approval_status, organizer_id
             FROM Events
             ORDER BY start_time DESC, event_id DESC`
        );
        res.status(200).json(events);
    } catch (error) {
        console.error('Error fetching admin events:', error);
        res.status(500).json({ error: 'Failed to load admin events' });
    }
});
app.get('/api/admin/events/:eventId/tiers', async (req, res) => {
    const eventId = Number(req.params.eventId);
    if (!Number.isSafeInteger(eventId) || eventId < 1) return res.status(400).json({ error: 'Invalid event ID.' });
    try {
        const [tiers] = await pool.query(
            `SELECT tier_id, event_id, tier_name, price, description, quantity_sold,
                    CASE WHEN capacity IS NULL THEN NULL ELSE GREATEST(capacity - COALESCE(quantity_sold, 0), 0) END AS remaining_quantity
             FROM Ticket_Tiers WHERE event_id = ? ORDER BY tier_id ASC`,
            [eventId]
        );
        return res.status(200).json(tiers);
    } catch (error) {
        console.error(`Error loading tiers for event ${eventId}:`, error);
        return res.status(500).json({ error: 'Failed to load ticket tiers.' });
    }
});
// Update an event's editable fields from the protected admin workspace.
app.put('/api/admin/events/:id', async (req, res) => {
    const eventId = Number(req.params.id);
    if (!Number.isSafeInteger(eventId) || eventId < 1) return res.status(400).json({ error: 'Invalid event ID.' });
    const { title, description, event_date, start_time, venue, location, category, poster_url, status } = req.body || {};
    try {
        const [currentRows] = await pool.query(
            `SELECT title, description, start_time, venue, city, category, poster_url, status, approval_status
             FROM Events WHERE event_id = ? LIMIT 1`,
            [eventId]
        );
        if (!currentRows.length) return res.status(404).json({ error: 'Event not found.' });
        const current = currentRows[0];
        const cleanTitle = title === undefined ? current.title : String(title || '').trim();
        const cleanVenue = venue === undefined ? current.venue : String(venue || '').trim();
        const rawStart = start_time === undefined && event_date === undefined ? current.start_time : (start_time || event_date);
        const eventStart = String(rawStart || '').trim().replace('T', ' ');
        const eventStatus = status === undefined ? String(current.status || 'draft').trim().toLowerCase() : String(status || '').trim().toLowerCase();
        if (!cleanTitle || !cleanVenue || !eventStart) return res.status(400).json({ error: 'Title, date and venue are required.' });
        if (!['draft', 'published'].includes(eventStatus)) return res.status(400).json({ error: 'Status must be draft or published.' });
        const approvalStatus = status === undefined
            ? current.approval_status
            : (eventStatus === 'published' ? 'approved' : 'pending');
        const [result] = await pool.query(
            `UPDATE Events
             SET title = ?, description = ?, start_time = ?, venue = ?, city = ?, category = ?, poster_url = ?,
                 status = ?, approval_status = ?
             WHERE event_id = ?`,
            [cleanTitle,
                description === undefined ? current.description : String(description || '').trim(),
                eventStart, cleanVenue,
                location === undefined ? current.city : String(location || '').trim(),
                category === undefined ? current.category : String(category || '').trim(),
                poster_url === undefined ? current.poster_url : (String(poster_url || '').trim() || null),
                eventStatus, approvalStatus, eventId]
        );
        return res.status(200).json({ success: true, message: 'Event updated successfully.' });
    } catch (error) {
        console.error('Error updating event:', error);
        return res.status(500).json({ error: 'Failed to update event.' });
    }
});

app.put('/api/admin/tiers/:tierId', async (req, res) => {
    const tierId = Number(req.params.tierId);
    const tierName = String(req.body?.tier_name || '').trim();
    const price = Number(req.body?.price);
    const remainingQuantity = Number(req.body?.remaining_quantity);
    const description = String(req.body?.description || '').trim();
    if (!Number.isSafeInteger(tierId) || tierId < 1) return res.status(400).json({ error: 'Invalid ticket tier ID.' });
    if (!tierName || !Number.isFinite(price) || price < 0 || !Number.isSafeInteger(remainingQuantity) || remainingQuantity < 0) {
        return res.status(400).json({ error: 'Enter a tier name, non-negative price, and non-negative whole-number stock.' });
    }
    try {
        const [rows] = await pool.query(`SELECT quantity_sold FROM Ticket_Tiers WHERE tier_id = ? LIMIT 1`, [tierId]);
        if (!rows.length) return res.status(404).json({ error: 'Ticket tier not found.' });
        await pool.query(
            `UPDATE Ticket_Tiers SET tier_name = ?, price = ?, capacity = COALESCE(quantity_sold, 0) + ?, description = ? WHERE tier_id = ?`,
            [tierName, price, remainingQuantity, description || null, tierId]
        );
        return res.status(200).json({ success: true, message: 'Ticket tier updated.' });
    } catch (error) {
        console.error('Error updating ticket tier:', error);
        return res.status(500).json({ error: 'Failed to update ticket tier.' });
    }
});

app.post('/api/admin/events/:eventId/tiers', async (req, res) => {
    const eventId = Number(req.params.eventId);
    const tierName = String(req.body?.tier_name || '').trim();
    const price = Number(req.body?.price);
    const remainingQuantity = Number(req.body?.remaining_quantity);
    const description = String(req.body?.description || '').trim();
    if (!Number.isSafeInteger(eventId) || eventId < 1) return res.status(400).json({ error: 'Invalid event ID.' });
    if (!tierName || !Number.isFinite(price) || price < 0 || !Number.isSafeInteger(remainingQuantity) || remainingQuantity < 0) {
        return res.status(400).json({ error: 'Enter a tier name, non-negative price, and non-negative whole-number stock.' });
    }
    try {
        const [events] = await pool.query(`SELECT event_id FROM Events WHERE event_id = ? LIMIT 1`, [eventId]);
        if (!events.length) return res.status(404).json({ error: 'Event not found.' });
        const [result] = await pool.query(
            `INSERT INTO Ticket_Tiers (event_id, tier_name, price, capacity, quantity_sold, description)
             VALUES (?, ?, ?, ?, 0, ?)`,
            [eventId, tierName, price, remainingQuantity, description || null]
        );
        return res.status(201).json({ success: true, tier_id: result.insertId, message: 'Ticket tier added.' });
    } catch (error) {
        console.error('Error adding ticket tier:', error);
        return res.status(500).json({ error: 'Failed to add ticket tier.' });
    }
});
// Delete an event by ID
app.delete('/api/events/:id', requireAdminAccess, async (req, res) => {
    const eventId = Number(req.params.id);
    if (!Number.isSafeInteger(eventId) || eventId < 1) {
        return res.status(400).json({ error: 'Invalid event ID.' });
    }
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const [events] = await conn.query(`SELECT event_id FROM Events WHERE event_id = ? LIMIT 1 FOR UPDATE`, [eventId]);
        if (!events.length) {
            await conn.rollback();
            return res.status(404).json({ error: 'Event not found.' });
        }

        // Saved-event bookmarks are catalog data; paid orders, issued tickets,
        // and Tickets rows are financial/entry records and must be retained.
        try {
            await conn.query('DELETE FROM Saved_Events WHERE event_id = ?', [eventId]);
        } catch (error) {
            if (!['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR'].includes(error.code)) throw error;
            console.warn('[Delete Event] Saved_Events cleanup skipped:', error.message);
        }

        // Snapshot all display names while the event and ticket tiers still exist.
        await conn.query(
            `UPDATE Orders o
             LEFT JOIN Ticket_Tiers tt ON tt.tier_id = o.tier_id
             LEFT JOIN Events e ON e.event_id = COALESCE(o.event_id, tt.event_id)
             SET o.event_title_snapshot = COALESCE(NULLIF(o.event_title_snapshot, ''), e.title),
                 o.tier_name_snapshot = COALESCE(NULLIF(o.tier_name_snapshot, ''), tt.tier_name)
             WHERE o.event_id = ? OR tt.event_id = ?`,
            [eventId, eventId]
        );
        await conn.query(
            `UPDATE Purchased_Tickets pt
             LEFT JOIN Tickets t ON t.ticket_code = pt.ticket_code
             LEFT JOIN Orders o ON o.order_id = COALESCE(t.order_id, pt.order_id)
             LEFT JOIN Ticket_Tiers tt ON tt.tier_id = COALESCE(pt.tier_id, t.tier_id, o.tier_id)
             LEFT JOIN Events e ON e.event_id = COALESCE(pt.event_id, o.event_id, tt.event_id)
             SET pt.event_title_snapshot = COALESCE(NULLIF(pt.event_title_snapshot, ''), e.title, o.event_title_snapshot)
             WHERE pt.event_id = ? OR o.event_id = ? OR tt.event_id = ?`,
            [eventId, eventId, eventId]
        );

        // Unlink, rather than delete, tickets so tier/event foreign keys cannot
        // cascade into permanent purchase history.
        const [ticketColumns] = await conn.query(
            `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'Tickets'`,
            [process.env.DB_NAME || 'defaultdb']
        );
        const ticketColumnNames = new Set(ticketColumns.map((column) => column.COLUMN_NAME));
        const ticketAssignments = [];
        const ticketConditions = [];
        if (ticketColumnNames.has('tier_id')) {
            ticketAssignments.push('tier_id = NULL');
            ticketConditions.push('t.tier_id IN (SELECT tier_id FROM Ticket_Tiers WHERE event_id = ?)');
        }
        if (ticketColumnNames.has('event_id')) {
            ticketAssignments.push('event_id = NULL');
            ticketConditions.push('t.event_id = ?');
        }
        if (ticketAssignments.length) {
            await conn.query(
                `UPDATE Tickets t SET ${ticketAssignments.join(', ')} WHERE ${ticketConditions.join(' OR ')}`,
                Array(ticketConditions.length).fill(eventId)
            );
        }

        await conn.query(
            `UPDATE Purchased_Tickets pt
             LEFT JOIN Tickets t ON t.ticket_code = pt.ticket_code
             LEFT JOIN Orders o ON o.order_id = COALESCE(t.order_id, pt.order_id)
             LEFT JOIN Ticket_Tiers tt ON tt.tier_id = COALESCE(pt.tier_id, t.tier_id, o.tier_id)
             SET pt.event_id = NULL, pt.tier_id = NULL
             WHERE pt.event_id = ? OR o.event_id = ? OR tt.event_id = ?`,
            [eventId, eventId, eventId]
        );
        await conn.query(
            `UPDATE Orders o
             LEFT JOIN Ticket_Tiers tt ON tt.tier_id = o.tier_id
             SET o.event_id = NULL, o.tier_id = NULL
             WHERE o.event_id = ? OR tt.event_id = ?`,
            [eventId, eventId]
        );

        await conn.query('DELETE FROM Ticket_Tiers WHERE event_id = ?', [eventId]);

        const [result] = await conn.query(`DELETE FROM Events WHERE event_id = ?`, [eventId]);
        if (!result.affectedRows) {
            await conn.rollback();
            return res.status(404).json({ error: 'Event not found.' });
        }
        await conn.commit();
        return res.status(200).json({ success: true, message: 'Event deleted successfully.' });
    } catch (err) {
        await conn.rollback();
        console.error('[Delete Event Error]', err);
        return res.status(500).json({ error: err.sqlMessage || err.message });
    } finally {
        conn.release();
    }
});

// Get organizer dashboard data (Events and basic stats)
app.get('/api/dashboard/:organizerId', requireAdminAccess, async (req, res) => {
    try {
        const orgId = req.params.organizerId;
        
        // Fetch all events for this specific organizer
        const [events] = await pool.query(
            `SELECT event_id, title, start_time, status, approval_status, venue
             FROM Events 
             WHERE organizer_id = ?
               AND approval_status = 'approved'
             ORDER BY start_time DESC`,
            [orgId]
        );

        // We can expand this later to include revenue and tickets sold,
        // but for now, we will send back the event count and the event list.
        res.status(200).json({
            totalEvents: events.length,
            events: events
        });
    } catch (error) {
        console.error('Error fetching dashboard data:', error);
        res.status(500).json({ error: 'Failed to load dashboard' });
    }
});

// Fetch all LIVE (approved) events for the homepage and discover pages
app.get('/api/events', async (req, res) => {
    try {
        const [events] = await pool.query(
            `SELECT * FROM Events
             WHERE approval_status = 'approved'
             ORDER BY start_time ASC`
        );
        console.log('[GET /api/events] returning:', events.map(({ event_id, title }) => ({ event_id, title })));
        res.status(200).json(events);
    } catch (error) {
        console.error('Error fetching live events:', error);
        res.status(500).json({ error: 'Failed to load events' });
    }
});
// Get all registered users for the Admin Dashboard
app.get('/api/admin/users', async (req, res) => {
    try {
        // Fetch users, explicitly excluding the password_hash for security
        const [users] = await pool.query(
            `SELECT user_id, full_name, email, phone_number, role, created_at 
             FROM Users 
             ORDER BY user_id DESC`
        );
        
        const [[delRow]] = await pool.query('SELECT COUNT(*) AS deleted_count FROM Deleted_Users');
        res.set('X-Registered-Count', String(users.length));
        res.set('X-Deleted-Count', String(Number(delRow?.deleted_count || 0)));
        res.status(200).json(users);
    } catch (error) {
        console.error('Error fetching users:', error);
        res.status(500).json({ error: 'Failed to load users' });
    }
});
// Admin-only password reset. The generated password is returned only to the
// authenticated admin so it can be shared if email delivery is unavailable.
app.post('/api/admin/users/:id/reset-password', async (req, res) => {
    const userId = Number(req.params.id);
    if (!Number.isSafeInteger(userId) || userId < 1) {
        return res.status(400).json({ success: false, message: 'Invalid user ID.' });
    }

    try {
        const [users] = await pool.query(
            'SELECT user_id, full_name, email FROM Users WHERE user_id = ? LIMIT 1',
            [userId]
        );
        if (!users.length) return res.status(404).json({ success: false, message: 'User not found.' });
        const user = users[0];

        const requestedPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword.trim() : '';
        const tempPassword = requestedPassword.length >= 6
            ? requestedPassword
            : `Twende@${randomBytes(6).toString('base64url')}`;
        const passwordHash = await bcrypt.hash(tempPassword, 10);
        await pool.query('UPDATE Users SET password_hash = ? WHERE user_id = ?', [passwordHash, userId]);

        let emailSent = false;
        if (smtpConfigured && mailTransporter && user.email) {
            const safeName = escapeEmailHtml(user.full_name || 'Twende Events member');
            const loginUrl = 'https://twende-events.onrender.com/login.html';
            const text = `Hello ${user.full_name || 'Twende Events member'},\n\nYour Twende Events password has been reset. Your temporary password is: ${tempPassword}\n\nSign in at ${loginUrl}, then update your password under Profile Settings.\n\nIf you did not request this change, contact Twende Events support.`;
            const html = `<!doctype html><html><body style="margin:0;background:#f5f6f8;font-family:Arial,sans-serif;color:#222"><div style="max-width:560px;margin:32px auto;background:#fff;border-radius:16px;overflow:hidden"><div style="padding:22px 28px;background:#e60000;color:#fff;font-size:20px;font-weight:700">Twende Events</div><div style="padding:28px"><h1 style="font-size:23px;margin:0 0 14px">Your password has been reset</h1><p>Hello ${safeName},</p><p>Your temporary password is:</p><p style="padding:14px 16px;background:#f5f6f8;border-radius:8px;font-size:20px;font-weight:700;letter-spacing:1px;word-break:break-all">${escapeEmailHtml(tempPassword)}</p><p><a href="${loginUrl}" style="display:inline-block;padding:13px 20px;background:#e60000;color:#fff;text-decoration:none;border-radius:8px;font-weight:700">Sign in to Twende Events</a></p><p>After signing in, update your password under <strong>Profile Settings</strong>.</p><p style="color:#777;font-size:13px">If you did not request this change, contact Twende Events support.</p></div></div></body></html>`;
            try {
                await mailTransporter.sendMail({
                    from: process.env.EMAIL_FROM || process.env.SMTP_USER,
                    to: user.email,
                    subject: 'Your Twende Events Password Has Been Reset',
                    text,
                    html
                });
                emailSent = true;
            } catch (emailError) {
                console.error('[Admin Password Reset Email Error]', emailError);
            }
        } else if (!user.email) {
            console.warn(`[Admin Password Reset] User ${userId} has no email address; password email was not sent.`);
        }

        return res.status(200).json({
            success: true,
            message: 'Password reset successfully.',
            tempPassword,
            emailSent,
            email: user.email || ''
        });
    } catch (error) {
        console.error('[Admin Password Reset Error]', error);
        return res.status(500).json({ success: false, message: 'Could not reset this user password.' });
    }
});
// Delete a user by ID
app.get('/api/admin/users/stats', async (req, res) => {
    try {
        const [[regRow]] = await pool.query('SELECT COUNT(*) AS registered_count FROM Users');
        const [[delRow]] = await pool.query('SELECT COUNT(*) AS deleted_count FROM Deleted_Users');
        const registeredCount = Number(regRow?.registered_count || 0);
        const deletedCount = Number(delRow?.deleted_count || 0);
        res.status(200).json({
            registeredCount,
            deletedCount,
            totalEverCreated: registeredCount + deletedCount
        });
    } catch (error) {
        console.error('Error fetching user stats:', error);
        res.status(500).json({ error: 'Failed to load user statistics' });
    }
});

app.delete('/api/admin/users/:id', async (req, res) => {
    try {
        const userId = req.params.id;
        const [existingRows] = await pool.query(
            'SELECT user_id, full_name, email, phone_number, role FROM Users WHERE user_id = ? LIMIT 1',
            [userId]
        );
        
        const [result] = await pool.query(
            `DELETE FROM Users WHERE user_id = ?`,
            [userId]
        );

        if (result.affectedRows > 0 && existingRows.length > 0) {
            const u = existingRows[0];
            await pool.query(
                `INSERT INTO Deleted_Users (user_id, full_name, email, phone_number, role, deleted_by)
                 VALUES (?, ?, ?, ?, ?, 'admin')`,
                [u.user_id, u.full_name, u.email, u.phone_number, u.role]
            );
        }

        if (result.affectedRows === 0) {
            return res.status(404).json({ error: 'User not found' });
        }

        if (result.affectedRows > 0) {
            const label = existingRows[0] ? `#${existingRows[0].user_id} (${existingRows[0].email || existingRows[0].full_name})` : `#${userId}`;
            await logAdminAudit(req, 'USER_DELETED', label, 'User account permanently deleted by admin', 'warning');
        }
        res.status(200).json({ message: 'User deleted successfully' });
    } catch (error) {
        console.error('Error deleting user:', error);
        res.status(500).json({ error: 'Failed to delete user' });
    }
});

// Mock ticket issuance is disabled so unpaid orders cannot generate gate-valid tickets.
app.post('/api/tickets/mock-purchase', (req, res) => {
    res.status(410).json({ error: 'Mock ticket purchases are disabled. Use the M-Pesa checkout.' });
});

// Consolidated attendee hub data; reconciliation runs before the wallet is read.
app.post('/api/tickets/:ticketId/transfer', authenticateUser, async (req, res) => {
    const ticketId = Number(req.params.ticketId);
    const recipientIdentifier = String(req.body?.recipientIdentifier || '').trim();
    if (!Number.isSafeInteger(ticketId) || ticketId < 1) {
        return res.status(400).json({ error: 'Invalid ticket.' });
    }
    if (!recipientIdentifier) {
        return res.status(400).json({ error: 'Enter your friend’s email or phone number.' });
    }
    const emailIdentifier = recipientIdentifier.includes('@') ? recipientIdentifier : '';
    const phoneDigits = recipientIdentifier.includes('@') ? '' : recipientIdentifier.replace(/\D/g, '').slice(-9);
    if (!emailIdentifier && !/^\d{9}$/.test(phoneDigits)) {
        return res.status(400).json({ error: 'Enter a valid email or Kenyan mobile number.' });
    }

    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();
        const senderId = Number(req.authUser.user_id);
        const [ticketRows] = await connection.query(
            `SELECT pt.ticket_id, pt.user_id, pt.status, pt.ticket_code
             FROM Purchased_Tickets pt
             LEFT JOIN Orders o ON o.order_id = pt.order_id
             WHERE pt.ticket_id = ?
               AND (pt.user_id = ? OR (pt.user_id IS NULL AND o.user_id = ?))
             LIMIT 1 FOR UPDATE`,
            [ticketId, senderId, senderId]
        );
        if (!ticketRows.length) {
            await connection.rollback();
            return res.status(404).json({ error: 'Ticket not found in your account.' });
        }
        const ticket = ticketRows[0];
        if (String(ticket.status || '').toLowerCase() !== 'valid') {
            await connection.rollback();
            return res.status(400).json({ error: 'Only valid, unused tickets can be transferred.' });
        }

        const [recipients] = await connection.query(
            `SELECT user_id AS id, full_name, email, phone_number
             FROM Users
             WHERE (? <> '' AND LOWER(email) = LOWER(?))
                OR (? <> '' AND RIGHT(REPLACE(phone_number, '+', ''), 9) = ?)
             LIMIT 1`,
            [emailIdentifier, emailIdentifier, phoneDigits, phoneDigits]
        );
        const recipient = recipients[0];
        if (!recipient) {
            await connection.rollback();
            return res.status(404).json({
                error: 'No Twende Events account found for that email or phone number. Ask your friend to sign up first!'
            });
        }
        if (Number(recipient.id) === senderId) {
            await connection.rollback();
            return res.status(400).json({ error: 'You already own this ticket.' });
        }

        const newTicketCode = randomUUID();
        const [updateResult] = await connection.query(
            `UPDATE Purchased_Tickets
             SET user_id = ?, ticket_code = ?, qr_code_data = ?
             WHERE ticket_id = ? AND LOWER(status) = 'valid'`,
            [recipient.id, newTicketCode, newTicketCode, ticketId]
        );
        if (!updateResult.affectedRows) {
            await connection.rollback();
            return res.status(400).json({ error: 'This ticket is no longer available to transfer.' });
        }
        await connection.query(
            `UPDATE Tickets SET user_id = ?, ticket_code = ?, is_scanned = 0 WHERE ticket_code = ?`,
            [recipient.id, newTicketCode, ticket.ticket_code]
        );
        await connection.commit();
        return res.status(200).json({
            success: true,
            message: `Ticket transferred successfully to ${recipient.full_name}`,
            recipientName: recipient.full_name
        });
    } catch (error) {
        await connection.rollback();
        console.error('Error transferring ticket:', error);
        return res.status(500).json({ error: 'Could not transfer this ticket right now.' });
    } finally {
        connection.release();
    }
});

app.get('/api/user/dashboard', authenticateUser, async (req, res) => {
    try {
        await reconcilePendingOrdersForUser(req.user);
        const userId = req.authUser.user_id;
        const [userRows] = await pool.query(
            `SELECT user_id, full_name, email, phone_number FROM Users WHERE user_id = ? LIMIT 1`,
            [userId]
        );
        if (!userRows.length) return res.status(404).json({ error: 'User account not found.' });
        const account = userRows[0];
        const phoneDigits = lastNinePhoneDigits(account.phone_number);

        const [tickets] = await pool.query(
            `SELECT pt.ticket_id, pt.ticket_code, pt.status, pt.purchase_date,
                    COALESCE(NULLIF(u.full_name, ''), NULLIF(o.attendee_name, ''), pt.attendee_name, 'Guest Attendee') AS attendee_name,
                    COALESCE(e.event_id, o.event_id, pt.event_id) AS event_id,
                    COALESCE(e.title, o.event_title_snapshot, pt.event_title_snapshot, 'Archived Event') AS event_title,
                    e.start_time AS event_date, TIME(e.start_time) AS event_time,
                    e.venue, e.city AS location, e.poster_url,
                    COALESCE(NULLIF(tt.tier_name, ''), NULLIF(o.tier_name_snapshot, ''), 'General') AS tier_name,
                    o.mpesa_receipt_number,
                    CASE WHEN LOWER(COALESCE(pt.status, '')) = 'used' OR COALESCE(t.is_scanned, 0) = 1 THEN 'used' ELSE 'valid' END AS ticket_status
             FROM Purchased_Tickets pt
             LEFT JOIN Tickets t ON t.ticket_code = pt.ticket_code
             LEFT JOIN Orders o ON o.order_id = COALESCE(t.order_id, pt.order_id)
             LEFT JOIN Users u ON u.user_id = COALESCE(pt.user_id, o.user_id)
             LEFT JOIN Events e ON e.event_id = COALESCE(pt.event_id, o.event_id)
             LEFT JOIN Ticket_Tiers tt ON tt.tier_id = COALESCE(pt.tier_id, t.tier_id, o.tier_id)
             WHERE pt.user_id = ?
                OR (pt.user_id IS NULL AND (o.user_id = ? OR LOWER(o.attendee_email) = LOWER(?)
                    OR (o.user_id IS NULL AND ? <> '' AND RIGHT(REPLACE(COALESCE(NULLIF(o.phone_number, ''), o.checkout_phone), '+', ''), 9) = ?)))
             ORDER BY pt.purchase_date DESC, pt.ticket_id DESC`,
            [userId, userId, account.email, phoneDigits, phoneDigits]
        );
        const [orders] = await pool.query(
            `SELECT o.order_id, o.event_id,
                    COALESCE(e.title, o.event_title_snapshot, 'Archived Event') AS event_title,
                    COALESCE(NULLIF(tt.tier_name, ''), NULLIF(o.tier_name_snapshot, ''), 'General') AS tier_name,
                    o.quantity, o.total_amount, COALESCE(NULLIF(o.phone_number, ''), NULLIF(o.checkout_phone, ''), u.phone_number, 'N/A') AS phone_number,
                    o.mpesa_receipt_number, o.payment_status, o.external_reference, o.created_at
             FROM Orders o
             LEFT JOIN Events e ON e.event_id = o.event_id
             LEFT JOIN Ticket_Tiers tt ON tt.tier_id = o.tier_id
             LEFT JOIN Users u ON u.user_id = o.user_id
             WHERE o.user_id = ? OR (? <> '' AND RIGHT(REPLACE(COALESCE(NULLIF(o.phone_number, ''), o.checkout_phone), '+', ''), 9) = ?)
             ORDER BY o.created_at DESC, o.order_id DESC`,
            [userId, phoneDigits, phoneDigits]
        );
        const [savedEvents] = await pool.query(
            `SELECT se.id AS saved_event_id, se.event_id, se.created_at,
                    e.title, e.category, e.start_time AS event_date, TIME(e.start_time) AS event_time,
                    e.venue, e.city AS location, e.poster_url
             FROM Saved_Events se
             LEFT JOIN Events e ON e.event_id = se.event_id
             WHERE se.user_id = ?
             ORDER BY se.created_at DESC`,
            [userId]
        );

        return res.status(200).json({
            user: { id: account.user_id, full_name: account.full_name, email: account.email, phone_number: account.phone_number },
            tickets,
            orders,
            savedEvents
        });
    } catch (error) {
        console.error('Error loading attendee dashboard:', error);
        return res.status(500).json({ error: 'Failed to load your dashboard.' });
    }
});

app.put('/api/user/profile', authenticateUser, async (req, res) => {
    const fullName = String(req.body?.full_name || '').trim();
    const phoneInput = String(req.body?.phone_number || '').trim();
    if (!fullName) return res.status(400).json({ error: 'Full name is required.' });
    let phoneNumber;
    try { phoneNumber = normalizeKenyanPhone(phoneInput); }
    catch (_) { return res.status(400).json({ error: 'Enter a valid Kenyan phone number: 07XXXXXXXX, 01XXXXXXXX, or +254XXXXXXXXX.' }); }

    try {
        const userId = req.authUser.user_id;
        await pool.query(
            `UPDATE Users SET full_name = ?, phone_number = ? WHERE user_id = ?`,
            [fullName, phoneNumber, userId]
        );
        const [rows] = await pool.query(
            `SELECT user_id, full_name, email, phone_number FROM Users WHERE user_id = ? LIMIT 1`,
            [userId]
        );
        if (!rows.length) return res.status(404).json({ error: 'User account not found.' });
        const row = rows[0];
        return res.status(200).json({ success: true, user: { id: row.user_id, user_id: row.user_id, full_name: row.full_name, email: row.email, phone_number: row.phone_number } });
    } catch (error) {
        console.error('Error updating attendee profile:', error);
        return res.status(500).json({ error: 'Could not update your profile.' });
    }
});

app.post('/api/user/saved-events/:eventId', authenticateUser, async (req, res) => {
    const eventId = Number(req.params.eventId);
    if (!Number.isSafeInteger(eventId) || eventId < 1) return res.status(400).json({ error: 'Invalid event ID.' });
    try {
        const [events] = await pool.query(`SELECT event_id FROM Events WHERE event_id = ? LIMIT 1`, [eventId]);
        if (!events.length) return res.status(404).json({ error: 'Event not found.' });
        await pool.query(`INSERT IGNORE INTO Saved_Events (user_id, event_id) VALUES (?, ?)`, [req.authUser.user_id, eventId]);
        return res.status(200).json({ success: true, saved: true, event_id: eventId });
    } catch (error) {
        console.error('Error saving event:', error);
        return res.status(500).json({ error: 'Could not save this event.' });
    }
});

app.get('/api/user/saved-events', authenticateUser, async (req, res) => {
    try {
        const [rows] = await pool.query(
            `SELECT event_id FROM Saved_Events WHERE user_id = ? ORDER BY created_at DESC`,
            [req.authUser.user_id]
        );
        return res.status(200).json(rows);
    } catch (error) {
        console.error('Error loading saved event IDs:', error);
        return res.status(500).json({ error: 'Could not load saved events.' });
    }
});

app.delete('/api/user/saved-events/:eventId', authenticateUser, async (req, res) => {
    const eventId = Number(req.params.eventId);
    if (!Number.isSafeInteger(eventId) || eventId < 1) return res.status(400).json({ error: 'Invalid event ID.' });
    try {
        await pool.query(`DELETE FROM Saved_Events WHERE user_id = ? AND event_id = ?`, [req.authUser.user_id, eventId]);
        return res.status(200).json({ success: true, saved: false, event_id: eventId });
    } catch (error) {
        console.error('Error removing saved event:', error);
        return res.status(500).json({ error: 'Could not remove this saved event.' });
    }
});

// 2. Fetch a user's purchased tickets (legacy route retained for older clients).
app.get('/api/user/tickets/:userId', authenticateUser, async (req, res) => {
    try {
        const userId = req.authUser.user_id;
        if (Number(req.params.userId) !== userId) {
            return res.status(403).json({ error: 'You can only view tickets for your signed-in account.' });
        }
        await reconcilePendingOrdersForUser(req.user);
        const [accountRows] = await pool.query(`SELECT phone_number FROM Users WHERE user_id = ? LIMIT 1`, [userId]);
        const email = req.authUser.email;
        const phoneDigits = lastNinePhoneDigits(accountRows[0]?.phone_number);
        const [tickets] = await pool.query(
            `SELECT pt.ticket_code,
                    CASE WHEN LOWER(COALESCE(pt.status, '')) = 'used' OR COALESCE(t.is_scanned, 0) = 1 THEN 'used' ELSE 'valid' END AS status,
                    COALESCE(pt.purchase_date, o.created_at) AS purchased_at,
                    COALESCE(NULLIF(pt.attendee_name, ''), NULLIF(o.attendee_name, ''), u.full_name) AS attendee_name,
                    COALESCE(e.title, o.event_title_snapshot, pt.event_title_snapshot, 'Archived Event') AS title,
                    e.start_time,
                    e.venue,
                    e.poster_url,
                    COALESCE(NULLIF(tt.tier_name, ''), NULLIF(o.tier_name_snapshot, ''), 'General') AS tier_name
             FROM Purchased_Tickets pt
             LEFT JOIN Events e ON pt.event_id = e.event_id
             LEFT JOIN Tickets t ON t.ticket_code = pt.ticket_code
             LEFT JOIN Orders o ON o.order_id = COALESCE(t.order_id, pt.order_id)
             LEFT JOIN Users u ON u.user_id = COALESCE(pt.user_id, o.user_id)
             LEFT JOIN Ticket_Tiers tt ON tt.tier_id = COALESCE(t.tier_id, pt.tier_id)
             WHERE pt.user_id = ?
                OR o.user_id = ?
                OR LOWER(o.attendee_email) = LOWER(?)
                OR (o.user_id IS NULL AND RIGHT(REPLACE(COALESCE(NULLIF(o.phone_number, ''), o.checkout_phone), '+', ''), 9) = ?)
             ORDER BY pt.purchase_date DESC, pt.ticket_id DESC`,
            [userId, userId, email, phoneDigits || '__NO_PHONE_MATCH__']
        );
        res.status(200).json(tickets);
    } catch (error) {
        console.error('Error fetching tickets:', error);
        res.status(500).json({ error: 'Failed to load tickets' });
    }
});
async function startServer() {
    try {
        await ensurePaymentSchema();
        app.listen(PORT, () => {
            console.log(`🚀 Server running on http://localhost:${PORT}`);
        });
    } catch (error) {
        console.error('Payment schema migration failed; server was not started:', error);
        process.exitCode = 1;
        await pool.end().catch(() => {});
    }
}

startServer();
