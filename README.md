<div align="center">

# HomeHero · REST API

The API for HomeHero's service catalog, provider schedules, customer bookings, and role-based dashboards.

[Hosted API](https://home-hero-server-kappa.vercel.app/) · [Client repository](https://github.com/habib-web-dev1/home-hero-client) · [API reference](#api-reference)

**Node.js** · **Express 5** · **MongoDB 7 driver** · **Firebase Admin** · **Vercel**

</div>

## Local setup

Use Node.js 22.12 or newer, npm, a development MongoDB instance, and a Firebase project shared with the client. Run commands from the server repository root.

1. Install dependencies with `npm ci`.
2. Create a private `.env` file. Replace the project ID with your Firebase project ID.
3. Start MongoDB, then run `npm start`.

```dotenv
MONGODB_URI=mongodb://127.0.0.1:27017
FIREBASE_PROJECT_ID=your-firebase-project-id
PORT=5000
CLIENT_ORIGINS=http://localhost:5173
```

The server selects **`home_db`** explicitly. Use an isolated MongoDB instance for development. Setting a different database name in the URI does not change that selection. Without `MONGODB_URI` the server falls back to the original Atlas host using `DB_USER` and `DB_PASS`.

`CLIENT_ORIGINS` accepts additional comma-separated origins including scheme and port, without trailing slashes. Localhost and 127.0.0.1 on ports 5173 and 4173 are already allowed.

Open [GET /](http://localhost:5000/) to check the process, then [GET /services?limit=1](http://localhost:5000/services?limit=1) to verify database access. An empty catalog is valid on a new database.

## Authentication and roles

Send a Firebase ID token from the matching client project on protected requests.

```http
Authorization: Bearer <firebase-id-token>
Content-Type: application/json
```

The server verifies the token and reads the account role from MongoDB. New accounts start as `user`. Accounts with a stored UID must match the token UID. Legacy accounts without a UID require a verified email. A trusted database operator must assign the first `admin` role.

The client’s one-click demos use tab-local fixtures. They do not issue API tokens, seed this database, or grant server privileges.

## API reference

| Resource | Routes | Access |
| --- | --- | --- |
| Catalog | `GET /services`, `GET /services/:id`, `GET /latest-services` | Public |
| Listings | `GET /services/user/:email`, `POST /services`, `PATCH /services/:id`, `DELETE /services/:id` | Provider or admin, scoped to the owner |
| Account | `POST /users`, `GET /users/role/:email`, `PATCH /users/me` | Signed-in account |
| Administration | `GET /all-users`, `PATCH /users/admin/:id` | Admin |
| Customer visits | `GET /bookings`, `POST /bookings`, `PATCH /bookings/:id` | Signed-in customer |
| Availability | `GET /bookings/availability/:id?day=YYYY-MM-DD` | Signed-in account |
| Provider visits | `GET /bookings/provider`, `PATCH /bookings/provider/:id` | Provider or admin |
| Reviews | `POST /services/:serviceId/review` | Customer with a completed visit |
| Planner | `GET /planner`, `PATCH /planner` | Signed-in UID. Include the current version on updates. |
| Dashboards | `GET /user-stats/:email`, `GET /provider-stats/:email`, `GET /admin-stats` | Corresponding account or role |
| Contact | `POST /contact` | Public. Returns a stored message reference. |
| Inbox | `GET /contact`, `PATCH /contact/:id` | Admin |

### Search the catalog

```http
GET /services?category=Cleaning&location=Mirpur&currency=BDT&maxPrice=5000&available=true&page=1&limit=12
```

`available=true` restricts results to listings linked to eligible provider or admin accounts. Booking and rescheduling also check eligibility. The client supplies a location string built from the selected area, district, and division.

Include `"currency": "BDT"` when creating a taka listing. Omitting currency defaults to USD for compatibility. Pair price filters and sorting with `currency=BDT` or `currency=USD`. Dashboard totals keep completed visits in separate currencies. No payment is collected.

### Request a visit

Check availability for the service first. Send `POST /bookings` with a real service ID, a future date, and an available start time. All five daily slots use **Asia/Dhaka** time.

```json
{
  "serviceId": "<service-object-id>",
  "bookingDate": "2030-04-18",
  "timeSlot": "11:00",
  "address": "House 12, Road 4 | Mirpur, Dhaka, Dhaka Division",
  "instructions": "Call on arrival."
}
```

The server copies the listing price and currency into the booking. To confirm a pending request, the provider sends `PATCH /bookings/provider/:id` with the current booking version.

```json
{ "action": "confirm", "version": 1 }
```

Customers can `cancel` or `reschedule` pending and confirmed visits. Providers can `confirm`, `decline`, `cancel`, `start`, or `complete` a visit as its status allows. Use version `0` for older records without a version. On `409 Conflict`, refresh the booking and availability before retrying.

## Testing and catalog checks

| Command | What it checks |
| --- | --- |
| `npm test` | API behavior with mocked Firebase and MongoDB methods |
| `npm run test:integration` | Disposable loopback MongoDB with synthetic identities. The first run may download a MongoDB binary. |
| `npm run catalog:review -- ../catalog-review.json` | Read-only audit of the configured database. Exports listing details and provider eligibility to a new file. |
| `node scripts/bangladesh.cjs` | Validates 64 sample listings, 23 provider profiles, and distinct local images in the sibling client checkout |

For the Bangladesh sign-in and booking test, place `home-hero-client` and `home-hero-server` side by side. Install the Firebase CLI and run this from the server root with port 9198 free.

```sh
firebase emulators:exec --only auth --project demo-homehero-bd --config firebase.emulators.json "node scripts/bangladesh.cjs --test"
```

The [test script](scripts/bangladesh.cjs) creates temporary emulator accounts, checks provider ownership and booking delivery, and verifies currency totals in disposable MongoDB.

## Deployment

Firebase Admin is pinned to 13.10.0 because the 14.7.0 dependency chain failed to load on Vercel. Check the deployed health and catalog routes before upgrading.

- [Vercel configuration](vercel.json) routes requests to [index.js](index.js). Set the production environment variables in Vercel and confirm the client origin and Firebase project ID.
- Grant the database account access to `users`, `services`, `bookings`, `homePlans`, and `contactMessages`. The first reservation creates a unique sparse index on `bookings.slotKey`. Provision it ahead of time if the runtime cannot create indexes.
- On staging, verify real Firebase sign-in, role restrictions, concurrent booking attempts, planner updates, and contact inbox delivery. Contact messages are stored in MongoDB. The API does not send email replies.
- Configure abuse protection and message retention before opening public submissions. Release the client and API together.

---

[habib-web-dev1](https://github.com/habib-web-dev1) · Portfolio and demonstration project
