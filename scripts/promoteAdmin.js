require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const pool = require('../src/db/pool');

(async () => {
  console.log('Modifying users table role enum...');
  await pool.query("ALTER TABLE users MODIFY COLUMN role ENUM('admin','supervisor','gate','user') NOT NULL DEFAULT 'user'");
  console.log('Promoting Ayush (ay104061@gmail.com) to admin...');
  await pool.query("UPDATE users SET role = 'admin' WHERE email = 'ay104061@gmail.com'");

  // Also seed demo accounts so demo buttons on LoginScreen work seamlessly
  const bcrypt = require('bcrypt');
  const adminHash = await bcrypt.hash('AdminPassword123!', 12);
  const supHash = await bcrypt.hash('SupervisorPassword123!', 12);
  const gateHash = await bcrypt.hash('GatePassword123!', 12);



  const [users] = await pool.query('SELECT id, name, email, role, is_active FROM users');
  console.log('Current users in DB:', users);
  process.exit(0);
})().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
