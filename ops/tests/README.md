# Checks

`npm run check` reads the files (one second, nothing to install). `npm test` runs everything against pretend mail, a throwaway
database and a pretend sign-in; it never touches the real mailbox, database or site. `node ops/checks/all.mjs mail collector`
runs only the named parts. `ops/agent-evals` measures whether a piece of CLAUDE.md changes what an agent does.
