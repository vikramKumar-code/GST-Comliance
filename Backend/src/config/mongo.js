const mongoose = require('mongoose');
const { MONGO_URI } = require('./env');
const logger = require('../utils/logger');

const connectDB = async () => {
  try {
    const conn = await mongoose.connect(MONGO_URI);
    logger.info(`MongoDB connected: ${conn.connection.host}`);

    // Keep application-managed indexes aligned with their schemas.
    const modelsWithManagedIndexes = [
      require('../models/Workspace'),
      require('../models/User'),
      require('../models/Filing'),
      require('../models/Bill')
    ];

    for (const Model of modelsWithManagedIndexes) {
      try {
        await Model.syncIndexes();
      } catch (error) {
        logger.error(`Failed to synchronize ${Model.modelName} indexes; continuing startup`, {
          name: error.name,
          code: error.code
        });
      }
    }

    return conn;
  } catch (error) {
    logger.error('MongoDB startup failed', { name: error.name, code: error.code });
    throw error;
  }
};

module.exports = connectDB;
