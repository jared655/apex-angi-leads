/**
 * Verbatim client-facing wording for the in-app automation jobs.
 *
 * AUTO_REPLY_* is copied exactly from the live "Email for leads" routine's sent mail
 * (Jared's Sent folder, e.g. the 2026-11-17 reply to the 11:36 AM lead, message 1a1ead9effa84374):
 *   From "Jared Bistline <jared@apexdraftingservices.com>", Cc reuben@apexdraftingservices.com,
 *   Subject "Thank you for contacting APEX Drafting", plain text, first name only.
 * IC_SMS_* is the exact text Jared specified for the Initial Concept client text.
 * Do not reword either without Jared's say-so.
 */

export const AUTO_REPLY_SUBJECT = "Thank you for contacting APEX Drafting";
export const AUTO_REPLY_FROM_NAME = "Jared Bistline";
export const AUTO_REPLY_CC = "reuben@apexdraftingservices.com";

export function firstNameOf(fullName: string | null | undefined): string {
  const token = String(fullName || "")
    .trim()
    .split(/\s+/)[0]
    ?.replace(/^[^\p{L}]+|[^\p{L}'’-]+$/gu, "");
  if (!token) return "";
  // "AVA" / "ava" -> "Ava"; leave mixed case (McDonald, DeShawn) alone.
  if (token === token.toUpperCase() || token === token.toLowerCase()) {
    return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
  }
  return token;
}

export function renderAutoReply(firstName: string): string {
  const hello = firstName ? `Hi ${firstName},` : "Hi there,";
  return `${hello}

Thank you for choosing APEX Drafting! We got your request and would love to hear more about your project.

When would be a good time for us to give you a call? If you'd rather stick with email, just reply and tell us a little more about your job, like the type of project, where it is, roughly how big it is, and when you're hoping to have drawings.

We look forward to working with you.

Best,
Jared
APEX Drafting`;
}

export function renderIcSms(firstName: string): string {
  return `Hi ${firstName}, this is Jared with Apex Drafting. We just emailed you the Initial Concept for your project. Please take a look and reply to the email with any changes or questions. Thank you!`;
}
