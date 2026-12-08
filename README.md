# nodejsapi

Sample REST API built with Express, ready to deploy on cPanel hosting using **Setup Node.js App** (Phusion Passenger).

## Project structure

```
app.js                    # Entry point (cPanel "Application startup file")
src/routes/index.js       # Route definitions
src/controllers/users.js  # Sample CRUD controller (in-memory data)
src/middleware/errors.js  # 404 and error handlers
.env.example              # Environment variable template
```

## Run locally

```bash
npm install
cp .env.example .env
npm run dev        # or: npm start
```

Open http://localhost:3000

## Endpoints

| Method | Path            | Description        |
|--------|-----------------|--------------------|
| GET    | `/`             | API status         |
| GET    | `/v1/health`    | Health check       |
| GET    | `/v1/version`   | Live build version and start time |
| GET    | `/v1/users`     | List users         |
| GET    | `/v1/users/:id` | Get one user       |
| POST   | `/v1/users`     | Create (`name`, `email`) |
| PUT    | `/v1/users/:id` | Update user        |
| DELETE | `/v1/users/:id` | Delete user        |

### Login (ported from `ndsc_hari/Login.aspx.cs`)

| Method | Path                      | Auth            | Body / Description |
|--------|---------------------------|-----------------|--------------------|
| GET    | `/v1/auth/login-info`     | –               | Greeting, thought of the day, background image |
| POST   | `/v1/auth/check-user`     | –               | `{ userId }` → user name and blocked status |
| POST   | `/v1/auth/login`          | –               | `{ userId, password, financialYear? }` → user, allowed `companies`, `loginToken` (10 min) |
| POST   | `/v1/auth/select-company` | Bearer `loginToken` | `{ companyCode, deviceId? }` → session `token`, `company`, `params`; writes a `USERLOGS` row |
| GET    | `/v1/auth/me`             | Bearer `token`  | Current session claims |

Flow: `login` → show the returned `companies` → `select-company` → send `Authorization: Bearer <token>` on later calls.
### Employee Self Service (ported from `NDSCCentralESS/EmployeeSelfService1.aspx.cs`)

| Method | Path              | Auth           | Description |
|--------|-------------------|----------------|-------------|
| GET    | `/v1/ess/getuser` | Bearer `token` | Logged-in employee's profile panel: name, photo, division, department, designation, passport/visa expiry, contract, dependents count, team size, direct/in-direct reporting managers, and messages/notifications/pending-task counts |
| GET    | `/v1/ess/reporting` | Bearer `token` | "Reporting" panel: `direct` and `indirect` reporting managers (`empNo`, `name`, `designation`, `photoUrl`), `null` when not set or not an active employee. Same data as `reporting` in `/v1/ess/getuser` |
| GET    | `/v1/ess/remunerations` | Bearer `token` | "Remunerations & Provisions": earnings/deductions (`EMPREM` + `EDMASTER`) with category/type/mode as words, `totalAmountFcy`, and leave info (last leave return, last ticket, last medical, previous leave balance) |
| GET    | `/v1/ess/address` | Bearer `token` | Address details: `residential` and `permanent` (`address`, `phone`, `fax`, `email`), `nextOfKin` (`name`, `address`, `phone`, `fax`, `email`), `officialEmail` (read-only) |
| PUT    | `/v1/ess/address` | Bearer `token` | Update address details. Same body shape as GET; only the fields sent are changed, `""` clears a field. Limits: address 250, phone 12, fax 10, other fields 100 characters; emails are format-checked. Returns the saved details |
| GET    | `/v1/ess/education/options` | Bearer `token` | Qualifications (`ACCADEMICMAST`), years (this year back to 1990), university max length, allowed certificate types/size |
| GET    | `/v1/ess/education` | Bearer `token` | Education records: `pk`, `year`, `qualificationCode`, `qualification`, `university`, `fileName`, `documentUrl` |
| POST   | `/v1/ess/education` | Bearer `token` | Add: `{ year, qualificationCode, university, document?: { fileName, contentBase64 } }` (pdf/jpg/jpeg/png/doc/docx, max 5 MB) |
| PUT    | `/v1/ess/education/:pk` | Bearer `token` | Update any of the same fields; `"document": null` removes the certificate |
| DELETE | `/v1/ess/education/:pk` | Bearer `token` | Delete a record (and its uploaded certificate) |
| GET    | `/v1/ess/education/:pk/document` | Bearer `token` | Download the certificate (from `DOCUMENTS_DIR`, or redirect to `LEGACY_DOCUMENTS_URL` for files uploaded via the old web page) |
| GET    | `/v1/ess/yearly-leave-plan` | Bearer `token` | This year's leave plan: employee (designation, department, division, last leave), allowed `types`, and `plan` (`type`, `fromDate`, `toDate`, `noOfDays`) or `null` |
| PUT    | `/v1/ess/yearly-leave-plan` | Bearer `token` | Save this year's plan: `{ type: "Leave" \| "Encashment", fromDate, toDate }` (dates `YYYY-MM-DD` or `dd/MM/yyyy`; To Date must not be before From Date). Replaces any existing plan |
| DELETE | `/v1/ess/yearly-leave-plan` | Bearer `token` | Remove this year's plan |
| GET    | `/v1/ess/attendance-history/filters` | Bearer `token` | Search field options: months, years (2017 to next year), report types, defaults (current month, consolidated) |
| GET    | `/v1/ess/attendance-history` | Bearer `token` | Query: `fromMonth`, `fromYear`, `toMonth`, `toYear` (default current month), `type` = `consolidated` (MATTEND monthly totals: present, absent, leaves, holidays, OT…) or `detail` (EMPATTVW day-by-day: attendance code/abbr, time in/out, grouped by month with present-day count) |
| GET    | `/v1/ess/leave-history/filters` | Bearer `token` | Search field options: months, years (2017 to next year), defaults (current month) |
| GET    | `/v1/ess/leave-history` | Bearer `token` | Query: `fromMonth`, `fromYear`, `toMonth`, `toYear` (default current month). Approved leaves (`LEAVEMAST.LVE_APPR = 'Yes'`) starting in the period: type, start/end, actual and approved return dates, leave days, delayed days |
| GET    | `/v1/ess/pay-history/filters` | Bearer `token` | Search field options: months, years (2017 to next year), defaults (current month) |
| GET    | `/v1/ess/pay-history` | Bearer `token` | Query: `fromMonth`, `fromYear`, `toMonth`, `toYear` (default current month). Paysheet per month: basic days/salary, normal & holiday OT (hours from previous month's attendance), allowances, bonuses, social security, other deductions, gross, total deductions, net pay, plus the individual `PAYD` `lines` |

The employee is taken from the token (`emp_no` = `userId`, `comp_cd` = `companyCode`). Photo URLs are
`Images/<IMAGEURL>`, or absolute when `IMAGE_BASE_URL` is set (e.g. `https://server/NDSC/Images`); `null` means no photo.

### ESS: Task box

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/v1/ess/counts` | Bearer `token` | "Messages : / Notifications : / Pending Task :" counts: `{ messages, notifications, pendingTasks }` (pending TASKMESSAGE / TASKTEAM sent to me, my pending THINGSTODO). Light enough to poll for badges |
| GET | `/v1/ess/task-counts` | Bearer `token` | Alias of `/v1/ess/counts` (also returns `thingsToDo`, same value as `pendingTasks`) |
| GET | `/v1/ess/notifications/options` | Bearer `token` | Status values, list filters, remarks max length |
| GET | `/v1/ess/notifications?status=Pending\|Closed\|All` | Bearer `token` | Tasks sent to me (default Pending), sender, dates, attachment link |
| PATCH | `/v1/ess/notifications/:id` | Bearer `token` | Update a task's status `{ status, remarks? }` |
| GET | `/v1/ess/notifications/:id/attachment` | Bearer `token` | Download a task attachment |
| GET | `/v1/ess/messages?status=Pending\|Closed\|All` | Bearer `token` | Messages sent to me (default Pending) |
| POST | `/v1/ess/messages/mark-read` | Bearer `token` | Close messages `{ ids? }`; no ids closes all my pending messages |
| DELETE | `/v1/ess/messages/:id` | Bearer `token` | Remove a message (sets it to Closed) |
| GET | `/v1/ess/things-to-do/options` | Bearer `token` | Filters, statuses, default date, description max length |
| GET | `/v1/ess/things-to-do?filter=Pending\|Closed\|Both` | Bearer `token` | My to-do list and pending count |
| POST | `/v1/ess/things-to-do` | Bearer `token` | Add `{ description, date, status? }` (date today or later) |
| PUT | `/v1/ess/things-to-do/:pk` | Bearer `token` | Update `{ description?, date?, status? }` |
| GET | `/v1/ess/self-assessment` | Bearer `token` | Active assessment: header, performance indicators, key responsibilities, factors, actions (self/management), suggestions |
| GET | `/v1/ess/self-assessment/options` | Bearer `token` | Ratings, achievements, sections, key responsibility master, max lengths |
| GET | `/v1/ess/self-assessment/key-responsibilities/:keyCode` | Bearer `token` | Look up a key responsibility code |
| PUT | `/v1/ess/self-assessment` | Bearer `token` | Save the whole screen (sections left out keep their lines) |
| POST / PUT / DELETE | `/v1/ess/self-assessment/:section[/:pk]` | Bearer `token` | Add / edit / delete a line; `section` = `performance` (edit only), `key-responsibilities`, `factors`, `action-self`, `action-mgmt`, `suggestions`. Line PKs change after each write: re-read them from the response |
| GET | `/v1/ess/self-assessment/print` | Bearer `token` | Self assessment report data as JSON |

### ESS: Request box

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/v1/ess/leave-application` | Bearer `token` | Annual leave form: leave fields and balance, leave types, airlines, sectors, approvers, active application with status stages, `canSubmit` |
| POST | `/v1/ess/leave-application/calculate` | Bearer `token` | "Proceed": dates, required days, days worked, accumulated/earned leave, balances (writes nothing) |
| POST | `/v1/ess/leave-application` | Bearer `token` | Submit (server recalculates); 409 if an active application exists |
| GET | `/v1/ess/leave-application/pending` | Bearer `token` | My pending annual leave applications |
| GET | `/v1/ess/leave-application/closed?year=` | Bearer `token` | My closed annual leave applications for a year |
| GET | `/v1/ess/leave-encash?year=` | Bearer `token` | Dashboard Leave/Encash row: `{year, pending, closed, approval}` counts (P / C / A) |
| GET | `/v1/ess/leave-encash/pending` | Bearer `token` | P drill-down: my Pending annual leave/encashment applications (same as `/leave-application/pending`) |
| GET | `/v1/ess/leave-encash/closed?year=` | Bearer `token` | C drill-down: my Closed applications for a year, default this year (same as `/leave-application/closed`) |
| GET | `/v1/ess/leave-encash/approvals` | Bearer `token` | A drill-down: Pending applications where I am APPR1-APPR5, with employee name, my approver level and my status |
| GET | `/v1/ess/other-leave` | Bearer `token` | Other leave form: active application, leave types with limits/utilised, death-leave categories |
| POST | `/v1/ess/other-leave/calculate` | Bearer `token` | `{ leaveCode, category?, startDate?, endDate? }` → days, utilised, `valid`, `errors` |
| POST | `/v1/ess/other-leave` | Bearer `token` | Submit `{ leaveCode, category?, startDate, endDate, remarks? }` |
| GET | `/v1/ess/other-leave/pending` · `/closed` | Bearer `token` | My pending / approved-this-year other leave applications |
| GET | `/v1/ess/team` | Bearer `token` | My team (active direct and indirect reports) |
| POST | `/v1/ess/team/messages` | Bearer `token` | Send a message to team members `{ message, recipients }` |
| GET / POST | `/v1/ess/team/tasks` | Bearer `token` | Tasks I sent (`?status=`) / send task(s) `{ recipients, task \| tasks, remarks?, attachment? }` |
| PUT / DELETE | `/v1/ess/team/tasks/:pk` | Bearer `token` | Edit / delete a task I sent |
| GET | `/v1/ess/team/tasks/:pk/attachment` | Bearer `token` | Download a task attachment (sender or recipient) |
| GET | `/v1/ess/task-handover?leaveAppNo=` | Bearer `token` | Task handover list for my leave application, plus my eligible applications |
| GET | `/v1/ess/task-handover/employees?q=` | Bearer `token` | Employees a task can be handed over to |
| POST / PUT | `/v1/ess/task-handover` | Bearer `token` | Add a row `{ leaveAppNo?, empNo, taskDescription?, remarks? }` / replace the list `{ leaveAppNo?, items }` |
| PUT / DELETE | `/v1/ess/task-handover/:pk` | Bearer `token` | Edit / delete a handover row |
| GET | `/v1/ess/resignation/options` | Bearer `token` | Resignation categories, earliest leaving date, already submitted? |
| GET / POST | `/v1/ess/resignation` | Bearer `token` | My resignation notice / submit `{ categoryCode, description, expectedLeavingDate }` (409 if already submitted) |
| GET | `/v1/ess/loans/form` | Bearer `token` | New loan form: preview code, limits, options |
| POST | `/v1/ess/loans/schedule` | Bearer `token` | Validate `{ amount, noOfMonths, startMonth, startYear }` and return the instalment schedule |
| GET / POST | `/v1/ess/loans` | Bearer `token` | My loans (`?status=`) / submit a loan (adds `reason`; server recomputes the schedule) |
| GET | `/v1/ess/loans/:code` | Bearer `token` | One loan with approvals and schedule |
| GET | `/v1/ess/staff-advance/form` | Bearer `token` | New advance form: preview code, limit, deduction month |
| GET / POST | `/v1/ess/staff-advance` | Bearer `token` | My advances (`?status=`) / submit `{ amount, reason }` |
| GET | `/v1/ess/staff-advance/:code` | Bearer `token` | One advance with approvals |
| GET | `/v1/ess/advance-loan-requests/pending` · `/closed` | Bearer `token` | My pending / closed-this-year advance and loan requests |
| GET | `/v1/ess/travel-requests/options` | Bearer `token` | Travel request form options and defaults |
| GET | `/v1/ess/travel-requests/employees?q=` | Bearer `token` | Picker for travelling employees |
| GET / POST | `/v1/ess/travel-requests` | Bearer `token` | My requests (`?status=pending\|closed\|all`) / create a request (sectors, travellers, optional advance) |
| GET | `/v1/ess/travel-requests/:applicationNo` | Bearer `token` | One request with travellers, sectors, advance, approvals |
| GET | `/v1/ess/expense-claims/options` | Bearer `token` | Types, expense heads, my processed travel advances, next claim no |
| GET / POST | `/v1/ess/expense-claims` | Bearer `token` | My claims (`?status=pending\|closed&year=`) / create `{ type, claimDate?, advanceNo?, description?, lines:[{ details, expenseHeadCode?, amount, document? }] }` |
| GET | `/v1/ess/expense-claims/:claimNo` | Bearer `token` | One claim with lines, totals, advance balance, approvers |
| GET | `/v1/ess/expense-claims/:claimNo/lines/:pk/document` | Bearer `token` | Download a line's attachment |

Approvers for these requests come from `DOCUMENTAPPROVAL`, as in the legacy page. No emails are sent (the legacy code sends none in these screens). Requests can't be edited or cancelled once submitted, also as in the legacy page.

After `LOGIN_MAX_ATTEMPTS` (default 5) wrong passwords the account is blocked (`PSSWRDMAIN.STATUS = 'B'`), as in the legacy page.

Passwords in `PSSWRDMAIN.PSSWRD` use the legacy `DataAccessLayer.Encrypt()` format (AES-256-CBC, key/IV from
PBKDF2-SHA1, UTF-16LE text, Base64). `src/utils/legacyCrypto.js` ports `encrypt()` and `decrypt()` with identical output.

```bash
curl -X POST http://localhost:3000/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"userId":"ADMIN","password":"secret","financialYear":2026}'
```

Example:

```bash
curl -X POST http://localhost:3000/v1/users \
  -H "Content-Type: application/json" \
  -d '{"name":"Ali","email":"ali@example.com"}'
```

## Deploy to cPanel

1. **Upload the code**
   - Zip the project **without** `node_modules` and `.env`.
   - In cPanel → **File Manager**, create a folder outside `public_html`, e.g. `/home/<user>/nodejsapi`, upload the zip and extract it.
   - (Or use cPanel → **Git Version Control** to clone this repository into that folder.)

2. **Create the Node.js app**
   - cPanel → **Setup Node.js App** → **Create Application**
   - **Node.js version**: 18 or newer
   - **Application mode**: Production
   - **Application root**: `nodejsapi`
   - **Application URL**: choose the domain/subdomain (e.g. `api.yourdomain.com`), or a sub-path such as `yourdomain.com/api`
   - **Application startup file**: `app.js`
   - Click **Create**.

3. **Environment variables** (in the same screen → *Add Variable*)
   - `NODE_ENV` = `production`
   - `BASE_PATH` = `/api` **only** if you used a sub-path Application URL and routes return 404; otherwise leave it unset.
   - Do **not** set `PORT` — Passenger assigns it automatically.

4. **Install dependencies**
   - Click **Run NPM Install** (requires `package.json` in the app root), then **Restart**.
   - Alternatively, copy the `source .../activate` command shown at the top of the page, run it in cPanel **Terminal**, then `npm install`.

5. **Test**
   ```
   https://api.yourdomain.com/v1/health
   ```

### Updating the app
Upload/pull the new code, run **NPM Install** if dependencies changed, then click **Restart** (or `touch tmp/restart.txt` in the app root).

To confirm the latest build is live, bump `version` in `package.json` before deploying (or set a `BUILD_VERSION` environment variable in cPanel), then open `/v1/version`. It should show the new version and a `startedAt` time from after your restart.

### Troubleshooting
- **503 / app won't start**: check `stderr.log` in the application root and confirm the startup file is `app.js`.
- **404 on every route under a sub-path**: set `BASE_PATH` to that sub-path and restart.
- **Data resets**: the sample users are stored in memory; connect a database (e.g. cPanel MySQL) for persistent data.
