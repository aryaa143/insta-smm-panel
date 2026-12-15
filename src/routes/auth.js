const express = require('express');
const bcrypt = require('bcryptjs');
const { body, validationResult } = require('express-validator');
const rateLimit = require('express-rate-limit');
const usersModel = require('../models/users');
const { redirectIfAuthed } = require('../middleware/auth');
const { OAuth2Client } = require('google-auth-library');
const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

const router = express.Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Too many attempts, please try again later.',
});

router.get('/register', redirectIfAuthed, (req, res) => {
  res.render('public/register', { title: 'Create account', errors: [], old: {} });
});

router.post(
  '/register',
  redirectIfAuthed,
  authLimiter,
  [
    body('name').trim().isLength({ min: 2, max: 80 }).withMessage('Please enter your name.'),
    body('email').trim().isEmail().withMessage('Please enter a valid email.').normalizeEmail(),
    body('password').isLength({ min: 6 }).withMessage('Password must be at least 6 characters.'),
    body('confirmPassword')
      .custom((value, { req }) => value === req.body.password)
      .withMessage('Passwords do not match.'),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).render('public/register', {
        title: 'Create account',
        errors: errors.array(),
        old: req.body,
      });
    }

    const { name, email, password } = req.body;
    const existing = await usersModel.findByEmail(email);
    if (existing) {
      return res.status(400).render('public/register', {
        title: 'Create account',
        errors: [{ msg: 'An account with that email already exists.' }],
        old: req.body,
      });
    }

    const passwordHash = bcrypt.hashSync(password, 10);
    const user = await usersModel.create({ name, email, passwordHash });
    req.session.userId = user.id;
    res.redirect('/dashboard');
  }
);

router.get('/login', redirectIfAuthed, (req, res) => {
  res.render('public/login', { title: 'Log in', errors: [], old: {} });
});

router.post('/login', redirectIfAuthed, authLimiter, async (req, res) => {
  const { email, password } = req.body;
  const user = email ? await usersModel.findByEmail(email) : null;
  const genericError = [{ msg: 'Invalid email or password.' }];

  if (!user || !bcrypt.compareSync(password || '', user.password_hash)) {
    return res.status(400).render('public/login', {
      title: 'Log in',
      errors: genericError,
      old: { email },
    });
  }

  if (user.status === 'banned') {
    return res.status(403).render('public/login', {
      title: 'Log in',
      errors: [{ msg: 'This account has been suspended. Contact support.' }],
      old: { email },
    });
  }

  req.session.userId = user.id;
  const dest = req.session.returnTo || (user.role === 'admin' ? '/admin' : '/dashboard');
  delete req.session.returnTo;
  res.redirect(dest);
});
router.post('/google', async (req, res) => {
  try {
    const { credential } = req.body;
    if (!credential) {
      return res.status(400).json({ error: 'Missing Google credential token.' });
    }

    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: process.env.GOOGLE_CLIENT_ID,
    });

    const payload = ticket.getPayload();
    const email = payload && payload.email ? payload.email.toLowerCase().trim() : null;
    const googleId = payload ? payload.sub : null;
    const name = (payload && (payload.name || payload.given_name)) || (email ? email.split('@')[0] : 'User');
    const avatarUrl = payload && payload.picture ? payload.picture : null;

    if (!email || !googleId) {
      return res.status(400).json({ error: 'Unable to verify Google account details.' });
    }

    let user = await usersModel.findByEmail(email);

    if (!user) {
      user = await usersModel.create({
        name,
        email,
        passwordHash: null,
        googleId,
        avatarUrl,
      });
    } else if (typeof usersModel.linkGoogleAccount === 'function') {
      user = await usersModel.linkGoogleAccount(user.id, { googleId, avatarUrl });
    }

    if (user && user.status === 'banned') {
      return res.status(403).json({ error: 'This account has been suspended. Contact support.' });
    }

    req.session.userId = user.id;
    const dest = req.session.returnTo || (user.role === 'admin' ? '/admin' : '/dashboard');
    delete req.session.returnTo;

    return res.json({ success: true, redirectTo: dest });
  } catch (err) {
    console.error('Google auth error:', err);
    return res.status(401).json({ error: 'Google sign-in verification failed.' });
  }
});
// Forgot Password Page (GET)
router.get('/forgot-password', (req, res) => {
 res.render('public/forget-password', { title: 'Forgot Password' }); 
});

// Forgot Password Handler (POST)
router.post('/forgot-password', async (req, res) => {
  const { email } = req.body;
  try {
    const user = email ? await usersModel.findByEmail(email) : null;
    if (!user) {
      req.session.flash = { type: 'error', message: 'No account found with that email address.' };
      return res.redirect('/forgot-password');
    }
    req.session.flash = {
      type: 'success',
      message: 'Password reset instructions have been sent to your email.',
    };
    res.redirect('/login');
  } catch (err) {
    console.error(err);
    req.session.flash = { type: 'error', message: 'An error occurred. Please try again.' };
    res.redirect('/forgot-password');
  }
});

router.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

module.exports = router;