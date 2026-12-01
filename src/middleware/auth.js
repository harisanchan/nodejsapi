const jwt = require('jsonwebtoken');

function secret() {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET is not set');
  return s;
}

function signToken(payload, expiresIn) {
  return jwt.sign(payload, secret(), { expiresIn });
}

// Requires "Authorization: Bearer <token>". `stage` restricts which token kind
// is accepted: 'login' (after password check, before company selection) or
// 'session' (after a company is selected).
function requireAuth(stage) {
  return (req, res, next) => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) {
      return res.status(401).json({ success: false, message: 'Missing bearer token' });
    }
    try {
      const claims = jwt.verify(token, secret());
      if (stage && claims.stage !== stage) {
        return res.status(403).json({ success: false, message: `A ${stage} token is required` });
      }
      req.user = claims;
      next();
    } catch (err) {
      res.status(401).json({ success: false, message: 'Invalid or expired token' });
    }
  };
}

module.exports = { signToken, requireAuth };
