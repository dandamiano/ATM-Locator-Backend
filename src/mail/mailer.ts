/**
 * @module mail/mailer
 * @layer infra
 * @description Sends emails over SMTP (SMTP_URL). Without it, nothing is sent.
 */

import nodemailer from 'nodemailer';
import { config } from '../config.js';

export type Mail = {
  to: string[];
  subject: string;
  text: string;
  html: string;
  attachments?: { filename: string; content: Buffer; contentType?: string }[];
};
export type SendMail = (mail: Mail) => Promise<void>;

/** A sender for SMTP_URL, or null when no mail server is configured. */
export function smtpMailer(): SendMail | null {
  if (!config.smtpUrl) return null;
  const transport = nodemailer.createTransport(config.smtpUrl);
  return async (mail) => {
    // One message to all recipients, each of whom sees only their own address.
    await transport.sendMail({ from: config.mailFrom, bcc: mail.to, ...withoutTo(mail) });
  };
}

const withoutTo = ({ subject, text, html, attachments }: Mail) => ({
  subject,
  text,
  html,
  ...(attachments && { attachments }),
});

/** Escapes text for HTML emails. */
export const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
