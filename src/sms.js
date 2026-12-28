// Connect your SMS provider (MSG91, 2Factor, Gupshup, ...) here, then set OTP_MODE=sms in .env.
// India also needs the sender name and the exact message registered on a DLT portal first.
export async function sendLoginCode(phone, code) {
  throw new Error('No SMS provider is connected. Edit server/src/sms.js.');
}
