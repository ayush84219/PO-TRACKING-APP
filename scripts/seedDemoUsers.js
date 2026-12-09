// Usage: node scripts/seedDemoUsers.js
require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const bcrypt = require('bcrypt');
const pool = require('../src/db/pool');

(async () => {
  console.log('Seeding demo accounts into database...');
  const adminHash = await bcrypt.hash('AdminPassword123!', 12);
  const userHash = await bcrypt.hash('UserPassword123!', 12);
  const supHash = await bcrypt.hash('SupervisorPassword123!', 12);
  const gateHash = await bcrypt.hash('GatePassword123!', 12);


  process.exit(0);
})().catch((e) => {
  console.error('Error seeding demo accounts:', e.message);
  process.exit(1);
});
