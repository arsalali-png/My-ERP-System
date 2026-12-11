/**
 * ARSAL ERP SYSTEM - Notification Service
 * --------------------------------------------------------------------------
 * Cross-channel notification delivery.
 *
 *   - EMAIL: via nodemailer (SMTP). Configure SMTP credentials in .env.
 *   - WHATSAPP: placeholder stub - logs to console. Wire Twilio/WhatsApp
 *     Business API here when credentials are available.
 *
 * Both functions are idempotent and side-effect-safe: if the transport fails,
 * they log and return false - they never throw and never abort the caller's
 * transaction.
 */

const nodemailer = require('nodemailer');

// ---------------------------------------------------------------------------
// SMTP transporter (created lazily on first use)
// ---------------------------------------------------------------------------
let transporter = null;

function getTransporter() {
    if (transporter) return transporter;

    const SMTP_HOST = process.env.SMTP_HOST;
    const SMTP_PORT = process.env.SMTP_PORT || 587;
    const SMTP_USER = process.env.SMTP_USER;
    const SMTP_PASS = process.env.SMTP_PASS;
    const SMTP_FROM = process.env.SMTP_FROM || 'noreply@ersal-erp.local';

    if (!SMTP_USER || !SMTP_PASS) {
        console.warn('[NOTIFY] SMTP credentials not configured - email sending disabled.');
        return null;
    }

    transporter = nodemailer.createTransport({
        host: SMTP_HOST,
        port: Number(SMTP_PORT),
        secure: Number(SMTP_PORT) === 465, // true for 465, false for 587
        auth: {
            user: SMTP_USER,
            pass: SMTP_PASS
        }
    });
    return transporter;
}

/**
 * Send an email alert.
 *
 * @param {string} to        - recipient email address
 * @param {string} subject   - email subject line
 * @param {string} htmlBody  - HTML body content
 * @returns {boolean} true if sent successfully, false otherwise
 */
function sendEmailAlert(to, subject, htmlBody) {
    const transporter = getTransporter();
    if (!transporter) {
        console.warn('[NOTIFY] Email transport not configured - skipping email to', to);
        return false;
    }

    const mailOptions = {
        from: process.env.SMTP_FROM || 'noreply@ersal-erp.local',
        to,
        subject,
        html: htmlBody
    };

    return new Promise((resolve) => {
        transporter.sendMail(mailOptions, (error, info) => {
            if (error) {
                console.error('[NOTIFY] Email send failed to', to, ':', error.message);
                resolve(false);
            } else {
                console.log('[NOTIFY] Email sent to', to, ':', info.messageId);
                resolve(true);
            }
        });
    });
}

/**
 * Send a WhatsApp/SMS alert.
 *
 * Placeholder implementation: logs the message to the console.
 * Wire Twilio/WhatsApp Business API here when credentials are available.
 *
 * @param {string} phone   - recipient phone number (E.164 format)
 * @param {string} message - message body
 * @returns {boolean} true (always, since this is a stub)
 */
function sendWhatsAppAlert(phone, message) {
    console.log('========================================');
    console.log('[NOTIFY] WhatsApp/SMS alert');
    console.log('[NOTIFY] To:      ', phone);
    console.log('[NOTIFY] Message: ', message);
    console.log('========================================');
    return Promise.resolve(true);
}

module.exports = { sendEmailAlert, sendWhatsAppAlert };
