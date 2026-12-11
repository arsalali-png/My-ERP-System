# My ERP System (Arsal ERP)

A multi-tenant ERP web application for inventory, gate logistics, store requisitions, finance/accounts, CRM, HR/payroll, production, and more. The frontend is served by the same Express server as the REST API.

- **Backend:** Node.js + Express 5 + MongoDB (Mongoose)
- **Auth:** JWT (Bearer token) + bcrypt password hashing + role/rights (RBAC)
- **Frontend:** Static app served from `public/` by Express
- **Health check:** `GET /api/v1/health`

---

## Local development (quick start)

### Prerequisites
- Node.js 18+ (Node 20 recommended)
- npm

### Option A: One-command local start (recommended for testing)

This starts a local in-memory MongoDB replica set and then boots the API + frontend together.

```bash
npm install
node scripts/start_all.js
```

Then open: **http://localhost:4000**

> Note: `mongodb-memory-server` is a **devDependency** used only by this local script. It is **not** used in production.

### Option B: Run against your own MongoDB

```bash
npm install
cp .env.example .env
# Edit .env and set MONGODB_URI and JWT_SECRET
npm start
```

Server runs on `http://localhost:4000` by default.

---

## Deploy to Render with MongoDB Atlas (production)

This project is ready for Render as a Node.js Web Service. In production it **requires** a real `MONGODB_URI` (MongoDB Atlas) and a real `JWT_SECRET`.

### 1) Create a free MongoDB Atlas cluster

1. Sign in to [MongoDB Atlas](https://www.mongodb.com/cloud/atlas) and create a **free (M0)** cluster.
2. Create a database user:
   - Go to **Database Access** → **Add New Database User**.
   - Choose a username and a strong password (save them).
3. Allow network access:
   - Go to **Network Access** → **Add IP Address**.
   - For Render, add `0.0.0.0/0` (allows access from anywhere). For tighter security, use Render's outbound IPs if available on your plan.
4. Get your connection string:
   - Go to **Database** → **Connect** → **Drivers**.
   - Copy the `mongodb+srv://...` URI.
   - Replace `<username>` and `<password>` with your database user credentials.
   - Add a database name (for example `arsal_erp`) in the path.

Example (format):

```text
mongodb+srv://<username>:<password>@<cluster>.mongodb.net/arsal_erp?retryWrites=true&w=majority
```

> Atlas clusters run as replica sets, which this app requires for transactional workflows.

### 2) Push this repository to GitHub

1. Make sure secrets are not committed (`.env` and `node_modules/` are ignored by `.gitignore`).
2. Push the repo to GitHub.

```bash
git init
git add .
git commit -m "Prepare for Render deployment"
git branch -M main
git remote add origin <your-github-repo-url>
git push -u origin main
```

### 3) Create a Render Web Service

1. Sign in to [Render](https://render.com/) and click **New +** → **Web Service**.
2. Connect your GitHub repository.
3. Use these settings:
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/api/v1/health`

> This repo also includes a `render.yaml` blueprint with these settings.

### 4) Set the required Environment Variables on Render

In your Render service, go to **Environment** and add:

| Variable | Required | Value |
|---|---|---|
| `MONGODB_URI` | **Yes** | Your MongoDB Atlas connection string (`mongodb+srv://...`) |
| `JWT_SECRET` | **Yes** | A long random secret (do **not** use the default) |
| `NODE_ENV` | **Yes** | `production` |

Recommended (optional) variables:

| Variable | Recommended value | Notes |
|---|---|---|
| `CORS_ORIGIN` | `https://your-service-name.onrender.com` | Comma-separated list of allowed frontend origins |
| `JWT_EXPIRES_IN` | `8h` | Token lifetime |
| `BCRYPT_SALT_ROUNDS` | `12` | Password hashing cost |

**Generate a strong `JWT_SECRET` locally:**

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

> `PORT` is provided automatically by Render. The server listens on `process.env.PORT` and binds to `0.0.0.0`.

### 5) Deploy and verify

1. Click **Create Web Service** / **Deploy**.
2. Wait for the build to finish.
3. Open your Render URL and confirm the health endpoint:

```text
https://your-service-name.onrender.com/api/v1/health
```

You should see a JSON response with `"status":"ok"`.

### 6) Create the first admin user (production)

Demo users are disabled in production. Create the first Super Admin using the Render Shell (or a one-off command) with environment variables:

```bash
ADMIN_USERNAME=arsal ADMIN_PASSWORD='a-strong-password' npm run create-admin
```

The command is idempotent (re-running it resets that user's password). Use a strong password (8+ characters).

---

## Environment variables reference

See `.env.example` for a template.

| Variable | Default (dev) | Production behavior |
|---|---|---|
| `PORT` | `4000` | Use the platform-provided `PORT` (Render sets this automatically) |
| `MONGODB_URI` | `mongodb://localhost:27017/arsal_erp` | **Required.** Server refuses to start if missing |
| `JWT_SECRET` | dev default | **Required.** Server refuses to start if left as default |
| `JWT_EXPIRES_IN` | `8h` | Token expiry |
| `BCRYPT_SALT_ROUNDS` | `12` | bcrypt cost factor |
| `CORS_ORIGIN` | localhost origins | Set to your deployed frontend origin(s), comma-separated |
| `NODE_ENV` | `development` | Set to `production` on Render |
| `SEED_DEMO_USERS` | `true` (dev only) | Demo seeding is disabled in production |

---

## Project structure

```text
server.js              # App entry point (Express, routes, static frontend, lifecycle)
config/                # Environment configuration
db/                    # MongoDB connection
models/                # Mongoose models
routes/                # API route modules (/api/v1/*)
middleware/            # Auth, RBAC, validation, audit, tenant scoping, errors
services/              # Business/notification services
utils/                 # Helpers and seeding
public/                # Frontend (index.html, app.js, styles.css)
scripts/               # Local/dev scripts (start_all.js, createAdmin.js, etc.)
render.yaml            # Render deployment blueprint
.env.example           # Environment variable template
```

---

## Important production notes

- **No in-memory DB in production:** the server connects to `MONGODB_URI` only. The in-memory MongoDB script is for local development (`node scripts/start_all.js`).
- **Secrets:** never commit `.env`. Use Render environment variables.
- **Health check:** `GET /api/v1/health` returns service + database status.
- **CORS:** if your frontend is hosted on a different origin, set `CORS_ORIGIN` to that origin (comma-separated for multiple).
- **First login:** create an admin with `npm run create-admin` after the first production deploy.
