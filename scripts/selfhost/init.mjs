import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const random = () => randomBytes(32).toString('hex');
const keys = () => JSON.stringify({ 1: random() });
const settings = [
  `STORE_PASSWORD=${random()}`,
  `STORE_RUNTIME_PASSWORD=${random()}`,
  `STORE_CARD_KEYS='${keys()}'`,
  `STORE_MFA_KEYS='${keys()}'`,
  `STORE_MAIL_KEYS='${keys()}'`,
];
writeFileSync('.env', `${settings.join('\n')}\n`, { flag: 'wx', mode: 0o600 });
console.log('已创建 .env，请离线妥善备份。升级时继续使用原文件。');
