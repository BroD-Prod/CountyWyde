const { SESv2Client, SendEmailCommand } = require("@aws-sdk/client-sesv2");

const region = String(process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "us-east-2").trim();
const sesClient = new SESv2Client({ region });

function buildTextBody({ code, ttlMinutes }) {
    return [
        "Your CountyWyde verification code",
        "",
        `Code: ${code}`,
        "",
        `This code expires in ${ttlMinutes} minutes.`,
        "If you did not try to sign in, you can ignore this email.",
    ].join("\n");
}

function buildPasswordResetTextBody({ resetUrl, ttlMinutes }) {
    return [
        "Reset your CountyWyde password",
        "",
        `Reset link: ${resetUrl}`,
        "",
        `This link expires in ${ttlMinutes} minutes.`,
        "If you did not request a password reset, you can ignore this email.",
    ].join("\n");
}

async function sendTwoFactorEmail({ toEmail, code, ttlMinutes = 10 }) {
    const fromEmail = String(process.env.SES_FROM_EMAIL || "").trim();
    if (!fromEmail) {
        throw new Error("SES_FROM_EMAIL is not configured");
    }

    const replyTo = String(process.env.SES_REPLY_TO_EMAIL || "").trim();
    const params = {
        FromEmailAddress: fromEmail,
        Destination: {
            ToAddresses: [toEmail],
        },
        Content: {
            Simple: {
                Subject: {
                    Data: "Your CountyWyde verification code",
                    Charset: "UTF-8",
                },
                Body: {
                    Text: {
                        Data: buildTextBody({ code, ttlMinutes }),
                        Charset: "UTF-8",
                    },
                },
            },
        },
    };

    if (replyTo) {
        params.ReplyToAddresses = [replyTo];
    }

    await sesClient.send(new SendEmailCommand(params));
}

async function sendPasswordResetEmail({ toEmail, resetUrl, ttlMinutes = 30 }) {
    const fromEmail = String(process.env.SES_FROM_EMAIL || "").trim();
    if (!fromEmail) {
        throw new Error("SES_FROM_EMAIL is not configured");
    }

    const replyTo = String(process.env.SES_REPLY_TO_EMAIL || "").trim();
    const params = {
        FromEmailAddress: fromEmail,
        Destination: {
            ToAddresses: [toEmail],
        },
        Content: {
            Simple: {
                Subject: {
                    Data: "Reset your CountyWyde password",
                    Charset: "UTF-8",
                },
                Body: {
                    Text: {
                        Data: buildPasswordResetTextBody({ resetUrl, ttlMinutes }),
                        Charset: "UTF-8",
                    },
                },
            },
        },
    };

    if (replyTo) {
        params.ReplyToAddresses = [replyTo];
    }

    await sesClient.send(new SendEmailCommand(params));
}

// Security notice to the CountyWyde admins (new admin, admin sign-in from a
// new place, authenticator changes). Plain text only; never include secrets.
async function sendAdminAlertEmail({ toEmails, subject, lines }) {
    const fromEmail = String(process.env.SES_FROM_EMAIL || "").trim();
    if (!fromEmail) {
        throw new Error("SES_FROM_EMAIL is not configured");
    }
    if (!Array.isArray(toEmails) || toEmails.length === 0) {
        return;
    }

    const params = {
        FromEmailAddress: fromEmail,
        Destination: {
            // Bcc so admins don't see each other's addresses.
            BccAddresses: toEmails,
        },
        Content: {
            Simple: {
                Subject: { Data: `[CountyWyde admin] ${subject}`, Charset: "UTF-8" },
                Body: {
                    Text: {
                        Data: [
                            ...lines,
                            "",
                            "If this wasn't expected, check the activity log on the admin page and contact the other admins.",
                        ].join("\n"),
                        Charset: "UTF-8",
                    },
                },
            },
        },
    };

    const replyTo = String(process.env.SES_REPLY_TO_EMAIL || "").trim();
    if (replyTo) {
        params.ReplyToAddresses = [replyTo];
    }

    await sesClient.send(new SendEmailCommand(params));
}

module.exports = {
    sendTwoFactorEmail,
    sendPasswordResetEmail,
    sendAdminAlertEmail,
};
