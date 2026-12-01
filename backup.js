require('dotenv').config();
const mongoose = require('mongoose');
const fs = require('fs');
const path = require('path');

// Ensure your MONGODB_URI is set in your .env file
const MONGODB_URI = process.env.MONGO_URI || process.env.MONGODB_URI;

if (!MONGODB_URI) {
  console.error('❌ Error: MONGODB_URI is not defined in your environment or .env file.');
  process.exit(1);
}

async function runBackup() {
  try {
    console.log('Connecting to MongoDB Atlas...');
    await mongoose.connect(MONGODB_URI);

    const db = mongoose.connection.db;
    
    // Create a timestamped backup directory
    const dateStr = new Date().toISOString().split('T')[0]; // e.g. 2026-11-05
    const backupDir = path.join(__dirname, 'backups', `backup-${dateStr}`);
    
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }

    // List of collections to backup
    const collections = await db.listCollections().toArray();

    for (const col of collections) {
      const collectionName = col.name;
      console.log(`Backing up collection: ${collectionName}...`);
      
      const documents = await db.collection(collectionName).find({}).toArray();
      const filePath = path.join(backupDir, `${collectionName}.json`);
      
      fs.writeFileSync(filePath, JSON.stringify(documents, null, 2), 'utf-8');
      console.log(`Saved ${documents.length} records to ${filePath}`);
    }

    console.log(`✅ Automated backup completed successfully! Folder: ${backupDir}`);
  } catch (err) {
    console.error('❌ Backup failed:', err);
  } finally {
    await mongoose.disconnect();
    process.exit(0);
  }
}

runBackup();