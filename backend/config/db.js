
const { MongoClient } = require('mongodb');

let client = null;
let database = null;
let connectPromise = null;

async function connectDB(uri = process.env.MONGO_URI) {
  if (database) return database;
  if (connectPromise) return connectPromise;

  if (!uri) {
    throw new Error('MONGO_URI is missing. Add it to backend/.env');
  }

  const connection = new MongoClient(uri, {
    serverSelectionTimeoutMS: 10000,
    connectTimeoutMS: 10000,
  });

  connectPromise = connection
    .connect()
    .then(async () => {
      client = connection;
      database = client.db();

      await database.command({ ping: 1 });

      console.log('MongoDB Atlas Connected Successfully');

      return database;
    })
    .catch(async (error) => {
      await connection.close().catch(() => {});

      client = null;
      database = null;
      connectPromise = null;

      console.error('MongoDB Atlas Connection Failed:', error.message);

      throw error;
    });

  return connectPromise;
}

function getDB() {
  if (!database) {
    throw new Error('Database is not connected');
  }

  return database;
}

function isConnected() {
  return Boolean(database && client);
}

async function pingDatabase(timeoutMs = 1500) {
  if (!client || !database) return false;

  try {
    await database.command(
      { ping: 1 },
      { maxTimeMS: timeoutMs }
    );

    return true;
  } catch {
    return false;
  }
}

async function closeDB() {
  if (client) {
    await client.close();
  }

  client = null;
  database = null;
  connectPromise = null;
}

module.exports = {
  connectDB,
  getDB,
  isConnected,
  pingDatabase,
  closeDB,
};
