# CAL-311 security review: smaller images, each service's own packages, and an image check in CI

**Verdict: PASS WITH NOTES.** The workflow is safe for a public repository, and nothing secret gets into an image. The change also repairs a real fault: before it, platform-service didn't load in the core image, and in the edge image, which serves the admin pages, it could get older versions of its packages. The notes are about what the new check doesn't see.

Branch `cal-311-image-size`, commit 2e2562a (PR 218), reviewed 2026-12-30 against `origin/main`.

Read: the Dockerfiles, the workflow, the check, and the CI logs. All three images build and pass at the newest commit; edge has 183 MB, core 185 and io 153 (sizes from the commit before, which has the same code). In the first run the check failed on a missing package of platform-service, so it does catch such faults.

Not run: no image was built on this computer. The images of single services aren't built anywhere.

## What was checked

| Question | Result |
|---|---|
| Pull requests from forks | The trigger is `pull_request`, not `pull_request_target`. The workflow asks for read access only and uses no secret. The repository's own default is read access too, and a first-time contributor's run needs approval |
| Injection through names | None. The only values put into commands are the three fixed bundle names |
| Is anything pushed or deployed? | No. There is no login and no push, and the image stays on the runner |
| Can the checkout's token get into an image? | No. `.git` is excluded, and only named folders are copied |
| Secrets in an image | The final stage takes only `dist`, `node_modules`, `package.json` and the Prisma folder. The values in the check are random or point nowhere |
| Dev packages after the prune | Each service's own folder is copied after the prune, so test tools are gone. `prisma` and `typescript` stay in the root folder as before. The deploy needs `prisma` for the migrations |
| File rights and user | Unchanged. The files belong to root, and the containers run as root, as before |
| The packages the images now get | platform-service gets the versions from its own `package.json` (`zod` 4, `bcryptjs` 3), and auth-service gets `otplib`. The others get nothing that they need at run time |
| Migrations during a deploy | Schema and migrations are still in the core image |
| Images of single services | Removing the copy is safe. `shared/dist` is built after the client is generated and already holds all of it. The old `cp -r` found the folder there and put a second one inside it, which nothing used |

## Findings

### 1. Low: the check can pass although a bundle wouldn't start, or would run without its workers

`tests/image-check.cjs:19-23`

It loads `app.js` of each service that is in the image. It doesn't load `bundles/<name>/dist/index.js`, which is what the container starts, and none of the workers. The bundles load the workers later and only report it if that fails; the container still counts as healthy.

*Scenario:* a package that only a worker uses is missing, or a service is forgotten in a Dockerfile. The check is green, and so is the deploy, but no campaign calls or emails go out. Or the container doesn't start at all, which the deploy notices only after replacing the old one.

*Fix:* also load the files that the bundles import (`dist/workers/index.js` and the few others), and compare the services in the image with a fixed list per bundle. Better: start the image's real command with test settings, ask `/health`, and fail on a "startup" error in the log.

### 2. Low: the client is still there twice

`bundles/core/Dockerfile:52`, `bundles/edge/Dockerfile:56`, `bundles/io/Dockerfile:46`, `.github/workflows/images.yml:32`

`shared/src/prisma` is copied whole, with `generated` inside, next to the one in `dist`. Both hold engines for Windows and Debian too, about 35 MB each time, which these images can't use. The step's name says "there once", but the check only looks for a copy inside a copy.

*Fix:* copy only `schema.prisma` and `migrations`, and only into core, which runs the migrations. Delete the unused engines after generating. Let the check look for `shared/src/prisma/generated`.

### 3. Low: `.dockerignore` lets some settings files through

`.dockerignore:4-5`

Only `.env` and `.env.local` are excluded. A file such as `.env.production` in a service's folder would get into the build stage. It would not get into the final image, and CI has no such file. But the deploy keeps the build stages in GitHub's cache.

*Fix:* exclude `**/.env*`.

### 4. Low, older than this change: the images of single services probably don't start

`services/*/Dockerfile:16`

`shared` needs `pino` and `prom-client` as soon as it is loaded. npm doesn't install the packages of a linked folder into the service; a small trial confirmed that. The final stage copies only the service's folder, and no service names these two itself. This is only used for local development (`docker-compose.yml`), and this change makes it neither better nor worse.

*Fix:* build one of them once to be sure. Then repair them, or remove them and use the bundles locally too.

## Small things

- `tests/image-check.cjs:1` names `ci.yml`; the job is in `images.yml`.
- The compiled tests of each service (`dist/__tests__`) are in the images. They are harmless but not needed.
- The images aren't checked again after a merge. The deploy builds them anew, with `npm install` instead of `npm ci`, so versions could differ if the lock file is out of step.

## Summary for the human

Every pull request now builds the three production images and checks that the services in them load. Strangers' pull requests can't reach any secret or publish anything this way. The work also found and fixed a fault in the images: the admin service was missing some of its own packages, or got older versions. The check should later also start the images for real, because background jobs that can't load would still go unnoticed. Nothing here has to be fixed before the merge.

## After the review (main session)

- **1:** fixed: the check loads every part that a bundle takes from a service, workers included, compares them with a written list, then starts the bundle and asks `/health`. It also starts the migrations from the core image as a deploy does.
- **2:** fixed: only the client in `shared/dist` is left, with the engine for Alpine only.
- **3:** fixed: `.dockerignore` leaves out every `.env*` file.
- **4:** filed as CAL-314.
- The comment names `images.yml` now.

Not rechecked by the reviewer.

## Recheck (044d2af, 2026-12-30)

**PASS WITH NOTES. Findings 1, 2 and 3 are fixed by reading, but CI hadn't built these images yet:** the three jobs were still queued. The new steps delete files from the images, so merge only when all three image jobs are green.

Run by me: `tests/image-check.cjs` for edge, core and io on the built code in this folder, without a network outside this computer. All parts load, workers included, and each bundle answers `/health` with 200. The checks that only make sense in an image are skipped there.

**Does anything still need what was removed?** I found nothing.

| Removed | Who could need it | Result |
|---|---|---|
| `shared/src/prisma/generated` | The app | No. It loads the copy in `shared/dist`, which has its own schema and engine |
| | Migrations in a deploy | No. They need the schema, the migrations and the `prisma` tool, which all stay. The new step in CI shows it without a network, once it has run |
| | Seed commands of platform-service | No. They use the client of `shared` |
| Engines for Debian and Windows | The app in the images | No. Both stages are the same Alpine version, and the engine made there has "musl" in its name. If a new Prisma version named it otherwise, the check would fail |
| `**/.env*` files | A build | No Dockerfile of the bundles or services copies one. Compose reads its `.env` itself, outside the build. The frontend has its own list |

The files are deleted in the build stage, so the final images really get smaller.

**Finding 1** is well solved. The list is written out and compared with what the built bundle asks for, so a part that goes missing is noticed. Starting the migrations without a network is a good addition: a deploy could otherwise have fetched another version of the tool.

### 5. Low: two small gaps in the check

`tests/image-check.cjs:59-63`

Any answer of `/health` counts, also an error. And a worker that loads but fails while it is being started only writes a line to the log, which the check doesn't read.

*Scenario:* a start function throws because of a setting. The check stays green, and that worker doesn't run.

*Fix:* require status 200. Optional: fail if the log has a "startup" error.

After the recheck (main session): `/health` must answer 200. A worker that fails while it starts still only shows in the log; each is loaded by itself before.
