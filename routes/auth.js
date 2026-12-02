const crypto = require('crypto');
const https = require('https');
const express = require('express');
const jwt = require('jsonwebtoken');
const { body, validationResult } = require('express-validator');
const User = require('../models/User');
const { authenticate, getJwtSecret } = require('../middleware/auth');

const router = express.Router();

// Constants
const TOKEN_EXPIRY = '30d';
const MIN_PASSWORD_LENGTH = 8;
const VALID_CATEGORIES = ['children', 'students', 'senior_citizens'];
const GOOGLE_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo';
const GOOGLE_TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

let cachedGoogleCerts = { keys: [], expiresAt: 0 };

const getConfiguredGoogleClientIds = () => {
  const raw = process.env.GOOGLE_CLIENT_ID || process.env.REACT_APP_GOOGLE_CLIENT_ID || '';
  return raw
    .split(',')
    .map(id => id.trim())
    .filter(Boolean);
};

const fetchJson = (url, headers = {}) => {
  if (typeof fetch === 'function') {
    return fetch(url, { headers }).then(async (response) => {
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const err = new Error(data.error_description || data.error || `HTTP ${response.status}`);
        err.status = response.status;
        throw err;
      }
      return { data, headers: response.headers };
    });
  }

  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers }, (res) => {
      let rawBody = '';
      res.on('data', chunk => { rawBody += chunk; });
      res.on('end', () => {
        let data = {};
        try {
          data = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          data = {};
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ data, headers: { get: (k) => res.headers[k.toLowerCase()] } });
        } else {
          const err = new Error(data.error_description || data.error || `HTTP ${res.statusCode}`);
          err.status = res.statusCode;
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(10000, () => {
      req.destroy(new Error('Google verification request timed out'));
    });
  });
};

const getGoogleJwk = async (kid) => {
  const now = Date.now();
  if (cachedGoogleCerts.keys.length > 0 && cachedGoogleCerts.expiresAt > now) {
    const cachedKey = cachedGoogleCerts.keys.find(k => k.kid === kid);
    if (cachedKey) return cachedKey;
  }

  const { data, headers } = await fetchJson(GOOGLE_CERTS_URL);
  const keys = Array.isArray(data?.keys) ? data.keys : [];
  const cacheControl = headers?.get ? headers.get('cache-control') || '' : '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const ttlMs = maxAgeMatch ? parseInt(maxAgeMatch[1], 10) * 1000 : 3600 * 1000;

  cachedGoogleCerts = {
    keys,
    expiresAt: Date.now() + ttlMs
  };

  return keys.find(k => k.kid === kid) || null;
};

const verifyGoogleCredential = async (credential) => {
  const decodedComplete = jwt.decode(credential, { complete: true });
  const kid = decodedComplete?.header?.kid;
  if (!kid) {
    throw new Error('Invalid Google ID token header');
  }

  const jwk = await getGoogleJwk(kid);
  if (!jwk) {
    throw new Error('Unable to find Google signing key');
  }

  const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const payload = jwt.verify(credential, publicKey, {
    algorithms: ['RS256'],
    issuer: GOOGLE_ISSUERS
  });

  const configuredClientIds = getConfiguredGoogleClientIds();
  if (configuredClientIds.length > 0 && !configuredClientIds.includes(payload.aud)) {
    throw new Error('Google token client ID mismatch');
  }

  if (!payload.sub || !payload.email || payload.email_verified !== true) {
    throw new Error('Google account email is not verified');
  }

  return {
    googleId: payload.sub,
    email: payload.email.toLowerCase(),
    name: payload.name || payload.email.split('@')[0],
    picture: payload.picture || ''
  };
};

const verifyGoogleAccessToken = async (accessToken) => {
  const configuredClientIds = getConfiguredGoogleClientIds();
  if (configuredClientIds.length > 0) {
    const { data: tokenInfo } = await fetchJson(
      `${GOOGLE_TOKENINFO_URL}?access_token=${encodeURIComponent(accessToken)}`
    );
    const tokenAud = tokenInfo.aud || tokenInfo.azp;
    if (!configuredClientIds.includes(tokenAud)) {
      throw new Error('Google access token client ID mismatch');
    }
  }

  const { data: profile } = await fetchJson(GOOGLE_USERINFO_URL, {
    Authorization: `Bearer ${accessToken}`
  });

  const isVerified = profile.email_verified === true || profile.email_verified === 'true';
  if (!profile.sub || !profile.email || !isVerified) {
    throw new Error('Google account email is not verified');
  }

  return {
    googleId: profile.sub,
    email: profile.email.toLowerCase(),
    name: profile.name || profile.email.split('@')[0],
    picture: profile.picture || ''
  };
};

// Validation middleware
const validateRegistration = [
  body('name')
    .trim()
    .notEmpty()
    .withMessage('Name is required')
    .isLength({ min: 2, max: 100 })
    .withMessage('Name must be between 2 and 100 characters'),
  body('email')
    .trim()
    .isEmail()
    .normalizeEmail({ gmail_remove_dots: false, gmail_remove_subaddress: false })
    .withMessage('Please provide a valid email'),
  body('password')
    .isLength({ min: MIN_PASSWORD_LENGTH })
    .withMessage(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`)
    .matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/)
    .withMessage('Password must contain at least one uppercase letter, one lowercase letter, and one number'),
  body('category')
    .optional()
    .isIn(VALID_CATEGORIES)
    .withMessage(`Category must be one of: ${VALID_CATEGORIES.join(', ')}`)
];

const validateLogin = [
  body('email')
    .trim()
    .isEmail()
    .normalizeEmail({ gmail_remove_dots: false, gmail_remove_subaddress: false })
    .withMessage('Please provide a valid email'),
  body('password')
    .notEmpty()
    .withMessage('Password is required')
];

const validateGoogleAuth = [
  body('credential')
    .optional()
    .isString()
    .trim()
    .notEmpty()
    .withMessage('Google credential must be a non-empty string'),
  body('accessToken')
    .optional()
    .isString()
    .trim()
    .notEmpty()
    .withMessage('Google access token must be a non-empty string'),
  body().custom((value) => {
    if (!value?.credential && !value?.accessToken) {
      throw new Error('Google authentication token is required');
    }
    return true;
  }),
  body('category')
    .optional()
    .isIn(VALID_CATEGORIES)
    .withMessage(`Category must be one of: ${VALID_CATEGORIES.join(', ')}`)
];

// Helper functions
const generateToken = (userId) => {
  return jwt.sign(
    { userId, type: 'access' },
    getJwtSecret(),
    { expiresIn: TOKEN_EXPIRY }
  );
};

const formatUserResponse = (user) => ({
  id: user._id,
  name: user.name,
  email: user.email,
  category: user.category,
  role: user.role,
  avatar: user.profile?.avatar || '',
  createdAt: user.createdAt
});

const handleValidationErrors = (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      success: false,
      errors: errors.array().map(err => ({
        field: err.path,
        message: err.msg
      }))
    });
  }
  return null;
};

// @route   GET /api/auth/config
// @desc    Public auth configuration (e.g., Google OAuth client ID)
// @access  Public
router.get('/config', (req, res) => {
  const clientIds = getConfiguredGoogleClientIds();
  res.json({
    success: true,
    googleClientId: clientIds[0] || ''
  });
});

// @route   POST /api/auth/register
// @desc    Register a new user
// @access  Public
router.post('/register', validateRegistration, async (req, res) => {
  try {
    // Check validation errors
    const validationError = handleValidationErrors(req, res);
    if (validationError) return;

    const { name, email, password, category } = req.body;

    // Check if user already exists
    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(409).json({
        success: false,
        message: 'An account with this email already exists'
      });
    }

    // Create new user
    const user = new User({
      name,
      email,
      password,
      category: category || 'students'
    });

    await user.save();

    // Generate token
    const token = generateToken(user._id);

    res.status(201).json({
      success: true,
      message: 'Registration successful',
      token,
      user: formatUserResponse(user)
    });
  } catch (error) {
    console.error('Registration error:', error);

    // Handle duplicate key error
    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        message: 'An account with this email already exists'
      });
    }

    res.status(500).json({
      success: false,
      message: error.message && error.message.includes('JWT_SECRET')
        ? error.message
        : 'Registration failed. Please try again later.'
    });
  }
});

// @route   POST /api/auth/login
// @desc    Login user
// @access  Public
router.post('/login', validateLogin, async (req, res) => {
  try {
    // Check validation errors
    const validationError = handleValidationErrors(req, res);
    if (validationError) return;

    const { email, password } = req.body;

    // Find user and include password for comparison
    const user = await User.findOne({ email }).select('+password');
    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email or password'
      });
    }

    // Check if user has a password (not Google-only account)
    if (!user.password) {
      return res.status(401).json({
        success: false,
        message: 'This account uses Google Sign-In. Please login with Google.'
      });
    }

    // Verify password
    const isPasswordValid = await user.comparePassword(password);
    if (!isPasswordValid) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email or password'
      });
    }

    // Generate token
    const token = generateToken(user._id);

    res.json({
      success: true,
      message: 'Login successful',
      token,
      user: formatUserResponse(user)
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({
      success: false,
      message: error.message && error.message.includes('JWT_SECRET')
        ? error.message
        : 'Login failed. Please try again later.'
    });
  }
});

// @route   POST /api/auth/google
// @desc    Google OAuth login/register
// @access  Public
router.post('/google', validateGoogleAuth, async (req, res) => {
  try {
    // Check validation errors
    const validationError = handleValidationErrors(req, res);
    if (validationError) return;

    const { credential, accessToken, category } = req.body;

    let googleProfile;
    try {
      googleProfile = credential
        ? await verifyGoogleCredential(credential)
        : await verifyGoogleAccessToken(accessToken);
    } catch (verifyError) {
      console.error('Google token verification failed:', verifyError.message);
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired Google sign-in token. Please try again.'
      });
    }

    const { googleId, email, name, picture } = googleProfile;

    // Find existing user by googleId or email
    let user = await User.findOne({ $or: [{ googleId }, { email }] });
    let isNewUser = false;

    if (user) {
      let updated = false;
      if (!user.googleId) {
        user.googleId = googleId;
        updated = true;
      }
      if (picture) {
        user.profile = user.profile || {};
        if (user.profile.avatar !== picture) {
          user.profile.avatar = picture;
          updated = true;
        }
      }
      if (user.security && !user.security.emailVerified) {
        user.security.emailVerified = true;
        user.security.emailVerifiedAt = new Date();
        updated = true;
      }
      if (updated) {
        await user.save();
      }
    } else {
      isNewUser = true;
      user = new User({
        name,
        email,
        googleId,
        category: category || 'students',
        profile: { avatar: picture || '' },
        security: {
          emailVerified: true,
          emailVerifiedAt: new Date()
        }
      });
      await user.save();
    }

    // Generate token
    const token = generateToken(user._id);

    res.status(isNewUser ? 201 : 200).json({
      success: true,
      message: isNewUser ? 'Account created successfully' : 'Login successful',
      isNewUser,
      token,
      user: formatUserResponse(user)
    });
  } catch (error) {
    console.error('Google auth error:', error);

    // Handle duplicate key error
    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        message: 'An account with this email already exists'
      });
    }

    res.status(500).json({
      success: false,
      message: error.message && error.message.includes('JWT_SECRET')
        ? error.message
        : 'Authentication failed. Please try again later.'
    });
  }
});

// @route   GET /api/auth/me
// @desc    Get current user
// @access  Private
router.get('/me', authenticate, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('-password');
    
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    res.json({
      success: true,
      user: formatUserResponse(user)
    });
  } catch (error) {
    console.error('Get user error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to retrieve user information'
    });
  }
});

// @route   POST /api/auth/refresh
// @desc    Refresh authentication token
// @access  Private
router.post('/refresh', authenticate, async (req, res) => {
  try {
    const token = generateToken(req.user._id);
    
    res.json({
      success: true,
      token
    });
  } catch (error) {
    console.error('Token refresh error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to refresh token'
    });
  }
});

// @route   POST /api/auth/logout
// @desc    Logout user (client-side token removal)
// @access  Private
router.post('/logout', authenticate, async (req, res) => {
  try {
    res.json({
      success: true,
      message: 'Logout successful'
    });
  } catch (error) {
    console.error('Logout error:', error);
    res.status(500).json({
      success: false,
      message: 'Logout failed'
    });
  }
});

module.exports = router;
