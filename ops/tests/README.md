# Checks for the work order mail collector

These run on a computer with Node, against pretend mail. They never touch the real mailbox or database.

```
npm i esbuild
npx esbuild supabase/functions/work-order-collect/gmail.ts --bundle --format=cjs --outfile=ops/tests/gmail.cjs
npx esbuild supabase/functions/work-order-collect/index.ts --bundle --format=esm --external:jsr:* --outfile=ops/tests/collect.mjs
sed -i '/^import "jsr:/d' ops/tests/collect.mjs
node ops/tests/gmail.test.cjs                  # the Google mail reader
node ops/tests/work-order-collect.e2e.mjs      # the whole collector: reader down three times, then the failsafe draft
```

Run them after any change to `work-order-collect`.
