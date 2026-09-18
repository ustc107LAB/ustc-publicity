import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const demo = process.argv.includes('--demo');
let config = existsSync('.env') ? readFileSync('.env', 'utf8') : '';
const requiredSecrets = demo
  ? ['ASSISTANT_CREDENTIAL_KEY']
  : ['SETUP_CODE', 'INVITE_CODE', 'ASSISTANT_CREDENTIAL_KEY'];
for (const key of requiredSecrets) {
  const match = config.match(new RegExp('^' + key + '=(.*)$', 'm'));
  if (!match || match[1].trim().length < 32) {
    config = config.replace(new RegExp('^' + key + '=.*(?:\\r?\\n|$)', 'm'), '');
    config += '\n' + key + '=' + randomBytes(32).toString('base64url') + '\n';
  }
}
writeFileSync('.env', config, { mode: 0o600 });
process.loadEnvFile('.env');
if (!demo) {
  const port = process.env.WEB_PORT || '8789';
  writeFileSync(
    '首次使用-本机私密.txt',
    `宣传部协作台 · 首次使用\n\n真实工作空间：http://127.0.0.1:${port}/\n\n1. 打开页面，选择“首次设置”。\n2. 填写部长学号（两位大写字母加8位数字）、姓名、职位“部长”、昵称和两次密码（至少10个字符）。\n3. 初始化码：${process.env.SETUP_CODE}\n4. 创建成功后，你就是部长。\n5. 在“我的账号”查看部门邀请码，按需私下告知干事。\n\n初始化码仅在没有部长账号时有效。请勿把这个文件或 .env 发给其他人。\n这份文件不包含在源码包内。\n本机版尚未部署，其他人的电脑或手机不能通过这个地址访问。\n\n演示入口：http://127.0.0.1:8788/（需运行start-web-demo.cmd）\n`,
    { mode: 0o600 },
  );
}
process.env.PORT = demo ? process.env.WEB_DEMO_PORT || '8788' : process.env.WEB_PORT || '8789';
await import('./main.mjs');
