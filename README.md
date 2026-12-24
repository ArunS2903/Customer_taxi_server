# Backend — Taxi Customer API

Express + Mongoose REST API for the customer app. Writes bookings to MongoDB so
an Admin Web Application reading the same database can manage them.

Endpoint reference and JSON shapes: [`../docs/API.md`](../docs/API.md).

## Run it

```bash
npm install
cp .env.example .env     # then fill in MONGODB_URI and the two JWT secrets
npm run seed             # vehicle categories, fare rules, business contact
npm run dev              # watch mode on http://localhost:5000/api/v1
```

| Script | Does |
|---|---|
| `npm start` | Production start. |
| `npm run dev` | `node --watch`, restarts on edit. |
| `npm run seed` | Upserts the reference data the admin app owns. Idempotent. |
| `npm run seed -- --demo` | Also a demo customer (`+919876543210` / `Password123`) and one completed booking. |
| `npm test` | 57 unit tests. No database needed. |
| `npm run test:integration` | 108 assertions against a running server. |

`assertRequiredConfig()` runs before the HTTP listener opens, so a
misconfiguration fails at boot rather than turning every request into a 500. It
refuses to start if `MONGODB_URI` or either JWT secret is missing, if the two
secrets are identical, or — in production only — if the configured OTP delivery
provider is mocked or `GOOGLE_MAPS_SERVER_KEY` is empty.
- Configure Razorpay live keys in the backend environment to enable GPay in
production; test keys should be used in development.

At boot it prints a `CONFIG:` warning per integration running on a mock, so what
is live is visible at a glance:

```
WARN CONFIG: SMS_PROVIDER=mock - OTP codes are logged to the console, not texted.
WARN CONFIG: GOOGLE_MAPS_SERVER_KEY is empty - distances use the haversine estimator.
```

## Layout

```
src/
├── server.js          boot, graceful shutdown, signal handling
├── app.js             express assembly: helmet, cors, limits, routes
├── config/            env contract + validation, mongo connection, logger
├── constants/         domain.js — the enums that cross the API boundary
├── models/            Mongoose schemas; toPublicJSON controls what is exposed
├── middleware/        auth, zod validation, rate limits, error translation
├── services/          business logic (see below)
├── controllers/       HTTP handlers; thin, no business rules
├── routes/            route tables with the request shape in a comment
├── validators/        zod schemas — also the field whitelist
├── utils/             ApiError, ApiResponse, phone, password, ms
└── seed/              reference data
```

### The services

| Service | Responsibility |
|---|---|
| `fare.service` | The authoritative fare. Pure arithmetic in `priceRoute`, so it is cheap to call per category and easy to test. |
| `geo.service` | Measures routes via the Google Routes API, with a haversine fallback. Validates coordinates. |
| `booking.service` | Creation (idempotent, and claims the vehicle before writing), the cancellation compare-and-set, admin status transitions, fee policy, listing. |
| `hire.service` | What a period costs, whether a car is free for it, the day-hold lock, and keeping `Vehicle.availabilityStatus` honest. Money and locking live together because they are two halves of one answer. |
| `payment.service` | Razorpay order creation and server-side captured-payment verification, cash confirmation, and legacy admin verification. |
| `adminNotification.service` | Notices for the panel. Best-effort, never throws into the caller. |
| `token.service` | JWT signing, refresh-token rotation and reuse detection. |
| `otp.service` | Issue, verify, and exchange for a one-use verification token. Owns the rate policy. |
| `notification.service` | Persist, emit over socket, attempt push, then SMS for the three events that warrant one. Never throws into the caller. |
| `push.service` | FCM HTTP v1, implemented over `fetch` with a service-account JWT. |
| `socket.js` | Socket.IO rooms and emit helpers. |
| `sms.provider` / `whatsapp.provider` / `email.provider` | Provider adapters with a console mock; WhatsApp uses the Cloud API and an approved authentication template. |

Adding another SMS gateway means one branch in `sms.provider.js` and one new
value for `SMS_PROVIDER`. Nothing outside that file changes.

`OTP_PHONE_DELIVERY` decides where a code goes when the customer typed a mobile
number. It takes one channel, or a comma-separated preference order:

| Value | Where the code goes |
|---|---|
| `whatsapp,email` | WhatsApp, falling back to the account email if WhatsApp refuses it. |
| `whatsapp` | WhatsApp only. |
| `email` | The account email only. |
| `sms` | SMS only. |
| `auto` | Email, then SMS. |

With a chain, `otp.service` tries each entry in turn and keeps the first a
provider accepts; the code is minted once and survives the fallback, and the
response's `deliveryChannel` tells the client which transport actually took it
so the customer is not left watching the wrong app. A step the request cannot
satisfy — `email` for a customer with no address — is dropped rather than
attempted and failed. The OTP row is retired only when every entry refuses it.

What a fallback cannot do is notice a message that was accepted and then never
arrived: a WhatsApp send to a number with no WhatsApp account is accepted by the
Cloud API and silently dropped. It covers providers that say no, not recipients
that are unreachable.

To deliver phone OTPs through WhatsApp, configure `WHATSAPP_TOKEN` and
`WHATSAPP_PHONE_NUMBER_ID`. When both credentials are present, the provider
defaults to `cloud`; set `WHATSAPP_PROVIDER=mock` for local testing or
explicitly to `cloud` to select the live provider.
The matching approved authentication template (default name
`verification_code`, language `en_US`) must include a copy-code OTP button.
Override its name or language with `WHATSAPP_OTP_TEMPLATE` or
`WHATSAPP_OTP_LANGUAGE`. Keep the access token server-side.

## Design notes

**Nothing the client sends about money or identity is trusted.** zod schemas
strip unknown keys, so extra fields in a request body cannot reach a document.
`customerId` comes from the token. Distance is measured server-side. The fare is
recomputed from the admin's `FareRule` at creation time, ignoring whatever the
client was shown. `bookingStatus` and `paymentStatus` always start at `Pending`.

**Online payment is verified by the backend.** GPay is offered only when
`RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` are set in `backend/.env`. The app
receives only the public key ID. The backend checks the checkout signature,
fetches the payment directly from Razorpay, and marks it Paid only when the
provider confirms a captured payment for the exact booking amount. Never put
the key secret in the Flutter app or a client build configuration.

Cash bookings can be marked Paid by the authenticated customer only after the
booking status is Completed; that confirmation is recorded in payment history.

**Secrets are never stored recoverably.** Passwords are bcrypt with cost 12.
OTP codes and refresh tokens are stored only as SHA-256 digests, so a database
leak hands out neither sessions nor codes. `passwordHash` and `devices` are
`select: false`, which keeps them out of query results by default rather than
relying on every call site to remember.

**`toPublicJSON()` is the exposure boundary.** Models decide their own public
shape; controllers never spread a raw document into a response. That is why
`GET /public/business-contact` cannot leak an internal field even if one is
added to the schema later.

**Error codes are the contract, messages are for humans.** `ApiError` carries a
stable `code`; the client switches on it. The error middleware also translates
Mongoose validation errors, cast errors and duplicate-key errors into the same
envelope, and names the offending field without echoing its value back.

**Booking codes come from an atomic counter.** `findOneAndUpdate` with `$inc` on
the `counters` collection, so two concurrent bookings can never draw the same
`TX-NNNNNN`. The one duplicate case that should be impossible is still handled
with a single retry rather than failing the customer's booking.

**No transactions.** Booking creation is a single document insert, and
cancellation is a single conditional update, so neither needs one. That keeps the
API working against a standalone `mongod` as well as a replica set.

## Testing

```bash
npm test                 # 57 unit tests, no database
```

Covers the fare arithmetic in detail — the order of operations, the minimum-fare
floor, surge and night surcharge (including a window wrapping midnight and the
exclusive end hour), flat fees landing after multipliers, waiting-time
allowance, and that the breakdown always sums to the subtotal. Also phone
normalisation against the client's copy of the same rules, password policy,
haversine distance, coordinate validation, and the duration parser.

```bash
npm run seed && npm run dev    # one shell
npm run test:integration       # another
```

Needs `DEV_EXPOSE_OTP` on and the provider that actually delivers the code
mocked, because it reads the `devOtp` the server only returns in that case —
which is the shipped local configuration. Under a chain it is the first entry
that delivers, so `OTP_PHONE_DELIVERY=whatsapp,email` needs
`WHATSAPP_PROVIDER=mock`; a live WhatsApp leg sends the code for real and
leaves no `devOtp` to read. Creates fresh clock-keyed accounts each run, so it
is safe to re-run; it never deletes data. Point it elsewhere with
`API_BASE_URL`.

The assertions worth knowing about:

- a booking submitted with `estimatedFare: 1`, `bookingStatus: "Completed"`,
  `paymentStatus: "Paid"`, a forged `customerId` and a forged `bookingCode` — all
  five ignored
- five concurrent identical submissions producing exactly one booking
- a second customer getting 404 on both read and cancel of someone else's booking
- the fare breakdown's components summing to the subtotal, and the total being
  subtotal + tax rounded
- a reused refresh token returning `REFRESH_TOKEN_REUSED`
- a password reset making previously issued access tokens return `TOKEN_REVOKED`
- `forgot-password` returning byte-identical messages for known and unknown
  accounts

## Deployment notes

- Set `NODE_ENV=production`. That alone tightens the rate limits, hides stack
  traces, and makes the mock SMS provider and a missing Maps key fatal at boot.
- Terminate TLS in front of the app. `trust proxy` is set to 1, so `req.ip` is
  the client address behind one proxy — adjust if you have more hops, or the rate
  limiters will key every request to the same address.
- `CORS_ORIGINS` is for the Admin Web App. Mobile clients send no `Origin`, and
  requests without one are allowed through: blocking them would break the app
  while stopping nobody, since a non-browser caller can set any origin it likes.
- Indexes are built at boot via `syncIndexes()`. Fine for collections this size;
  move it to a deploy step if they grow.
- `SIGTERM` and `SIGINT` stop the listener, let in-flight requests finish, then
  close the database, with a 10s cap so a hung request cannot block a deploy.
- Replace the seeded business contact before taking real bookings — it ships
  with placeholder numbers, and the seed logs a warning saying so.
