# Google sign-in and shared records through Firebase

Off by default. It lets a few named people, each running their own Align, sign in with Google and see each other's goals
and sessions. The Firebase project belongs to the person who sets it up. Its free Spark plan is enough, and needs no
payment method.

## What it does

- **Sign-in.** "Continue with Google" on `/app/sign-in`. Only the email addresses in `ALIGN_FIREBASE_EMAILS` get in. An
  Align account that already exists is never taken over because its email matches: its owner signs in as before and
  chooses "Link Google" on `/app/account` or `/app/shared`.
- **Shared records.** On `/app/shared` a person turns on each workspace they want to share. Everyone on the list then
  sees that person's records there.

| Shared, for each workspace turned on | Never sent |
| --- | --- |
| Your own goals that are not private: title, status, level, version, target share, measures | Private goals, and other people's goals |
| Your own shared sessions from the last 30 days, at most 100: title, agent, repository name, goal, state, times | Prompts, replies, file names, excerpts, findings, token use, repository keys, session keys |
| The workspace's name, and your name and Google email | Workspaces you did not turn on |

Your local database stays the working copy. Goals are still edited only by their owner, in their own Align. A change is
sent within about a minute. Turning a workspace off removes its records, and turning off the last one deletes the
document. Deleting your Align account deletes the document first, and is refused while that fails.

Share from one Align at a time. Each person has one document, so a second server signed in as the same person would
replace what the first one sent.

## Set it up

1. In the [Firebase console](https://console.firebase.google.com/), make a project on the Spark plan. Under
   Authentication, turn on the Google provider. Under Authentication, Settings, Authorized domains, add the host people
   open Align at: `127.0.0.1` and `localhost` for Align on your own computer.
2. Make a Firestore database (Native mode, the default database) and a web app. Copy the web app's `apiKey`.
3. Give every Align these settings. In a checkout they can go in `.env.local`, which Git ignores.

   | Setting | Value |
   | --- | --- |
   | `ALIGN_FIREBASE_PROJECT_ID` | the project ID |
   | `ALIGN_FIREBASE_API_KEY` | the web app's `apiKey`. It names the project to Google and is sent to the browser, so it is not a secret |
   | `ALIGN_FIREBASE_EMAILS` | the Google email addresses allowed in, separated by commas |

4. Publish the access rules and the list of people, with a `gcloud` sign-in that owns the project:

   ```sh
   ALIGN_FIREBASE_PROJECT_ID=... ALIGN_FIREBASE_EMAILS=... node scripts/firebase-rules.mjs publish
   ```

   Run it again whenever the list changes. The list is checked twice: by each Align at sign-in, and by Firestore on every
   read and write.

All three settings go together. A hosted server refuses to start with some of them or a malformed one. In local mode Align
starts, prints one warning and leaves the feature off.

## How it is protected

- The server checks each Google ID token itself: the RS256 signature against Google's published keys, the project, the
  times, that it is a Google sign-in with a verified email, and that the email is on the list. A sign-in older than five
  minutes is refused. (`lib/v2/firebase.ts`)
- The browser keeps no Google token. The refresh token is stored encrypted in Better Auth's `ba_account`, like the other
  providers' tokens, and is used only to read and write the shared records as that person.
- `firestore.rules` lets a listed person read every document and write only their own. A document must carry the email
  that Google signed in. Nobody can read or change the list through the app.
- A copy another person's Align wrote is checked field by field before it is shown.
- The workspaces a person turned on are in `ba_firebase_share`. Better Auth makes that table when the feature is on, so it
  needs no numbered migration.

## Checks

- `node --test scripts/test-firebase.mjs`: sign-in, linking, what is sent and what is not, failures and deletion, against
  a loopback stand-in for Google's services. No network.
- `ALIGN_FIREBASE_PROJECT_ID=... node scripts/firebase-rules.mjs check`: `firestore.rules` in Google's rules service. It
  needs a `gcloud` sign-in, so it is not part of the test suite. It changes nothing.
