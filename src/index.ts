import { buildApp } from './app.js';
import { startAlerts } from './alerts/job.js';
import { config } from './config.js';
import { smtpMailer } from './mail/mailer.js';

const app = await buildApp();

try {
  await app.listen({ port: config.port, host: config.host });
  console.log(`ATM Locator API listening on http://${config.host}:${config.port}/api/v1`);
  const send = smtpMailer();
  if (send) {
    startAlerts(send, (message, error) =>
      error ? app.log.error({ err: error }, message) : app.log.info(message),
    );
  } else {
    app.log.warn('SMTP_URL is not set: no alert emails are sent');
  }
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
