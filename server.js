const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const dotenv = require('dotenv');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');

// Load environment variables
dotenv.config();

// Import routes
const authRoutes = require('./routes/auth');
const skillRoutes = require('./routes/skills');
const resourceRoutes = require('./routes/resources');
const bookmarkRoutes = require('./routes/bookmarks');
const adminRoutes = require('./routes/admin');

// Configuration
const normalizeOrigin = (origin = '') => origin.trim().replace(/\/+$/, '').toLowerCase();

const parseAllowedOrigins = (value) => {
  if (!value) return [];
  return value.split(',').map(normalizeOrigin).filter(Boolean);
};

const CONFIG = {
  PORT: process.env.PORT || 5000,
  NODE_ENV: process.env.NODE_ENV || (process.env.VERCEL ? 'production' : 'development'),
  MONGODB_URI: process.env.MONGODB_URI || 'mongodb://localhost:27017/skill-enhancement',
  ALLOWED_ORIGINS: parseAllowedOrigins(process.env.ALLOWED_ORIGINS),
  RATE_LIMIT_WINDOW: 15 * 60 * 1000, // 15 minutes
  RATE_LIMIT_MAX: 100, // requests per window
};

const isOriginAllowed = (origin, configuredOrigins) => {
  if (!origin) return true;
  if (CONFIG.NODE_ENV === 'development') return true;

  const normalized = normalizeOrigin(origin);
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(normalized)) {
    return true;
  }

  // Allow project Vercel deployments and previews automatically
  if (/^https:\/\/skill-enhancement-platform[\w-]*\.vercel\.app$/i.test(normalized)) {
    return true;
  }

  // If ALLOWED_ORIGINS is not configured, reflect origin instead of blocking deployed frontends
  if (configuredOrigins.length === 0 || configuredOrigins.includes('*')) {
    return true;
  }

  return configuredOrigins.some((allowed) => {
    if (allowed === normalized) return true;
    if (allowed.includes('*')) {
      const escaped = allowed.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      return new RegExp(`^${escaped}$`, 'i').test(normalized);
    }
    return false;
  });
};

// Initialize Express app
const app = express();
app.set('trust proxy', 1);

// ============================================================================
// Security Middleware
// ============================================================================

// Helmet for security headers
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
  contentSecurityPolicy: false,
}));

// CORS configuration
const corsOptions = {
  origin: (origin, callback) => {
    if (isOriginAllowed(origin, CONFIG.ALLOWED_ORIGINS)) {
      callback(null, true);
    } else {
      callback(null, false);
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  optionsSuccessStatus: 200,
};
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

// Rate limiting
const limiter = rateLimit({
  windowMs: CONFIG.RATE_LIMIT_WINDOW,
  max: CONFIG.RATE_LIMIT_MAX,
  message: { 
    error: 'Too many requests from this IP, please try again later.' 
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => CONFIG.NODE_ENV === 'development', // Skip in development
});
app.use('/api/', limiter);

// ============================================================================
// General Middleware
// ============================================================================

// Compression for responses
app.use(compression());

// Body parsing
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Request logging middleware
app.use((req, res, next) => {
  const start = Date.now();
  
  res.on('finish', () => {
    const duration = Date.now() - start;
    const logMessage = `${req.method} ${req.originalUrl} ${res.statusCode} - ${duration}ms`;
    
    if (res.statusCode >= 400) {
      console.error(`❌ ${logMessage}`);
    } else if (CONFIG.NODE_ENV === 'development') {
      console.log(`📝 ${logMessage}`);
    }
  });
  
  next();
});

// ============================================================================
// Database Connection
// ============================================================================

let databaseConnectionPromise;

const connectDatabase = async () => {
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  const isRemoteDeployment = CONFIG.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
  if (isRemoteDeployment &&
      (!process.env.MONGODB_URI || CONFIG.MONGODB_URI.includes('localhost'))) {
    throw new Error('MONGODB_URI must be set to a remote MongoDB Atlas connection in production');
  }

  if (databaseConnectionPromise) {
    return databaseConnectionPromise;
  }

  databaseConnectionPromise = mongoose.connect(CONFIG.MONGODB_URI, {
    serverSelectionTimeoutMS: 10000,
    connectTimeoutMS: 10000,
    maxPoolSize: 10,
    tls: CONFIG.MONGODB_URI.startsWith('mongodb+srv://'),
  }).then(() => {
    console.log('✅ MongoDB connected successfully');
    console.log(`📊 Database: ${mongoose.connection.name}`);
    return mongoose.connection;
  }).catch((error) => {
    databaseConnectionPromise = undefined;
    console.error('❌ MongoDB connection error:', error.message);
    throw error;
  });

  try {
    return await databaseConnectionPromise;
  } catch (error) {
    throw error;
  }
};

// Handle MongoDB connection events
mongoose.connection.on('disconnected', () => {
  databaseConnectionPromise = undefined;
  console.warn('⚠️  MongoDB disconnected');
});

mongoose.connection.on('error', (err) => {
  databaseConnectionPromise = undefined;
  console.error('❌ MongoDB error:', err.message);
});

mongoose.connection.on('reconnected', () => {
  console.log('✅ MongoDB reconnected');
});

// Ensure database connection before DB-backed routes (runs AFTER CORS middleware)
const ensureDatabase = async (req, res, next) => {
  if (req.method === 'OPTIONS' || req.originalUrl.startsWith('/api/auth/config')) {
    return next();
  }

  try {
    await connectDatabase();
    next();
  } catch (error) {
    console.error('Database connection failed:', error.message);
    res.status(503).json({
      success: false,
      error: 'Database unavailable',
      message: 'Database connection failed. Verify MONGODB_URI and database network access on the backend deployment.',
    });
  }
};

// ============================================================================
// API Routes
// ============================================================================

// Health check endpoint
app.get('/api/health', async (req, res) => {
  let databaseError = null;
  if (mongoose.connection.readyState !== 1) {
    try {
      await connectDatabase();
    } catch (error) {
      databaseError = error.message;
    }
  }

  const isDbConnected = mongoose.connection.readyState === 1;
  const healthCheck = {
    status: isDbConnected ? 'OK' : 'DEGRADED',
    message: 'Skill Enhancement API is running',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    environment: CONFIG.NODE_ENV,
    database: isDbConnected ? 'connected' : 'disconnected',
    mongoUriConfigured: Boolean(process.env.MONGODB_URI && !process.env.MONGODB_URI.includes('localhost')),
    jwtSecretConfigured: Boolean(process.env.JWT_SECRET),
    googleAuthConfigured: Boolean(process.env.GOOGLE_CLIENT_ID),
    ...(databaseError ? { databaseError } : {}),
  };

  res.json(healthCheck);
});

// API info endpoint
app.get('/', (req, res) => {
  res.json({
    name: 'Skill Enhancement Platform API',
    status: 'active',
    api: '/api',
    health: '/api/health',
  });
});

app.get('/api', (req, res) => {
  res.json({
    name: 'Skill Enhancement Platform API',
    version: '1.0.0',
    status: 'active',
    endpoints: {
      auth: '/api/auth',
      skills: '/api/skills',
      resources: '/api/resources',
      bookmarks: '/api/bookmarks',
      admin: '/api/admin',
      health: '/api/health',
    },
  });
});

// Mount API routes (after CORS + DB connection check)
app.use('/api/auth', ensureDatabase, authRoutes);
app.use('/api/skills', ensureDatabase, skillRoutes);
app.use('/api/resources', ensureDatabase, resourceRoutes);
app.use('/api/bookmarks', ensureDatabase, bookmarkRoutes);
app.use('/api/admin', ensureDatabase, adminRoutes);

// ============================================================================
// Error Handling
// ============================================================================

// 404 handler - must be before error handler
app.use((req, res, next) => {
  res.status(404).json({
    error: 'Not Found',
    message: `Cannot ${req.method} ${req.originalUrl}`,
    path: req.originalUrl,
  });
});

// Global error handler
app.use((err, req, res, next) => {
  // Log error
  console.error('❌ Error:', err.message);
  if (CONFIG.NODE_ENV === 'development') {
    console.error(err.stack);
  }

  // Handle specific error types
  let statusCode = err.status || err.statusCode || 500;
  let message = err.message || 'Internal Server Error';

  // Mongoose validation error
  if (err.name === 'ValidationError') {
    statusCode = 400;
    message = Object.values(err.errors)
      .map(e => e.message)
      .join(', ');
  }

  // Mongoose duplicate key error
  if (err.code === 11000) {
    statusCode = 409;
    const field = Object.keys(err.keyPattern)[0];
    message = `${field} already exists`;
  }

  // JWT errors
  if (err.name === 'JsonWebTokenError') {
    statusCode = 401;
    message = 'Invalid token';
  }

  if (err.name === 'TokenExpiredError') {
    statusCode = 401;
    message = 'Token expired';
  }

  // Mongoose CastError
  if (err.name === 'CastError') {
    statusCode = 400;
    message = `Invalid ${err.path}: ${err.value}`;
  }

  // Send error response
  res.status(statusCode).json({
    error: message,
    ...(CONFIG.NODE_ENV === 'development' && { 
      stack: err.stack,
      details: err 
    }),
  });
});

// ============================================================================
// Server Initialization
// ============================================================================

const startServer = async () => {
  try {
    // Connect to database first
    await connectDatabase();

    // Start server
    const server = app.listen(CONFIG.PORT, () => {
      console.log('\n' + '='.repeat(50));
      console.log('🚀 Skill Enhancement Platform API');
      console.log('='.repeat(50));
      console.log(`📡 Server: http://localhost:${CONFIG.PORT}`);
      console.log(`🌍 Environment: ${CONFIG.NODE_ENV}`);
      console.log(`📋 API Docs: http://localhost:${CONFIG.PORT}/api`);
      console.log(`💚 Health Check: http://localhost:${CONFIG.PORT}/api/health`);
      console.log('='.repeat(50) + '\n');
    });

    // Graceful shutdown
    const gracefulShutdown = async (signal) => {
      console.log(`\n⚠️  ${signal} received. Starting graceful shutdown...`);
      
      server.close(async () => {
        console.log('🔌 HTTP server closed');
        
        try {
          await mongoose.connection.close();
          console.log('🔌 Database connection closed');
          console.log('✅ Graceful shutdown completed');
          process.exit(0);
        } catch (err) {
          console.error('❌ Error during shutdown:', err);
          process.exit(1);
        }
      });

      // Force shutdown after 10 seconds
      setTimeout(() => {
        console.error('⚠️  Forced shutdown after timeout');
        process.exit(1);
      }, 10000);
    };

    // Handle shutdown signals
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));

  } catch (error) {
    console.error('❌ Failed to start server:', error.message);
    process.exit(1);
  }
};

// Start the application when run directly. Vercel imports the app as a handler.
if (require.main === module) {
  process.on('uncaughtException', (error) => {
    console.error('❌ Uncaught Exception:', error);
    process.exit(1);
  });

  process.on('unhandledRejection', (reason, promise) => {
    console.error('❌ Unhandled Rejection at:', promise, 'reason:', reason);
    process.exit(1);
  });

  startServer();
}

module.exports = app;
module.exports.app = app;
module.exports.connectDatabase = connectDatabase;