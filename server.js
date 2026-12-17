require('dotenv').config();
const express = require('express');
const path = require('path');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const { rateLimit } = require('express-rate-limit');
const { getDbConfig } = require('./db/config');

const dbUrl = process.env.DATABASE_URL || 'NOT SET';
console.log('DATABASE_URL host:', dbUrl.replace(/\/\/.*@/, '//***@'));

// Secret hygiene — warn loudly but do not crash (prod secret rotation is operator-controlled).
if (!process.env.ADMIN_SECRET) {
    console.warn('[security] ADMIN_SECRET is not set — the admin surface will reject all requests until it is configured.');
} else if (process.env.ADMIN_SECRET.length < 16) {
    console.warn(`[security] ADMIN_SECRET is only ${process.env.ADMIN_SECRET.length} chars. Use a 16+ char random value: node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`);
}
if (process.env.OVERLAY_API_KEY && process.env.OVERLAY_API_KEY.length < 16) {
    console.warn(`[security] OVERLAY_API_KEY is only ${process.env.OVERLAY_API_KEY.length} chars; consider a longer random value.`);
}
if (!process.env.MCP_API_TOKEN) {
    console.warn('[security] MCP_API_TOKEN is not set — /mcp will reject all requests. Unset it deliberately to disable the MCP connector.');
} else if (process.env.MCP_API_TOKEN.length < 24) {
    console.warn(`[security] MCP_API_TOKEN is only ${process.env.MCP_API_TOKEN.length} chars. Use a 24+ char random value.`);
}

const pool = require('./db/pool');

const indexRoutes = require('./routes/index');
const playerRoutes = require('./routes/player');
const adminRoutes = require('./routes/admin');
const apiRoutes = require('./routes/api');
const raffleRoutes = require('./routes/raffle');
const mcpRoutes = require('./mcp');
const adminLimiter = require('./middleware/admin-limit');
const { refreshCharacters, repairPlaceholderCharacters } = require('./sync/characters');

const app = express();
const PORT = process.env.PORT || 3000;

// Behind the DigitalOcean App Platform edge proxy (1 hop). Required for correct
// req.ip (rate-limit keying) and req.secure (secure cookies). Do NOT use `true`.
app.set('trust proxy', 1);

// lvbattleleague.com is the canonical host. Send www there permanently, keeping
// the path and query. The target is hardcoded, never built from the Host header.
const CANONICAL_ORIGIN = 'https://lvbattleleague.com';
app.use((req, res, next) => {
    if (req.hostname.toLowerCase() === 'www.lvbattleleague.com') {
        return res.redirect(301, CANONICAL_ORIGIN + req.originalUrl);
    }
    next();
});

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Security headers first, so they cover every response (static + rendered + API).
// CORP must be cross-origin so the OBS browser-source overlay can fetch /api JSON.
app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: {
        directives: {
            // Character icons on player pages come from start.gg's image CDN.
            // Every other directive stays at helmet's default (self only).
            'img-src': ["'self'", 'data:', 'https://images.start.gg'],
        },
    },
}));

// Global volumetric rate limit (public pages + admin), keyed on the real client IP.
app.use(rateLimit({
    windowMs: 60 * 1000,
    limit: 120,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
}));

app.use('/api', (req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

app.use(express.json({ limit: '32kb' }));
app.use(express.urlencoded({ extended: true, limit: '32kb' }));
app.use(cookieParser(process.env.ADMIN_SECRET));
app.use(express.static(path.join(__dirname, 'public')));

app.use('/', indexRoutes);
app.use('/player', playerRoutes);
app.use('/admin', adminLimiter, adminRoutes);
app.use('/raffle', raffleRoutes);
app.use('/mcp', mcpRoutes);
app.use('/api', apiRoutes);

// 404 — after all routes.
app.use((req, res) => {
    res.status(404).json({ error: 'Not found' });
});

// Global error handler — MUST be last and have 4 args. Logs full detail
// server-side; returns generic 5xx (no internal/DB error text) to clients.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
    console.error(err);
    if (res.headersSent) return next(err);
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Payload too large' });
    const status = err.status || err.statusCode || 500;
    res.status(status).json({ error: status < 500 ? err.message : 'Internal server error' });
});

async function start() {
    try {
        console.log('Running database migrations...');
        const { runner: migrate } = await import('node-pg-migrate');
        await migrate({
            databaseUrl: getDbConfig(),
            migrationsTable: 'pgmigrations',
            dir: path.join(__dirname, 'migrations'),
            direction: 'up',
            log: msg => console.log('[migrate]', msg),
        });
        console.log('Migrations complete.');
    } catch (err) {
        console.error('Migration failed:', err.message);
        process.exit(1);
    }

    app.listen(PORT, () => {
        console.log(`LV Battle League running on port ${PORT}`);
    });

    // Learn new DLC characters from start.gg in the background so icons and
    // names on player pages are current without a sync. Skipped when no token.
    refreshCharacters()
        .then(result => (result.refreshed ? repairPlaceholderCharacters() : null))
        .catch(err => console.warn(`Character roster refresh failed, using built-in list: ${err.message}`));
}

start();
