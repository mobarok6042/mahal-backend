# Mahal backend

Express API with authentication (email and password, plus Google) on Better Auth. Users, sessions, linked accounts and verification tokens are stored in MongoDB Atlas.

## Setup

1. Install dependencies: `npm install`
2. Create `.env` from `.env.example` and fill in the values. `.env` is git-ignored and must never be committed.
3. In Google Cloud Console, add this redirect URI to the OAuth client:
   `http://localhost:4000/api/auth/callback/google`
   Add `http://localhost:3000` as an authorised JavaScript origin.
4. In MongoDB Atlas, allow your current IP address under Network Access.

## Deployment (Vercel)

- API: https://mahal-backend-pi.vercel.app (all routes go to `api/index.ts`, see `vercel.json`)
- Web app: https://mahal-frontend.vercel.app, which forwards `/api/*` to the API
- `APP_ORIGIN` and `BETTER_AUTH_URL` are both the web app's address, because auth runs through its `/api` proxy.
- Google OAuth client: JavaScript origin `https://mahal-frontend.vercel.app`, redirect URI `https://mahal-frontend.vercel.app/api/auth/callback/google`
- MongoDB Atlas must allow `0.0.0.0/0` under Network Access, since Vercel has no fixed outbound IPs.
- `ALLOW_CONSOLE_MAILER=true` is set until an email provider exists: verification and reset emails go to the Vercel function log.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Starts the API with reload on change (port 4000) |
| `npm run typecheck` | Type-checks the source |
| `npm test` | Runs the tests. Auth tests use the `mahal_test` database and drop it afterwards. |
| `npm run build` | Compiles to `dist/` |
| `npm start` | Runs the compiled build |

## Endpoints

| Method and path | Purpose |
|---|---|
| `GET /health` | Liveness check |
| `POST /api/auth/sign-up/email` | Create an account. Sends a verification email. |
| `POST /api/auth/sign-in/email` | Sign in. Refused with 403 until the email is verified. |
| `GET /api/auth/verify-email?token=...` | Verify an email address (link from the email) |
| `POST /api/auth/request-password-reset` | Start a password reset |
| `POST /api/auth/sign-in/social` with `{"provider":"google","callbackURL":"..."}` | Returns the Google sign-in URL |
| `GET /api/auth/callback/google` | Google returns here after consent (handled by Better Auth) |
| `POST /api/auth/sign-out` | End the current session |
| `GET /api/me` | Current user, or 401 |
| `GET /api/business` | The signed-in user's business, or `null` if none yet |
| `POST /api/business` with `{name, type, currency, phone?, address?}` | Create the user's business (one per user; 409 if it exists) |

Other `/api/auth/*` routes come from Better Auth. See its documentation for the full list.

## Email in development

Emails are written to the server log (`[mail:dev]`). The links in them are single-use tokens, so treat the log as sensitive. Production refuses to start until an email provider is configured (PRD Q-17).

## Notes

- Passwords must be at least 10 characters.
- Sessions last 30 days and refresh once a day while in use.
- Cookies are `Secure` only when `NODE_ENV=production`.
