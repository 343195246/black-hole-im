// Loaded only by hosted_chat_live.dart in its isolated test server process.
import assert from 'node:assert/strict';
import { ServiceConfigAdmin } from '../../../backend/dist/service-config.js';

assert.match(process.env.IM_APP_ID ?? '', /^mobile-[0-9a-f-]{36}$/);
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.IM_DATABASE_URL).hostname));
assert.equal(process.env.IM_ADDR, '127.0.0.1:0');
ServiceConfigAdmin.prototype.deliverCode = async (kind, number, code) => {
  assert.equal(kind, 'sms');
  assert.match(number, /^\+1999\d{9}$/);
  process.stdout.write(`mobile-test-sms ${number} ${code}\n`);
};
