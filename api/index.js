const { app, connectDatabase } = require('../server');

module.exports = async (req, res) => {
  const requestPath = (req.url || '').split('?')[0];
  const publicPaths = ['/', '/favicon.ico', '/favicon.png', '/api/health'];

  if (req.method === 'OPTIONS' || publicPaths.includes(requestPath)) {
    return app(req, res);
  }

  try {
    await connectDatabase();
    return app(req, res);
  } catch (error) {
    console.error('Serverless request failed:', error.message);
    return res.status(503).json({
      error: 'Database unavailable',
    });
  }
};