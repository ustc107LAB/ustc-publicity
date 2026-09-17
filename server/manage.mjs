import { resolve } from 'node:path';
import { openStore, transaction, record } from './store.mjs';
const db = openStore(resolve(process.env.DATABASE_PATH || './data/production.sqlite'));
const [command, userId] = process.argv.slice(2);
try {
  if (command === 'promote') {
    if (!db.prepare('SELECT id FROM users WHERE id=?').get(userId))
      throw new Error('Member ID not found');
    transaction(db, () => {
      db.prepare(
        "UPDATE users SET role='admin',access_role='minister',position='部长',status='approved' WHERE id=?",
      ).run(userId);
      record(db, null, userId, '设置部长', '由服务器管理员通过本机命令设置');
    });
    console.log('Minister role granted. Sign in again.');
  } else
    console.table(
      db
        .prepare('SELECT id,student_id,nickname,name,position,access_role,role,status FROM users')
        .all(),
    );
} finally {
  db.close();
}
