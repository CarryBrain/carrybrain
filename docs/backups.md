# Backups for the Workers version

Status (29 Nov 2026): both parts are built. The PITR restore (part c, step 1) is built, with the undo bookmark in a second Durable Object (`RestoreLogDO`) and Node snapshot files for self-host. The nightly R2 export (part b) is built in `app/worker/backups.ts`: the `carrybrain-backups` bucket and its `expire-30d` lifecycle rule (`brains/`, 30 days) exist on the account, and `wrangler.jsonc` has the `BACKUPS` binding and the `17 3 * * *` cron; they go live with the next `npm run deploy:worker`. Restoring from an R2 file is an operator command (`npm run restore:r2`) through a route that only exists while a one-off `RESTORE_ADMIN_TOKEN` secret is set, and it runs the same post-restore steps as PITR. The user list is still just `[SELF_HOST_USER]` (`UserDirectory` in `backups.ts`) until hosted provisioning adds a directory. See "Backups and restore" in app/README.md.

Differences from the sketch below: the file is `{format, manifest, tables}` with the manifest (migrations, row counts, counts, created_at, bookmark) in front; it is stored as `application/gzip` without `contentEncoding` (so R2 never decompresses it on the way out); tables starting with `__` (Miniflare's `__miniflare_do_name`) are skipped too; and an R2 restore logs itself in RestoreLogDO with the current PITR bookmark as its undo, so the UI's "Undo restore" works for it as well.

**The promise:** "Backups and history: nightly snapshots kept for 30 days, and the user can restore any day."

**The setup:** one `BrainDO` Durable Object per user (`idFromName(userId)`), on SQLite storage (`new_sqlite_classes` in `app/worker/wrangler.jsonc`).

## What Cloudflare gives us: point-in-time recovery (PITR)

Every SQLite-backed Durable Object has PITR built in. ([SQLite storage API, "PITR API"](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/))

- **How far back:** "any point in time in the past 30 days". It covers the whole database: the SQL tables and anything written with `put()`.
- **The API**, on `ctx.storage`:
  - `getCurrentBookmark(): Promise<string>` gives a bookmark for now.
  - `getBookmarkForTime(timestamp: number | Date): Promise<string>` gives a bookmark for roughly that time. The time must be within the last 30 days.
  - `onNextSessionRestoreBookmark(bookmark: string): Promise<string>` restores to that bookmark the next time the object starts. Call `ctx.abort()` afterwards to restart it now. It returns a bookmark for the moment just before the restore, so a restore can be undone by restoring to that bookmark.
  - Bookmarks sort as strings in time order.
- **Cost:** no separate price on the [pricing page](https://developers.cloudflare.com/durable-objects/platform/pricing/).
- **Free plan:** the docs don't say. SQLite Durable Objects are on the Free plan, and the PITR docs list no plan limit. The [D1 Time Travel docs](https://developers.cloudflare.com/d1/reference/time-travel/) give D1 30 days on Paid and 7 days on Free. That rule is for D1, not Durable Objects, but it's reason enough to check on a deployed Worker before promising 30 days on Free.
- **Limits:**
  - It doesn't work in local development ("a durable log of data changes is not stored locally"), so it can only be tested on Cloudflare.
  - It rewinds the whole object. Agents and tokens added after that time stop working, and new facts are gone, until the restore is undone.
  - The history lives with the object. If the class is deleted (a `deleted_classes` migration), the Worker is deleted, or the account is lost, the history goes with it.

## (a) Does PITR alone keep the promise?

**For "restore any day": yes, and it does more than that.** It restores to any minute, not just midnight, it can be undone, and it needs no storage of our own.

**For "nightly snapshots": no.** The gaps:

1. **No second copy.** PITR is a log on the same object. A deploy that deletes or renames the class, `wrangler delete`, an account problem, or our own bug calling `deleteAll()` and then going unnoticed for 30 days would leave nothing to restore from.
2. **Nothing to hand the user.** "Snapshots" suggests a dated file. With PITR, a past day can only be seen by rewinding the live brain.
3. **The Free plan is unconfirmed** and it can't be tested locally (above).

## (b) Nightly export to R2

Every night, each user's brain is dumped to `brains/<userId>/<YYYY-MM-DD>.json.gz` in an R2 bucket. A lifecycle rule deletes each file 30 days after it was written.

### wrangler.jsonc additions

```jsonc
  // Nightly brain snapshots (docs/backups.md). The bucket's lifecycle rule deletes them after 30 days.
  "r2_buckets": [{ "binding": "BACKUPS", "bucket_name": "carrybrain-backups" }],
  // 03:17 UTC every day, off the hour so it doesn't land with everyone else's crons.
  "triggers": { "crons": ["17 3 * * *"] }
```

Make the same change in `wrangler.dev.jsonc`. One-time setup:

```sh
npx wrangler r2 bucket create carrybrain-backups
npx wrangler r2 bucket lifecycle add carrybrain-backups expire-30d brains/ --expire-days 30
```

Lifecycle deletion usually happens [within 24 hours of expiry](https://developers.cloudflare.com/r2/buckets/object-lifecycles/), so there are 30 to 31 days of files at any time.

### Who to back up: a user list

There's no API to list every Durable Object in a namespace, so the cron needs its own list of user ids. Today the Worker only routes `SELF_HOST_USER`. Hosted provisioning (sign-up, Stripe) needs a user table anyway. Put it in D1 or a single "directory" DO, and have sign-up write to it. Until that exists, the list is just `[SELF_HOST_USER]`.

**Alternative that needs no list:** each `BrainDO` schedules its own nightly alarm (`ctx.storage.setAlarm`) the first time it starts, and backs itself up in `alarm()`. This is simpler while there's no directory. The catch is that nothing in one place shows which backups failed. The cron below gives a single job to monitor and alert on.

### Code sketch

The dump runs inside each Durable Object. That way it gets that object's own CPU budget, and the cron Worker does only one RPC call per user. This matters on the Free plan, where a cron gets 10 ms of CPU and 50 subrequests ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/)).

```ts
// app/worker/index.ts: the Worker entry
export default {
  async fetch(req, env) { /* as today */ },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    const day = new Date(controller.scheduledTime).toISOString().slice(0, 10);
    const users = await listUserIds(env);               // the directory; [SELF_HOST_USER] for now
    const failed: string[] = [];
    for (let i = 0; i < users.length; i += 25) {        // small batches, stays under subrequest limits
      const batch = users.slice(i, i + 25);
      const res = await Promise.allSettled(batch.map((u) => env.BRAIN.get(env.BRAIN.idFromName(u)).backup(day)));
      res.forEach((r, j) => { if (r.status === 'rejected') failed.push(batch[j]); });
    }
    if (failed.length) throw new Error(`backup failed for ${failed.length} users: ${failed.slice(0, 20).join(', ')}`);
  },
};
// Past a few thousand users (Paid allows 10,000 subrequests per invocation), the cron should put the
// user ids on a Queue and let a consumer call backup(), so one cron run doesn't have to reach everyone.

// BrainDO (already extends DurableObject, so its public methods can be called over RPC)
const SKIP = /^(sqlite_|_cf_|facts_fts)/;               // internal tables; the FTS index is rebuilt by its triggers

async backup(day: string): Promise<{ key: string; bytes: number }> {
  const sql = this.ctx.storage.sql;
  const userId = sql.exec(`SELECT value FROM do_meta WHERE key = 'user_id'`).one().value as string;
  const tables = sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table'`).toArray()
    .map((r) => r.name as string).filter((n) => !SKIP.test(n));
  const dump = {
    format: 1,
    user_id: userId,
    day,
    taken_at: new Date().toISOString(),
    bookmark: await this.ctx.storage.getCurrentBookmark(),  // ties the file to a PITR point
    tables: Object.fromEntries(tables.map((t) => [t, sql.exec(`SELECT * FROM "${t}"`).toArray()])),
  };
  // Raw rows, not Brain.exportJson(): that one leaves out token hashes (a restore would break every
  // agent) and logs an "export" event, which would mean one fake event per user every night.
  // No BLOB columns today. If one is added, encode ArrayBuffer values as base64 here.
  const gz = await new Response(
    new Blob([JSON.stringify(dump)]).stream().pipeThrough(new CompressionStream('gzip')),
  ).arrayBuffer();                                       // R2 put needs a known length
  const key = `brains/${userId}/${day}.json.gz`;
  await this.env.BACKUPS.put(key, gz, {
    httpMetadata: { contentType: 'application/json', contentEncoding: 'gzip' },
    customMetadata: { bookmark: dump.bookmark, tables: String(tables.length) },
  });
  return { key, bytes: gz.byteLength };
}
```

Write a file every night, even when nothing changed. If unchanged days were skipped, a user who was away for 31 days would have every file deleted by the lifecycle rule.

`schema_migrations` is one of the dumped tables, so each file records which migrations it was taken at.

### Cost

Assumptions: about 1 MB of SQLite per user (the `events` table is most of it and keeps growing) and about 5,000 rows. Gzipped, a file is about 200 KB. 30 files per user is about 6 MB.

| | Free plan | Paid plan ($5/month minimum) |
| --- | --- | --- |
| R2 storage | 10 GB-month free, so about 1,600 users | $0.015/GB-month after 10 GB. 10,000 users is about 60 GB, roughly $0.75/month |
| R2 writes (Class A) | 1M/month free. One write per user per night is 30/user/month, so about 33,000 users | $4.50/M after 1M. 10,000 users is 300,000/month, so $0 |
| DO requests | 100,000/day. One per user per night | 1M/month included, then $0.15/M |
| DO rows read | 5M/day. 5,000 rows/user means about 1,000 users a night | 25B/month included |
| Cron | 5 per account, 10 ms CPU (enough, since the work happens in the DOs) | 1,000 per account |

Sources: [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [R2 pricing](https://developers.cloudflare.com/r2/pricing/), [Workers limits](https://developers.cloudflare.com/workers/platform/limits/).

In practice this is free on both plans at launch size. Standard storage has no minimum storage time (only Infrequent Access has 30 days), so the lifecycle rule doesn't create extra charges. Turning on R2 needs a payment method on the account, even when usage stays inside the free tier.

### How a restore works

Restoring **day D within the last 30 days** (the normal case) uses PITR. It's instant, needs no files, and can be undone:

1. The UI lists the last 30 days (from the R2 file list, or simply the last 30 dates). The user picks D.
2. `POST /api/restore {day: "2026-11-20"}` reaches the user's DO, which runs:
   ```ts
   const target = await this.ctx.storage.getBookmarkForTime(Date.parse(`${day}T03:17:00Z`)); // the snapshot time
   const undo = await this.ctx.storage.onNextSessionRestoreBookmark(target);
   // Save `undo` outside this DO (the user directory, or an R2 object) so the UI can offer "Undo restore":
   // after the restore, this DO's own storage is back at day D and no longer has it.
   this.ctx.abort();                                     // restart now; the restore applies on start
   ```
3. Warn the user first: agents and tokens added after D stop working until they undo.

Restoring **from an R2 file** is for when PITR can't help: the object was lost, the day is more than 30 days back (only if longer retention is added later), or support needs to inspect the data. An operator-only route runs it, never an agent token:

1. Write a fresh dump of the current state to R2 under `brains/<userId>/pre-restore-<time>.json.gz`, so this restore can be undone too.
2. Read `brains/<userId>/<D>.json.gz` and check that `user_id` matches the DO.
3. In one `transactionSync`, clear every non-internal table (or `deleteAll()` for an object that was lost).
4. Run `runMigrations` limited to the names in the dump's `schema_migrations` (`opts.only`, which `app/src/sql.ts` already supports), so the tables match the file.
5. Insert the rows table by table. The `facts` triggers rebuild `facts_fts`.
6. Run the remaining migrations to bring the brain up to the current schema, then `ctx.abort()` so the next request starts clean.

The same files can later power "Download any day's snapshot" in the UI: a signed GET for that user's key.

Test it from day one. Locally, `/cdn-cgi/local/scheduled` runs the cron on `wrangler dev` ([Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)), and R2 is simulated, so the dump and the R2 restore can be tested in vitest. PITR can only be tried on a deployed Worker, with a throwaway DO name.

## (c) Recommendation

**Do both, in this order.**

1. **PITR restore, before the hosted launch.** About 20 lines in `BrainDO` plus a "Restore a day" screen. It keeps "restore any day" better than nightly files could, at no cost. First, deploy a test route to confirm the 30-day window on the plan we run on. If Free turns out to be shorter, hosted users are on Paid anyway, since the app README already says real hosted traffic needs Workers Paid.
2. **Nightly R2 snapshots, before taking money.** This is the "nightly snapshots kept for 30 days" part, and the only copy that survives losing the object or a bad deploy. It needs the user directory, which hosted provisioning needs anyway, and costs about $1/month at 10,000 users.

Don't change the spec wording. PITR plus R2 together keep the promise as written.
