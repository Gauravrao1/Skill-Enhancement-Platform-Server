const { app, connectDatabase } = require('../server');

module.exports = async (req, res) => {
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