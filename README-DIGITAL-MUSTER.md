# Crescent Digital Muster — deployment setup

The Digital Muster module is part of the existing Regular Muster Management portal.

## Included
- HR / System Admin page: **Digital Muster** in `regular-employees.html`.
- Employee-specific, unguessable digital muster links at `/digital-muster.html?token=...`.
- Personal card displays the selected month in the three date blocks: 1–10, 11–20 and 21–end; each block has Attendance (A) and OT rows.
- Previous-day attendance, OT, activity code and extra-work details are sent using the OpenWA REST API.
- Daily job is scheduled for 10:00 AM India time (04:30 UTC).
- Access tokens are hashed for lookup and encrypted at rest for reuse by the daily sender. The token and notification tables have RLS enabled and no client-role grants.

## Vercel production environment variables

Already configured:
- `APP_BASE_URL=https://billing.crescentcontractors.com`
- `MUSTER_TOKEN_ENCRYPTION_SECRET` (sensitive; generated and stored in Vercel)

Existing:
- `SUPABASE_URL`
- `SUPABASE_SECRET_KEY`
- `SUPABASE_ANON_KEY`
- `CRON_SECRET` (shared with the existing E-Timeoffice daily job; do not rotate it without updating that job too)

Still required before WhatsApp sending can be enabled:
- `OPENWA_BASE_URL` — OpenWA server origin, e.g. `https://your-openwa-host` (no trailing `/api`)
- `OPENWA_API_KEY` — OpenWA operator-or-higher API key
- `OPENWA_SESSION_ID` — UUID of the connected, ready WhatsApp session
- `DIGITAL_MUSTER_WHATSAPP_ENABLED=true` — currently set to `false` intentionally until the OpenWA connection values are added.

Add the three OpenWA values as **Sensitive** Vercel Production environment variables. Do not place the API key in frontend code or commit it to GitHub. Once those three values are saved, change `DIGITAL_MUSTER_WHATSAPP_ENABLED` to `true` and redeploy.

## HR usage
1. Open Regular Muster Management → Employee Directory → Manage.
2. Enter the labourer's WhatsApp number, preferably with country code (e.g. `+91 98XXXXXXXX`), and save.
3. Open **Digital Muster** from the HR navigation.
4. Generate the employee's personal card link and share it with the labourer.
5. The scheduled job sends the previous day's record to employees who have an attendance row and a valid mobile number.

A generated link remains active until HR generates a replacement link. Generating a replacement revokes the previous link.

## OpenWA send behaviour
The sender uses `POST /api/sessions/{sessionId}/messages/send-bulk` with one personalized text item per employee. The gateway accepts up to 100 messages per batch and returns a batch ID. The local log records the batch as accepted/queued by OpenWA; that is not a WhatsApp delivered/read receipt.
