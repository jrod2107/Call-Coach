# Project rules

This is the internal service platform for an appliance repair company. It is being built step by step to
replace Housecall Pro. The owner is not a programmer: explain things in plain language, without jargon.

This file is public (the repository is public). Never put secrets, customer details or staff contact details in it.

## Standing rules

1. **Publish only with the owner's explicit approval, each time.** Publishing means pushing to `main`, which
   updates the live site. Database changes and server function deploys are live changes too: say so before
   making them, and get approval first.
2. **One session publishes.** Other chats are for discussion and exploration. If more than one session edits
   this folder, only one of them pushes. Before every push: fetch `origin/main`, read the full diff of what is
   about to go out, and leave out anything that is not yours or was not approved.
3. **Never handle secrets.** Do not enter the owner's passwords, and do not read, print, store or paste API
   keys or tokens anywhere (chat, files, commits). The owner enters secrets personally in the Supabase dashboard.
4. **Security first, checked proactively on every build.** Customer data is private and for office roles only.
   - Access is enforced in the database (row level security) and in server functions, never only in the page.
   - Every new table gets row level security and rules in the same change. Test the rules as each role
     (signed out, technician, office, manager, admin) before calling the work done.
   - Every server function checks the caller's profile role itself. "Signed in" is not enough.
   - Run the Supabase security advisor after any database change.
5. **Deleting data needs the owner's explicit confirmation**, naming what will be deleted.
6. **Do not copy code, designs or licensed data from competitors** or from the parts Blue Book.
7. **Do not commit** the `.claude/` folder, prototype pages, exports, or anything containing customer data.
8. **Report honestly.** Say what was tested and how, and what was not. The local preview cannot sign in, so
   pages are tested with stand-in data and rules are tested in the database; say so when that is the case.

## Checks

Run `npm run check` after every change (one second, nothing to install) and `npm test` before calling work done
(`npm ci` first; needs Postgres and Chromium). They hold the rules on access, menus, dark view, Central time, labels,
button size, phone width and who may write to Housecall Pro, and say how to fix what they find. Every pull request runs them.
Fix the cause. Do not raise a number in `known.json` or `known-buttons.json`. A new table or function needs a line in
`ops/checks/access.json` saying who may use it: tell the owner what it says.

When a rule can be checked by a computer, add it to `ops/checks` with an example that breaks it, not to this file.

## What the files cannot tell you

- Housecall Pro is still the source of truth for jobs and customers.
- There is no test copy of the site or database. Changes go straight to live.
- Every database change is also saved as a file in `supabase/migrations`, even one made by hand in the dashboard.
- Dark colours go under `[data-theme="dark"]`, even on a page that still does it another way.
- Manufacturer warranty calls: inside the "Manufacturer warranty area" (plus the Lockhart zone) the customer pays
  nothing; outside it the home owner pays the diagnostic fee and the manufacturer pays the part and labor. The Call
  intake page works this out from the address. Its content is in the database, not in this repository.
- GitHub Pages hosting must change before payments or a customer portal. No idle sign-out. No spending limits on the
  AI-backed server functions.

Everything else (how sign-in, roles, visits, the mail collector, prices, routes and backups work) is explained at the
top of the file that does it. Read that file first, and keep its note true when you change it.

## Pages and wording

- One main action per screen, in the same position each time.
- Confirm only actions that cannot be undone, name the item, and label buttons with the outcome.
- List beside detail on wide screens; list, then detail with a back button, on phones.
- Plain words and short sentences in on-screen text. Tell people what to do next.
